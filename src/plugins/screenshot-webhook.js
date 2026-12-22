/**
 * 内置执行侧插件：每步执行前截图并推送到企微群机器人。
 *
 * 关键约束：
 *  - 只通过 ctx.logger.warn 输出告警（CLI logger=console → stderr），绝不污染 --json stdout；
 *  - 默认 fail-open，strict 时抛 PluginError（退出码 40）；
 *  - caption 仅含 seq/id/action 与脱敏后的 target 描述，绝不含 value/values/url/cookie/key。
 */

import { PluginError, safeErrorReason, sanitizePluginText } from '../errors.js';
import { describeTarget } from '../locator.js';
import {
  resolveWebhookConfig,
  createWeComNotifier,
  redactWebhook,
} from '../wecom.js';

const PLUGIN_NAME = 'screenshot-webhook';
const STATE_KEY = PLUGIN_NAME;

const state = {
  config: null,
  notifier: null,
  setupWarned: false,
};

function warnOnce(ns, category, logger, message) {
  if (!logger || typeof logger.warn !== 'function') return;
  if (!ns.warned) ns.warned = new Set();
  if (ns.warned.has(category)) return;
  ns.warned.add(category);
  logger.warn(redactWebhook(message, state.config));
}

function namespace(ctx) {
  const pluginState = ctx?.pluginState;
  if (!pluginState || typeof pluginState !== 'object') return {};
  if (!pluginState[STATE_KEY] || typeof pluginState[STATE_KEY] !== 'object') {
    pluginState[STATE_KEY] = {};
  }
  return pluginState[STATE_KEY];
}

function buildCaption(step, config) {
  const seq = step?.seq ?? '';
  const id = step?.id ?? '';
  const action = step?.action ?? '';
  let targetDesc = '';
  if (step?.target) {
    try {
      targetDesc = describeTarget(step.target);
    } catch {
      targetDesc = '(invalid-target)';
    }
  }
  const clean = redactWebhook(sanitizePluginText(targetDesc) ?? '', config) ?? '';
  const parts = [
    '[screenshot-webhook]',
    `seq=${seq}`,
    `id=${sanitizePluginText(id) ?? ''}`,
    `action=${sanitizePluginText(action) ?? ''}`,
  ];
  if (clean) parts.push(`target=${clean}`);
  return parts.join(' ');
}

function isInitialBlank(ctx, ns) {
  if (!state.config?.skipInitialBlank || (ns.seenSteps ?? 0) > 1) return false;
  let pageUrl = '';
  try {
    if (typeof ctx.page?.url === 'function') pageUrl = String(ctx.page.url() ?? '');
  } catch {
    pageUrl = '';
  }
  return ctx.step?.action === 'open' || pageUrl === 'about:blank' || pageUrl === '';
}

/** 可供测试注入 fetchImpl/env/logger/config 的 setup 实现。 */
export function setupScreenshotWebhook(options = {},
  { logger, fetchImpl, sleepImpl, env, config: providedConfig } = {}) {
  state.config = null;
  state.notifier = null;
  state.setupWarned = false;

  const opts = options && typeof options === 'object' ? options : {};
  let config;
  try {
    config = providedConfig !== undefined
      ? providedConfig : resolveWebhookConfig({ options: opts, env });
  } catch (err) {
    const strict = /^(1|true|yes|on)$/i.test(String(opts.strict ?? ''))
      || /^(1|true|yes|on)$/i.test(String(env?.PIPELINE_WEBHOOK_STRICT ?? ''));
    const reason = redactWebhook(safeErrorReason(err), null);
    if (strict) {
      throw new PluginError(`截图 webhook 配置非法: ${reason}`,
        { plugin: PLUGIN_NAME, hook: 'setup', cause: err });
    }
    if (!state.setupWarned) {
      state.setupWarned = true;
      logger?.warn?.(`[${PLUGIN_NAME}] 配置非法，已禁用截图推送: ${reason}`);
    }
    return null;
  }

  if (!config) {
    if (!state.setupWarned) {
      state.setupWarned = true;
      logger?.warn?.(`[${PLUGIN_NAME}] 未配置企微 webhook 凭据，已禁用截图推送（fail-open）`);
    }
    return null;
  }

  const notifierOptions = { config };
  if (fetchImpl !== undefined) notifierOptions.fetchImpl = fetchImpl;
  if (sleepImpl !== undefined) notifierOptions.sleepImpl = sleepImpl;
  if (logger !== undefined) notifierOptions.logger = logger;

  state.config = config;
  state.notifier = createWeComNotifier(notifierOptions);
  return config;
}

async function beforeStep(ctx) {
  const ns = namespace(ctx);
  ns.seenSteps = (ns.seenSteps ?? 0) + 1;
  if (!state.notifier || !state.config) return;

  const config = state.config;
  const logger = ctx?.logger;
  try {
    if (ctx.backend !== 'playwright' || !ctx.page
      || typeof ctx.page.screenshot !== 'function') {
      warnOnce(ns, 'skip-backend', logger,
        `[${PLUGIN_NAME}] 非 playwright 页面，跳过截图推送`);
      return;
    }
    if (isInitialBlank(ctx, ns)) {
      warnOnce(ns, 'skip-initial-blank', logger,
        `[${PLUGIN_NAME}] 跳过初始空白页截图`);
      return;
    }

    const buffer = await ctx.page.screenshot({
      type: 'jpeg',
      quality: config.quality,
      fullPage: false,
      animations: 'disabled',
    });
    const caption = buildCaption(ctx.step, config);
    await state.notifier.sendStepScreenshot({ buffer, caption });
  } catch (err) {
    const reason = redactWebhook(safeErrorReason(err), config);
    if (config.failOpen === false) {
      throw new PluginError(`截图 webhook 发送失败: ${reason}`, {
        plugin: PLUGIN_NAME,
        hook: 'beforeStep',
        cause: err,
      });
    }
    warnOnce(ns, 'send-failed', logger,
      `[${PLUGIN_NAME}] 截图发送失败，已放行: ${reason}`);
  }
}

const plugin = {
  name: PLUGIN_NAME,
  version: '1.0.0',
  failOpen: true,
  setup(options, { logger } = {}) {
    const env = process.env;
    const opts = options && typeof options === 'object' ? options : {};
    let config;
    try {
      config = resolveWebhookConfig({ options: opts, env });
      // failOpen 与生效配置对齐：strict=1 与 failOpen=false 均使插件 fail-closed。
      plugin.failOpen = config ? config.failOpen !== false : true;
    } catch {
      config = undefined;
      // 凭据非法：先按 strict 对齐，确保 setup 抛错时 loadPlugins 不将其降级为告警。
      const rawStrict = opts.strict ?? env.PIPELINE_WEBHOOK_STRICT;
      plugin.failOpen = !/^(1|true|yes|on)$/i.test(String(rawStrict ?? '').trim());
    }
    // 传递 env，使仅来自环境变量的 strict 在非法凭据时也能触发 PluginError(40)。
    setupScreenshotWebhook(opts, { logger, env, config });
  },
  hooks: { beforeStep },
};

export default plugin;
