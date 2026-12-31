/**
 * Read-only validation / normalization core (pure, browser-free, side-effect-free).
 *
 * Stage A: compile via compiler.js (strict schema + checksum).
 * Stage B: static lint of the normalized plan for issues that would otherwise
 *          only surface at runtime (text-anchor conflicts, empty target
 *          dimensions, unsafe URL schemes, normalization drift, ...).
 */

import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import {
  compileYaml,
  stableStringify,
  planChecksum,
  assertPlanIntegrity,
  findVarRefs,
} from './compiler.js';
import { normalizeText, TARGET_KEYS } from './locator.js';
import {
  CONFIG_KEYS, STEP_KEYS, VAR_NAME_RE, PARAM_DECL_KEYS,
  STEP_WHEN_VALUES, UPLOAD_ACTIONS, CAPTURE_TEXT_ACTIONS,
} from './schema.js';
import { errorToJSON, EXIT_CODES } from './errors.js';

export const ALLOWED_URL_SCHEMES = Object.freeze(['file', 'http', 'https']);

/** Every rule emitted by this module, with a short English description. */
export const VALIDATE_RULES = Object.freeze({
  E_COMPILE: 'Schema / compilation error reported by compileYaml',
  E_YAML: 'YAML syntax error',
  E_IO: 'File cannot be read or parsed as JSON',
  E_CHECKSUM: 'Plan checksum does not match its contents',
  E_PLAN_NORMALIZED: 'Plan is not normalized (extra keys, alias, seq or target drift)',
  E_TEXT_ANCHOR_CONFLICT: 'step.text conflicts with the displayed-text anchor read by PlaywrightDriver.readText',
  E_EMPTY_TARGET_DIMENSION: 'A string target dimension is empty or whitespace-only',
  E_URL_SCHEME: 'open step URL is missing a scheme or uses an unsupported scheme',
  E_EMPTY_STEPS: 'Pipeline has no steps',
  E_FIRST_STEP_NOT_OPEN: 'First step must be an open/navigation step',
  E_UNDEFINED_VAR: 'A ${name} / ${name[index]} reference uses a variable not declared by params or capture.save',
  E_VAR_NOT_ARRAY: 'A bare ${arr} reference in match_values requires an array variable (params type: array or capture.save)',
  E_MATCH_INVALID: 'Invalid static match / dropdown configuration for check_by_values or select_custom',
  E_PARAM_DECL: 'Invalid parameter declaration in params (name, type, required, default, description)',
  E_WHEN_INVALID: 'Invalid static when condition (must be always or execute_only)',
  E_STATIC_CSS_INVALID: 'Invalid static CSS field (file_css / content_css must be non-empty and contain no ${})',
  W_EXECUTE_ONLY_STEP: 'Step runs only in execute mode and is skipped under --dry-run',
  W_ROLE_NAME_TEXT_DIFFERS: 'role+name differs from step.text; anchor may read innerText instead',
  W_NTH_USED: 'Target uses nth; verify the match count on the live page',
  W_CSS_TARGET: 'Target uses a CSS selector instead of a semantic locator',
  W_INEFFECTIVE_EXACT: 'target.exact has no effect without name/label/text/placeholder',
  W_PRESS_TARGET_IGNORED: 'press ignores target/text at runtime (keyboard.press)',
  W_MULTIPLE_MATCH_PICK: 'check_by_values uses an explicit pick strategy to disambiguate repeated row matches',
  W_CHECK_ALL_MATCHES: 'check_by_values uses pick=all and may check multiple rows per value',
  W_STEP_ID_STYLE: 'Step id does not follow ASCII snake_case',
  W_NO_INTERACTIVE_STEPS: 'Pipeline contains only navigation steps',
  W_NO_TEXT_ANCHOR: 'Step opts out of displayed-text anchor via anchor: none; uniqueness relies on target/count',
});

const TARGET_STRING_KEYS = Object.freeze(
  TARGET_KEYS.filter((k) => !['exact', 'nth'].includes(k)),
);
const STEP_ID_STYLE = /^[A-Za-z][A-Za-z0-9_]*$/;

