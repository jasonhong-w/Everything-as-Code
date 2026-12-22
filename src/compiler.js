/**
 * YAML -> 稳定编译产物（plan JSON）。
 *
 * “稳定无歧义” = 归一化字段顺序 + checksum + 语义定位器 + 执行期唯一性检查
 *                + 文字锚点 + 严格白名单。
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import YAML from 'yaml';
import { CompileError, DriverError } from './errors.js';
import { normalizeTarget, normalizeText, isSpecificTarget } from './locator.js';
import {
  VERSION,
  TOP_KEYS,
  CONFIG_KEYS,
  STEP_KEYS,
  ACTIONS,
  ACTION_ALIASES,
  NAV_ACTIONS,
  CAPTURE_ACTIONS,
  VALUE_ACTIONS,
  SELECT_ACTIONS,
  KEY_ACTIONS,
  NO_VALUE_ACTIONS,
  VAR_NAME_RE,
  PARAM_TYPES,
  PARAM_DECL_KEYS,
  BACKENDS,
  AI_REVIEW_MODES,
  DEFAULT_CONFIG,
} from './schema.js';

/** 变量插值占位符：${name} 或 ${name[index]}。 */
export const VAR_REF_RE = /\$\{([^}]*)\}/g;
const VAR_REF_PARSE_RE = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[([^\]]*)\])?$/;

/** 解析 ${...} 内部表达式；非法语法抛出指定的 ErrorClass。 */
export function parseVarRef(expr, { ErrorClass = CompileError, stepId, seq } = {}) {
  const ctx = stepId === undefined ? '' : ` (step ${stepId})`;
  const details = { stepId, seq };
  const m = VAR_REF_PARSE_RE.exec(String(expr));
  if (!m) {
    throw new ErrorClass(`非法变量引用: \${${expr}}${ctx}`, details);
  }
  const name = m[1];
  let index = null;
  if (m[2] !== undefined) {
    if (!/^\d+$/.test(m[2]) || !Number.isSafeInteger(Number(m[2]))) {
      throw new ErrorClass(`变量索引必须是非负整数: \${${expr}}${ctx}`, details);
    }
    index = Number(m[2]);
  }
  return { name, index };
}

/** 提取字符串（或字符串数组）中所有变量引用。 */
export function findVarRefs(input, ctx = {}) {
  const strings = Array.isArray(input) ? input : [input];
  const refs = [];
  for (const raw of strings) {
    if (typeof raw !== 'string') continue;
    for (const m of raw.matchAll(VAR_REF_RE)) {
      refs.push(parseVarRef(m[1], ctx));
    }
  }
  return refs;
}

/**
 * 执行前解析 url/value/values 中的变量引用，产出浅拷贝后的 step。
 * text/target 永不插值；未定义变量或索引越界抛 DriverError（带 step id）。
 */
export function resolveStep(step, vars = {}) {
  const ctx = { ErrorClass: DriverError, stepId: step?.id, seq: step?.seq };
  const replace = (raw) => String(raw).replace(VAR_REF_RE, (full, expr) => {
    const { name, index } = parseVarRef(expr, ctx);
    if (!Object.prototype.hasOwnProperty.call(vars, name) || vars[name] === undefined) {
      throw new DriverError(`变量未定义: ${name} (step ${step?.id})`, {
        stepId: step?.id, seq: step?.seq, variable: name,
      });
    }
    const val = vars[name];
    if (index === null) {
      return Array.isArray(val) ? val.join(',') : String(val);
    }
    if (!Array.isArray(val) || index >= val.length) {
      throw new DriverError(`变量索引越界: ${name}[${index}] (step ${step?.id})`, {
        stepId: step?.id, seq: step?.seq, variable: name, index,
      });
    }
    return String(val[index]);
  });

  const out = { ...step };
  if ('url' in out) out.url = replace(out.url);
  if ('value' in out) out.value = replace(out.value);
  if (Array.isArray(out.values)) out.values = out.values.map(replace);
  return out;
}

