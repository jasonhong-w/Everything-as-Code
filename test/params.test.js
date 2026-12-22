import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compileYaml,
  resolveParams,
  assertPlanIntegrity,
  resolveStep,
} from '../src/compiler.js';
import { runPipeline } from '../src/engine.js';
import { validateYaml, validatePlanObject, formatReport, VALIDATE_RULES } from '../src/validate.js';
import { main } from '../src/cli.js';
import { FakeDriver } from '../src/drivers/fake.js';
import { PlaywrightDriver } from '../src/drivers/playwright.js';
import { CompileError, DriverError } from '../src/errors.js';

const silent = { warn() {}, info() {} };
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

const PARAM_YAML = `
version: 1
name: 参数化输入测试
config: { backend: playwright, ai_review: off }
params:
  ips:
    type: array
    required: true
    description: "目标主机"
  tag:
    type: string
    default: "default-tag"
steps:
  - { id: open_page, action: open, url: "https://example.test/" }
  - id: fill_ips
    action: fill
    target: { label: "主机" }
    text: "主机"
    value: "\${ips}"
  - id: fill_first
    action: fill
    target: { label: "首机" }
    text: "首机"
    value: "\${ips[0]}"
  - id: fill_tag
    action: fill
    target: { label: "标签" }
    text: "标签"
    value: "\${tag}"
`;

const CAPTURE_BEFORE_SAVE = `
version: 1
name: 先引用后捕获
config: { backend: playwright, ai_review: off }
steps:
  - { id: open_page, action: open, url: "https://example.test/" }
  - id: fill_first
    action: fill
    target: { label: "首机" }
    text: "首机"
    value: "\${ips[0]}"
  - id: capture_ips
    action: capture
    target: { text: "主机列表" }
    text: "主机列表"
    save: ips
`;

