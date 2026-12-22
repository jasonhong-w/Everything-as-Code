/**
 * LLM 配置解析。
 *
 * 优先级（高 -> 低）：
 *   1. CLI 显式参数 --base-url / --api-key / --model / --max-tokens
 *   2. 环境变量 OPENAI_BASE_URL / OPENAI_API_KEY / LLM_MODEL / LLM_MAX_TOKENS
 *   3. opencode.jsonc 的 providers.team-api.settings.{baseURL,apiKey}（先剥离 // 注释）
 *   4. MY_MODEL_API_KEY 作为 apiKey 回退
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

export const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_LLM = Object.freeze({ model: 'hy4-flash', maxTokens: 1200 });

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_OPENCODE_PATH = resolve(MODULE_DIR, '..', 'opencode.jsonc');

// 剥离 JSONC 的行注释与块注释，并清理行尾逗号（保留字符串内容）。
export function stripJsoncComments(text) {
  let out = '';
  let i = 0;
  let inString = false;
  let quote = '';
  const s = String(text ?? '');
  while (i < s.length) {
    const c = s[i];
    const n = s[i + 1];
    if (inString) {
      out += c;
      if (c === '\\') {
        out += n ?? '';
        i += 2;
        continue;
      }
      if (c === quote) inString = false;
      i += 1;
      continue;
    }
    if (c === '"' || c === "'") {
      inString = true;
      quote = c;
      out += c;
      i += 1;
      continue;
    }
    if (c === '/' && n === '/') {
      while (i < s.length && s[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

/** 读取 opencode.jsonc 里的 team-api settings；失败时返回 {}。 */
export function readOpencodeSettings(path = DEFAULT_OPENCODE_PATH) {
  try {
    const text = readFileSync(path, 'utf8');
    const json = JSON.parse(stripJsoncComments(text));
    const settings = json?.providers?.['team-api']?.settings;
    return settings && typeof settings === 'object' ? settings : {};
  } catch {
    return {};
  }
}

function parseMaxTokens(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number.parseInt(String(value), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * @param {object}  opts
 * @param {object}  opts.cliOptions   CLI 显式参数（camelCase 或 baseURL）
 * @param {object}  opts.env          环境变量对象，默认 process.env
 * @param {object}  [opts.opencodeConfig] 显式注入的 team-api settings；传 {} 可模拟“无 key”
 * @param {string}  [opts.opencodePath]   显式指定 opencode.jsonc 路径（测试用）
 * @returns {{baseURL:string, apiKey:string|null, model:string, maxTokens:number, source:object}}
 */
export function resolveLlmConfig({
  cliOptions = {},
  env = process.env,
  opencodeConfig,
  opencodePath = DEFAULT_OPENCODE_PATH,
} = {}) {
  const oc = opencodeConfig !== undefined ? opencodeConfig : readOpencodeSettings(opencodePath);
  const source = { baseURL: 'default', apiKey: 'none', model: 'default', maxTokens: 'default' };

  // baseURL: opencode -> env -> cli
  let baseURL = DEFAULT_BASE_URL;
  if (oc.baseURL) { baseURL = oc.baseURL; source.baseURL = 'opencode'; }
  if (env.OPENAI_BASE_URL) { baseURL = env.OPENAI_BASE_URL; source.baseURL = 'env'; }
  const cliBaseURL = cliOptions.baseUrl ?? cliOptions.baseURL;
  if (cliBaseURL) { baseURL = cliBaseURL; source.baseURL = 'cli'; }

  // apiKey: opencode -> env -> cli -> MY_MODEL_API_KEY
  let apiKey = null;
  if (oc.apiKey) { apiKey = oc.apiKey; source.apiKey = 'opencode'; }
  if (env.OPENAI_API_KEY) { apiKey = env.OPENAI_API_KEY; source.apiKey = 'env'; }
  if (cliOptions.apiKey) { apiKey = cliOptions.apiKey; source.apiKey = 'cli'; }
  if (!apiKey && env.MY_MODEL_API_KEY) {
    apiKey = env.MY_MODEL_API_KEY;
    source.apiKey = 'env:MY_MODEL_API_KEY';
  }

  // model: default -> env -> cli
  let model = DEFAULT_LLM.model;
  if (env.LLM_MODEL) { model = env.LLM_MODEL; source.model = 'env'; }
  if (cliOptions.model) { model = cliOptions.model; source.model = 'cli'; }

  // maxTokens: default -> env -> cli
  let maxTokens = DEFAULT_LLM.maxTokens;
  const envMax = parseMaxTokens(env.LLM_MAX_TOKENS);
  if (envMax !== null) { maxTokens = envMax; source.maxTokens = 'env'; }
  const cliMax = parseMaxTokens(cliOptions.maxTokens);
  if (cliMax !== null) { maxTokens = cliMax; source.maxTokens = 'cli'; }

  // hy4 是推理模型：reasoning 会吃掉预算，显式选择时把下限提到 2048。
  if (model === 'hy4' && maxTokens < 2048) {
    maxTokens = 2048;
    source.maxTokens = source.maxTokens === 'default' ? 'default+hy4-min' : `${source.maxTokens}+hy4-min`;
  }

  return { baseURL, apiKey, model, maxTokens, source };
}
