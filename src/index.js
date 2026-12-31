/** 公共 API 汇总入口。 */

export {
  compileYaml,
  compileFile,
  normalizeParams,
  resolveParams,
  stableStringify,
  planChecksum,
  assertPlanIntegrity,
} from './compiler.js';

export {
  VERSION, TOP_KEYS, CONFIG_KEYS, PARAM_TYPES, PARAM_DECL_KEYS, STEP_KEYS, ANCHOR_MODES, ACTIONS, ACTION_ALIASES,
  NAV_ACTIONS, VALUE_ACTIONS, SELECT_ACTIONS, KEY_ACTIONS, NO_VALUE_ACTIONS,
  BACKENDS, AI_REVIEW_MODES, DEFAULT_CONFIG,
} from './schema.js';

export { runPipeline } from './engine.js';
export { loadPlugins, invokeHooks, HOOK_NAMES } from './plugin.js';
export { resolveLlmConfig, DEFAULT_BASE_URL, DEFAULT_LLM, stripJsoncComments } from './config.js';
export { LlmVisionClient, parseReviewResponse, buildReviewPrompt, ReviewParseError } from './llm.js';
export { aiReviewStep } from './review.js';

export {
  PipelineError,
  CompileError,
  TextMismatchError,
  AmbiguousTargetError,
  AIReviewError,
  AIReviewConfigError,
  BackendUnavailableError,
  BackendFallbackError,
  DriverError,
  PluginError,
  EXIT_CODES,
  errorToJSON,
} from './errors.js';

export { Driver } from './drivers/driver.js';
export { OpenCliDriver } from './drivers/opencli.js';
export { PlaywrightDriver } from './drivers/playwright.js';
export { FakeDriver } from './drivers/fake.js';

export {
  normalizeTarget,
  normalizeText,
  describeTarget,
  toOpenCliSelector,
  toOpenCliFlags,
  toPlaywrightLocator,
  parseTargetShorthand,
  targetDimensionCount,
  isSpecificTarget,
  TARGET_KEYS,
  DIMENSION_KEYS,
} from './locator.js';

export {
  VALIDATE_RULES,
  validateYaml,
  validatePlanObject,
  validateFile,
  formatReport,
} from './validate.js';

export {
  collectInteractiveElements,
  buildSnapshot,
  snapshotUrl,
  ALLOWED_SNAPSHOT_SCHEMES,
} from './snapshot.js';

export {
  WECOM_WEBHOOK_BASE,
  resolveWebhookConfig,
  createWeComNotifier,
  NotifyError,
} from './wecom.js';
