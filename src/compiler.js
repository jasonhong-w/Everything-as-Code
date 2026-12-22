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
import { CompileError } from './errors.js';
import { normalizeTarget, normalizeText, isSpecificTarget } from './locator.js';
import {
  VERSION,
  TOP_KEYS,
  CONFIG_KEYS,
  STEP_KEYS,
  ACTIONS,
  ACTION_ALIASES,
  NAV_ACTIONS,
  VALUE_ACTIONS,
  SELECT_ACTIONS,
  KEY_ACTIONS,
  NO_VALUE_ACTIONS,
  BACKENDS,
  AI_REVIEW_MODES,
  DEFAULT_CONFIG,
} from './schema.js';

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
    if ('text' in raw) fail(`导航步 ${id} 禁止 text`, { stepId: id });
    if ('target' in raw) fail(`导航步 ${id} 禁止 target`, { stepId: id });
    if ('value' in raw || 'values' in raw || 'key' in raw) fail(`导航步 ${id} 禁止 value/values/key`, { stepId: id });
    if (typeof raw.url !== 'string' || !raw.url) fail(`导航步 ${id} 缺少 url`, { stepId: id });
    return { seq, id, action, url: raw.url };
  }

  // 交互步
  if (!('target' in raw)) fail(`交互步 ${id} 缺少 target`, { stepId: id });
  if (!('text' in raw)) fail(`交互步 ${id} 缺少显示文字锚点 text`, { stepId: id });
  if ('url' in raw) fail(`交互步 ${id} 禁止 url`, { stepId: id });

  if (typeof raw.text !== 'string' || !normalizeText(raw.text)) {
    fail(`交互步 ${id} 的 text 必须是非空字符串`, { stepId: id });
  }
  let target;
  try {
    target = normalizeTarget(raw.target);
  } catch (err) {
    fail(`交互步 ${id} 的 target 非法: ${err.message}`, { stepId: id, cause: err });
  }
  if (!isSpecificTarget(target)) fail(`交互步 ${id} 的 target 不够具体`, { stepId: id });

  const step = {
    seq,
    id,
    action,
    target,
    text: normalizeText(raw.text),
  };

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
  const seenIds = new Set();
  const steps = doc.steps.map((raw, i) => normalizeStep(raw, i, seenIds));

  const plan = {
    version: VERSION,
    name: doc.name,
    source: source ?? null,
    config,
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
