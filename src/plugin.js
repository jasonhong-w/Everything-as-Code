/**
 * 通用插件加载与 hook 调度。
 *
 * 插件是导出 name/hooks 的普通模块，hooks 的键必须属于 HOOK_NAMES。
 * hook 收到只读的 ctx 快照（plan/step/event/events/vars/result 不可写），
 * 只有 pluginState 是本次 run 内共享的可写状态对象。
 */

import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PluginError, safeErrorReason } from './errors.js';

export const HOOK_NAMES = Object.freeze([
  'beforeRun', 'afterDriverInit', 'beforeStep', 'afterStep', 'onError', 'afterRun',
]);
const HOOK_SET = new Set(HOOK_NAMES);

const isPlainObject = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/** 冻结只读视图：只递归复制普通对象/数组，类实例（driver/page 等）原样引用。 */
function readonlyView(value, seen = new WeakMap()) {
  if (Array.isArray(value)) {
    if (seen.has(value)) return seen.get(value);
    const copy = [];
    seen.set(value, copy);
    for (const item of value) copy.push(readonlyView(item, seen));
    return Object.freeze(copy);
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) return seen.get(value);
    const copy = {};
    seen.set(value, copy);
    for (const [key, item] of Object.entries(value)) copy[key] = readonlyView(item, seen);
    return Object.freeze(copy);
  }
  return value;
}

const BY_REF_KEYS = new Set(['logger', 'driver', 'page', 'context', 'error']);

function buildReadonlyCtx(ctx) {
  const source = ctx || {};
  const view = {};
  for (const key of [
    'plan', 'backend', 'options', 'logger', 'driver', 'page', 'context',
    'step', 'event', 'vars', 'events', 'result', 'error', 'pluginState',
  ]) {
    view[key] = key === 'pluginState' ? (source.pluginState ?? {})
      : BY_REF_KEYS.has(key) ? source[key] : readonlyView(source[key]);
  }
  return Object.freeze(view);
}

function extractPlugins(mod) {
  const candidates = [];
  if (mod && typeof mod === 'object' && mod.default !== undefined) candidates.push(mod.default);
  if (mod && typeof mod === 'object' && mod.plugin !== undefined) candidates.push(mod.plugin);
  const flat = [];
  const seen = new Set();
  for (const candidate of candidates) {
    for (const item of Array.isArray(candidate) ? candidate : [candidate]) {
      if (item && !seen.has(item)) {
        seen.add(item);
        flat.push(item);
      }
    }
  }
  // ESM 具名导出直接构成插件对象（name + hooks）的情况
  if (flat.length === 0 && mod && typeof mod.name === 'string' && mod.hooks) flat.push(mod);
  return flat;
}

function validatePlugin(plugin) {
  if (!plugin || typeof plugin !== 'object') {
    throw new PluginError('插件必须是对象');
  }
  if (typeof plugin.name !== 'string' || !plugin.name.trim()) {
    throw new PluginError('插件 name 必须是非空字符串');
  }
  if (!isPlainObject(plugin.hooks)) {
    throw new PluginError(`插件 ${plugin.name} 的 hooks 必须是对象`, { plugin: plugin.name });
  }
  for (const [hook, fn] of Object.entries(plugin.hooks)) {
    if (!HOOK_SET.has(hook)) {
      throw new PluginError(`插件 ${plugin.name} 含未知 hook: ${hook}`, { plugin: plugin.name, hook });
    }
    if (typeof fn !== 'function') {
      throw new PluginError(`插件 ${plugin.name} 的 hook ${hook} 必须是函数`, { plugin: plugin.name, hook });
    }
  }
}

/** 将路径/包名解析为可 import 的 URL；裸包名从 baseDir 的 package.json 位置解析 node_modules。 */
function resolveSpecTarget(spec, baseDir) {
  if (spec.startsWith('file://')) return spec;
  if (spec.startsWith('.') || spec.startsWith('/')) {
    return pathToFileURL(resolve(baseDir, spec)).href;
  }
  try {
    const req = createRequire(pathToFileURL(join(baseDir, 'package.json')));
    return pathToFileURL(req.resolve(spec)).href;
  } catch {
    return spec; // 退回直接 import(spec)
  }
}

