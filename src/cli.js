#!/usr/bin/env node
/**
 * CLI: pipeline compile <yaml> | pipeline run <yaml|plan.json>
 *      pipeline validate <yaml|plan.json> | pipeline snapshot <url>
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { compileYaml, compileFile, assertPlanIntegrity } from './compiler.js';
import { validateFile, formatReport } from './validate.js';
import { snapshotUrl } from './snapshot.js';
import { resolveLlmConfig } from './config.js';
import { LlmVisionClient } from './llm.js';
import { runPipeline } from './engine.js';
import { OpenCliDriver } from './drivers/opencli.js';
import { PlaywrightDriver } from './drivers/playwright.js';
import { CompileError, AIReviewConfigError, errorToJSON, EXIT_CODES } from './errors.js';

const VALUE_FLAGS = new Set([
  'out', 'backend', 'ai-review', 'model', 'base-url', 'api-key', 'max-tokens',
]);
const BOOL_FLAGS = new Set(['json', 'fail-open']);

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
        flags[key] = arg.slice(eq + 1);
      } else if (VALUE_FLAGS.has(key)) {
        flags[key] = argv[++i];
      } else if (BOOL_FLAGS.has(key)) {
        flags[key] = true;
      } else {
        flags[key] = true;
      }
    } else if (/^-[A-Za-z]$/.test(arg)) {
      const key = arg.slice(1);
      const mapped = key === 'o' ? 'out' : key;
      if (VALUE_FLAGS.has(mapped)) flags[mapped] = argv[++i];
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
  lines.push(`步骤数: ${result.stepsExecuted}`);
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

  const result = await runPipeline(plan, {
    backend,
    aiReviewConfig: { mode, failOpen, llm, llmConfig },
    drivers: {
      opencli: new OpenCliDriver({ session: plan.config.session }),
      playwright: new PlaywrightDriver(),
    },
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
