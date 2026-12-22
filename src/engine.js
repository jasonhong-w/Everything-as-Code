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

import { assertPlanIntegrity, resolveParams, resolveStep } from './compiler.js';
import { normalizeText } from './locator.js';
import {
  TextMismatchError,
  AmbiguousTargetError,
  BackendUnavailableError,
  DriverError,
  PluginError,
  errorToJSON,
  EXIT_CODES,
} from './errors.js';
import { invokeHooks } from './plugin.js';
import { aiReviewStep } from './review.js';
import { OpenCliDriver } from './drivers/opencli.js';
import { PlaywrightDriver } from './drivers/playwright.js';

const NO_REVIEW_NAV = Object.freeze({ skipped: true, reason: 'NAVIGATION' });
const NO_REVIEW_OPENCLI = Object.freeze({ skipped: true, reason: 'OPENCLI_BACKEND' });
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;

/** 从文本数组中提取合法 IPv4（逐段 0-255），去重保序。 */
export function extractIPv4(texts) {
  const ips = [];
  const seen = new Set();
  for (const text of texts || []) {
    for (const m of String(text ?? '').matchAll(IPV4_RE)) {
      const ip = m[0];
      if (!ip.split('.').every((part) => Number(part) <= 255)) continue;
      if (!seen.has(ip)) {
        seen.add(ip);
        ips.push(ip);
      }
    }
  }
  return ips;
}

/** 关闭 driver 前读取最终 URL；异常或不可用返回 null。 */
async function readFinalUrl(driver) {
  if (!driver || typeof driver.currentUrl !== 'function') return null;
  try {
    const url = await driver.currentUrl();
    return typeof url === 'string' ? url : null;
  } catch {
    return null;
  }
}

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

/** 传给插件的只读 options 视图：剔除驱动实例与凭据。 */
function publicOptions(options) {
  const {
    plugins, drivers, probe, spawnImpl, aiReviewConfig, logger, params, vars, // eslint-disable-line no-unused-vars
    ...rest
  } = options;
  const safeAi = aiReviewConfig
    ? { mode: aiReviewConfig.mode, failOpen: aiReviewConfig.failOpen }
    : undefined;
  return { ...rest, ...(safeAi ? { aiReviewConfig: safeAi } : {}) };
}

