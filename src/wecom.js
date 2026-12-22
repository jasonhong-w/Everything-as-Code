/**
 * 通用企微群机器人发送模块（无外部仓库依赖，无硬编码凭据）。
 *
 * 凭据只来自 setup options / 仓库外配置文件 / 环境变量；
 * 所有日志与异常文本都必须经过 redactWebhook 脱敏，且绝不写 stdout / logger.info。
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const WECOM_WEBHOOK_BASE = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send';

const WEBHOOK_HOST = 'qyapi.weixin.qq.com';
const WEBHOOK_PATH = '/cgi-bin/webhook/send';
const KEY_RE = /^[A-Za-z0-9_-]+$/;
const PLACEHOLDER_RE = /<[^>]*>|YOUR_|CHANGEME|REPLACE|TODO|xxx/i;
const MD5_RE = /^[a-fA-F0-9]{32}$/;
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

const NUMERIC_DEFAULTS = Object.freeze({
  maxRetries: 2,
  retryDelayMs: 1000,
  timeoutMs: 10000,
  maxImageBytes: 2 * 1024 * 1024,
  quality: 70,
});

const BOOLEAN_DEFAULTS = Object.freeze({
  includeCaption: false,
  failOpen: true,
  skipInitialBlank: false,
});

/** 发送失败错误；携带企微 errcode 与是否可重试标记。 */
export class NotifyError extends Error {
  constructor(message, { errcode = null, retryable = false, cause } = {}) {
    super(message);
    this.name = 'NotifyError';
    this.errcode = errcode;
    this.retryable = Boolean(retryable);
    if (cause !== undefined) this.cause = cause;
  }
}

function parseBoolean(raw, field) {
  if (typeof raw === 'boolean') return raw;
  const s = String(raw ?? '').trim().toLowerCase();
  if (TRUE_VALUES.has(s)) return true;
  if (FALSE_VALUES.has(s)) return false;
  throw new NotifyError(`${field} 必须是布尔值 (1/true/yes/on 或 0/false/no/off)`);
}

function parseNumber(raw, field) {
  const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (!Number.isFinite(n) || n < 0) {
    throw new NotifyError(`${field} 必须是非负有限数`);
  }
  return n;
}

function isPresent(value) {
  return value !== undefined && value !== null && String(value).trim() !== '';
}

function assertNotPlaceholder(text, field) {
  if (PLACEHOLDER_RE.test(String(text ?? ''))) {
    throw new NotifyError(`${field} 含占位符，请填写真实凭据`);
  }
}

function assertValidKey(key, field) {
  const value = String(key ?? '').trim();
  if (!value || !KEY_RE.test(value)) {
    throw new NotifyError(`${field} 格式非法（仅允许字母、数字、_、-）`);
  }
  assertNotPlaceholder(value, field);
  return value;
}

/** 校验并提取 webhookUrl 中的 key；拒绝端口与 userinfo，避免非常规地址透传。 */
export function parseWebhookUrl(raw) {
  const text = String(raw ?? '').trim();
  assertNotPlaceholder(text, 'webhookUrl');
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new NotifyError('webhookUrl 不是合法 URL');
  }
  if (url.protocol !== 'https:') throw new NotifyError('webhookUrl 必须使用 https');
  if (url.hostname !== WEBHOOK_HOST) throw new NotifyError('webhookUrl 主机不在允许范围');
  if (url.port !== '') throw new NotifyError('webhookUrl 不允许指定端口');
  if (url.username !== '' || url.password !== '') {
    throw new NotifyError('webhookUrl 不允许包含 userinfo');
  }
  if (url.pathname.replace(/\/+$/, '') !== WEBHOOK_PATH) {
    throw new NotifyError('webhookUrl 路径非法');
  }
  const key = url.searchParams.get('key');
  if (!key) throw new NotifyError('webhookUrl 缺少 key 参数');
  return assertValidKey(key, 'webhookUrl 的 key');
}