async function importSpec(spec, baseDir, doImport) {
  const target = resolveSpecTarget(spec, baseDir);
  try {
    return { mod: await doImport(target), target };
  } catch (err) {
    if (target === spec) throw err;
    try {
      return { mod: await doImport(spec), target: spec };
    } catch {
      throw err;
    }
  }
}

/**
 * 加载插件并调用 setup。
 * @param {string[]|string} specs 插件路径或裸包名
 * @param {object} opts baseDir, importImpl, env, pluginConfig, logger
 */
export async function loadPlugins(specs, {
  baseDir = process.cwd(),
  importImpl,
  env = process.env,
  pluginConfig = {},
  logger,
} = {}) {
  const doImport = importImpl ?? ((specifier) => import(specifier));
  const list = typeof specs === 'string' ? [specs] : Array.isArray(specs) ? specs : [];
  const seenSpecs = new Set();
  const seenTargets = new Set();
  const names = new Set();
  const plugins = [];

  for (const raw of list) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new PluginError('插件路径/包名必须是非空字符串', { cause: raw });
    }
    const spec = raw.trim();
    if (seenSpecs.has(spec)) continue;
    seenSpecs.add(spec);
    if (seenTargets.has(resolveSpecTarget(spec, baseDir))) continue;

    let loaded;
    try {
      loaded = await importSpec(spec, baseDir, doImport);
    } catch (err) {
      throw new PluginError(`无法加载插件 ${spec}: ${safeErrorReason(err)}`,
        { plugin: spec, hook: 'load', cause: err });
    }
    if (seenTargets.has(loaded.target)) continue;
    seenTargets.add(loaded.target);

    for (const candidate of extractPlugins(loaded.mod)) {
      validatePlugin(candidate);
      if (names.has(candidate.name)) {
        throw new PluginError(`插件名称重复: ${candidate.name}`, { plugin: candidate.name });
      }
      names.add(candidate.name);
      plugins.push(candidate);
    }
  }

  const config = pluginConfig && typeof pluginConfig === 'object' ? pluginConfig : {};
  for (const plugin of plugins) {
    if (typeof plugin.setup !== 'function') continue;
    try {
      await plugin.setup(config[plugin.name] ?? {}, { logger: logger ?? env?.logger });
    } catch (err) {
      if (plugin.failOpen === true) {
        logger?.warn?.(`[plugin] setup 失败 (${plugin.name}): ${safeErrorReason(err)}`);
        continue;
      }
      throw new PluginError(`插件 setup 失败 (${plugin.name}): ${safeErrorReason(err)}`,
        { plugin: plugin.name, hook: 'setup', cause: err });
    }
  }
  return plugins;
}

/**
 * 按数组顺序 await 每个插件的指定 hook。
 * failOpen（或插件自身 failOpen:true）时只告警并返回错误记录数组，否则抛出 PluginError。
 */
export async function invokeHooks(plugins, hookName, ctx, { failOpen = false, logger } = {}) {
  if (!HOOK_SET.has(hookName)) {
    throw new PluginError(`未知 hook: ${hookName}`, { hook: hookName });
  }
  const errors = [];
  for (const plugin of plugins || []) {
    const fn = plugin?.hooks?.[hookName];
    if (typeof fn !== 'function') continue;
    const allowFailure = failOpen === true || plugin.failOpen === true;
    try {
      await fn(buildReadonlyCtx(ctx));
    } catch (err) {
      const pErr = err instanceof PluginError && err.details?.plugin === plugin.name && err.details?.hook === hookName
        ? err
        : new PluginError(`插件 ${plugin.name} 的 ${hookName} 失败: ${safeErrorReason(err)}`,
          { plugin: plugin.name, hook: hookName, cause: err });
      const rec = { plugin: plugin.name, hook: hookName, message: pErr.message };
      if (!allowFailure) throw pErr;
      errors.push(rec);
      logger?.warn?.(`[plugin] ${rec.plugin}/${rec.hook}: ${rec.message}`);
    }
  }
  return errors;
}