/** 执行一条流水线的全部步骤，事件写入 events（失败时也保留已执行步骤）。 */
async function executeSteps(plan, driver, backend, ctx, events, emitHook) {
  const { aiConfig, llm, logger, vars } = ctx;

  for (const rawStep of plan.steps) {
    const step = resolveStep(rawStep, vars);
    const base = { seq: step.seq, id: step.id, action: step.action, backend };

    await emitHook('beforeStep', { step, event: null, vars });

    let event;
    if (step.action === 'open') {
      await driver.open({ url: step.url });
      event = { ...base, textChecked: false, aiReview: { ...NO_REVIEW_NAV } };
      events.push(event);
    } else {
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

      // 2) 唯一性检查（capture 允许命中多个元素）
      const count = await driver.count(step.target, step);
      if (step.action !== 'capture'
        && typeof count === 'number' && count > 1 && step.target.nth === undefined) {
        throw new AmbiguousTargetError(
          `定位到 ${count} 个元素 (${step.id})，请提供更具体的 target 或指定 nth`,
          { stepId: step.id, seq: step.seq, count, target: step.target },
        );
      }

      // 3) 执行动作（先登记事件，便于 AI 复核失败时也能看到已执行到哪一步）
      event = { ...base, textChecked: true, aiReview: null };
      events.push(event);
      if (step.action === 'capture') {
        const texts = await driver.capture(step.target);
        const ips = extractIPv4(texts);
        if (ips.length === 0) {
          throw new DriverError(`未捕获到 IPv4 (${step.id})`, { stepId: step.id, seq: step.seq });
        }
        vars[step.save] = step.take === undefined ? ips : ips.slice(0, step.take);
      } else {
        await driver.perform(step);
      }

      // 4) AI 复核：仅 playwright 路径
      if (backend === 'playwright') {
        event.aiReview = await aiReviewStep({
          driver, llm, step, config: aiConfig, logger,
        });
      } else {
        event.aiReview = { ...NO_REVIEW_OPENCLI };
      }
    }

    await emitHook('afterStep', { step, event, vars });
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

function successResult(plan, backend, events, fallback, aiConfig, llm, finalUrl) {
  return {
    ok: true,
    name: plan.name,
    checksum: plan.checksum,
    backend,
    stepsExecuted: events.length,
    events,
    fallback,
    aiReviewSkipped: summarizeAiReview(events, backend, aiConfig, llm),
    finalUrl,
  };
}

function failureResult(err, { backend, fallback, events, aiConfig, llm, finalUrl }) {
  return {
    ok: false,
    backend,
    stepsExecuted: events.length,
    events,
    fallback,
    aiReviewSkipped: summarizeAiReview(events, backend, aiConfig, llm),
    error: errorToJSON(err),
    exitCode: err?.code ?? EXIT_CODES.UNKNOWN,
    finalUrl,
  };
}

/**
 * @param {object} plan 已编译且带 checksum 的 plan
 * @param {object} options
 *   backend, aiReviewConfig:{mode,failOpen,llm,llmConfig}, drivers:{opencli,playwright},
 *   probe, spawnImpl, logger, plugins
 */
export async function runPipeline(plan, options = {}) {
  const logger = options.logger ?? console;
  const events = [];
  let vars = {};
  const pluginState = {};
  const pluginErrors = [];
  const plugins = Array.isArray(options.plugins) ? options.plugins : [];
  const hookState = {
    plan,
    backend: null,
    options: publicOptions(options),
    logger,
    driver: null,
    page: null,
    context: null,
    step: null,
    event: null,
    vars,
    events,
    result: null,
    error: null,
    pluginState,
  };

  async function emitHook(hookName, patch = {}, hookOptions = {}) {
    if (plugins.length === 0) return [];
    Object.assign(hookState, { step: null, event: null }, patch, {
      backend: finalBackend,
      driver: currentDriver,
      page: currentDriver?.page ?? null,
      context: currentDriver?.context ?? null,
    });
    try {
      const errs = await invokeHooks(plugins, hookName, hookState, {
        failOpen: hookOptions.failOpen ?? false,
        logger,
      });
      pluginErrors.push(...errs);
      return errs;
    } catch (err) {
      pluginErrors.push({
        plugin: err instanceof PluginError ? err.details?.plugin : '(unknown)',
        hook: err instanceof PluginError ? err.details?.hook : hookName,
        message: err?.message ?? String(err),
      });
      throw err;
    }
  }

  async function prepareDriver(driver) {
    currentDriver = driver;
    await initDriver(currentDriver);
    await emitHook('afterDriverInit');
  }

  let finalBackend = null;
  let fallback = null;
  let currentDriver = null;
  let aiConfig = { mode: 'auto', failOpen: false, ...(options.aiReviewConfig || {}) };
  let llm = aiConfig.llm ?? null;
  let result = null;

  try {
    assertPlanIntegrity(plan);
    vars = resolveParams(plan, options);
    hookState.vars = vars;
    await emitHook('beforeRun');

    const backendOpt = options.backend || plan.config?.backend || 'auto';
    const session = plan.config?.session || 'pipeline';
    const ctx = { aiConfig, llm, logger, vars };

    if (backendOpt === 'playwright') {
      finalBackend = 'playwright';
      await prepareDriver(options.drivers?.playwright || new PlaywrightDriver());
      await executeSteps(plan, currentDriver, finalBackend, ctx, events, emitHook);
      result = successResult(plan, finalBackend, events, fallback, aiConfig, llm, await readFinalUrl(currentDriver));
    } else if (backendOpt === 'opencli') {
      finalBackend = 'opencli';
      await prepareDriver(options.drivers?.opencli || new OpenCliDriver({ session }));
      await executeSteps(plan, currentDriver, finalBackend, ctx, events, emitHook);
      result = successResult(plan, finalBackend, events, fallback, aiConfig, llm, await readFinalUrl(currentDriver));
    } else {
      // ---- auto: 先探测 opencli ----
      const probe = options.probe
        ? await options.probe()
        : await OpenCliDriver.probe({ spawnImpl: options.spawnImpl });

      if (probe.available) {
        finalBackend = 'opencli';
        await prepareDriver(options.drivers?.opencli || new OpenCliDriver({ session }));
        try {
          await executeSteps(plan, currentDriver, finalBackend, ctx, events, emitHook);
        } catch (err) {
          if (!isFallbackable(err)) throw err;
          logger.warn?.(`[engine] opencli 执行失败，整体回退 playwright: ${err.message}`);
          fallback = { from: 'opencli', to: 'playwright', reason: err.message };
          await closeDriver(currentDriver, logger);
          currentDriver = null;
          events.length = 0; // 从头重跑
          finalBackend = 'playwright';
          await prepareDriver(options.drivers?.playwrightFresh
            || options.drivers?.playwright || new PlaywrightDriver());
          await executeSteps(plan, currentDriver, finalBackend, ctx, events, emitHook);
        }
      } else {
        // probe 不可用：整体回退
        fallback = { from: 'opencli', to: 'playwright', reason: probe.reason || 'opencli unavailable' };
        logger.warn?.(`[engine] opencli 不可用，整体回退 playwright: ${fallback.reason}`);
        finalBackend = 'playwright';
        await prepareDriver(options.drivers?.playwright || new PlaywrightDriver());
        await executeSteps(plan, currentDriver, finalBackend, ctx, events, emitHook);
      }
      result = successResult(plan, finalBackend, events, fallback, aiConfig, llm, await readFinalUrl(currentDriver));
    }
  } catch (err) {
    await emitHook('onError', { error: err }, { failOpen: true });
    result = failureResult(err, {
      backend: finalBackend ?? 'unknown',
      fallback,
      events,
      aiConfig,
      llm,
      finalUrl: await readFinalUrl(currentDriver),
    });
  } finally {
    if (result) {
      if (pluginErrors.length) result.pluginErrors = [...pluginErrors];
      hookState.result = result;
      try {
        await emitHook('afterRun', { result }, { failOpen: true });
      } catch (err) {
        logger?.warn?.(`[plugin] afterRun 异常已忽略: ${err?.message}`);
      }
      if (pluginErrors.length) result.pluginErrors = [...pluginErrors];
      else delete result.pluginErrors;
    }
    await closeDriver(currentDriver, logger);
  }
  return result;
}
