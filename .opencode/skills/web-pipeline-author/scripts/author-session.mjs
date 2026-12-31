#!/usr/bin/env node
/**
 * 交互式录入会话 CLI（持久化 Chromium profile + 会话元数据文件）。
 *
 * 每个子命令是独立进程：读取 <tmpdir>/action-pipeline-author-session.json
 * （只含 userDataDir 与 currentUrl，绝不含凭据），
 * launchPersistentContext 复用登录态，执行后立即关闭。
 *
 * 用法：
 *   node author-session.mjs open <url> [--notify] [--headless]
 *   node author-session.mjs snapshot [--notify]
 *   node author-session.mjs notify [caption]
 *   node author-session.mjs perform '<step-json>' --confirm-danger [--notify]
 *   node author-session.mjs close
 *
 * stdout 只输出 JSON；告警/错误仅走 stderr 且经 redactWebhook 脱敏。
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir as osTmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  collectInteractiveElements,
  buildSnapshot,
  ALLOWED_SNAPSHOT_SCHEMES,
} from '../../../../src/snapshot.js';
import { toPlaywrightLocator, describeTarget } from '../../../../src/locator.js';
import { ACTIONS, DEFAULT_ANTD_DROPDOWN } from '../../../../src/schema.js';
import { compileYaml } from '../../../../src/compiler.js';
import { selectCustomOption } from '../../../../src/actions/select-custom.js';
import {
  AmbiguousTargetError,
  CompileError,
  DriverError,
  redactSensitiveText,
  safeErrorReason,
} from '../../../../src/errors.js';
import {
  resolveWebhookConfig,
  createWeComNotifier,
  redactWebhook,
} from '../../../../src/wecom.js';

const SESSION_FILE = 'action-pipeline-author-session.json';
const PROFILE_DIR = 'action-pipeline-author-profile';
const NETWORKIDLE_CAP_MS = 1500;
const ACTION_SETTLE_MS = 400;
const DEFAULT_WAIT_MS = 3000;

const warned = new Set();

function warnOnce(deps, key, text) {
  if (warned.has(key)) return;
  warned.add(key);
  const safe = redactWebhook(text);
  deps.logger?.warn?.(safe);
}

function parseCliArgs(args) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--notify') flags.notify = true;
    else if (arg === '--no-notify') flags.notify = false;
    else if (arg === '--headless') flags.headless = true;
    else if (arg === '--confirm-danger') flags['confirm-danger'] = true;
    else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      flags[key] = eq === -1 ? true : arg.slice(eq + 1);
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

function truthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value ?? '').trim());
}

function sessionFilePath(deps) {
  return deps.sessionPath ?? join(deps.tmpdir ?? osTmpdir(), SESSION_FILE);
}

function assertAllowedUrl(url) {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/s.exec(String(url ?? ''));
  const scheme = m ? m[1].toLowerCase() : '';
  if (!ALLOWED_SNAPSHOT_SCHEMES.includes(scheme) || !/^\/\/./.test(m[2])) {
    throw new CompileError(`URL scheme 非法: ${url}（仅允许 ${ALLOWED_SNAPSHOT_SCHEMES.join(' / ')}）`);
  }
}

function loadSession(path) {
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (!data || typeof data !== 'object') return null;
    if (typeof data.userDataDir !== 'string' || !data.userDataDir) return null;
    if (typeof data.currentUrl !== 'string' || !data.currentUrl) return null;
    return { userDataDir: data.userDataDir, currentUrl: data.currentUrl };
  } catch {
    return null;
  }
}

/** 会话文件只含 userDataDir / currentUrl / updatedAt，绝不写凭据。 */
function saveSession(path, { userDataDir, currentUrl }) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({
    userDataDir,
    currentUrl: sanitizeNavigationUrl(currentUrl),
    updatedAt: new Date().toISOString(),
  }, null, 2)}\n`, 'utf8');
}

function requireSession(path) {
  const session = loadSession(path);
  if (!session) {
    throw new CompileError('尚无录入会话，请先运行 author-session.mjs open <url>');
  }
  return session;
}

async function defaultLaunchImpl({ userDataDir, headless }) {
  const { chromium } = await import('playwright');
  return chromium.launchPersistentContext(userDataDir, { headless });
}

async function acquirePage(context) {
  if (!context) throw new DriverError('浏览器上下文不可用');
  if (typeof context.pages === 'function') {
    const pages = await context.pages();
    if (Array.isArray(pages) && pages.length) return pages[0];
  } else if (Array.isArray(context.pages) && context.pages.length) {
    return context.pages[0];
  }
  if (context.page) return context.page;
  if (typeof context.newPage === 'function') return context.newPage();
  throw new DriverError('无法获取浏览器页面');
}

function waitTimeoutFor(deps) {
  if (deps.waitTimeout !== undefined) {
    const n = Number(deps.waitTimeout);
    return Number.isFinite(n) && n >= 0 ? n : DEFAULT_WAIT_MS;
  }
  const envValue = Number(deps.env?.PIPELINE_AUTHOR_WAIT_MS);
  return Number.isFinite(envValue) && envValue > 0 ? envValue : DEFAULT_WAIT_MS;
}

async function settle(page, deps) {
  const budget = waitTimeoutFor(deps);
  if (budget <= 0) return;
  if (typeof page.waitForLoadState === 'function') {
    try {
      await page.waitForLoadState('domcontentloaded');
    } catch {}
    try {
      await page.waitForLoadState('networkidle', { timeout: Math.min(budget, NETWORKIDLE_CAP_MS) });
    } catch {}
  }
  const settleMs = Math.min(budget, ACTION_SETTLE_MS);
  if (settleMs > 0) {
    if (typeof deps.sleepImpl === 'function') await deps.sleepImpl(settleMs);
    else await new Promise((r) => setTimeout(r, settleMs));
  }
}

async function gotoAndSettle(page, url, deps) {
  assertAllowedUrl(url);
  if (typeof page.goto !== 'function') throw new DriverError('page.goto 不可用');
  await page.goto(url);
  await settle(page, deps);
}

/** 清除 query 与 hash 内 query，保留 hash 路径（SPA 路由），残余经 redactWebhook 脱敏。 */
function sanitizeNavigationUrl(url) {
  try {
    const u = new URL(url);
    u.search = '';
    u.hash = u.hash ? u.hash.split('?')[0] : '';
    return redactWebhook(u.href) ?? '';
  } catch {
    return redactWebhook(String(url ?? '')) ?? '';
  }
}

function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** readPageUrl 返回持久化用的安全 URL（保留 hash 路径，绝不含 query 凭据）。 */
function readPageUrl(page, fallback) {
  try {
    if (typeof page.url === 'function') {
      const url = page.url();
      if (typeof url === 'string' && url) return sanitizeNavigationUrl(url);
    }
  } catch {}
  return sanitizeNavigationUrl(fallback);
}

/**
 * 复用 persistent profile 时浏览器会恢复到当前页（含 hash 路由与 bizID 等 query）。
 * 仅当 live page.url() 为空或与会话 origin 不一致时才重新 goto(session.currentUrl)。
 */
async function ensureLivePage(page, sessionUrl, deps) {
  let live = '';
  try {
    if (typeof page.url === 'function') {
      const value = page.url();
      if (typeof value === 'string') live = value;
    }
  } catch {}
  if (!live || !sameOrigin(live, sessionUrl)) {
    await gotoAndSettle(page, sessionUrl, deps);
  }
  return readPageUrl(page, sessionUrl);
}

async function readPageTitle(page) {
  try {
    if (typeof page.title === 'function') {
      const title = await page.title();
      return typeof title === 'string' ? title : '';
    }
  } catch {}
  return '';
}

async function buildPageSnapshot(page, url, deps) {
  if (typeof page.evaluate !== 'function') throw new DriverError('page.evaluate 不可用');
  const raw = await page.evaluate(collectInteractiveElements);
  const pageTitle = await readPageTitle(page);
  return buildSnapshot(raw, { url, pageTitle });
}

function safeUrlForCaption(url) {
  try {
    const u = new URL(url);
    const base = `${u.origin}${u.pathname}`;
    const hashPath = u.hash ? u.hash.split('?')[0] : '';
    return hashPath ? (redactWebhook(`${base}${hashPath}`) ?? base) : base;
  } catch {
    return '(unknown-url)';
  }
}

function targetCaption(step, config) {
  if (!step?.target) return '';
  try {
    const desc = describeTarget(step.target);
    return ` target=${redactWebhook(desc, config) ?? ''}`;
  } catch {
    return '';
  }
}

function resolveNotifyConfig(deps) {
  if (deps.config !== undefined) return deps.config;
  try {
    // 仅从环境变量读取仓库外 config 文件路径；路径与文件内容绝不写入仓库或日志。
    const webhookConfigPath = String(deps.env?.PIPELINE_WEBHOOK_CONFIG_PATH ?? '').trim();
    const options = webhookConfigPath ? { webhookConfigPath } : {};
    return resolveWebhookConfig({ options, env: deps.env });
  } catch (err) {
    warnOnce(deps, 'bad-webhook-config',
      `[author-session] webhook 配置非法，跳过截图推送: ${safeErrorReason(err)}`);
    return null;
  }
}

/** 截图并经企微 webhook 发送；无凭据或失败均 fail-open（只告警，返回 false）。 */
async function maybeNotify({ page, caption, deps, config: providedConfig }) {
  const config = providedConfig === undefined ? resolveNotifyConfig(deps) : providedConfig;
  if (!config) {
    warnOnce(deps, 'no-webhook', '[author-session] 未配置企微 webhook，跳过截图推送（fail-open）');
    return false;
  }
  try {
    const notifier = createWeComNotifier({
      config,
      fetchImpl: deps.fetchImpl,
      sleepImpl: deps.sleepImpl,
      logger: deps.logger,
    });
    if (typeof page.screenshot !== 'function') throw new DriverError('page.screenshot 不可用');
    const buffer = await page.screenshot({
      type: 'jpeg',
      quality: config.quality,
      fullPage: false,
      animations: 'disabled',
    });
    const cleanCaption = redactWebhook(caption, config) ?? '';
    await notifier.sendStepScreenshot({ buffer, caption: cleanCaption });
    return true;
  } catch (err) {
    warnOnce(deps, 'notify-failed',
      `[author-session] 截图推送失败（已放行）: ${redactWebhook(safeErrorReason(err), config)}`);
    return false;
  }
}

/** 复用 compiler.js 的纯函数做白名单与字段校验。 */
function validateStep(raw) {
  let step = raw;
  if (typeof step === 'string') {
    try {
      step = JSON.parse(step);
    } catch {
      throw new CompileError('perform 的 <step-json> 不是合法 JSON');
    }
  }
  if (!step || typeof step !== 'object' || Array.isArray(step)) {
    throw new CompileError('perform 的 <step-json> 必须是对象');
  }
  if (!ACTIONS.includes(step.action)) {
    throw new CompileError(`step action 不在白名单: ${step.action}（允许: ${ACTIONS.join(', ')}）`);
  }
  if (step.action === 'check_by_values') {
    throw new CompileError('check_by_values 需要运行期传入的值，录制期无法 perform；请用 pipeline run --param 传参执行');
  }
  if (step.action === 'upload' || step.action === 'capture_text') {
    if (JSON.stringify(step).includes('${')) {
      throw new CompileError(`${step.action} 含 \${...} 参数引用，录制期无法 perform；请用字面测试路径录制后改走 pipeline run --param 传参执行`);
    }
  }
  const doc = {
    version: 1,
    name: 'author-session-step',
    config: { backend: 'playwright', ai_review: 'off' },
    steps: [step],
  };
  // JSON 是 YAML 1.2 子集；编译期完成 target/text/value 等全部规范化校验。
  const plan = compileYaml(JSON.stringify(doc));
  const normalized = plan.steps[0];
  if (normalized.action === 'open') assertAllowedUrl(normalized.url);
  return normalized;
}

/** 歧义目标绝不直接 perform：复用 toPlaywrightLocator 去掉 nth 检查匹配数。 */
async function assertUnambiguous(page, step) {
  if (!step.target || step.target.nth !== undefined) return;
  try {
    const base = { ...step.target };
    delete base.nth;
    const locator = toPlaywrightLocator(page, base);
    if (typeof locator.count !== 'function') return;
    const count = await locator.count();
    if (count > 1) {
      const err = new AmbiguousTargetError(
        `E_AMBIGUOUS_TARGET: 定位到 ${count} 个元素 (${step.id})，请先显式消歧后再 perform`,
        { stepId: step.id, count, target: step.target },
      );
      err.rule = 'E_AMBIGUOUS_TARGET';
      throw err;
    }
  } catch (err) {
    if (err instanceof AmbiguousTargetError) throw err;
    // locator 不可用时交给执行阶段自然失败
  }
}

async function executeStep(page, step, deps) {
  if (step.action === 'open') {
    await gotoAndSettle(page, step.url, deps);
    return;
  }
  const locator = toPlaywrightLocator(page, step.target);
  switch (step.action) {
    case 'click': await locator.click(); break;
    case 'fill': await locator.fill(String(step.value)); break;
    case 'type':
      if (typeof locator.pressSequentially === 'function') {
        await locator.pressSequentially(String(step.value));
      } else if (typeof locator.type === 'function') {
        await locator.type(String(step.value));
      } else {
        throw new DriverError('locator 不支持 type/pressSequentially');
      }
      break;
    case 'select': await locator.selectOption((step.values ?? [step.value]).map(String)); break;
    case 'select_custom':
      await selectCustomOption(page, step, step.dropdown ?? DEFAULT_ANTD_DROPDOWN);
      break;
    case 'upload': {
      const fileLocator = page.locator(step.file_css);
      if (typeof fileLocator?.setInputFiles !== 'function') {
        throw new DriverError('locator.setInputFiles 不可用，无法执行 upload');
      }
      const count = await fileLocator.count();
      if (count === 0) throw new DriverError(`upload 未找到文件输入控件 (${step.id})`);
      if (count > 1) {
        const err = new AmbiguousTargetError(
          `E_AMBIGUOUS_TARGET: upload 文件输入控件命中 ${count} 个 (${step.id})`,
          { stepId: step.id, count },
        );
        err.rule = 'E_AMBIGUOUS_TARGET';
        throw err;
      }
      await fileLocator.setInputFiles(String(step.value));
      break;
    }
    case 'capture_text': {
      const contentLocator = step.content_css !== undefined
        ? page.locator(step.content_css) : locator;
      const count = await contentLocator.count();
      if (count === 0) throw new DriverError(`capture_text 未找到内容 (${step.id})`);
      let text;
      if (step.content_css !== undefined) {
        if (count > 1) {
          const err = new AmbiguousTargetError(
            `E_AMBIGUOUS_TARGET: capture_text 命中 ${count} 个元素 (${step.id})`,
            { stepId: step.id, count },
          );
          err.rule = 'E_AMBIGUOUS_TARGET';
          throw err;
        }
        text = await contentLocator.innerText();
      } else {
        const texts = typeof contentLocator.allInnerTexts === 'function'
          ? await contentLocator.allInnerTexts() : [await contentLocator.innerText()];
        text = texts.join('\n');
      }
      return { text: redactSensitiveText(text), outputKey: step.output ?? step.save };
    }
    case 'check': await locator.check(); break;
    case 'uncheck': await locator.uncheck(); break;
    case 'hover': await locator.hover(); break;
    case 'press':
      if (!page.keyboard || typeof page.keyboard.press !== 'function') {
        throw new DriverError('page.keyboard.press 不可用');
      }
      await page.keyboard.press(String(step.key));
      break;
    default:
      throw new CompileError(`不支持执行 action: ${step.action}`);
  }
  await settle(page, deps);
}

async function withContext(session, deps, fn) {
  const launchImpl = deps.launchImpl ?? defaultLaunchImpl;
  const headless = Boolean(deps.flags.headless) || truthy(deps.env?.PIPELINE_AUTHOR_HEADLESS);
  const context = await launchImpl({ userDataDir: session.userDataDir, headless, env: deps.env });
  try {
    const page = await acquirePage(context);
    return await fn({ page, context });
  } finally {
    if (context && typeof context.close === 'function') {
      await context.close().catch(() => {});
    }
  }
}

/**
 * 可注入核心入口，供测试注入 mock browser/page/fetchImpl 而不启动真实浏览器。
 * @returns {Promise<object>} 直接作为 stdout JSON 输出的结果对象
 */
export async function runCommand(cmd, args = [], deps = {}) {
  warned.clear();
  const d = {
    ...deps,
    env: deps.env ?? process.env,
    logger: deps.logger ?? { warn: (msg) => process.stderr.write(`${msg}\n`) },
    flags: {},
    positionals: [],
  };
  const parsed = parseCliArgs(Array.isArray(args) ? args : (args ? [args] : []));
  d.flags = parsed.flags;
  d.positionals = parsed.positionals;
  const path = sessionFilePath(d);

  if (cmd === 'close') {
    try {
      unlinkSync(path);
    } catch (err) {
      if (err.code !== 'ENOENT') throw new DriverError(`删除会话文件失败: ${err.message}`);
    }
    return { closed: true };
  }

  if (cmd === 'open') {
    const url = d.positionals[0];
    if (!url) throw new CompileError('用法: author-session.mjs open <url> [--notify] [--headless]');
    assertAllowedUrl(url);
    const session = loadSession(path)
      ?? { userDataDir: join(d.tmpdir ?? osTmpdir(), PROFILE_DIR), currentUrl: url };
    const out = await withContext(session, d, async ({ page }) => {
      await gotoAndSettle(page, url, d);
      const currentUrl = readPageUrl(page, url);
      const snapshot = await buildPageSnapshot(page, currentUrl, d);
      const screenshotSent = d.flags.notify
        ? await maybeNotify({
          page,
          caption: `[author-session] open ${safeUrlForCaption(currentUrl)}`,
          deps: d,
        })
        : false;
      return { url: currentUrl, snapshot, screenshotSent };
    });
    saveSession(path, { userDataDir: session.userDataDir, currentUrl: out.url });
    return out;
  }

  if (cmd === 'snapshot') {
    const session = requireSession(path);
    const out = await withContext(session, d, async ({ page }) => {
      const currentUrl = await ensureLivePage(page, session.currentUrl, d);
      const snapshot = await buildPageSnapshot(page, currentUrl, d);
      const screenshotSent = d.flags.notify
        ? await maybeNotify({
          page,
          caption: `[author-session] snapshot ${safeUrlForCaption(currentUrl)}`,
          deps: d,
        })
        : false;
      return { snapshot, currentUrl, screenshotSent };
    });
    saveSession(path, { userDataDir: session.userDataDir, currentUrl: out.currentUrl });
    return { snapshot: out.snapshot, screenshotSent: out.screenshotSent };
  }

  if (cmd === 'notify') {
    const session = requireSession(path);
    return withContext(session, d, async ({ page }) => {
      const currentUrl = await ensureLivePage(page, session.currentUrl, d);
      const userCaption = d.positionals.join(' ').trim();
      const caption = userCaption
        ? `[author-session] ${userCaption}`
        : `[author-session] notify ${safeUrlForCaption(currentUrl)}`;
      const config = resolveNotifyConfig(d);
      // 用户显式提供的 caption 作为文本消息一并推送（仍经 redactWebhook 脱敏）。
      const notifyConfig = userCaption && config ? { ...config, includeCaption: true } : config;
      const screenshotSent = await maybeNotify({ page, caption, deps: d, config: notifyConfig });
      return { screenshotSent };
    });
  }

  if (cmd === 'perform') {
    if (!d.flags['confirm-danger']) {
      throw new CompileError('perform 必须显式带 --confirm-danger 才可执行');
    }
    if (!d.positionals[0]) throw new CompileError('用法: author-session.mjs perform <step-json> --confirm-danger');
    const step = validateStep(d.positionals[0]);
    const session = requireSession(path);
    const out = await withContext(session, d, async ({ page }) => {
      await ensureLivePage(page, session.currentUrl, d);
      if (step.action !== 'open') await assertUnambiguous(page, step);
      await executeStep(page, step, d);
      const currentUrl = readPageUrl(page, session.currentUrl);
      const snapshot = await buildPageSnapshot(page, currentUrl, d);
      const config = resolveNotifyConfig(d);
      const caption = `[author-session] step id=${step.id} action=${step.action}`
        + `${targetCaption(step, config)} ${safeUrlForCaption(currentUrl)}`;
      const screenshotSent = await maybeNotify({ page, caption, deps: d, config });
      return {
        step,
        event: {
          seq: step.seq,
          id: step.id,
          action: step.action,
          backend: 'playwright',
          url: currentUrl,
          textChecked: step.action !== 'open' && step.anchor !== 'none',
          ...(step.anchor === 'none' ? { anchor: 'none' } : {}),
        },
        snapshot,
        screenshotSent,
      };
    });
    saveSession(path, { userDataDir: session.userDataDir, currentUrl: out.event.url });
    return out;
  }

  throw new CompileError(`未知命令: ${cmd ?? '(空)'}（可用: open, snapshot, notify, perform, close）`);
}

// 仅在直接执行本文件时进入 CLI 入口。
const isMain = process.argv[1]
  && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const [, , cmd, ...rest] = process.argv;
  try {
    const output = await runCommand(cmd, rest);
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  } catch (err) {
    const safe = redactWebhook(safeErrorReason(err)) ?? String(err?.name ?? 'Error');
    process.stderr.write(`${JSON.stringify({
      name: err?.name ?? 'Error',
      code: err?.code ?? 1,
      ...(err?.rule ? { rule: err.rule } : {}),
      message: safe,
    })}\n`);
    process.exitCode = err?.code ?? 1;
  }
}
