/**
 * osslog 变更流水线扩展核心单测：
 * upload / capture_text / when / --dry-run / --mode / outputs / 脱敏 / 双后端回退。
 * 全部使用纯函数与注入桩，无真实浏览器或 opencli 进程。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  compileYaml, stableStringify, planChecksum, assertPlanIntegrity, resolveStep,
} from '../src/compiler.js';
import {
  STEP_KEYS, ACTIONS, STEP_WHEN_VALUES, UPLOAD_ACTIONS, CAPTURE_TEXT_ACTIONS,
  MULTI_MATCH_ACTIONS, VALUE_ACTIONS, STEP_FIELDS_BY_ACTION,
} from '../src/schema.js';
import { validateYaml, validatePlanObject, formatReport, VALIDATE_RULES } from '../src/validate.js';
import { runPipeline, DEFAULT_MAX_OUTPUT_CHARS } from '../src/engine.js';
import { main, parseArgs } from '../src/cli.js';
import { PlaywrightDriver } from '../src/drivers/playwright.js';
import {
  OpenCliDriver, CAPTURE_TEXT_CODE, UPLOAD_FILE_CODE,
  SELECT_CUSTOM_CODE, CHECK_BY_VALUES_CODE,
} from '../src/drivers/opencli.js';
import { FakeDriver } from '../src/drivers/fake.js';
import {
  CompileError, DriverError, AmbiguousTargetError, TextMismatchError,
  redactSensitiveText, redactFilePath,
} from '../src/errors.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const silent = { warn() {}, info() {}, error() {} };
const FILE_CSS = 'div.t-upload.t-upload--theme-file-input input[type=file]';
const CONTENT_CSS = '.change-detail-body';
const FILE_PATH = '/tmp/example/oss_db.xml';
const BIZ_NAME = '示例业务 biz 1001';
const DETAIL_BODY = '变更详情正文：\n县级数据库 oss_db.xml 变更内容 2048\n备注: 例行发布';

const YAML = `
version: 1
name: osslog 变更核心测试
config: { backend: playwright, ai_review: off }
params:
  oss_file: { type: string, required: true }
  biz_name: { type: string, required: true }
steps:
  - { id: open_change_list, action: open, url: "https://app.test/#/businessChange" }
  - id: click_new_change
    action: click
    target: { role: button, name: "新建变更任务" }
    text: "新建变更任务"
  - id: upload_xml
    action: upload
    target: { role: button, name: "选择文件" }
    text: "选择文件"
    file_css: "${FILE_CSS}"
    value: "\${oss_file}"
  - id: click_upload_file
    action: click
    target: { role: button, name: "上传文件" }
    text: "上传文件"
  - id: capture_change_detail
    action: capture_text
    target: { css: ".t-dialog" }
    text: "变更详情"
    content_css: "${CONTENT_CSS}"
    save: change_detail
    output: detail_preview
  - id: submit_change
    action: click
    when: execute_only
    target: { role: button, name: "提交" }
    text: "提交"
`;

const params = { oss_file: FILE_PATH, biz_name: BIZ_NAME };

function makeSpawn(handler = () => ({ stdout: JSON.stringify({ ok: true, data: {} }) })) {
  const calls = [];
  const spawnImpl = (bin, args) => {
    calls.push({ bin, args });
    const res = handler(args, calls.length) || { stdout: JSON.stringify({ ok: true, data: {} }) };
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      if (res.stdout) child.stdout.emit('data', Buffer.from(res.stdout));
      if (res.stderr) child.stderr.emit('data', Buffer.from(res.stderr));
      child.emit('close', res.code ?? 0);
    });
    return child;
  };
  return { spawnImpl, calls };
}

const okData = (data) => JSON.stringify({ ok: true, data });

function makeUploadPwPage({ count = 1, missingSetInputFiles = false, failMessage = '' } = {}) {
  const calls = [];
  const locator = {
    count: async () => count,
    first() { return this; },
    setInputFiles: missingSetInputFiles ? undefined : async (value) => {
      calls.push({ type: 'setInputFiles', value });
      if (failMessage) throw new Error(failMessage);
    },
  };
  const page = {
    locator(css) {
      calls.push({ type: 'locator', css });
      return locator;
    },
    waitForLoadState: async () => {},
  };
  return { page, calls };
}

function makeCapturePwPage({ count = 1, text = DETAIL_BODY, texts } = {}) {
  const calls = [];
  const locator = {
    count: async () => count,
    first() { return this; },
    innerText: async () => { calls.push('innerText'); return text; },
    allInnerTexts: async () => {
      calls.push('allInnerTexts');
      return texts ?? Array.from({ length: count }, () => text);
    },
  };
  return {
    page: {
      locator(css) { calls.push(`locator:${css}`); return locator; },
      getByText(value) { calls.push(`getByText:${value}`); return locator; },
      waitForLoadState: async () => {},
    },
    calls,
  };
}

// ---------- 1. schema / compiler / validate ----------

test('schema 常量、固定键序与旧 plan checksum 字节级兼容', () => {
  for (const key of ['when', 'file_css', 'content_css', 'output']) assert.ok(STEP_KEYS.includes(key));
  for (const action of ['upload', 'capture_text']) assert.ok(ACTIONS.includes(action));
  assert.deepEqual([...STEP_WHEN_VALUES], ['always', 'execute_only']);
  assert.deepEqual([...UPLOAD_ACTIONS], ['upload']);
  assert.deepEqual([...CAPTURE_TEXT_ACTIONS], ['capture_text']);
  assert.deepEqual([...MULTI_MATCH_ACTIONS], ['capture', 'capture_text']);
  assert.ok(VALUE_ACTIONS.includes('upload'));
  assert.deepEqual(STEP_FIELDS_BY_ACTION.upload, ['target', 'text', 'anchor', 'value', 'file_css']);
  assert.deepEqual(STEP_FIELDS_BY_ACTION.capture_text, [
    'target', 'text', 'anchor', 'save', 'take', 'output', 'content_css',
  ]);
  // 旧断言不回归
  assert.deepEqual(STEP_FIELDS_BY_ACTION.open, ['url']);
  assert.deepEqual(STEP_FIELDS_BY_ACTION.select_custom, ['target', 'text', 'anchor', 'value', 'dropdown']);
  assert.deepEqual(STEP_FIELDS_BY_ACTION.check_by_values, ['target', 'text', 'anchor', 'match', 'match_values']);
  for (const rule of ['E_WHEN_INVALID', 'E_STATIC_CSS_INVALID', 'W_EXECUTE_ONLY_STEP']) {
    assert.equal(typeof VALIDATE_RULES[rule], 'string');
    assert.ok(VALIDATE_RULES[rule].length > 0);
  }

  const legacy = compileYaml(readFileSync(join(ROOT, 'examples/login.yaml'), 'utf8'),
    { source: 'examples/login.yaml' });
  assert.equal(legacy.checksum, '63121d397c4479a5d66843b70b89178c46d02b78d9da1dfdb698d9190e82d3f9');
  assert.equal('when' in legacy.steps[0], false, '默认 always 不写入 plan');
});

test('静态字段禁 ${}、when 枚举、checksum 稳定且不含运行时值、round-trip 一致', () => {
  const p1 = compileYaml(YAML);
  const p2 = compileYaml(YAML);
  assert.match(p1.checksum, /^[0-9a-f]{64}$/);
  assert.equal(p1.checksum, p2.checksum);
  assert.equal(planChecksum(p1), p1.checksum);
  assert.equal(assertPlanIntegrity(p1), true);
  assert.equal(stableStringify(p1), stableStringify(p2));
  assert.equal(p1.steps[2].value, '${oss_file}');
  assert.equal(p1.steps[4].output, 'detail_preview');
  assert.equal(p1.steps[5].when, 'execute_only');
  assert.equal('when' in p1.steps[0], false);
  const dumped = stableStringify(p1);
  for (const runtime of [FILE_PATH, BIZ_NAME, DETAIL_BODY, '2048']) {
    assert.equal(dumped.includes(runtime), false, `plan 泄漏运行时值: ${runtime}`);
  }
  // resolveStep 仅插值 value，text/target/file_css/content_css/when 永不插值
  const resolved = resolveStep(p1.steps[2], params);
  assert.equal(resolved.value, FILE_PATH);
  assert.equal(resolved.file_css, FILE_CSS);
  assert.equal(resolved.text, '选择文件');

  const rep = validateYaml(YAML);
  assert.equal(rep.ok, true, formatReport(rep));
  assert.equal(rep.errors.length, 0);
  assert.equal(validatePlanObject(p1).ok, true, formatReport(validatePlanObject(p1)));
  assert.ok(rep.warnings.some((w) => w.rule === 'W_EXECUTE_ONLY_STEP'
    && w.path === 'steps[5].when' && w.exitCode === 0));
  const cssPaths = rep.warnings.filter((w) => w.rule === 'W_CSS_TARGET').map((w) => w.path);
  assert.ok(cssPaths.includes('steps[2].file_css'));
  assert.ok(cssPaths.includes('steps[4].content_css'));

  // E_PLAN_NORMALIZED round-trip：带 when 的 plan 再编译一致；篡改后报错
  const cloned = structuredClone(p1);
  cloned.checksum = planChecksum(cloned);
  assert.equal(validatePlanObject(cloned).ok, true, formatReport(validatePlanObject(cloned)));
  const drifted = structuredClone(p1);
  drifted.steps[5].when = 'bogus';
  drifted.checksum = planChecksum(drifted);
  assert.ok(validatePlanObject(drifted).errors.some((d) => d.rule === 'E_PLAN_NORMALIZED'));
  const checksumDrift = structuredClone(p1);
  checksumDrift.steps[5].when = 'always'; // 合法值但 checksum 未重算
  assert.ok(validatePlanObject(checksumDrift).errors.some((d) => d.rule === 'E_CHECKSUM'));

  // ${} 禁令与非法 when
  const cases = [
    [YAML.replace('text: "选择文件"', 'text: "${biz_name}"'), undefined],
    [YAML.replace('target: { role: button, name: "选择文件" }', 'target: { role: button, name: "${biz_name}" }'), undefined],
    [YAML.replace(`file_css: "${FILE_CSS}"`, 'file_css: "input.${x}"'), 'E_STATIC_CSS_INVALID'],
    [YAML.replace(`content_css: "${CONTENT_CSS}"`, 'content_css: ".${detail}"'), 'E_STATIC_CSS_INVALID'],
    [YAML.replace('when: execute_only', 'when: "${biz_name}"'), 'E_WHEN_INVALID'],
    [YAML.replace('when: execute_only', 'when: sometimes'), 'E_WHEN_INVALID'],
  ];
  for (const [bad, rule] of cases) {
    assert.throws(() => compileYaml(bad), (err) => err instanceof CompileError
      && err.code === 2 && (!rule || err.details?.rule === rule), bad);
    const badRep = validateYaml(bad);
    assert.equal(badRep.ok, false, bad);
    assert.equal(badRep.errors.some((e) => e.code === 2), true, formatReport(badRep));
  }
  // 字段错配
  assert.throws(() => compileYaml(YAML.replace('    value: "${oss_file}"\n', '')), CompileError);
  assert.throws(() => compileYaml(YAML.replace('    save: change_detail\n', '')), CompileError);
  assert.throws(() => compileYaml(YAML.replace('    save: change_detail\n', '    save: change_detail\n    value: "x"\n')), CompileError);
  assert.throws(() => compileYaml(YAML.replace('    file_css: "' + FILE_CSS + '"\n', '    file_css: "' + FILE_CSS + '"\n    save: x\n')), CompileError);
});

test('save/output 与 params 重名 E_PARAM_DECL；capture_text.save 裸 ${} E_VAR_NOT_ARRAY；文字锚点门禁', () => {
  assert.throws(() => compileYaml(YAML.replace('  biz_name: { type: string, required: true }',
    '  change_detail: { type: string, required: true }')),
  (err) => err instanceof CompileError && err.code === 2 && err.details?.rule === 'E_PARAM_DECL');
  assert.throws(() => compileYaml(YAML.replace('  biz_name: { type: string, required: true }',
    '  detail_preview: { type: string, required: true }')),
  (err) => err instanceof CompileError && err.code === 2 && err.details?.rule === 'E_PARAM_DECL');
  // 两个 capture 类步骤重复 save
  assert.throws(() => compileYaml(YAML.replace('  - id: submit_change',
    `  - id: duplicate_capture
    action: capture_text
    target: { css: ".t-dialog" }
    text: "变更详情"
    save: change_detail
  - id: submit_change`)),
  (err) => err instanceof CompileError && err.code === 2 && err.details?.rule === 'E_PARAM_DECL');
  // capture_text.save 是字符串变量，裸引用在 match_values 报 E_VAR_NOT_ARRAY
  const bare = YAML.replace('  - id: submit_change', `  - id: check_by_detail
    action: check_by_values
    target: { css: ".t-dialog" }
    text: "变更详情"
    match:
      row: { css: ".t-dialog tr" }
      value_header: "名称"
      header_css: ".t-dialog th"
      checkbox_css: "input[type=checkbox]"
    match_values: ["\${change_detail}"]
  - id: submit_change`);
  assert.throws(() => compileYaml(bare), (err) => err instanceof CompileError
    && err.code === 2 && err.details?.rule === 'E_VAR_NOT_ARRAY');
  const bareRep = validateYaml(bare);
  assert.equal(bareRep.errors.some((e) => e.rule === 'E_VAR_NOT_ARRAY'), true, formatReport(bareRep));

  // 文字锚点门禁镜像一字不改
  const conflict = validateYaml(YAML
    .replace('    target: { css: ".t-dialog" }', '    target: { label: "变更详情" }')
    .replace('    text: "变更详情"', '    text: "详情"'));
  assert.ok(conflict.errors.some((e) => e.rule === 'E_TEXT_ANCHOR_CONFLICT'
    && e.path === 'steps[4].text'));
});

// ---------- 2. 条件分支 fail-closed ----------

test('dryRun fail-closed：无 execute_only / 首个 execute_only 前无 capture_text，driver 未 init', async () => {
  const noWhen = YAML.replace('    when: execute_only\n', '');
  const actionLog = [];
  const driver = FakeDriver.fromPlan(compileYaml(noWhen), { actionLog });
  let inited = false;
  driver.init = async () => { inited = true; };

  const r1 = await runPipeline(compileYaml(noWhen), {
    backend: 'playwright', dryRun: true, drivers: { playwright: driver },
    aiReviewConfig: { mode: 'off' }, params, logger: silent,
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.error.code, 2);
  assert.equal(r1.error.rule, 'E_DRY_RUN_INVALID');
  assert.equal(r1.mode, 'dry_run');
  assert.equal(inited, false);
  assert.equal(actionLog.length, 0);

  const noCapture = YAML.replace('    action: capture_text', '    action: click')
    .replace(`    content_css: "${CONTENT_CSS}"\n`, '')
    .replace('    save: change_detail\n', '')
    .replace('    output: detail_preview\n', '');
  const p2 = compileYaml(noCapture);
  const driver2 = FakeDriver.fromPlan(p2, { actionLog });
  driver2.init = async () => { inited = true; };
  const r2 = await runPipeline(p2, {
    backend: 'playwright', dryRun: true, drivers: { playwright: driver2 },
    aiReviewConfig: { mode: 'off' }, params, logger: silent,
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 2);
  assert.equal(r2.error.rule, 'E_DRY_RUN_NO_OUTPUT');
  assert.equal(inited, false);
  assert.equal(actionLog.length, 0);

  const r3 = await runPipeline(compileYaml(YAML), {
    backend: 'playwright', dryRun: 'yes', drivers: { playwright: FakeDriver.fromPlan(compileYaml(YAML)) },
    aiReviewConfig: { mode: 'off' }, params, logger: silent,
  });
  assert.equal(r3.error.code, 2);
  assert.equal(r3.error.rule, 'E_DRY_RUN_INVALID');
});

test('dry-run 只执行到 capture_text；execute 全执行；CLI --dry-run/--mode 合法与非法', async () => {
  const plan = compileYaml(YAML);
  const actionLog = [];
  const hooks = [];
  const plugin = {
    name: 'observer',
    hooks: {
      beforeStep(ctx) { hooks.push(`before:${ctx.step.id}`); },
      afterStep(ctx) { hooks.push(`after:${ctx.step.id}`); },
    },
  };
  const dry = await runPipeline(plan, {
    backend: 'playwright', dryRun: true,
    drivers: { playwright: FakeDriver.fromPlan(plan, {
      actionLog, captureTextResults: { capture_change_detail: DETAIL_BODY },
    }) },
    aiReviewConfig: { mode: 'off' }, params, plugins: [plugin], logger: silent,
  });
  assert.equal(dry.ok, true, JSON.stringify(dry.error));
  assert.equal(dry.mode, 'dry_run');
  assert.equal(dry.stepsExecuted, 5);
  assert.deepEqual(dry.events.map((e) => e.id), [
    'open_change_list', 'click_new_change', 'upload_xml', 'click_upload_file', 'capture_change_detail',
  ]);
  assert.deepEqual(dry.skippedSteps, [{ seq: 5, id: 'submit_change', reason: 'DRY_RUN' }]);
  assert.equal(actionLog.some((e) => e.stepId === 'submit_change'), false);
  assert.equal(hooks.some((h) => h.includes('submit_change')), false);
  assert.deepEqual(dry.outputs, { detail_preview: DETAIL_BODY });
  assert.equal(dry.events[4].outputKey, 'detail_preview');

  const fullLog = [];
  const full = await runPipeline(plan, {
    backend: 'playwright', dryRun: false,
    drivers: { playwright: FakeDriver.fromPlan(plan, {
      actionLog: fullLog, captureTextResults: { capture_change_detail: DETAIL_BODY },
    }) },
    aiReviewConfig: { mode: 'off' }, params, logger: silent,
  });
  assert.equal(full.ok, true, JSON.stringify(full.error));
  assert.equal(full.mode, 'execute');
  assert.equal(full.stepsExecuted, 6);
  assert.deepEqual(full.skippedSteps, []);
  assert.equal(fullLog.some((e) => e.stepId === 'submit_change'), true);

  assert.deepEqual(parseArgs(['run', 'x.yaml', '--dry-run']).flags['dry-run'], true);
  assert.equal(parseArgs(['run', 'x.yaml', '--mode', 'dry-run']).flags.mode, 'dry-run');
  const badMode = await main(['run', join(ROOT, 'examples/login.yaml'), '--mode', 'bogus']);
  assert.equal(badMode, 2);
});

test('dry-run 遇到首个 execute_only 即停止；后续 always 步也不执行', async () => {
  const plan = compileYaml(YAML.replace('    text: \"提交\"',
    '    text: \"提交\"\n  - id: after_submit\n    action: click\n    target: { role: button, name: \"返回列表\" }\n    text: \"返回列表\"'));
  const actionLog = [];
  const r = await runPipeline(plan, {
    backend: 'playwright', dryRun: true,
    drivers: { playwright: FakeDriver.fromPlan(plan, {
      actionLog, captureTextResults: { capture_change_detail: DETAIL_BODY },
    }) },
    aiReviewConfig: { mode: 'off' }, params, logger: silent,
  });
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.stepsExecuted, 5);
  assert.deepEqual(r.skippedSteps.map((s) => s.id), ['submit_change', 'after_submit']);
  assert.equal(actionLog.some((e) => e.stepId === 'after_submit'), false);
});

// ---------- 3. 文本返回与脱敏 ----------

test('redactSensitiveText 保留换行并脱敏凭据/超长文本；redactFilePath 脱敏路径', () => {
  assert.equal(DEFAULT_MAX_OUTPUT_CHARS, 65536);
  const text = '第一行\nAuthorization: Bearer SECRET_TOKEN_abc\nkey=SUPERSECRET123\nCookie: sid=XYZ\n最后一行';
  const red = redactSensitiveText(text);
  assert.equal(red.includes('\n'), true);
  assert.equal(red.includes('SECRET_TOKEN_abc'), false);
  assert.equal(red.includes('SUPERSECRET123'), false);
  assert.equal(red.includes('sid=XYZ'), false);
  assert.equal(red.includes('第一行'), true);
  assert.equal(red.includes('最后一行'), true);

  const long = 'A'.repeat(120);
  const cut = redactSensitiveText(long, { maxChars: 60 });
  assert.ok(cut.length <= 60);
  assert.match(cut, /\[redacted-truncated\]$/);
  assert.equal(redactFilePath(`ENOENT: open '${FILE_PATH}'`), "ENOENT: open '[redacted-file-path]'");
  assert.equal(redactFilePath('C:\\Users\\jason\\Downloads\\oss_db.xml'), '[redacted-file-path]');
  assert.equal(redactFilePath(undefined), undefined);
});

test('capture_text 正文只进 outputs，凭据脱敏；events/plan/checksum 无正文；插件 ctx 只读冻结', async () => {
  const plan = compileYaml(YAML);
  const body = `变更详情\nAuthorization: Bearer TOKEN_SHOULD_BE_REDACTED\n${DETAIL_BODY}`;
  let afterRunOutputs = null;
  const plugin = {
    name: 'output-probe',
    hooks: {
      beforeStep(ctx) {
        assert.equal(Object.isFrozen(ctx.step), true);
        assert.equal(Object.isFrozen(ctx.step.target), true);
        assert.throws(() => { ctx.step.file_css = 'x'; }, TypeError);
      },
      afterRun(ctx) {
        assert.equal(Object.isFrozen(ctx.result.outputs), true);
        assert.throws(() => { ctx.result.outputs.detail_preview = 'tamper'; }, TypeError);
        afterRunOutputs = { ...ctx.result.outputs };
      },
    },
  };
  const r = await runPipeline(plan, {
    backend: 'playwright', dryRun: true,
    drivers: { playwright: FakeDriver.fromPlan(plan, {
      captureTextResults: { capture_change_detail: body },
    }) },
    aiReviewConfig: { mode: 'off' }, params, plugins: [plugin], logger: silent,
  });
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.outputs.detail_preview.includes('TOKEN_SHOULD_BE_REDACTED'), false);
  assert.equal(r.outputs.detail_preview.includes('变更详情'), true);
  assert.deepEqual(afterRunOutputs, r.outputs);
  const dumped = JSON.stringify({ events: r.events, checksum: r.checksum, plan });
  assert.equal(dumped.includes('变更详情正文'), false);
  assert.equal(dumped.includes('TOKEN_SHOULD_BE_REDACTED'), false);
  assert.equal(dumped.includes('2048'), false);
  assert.equal(dumped.includes(FILE_PATH), false);
  assert.equal(r.events[4].outputKey, 'detail_preview');

  // 自定义 output 缺省时等于 save
  const defaultOutput = compileYaml(YAML.replace('    output: detail_preview\n', ''));
  assert.equal(defaultOutput.steps[4].output, 'change_detail');
  const r2 = await runPipeline(defaultOutput, {
    backend: 'playwright', dryRun: true,
    drivers: { playwright: FakeDriver.fromPlan(defaultOutput, {
      captureTextResults: { capture_change_detail: '预览正文' },
    }) },
    aiReviewConfig: { mode: 'off' }, params, logger: silent,
  });
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.outputs, { change_detail: '预览正文' });
  assert.equal(r2.events[4].outputKey, 'change_detail');

  // capture IPv4 语义与 take 不变
  const ipv4 = compileYaml(`
version: 1
name: ip
config: { backend: playwright, ai_review: off }
steps:
  - { id: open_page, action: open, url: "https://example.test/" }
  - id: cap_ips
    action: capture
    target: { css: ".ips" }
    text: "主机列表"
    save: ips
    take: 2
`);
  const capDriver = new FakeDriver({
    actionLog: [],
    texts: { cap_ips: '主机列表' },
    captureResults: ['10.0.0.1', '10.0.0.2', '10.0.0.3', '999.1.1.1'],
  });
  const r3 = await runPipeline(ipv4, {
    backend: 'playwright', drivers: { playwright: capDriver },
    aiReviewConfig: { mode: 'off' }, logger: silent,
  });
  assert.equal(r3.ok, true);
  assert.equal(capDriver.actionLog.some((e) => e.action === 'capture'), true);
});

// ---------- 4. 上传、双后端与回退 ----------

test('PlaywrightDriver._upload / _capture_text：setInputFiles、0/多命中、缺能力与路径脱敏', async () => {
  const step = {
    id: 'upload_xml', seq: 2, action: 'upload',
    target: { role: 'button', name: '选择文件' }, text: '选择文件',
    file_css: FILE_CSS, value: FILE_PATH,
  };
  const h1 = makeUploadPwPage();
  const d1 = new PlaywrightDriver({ page: h1.page });
  await d1.perform(step);
  assert.deepEqual(h1.calls, [
    { type: 'locator', css: FILE_CSS },
    { type: 'setInputFiles', value: FILE_PATH },
  ]);
  const log = JSON.stringify(d1.actionLog);
  assert.equal(log.includes(FILE_PATH), false);
  assert.equal(log.includes('[redacted-file-path]'), true);
  assert.equal(d1.actionLog[0].file_css, FILE_CSS);

  await assert.rejects(
    () => new PlaywrightDriver({ page: makeUploadPwPage({ count: 0 }).page }).perform(step),
    (err) => err instanceof DriverError && err.code === 1 && err.stepId === 'upload_xml',
  );
  await assert.rejects(
    () => new PlaywrightDriver({ page: makeUploadPwPage({ count: 2 }).page }).perform(step),
    (err) => err instanceof AmbiguousTargetError && err.code === 11 && err.details.count === 2,
  );
  const h2 = makeUploadPwPage({ missingSetInputFiles: true });
  await assert.rejects(
    () => new PlaywrightDriver({ page: h2.page }).perform(step),
    (err) => err instanceof DriverError && err.errorCode === 'UNSUPPORTED' && /不支持/.test(err.message),
  );
  assert.equal(h2.calls.filter((c) => c.type === 'setInputFiles').length, 0, '缺能力时无写操作');

  const h3 = makeUploadPwPage({ failMessage: `ENOENT: no such file '${FILE_PATH}'` });
  await assert.rejects(
    () => new PlaywrightDriver({ page: h3.page }).perform(step),
    (err) => err instanceof DriverError && err.code === 1 && !err.message.includes(FILE_PATH)
      && /\[redacted-file-path\]/.test(err.message),
  );

  const c1 = makeCapturePwPage({ text: DETAIL_BODY });
  const cd1 = new PlaywrightDriver({ page: c1.page });
  const res = await cd1.perform({
    id: 'capture_change_detail', seq: 4, action: 'capture_text',
    target: { css: '.t-dialog' }, text: '变更详情', content_css: CONTENT_CSS,
    save: 'change_detail', output: 'detail_preview',
  });
  assert.deepEqual(res, { text: DETAIL_BODY, outputKey: 'detail_preview' });
  assert.deepEqual(c1.calls, [`locator:${CONTENT_CSS}`, 'innerText']);
  assert.equal(JSON.stringify(cd1.actionLog).includes(DETAIL_BODY), false);
  assert.equal(cd1.actionLog[0].outputKey, 'detail_preview');
  await assert.rejects(
    () => new PlaywrightDriver({ page: makeCapturePwPage({ count: 0 }).page }).perform({
      id: 'c', action: 'capture_text', target: { css: '.x' }, save: 's', content_css: CONTENT_CSS,
    }),
    (err) => err instanceof DriverError && err.code === 1,
  );
  await assert.rejects(
    () => new PlaywrightDriver({ page: makeCapturePwPage({ count: 2 }).page }).perform({
      id: 'c', action: 'capture_text', target: { css: '.x' }, save: 's', content_css: CONTENT_CSS,
    }),
    (err) => err instanceof AmbiguousTargetError && err.code === 11,
  );
  // 缺省 content_css：读取 target 全部匹配并以 \n 连接（多匹配不报 11）
  const h4 = makeCapturePwPage({ count: 3, texts: ['甲', '乙', '丙'] });
  const res4 = await new PlaywrightDriver({ page: h4.page }).perform({
    id: 'c', action: 'capture_text', target: { text: '变更详情' }, text: '变更详情', save: 's',
  });
  assert.equal(res4.text, '甲\n乙\n丙');
  assert.ok(h4.calls.includes('allInnerTexts'));
});

test('PlaywrightDriver._capture_text 等待异步正文填充（先空壳后文字），不读成空输出', async () => {
  let reads = 0;
  const calls = [];
  const locator = {
    count: async () => 1,
    first() { return this; },
    innerText: async () => {
      calls.push('innerText');
      reads += 1;
      return reads < 2 ? '' : DETAIL_BODY; // 首次为异步填充前的空壳
    },
  };
  const page = {
    locator(css) { calls.push(`locator:${css}`); return locator; },
    waitForLoadState: async () => {},
  };
  const driver = new PlaywrightDriver({ page, waitTimeout: 2000 });
  const res = await driver.perform({
    id: 'capture_change_detail', seq: 4, action: 'capture_text',
    target: { css: '.t-dialog' }, text: '变更详情', content_css: CONTENT_CSS,
    save: 'change_detail', output: 'detail_preview',
  });
  assert.equal(res.text, DETAIL_BODY);
  assert.equal(res.outputKey, 'detail_preview');
  assert.ok(calls.filter((c) => c === 'innerText').length >= 2, '至少轮询到填充后的文字');
});

test('OpenCliDriver：_upload 默认零 _run 调用且 UNSUPPORTED；CAPTURE_TEXT_CODE/UPLOAD_FILE_CODE 语法与语义', async () => {
  for (const code of [CAPTURE_TEXT_CODE, UPLOAD_FILE_CODE, SELECT_CUSTOM_CODE, CHECK_BY_VALUES_CODE]) {
    assert.equal(typeof new Function(`return (${code})`)(), 'function');
  }
  const h = makeSpawn();
  const d = new OpenCliDriver({ spawnImpl: h.spawnImpl, logger: silent });
  const step = {
    id: 'upload_xml', seq: 2, action: 'upload', target: { role: 'button', name: '选择文件' },
    text: '选择文件', file_css: FILE_CSS, value: FILE_PATH,
  };
  await assert.rejects(() => d.perform(step), (err) => err instanceof DriverError
    && err.errorCode === 'UNSUPPORTED' && err.outcome === undefined && /不支持/.test(err.message));
  assert.equal(h.calls.length, 0, 'upload 默认在任何 _run 前拒绝');
  assert.equal(JSON.stringify(d.actionLog).includes(FILE_PATH), false);
  assert.equal(d.actionLog[0].value, '[redacted-file-path]');

  // 直接执行 CAPTURE_TEXT_CODE 验证成功 / NO_CONTENT / AMBIGUOUS 语义
  const fn = new Function(`return (${CAPTURE_TEXT_CODE})`)();
  const loc = ({ n, text }) => ({
    count: async () => n, first() { return this; }, innerText: async () => text,
  });
  const p1 = {
    locator: (css) => {
      assert.equal(css, CONTENT_CSS);
      return loc({ n: 1, text: DETAIL_BODY });
    },
  };
  assert.deepEqual(await fn(p1, { content_css: CONTENT_CSS, outputKey: 'detail_preview' }),
    { ok: true, text: DETAIL_BODY, outputKey: 'detail_preview' });
  assert.equal((await fn({ locator: () => loc({ n: 0, text: '' }) }, { content_css: CONTENT_CSS })).code,
    'NO_CONTENT');
  assert.equal((await fn({ locator: () => loc({ n: 3, text: '' }) }, { content_css: CONTENT_CSS })).code,
    'AMBIGUOUS');
  const multiLoc = ({
    count: async () => 2,
    first() { return this; },
    allInnerTexts: async () => ['甲', '乙'],
  });
  assert.deepEqual(
    await fn({ getByText: () => multiLoc }, { target: { text: '变更详情' }, outputKey: 's' }),
    { ok: true, text: '甲\n乙', outputKey: 's' },
  );

  // _capture_text 信封与语义错误映射
  const h1 = makeSpawn(() => ({ stdout: okData({ ok: true, text: DETAIL_BODY, outputKey: 'detail_preview' }) }));
  const d1 = new OpenCliDriver({ spawnImpl: h1.spawnImpl, logger: silent });
  assert.deepEqual(await d1.perform({
    id: 'cap', action: 'capture_text', target: { css: '.x' },
    content_css: CONTENT_CSS, save: 'change_detail', output: 'detail_preview',
  }), { text: DETAIL_BODY, outputKey: 'detail_preview' });
  assert.equal(h1.calls[0].args[2], CAPTURE_TEXT_CODE);
  assert.equal(JSON.stringify(d1.actionLog).includes(DETAIL_BODY), false);

  for (const [payload, Err, code] of [
    [{ ok: false, code: 'NO_CONTENT', count: 0, message: '未找到内容' }, DriverError, 1],
    [{ ok: false, code: 'AMBIGUOUS', count: 2, message: '内容不唯一' }, AmbiguousTargetError, 11],
  ]) {
    const hx = makeSpawn(() => ({ stdout: okData(payload) }));
    await assert.rejects(
      () => new OpenCliDriver({ spawnImpl: hx.spawnImpl, logger: silent }).perform({
        id: 'cap', action: 'capture_text', target: { css: '.x' }, save: 's', content_css: CONTENT_CSS,
      }),
      (err) => err instanceof Err && err.code === code,
    );
  }
  // run-code 空结果 → UNSUPPORTED（可回退）
  const hEmpty = makeSpawn(() => ({ stdout: okData({}) }));
  await assert.rejects(
    () => new OpenCliDriver({ spawnImpl: hEmpty.spawnImpl, logger: silent }).perform({
      id: 'cap', action: 'capture_text', target: { css: '.x' }, save: 's',
    }),
    (err) => err instanceof DriverError && /不支持/.test(err.message) && err.errorCode === 'UNSUPPORTED',
  );
});

test('auto 回退：opencli 前置不支持 upload → playwright 从 open 重跑且 vars/outputs 重置；unknown 不重放', async () => {
  const plan = compileYaml(YAML);
  const opencliCalls = [];
  const h = makeSpawn((args) => {
    opencliCalls.push(args[1]);
    const joined = args.join(' ');
    let value = 'OK';
    if (joined.includes('新建变更任务')) value = '新建变更任务';
    else if (joined.includes('选择文件')) value = '选择文件';
    else if (joined.includes('上传文件')) value = '上传文件';
    else if (joined.includes('.t-dialog')) value = '变更详情';
    return { stdout: okData({ value, matches_n: 1 }) };
  });
  const pwLog = [];
  const r = await runPipeline(plan, {
    backend: 'auto', dryRun: true, probe: async () => ({ available: true }),
    drivers: {
      opencli: new OpenCliDriver({ spawnImpl: h.spawnImpl, logger: silent }),
      playwright: FakeDriver.fromPlan(plan, {
        actionLog: pwLog, captureTextResults: { capture_change_detail: DETAIL_BODY },
      }),
    },
    aiReviewConfig: { mode: 'off' }, params, logger: silent,
  });
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.backend, 'playwright');
  assert.ok(r.fallback && /不支持/.test(r.fallback.reason));
  assert.equal(pwLog[0].action, 'open', 'playwright 从第一步重跑');
  assert.equal(pwLog.some((e) => e.stepId === 'upload_xml' && e.value === '[redacted-file-path]'), true);
  assert.deepEqual(r.outputs, { detail_preview: DETAIL_BODY });
  assert.deepEqual(r.skippedSteps, [{ seq: 5, id: 'submit_change', reason: 'DRY_RUN' }]);

  // outcome:'unknown' 写操作失败绝不重放
  const unknownErr = new DriverError('opencli 未知写结果', { outcome: 'unknown' });
  const pwLog2 = [];
  const r2 = await runPipeline(plan, {
    backend: 'auto', probe: async () => ({ available: true }),
    drivers: {
      opencli: {
        init: async () => {}, close: async () => {}, open: async () => {},
        readText: async () => '新建变更任务', count: async () => 1,
        perform: async () => { throw unknownErr; },
      },
      playwright: FakeDriver.fromPlan(plan, { actionLog: pwLog2 }),
    },
    aiReviewConfig: { mode: 'off' }, params, logger: silent,
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.fallback, null);
  assert.equal(pwLog2.length, 0);
  assert.equal(r2.error.outcome, 'unknown', JSON.stringify(r2.error));
});

test('FakeDriver：upload 脱敏与失败注入、capture_text 失败注入', async () => {
  const log = [];
  const step = {
    id: 'upload_xml', seq: 2, action: 'upload',
    target: { role: 'button', name: '选择文件' }, text: '选择文件',
    file_css: FILE_CSS, value: FILE_PATH,
  };
  await new FakeDriver({ actionLog: log }).perform(step);
  assert.deepEqual(log[0], {
    action: 'upload', stepId: 'upload_xml', seq: 2,
    target: step.target, file_css: FILE_CSS, value: '[redacted-file-path]',
  });
  await assert.rejects(
    () => new FakeDriver({ uploadFailure: 'DRIVER' }).perform(step),
    (err) => err instanceof DriverError && err.code === 1,
  );
  await assert.rejects(
    () => new FakeDriver({ captureTextFailure: 'AMBIGUOUS' }).perform({
      id: 'cap', action: 'capture_text', target: { css: '.x' }, save: 's',
    }),
    (err) => err instanceof AmbiguousTargetError && err.code === 11,
  );
  await assert.rejects(
    () => new FakeDriver({ captureTextFailure: 'DRIVER' }).perform({
      id: 'cap', action: 'capture_text', target: { css: '.x' }, save: 's',
    }),
    (err) => err instanceof DriverError && err.code === 1,
  );
  // count>1 门禁与 readText 不匹配在 upload/capture_text 仍为 11 / 10
  const plan = compileYaml(YAML);
  const ambiguous = await runPipeline(plan, {
    backend: 'playwright', dryRun: true,
    drivers: { playwright: FakeDriver.fromPlan(plan, { counts: { upload_xml: 2 } }) },
    aiReviewConfig: { mode: 'off' }, params, logger: silent,
  });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error.code, 11);
  assert.equal(ambiguous.error.stepId, 'upload_xml');
  const texts = Object.fromEntries(plan.steps.filter((s) => s.action !== 'open').map((s) => [s.id, s.text]));
  texts.capture_change_detail = '其他标题';
  const mismatch = await runPipeline(plan, {
    backend: 'playwright', dryRun: true,
    drivers: { playwright: new FakeDriver({ texts }) },
    aiReviewConfig: { mode: 'off' }, params, logger: silent,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, 10);
  assert.equal(mismatch.error.stepId, 'capture_change_detail');
});