function diagnostic(rule, {
  severity = 'error',
  name = 'CompileError',
  code = EXIT_CODES.COMPILE,
  exitCode = code,
  message,
  path,
  stepId,
  seq,
  field,
  hint,
} = {}) {
  const d = {
    rule,
    severity,
    name,
    code,
    exitCode,
    message,
    path,
  };
  if (stepId !== undefined) d.stepId = stepId;
  if (seq !== undefined) d.seq = seq;
  if (field !== undefined) d.field = field;
  if (hint) d.hint = hint;
  return d;
}

function report(kind, source, plan, errors, warnings) {
  return {
    ok: errors.length === 0,
    kind,
    source,
    checksum: plan?.checksum ?? null,
    steps: Array.isArray(plan?.steps) ? plan.steps.length : null,
    errors,
    warnings,
  };
}

function isYamlSyntaxError(err, details) {
  return details.cause?.name === 'YAMLParseError'
    || /^YAML 解析失败/.test(String(err?.message ?? ''));
}

function compileErrorPath(details = {}) {
  const { field, seq } = details;
  if (typeof seq === 'number') {
    return field ? `steps[${seq}].${field}` : `steps[${seq}]`;
  }
  if (field) {
    if (typeof field === 'string' && field.startsWith('params.')) return field;
    if (PARAM_DECL_KEYS.includes(field)) return `params.${field}`;
    if (CONFIG_KEYS.includes(field)) return `config.${field}`;
    if (STEP_KEYS.includes(field)) return `steps.${field}`;
    return field;
  }
  return 'root';
}

function inferSeqFromYaml(yamlString, stepId) {
  if (!stepId) return undefined;
  try {
    const doc = YAML.parse(String(yamlString));
    if (doc && Array.isArray(doc.steps)) {
      const idx = doc.steps.findIndex((s) => s && typeof s === 'object' && s.id === stepId);
      if (idx >= 0) return idx;
    }
  } catch {
    // YAML already failed to parse; no step index can be inferred.
  }
  return undefined;
}

function compileDiagnostic(err, rule, { seq } = {}) {
  const info = errorToJSON(err);
  const details = err?.details || {};
  const effectiveDetails = { ...details, seq: details.seq ?? seq };
  const d = diagnostic(rule, {
    name: info.name || 'CompileError',
    code: info.code ?? EXIT_CODES.COMPILE,
    exitCode: info.code ?? EXIT_CODES.COMPILE,
    message: info.message,
    path: compileErrorPath(effectiveDetails),
    stepId: details.stepId,
    seq: effectiveDetails.seq,
    field: details.field,
  });
  if (details.cause?.message) d.hint = details.cause.message;
  else if (details.expected !== undefined || details.actual !== undefined) {
    d.hint = `expected=${details.expected}, actual=${details.actual}`;
  } else if (details.hint) d.hint = details.hint;
  return d;
}

/** 静态收集 step 的 url/value/values/match_values 中未定义或非数组的变量引用。 */
function undefinedVarDiagnostics(step, stepPath, definedVars, arrayVars = new Set()) {
  const fields = [];
  if (typeof step.url === 'string') fields.push(['url', step.url]);
  if (typeof step.value === 'string') fields.push(['value', step.value]);
  if (Array.isArray(step.values)) {
    step.values.forEach((v, i) => {
      if (typeof v === 'string') fields.push([`values[${i}]`, v]);
    });
  }
  if (Array.isArray(step.match_values)) {
    step.match_values.forEach((v, i) => {
      if (typeof v === 'string') fields.push([`match_values[${i}]`, v]);
    });
  }
  const diagnostics = [];
  for (const [field, raw] of fields) {
    let refs;
    try {
      refs = findVarRefs(raw, { stepId: step.id, seq: step.seq });
    } catch (err) {
      diagnostics.push(diagnostic('E_COMPILE', {
        message: err.message,
        path: `${stepPath}.${field}`,
        stepId: step.id,
        seq: step.seq,
        field,
      }));
      continue;
    }
    for (const ref of refs) {
      if (!definedVars.has(ref.name)) {
        diagnostics.push(diagnostic('E_UNDEFINED_VAR', {
          message: `未定义变量: ${ref.name} (step ${step.id})`,
          path: `${stepPath}.${field}`,
          stepId: step.id,
          seq: step.seq,
          field,
          hint: '先由 params 声明或在 capture 步 save 定义变量，再在 value/values/url/match_values 中以 ${name} 引用',
        }));
      } else if (field.startsWith('match_values[') && ref.index === null && !arrayVars.has(ref.name)) {
        diagnostics.push(diagnostic('E_VAR_NOT_ARRAY', {
          message: `match_values 裸变量引用要求数组: ${ref.name} (step ${step.id})`,
          path: `${stepPath}.${field}`,
          stepId: step.id,
          seq: step.seq,
          field,
          hint: '将 params.<name>.type 声明为 array，或改用 ${name[index]} 引用单个元素',
        }));
      }
    }
  }
  return diagnostics;
}

