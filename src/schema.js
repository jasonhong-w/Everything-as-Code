/**
 * Pipeline v1 schema 常量（单一事实来源）。
 *
 * compiler.js 用这些白名单做严格校验；docs/pipeline-schema.md 是人读版本。
 */

export const VERSION = 1;

export const TOP_KEYS = Object.freeze(['version', 'name', 'config', 'params', 'steps']);
export const CONFIG_KEYS = Object.freeze(['backend', 'ai_review', 'fail_open', 'session']);
export const PARAM_TYPES = Object.freeze(['string', 'array']);
export const PARAM_DECL_KEYS = Object.freeze(['type', 'required', 'default', 'description']);
export const STEP_KEYS = Object.freeze([
  'id', 'action', 'url', 'target', 'text', 'value', 'values', 'key', 'save', 'take',
]);

export const ACTIONS = Object.freeze([
  'open', 'goto', 'click', 'fill', 'type', 'select', 'check', 'uncheck', 'press', 'hover', 'capture',
]);
export const ACTION_ALIASES = Object.freeze({ goto: 'open' });

export const NAV_ACTIONS = Object.freeze(['open']);
export const CAPTURE_ACTIONS = Object.freeze(['capture']);
export const VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const VALUE_ACTIONS = Object.freeze(['fill', 'type']);
export const SELECT_ACTIONS = Object.freeze(['select']);
export const KEY_ACTIONS = Object.freeze(['press']);
export const NO_VALUE_ACTIONS = Object.freeze(['click', 'hover', 'check', 'uncheck']);

export const BACKENDS = Object.freeze(['auto', 'opencli', 'playwright']);
export const AI_REVIEW_MODES = Object.freeze(['auto', 'on', 'off']);

export const DEFAULT_CONFIG = Object.freeze({
  backend: 'auto',
  ai_review: 'auto',
  fail_open: false,
  session: 'pipeline',
});