/** 编译期按步骤顺序检查 url/value/values 中的变量引用是否已定义。 */
function checkVarRefs(step, definedVars) {
  for (const ref of findVarRefs(step.url, { stepId: step.id, seq: step.seq })) {
    if (!definedVars.has(ref.name)) {
      fail(`未定义变量: ${ref.name} (step ${step.id})`, {
        stepId: step.id, seq: step.seq, variable: ref.name, rule: 'E_UNDEFINED_VAR',
      });
    }
  }
  for (const ref of findVarRefs([step.value, ...(Array.isArray(step.values) ? step.values : [])], {
    stepId: step.id, seq: step.seq,
  })) {
    if (!definedVars.has(ref.name)) {
      fail(`未定义变量: ${ref.name} (step ${step.id})`, {
        stepId: step.id, seq: step.seq, variable: ref.name, rule: 'E_UNDEFINED_VAR',
      });
    }
  }
}

function fail(message, details = {}) {
  throw new CompileError(message, details);
}

function assertKeys(obj, allowed, where) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      fail(`${where} 含未知字段: ${key}（允许: ${allowed.join(', ')}）`, { field: key });
    }
  }
}

/** 递归按 key 排序并序列化，保证同一 plan 永远得到同一字符串。 */
export function stableStringify(value) {
  return JSON.stringify(value, (_key, val) => {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const sorted = {};
      for (const k of Object.keys(val).sort()) sorted[k] = val[k];
      return sorted;
    }
    return val;
  });
}

/** plan 的 sha256（不含 checksum 字段本身）。 */
export function planChecksum(plan) {
  const { checksum: _ignored, ...rest } = plan || {};
  return createHash('sha256').update(stableStringify(rest)).digest('hex');
}

function normalizeConfig(raw) {
  if (raw === undefined) raw = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('config 必须是对象');
  assertKeys(raw, CONFIG_KEYS, 'config');

  const backend = raw.backend ?? DEFAULT_CONFIG.backend;
  const aiReview = raw.ai_review ?? DEFAULT_CONFIG.ai_review;
  const failOpen = raw.fail_open ?? DEFAULT_CONFIG.fail_open;
  const session = raw.session ?? DEFAULT_CONFIG.session;

  if (!BACKENDS.includes(backend)) {
    fail(`config.backend 非法: ${backend}（允许 ${BACKENDS.join('/')}）`);
  }
  if (!AI_REVIEW_MODES.includes(aiReview)) {
    fail(`config.ai_review 非法: ${aiReview}（允许 ${AI_REVIEW_MODES.join('/')}）`);
  }
  if (typeof failOpen !== 'boolean') fail('config.fail_open 必须是布尔值');
  if (typeof session !== 'string' || !session) fail('config.session 必须是非空字符串');

  return { backend, ai_review: aiReview, fail_open: failOpen, session };
}

/** 严格归一化 params 声明；只含声明（类型/必填/默认值/描述），绝不含运行时值。 */
export function normalizeParams(raw) {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('params 必须是对象', { field: 'params', rule: 'E_PARAM_DECL' });
  }
  const out = {};
  for (const [name, decl] of Object.entries(raw)) {
    const field = `params.${name}`;
    if (!VAR_NAME_RE.test(name)) {
      fail(`参数名非法: ${name}（需匹配 ${VAR_NAME_RE}）`, { field, rule: 'E_PARAM_DECL' });
    }
    if (!decl || typeof decl !== 'object' || Array.isArray(decl)) {
      fail(`${field} 必须是对象（参数声明）`, { field, rule: 'E_PARAM_DECL' });
    }
    for (const key of Object.keys(decl)) {
      if (!PARAM_DECL_KEYS.includes(key)) {
        fail(`${field} 含未知字段: ${key}（允许: ${PARAM_DECL_KEYS.join(', ')}）`, { field, rule: 'E_PARAM_DECL' });
      }
    }
    const type = decl.type ?? 'string';
    if (!PARAM_TYPES.includes(type)) {
      fail(`${field}.type 非法: ${type}（允许 ${PARAM_TYPES.join('/')}）`, { field, rule: 'E_PARAM_DECL' });
    }
    const required = decl.required ?? false;
    if (typeof required !== 'boolean') {
      fail(`${field}.required 必须是布尔值`, { field, rule: 'E_PARAM_DECL' });
    }
    if (decl.description !== undefined && typeof decl.description !== 'string') {
      fail(`${field}.description 必须是字符串`, { field, rule: 'E_PARAM_DECL' });
    }
    const normalized = { type, required };
    if ('default' in decl) {
      const def = decl.default;
      if (type === 'string') {
        if (typeof def !== 'string') fail(`${field}.default 必须是字符串`, { field, rule: 'E_PARAM_DECL' });
        normalized.default = def;
      } else {
        if (!Array.isArray(def) || !def.every((v) => typeof v === 'string')) {
          fail(`${field}.default 必须是字符串数组`, { field, rule: 'E_PARAM_DECL' });
        }
        normalized.default = [...def];
      }
    }
    if (decl.description !== undefined) normalized.description = decl.description;
    out[name] = normalized;
  }
  return out;
}

