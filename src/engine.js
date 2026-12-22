/**
 * 编排引擎。
 *
 * 核心约束：
 *   - assertPlanIntegrity 先校验 checksum。
 *   - backend=auto 时先 probe opencli；可用则 opencli 跑完全程，否则整体回退 playwright。
 *   - opencli 执行中出现“不可恢复后端错误”（bridge down / 命令不支持）时，整体重跑（from scratch）。
 *   - 两后端会话不共享，禁止单步混用；error.outcome='unknown' 不重放写操作。
 *   - 交互步：先文字锚点比对，再唯一性检查，最后执行动作。
 *   - AI 复核仅当最终后端为 playwright 时逐步执行。
 */

import { assertPlanIntegrity } from './compiler.js';
import { normalizeText } from './locator.js';
import {
  TextMismatchError,
  AmbiguousTargetError,
  BackendUnavailableError,
  DriverError,
  errorToJSON,
  EXIT_CODES,
} from './errors.js';
import { aiReviewStep } from './review.js';
import { OpenCliDriver } from './drivers/opencli.js';
import { PlaywrightDriver } from './drivers/playwright.js';

const NO_REVIEW_NAV = Object.freeze({ skipped: true, reason: 'NAVIGATION' });
const NO_REVIEW_OPENCLI = Object.freeze({ skipped: true, reason: 'OPENCLI_BACKEND' });

function isFallbackable(err) {
  // outcome='unknown' 的写操作绝不自动重放（最高优先级，覆盖后端不可用判断）。
  if (err?.outcome === 'unknown') return false;
  if (err instanceof BackendUnavailableError || err?.code === EXIT_CODES.BACKEND) return true;
  if (err instanceof DriverError) {
    return /unsupported|not support|unknown command|不支持|未实现/i.test(err.message)
      || ['UNSUPPORTED', 'COMMAND_NOT_FOUND', 'NOT_SUPPORTED'].includes(err.errorCode);
  }
  return false;
}

async function initDriver(driver) {
  if (driver && typeof driver.init === 'function') await driver.init();
}

async function closeDriver(driver, logger) {
  if (!driver || typeof driver.close !== 'function') return;
  try {
    await driver.close();
  } catch (err) {
    logger?.warn?.(`[engine] 关闭 driver 失败: ${err.message}`);
  }
}

/** 执行一条流水线的全部步骤，事件写入 events（失败时也保留已执行步骤）。 */
async function executeSteps(plan, driver, backend, ctx, events) {
  const { aiConfig, llm, logger } = ctx;

  for (const step of plan.steps) {
    const base = { seq: step.seq, id: step.id, action: step.action, backend };

    if (step.action === 'open') {
      await driver.open({ url: step.url });
      events.push({ ...base, textChecked: false, aiReview: { ...NO_REVIEW_NAV } });
      continue;
    }

    // 1) 文字锚点精确比对
    const actualRaw = await driver.readText(step.target, step);
    const actual = normalizeText(actualRaw);
    const expected = step.text;
    if (actual !== expected) {
      throw new TextMismatchError(
        `文字锚点不匹配 (${step.id}): 期望 "${expected}"，实际 "${actual}"`,
        { stepId: step.id, seq: step.seq, expected, actual, target: step.target },
      );
    }

    // 2) 唯一性检查
    const count = await driver.count(step.target, step);
    if (typeof count === 'number' && count > 1 && step.target.nth === undefined) {
      throw new AmbiguousTargetError(
        `定位到 ${count} 个元素 (${step.id})，请提供更具体的 target 或指定 nth`,
        { stepId: step.id, seq: step.seq, count, target: step.target },
      );
    }

    // 3) 执行动作（先登记事件，便于 AI 复核失败时也能看到已执行到哪一步）
    const event = { ...base, textChecked: true, aiReview: null };
    events.push(event);
    await driver.perform(step);

    // 4) AI 复核：仅 playwright 路径
    if (backend === 'playwright') {
      event.aiReview = await aiReviewStep({
        driver, llm, step, config: aiConfig, logger,
      });
    } else {
      event.aiReview = { ...NO_REVIEW_OPENCLI };
    }
  }
}