async function captureOutput(fn) {
  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => logs.push(args.join('\n'));
  console.error = (...args) => logs.push(`[stderr] ${args.join(' ')}`);
  try {
    const code = await fn();
    return { code, out: logs.join('\n') };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

/** 将 PlaywrightDriver 原型临时替换为 FakeDriver 等价实现，便于覆盖 CLI 路径。 */
function installFakePlaywright(t, actionLog = []) {
  const proto = PlaywrightDriver.prototype;
  const keys = ['init', 'open', 'readText', 'count', 'perform', 'currentUrl', 'close', 'screenshot', 'capture'];
  const original = Object.fromEntries(keys.map((k) => [k, proto[k]]));
  let initCalls = 0;
  let lastUrl = '';
  proto.init = async () => { initCalls += 1; };
  proto.open = async ({ url } = {}) => { lastUrl = url ?? ''; actionLog.push({ action: 'open', url }); };
  proto.readText = async (_target, step) => step.text;
  proto.count = async () => 1;
  proto.perform = async (step) => {
    actionLog.push({
      action: step.action, stepId: step.id, seq: step.seq,
      target: step.target, value: step.value, values: step.values, key: step.key,
    });
  };
  proto.screenshot = async () => Buffer.from('fake-screenshot');
  proto.capture = async () => [];
  proto.currentUrl = async () => lastUrl;
  proto.close = async () => {};
  t.after(() => Object.assign(proto, original));
  return { actionLog, initCalls: () => initCalls, reset: () => { initCalls = 0; } };
}

function tmpWorkspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pipeline-params-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const yamlPath = join(dir, 'pipeline.yaml');
  writeFileSync(yamlPath, PARAM_YAML, 'utf8');
  return { dir, yamlPath };
}

function runWith(plan, driver, extra = {}) {
  return runPipeline(plan, {
    backend: 'playwright',
    drivers: { playwright: driver },
    aiReviewConfig: { mode: 'off' },
    logger: silent,
    ...extra,
  });
}

test('无 params 的既有 YAML checksum 保持不变且 plan 不新增 params 字段', () => {
  const text = readFileSync(join(root, 'examples', 'login.yaml'), 'utf8');
  const plan = compileYaml(text, { source: 'examples/login.yaml' });
  assert.equal(plan.checksum, '63121d397c4479a5d66843b70b89178c46d02b78d9da1dfdb698d9190e82d3f9');
  assert.equal('params' in plan, false);
  assert.equal(assertPlanIntegrity(plan), true);
  assert.equal(validatePlanObject(plan).ok, true);
});

test('params 声明固化进 plan/checksum；compile 两次与有无 --plugin、不同 --param 值 checksum 全相同', async (t) => {
  const p1 = compileYaml(PARAM_YAML);
  const p2 = compileYaml(PARAM_YAML);
  assert.equal(p1.checksum, p2.checksum);
  assert.deepEqual(p1.params, {
    ips: { type: 'array', required: true, description: '目标主机' },
    tag: { type: 'string', required: false, default: 'default-tag' },
  });
  assert.equal(assertPlanIntegrity(p1), true);
  const rep = validatePlanObject(p1);
  assert.equal(rep.ok, true, formatReport(rep));

  const { dir, yamlPath } = tmpWorkspace(t);
  const pluginPath = join(dir, 'noop-plugin.mjs');
  writeFileSync(pluginPath, 'export const name = "noop"; export const hooks = {};\n', 'utf8');
  const fake = installFakePlaywright(t);

  const expectedChecksum = compileYaml(PARAM_YAML, { source: yamlPath }).checksum;
  const base = ['run', yamlPath, '--backend', 'playwright', '--ai-review', 'off', '--json'];
  const r1 = await captureOutput(() => main([...base, '--param', 'ips=10.0.0.1,10.0.0.2']));
  const r2 = await captureOutput(() => main([...base, '--plugin', pluginPath, '--param', 'ips=10.0.0.1,10.0.0.2']));
  const r3 = await captureOutput(() => main([...base, '--param', 'ips=10.0.0.9']));
  const out1 = JSON.parse(r1.out);
  const out2 = JSON.parse(r2.out);
  const out3 = JSON.parse(r3.out);

  for (const out of [out1, out2, out3]) {
    assert.equal(out.ok, true, JSON.stringify(out.error));
    assert.equal(out.checksum, expectedChecksum);
    assert.equal(out.stepsExecuted, 4);
    assert.equal(out.finalUrl, 'https://example.test/');
  }
  assert.equal(r1.out.includes('10.0.0.1'), false, '--param 值不得进入 --json 输出');
  assert.equal(r2.out.includes('10.0.0.1'), false);
  assert.equal(r3.out.includes('10.0.0.9'), false);

  assert.equal(fake.actionLog.find((a) => a.stepId === 'fill_ips').value, '10.0.0.1,10.0.0.2');
  assert.equal(fake.actionLog.find((a) => a.stepId === 'fill_tag').value, 'default-tag');
  fake.actionLog.length = 0;
  await captureOutput(() => main([...base, '--param', 'ips=10.0.0.9']));
  assert.equal(fake.actionLog.find((a) => a.stepId === 'fill_ips').value, '10.0.0.9');
});

test('编译与 validateYaml 接受 ${ips}/${ips[0]}；${undeclared} 与先引用后 capture.save 仍报 E_UNDEFINED_VAR(2)', () => {
  assert.equal(compileYaml(PARAM_YAML).checksum, compileYaml(PARAM_YAML).checksum);
  const ok = validateYaml(PARAM_YAML);
  assert.equal(ok.ok, true, formatReport(ok));
  assert.equal(ok.errors.length, 0);

  const undeclared = PARAM_YAML.replace('"${ips[0]}"', '"${undeclared}"');
  assert.throws(() => compileYaml(undeclared), (err) => err instanceof CompileError
    && err.details?.rule === 'E_UNDEFINED_VAR' && /undeclared/.test(err.message));
  const undefRep = validateYaml(undeclared);
  assert.equal(undefRep.ok, false);
  const d = undefRep.errors.find((e) => e.rule === 'E_UNDEFINED_VAR');
  assert.ok(d, formatReport(undefRep));
  assert.equal(d.exitCode, 2);
  assert.match(d.path, /^steps\[2\]/);
  assert.match(d.message, /undeclared/);

  assert.throws(() => compileYaml(CAPTURE_BEFORE_SAVE), (err) => err instanceof CompileError
    && err.details?.rule === 'E_UNDEFINED_VAR' && /ips/.test(err.message));
  const captureRep = validateYaml(CAPTURE_BEFORE_SAVE);
  assert.ok(captureRep.errors.some((e) => e.rule === 'E_UNDEFINED_VAR' && e.exitCode === 2));
});

test('params 声明严格校验；参数名与 capture.save 同名报 CompileError', () => {
  assert.equal(typeof VALIDATE_RULES.E_PARAM_DECL, 'string');
  assert.match(VALIDATE_RULES.E_UNDEFINED_VAR, /params/);

  const badCases = [
    PARAM_YAML.replace('  ips:', '  1bad:'),
    PARAM_YAML.replace('type: array', 'type: number'),
    PARAM_YAML.replace('required: true', 'required: "yes"'),
    PARAM_YAML.replace('description: "目标主机"', 'description: 123'),
    PARAM_YAML.replace('    type: array\n', '    type: array\n    default: "10.0.0.1"\n'),
    PARAM_YAML.replace('    default: "default-tag"\n', '    default: ["a"]\n'),
    PARAM_YAML.replace('    required: true\n', '    required: true\n    unknown: 1\n'),
    PARAM_YAML.replace('params:\n  ips:', 'params: "bad"\n  ips:'),
  ];
  for (const yaml of badCases) {
    assert.throws(() => compileYaml(yaml), CompileError);
    const rep = validateYaml(yaml);
    assert.equal(rep.ok, false, formatReport(rep));
    assert.ok(rep.errors.some((e) => e.code === 2), formatReport(rep));
  }

  const named = validateYaml(PARAM_YAML.replace('  ips:\n', '  1bad:\n'));
  assert.ok(named.errors.some((e) => e.path === 'params.1bad'));
  const badType = validateYaml(PARAM_YAML.replace('type: array', 'type: number'));
  assert.ok(badType.errors.some((e) => e.path === 'params.ips'));
  const unknownField = validateYaml(PARAM_YAML.replace('    required: true\n', '    required: true\n    unknown: 1\n'));
  assert.ok(unknownField.errors.some((e) => e.path === 'params.ips'));

  const conflict = PARAM_YAML.replace('save: ips', 'save: tag').replace(
    '  - id: fill_tag',
    '  - id: capture_tag\n    action: capture\n    target: { text: "主机列表" }\n    text: "主机列表"\n    save: tag\n  - id: fill_tag',
  );
  assert.throws(() => compileYaml(conflict), (err) => err instanceof CompileError && /tag/.test(err.message));
  const conflictRep = validateYaml(conflict);
  assert.ok(conflictRep.errors.some((e) => e.path === 'params.tag'));
});

test('resolveParams：全新对象、优先级、类型转换、required 与未知 key', () => {
  const plan = compileYaml(PARAM_YAML);
  const v1 = resolveParams(plan, { params: { ips: '10.0.0.1, 10.0.0.2' } });
  assert.deepEqual(v1, { ips: ['10.0.0.1', '10.0.0.2'], tag: 'default-tag' });
  assert.deepEqual(resolveParams(plan, { params: { ips: '10.0.0.1' } }).ips, ['10.0.0.1']);
  assert.deepEqual(resolveParams(plan, { params: { ips: ['10.0.0.1, 10.0.0.2', '10.0.0.3'] } }).ips,
    ['10.0.0.1', '10.0.0.2', '10.0.0.3']);
  assert.equal(resolveParams(plan, { params: { ips: '10.0.0.1', tag: ['a', 'b'] } }).tag, 'a,b');

  const v2 = resolveParams(plan, { vars: { ips: ['10.0.0.1'], extra: 'ok' }, params: { ips: '10.0.0.9' } });
  assert.deepEqual(v2.ips, ['10.0.0.9']);
  assert.equal(v2.extra, 'ok');
  assert.notEqual(v2, resolveParams(plan, { params: { ips: '10.0.0.9' } }));

  const requiredPlan = compileYaml(PARAM_YAML.replace('    required: true\n', '    required: true\n'));
  assert.throws(() => resolveParams(requiredPlan, {}), (err) => err instanceof CompileError
    && err.code === 2 && /ips/.test(err.message));
  assert.throws(() => resolveParams(plan, { params: { mystery: 'x' } }), (err) => err instanceof CompileError
    && err.code === 2 && /mystery/.test(err.message));
  assert.deepEqual(resolveParams(compileYaml(PARAM_YAML.replace('    required: true\n', '')), {}),
    { tag: 'default-tag' });
});

test('CLI --param 重复/含 =/逗号数组、--params-file、PIPELINE_PARAMS 优先级与合并写入 actionLog', async (t) => {
  const { dir, yamlPath } = tmpWorkspace(t);
  const fake = installFakePlaywright(t);
  const base = ['run', yamlPath, '--backend', 'playwright', '--ai-review', 'off', '--json'];
  const prevEnv = process.env.PIPELINE_PARAMS;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.PIPELINE_PARAMS;
    else process.env.PIPELINE_PARAMS = prevEnv;
  });
  delete process.env.PIPELINE_PARAMS;

  const r1 = await captureOutput(() => main([
    ...base, '--param=ips=10.0.0.1, 10.0.0.2', '--param', 'ips=10.0.0.3', '--param', 'tag=a=b',
  ]));
  assert.equal(JSON.parse(r1.out).ok, true, r1.out);
  assert.equal(fake.actionLog.find((a) => a.stepId === 'fill_ips').value, '10.0.0.1,10.0.0.2,10.0.0.3');
  assert.equal(fake.actionLog.find((a) => a.stepId === 'fill_first').value, '10.0.0.1');
  assert.equal(fake.actionLog.find((a) => a.stepId === 'fill_tag').value, 'a=b');

  const paramsFile = join(dir, 'params.json');
  writeFileSync(paramsFile, JSON.stringify({ ips: ['10.0.0.4'], tag: 'from-file' }), 'utf8');
  process.env.PIPELINE_PARAMS = JSON.stringify({ ips: ['10.0.0.5'], tag: 'from-env' });
  fake.actionLog.length = 0;
  const r2 = await captureOutput(() => main([
    ...base, '--params-file', paramsFile, '--param', 'tag=from-cli',
  ]));
  assert.equal(JSON.parse(r2.out).ok, true, r2.out);
  assert.equal(fake.actionLog.find((a) => a.stepId === 'fill_ips').value, '10.0.0.4');
  assert.equal(fake.actionLog.find((a) => a.stepId === 'fill_tag').value, 'from-cli');

  const yamlParamsFile = join(dir, 'params.yaml');
  writeFileSync(yamlParamsFile, 'ips:\n  - 10.0.0.6\ntag: from-yaml-file\n', 'utf8');
  delete process.env.PIPELINE_PARAMS;
  fake.actionLog.length = 0;
  const r3 = await captureOutput(() => main([...base, '--params-file', yamlParamsFile]));
  assert.equal(JSON.parse(r3.out).ok, true, r3.out);
  assert.equal(fake.actionLog.find((a) => a.stepId === 'fill_ips').value, '10.0.0.6');
  assert.equal(fake.actionLog.find((a) => a.stepId === 'fill_tag').value, 'from-yaml-file');

  const envFile = join(dir, 'env-params.json');
  writeFileSync(envFile, JSON.stringify({ ips: '10.0.0.7' }), 'utf8');
  process.env.PIPELINE_PARAMS = envFile;
  fake.actionLog.length = 0;
  const r4 = await captureOutput(() => main([...base]));
  assert.equal(JSON.parse(r4.out).ok, true, r4.out);
  assert.equal(fake.actionLog.find((a) => a.stepId === 'fill_ips').value, '10.0.0.7');
  assert.equal(fake.actionLog.find((a) => a.stepId === 'fill_tag').value, 'default-tag');
});

