import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileYaml, resolveStep } from '../src/compiler.js';
import { runPipeline, extractIPv4 } from '../src/engine.js';
import { validateYaml, validateFile } from '../src/validate.js';
import { FakeDriver } from '../src/drivers/fake.js';
import { PlaywrightDriver } from '../src/drivers/playwright.js';
import { OpenCliDriver } from '../src/drivers/opencli.js';
import { CompileError, DriverError } from '../src/errors.js';

const silent = { warn() {}, info() {} };
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

const DYNAMIC_YAML = `
version: 1
name: 动态取值测试
config: { backend: playwright, ai_review: off }
steps:
  - { id: open_page, action: open, url: "https://example.test/" }
  - id: capture_ips
    action: capture
    target: { text: "主机列表" }
    text: "主机列表"
    save: ips
    take: 2
  - id: fill_joined
    action: fill
    target: { label: "主机" }
    text: "主机"
    value: "\${ips}"
  - id: fill_first
    action: fill
    target: { label: "首机" }
    text: "首机"
    value: "\${ips[0]}"
`;

function runWith(plan, driver) {
  return runPipeline(plan, {
    backend: 'playwright',
    drivers: { playwright: driver },
    aiReviewConfig: { mode: 'off' },
    logger: silent,
  });
}

test('compiler: capture 步 save/take 固化进 plan，checksum 稳定', () => {
  const p1 = compileYaml(DYNAMIC_YAML);
  const p2 = compileYaml(DYNAMIC_YAML);
  assert.equal(p1.steps[1].action, 'capture');
  assert.equal(p1.steps[1].save, 'ips');
  assert.equal(p1.steps[1].take, 2);
  assert.equal(p1.checksum, p2.checksum);
  assert.match(p1.checksum, /^[0-9a-f]{64}$/);
});