/** 由 webhookUrl 或 base + webhookKey 构造最终请求 URL（仅保留解析出的 key）。 */
export function buildWebhookUrl(config) {
  if (!config || typeof config !== 'object') throw new NotifyError('缺少企微 webhook 配置');
  if (isPresent(config.webhookUrl)) {
    const key = parseWebhookUrl(config.webhookUrl);
    return `${WECOM_WEBHOOK_BASE}?key=${encodeURIComponent(key)}`;
  }
  if (isPresent(config.webhookKey)) {
    const key = assertValidKey(config.webhookKey, 'webhookKey');
    return `${WECOM_WEBHOOK_BASE}?key=${encodeURIComponent(key)}`;
  }
  throw new NotifyError('缺少企微 webhook 凭据');
}

function readConfigFile(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    // 不把文件路径写进异常消息/告警，避免日志泄漏仓库外配置位置。
    throw new NotifyError('webhookConfigPath 无法读取', { cause: err });
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new NotifyError('webhookConfigPath 不是合法 JSON', { cause: err });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new NotifyError('webhookConfigPath 必须是 JSON 对象');
  }
  return parsed;
}

function pickCredentials(source) {
  if (!source || typeof source !== 'object') return null;
  const url = isPresent(source.webhookUrl) ? String(source.webhookUrl).trim() : null;
  const key = isPresent(source.webhookKey) ? String(source.webhookKey).trim() : null;
  return url || key ? { webhookUrl: url, webhookKey: key } : null;
}

/**
 * 解析配置；无任何凭据时返回 null。
 * 凭据优先级：options（含 webhookConfigPath）> PIPELINE_* > WOA_LOGIN_*。
 * 非凭据项优先级：options（含 webhookConfigPath）> 环境变量 > 默认值。
 */
export function resolveWebhookConfig({ options = {}, env = process.env } = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const e = env && typeof env === 'object' ? env : {};
  const fileConfig = isPresent(opts.webhookConfigPath)
    ? readConfigFile(String(opts.webhookConfigPath)) : {};

  const optionTier = { ...fileConfig, ...opts };
  delete optionTier.webhookConfigPath;

  const pipelineTier = {
    webhookUrl: isPresent(e.PIPELINE_WEBHOOK_URL) ? e.PIPELINE_WEBHOOK_URL : null,
    webhookKey: isPresent(e.PIPELINE_WEBHOOK_KEY) ? e.PIPELINE_WEBHOOK_KEY : null,
  };
  const compatTier = {
    webhookUrl: isPresent(e.WOA_LOGIN_WEBHOOK_URL) ? e.WOA_LOGIN_WEBHOOK_URL : null,
    webhookKey: isPresent(e.WOA_LOGIN_WEBHOOK_KEY) ? e.WOA_LOGIN_WEBHOOK_KEY : null,
  };

  const envGeneral = {};
  for (const [envName, key] of [
    ['PIPELINE_WEBHOOK_INCLUDE_CAPTION', 'includeCaption'],
    ['PIPELINE_WEBHOOK_MAX_RETRIES', 'maxRetries'],
    ['PIPELINE_WEBHOOK_RETRY_DELAY_MS', 'retryDelayMs'],
    ['PIPELINE_WEBHOOK_TIMEOUT_MS', 'timeoutMs'],
    ['PIPELINE_WEBHOOK_MAX_IMAGE_BYTES', 'maxImageBytes'],
    ['PIPELINE_WEBHOOK_FAIL_OPEN', 'failOpen'],
    ['PIPELINE_WEBHOOK_SKIP_INITIAL_BLANK', 'skipInitialBlank'],
    ['PIPELINE_WEBHOOK_QUALITY', 'quality'],
    ['PIPELINE_WEBHOOK_STRICT', 'strict'],
  ]) {
    if (isPresent(e[envName])) envGeneral[key] = e[envName];
  }

  const credentials = pickCredentials(optionTier)
    || pickCredentials(pipelineTier)
    || pickCredentials(compatTier);
  if (!credentials) return null;

  const merged = { ...envGeneral, ...optionTier, ...credentials };
  delete merged.webhookConfigPath;
  delete merged.strict;

  let webhookKey = null;
  let webhookUrl = null;
  if (isPresent(credentials.webhookKey)) {
    assertValidKey(credentials.webhookKey, 'webhookKey');
  }
  if (isPresent(merged.webhookUrl)) {
    webhookKey = parseWebhookUrl(merged.webhookUrl);
    webhookUrl = `${WECOM_WEBHOOK_BASE}?key=${encodeURIComponent(webhookKey)}`;
  } else {
    webhookKey = assertValidKey(merged.webhookKey, 'webhookKey');
    webhookUrl = `${WECOM_WEBHOOK_BASE}?key=${encodeURIComponent(webhookKey)}`;
  }

  const config = {
    webhookUrl,
    webhookKey,
    ...BOOLEAN_DEFAULTS,
    ...NUMERIC_DEFAULTS,
  };
  for (const key of Object.keys(BOOLEAN_DEFAULTS)) {
    if (isPresent(merged[key])) config[key] = parseBoolean(merged[key], key);
  }
  for (const key of Object.keys(NUMERIC_DEFAULTS)) {
    if (isPresent(merged[key])) config[key] = parseNumber(merged[key], key);
  }
  if (isPresent(optionTier.strict) || isPresent(envGeneral.strict)) {
    const strict = parseBoolean(optionTier.strict ?? envGeneral.strict, 'strict');
    config.strict = strict;
    if (strict) config.failOpen = false;
  }
  return config;
}