test('非法 --param / 未知 key / 非法文件 / 缺必填 → 退出码 2 且 driver 未 init', async (t) => {
  const { dir, yamlPath } = tmpWorkspace(t);
  const fake = installFakePlaywright(t);
  const base = ['run', yamlPath, '--backend', 'playwright', '--ai-review', 'off', '--json'];
  const prevEnv = process.env.PIPELINE_PARAMS;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.PIPELINE_PARAMS;
    else process.env.PIPELINE_PARAMS = prevEnv;
  });
  delete process.env.PIPELINE_PARAMS;

  const invalidParamsFile = join(dir, 'bad-params.yaml');
  writeFileSync(invalidParamsFile, '- not\n- a\n- map\n', 'utf8');
  const unknownKeyFile = join(dir, 'unknown-params.json');
  writeFileSync(unknownKeyFile, JSON.stringify({ mystery: 'x' }), 'utf8');

  const cases = [
    ['缺必填', [...base]],
    ['未知 key', [...base, '--param', 'ips=10.0.0.1', '--param', 'mystery=x']],
    ['非法 key', [...base, '--param', '1bad=x']],
    ['缺少 =', [...base, '--param', 'ips']],
    ['--param 缺值', [...base, '--param']],
    ['--params-file 缺值', [...base, '--params-file']],
    ['文件不存在', [...base, '--params-file', join(dir, 'missing.json')]],
    ['文件非对象映射', [...base, '--params-file', invalidParamsFile]],
    ['文件含未知 key', [...base, '--params-file', unknownKeyFile]],
    ['环境变量非法 JSON', [...base, '--param', 'ips=10.0.0.1']],
  ];
  for (const [label, argv] of cases) {
    if (label === '环境变量非法 JSON') process.env.PIPELINE_PARAMS = '{broken';
    const { code, out } = await captureOutput(() => main(argv));
    assert.equal(code, 2, `${label}: ${out}`);
    assert.equal(fake.initCalls(), 0, `${label}: driver 不应 init`);
  }
  process.env.PIPELINE_PARAMS = JSON.stringify({ mystery: 'x' });
  const envUnknown = await captureOutput(() => main([...base, '--param', 'ips=10.0.0.1']));
  assert.equal(envUnknown.code, 2);
  assert.equal(fake.initCalls(), 0);
  delete process.env.PIPELINE_PARAMS;
});