function summarizeAiReview(events, backend, aiConfig, llm) {
  if (backend !== 'playwright') {
    return { enabled: false, reason: 'BACKEND_NOT_PLAYWRIGHT' };
  }
  if (aiConfig.mode === 'off') return { enabled: false, reason: 'OFF' };
  if (!llm) return { enabled: false, reason: 'NO_API_KEY' };
  const reviewed = events.filter((e) => e.aiReview && e.aiReview.has_error === false).length;
  return { enabled: true, steps: reviewed };
}

function successResult(plan, backend, events, fallback, aiConfig, llm) {
  return {
    ok: true,
    name: plan.name,
    checksum: plan.checksum,
    backend,
    stepsExecuted: events.length,
    events,
    fallback,
    aiReviewSkipped: summarizeAiReview(events, backend, aiConfig, llm),
  };
}

function failureResult(err, { backend, fallback, events, aiConfig, llm }) {
  return {
    ok: false,
    backend,
    stepsExecuted: events.length,
    events,
    fallback,
    aiReviewSkipped: summarizeAiReview(events, backend, aiConfig, llm),
    error: errorToJSON(err),
    exitCode: err?.code ?? EXIT_CODES.UNKNOWN,
  };
}

/**
 * @param {object} plan 已编译且带 checksum 的 plan
 * @param {object} options
 *   backend, aiReviewConfig:{mode,failOpen,llm,llmConfig}, drivers:{opencli,playwright},
 *   probe, spawnImpl, logger
 */
export async function runPipeline(plan, options = {}) {
  const logger = options.logger ?? console;
  const events = [];
  let finalBackend = null;
  let fallback = null;
  let currentDriver = null;
  let aiConfig = { mode: 'auto', failOpen: false, ...(options.aiReviewConfig || {}) };
  let llm = aiConfig.llm ?? null;

  try {
    assertPlanIntegrity(plan);

    const backendOpt = options.backend || plan.config?.backend || 'auto';
    const session = plan.config?.session || 'pipeline';
    const ctx = { aiConfig, llm, logger };

    if (backendOpt === 'playwright') {
      finalBackend = 'playwright';
      currentDriver = options.drivers?.playwright || new PlaywrightDriver();
      await initDriver(currentDriver);
      await executeSteps(plan, currentDriver, finalBackend, ctx, events);
      return successResult(plan, finalBackend, events, fallback, aiConfig, llm);
    }

    if (backendOpt === 'opencli') {
      finalBackend = 'opencli';
      currentDriver = options.drivers?.opencli || new OpenCliDriver({ session });
      await executeSteps(plan, currentDriver, finalBackend, ctx, events);
      return successResult(plan, finalBackend, events, fallback, aiConfig, llm);
    }

    // ---- auto: 先探测 opencli ----
    const probe = options.probe
      ? await options.probe()
      : await OpenCliDriver.probe({ spawnImpl: options.spawnImpl });

    if (probe.available) {
      finalBackend = 'opencli';
      currentDriver = options.drivers?.opencli || new OpenCliDriver({ session });
      try {
        await executeSteps(plan, currentDriver, finalBackend, ctx, events);
      } catch (err) {
        if (!isFallbackable(err)) throw err;
        logger.warn?.(`[engine] opencli 执行失败，整体回退 playwright: ${err.message}`);
        fallback = { from: 'opencli', to: 'playwright', reason: err.message };
        await closeDriver(currentDriver, logger);
        currentDriver = null;
        events.length = 0; // 从头重跑
        finalBackend = 'playwright';
        currentDriver = options.drivers?.playwrightFresh || options.drivers?.playwright || new PlaywrightDriver();
        await initDriver(currentDriver);
        await executeSteps(plan, currentDriver, finalBackend, ctx, events);
      }
      return successResult(plan, finalBackend, events, fallback, aiConfig, llm);
    }

    // probe 不可用：整体回退
    fallback = { from: 'opencli', to: 'playwright', reason: probe.reason || 'opencli unavailable' };
    logger.warn?.(`[engine] opencli 不可用，整体回退 playwright: ${fallback.reason}`);
    finalBackend = 'playwright';
    currentDriver = options.drivers?.playwright || new PlaywrightDriver();
    await initDriver(currentDriver);
    await executeSteps(plan, currentDriver, finalBackend, ctx, events);
    return successResult(plan, finalBackend, events, fallback, aiConfig, llm);
  } catch (err) {
    return failureResult(err, {
      backend: finalBackend ?? 'unknown',
      fallback,
      events,
      aiConfig,
      llm,
    });
  } finally {
    await closeDriver(currentDriver, logger);
  }
}