/** 按声明类型转换运行期传入的参数值。 */
function coerceParamValue(raw, decl, name) {
  const field = `params.${name}`;
  if (decl.type === 'array') {
    let parts;
    if (typeof raw === 'string') {
      parts = [raw];
    } else if (Array.isArray(raw)) {
      parts = [];
      for (const item of raw) {
        if (typeof item !== 'string' && !(typeof item === 'number' && Number.isFinite(item))) {
          fail(`${field} 的值必须是字符串或字符串数组`, { field, rule: 'E_PARAM_DECL' });
        }
        parts.push(String(item));
      }
    } else {
      fail(`${field} 的值必须是字符串或字符串数组`, { field, rule: 'E_PARAM_DECL' });
    }
    return parts.flatMap((p) => p.split(',')).map((p) => p.trim()).filter(Boolean);
  }
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw.map((v) => String(v)).join(',');
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  fail(`${field} 的值必须是字符串或数组`, { field, rule: 'E_PARAM_DECL' });
}

/**
 * 解析运行期 vars 初值：capture.save > options.params > plan.params.<name>.default > 未定义。
 * options.vars 作为编程别名，params 优先；返回全新对象，不修改 plan。
 * required 且无 default 且运行时缺值 → CompileError（退出码 2，driver 启动前）。
 */
export function resolveParams(plan, options = {}) {
  const declared = plan?.params && typeof plan.params === 'object' && !Array.isArray(plan.params)
    ? plan.params : {};
  const opts = options && typeof options === 'object' ? options : {};
  const provided = {};
  if (opts.vars && typeof opts.vars === 'object' && !Array.isArray(opts.vars)) {
    Object.assign(provided, opts.vars);
  }
  if (opts.params !== undefined && opts.params !== null) {
    if (typeof opts.params !== 'object' || Array.isArray(opts.params)) {
      fail('params 必须是对象映射', { field: 'params', rule: 'E_PARAM_DECL' });
    }
    for (const [name, value] of Object.entries(opts.params)) {
      if (!Object.prototype.hasOwnProperty.call(declared, name)) {
        fail(`未知参数: ${name}`, { field: `params.${name}`, rule: 'E_PARAM_DECL' });
      }
      provided[name] = value;
    }
  }

  const vars = {};
  for (const [name, decl] of Object.entries(declared)) {
    const field = `params.${name}`;
    const hasRuntime = Object.prototype.hasOwnProperty.call(provided, name)
      && provided[name] !== undefined && provided[name] !== null;
    if (hasRuntime) {
      vars[name] = coerceParamValue(provided[name], decl, name);
    } else if (decl.default !== undefined) {
      vars[name] = Array.isArray(decl.default) ? [...decl.default] : decl.default;
    } else if (decl.required) {
      fail(`缺少必填参数: ${name}`, { field, rule: 'E_PARAM_DECL' });
    }
    // 否则保持未定义，由 resolveStep 在运行期抛 DriverError。
  }
  for (const [name, value] of Object.entries(provided)) {
    if (Object.prototype.hasOwnProperty.call(declared, name)) continue;
    if (value !== undefined) vars[name] = value;
  }
  return vars;
}

