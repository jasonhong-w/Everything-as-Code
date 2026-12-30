/**
 * 流水线错误类型与退出码。
 *
 * 每个错误实例都带有：
 *  - name: 类名（便于结构化日志）
 *  - code: 与 CLI 退出码对齐的数字
 *  - details: 附加上下文（stepId/seq/expected/actual/cause ...）
 *  - toJSON(): 可安全 JSON 序列化的表示（Error 会被压成 {name,message,code}）
 */

/** 退出码常量表。 */
export const EXIT_CODES = Object.freeze({
  OK: 0,
  DRIVER: 1,
  UNKNOWN: 1,
  COMPILE: 2,
  TEXT_MISMATCH: 10,
  AMBIGUOUS_TARGET: 11,
  AI_REVIEW: 20,
  AI_REVIEW_CONFIG: 21,
  BACKEND: 30,
  PLUGIN: 40,
});

/** 基类。子类通过静态 code 字段声明自己的退出码。 */
export class PipelineError extends Error {
  static code = EXIT_CODES.UNKNOWN;

  constructor(message, details = {}) {
    super(message);
    this.name = new.target.name;
    this.code = new.target.code;
    this.details = details || {};
    // 常用上下文字段提升到顶层，方便调用方 err.stepId 直接读取。
    for (const key of [
      'stepId', 'seq', 'expected', 'actual', 'count', 'target',
      'cause', 'category', 'raw', 'hint', 'outcome', 'errorCode',
      'model', 'finishReason',
    ]) {
      if (key in this.details) this[key] = this.details[key];
    }
    if (this.details.cause && !this.cause) this.cause = this.details.cause;
  }

  toJSON() {
    const out = { name: this.name, code: this.code, message: this.message };
    for (const [key, value] of Object.entries(this.details || {})) {
      if (value instanceof Error) {
        out[key] = {
          name: value.name,
          message: value.message,
          code: value.code ?? undefined,
        };
      } else {
        out[key] = value;
      }
    }
    return out;
  }
}

/** 驱动层错误（命令失败、输出异常等），退出码 1。 */
export class DriverError extends PipelineError {
  static code = EXIT_CODES.DRIVER;
}

/** 编译期错误，退出码 2。 */
export class CompileError extends PipelineError {
  static code = EXIT_CODES.COMPILE;
}

/** 文字锚点不匹配，退出码 10。 */
export class TextMismatchError extends PipelineError {
  static code = EXIT_CODES.TEXT_MISMATCH;
}

/** 语义定位命中多个元素，退出码 11。 */
export class AmbiguousTargetError extends PipelineError {
  static code = EXIT_CODES.AMBIGUOUS_TARGET;
}

/** AI 复核报错或复核判定异常，退出码 20。 */
export class AIReviewError extends PipelineError {
  static code = EXIT_CODES.AI_REVIEW;
}

/** AI 复核配置错误（如显式 on 但没有 apiKey），退出码 21。 */
export class AIReviewConfigError extends PipelineError {
  static code = EXIT_CODES.AI_REVIEW_CONFIG;
}

/** 后端不可用（opencli / Browser Bridge down），退出码 30。 */
export class BackendUnavailableError extends PipelineError {
  static code = EXIT_CODES.BACKEND;
}

/** 整体回退的说明性错误，退出码 30（通常作为事件记录，不直接抛出）。 */
export class BackendFallbackError extends PipelineError {
  static code = EXIT_CODES.BACKEND;
}

const SENSITIVE_PATTERNS = [
  /\b(?:cookie|set-cookie|authorization|token|secret|password|passwd|credential|webhook|api[-_]?key|access[-_]?key|signature)\s*[:=]\s*[^\s;,}]+/gi,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,
  /[?&](?:key|token|secret|signature|sign|access_token|code)=[^\s&'"`<>]+/gi,
  /\b[A-Za-z0-9+/]{24,}={0,2}\b/g,
];

/** 脱敏文本：移除凭据、Cookie、Webhook key、长 base64 片段与多行堆栈。 */
export function sanitizePluginText(value) {
  if (value === undefined || value === null) return undefined;
  let text = String(value).split(/\r?\n/)[0];
  for (const re of SENSITIVE_PATTERNS) text = text.replace(re, '[redacted]');
  if (text.length > 300) text = `${text.slice(0, 300)}…`;
  return text;
}

/**
 * 文本返回值的凭据脱敏：保留换行，不引入堆栈信息，超长截断。
 * 与 SENSITIVE_PATTERNS 同构，但面向多行正文与更长的输出上限。
 */
export const DEFAULT_MAX_OUTPUT_CHARS = 65536;
const MULTILINE_SENSITIVE_PATTERNS = [
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,
  /[?&](?:key|token|secret|signature|sign|access_token|code)=[^\s&'"`<>\r\n]+/gi,
  /\b(?:key|cookie|set-cookie|authorization|token|secret|password|passwd|credential|webhook|api[-_]?key|access[-_]?key|signature)\s*[:=]\s*[^\s;,}\r\n]+/gi,
  /\b(?=[A-Za-z0-9+/]*[a-z])(?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*\d)[A-Za-z0-9+/]{24,}={0,2}\b/g,
];

export function redactSensitiveText(text, { maxChars = DEFAULT_MAX_OUTPUT_CHARS } = {}) {
  let out = String(text ?? '');
  for (const re of MULTILINE_SENSITIVE_PATTERNS) out = out.replace(re, '[redacted]');
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_OUTPUT_CHARS;
  const marker = '\n[redacted-truncated]';
  if (out.length > limit) {
    out = `${out.slice(0, Math.max(0, limit - marker.length))}${marker}`;
  }
  return out;
}

/** 脱敏绝对/Windows 文件路径；用于日志、actionLog 与错误消息。 */
export function redactFilePath(value) {
  if (value === undefined || value === null) return value;
  let text = String(value);
  text = text.replace(/\b[A-Za-z]:[\\/][^\s"'<>`;,)\]]+/g, '[redacted-file-path]');
  text = text.replace(
    /(^|[\s"'=(\[,])(?:\/[^\s"'<>`;,)\]]+)+/g,
    '$1[redacted-file-path]',
  );
  return text;
}

/** 从任意异常提取不含堆栈/凭据的简短原因。 */
export function safeErrorReason(err) {
  if (err instanceof Error) {
    const name = err.name || 'Error';
    const message = sanitizePluginText(err.message);
    return message ? `${name}: ${message}` : name;
  }
  return sanitizePluginText(err);
}

/** 插件加载/执行错误，退出码 40。details 仅含脱敏后的 {plugin, hook, cause}。 */
export class PluginError extends PipelineError {
  static code = EXIT_CODES.PLUGIN;

  constructor(message, details = {}) {
    const d = details || {};
    const safe = {};
    if (d.plugin !== undefined) safe.plugin = sanitizePluginText(d.plugin);
    if (d.hook !== undefined) safe.hook = sanitizePluginText(d.hook);
    if (d.cause !== undefined) safe.cause = safeErrorReason(d.cause);
    super(sanitizePluginText(message) ?? '插件错误', safe);
  }
}

/** 从任意错误生成结构化对象。 */
export function errorToJSON(err) {
  if (err instanceof PipelineError) return err.toJSON();
  if (err instanceof Error) {
    return { name: err.name, code: EXIT_CODES.UNKNOWN, message: err.message };
  }
  return { name: 'Error', code: EXIT_CODES.UNKNOWN, message: String(err) };
}