/** 脱敏文本：移除完整 webhook URL、key、长 base64、cookie/token 等凭据片段。 */
export function redactWebhook(text, config) {
  if (text === undefined || text === null) return undefined;
  let out = String(text);
  if (config?.webhookUrl && out.includes(config.webhookUrl)) {
    out = out.split(config.webhookUrl).join('<REDACTED_WEBHOOK_URL>');
  }
  out = out.replace(/https?:\/\/[^\s'"`<>]*(?:[?&]key=|\/webhook\/send)[^\s'"`<>]*/gi, '<REDACTED_WEBHOOK_URL>');
  out = out.replace(/(?:[?&]\s*|\b)key\s*[:=]\s*[^\s&'"`<>;,}]+/gi, '<REDACTED_KEY>');
  out = out.replace(
    /\b(?:cookie|set-cookie|authorization|token|secret|password|passwd|credential|webhook(?:[-_ ]?key)?|api[-_]?key|access[-_]?key|signature)\s*[:=]\s*[^\s;,}]+/gi,
    '<REDACTED_CREDENTIAL>',
  );
  out = out.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '<REDACTED_CREDENTIAL>');
  out = out.replace(/[A-Za-z0-9+/]{40,}={0,2}/g, '<REDACTED_BASE64>');
  if (config?.webhookKey && String(config.webhookKey).length >= 8) {
    out = out.split(config.webhookKey).join('<REDACTED_KEY>');
  }
  return out;
}

function normalizeImageInput({ buffer, base64, md5 } = {}) {
  let bytes = null;
  if (Buffer.isBuffer(buffer)) {
    bytes = buffer;
  } else if (buffer instanceof Uint8Array) {
    bytes = Buffer.from(buffer);
  } else if (typeof base64 === 'string') {
    const clean = base64.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
    bytes = Buffer.from(clean, 'base64');
  } else if (typeof buffer === 'string') {
    const clean = buffer.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
    bytes = Buffer.from(clean, 'base64');
  }
  if (!bytes || bytes.length === 0) throw new NotifyError('缺少图片数据');
  const digest = createHash('md5').update(bytes).digest('hex');
  if (isPresent(md5)) {
    const given = String(md5).trim().toLowerCase();
    if (!MD5_RE.test(given) || given !== digest) {
      throw new NotifyError('图片 md5 与字节内容不一致');
    }
  }
  return { bytes, md5: digest };
}

function safeError(err, config) {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  return redactWebhook(raw, config);
}

/**
 * 创建企微发送器。
 * postWeCom 内部按 maxRetries 重试 429/5xx/errcode=45009/网络异常，线性退避。
 */
export function createWeComNotifier({
  config,
  fetchImpl = globalThis.fetch,
  sleepImpl,
  logger,
} = {}) {
  if (!config || typeof config !== 'object') throw new NotifyError('缺少企微 webhook 配置');
  const cfg = {
    ...BOOLEAN_DEFAULTS,
    ...NUMERIC_DEFAULTS,
    ...config,
  };
  const url = buildWebhookUrl(cfg);
  if (typeof fetchImpl !== 'function') throw new NotifyError('fetchImpl 必须是函数');

  async function postWeCom(payload) {
    let lastErr = null;
    const maxAttempts = cfg.maxRetries + 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const init = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        };
        if (cfg.timeoutMs > 0 && typeof AbortSignal !== 'undefined'
          && typeof AbortSignal.timeout === 'function') {
          init.signal = AbortSignal.timeout(cfg.timeoutMs);
        }
        const resp = await fetchImpl(url, init);
        let data = null;
        try {
          data = await resp?.json?.();
        } catch {
          data = null;
        }
        const status = resp?.status;
        const errcode = data && typeof data === 'object' ? data.errcode : undefined;
        const ok = resp?.ok !== false && status !== 429
          && !(status >= 500 && status < 600) && errcode === 0;
        if (ok) return data;

        const retryable = status === 429 || (status >= 500 && status < 600)
          || errcode === 45009 || (status === undefined && errcode === undefined);
        const detail = data?.errmsg ? ` (${redactWebhook(data.errmsg, cfg)})` : '';
        lastErr = new NotifyError(
          `企微接口返回失败: status=${status ?? '?'} errcode=${errcode ?? '?'}${detail}`,
          { errcode: errcode ?? null, retryable },
        );
        if (!retryable) break;
      } catch (err) {
        lastErr = err instanceof NotifyError ? err
          : new NotifyError(`企微请求异常: ${safeError(err, cfg)}`,
            { errcode: null, retryable: true, cause: err });
        if (!lastErr.retryable) break;
      }
      if (attempt < maxAttempts - 1) {
        const delay = cfg.retryDelayMs * (attempt + 1);
        if (delay > 0 && typeof sleepImpl === 'function') await sleepImpl(delay);
      }
    }
    const finalErr = lastErr instanceof NotifyError ? lastErr
      : new NotifyError('企微发送失败', { retryable: false });
    logger?.warn?.(`[screenshot-webhook] 发送失败: ${safeError(finalErr, cfg)}`);
    throw finalErr;
  }

  async function sendText(text) {
    return postWeCom({ msgtype: 'text', text: { content: String(text ?? '') } });
  }

  async function sendImage(input = {}) {
    const { bytes, md5 } = normalizeImageInput(input);
    if (bytes.length > cfg.maxImageBytes) {
      const err = new NotifyError(`图片超过大小上限: ${bytes.length} > ${cfg.maxImageBytes}`);
      logger?.warn?.(`[screenshot-webhook] 发送失败: ${safeError(err, cfg)}`);
      throw err;
    }
    return postWeCom({
      msgtype: 'image',
      image: { base64: bytes.toString('base64'), md5 },
    });
  }

  async function sendStepScreenshot({ buffer, caption } = {}) {
    if (cfg.includeCaption && caption) {
      await sendText(redactWebhook(caption, cfg));
    }
    return sendImage({ buffer });
  }

  return { sendText, sendImage, sendStepScreenshot };
}