function scalarToString(value, fieldName) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fail(`${fieldName} 必须是字符串（或有限数字）`);
}

function normalizeStep(raw, seq, seenIds) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(`steps[${seq}] 必须是对象`);
  assertKeys(raw, STEP_KEYS, `steps[${seq}]`);

  const id = raw.id;
  if (typeof id !== 'string' || !id.trim()) fail(`steps[${seq}].id 必须是非空字符串`);
  if (seenIds.has(id)) fail(`重复的 step id: ${id}`, { stepId: id });
  seenIds.add(id);

  const rawAction = raw.action;
  if (typeof rawAction !== 'string' || !ACTIONS.includes(rawAction)) {
    fail(`steps[${seq}] (${id}) 未知 action: ${rawAction}`, { stepId: id, action: rawAction });
  }
  const action = ACTION_ALIASES[rawAction] ?? rawAction;

  if (NAV_ACTIONS.includes(action)) {
    if ('text' in raw) fail(`导航步 ${id} 禁止 text`, { stepId: id, seq });
    if ('target' in raw) fail(`导航步 ${id} 禁止 target`, { stepId: id, seq });
    if ('value' in raw || 'values' in raw || 'key' in raw) fail(`导航步 ${id} 禁止 value/values/key`, { stepId: id, seq });
    if ('save' in raw || 'take' in raw) fail(`导航步 ${id} 禁止 save/take`, { stepId: id, seq });
    if (typeof raw.url !== 'string' || !raw.url) fail(`导航步 ${id} 缺少 url`, { stepId: id, seq });
    return { seq, id, action, url: raw.url };
  }

  // 交互步（含 capture）
  if (!('target' in raw)) fail(`交互步 ${id} 缺少 target`, { stepId: id, seq });
  if (!('text' in raw)) fail(`交互步 ${id} 缺少显示文字锚点 text`, { stepId: id, seq });
  if ('url' in raw) fail(`交互步 ${id} 禁止 url`, { stepId: id, seq });

  if (typeof raw.text !== 'string' || !normalizeText(raw.text)) {
    fail(`交互步 ${id} 的 text 必须是非空字符串`, { stepId: id, seq });
  }
  // text 是显示文字锚点，绝不做变量插值，防止锚点漂移。
  if (raw.text.includes('${')) {
    fail(`交互步 ${id} 的 text 不允许变量插值: text 是显示文字锚点`, { stepId: id, seq, field: 'text' });
  }
  let target;
  try {
    target = normalizeTarget(raw.target);
  } catch (err) {
    fail(`交互步 ${id} 的 target 非法: ${err.message}`, { stepId: id, seq, cause: err });
  }
  if (!isSpecificTarget(target)) fail(`交互步 ${id} 的 target 不够具体`, { stepId: id, seq });

  const step = {
    seq,
    id,
    action,
    target,
    text: normalizeText(raw.text),
  };

  if (CAPTURE_ACTIONS.includes(action)) {
    if ('value' in raw || 'values' in raw || 'key' in raw) {
      fail(`capture 步 ${id} 禁止 value/values/key`, { stepId: id, seq });
    }
    if (typeof raw.save !== 'string' || !VAR_NAME_RE.test(raw.save)) {
      fail(`capture 步 ${id} 的 save 必须是合法变量名 (${VAR_NAME_RE})`, { stepId: id, seq, field: 'save' });
    }
    step.save = raw.save;
    if ('take' in raw) {
      if (!Number.isInteger(raw.take) || raw.take <= 0) {
        fail(`capture 步 ${id} 的 take 必须是正整数`, { stepId: id, seq, field: 'take' });
      }
      step.take = raw.take;
    }
  } else if ('save' in raw || 'take' in raw) {
    fail(`${action} 步 ${id} 禁止 save/take`, { stepId: id, seq });
  }

  if (VALUE_ACTIONS.includes(action)) {
    if (!('value' in raw)) fail(`${action} 步 ${id} 缺少 value`, { stepId: id });
    if ('values' in raw) fail(`${action} 步 ${id} 不应使用 values`, { stepId: id });
    step.value = scalarToString(raw.value, 'value');
  } else if (SELECT_ACTIONS.includes(action)) {
    if ('values' in raw) {
      if (!Array.isArray(raw.values) || raw.values.length === 0) {
        fail(`select 步 ${id} 的 values 必须是非空数组`, { stepId: id });
      }
      step.values = raw.values.map((v) => scalarToString(v, 'values[]'));
    } else if ('value' in raw) {
      step.values = [scalarToString(raw.value, 'value')];
    } else {
      fail(`select 步 ${id} 缺少 value 或 values`, { stepId: id });
    }
  } else if (KEY_ACTIONS.includes(action)) {
    if (!('key' in raw)) fail(`press 步 ${id} 缺少 key`, { stepId: id });
    if (typeof raw.key !== 'string' || !raw.key) fail(`press 步 ${id} 的 key 必须是非空字符串`, { stepId: id });
    step.key = raw.key;
  } else if (NO_VALUE_ACTIONS.includes(action)) {
    if ('value' in raw || 'values' in raw || 'key' in raw) {
      fail(`${action} 步 ${id} 不应带 value/values/key`, { stepId: id });
    }
  }

  return step;
}