test('compiler: save/take 非法、先引用后定义、非法索引均报 CompileError', () => {
  assert.throws(() => compileYaml(DYNAMIC_YAML.replace('save: ips', 'save: 1bad')), CompileError);
  assert.throws(() => compileYaml(DYNAMIC_YAML.replace('    save: ips\n', '')), CompileError);
  assert.throws(() => compileYaml(DYNAMIC_YAML.replace('take: 2', 'take: 0')), CompileError);
  assert.throws(() => compileYaml(DYNAMIC_YAML.replace('take: 2', 'take: 1.5')), CompileError);
  assert.throws(() => compileYaml(DYNAMIC_YAML.replace('    take: 2\n', '    take: 2\n    value: "x"\n')), CompileError);

  const undefinedVar = DYNAMIC_YAML.replace('"${ips}"', '"${missing}"');
  assert.throws(() => compileYaml(undefinedVar), (err) => err instanceof CompileError
    && /missing/.test(err.message) && /fill_joined/.test(err.message));

  assert.throws(() => compileYaml(DYNAMIC_YAML.replace('${ips[0]}', '${ips[-1]}')), CompileError);
  assert.throws(() => compileYaml(DYNAMIC_YAML.replace('${ips[0]}', '${ips[abc]}')), CompileError);

  // 先定义后使用：引用步出现在 capture 步之前
  const beforeDefine = `
version: 1
name: 先引用后定义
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
  assert.throws(() => compileYaml(beforeDefine), (err) => err instanceof CompileError
    && /ips/.test(err.message) && /fill_first/.test(err.message));
});

test('compiler: text 中 ${} 不插值且禁止作为锚点', () => {
  assert.throws(
    () => compileYaml(DYNAMIC_YAML.replace('\n    text: "主机列表"\n', '\n    text: "${ips}"\n')),
    CompileError,
  );
  const step = { id: 'x', action: 'fill', text: '${ips}', value: '${ips}', url: 'https://x/${ips[1]}' };
  const resolved = resolveStep(step, { ips: ['10.0.0.1', '10.0.0.2'] });
  assert.equal(resolved.text, '${ips}');
  assert.equal(resolved.value, '10.0.0.1,10.0.0.2');
  assert.equal(resolved.url, 'https://x/10.0.0.2');
  assert.equal(step.value, '${ips}'); // 浅拷贝，不污染原 step
  assert.throws(() => resolveStep(step, {}), (err) => err instanceof DriverError && /ips/.test(err.message));
  assert.throws(
    () => resolveStep({ ...step, value: '${ips[9]}' }, { ips: ['10.0.0.1'] }),
    (err) => err instanceof DriverError && /索引越界/.test(err.message),
  );
});

test('extractIPv4: 逐段 0-255 校验、去重保序', () => {
  assert.deepEqual(
    extractIPv4(['a 10.0.0.1 b 10.0.0.2', '10.0.0.1 256.1.1.1 0.0.0.0 999.999.999.999']),
    ['10.0.0.1', '10.0.0.2', '0.0.0.0'],
  );
});

test('engine: capture 存数组 -> ${ips}/${ips[0]} 写入 actionLog；成功结果带 finalUrl', async () => {
  const plan = compileYaml(DYNAMIC_YAML);
  const actionLog = [];
  const driver = new FakeDriver({
    texts: { capture_ips: '主机列表', fill_joined: '主机', fill_first: '首机' },
    counts: { capture_ips: 5 }, // capture 允许 count>1
    captureResults: ['主机A 10.0.0.1', '主机B 10.0.0.2', '主机C 10.0.0.3', '重复 10.0.0.1', '非法 999.1.1.1'],
    actionLog,
  });
  const r = await runWith(plan, driver);
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.stepsExecuted, 4);
  assert.equal(r.finalUrl, 'https://example.test/');
  assert.deepEqual(r.events.map((e) => e.textChecked), [false, true, true, true]);
  assert.equal(actionLog.find((a) => a.stepId === 'fill_joined').value, '10.0.0.1,10.0.0.2');
  assert.equal(actionLog.find((a) => a.stepId === 'fill_first').value, '10.0.0.1');
  assert.equal(actionLog.filter((a) => a.action === 'capture').length, 1);
});

test('engine: 未捕获到 IPv4 / currentUrl 异常 / 索引越界', async () => {
  const plan = compileYaml(DYNAMIC_YAML);
  const noIp = FakeDriver.fromPlan(plan, { captureResults: ['没有地址'] });
  const r1 = await runWith(plan, noIp);
  assert.equal(r1.ok, false);
  assert.equal(r1.error.code, 1);
  assert.match(r1.error.message, /未捕获到 IPv4/);
  assert.equal(r1.finalUrl, 'https://example.test/');

  const badUrl = FakeDriver.fromPlan(plan, { captureResults: ['10.0.0.1', '10.0.0.2'] });
  badUrl.currentUrl = async () => { throw new Error('url 不可读'); };
  const r2 = await runWith(plan, badUrl);
  assert.equal(r2.ok, true);
  assert.equal(r2.finalUrl, null);

  const oob = compileYaml(DYNAMIC_YAML.replace('${ips[0]}', '${ips[9]}'));
  const r3 = await runWith(oob, FakeDriver.fromPlan(oob, { captureResults: ['10.0.0.1'] }));
  assert.equal(r3.ok, false);
  assert.equal(r3.error.code, 1);
  assert.match(r3.error.message, /索引越界/);
});

test('validate: 含 capture 与插值的新流程 YAML 通过，未定义变量报 E_UNDEFINED_VAR，text 插值报错', () => {
  const example = validateYaml(DYNAMIC_YAML);
  assert.equal(example.ok, true, JSON.stringify(example.errors));
  assert.equal(example.errors.length, 0);
  assert.equal(example.steps, 4);
  const plan = compileYaml(DYNAMIC_YAML);
  assert.ok(plan.steps.some((s) => s.action === 'capture' && s.save === 'ips'));
  assert.ok(plan.steps.some((s) => s.value === '${ips}'));

  const login = validateFile(join(root, 'examples', 'login.yaml'));
  assert.equal(login.ok, true, JSON.stringify(login.errors));

  const undef = validateYaml(DYNAMIC_YAML.replace('"${ips}"', '"${nope}"'));
  assert.equal(undef.ok, false);
  const d = undef.errors.find((e) => e.rule === 'E_UNDEFINED_VAR');
  assert.ok(d, JSON.stringify(undef.errors));
  assert.equal(d.exitCode, 2);
  assert.match(d.message, /nope/);
  assert.match(d.message, /fill_joined/);

  const interpolatedText = validateYaml(DYNAMIC_YAML.replace('\n    text: "主机列表"\n', '\n    text: "${ips}"\n'));
  assert.equal(interpolatedText.ok, false);
  assert.ok(interpolatedText.errors.some((e) => e.rule === 'E_COMPILE' && e.path === 'steps[1].text'));
});

test('OpenCliDriver: capture 与 currentUrl 使用 run-code', async () => {
  const calls = [];
  const spawnImpl = (bin, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      const data = String(args[2] ?? '').includes('location.href')
        ? { result: { url: 'https://opencli.test/end' }, logs: [], changes: [] }
        : { result: { values: ['主机A 10.1.1.1', '主机B 10.1.1.2'], logs: [], changes: [] } };
      child.stdout.emit('data', Buffer.from(JSON.stringify({ ok: true, data })));
      child.emit('close', 0);
    });
    return child;
  };
  const driver = new OpenCliDriver({ spawnImpl, logger: silent });
  assert.deepEqual(await driver.capture({ text: '主机列表', nth: 0 }), ['主机A 10.1.1.1', '主机B 10.1.1.2']);
  assert.equal(calls[0][1], 'run-code');
  assert.equal(JSON.parse(calls[0][4]).nth, undefined); // 去掉 nth 以捕获全部
  assert.equal(await driver.currentUrl(), 'https://opencli.test/end');
  assert.match(calls[1][2], /location\.href/);
});

test('PlaywrightDriver: capture 去掉 nth，currentUrl 返回页面 URL', async () => {
  let locatorText = null;
  const fakePage = {
    getByText(text) {
      locatorText = text;
      return { allInnerTexts: async () => ['10.2.2.2', '10.2.2.3'] };
    },
    waitForLoadState: async () => {},
    url: () => 'https://pw.test/end',
  };
  const driver = new PlaywrightDriver({ page: fakePage });
  assert.deepEqual(await driver.capture({ text: '主机列表', nth: 1 }), ['10.2.2.2', '10.2.2.3']);
  assert.equal(locatorText, '主机列表');
  assert.equal(await driver.currentUrl(), 'https://pw.test/end');
});
