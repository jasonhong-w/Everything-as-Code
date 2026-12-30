#!/usr/bin/env node
/**
 * CLI: pipeline compile <yaml> | pipeline run <yaml|plan.json>
 *      pipeline validate <yaml|plan.json> | pipeline snapshot <url>
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import YAML from 'yaml';
import { compileYaml, compileFile, assertPlanIntegrity } from './compiler.js';
import { VAR_NAME_RE } from './schema.js';
import { validateFile, formatReport } from './validate.js';
import { snapshotUrl } from './snapshot.js';
import { resolveLlmConfig } from './config.js';
import { LlmVisionClient } from './llm.js';
import { runPipeline } from './engine.js';
import { loadPlugins } from './plugin.js';
import { OpenCliDriver } from './drivers/opencli.js';
import { PlaywrightDriver } from './drivers/playwright.js';
import { CompileError, AIReviewConfigError, errorToJSON, EXIT_CODES } from './errors.js';

const VALUE_FLAGS = new Set([
  'out', 'backend', 'ai-review', 'mode', 'model', 'base-url', 'api-key', 'max-tokens',
  'plugin', 'plugin-config', 'param', 'params-file',
]);
const REPEATABLE_FLAGS = new Set(['plugin', 'param']);
const BOOL_FLAGS = new Set(['json', 'fail-open', 'dry-run']);

function setFlag(flags, key, value) {
  if (REPEATABLE_FLAGS.has(key)) {
    if (!Array.isArray(flags[key])) flags[key] = [];
    flags[key].push(value);
  } else {
    flags[key] = value;
  }
}

/** 解析 argv -> {positionals, flags}。 */
export function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (eq !== -1) {
        setFlag(flags, key, arg.slice(eq + 1));
      } else if (VALUE_FLAGS.has(key)) {
        setFlag(flags, key, argv[++i]);
      } else if (BOOL_FLAGS.has(key)) {
        flags[key] = true;
      } else {
        flags[key] = true;
      }
    } else if (/^-[A-Za-z]$/.test(arg)) {
      const key = arg.slice(1);
      const mapped = key === 'o' ? 'out' : key;
      if (VALUE_FLAGS.has(mapped)) setFlag(flags, mapped, argv[++i]);
      else flags[mapped] = true;
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function printHuman(result) {
  const lines = [];
  lines.push(result.ok ? `✅ 流水线执行成功 (后端: ${result.backend})` : `❌ 流水线执行失败 (后端: ${result.backend})`);
  lines.push(`模式: ${result.mode === 'dry_run' ? 'dry_run' : 'execute'}`);
  lines.push(`步骤数: ${result.stepsExecuted}`);
  if (result.skippedSteps && result.skippedSteps.length) {
    lines.push(`跳过步骤: ${result.skippedSteps.length}`);
  }
  if (result.outputs && Object.keys(result.outputs).length) {
    lines.push(`输出键: ${Object.keys(result.outputs).join(', ')}`);
  }
  lines.push(`页面 URL: ${result.finalUrl ? result.finalUrl : '(无)'}`);
  if (result.fallback) {
    lines.push(`回退: ${result.fallback.from} -> ${result.fallback.to} (${result.fallback.reason})`);
  }
  if (result.aiReviewSkipped) {
    const s = result.aiReviewSkipped;
    lines.push(`AI 复核: ${s.enabled ? `已启用 (${s.steps} 步)` : `跳过 (${s.reason})`}`);
  }
  if (!result.ok && result.error) {
    lines.push(`错误 [${result.error.name}/${result.error.code}]: ${result.error.message}`);
  }
  console.log(lines.join('\n'));
}

async function cmdCompile(positionals, flags) {
  const yamlPath = positionals[0];
  if (!yamlPath) throw new CompileError('用法: pipeline compile <yaml> [-o out.json]');
  const { plan, outPath } = compileFile(yamlPath, { out: flags.out });
  if (flags.json) {
    console.log(JSON.stringify(plan, null, 2));
  } else {
    console.log(`已编译: ${plan.name}`);
    console.log(`checksum=${plan.checksum}`);
    console.log(`steps=${plan.steps.length}`);
    console.log(`plan=${outPath}`);
  }
  return EXIT_CODES.OK;
}

/** --plugin-config / PIPELINE_PLUGIN_CONFIG：JSON 字符串或 JSON 文件路径。 */
function loadPluginConfig(raw, baseDir = process.cwd()) {
  if (!raw) return {};
  let json = raw;
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch {
    try {
      json = readFileSync(resolve(baseDir, raw), 'utf8');
      parsed = JSON.parse(json);
    } catch {
      throw new CompileError(`plugin-config 非法（需为 JSON 字符串或 JSON 文件路径）: ${raw}`);
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CompileError('plugin-config 必须是 { "<plugin.name>": {...} } 映射');
  }
  return parsed;
}

/** --param 解析：按第一个 = 切分，缺 = 或非法标识符 → CompileError。 */
export function parseParamFlag(raw) {
  if (typeof raw !== 'string') throw new CompileError('--param 必须形如 name=value');
  const eq = raw.indexOf('=');
  if (eq <= 0) throw new CompileError('--param 必须形如 name=value（值可包含 =）');
  const name = raw.slice(0, eq);
  if (!VAR_NAME_RE.test(name)) {
    throw new CompileError(`--param 参数名非法: ${name}（需匹配 ${VAR_NAME_RE}）`, {
      field: `params.${name}`,
    });
  }
  return { name, value: raw.slice(eq + 1) };
}

/** 读取 JSON/YAML 对象映射文件；IO/语法/结构错误统一为 CompileError（不回显值）。 */
function loadParamsFile(path, label, baseDir) {
  let parsed;
  try {
    parsed = YAML.parse(readFileSync(resolve(baseDir, path), 'utf8'));
  } catch {
    throw new CompileError(`${label} 文件无法读取或解析（需为 JSON/YAML 对象映射）`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CompileError(`${label} 必须是 { "<name>": <value> } 对象映射`);
  }
  return parsed;
}

/** PIPELINE_PARAMS：JSON 字符串或 JSON/YAML 文件路径。 */
function loadEnvParams(raw, baseDir) {
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return loadParamsFile(raw, 'PIPELINE_PARAMS', baseDir);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CompileError('PIPELINE_PARAMS 必须是对象映射');
  }
  return parsed;
}

/**
 * 合并运行期参数，高 -> 低：--param > --params-file > PIPELINE_PARAMS > params.<name>.default。
 * 仅接受 plan.params 中声明的 key；array 参数重复 --param 时追加。
 */
export function loadParams(plan, flags = {}, baseDir = process.cwd(), env = process.env) {
  const declared = plan?.params && typeof plan.params === 'object' && !Array.isArray(plan.params)
    ? plan.params : {};
  const merged = {};
  if (Object.prototype.hasOwnProperty.call(flags, 'params-file') && !flags['params-file']) {
    throw new CompileError('--params-file 缺少文件路径');
  }
  const sources = [
    loadEnvParams(env.PIPELINE_PARAMS, baseDir),
    ...(flags['params-file'] ? [loadParamsFile(flags['params-file'], '--params-file', baseDir)] : []),
  ];
  for (const source of sources) {
    for (const [name, value] of Object.entries(source)) {
      if (!Object.prototype.hasOwnProperty.call(declared, name)) {
        throw new CompileError(`未知参数: ${name}`, { field: `params.${name}` });
      }
      merged[name] = value;
    }
  }
  const paramFlags = flags.param === undefined
    ? (Object.prototype.hasOwnProperty.call(flags, 'param') ? [undefined] : [])
    : (Array.isArray(flags.param) ? flags.param : [flags.param]);
  for (const raw of paramFlags) {
    const { name, value } = parseParamFlag(raw);
    if (!Object.prototype.hasOwnProperty.call(declared, name)) {
      throw new CompileError(`未知参数: ${name}`, { field: `params.${name}` });
    }
    if (declared[name]?.type === 'array') {
      const prev = merged[name];
      if (prev === undefined || prev === null) merged[name] = [value];
      else if (Array.isArray(prev)) merged[name] = [...prev, value];
      else merged[name] = [String(prev), value];
    } else {
      merged[name] = value;
    }
  }
  return merged;
}

async function cmdRun(positionals, flags) {
  const filePath = positionals[0];
  if (!filePath) throw new CompileError('用法: pipeline run <yaml|plan.json> [options]');

  let plan;
  if (filePath.endsWith('.json')) {
    plan = JSON.parse(readFileSync(filePath, 'utf8'));
    assertPlanIntegrity(plan);
  } else {
    plan = compileYaml(readFileSync(filePath, 'utf8'), { source: filePath });
  }

  // 参数值仅用于运行期，绝不写入 plan / checksum / 日志。
  const params = loadParams(plan, flags);

  const llmConfig = resolveLlmConfig({
    cliOptions: {
      baseUrl: flags['base-url'],
      apiKey: flags['api-key'],
      model: flags.model,
      maxTokens: flags['max-tokens'],
    },
  });

  const mode = flags['ai-review'] ?? plan.config.ai_review ?? 'auto';
  if (!['auto', 'on', 'off'].includes(mode)) {
    throw new CompileError(`--ai-review 非法: ${mode}`);
  }
  const backend = flags.backend ?? plan.config.backend ?? 'auto';
  if (!['auto', 'opencli', 'playwright'].includes(backend)) {
    throw new CompileError(`--backend 非法: ${backend}`);
  }
  const runMode = flags.mode ?? 'execute';
  if (!['dry-run', 'execute'].includes(runMode)) {
    throw new CompileError(`--mode 非法: ${runMode}（允许 dry-run / execute）`);
  }
  if (flags['dry-run'] && runMode === 'execute') {
    throw new CompileError('--dry-run 与 --mode execute 冲突');
  }
  const dryRun = flags['dry-run'] === true || runMode === 'dry-run';
  const failOpen = flags['fail-open'] ? true : Boolean(plan.config.fail_open);

  let llm = null;
  if (mode !== 'off') {
    if (!llmConfig.apiKey) {
      if (mode === 'on') {
        throw new AIReviewConfigError('ai_review=on 但未找到 apiKey（设置 OPENAI_API_KEY / MY_MODEL_API_KEY 或 --api-key）');
      }
      console.error('[warn] 未找到 LLM apiKey，AI 复核已关闭 (mode=auto)');
    } else {
      llm = new LlmVisionClient({ ...llmConfig });
    }
  }

  const pluginSpecs = [
    ...String(process.env.PIPELINE_PLUGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    ...(Array.isArray(flags.plugin) ? flags.plugin : flags.plugin ? [flags.plugin] : []),
  ];
  const pluginConfig = loadPluginConfig(flags['plugin-config'] ?? process.env.PIPELINE_PLUGIN_CONFIG);
  const plugins = await loadPlugins(pluginSpecs, {
    baseDir: process.cwd(),
    pluginConfig,
    logger: console,
  });

  const result = await runPipeline(plan, {
    backend,
    dryRun,
    aiReviewConfig: { mode, failOpen, llm, llmConfig },
    drivers: {
      opencli: new OpenCliDriver({ session: plan.config.session }),
      playwright: new PlaywrightDriver(),
    },
    plugins,
    params,
  });

  if (flags.json) console.log(JSON.stringify(result, null, 2));
  else printHuman(result);
  return result.ok ? EXIT_CODES.OK : (result.exitCode ?? EXIT_CODES.UNKNOWN);
}

async function cmdValidate(positionals, flags) {
  const filePath = positionals[0];
  if (!filePath) throw new CompileError('用法: pipeline validate <yaml|plan.json> [--json]');
  const rep = validateFile(filePath);
  if (flags.json) console.log(JSON.stringify(rep, null, 2));
  else console.log(formatReport(rep));
  return Math.max(...rep.errors.map((d) => d.exitCode), 0);
}

async function cmdSnapshot(positionals, flags) {
  const url = positionals[0];
  if (!url) throw new CompileError('用法: pipeline snapshot <url> [--out file.json]');
  const snap = await snapshotUrl(url);
  const text = `${JSON.stringify(snap, null, 2)}\n`;
  if (flags.out) {
    writeFileSync(flags.out, text, 'utf8');
    console.log(`已快照: ${flags.out}`);
  } else {
    console.log(text.trimEnd());
  }
  return EXIT_CODES.OK;
}

/** 返回一个退出码，不直接 process.exit，便于测试。 */
export async function main(argv = process.argv.slice(2)) {
  const { positionals, flags } = parseArgs(argv);
  const command = positionals.shift();
  try {
    if (command === 'compile') return await cmdCompile(positionals, flags);
    if (command === 'run') return await cmdRun(positionals, flags);
    if (command === 'validate') return await cmdValidate(positionals, flags);
    if (command === 'snapshot') return await cmdSnapshot(positionals, flags);
    throw new CompileError(`未知命令: ${command ?? '(空)'}（可用: compile, run, validate, snapshot）`);
  } catch (err) {
    const info = errorToJSON(err);
    console.error(`错误 [${info.name}/${info.code}]: ${info.message}`);
    return err?.code ?? EXIT_CODES.UNKNOWN;
  }
}

const isMain = process.argv[1]
  && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  process.exitCode = await main();
}