/** 编译 YAML 字符串为 plan 对象（纯函数，不落盘）。 */
export function compileYaml(yamlString, { source } = {}) {
  let doc;
  try {
    doc = YAML.parse(String(yamlString));
  } catch (err) {
    fail(`YAML 解析失败: ${err.message}`, { cause: err });
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) fail('流水线顶层必须是对象');
  assertKeys(doc, TOP_KEYS, '顶层');

  if (doc.version !== VERSION) fail(`version 必须为 ${VERSION}，收到: ${doc.version}`);
  if (typeof doc.name !== 'string' || !doc.name.trim()) fail('name 必须是非空字符串');
  if (!Array.isArray(doc.steps)) fail('steps 必须是数组');

  const config = normalizeConfig(doc.config);
  const params = doc.params === undefined ? undefined : normalizeParams(doc.params);
  const seenIds = new Set();
  const definedVars = new Set(params ? Object.keys(params) : []);
  const steps = doc.steps.map((raw, i) => {
    const step = normalizeStep(raw, i, seenIds);
    checkVarRefs(step, definedVars);
    if (CAPTURE_ACTIONS.includes(step.action)) definedVars.add(step.save);
    return step;
  });
  if (params) {
    for (const step of steps) {
      if (step.action === 'capture' && Object.prototype.hasOwnProperty.call(params, step.save)) {
        fail(`参数与 capture.save 同名: ${step.save} (step ${step.id})`, {
          field: `params.${step.save}`, rule: 'E_PARAM_DECL',
          hint: '请重命名参数或 capture.save，避免运行期静默遮蔽',
        });
      }
    }
  }

  const plan = {
    version: VERSION,
    name: doc.name,
    source: source ?? null,
    config,
    ...(params !== undefined ? { params } : {}),
    steps,
  };
  plan.checksum = planChecksum(plan);
  return plan;
}

/** 编译文件并写出 plan JSON。out 默认 artifacts/<name>.plan.json。 */
export function compileFile(path, { out } = {}) {
  const yamlString = readFileSync(path, 'utf8');
  const plan = compileYaml(yamlString, { source: path });

  let outPath = out;
  if (!outPath) {
    const base = (plan.name || basename(path).replace(/\.[^.]+$/, '')).replace(/[^\p{L}\p{N}._-]+/gu, '_');
    outPath = join('artifacts', `${base}.plan.json`);
  }
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${stableStringify(plan)}\n`, 'utf8');
  return { plan, outPath };
}

/** 校验 plan checksum；被篡改则抛 CompileError。 */
export function assertPlanIntegrity(plan) {
  if (!plan || typeof plan !== 'object') fail('plan 不是对象');
  const expected = planChecksum(plan);
  if (expected !== plan.checksum) {
    fail('plan checksum 不匹配（plan 可能被篡改或字段顺序被破坏）', {
      expected,
      actual: plan.checksum,
    });
  }
  return true;
}