test('resolveStep 数组空/索引越界 → DriverError(1)', async () => {
  const step = { id: 'fill_first', action: 'fill', value: '${ips[0]}' };
  assert.throws(() => resolveStep(step, { ips: [] }), (err) => err instanceof DriverError
    && err.code === 1 && /索引越界/.test(err.message));
  assert.equal(resolveStep({ ...step, value: '${ips}' }, { ips: [] }).value, '');

  const plan = compileYaml(PARAM_YAML);
  const actionLog = [];
  const driver = FakeDriver.fromPlan(plan, { actionLog });
  const r = await runWith(plan, driver, { params: { ips: '' } });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 1);
  assert.match(r.error.message, /索引越界/);
  assert.equal(actionLog.some((a) => a.stepId === 'fill_first'), false);
});

test('插件从 beforeRun 起读取 ctx.vars.ips / ctx.options 不含参数值；改写 ctx.vars 产生 PluginError', async (t) => {
  const { dir, yamlPath } = tmpWorkspace(t);
  const fake = installFakePlaywright(t);
  const readFile = join(dir, 'read-vars.mjs');
  const outFile = join(dir, 'vars-seen.json');
  writeFileSync(readFile, `
import { writeFileSync } from 'node:fs';
export const name = 'vars-reader';
export const hooks = {
  beforeRun(ctx) {
    writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
      ips: ctx.vars.ips, tag: ctx.vars.tag,
      hasOptionsParams: 'params' in ctx.options,
      hasOptionsVars: 'vars' in ctx.options,
    }));
  },
};
`, 'utf8');
  const base = ['run', yamlPath, '--backend', 'playwright', '--ai-review', 'off', '--json',
    '--param', 'ips=10.0.0.1,10.0.0.2'];
  const r1 = await captureOutput(() => main([...base, '--plugin', readFile]));
  assert.equal(JSON.parse(r1.out).ok, true, r1.out);
  assert.deepEqual(JSON.parse(readFileSync(outFile, 'utf8')), {
    ips: ['10.0.0.1', '10.0.0.2'],
    tag: 'default-tag',
    hasOptionsParams: false,
    hasOptionsVars: false,
  });

  const mutateFile = join(dir, 'mutate-vars.mjs');
  writeFileSync(mutateFile, `
export const name = 'vars-mutator';
export const hooks = { beforeRun(ctx) { ctx.vars.ips = ['10.0.0.9']; } };
`, 'utf8');
  fake.reset();
  const r2 = await captureOutput(() => main([...base, '--plugin', mutateFile]));
  const out2 = JSON.parse(r2.out);
  assert.equal(out2.ok, false);
  assert.equal(out2.error.code, 40);
  assert.equal(fake.initCalls(), 0);
});