/** Human-readable report (shared by CLI and skill wrapper). */
export function formatReport(rep) {
  const lines = [];
  const kind = rep?.kind ?? 'yaml';
  const meta = [
    rep?.source ? `source=${rep.source}` : null,
    rep?.checksum ? `checksum=${rep.checksum}` : null,
    rep?.steps !== null && rep?.steps !== undefined ? `steps=${rep.steps}` : null,
  ].filter(Boolean).join(' ');
  const head = rep?.ok ? '✅ 规范化检查通过' : '❌ 规范化检查失败';
  lines.push([head, `(${kind})`, meta].filter(Boolean).join(' '));
  for (const d of rep?.errors ?? []) {
    lines.push(`错误 [${d.rule}] ${d.path}: ${d.message}`);
    if (d.hint) lines.push(`  提示: ${d.hint}`);
  }
  for (const d of rep?.warnings ?? []) {
    lines.push(`警告 [${d.rule}] ${d.path}: ${d.message}`);
    if (d.hint) lines.push(`  提示: ${d.hint}`);
  }
  return lines.join('\n');
}

function isValidStaticCss(value) {
  return typeof value === 'string' && Boolean(value.trim()) && !value.includes('${');
}

function lintPlan(plan, { kind = 'yaml', checkIntegrity = false } = {}) {
  const errors = [];
  const warnings = [];

  if (checkIntegrity) {
    try {
      assertPlanIntegrity(plan);
    } catch (err) {
      const info = errorToJSON(err);
      errors.push(diagnostic('E_CHECKSUM', {
        name: info.name,
        code: EXIT_CODES.COMPILE,
        message: info.message,
        path: 'checksum',
        hint: `expected=${err?.details?.expected ?? planChecksum(plan)}, actual=${err?.details?.actual ?? plan?.checksum}`,
      }));
      // Do not also report normalization drift caused by the same tampering.
      return report(kind, plan?.source ?? null, plan, errors, warnings);
    }

    try {
      const { version, name, config, params, steps } = plan || {};
      // Compiled steps carry a derived `seq`; compileYaml only accepts YAML-level step keys.
      const yamlInput = {
        version,
        name,
        config,
        ...(params !== undefined ? { params } : {}),
        steps: (Array.isArray(steps) ? steps : []).map(({ seq: _seq, ...rest }) => rest),
      };
      const canonical = compileYaml(stableStringify(yamlInput));
      const { checksum: _c1, source: _s1, ...canonicalRest } = canonical;
      const { checksum: _c2, source: _s2, ...actualRest } = plan;
      if (stableStringify(canonicalRest) !== stableStringify(actualRest)) {
        errors.push(diagnostic('E_PLAN_NORMALIZED', {
          message: 'plan 未归一化（存在多余字段、未归一化别名/seq 或字段含义漂移）',
          path: 'root',
          hint: '请用 compileYaml 重新生成 plan，不要手工改写字段',
        }));
      }
    } catch (err) {
      errors.push(diagnostic('E_PLAN_NORMALIZED', {
        message: 'plan 无法按规范重新编译',
        path: 'root',
        hint: err?.message,
      }));
    }
  }

  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  if (steps.length === 0) {
    errors.push(diagnostic('E_EMPTY_STEPS', {
      message: 'steps 不能为空',
      path: 'steps',
      hint: '至少需要一个 open 步骤与一个交互步骤',
    }));
  } else if (steps[0]?.action !== 'open') {
    errors.push(diagnostic('E_FIRST_STEP_NOT_OPEN', {
      message: '第一步必须是 open 导航步骤',
      path: 'steps[0].action',
      stepId: steps[0]?.id,
      seq: 0,
      field: 'action',
      hint: '在交互前先打开目标页面',
    }));
  }

  let interactiveCount = 0;
  const declaredParams = plan?.params && typeof plan.params === 'object' ? plan.params : {};
  const definedVars = new Set(Object.keys(declaredParams));
  const arrayVars = new Set(Object.entries(declaredParams)
    .filter(([, decl]) => decl?.type === 'array')
    .map(([name]) => name));
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const seq = step.seq;
    const stepPath = typeof seq === 'number' ? `steps[${seq}]` : 'steps[]';
    const target = step.target && typeof step.target === 'object' ? step.target : {};

    errors.push(...undefinedVarDiagnostics(step, stepPath, definedVars, arrayVars));

    if ('when' in step
      && (typeof step.when !== 'string' || !STEP_WHEN_VALUES.includes(step.when) || step.when.includes('${'))) {
      errors.push(diagnostic('E_WHEN_INVALID', {
        message: `when 非法: ${step.when}（允许 ${STEP_WHEN_VALUES.join('/')}）`,
        path: `${stepPath}.when`,
        stepId: step.id,
        seq,
        field: 'when',
        hint: 'when 必须静态声明，不允许变量插值',
      }));
    } else if (step.when === 'execute_only') {
      warnings.push(diagnostic('W_EXECUTE_ONLY_STEP', {
        severity: 'warning',
        code: EXIT_CODES.OK,
        exitCode: EXIT_CODES.OK,
        message: 'when=execute_only：仅 execute 模式执行，--dry-run 时跳过',
        path: `${stepPath}.when`,
        stepId: step.id,
        seq,
        field: 'when',
      }));
    }

    for (const field of ['file_css', 'content_css']) {
      if (field in step && !isValidStaticCss(step[field])) {
        errors.push(diagnostic('E_STATIC_CSS_INVALID', {
          message: `${field} 必须是非空静态 CSS 字符串且不含 \${}`,
          path: `${stepPath}.${field}`,
          stepId: step.id,
          seq,
          field,
          hint: 'CSS 必须静态固化进 plan/checksum，不能引用运行期变量',
        }));
      }
    }
    if (UPLOAD_ACTIONS.includes(step.action) && !isValidStaticCss(step.file_css)) {
      errors.push(diagnostic('E_STATIC_CSS_INVALID', {
        message: `upload 步 ${step.id} 缺少合法 file_css`,
        path: `${stepPath}.file_css`,
        stepId: step.id,
        seq,
        field: 'file_css',
      }));
    }

    if (!STEP_ID_STYLE.test(String(step.id ?? ''))) {
      warnings.push(diagnostic('W_STEP_ID_STYLE', {
        severity: 'warning',
        code: EXIT_CODES.OK,
        exitCode: EXIT_CODES.OK,
        message: `step id 建议使用 ASCII snake_case: ${step.id}`,
        path: `${stepPath}.id`,
        stepId: step.id,
        seq,
        field: 'id',
      }));
    }

    if (step.action === 'open') {
      const url = String(step.url ?? '');
      const m = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/s.exec(url);
      if (!m || !ALLOWED_URL_SCHEMES.includes(m[1].toLowerCase()) || !/^\/\/./.test(m[2])) {
        errors.push(diagnostic('E_URL_SCHEME', {
          message: `open 步骤 url 缺少合法 scheme: ${url}`,
          path: `${stepPath}.url`,
          stepId: step.id,
          seq,
          field: 'url',
          hint: `仅允许 ${ALLOWED_URL_SCHEMES.join(' / ')} scheme（例如 file:///path/to/site.html）`,
        }));
      }
      continue;
    }

    interactiveCount += 1;

    if (typeof step.text === 'string' && step.text.includes('${')) {
      errors.push(diagnostic('E_COMPILE', {
        message: `text 不允许变量插值 (${step.id})：text 是显示文字锚点`,
        path: `${stepPath}.text`,
        stepId: step.id,
        seq,
        field: 'text',
        hint: '移除 text 中的 ${...}，插值仅支持 value/values/url',
      }));
    }

    if (step.action === 'capture') {
      if (typeof step.save !== 'string' || !VAR_NAME_RE.test(step.save)) {
        errors.push(diagnostic('E_COMPILE', {
          message: `capture 步 ${step.id} 的 save 必须是合法变量名`,
          path: `${stepPath}.save`,
          stepId: step.id,
          seq,
          field: 'save',
          hint: '使用 ^[A-Za-z_][A-Za-z0-9_]*$ 格式的变量名',
        }));
      }
      if ('take' in step && (!Number.isInteger(step.take) || step.take <= 0)) {
        errors.push(diagnostic('E_COMPILE', {
          message: `capture 步 ${step.id} 的 take 必须是正整数`,
          path: `${stepPath}.take`,
          stepId: step.id,
          seq,
          field: 'take',
          hint: 'take 用于只保留前 N 个 IPv4',
        }));
      }
      if (typeof step.save === 'string' && VAR_NAME_RE.test(step.save)) {
        definedVars.add(step.save);
        arrayVars.add(step.save);
      }
    } else if (CAPTURE_TEXT_ACTIONS.includes(step.action)) {
      if (typeof step.save !== 'string' || !VAR_NAME_RE.test(step.save)) {
        errors.push(diagnostic('E_COMPILE', {
          message: `capture_text 步 ${step.id} 的 save 必须是合法变量名`,
          path: `${stepPath}.save`,
          stepId: step.id,
          seq,
          field: 'save',
          hint: '使用 ^[A-Za-z_][A-Za-z0-9_]*$ 格式的变量名',
        }));
      }
      const output = step.output ?? step.save;
      if (typeof output !== 'string' || !VAR_NAME_RE.test(output)) {
        errors.push(diagnostic('E_COMPILE', {
          message: `capture_text 步 ${step.id} 的 output 必须是合法变量名`,
          path: `${stepPath}.output`,
          stepId: step.id,
          seq,
          field: 'output',
          hint: '使用 ^[A-Za-z_][A-Za-z0-9_]*$ 格式的变量名',
        }));
      }
      if ('take' in step && (!Number.isInteger(step.take) || step.take <= 0)) {
        errors.push(diagnostic('E_COMPILE', {
          message: `capture_text 步 ${step.id} 的 take 必须是正整数`,
          path: `${stepPath}.take`,
          stepId: step.id,
          seq,
          field: 'take',
        }));
      }
      if (typeof step.save === 'string' && VAR_NAME_RE.test(step.save)) {
        definedVars.add(step.save); // 字符串变量，不加入 arrayVars
      }
    }

    for (const key of TARGET_STRING_KEYS) {
      if (key in target && !normalizeText(target[key])) {
        errors.push(diagnostic('E_EMPTY_TARGET_DIMENSION', {
          message: `target.${key} 不能为空白字符串`,
          path: `${stepPath}.target.${key}`,
          stepId: step.id,
          seq,
          field: key,
          hint: '删除该维度或提供非空文字',
        }));
      }
    }

    if (step.anchor === 'none') {
      warnings.push(diagnostic('W_NO_TEXT_ANCHOR', {
        severity: 'warning',
        code: EXIT_CODES.OK,
        exitCode: EXIT_CODES.OK,
        message: '步骤显式跳过显示文字锚点检查（anchor: none）',
        path: `${stepPath}.anchor`,
        stepId: step.id,
        seq,
        field: 'anchor',
        hint: '运行时跳过 readText/TextMismatchError；唯一性仍由 count/nth 强制保证（若 count 不可用需自行核验 target 唯一）',
      }));
    } else {
      // Exact mirror of PlaywrightDriver.readText(target).
      let expectedAnchor = null;
      if (target.label !== undefined) expectedAnchor = normalizeText(target.label);
      else if (target.placeholder !== undefined) expectedAnchor = normalizeText(target.placeholder);
      if (expectedAnchor !== null && step.text !== expectedAnchor) {
        errors.push(diagnostic('E_TEXT_ANCHOR_CONFLICT', {
          message: `显示文字锚点冲突: text="${step.text}"，readText 将读到 "${expectedAnchor}"`,
          path: `${stepPath}.text`,
          stepId: step.id,
          seq,
          field: 'text',
          hint: `将 text 改为 "${expectedAnchor}"（必须与页面显示文字一致，不得伪造）`,
        }));
      } else if (expectedAnchor === null && target.role && target.name !== undefined
        && normalizeText(target.name) !== step.text) {
        warnings.push(diagnostic('W_ROLE_NAME_TEXT_DIFFERS', {
          severity: 'warning',
          code: EXIT_CODES.OK,
          exitCode: EXIT_CODES.OK,
          message: `role+name="${target.name}" 与 text="${step.text}" 不同，readText 读取的是 innerText`,
          path: `${stepPath}.text`,
          stepId: step.id,
          seq,
          field: 'text',
          hint: '确认页面 innerText 与 text 一致',
        }));
      }
    }

    if (target.nth !== undefined) {
      warnings.push(diagnostic('W_NTH_USED', {
        severity: 'warning',
        code: EXIT_CODES.OK,
        exitCode: EXIT_CODES.OK,
        message: '使用 nth 定位歧义元素，页面结构变化可能导致错位',
        path: `${stepPath}.target.nth`,
        stepId: step.id,
        seq,
        field: 'nth',
      }));
    }
    if (target.css !== undefined) {
      warnings.push(diagnostic('W_CSS_TARGET', {
        severity: 'warning',
        code: EXIT_CODES.OK,
        exitCode: EXIT_CODES.OK,
        message: '使用 CSS 选择器，建议优先使用语义定位器',
        path: `${stepPath}.target.css`,
        stepId: step.id,
        seq,
        field: 'css',
      }));
    }
    // 扩展 W_CSS_TARGET 到静态配置中的 CSS（match/dropdown），保持 target.css 门禁不变。
    const extraCssFields = [];
    const m = step.match && typeof step.match === 'object' ? step.match : null;
    const d = step.dropdown && typeof step.dropdown === 'object' ? step.dropdown : null;
    if (m?.row && typeof m.row === 'object' && m.row.css !== undefined) extraCssFields.push(['match.row.css', m.row.css]);
    if (m?.header_css !== undefined) extraCssFields.push(['match.header_css', m.header_css]);
    if (m?.checkbox_css !== undefined) extraCssFields.push(['match.checkbox_css', m.checkbox_css]);
    if (d?.container_css !== undefined) extraCssFields.push(['dropdown.container_css', d.container_css]);
    if (d?.item_css !== undefined) extraCssFields.push(['dropdown.item_css', d.item_css]);
    if (step.file_css !== undefined) extraCssFields.push(['file_css', step.file_css]);
    if (step.content_css !== undefined) extraCssFields.push(['content_css', step.content_css]);
    for (const [field, value] of extraCssFields) {
      if (typeof value === 'string' && value.trim()) {
        warnings.push(diagnostic('W_CSS_TARGET', {
          severity: 'warning',
          code: EXIT_CODES.OK,
          exitCode: EXIT_CODES.OK,
          message: '使用 CSS 选择器，建议优先使用语义定位器',
          path: `${stepPath}.${field}`,
          stepId: step.id,
          seq,
          field,
        }));
      }
    }
    if (step.action === 'check_by_values' && m?.pick) {
      warnings.push(diagnostic('W_MULTIPLE_MATCH_PICK', {
        severity: 'warning',
        code: EXIT_CODES.OK,
        exitCode: EXIT_CODES.OK,
        message: `check_by_values 使用 pick=${m.pick} 显式消歧重复行匹配`,
        path: `${stepPath}.match.pick`,
        stepId: step.id,
        seq,
        field: 'pick',
      }));
      if (m.pick === 'all') {
        warnings.push(diagnostic('W_CHECK_ALL_MATCHES', {
          severity: 'warning',
          code: EXIT_CODES.OK,
          exitCode: EXIT_CODES.OK,
          message: 'check_by_values 使用 pick=all，每个值可能勾选多行',
          path: `${stepPath}.match.pick`,
          stepId: step.id,
          seq,
          field: 'pick',
        }));
      }
    }
    if ('exact' in target && !['name', 'label', 'text', 'placeholder'].some((k) => k in target)) {
      warnings.push(diagnostic('W_INEFFECTIVE_EXACT', {
        severity: 'warning',
        code: EXIT_CODES.OK,
        exitCode: EXIT_CODES.OK,
        message: 'target.exact 在无 name/label/text/placeholder 时不起作用',
        path: `${stepPath}.target.exact`,
        stepId: step.id,
        seq,
        field: 'exact',
      }));
    }
    if (step.action === 'press') {
      warnings.push(diagnostic('W_PRESS_TARGET_IGNORED', {
        severity: 'warning',
        code: EXIT_CODES.OK,
        exitCode: EXIT_CODES.OK,
        message: 'press 使用 keyboard.press，执行时忽略 target 与 text',
        path: stepPath,
        stepId: step.id,
        seq,
      }));
    }
  }

  if (interactiveCount === 0) {
    warnings.push(diagnostic('W_NO_INTERACTIVE_STEPS', {
      severity: 'warning',
      code: EXIT_CODES.OK,
      exitCode: EXIT_CODES.OK,
      message: '流水线没有交互步骤',
      path: 'steps',
    }));
  }

  return report(kind, plan?.source ?? null, plan, errors, warnings);
}

