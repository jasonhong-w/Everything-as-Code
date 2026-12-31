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
  'match', 'match_values', 'dropdown', 'when', 'file_css', 'content_css', 'output', 'anchor',
]);
/** Displayed-text anchor opt-out modes (only none); target/count uniqueness still applies. */
export const ANCHOR_MODES = Object.freeze(['none']);

export const ACTIONS = Object.freeze([
  'open', 'goto', 'click', 'fill', 'type', 'select', 'select_custom', 'check_by_values',
  'check', 'uncheck', 'press', 'hover', 'capture', 'upload', 'capture_text',
]);
export const ACTION_ALIASES = Object.freeze({ goto: 'open' });

/** 公共步字段 when：默认 always，省略时不写入 plan（保证旧 plan checksum 不变）。 */
export const STEP_WHEN_VALUES = Object.freeze(['always', 'execute_only']);
export const NAV_ACTIONS = Object.freeze(['open']);
export const CAPTURE_ACTIONS = Object.freeze(['capture']);
export const UPLOAD_ACTIONS = Object.freeze(['upload']);
export const CAPTURE_TEXT_ACTIONS = Object.freeze(['capture_text']);
/** 允许 count(target)>1 的多匹配动作（capture 仍按 IPv4 提取）。 */
export const MULTI_MATCH_ACTIONS = Object.freeze(['capture', 'capture_text']);
export const VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const VALUE_ACTIONS = Object.freeze(['fill', 'type', 'select_custom', 'upload']);
export const SELECT_ACTIONS = Object.freeze(['select']);
export const CUSTOM_SELECT_ACTIONS = Object.freeze(['select_custom']);
export const ARRAY_MATCH_ACTIONS = Object.freeze(['check_by_values']);
export const KEY_ACTIONS = Object.freeze(['press']);
export const NO_VALUE_ACTIONS = Object.freeze(['click', 'hover', 'check', 'uncheck']);

/** check_by_values.match 的静态字段（固定键序，全部进入 plan/checksum）。 */
export const MATCH_KEYS = Object.freeze([
  'row', 'value_header', 'header_css', 'checkbox_css', 'pick', 'contains', 'value_pattern',
]);
export const DROPDOWN_KEYS = Object.freeze(['container_css', 'item_css']);
export const PICK_VALUES = Object.freeze(['first', 'last', 'all']);
export const DEFAULT_ANTD_DROPDOWN = Object.freeze({
  container_css: '.ant-select-dropdown:not(.ant-select-dropdown-hidden)',
  item_css: '.ant-select-item-option',
});

/** 每个动作允许的 step 字段白名单（不含公共的 id/action）。 */
export const STEP_FIELDS_BY_ACTION = Object.freeze({
  open: Object.freeze(['url']),
  click: Object.freeze(['target', 'text', 'anchor']),
  hover: Object.freeze(['target', 'text', 'anchor']),
  check: Object.freeze(['target', 'text', 'anchor']),
  uncheck: Object.freeze(['target', 'text', 'anchor']),
  fill: Object.freeze(['target', 'text', 'anchor', 'value']),
  type: Object.freeze(['target', 'text', 'anchor', 'value']),
  select_custom: Object.freeze(['target', 'text', 'anchor', 'value', 'dropdown']),
  select: Object.freeze(['target', 'text', 'anchor', 'value', 'values']),
  press: Object.freeze(['target', 'text', 'anchor', 'key']),
  capture: Object.freeze(['target', 'text', 'anchor', 'save', 'take']),
  check_by_values: Object.freeze(['target', 'text', 'anchor', 'match', 'match_values']),
  upload: Object.freeze(['target', 'text', 'anchor', 'value', 'file_css']),
  capture_text: Object.freeze(['target', 'text', 'anchor', 'save', 'take', 'output', 'content_css']),
});

export const BACKENDS = Object.freeze(['auto', 'opencli', 'playwright']);
export const AI_REVIEW_MODES = Object.freeze(['auto', 'on', 'off']);

export const DEFAULT_CONFIG = Object.freeze({
  backend: 'auto',
  ai_review: 'auto',
  fail_open: false,
  session: 'pipeline',
});