/** Validate a YAML string. Never throws. */
export function validateYaml(yamlString, { source = null } = {}) {
  let plan;
  try {
    plan = compileYaml(yamlString, { source });
  } catch (err) {
    const details = err?.details || {};
    const rule = details.rule || (isYamlSyntaxError(err, details) ? 'E_YAML' : 'E_COMPILE');
    const seq = inferSeqFromYaml(yamlString, details.stepId);
    return report('yaml', source, null, [compileDiagnostic(err, rule, { seq })], []);
  }
  return lintPlan(plan, { kind: 'yaml' });
}

/** Validate an already-compiled plan object (checksum + normalization + lint). Never throws. */
export function validatePlanObject(plan, { source = null } = {}) {
  // plan.source 参与 checksum，必须保留编译时的取值，不能被校验文件路径覆盖。
  const withSource = plan && typeof plan === 'object' ? { ...plan, source: plan.source ?? source ?? null } : plan;
  return lintPlan(withSource, { kind: 'plan', checkIntegrity: true });
}

/** Validate a file (.json -> plan, otherwise YAML). IO errors become E_IO diagnostics. */
export function validateFile(filePath) {
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (err) {
    const info = errorToJSON(err);
    return report('yaml', filePath, null, [diagnostic('E_IO', {
      name: info.name || 'Error',
      code: EXIT_CODES.UNKNOWN,
      exitCode: EXIT_CODES.UNKNOWN,
      message: `无法读取文件: ${filePath}`,
      path: filePath,
      hint: err?.message,
    })], []);
  }

  if (String(filePath).endsWith('.json')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      const info = errorToJSON(err);
      return report('plan', filePath, null, [diagnostic('E_IO', {
        name: info.name || 'SyntaxError',
        code: EXIT_CODES.UNKNOWN,
        exitCode: EXIT_CODES.UNKNOWN,
        message: `无效 JSON: ${filePath}`,
        path: filePath,
        hint: err?.message,
      })], []);
    }
    return validatePlanObject(parsed, { source: filePath });
  }
  return validateYaml(text, { source: filePath });
}
