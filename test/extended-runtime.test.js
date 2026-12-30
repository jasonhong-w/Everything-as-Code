/**
 * 扩展动作运行时单测：select_custom / check_by_values 在三后端、引擎与插件下的一致性。
 * 全部使用注入桩，无真实浏览器或 opencli 进程。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { compileYaml } from '../src/compiler.js';
import { runPipeline } from '../src/engine.js';
import { PlaywrightDriver } from '../src/drivers/playwright.js';
import { OpenCliDriver, SELECT_CUSTOM_CODE, CHECK_BY_VALUES_CODE } from '../src/drivers/opencli.js';
import { FakeDriver } from '../src/drivers/fake.js';
import { selectCustomOption } from '../src/actions/select-custom.js';
import {
  DriverError, TextMismatchError, AmbiguousTargetError, BackendUnavailableError,
} from '../src/errors.js';
import { stableStringify } from '../src/compiler.js';

const MD5_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MD5_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const HEADER_CSS = '.ant-modal th';
const ROW_CSS = '.ant-modal .ant-table-tbody tr.ant-table-row';
const CHECKBOX_CSS = 'input.ant-checkbox-input';
const CONTAINER_CSS = '.ant-select-dropdown:not(.ant-select-dropdown-hidden)';
const ITEM_CSS = '.ant-select-item-option';
const TRIGGER_CSS = '.ant-select#project';
const silent = { warn() {}, info() {} };

const MATCH = {
  row: { css: ROW_CSS },
  value_header: 'MD5',
  header_css: HEADER_CSS,
  checkbox_css: CHECKBOX_CSS,
  pick: 'first',
  contains: false,
  value_pattern: '^[0-9a-fA-F]{32}$',
};

const YAML = `
version: 1
name: 扩展动作运行时测试
config: { backend: playwright, ai_review: off }
params:
  project: { type: string, required: true }
  md5s: { type: array, required: true }
steps:
  - { id: open_page, action: open, url: "https://example.test/" }
  - id: pick_project
    action: select_custom
    target: { css: "${TRIGGER_CSS}" }
    text: "请选择项目"
    value: "\${project}"
  - id: check_files
    action: check_by_values
    target: { css: ".ant-modal-title" }
    text: "选择历史文件"
    match:
      row: { css: "${ROW_CSS}" }
      value_header: "MD5"
      header_css: "${HEADER_CSS}"
      checkbox_css: "${CHECKBOX_CSS}"
      pick: "first"
      contains: false
      value_pattern: "^[0-9a-fA-F]{32}$"
    match_values: ["\${md5s}"]
`;

/** playwright-like 桩：按精确 CSS 路由行为，记录全部 click/check/waitFor。 */
function makePwPage({
  headers = ['项目', 'MD5', '状态'],
  rows = [MD5_A, MD5_B],
  dropdownItems = ['项目A', '项目B'],
  waitThrows = false,
} = {}) {
  const events = [];
  const makeLoc = (kind, arg) => ({
    count: async () => (kind === 'row' ? rows.length : 1),
    first() { return this; },
    nth(i) {
      if (kind === 'cell') { events.push({ type: 'column', index: i }); return makeLoc('cell', arg); }
      return makeLoc(kind === 'row' ? 'rowNth' : kind, i);
    },
    locator(sub) {
      if (kind === 'row' || kind === 'rowNth') {
        if (sub === 'th, td, [role=gridcell]') return makeLoc('cell', arg);
        return makeLoc('checkbox', { row: arg, css: sub });
      }
      if (kind === 'dropdown') return makeLoc('item', sub);
      return makeLoc(kind, `${arg}>${sub}`);
    },
    async allInnerTexts() {
      if (kind === 'header') return headers.slice();
      if (kind === 'item') return dropdownItems.slice();
      return [];
    },
    async innerText() {
      if (kind === 'cell') return rows[Number(arg)] ?? '';
      return '';
    },
    async waitFor(opts) {
      events.push({ type: 'waitFor', kind, arg, state: opts?.state });
      if (waitThrows) throw new Error('waitFor timeout');
    },
    async click() { events.push({ type: 'click', kind, arg }); },
    async check() { events.push({ type: 'check', kind, arg }); },
  });

  return {
    events,
    locator(css) {
      if (css === HEADER_CSS) return makeLoc('header', css);
      if (css === ROW_CSS) return makeLoc('row', css);
      if (css.includes('dropdown')) return makeLoc('dropdown', css);
      return makeLoc('css', css);
    },
    goto: async () => {},
    url: () => 'https://example.test/',
    waitForLoadState: async () => {},
    screenshot: async () => Buffer.from('png'),
    keyboard: { press: async () => {} },
  };
}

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

test('selectCustomOption / PlaywrightDriver._select_custom：默认与自定义 dropdown，0/多命中错误码', async () => {
  const page = makePwPage({ dropdownItems: ['项目A', ' 项目B '] });
  const driver = new PlaywrightDriver({ page, logger: silent });
  await driver.perform({
    id: 'pick_project', seq: 1, action: 'select_custom',
    target: { css: TRIGGER_CSS }, text: '请选择项目', value: '项目B',
  });
  assert.deepEqual(page.events, [
    { type: 'click', kind: 'css', arg: TRIGGER_CSS },
    { type: 'waitFor', kind: 'dropdown', arg: CONTAINER_CSS, state: 'visible' },
    { type: 'click', kind: 'item', arg: 1 },
  ]);
  assert.equal(driver.actionLog[0].value, '项目B');

  // 直接调用共享 helper，使用自定义 dropdown
  const custom = {
    container_css: '.my-dropdown',
    item_css: '.my-option',
  };
  const page2 = makePwPage({ dropdownItems: ['X', 'Y'] });
  await selectCustomOption(page2, { id: 's', target: { css: TRIGGER_CSS }, value: 'Y' }, custom);
  assert.ok(page2.events.some((e) => e.type === 'waitFor' && e.arg === '.my-dropdown'));

  const page0 = makePwPage({ dropdownItems: ['项目A'] });
  await assert.rejects(
    () => selectCustomOption(page0, { id: 's', seq: 1, target: { css: TRIGGER_CSS }, value: '项目B' }),
    (err) => err instanceof TextMismatchError && err.code === 10 && err.stepId === 's'
      && err.details.expected === '项目B',
  );

  const pageMulti = makePwPage({ dropdownItems: ['项目B', '项目B'] });
  await assert.rejects(
    () => selectCustomOption(pageMulti, { id: 's', seq: 1, target: { css: TRIGGER_CSS }, value: '项目B' }),
    (err) => err instanceof AmbiguousTargetError && err.code === 11 && err.details.count === 2,
  );
});

test('PlaywrightDriver._check_by_values：列索引、pick/contains/pattern、错误码与 actionLog', async () => {
  const step = {
    id: 'check_files', seq: 2, action: 'check_by_values',
    target: { css: '.ant-modal-title' }, text: '选择历史文件',
    match: MATCH, match_values: [MD5_A, MD5_B],
  };
  const page = makePwPage({ rows: [MD5_A, MD5_B, MD5_A] });
  const driver = new PlaywrightDriver({ page, logger: silent });
  await driver.perform(step);
  assert.deepEqual(page.events.filter((e) => e.type === 'column'), Array(3).fill({ type: 'column', index: 1 }));
  assert.equal(page.events.filter((e) => e.type === 'check').length, 2);
  assert.deepEqual(page.events.filter((e) => e.type === 'check').map((e) => e.arg.row), [0, 1]);
  assert.deepEqual(driver.actionLog[0].match_values, [MD5_A, MD5_B]);
  assert.deepEqual(driver.actionLog[0].match, MATCH);

  // 重复行无 pick -> AmbiguousTargetError(11)
  const strict = { ...step, match: { ...MATCH, pick: undefined } };
  delete strict.match.pick;
  await assert.rejects(
    () => new PlaywrightDriver({ page: makePwPage({ rows: [MD5_A, MD5_A] }), logger: silent }).perform(strict),
    (err) => err instanceof AmbiguousTargetError && err.code === 11 && err.details.count === 2,
  );
  // pick=last / all
  const lastPage = makePwPage({ rows: [MD5_A, MD5_B, MD5_A] });
  await new PlaywrightDriver({ page: lastPage, logger: silent })
    .perform({ ...step, match: { ...MATCH, pick: 'last' }, match_values: [MD5_A] });
  assert.deepEqual(lastPage.events.filter((e) => e.type === 'check').map((e) => e.arg.row), [2]);

  const allPage = makePwPage({ rows: [MD5_A, MD5_B, MD5_A] });
  await new PlaywrightDriver({ page: allPage, logger: silent })
    .perform({ ...step, match: { ...MATCH, pick: 'all' }, match_values: [MD5_A] });
  assert.deepEqual(allPage.events.filter((e) => e.type === 'check').map((e) => e.arg.row), [0, 2]);

  // contains + value_pattern
  const containsPage = makePwPage({ headers: ['名称', 'MD5'], rows: [`prefix:${MD5_A}`] });
  await new PlaywrightDriver({ page: containsPage, logger: silent })
    .perform({ ...step, match: { ...MATCH, contains: true, value_pattern: undefined }, match_values: ['prefix'] });
  assert.deepEqual(containsPage.events.filter((e) => e.type === 'check').map((e) => e.arg.row), [0]);

  await assert.rejects(
    () => new PlaywrightDriver({ page: makePwPage({ rows: [MD5_A] }), logger: silent })
      .perform({ ...step, match_values: ['not-a-md5'] }),
    (err) => err instanceof DriverError && err.code === 1 && /value_pattern/.test(err.message),
  );
  await assert.rejects(
    () => new PlaywrightDriver({ page: makePwPage({ rows: [MD5_A] }), logger: silent })
      .perform({ ...step, match_values: [MD5_B] }),
    (err) => err instanceof TextMismatchError && err.code === 10 && err.details.actual === '(no row)',
  );
  await assert.rejects(
    () => new PlaywrightDriver({ page: makePwPage({ headers: ['项目', '状态'], rows: [MD5_A] }), logger: silent })
      .perform(step),
    (err) => err instanceof DriverError && err.code === 1 && /未找到列/.test(err.message),
  );
  await assert.rejects(
    () => new PlaywrightDriver({ page: makePwPage({ headers: ['MD5', 'MD5'], rows: [MD5_A] }), logger: silent })
      .perform(step),
    (err) => err instanceof AmbiguousTargetError && err.code === 11 && /重复出现/.test(err.message),
  );
});

test('OpenCliDriver：run-code 代码语法、信封成功与语义错误码映射', async () => {
  assert.equal(typeof new Function(`return (${SELECT_CUSTOM_CODE})`)(), 'function');
  assert.equal(typeof new Function(`return (${CHECK_BY_VALUES_CODE})`)(), 'function');

  // select_custom 成功
  const h1 = makeSpawn(() => ({ stdout: okData({ ok: true, checked: ['项目B'] }) }));
  const d1 = new OpenCliDriver({ spawnImpl: h1.spawnImpl, logger: silent });
  await d1.perform({
    id: 's', seq: 1, action: 'select_custom',
    target: { css: TRIGGER_CSS }, text: '请选择项目', value: '项目B',
  });
  const a1 = h1.calls[0].args;
  assert.equal(a1[1], 'run-code');
  assert.equal(a1[2], SELECT_CUSTOM_CODE);
  assert.equal(a1[3], '--arg');
  assert.deepEqual(JSON.parse(a1[4]), {
    target: { css: TRIGGER_CSS }, value: '项目B',
    dropdown: {
      container_css: CONTAINER_CSS,
      item_css: ITEM_CSS,
    },
  });
  assert.deepEqual(d1.actionLog[0].match_values, undefined);

  // check_by_values 成功
  const h2 = makeSpawn(() => ({ stdout: okData({ ok: true, checked: [MD5_A] }) }));
  const d2 = new OpenCliDriver({ spawnImpl: h2.spawnImpl, logger: silent });
  const step = { id: 'c', seq: 2, action: 'check_by_values', match: MATCH, match_values: [MD5_A] };
  await d2.perform(step);
  const a2 = h2.calls[0].args;
  assert.equal(a2[2], CHECK_BY_VALUES_CODE);
  assert.deepEqual(JSON.parse(a2[4]), {
    row: MATCH.row,
    value_header: MATCH.value_header,
    header_css: MATCH.header_css,
    checkbox_css: MATCH.checkbox_css,
    pick: MATCH.pick,
    contains: false,
    value_pattern: MATCH.value_pattern,
    values: [MD5_A],
  });
  assert.deepEqual(d2.actionLog[0].match_values, [MD5_A]);

  // 语义错误映射
  for (const [payload, Err, code] of [
    [{ ok: false, code: 'TEXT_MISMATCH', value: MD5_B, message: '未找到匹配行' }, TextMismatchError, 10],
    [{ ok: false, code: 'AMBIGUOUS', count: 2, value: MD5_A, message: '匹配行不唯一' }, AmbiguousTargetError, 11],
    [{ ok: false, code: 'DRIVER', message: '值不符合 value_pattern' }, DriverError, 1],
  ]) {
    const h = makeSpawn(() => ({ stdout: okData(payload) }));
    const d = new OpenCliDriver({ spawnImpl: h.spawnImpl, logger: silent });
    await assert.rejects(() => d.perform(step), (err) => err instanceof Err && err.code === code);
  }

  // run-code 无 result → 不支持（可触发 auto 回退）
  const h3 = makeSpawn(() => ({ stdout: okData({}) }));
  const d3 = new OpenCliDriver({ spawnImpl: h3.spawnImpl, logger: silent });
  await assert.rejects(
    () => d3.perform(step),
    (err) => err instanceof DriverError && /不支持/.test(err.message) && err.details.errorCode === 'UNSUPPORTED',
  );
});

test('FakeDriver：check_by_values 模拟 pick/contains/pattern 与注入失败', async () => {
  const actionLog = [];
  const d = new FakeDriver({
    actionLog,
    matchRows: [MD5_A, MD5_B, MD5_A],
    captureResults: [],
  });
  const step = { id: 'check_files', seq: 2, action: 'check_by_values', match: MATCH, match_values: [MD5_A] };
  await d.perform(step);
  assert.equal(actionLog.length, 1);
  assert.equal(actionLog[0].action, 'check_by_values');
  assert.deepEqual(actionLog[0].values, [MD5_A]);
  assert.deepEqual(actionLog[0].matched, [MD5_A, MD5_A]);
  assert.deepEqual(actionLog[0].checked, [MD5_A]);
  assert.equal(actionLog[0].pick, 'first');

  const all = new FakeDriver({ matchRows: [MD5_A, MD5_B, MD5_A] });
  await all.perform({ ...step, match: { ...MATCH, pick: 'all' } });

  await assert.rejects(
    () => new FakeDriver({ matchCheckFailure: 'TEXT_MISMATCH' }).perform(step),
    (err) => err instanceof TextMismatchError && err.code === 10,
  );
  await assert.rejects(
    () => new FakeDriver({ matchCheckFailure: 'AMBIGUOUS' }).perform(step),
    (err) => err instanceof AmbiguousTargetError && err.code === 11,
  );
  await assert.rejects(
    () => new FakeDriver({ matchCheckFailure: 'DRIVER' }).perform(step),
    (err) => err instanceof DriverError && err.code === 1,
  );
  await assert.rejects(
    () => new FakeDriver({ matchRows: [MD5_A] }).perform({ ...step, match_values: ['bad'] }),
    (err) => err instanceof DriverError && /value_pattern/.test(err.message),
  );
  await assert.rejects(
    () => new FakeDriver({ matchRows: [MD5_A, MD5_A] }).perform({ ...step, match: { ...MATCH, pick: undefined } }),
    (err) => err instanceof AmbiguousTargetError && err.code === 11,
  );
});

test('引擎端到端：参数展开、plan/checksum 稳定、ctx.step 只读、唯一性门禁保持', async () => {
  const plan = compileYaml(YAML);
  const before = stableStringify(plan);
  const actionLog = [];
  const observed = [];
  const plugin = {
    name: 'probe',
    hooks: {
      beforeStep(ctx) {
        observed.push({ stepId: ctx.step.id, value: ctx.step.value, match_values: ctx.step.match_values });
        assert.equal(Object.isFrozen(ctx.step), true, 'ctx.step 必须冻结');
        assert.equal(Object.isFrozen(ctx.step.target), true);
        assert.throws(() => { ctx.step.value = 'tamper'; }, TypeError);
      },
    },
  };
  const driver = FakeDriver.fromPlan(plan, {
    actionLog,
    matchRows: [MD5_A, MD5_B],
  });
  const r = await runPipeline(plan, {
    backend: 'playwright',
    drivers: { playwright: driver },
    aiReviewConfig: { mode: 'off' },
    params: { project: '我的项目', md5s: [MD5_A, MD5_B] },
    plugins: [plugin],
    logger: silent,
  });
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.stepsExecuted, 3);
  assert.equal(stableStringify(plan), before, '运行期绝不修改 plan');
  assert.equal(r.checksum, plan.checksum);
  assert.equal(before.includes('我的项目'), false);
  assert.equal(before.includes(MD5_A), false);

  assert.equal(observed[1].value, '我的项目');
  assert.deepEqual(observed[2].match_values, [MD5_A, MD5_B]);
  const checkEntry = actionLog.find((e) => e.action === 'check_by_values' && e.checked);
  assert.deepEqual(checkEntry.values, [MD5_A, MD5_B]);
  assert.deepEqual(checkEntry.checked, [MD5_A, MD5_B]);
  assert.equal(actionLog.some((e) => e.action === 'select_custom' && e.value === '我的项目'), true);

  // count(target)>1 且无 nth 仍报 11（新动作不绕过门禁）
  const ambiguous = FakeDriver.fromPlan(plan, { counts: { check_files: 2 } });
  const r2 = await runPipeline(plan, {
    backend: 'playwright',
    drivers: { playwright: ambiguous },
    aiReviewConfig: { mode: 'off' },
    params: { project: '我的项目', md5s: [MD5_A] },
    logger: silent,
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 11);
  assert.equal(r2.error.stepId, 'check_files');

  // 文字锚点不匹配仍是 10
  const texts = Object.fromEntries(plan.steps.filter((s) => s.action !== 'open').map((s) => [s.id, s.text]));
  texts.check_files = '其他标题';
  const r3 = await runPipeline(plan, {
    backend: 'playwright',
    drivers: { playwright: new FakeDriver({ texts }) },
    aiReviewConfig: { mode: 'off' },
    params: { project: '我的项目', md5s: [MD5_A] },
    logger: silent,
  });
  assert.equal(r3.ok, false);
  assert.equal(r3.error.code, 10);
  assert.equal(r3.error.stepId, 'check_files');
});

test('auto 后端：opencli 不支持 check_by_values 时在任何写操作前整体回退 playwright', async () => {
  const plan = compileYaml(YAML);
  const opencliCalls = [];
  const h = makeSpawn((args) => {
    opencliCalls.push(args[1]);
    if (args[1] === 'run-code' && args[2] === CHECK_BY_VALUES_CODE) {
      return { stdout: okData({}) }; // 无 result → 不支持
    }
    if (args[1] === 'run-code') return { stdout: okData({ ok: true, checked: ['我的项目'] }) };
    const joined = args.join(' ');
    if (joined.includes('.ant-select#project')) {
      return { stdout: okData({ value: '请选择项目', matches_n: 1 }) };
    }
    if (joined.includes('.ant-modal-title')) {
      return { stdout: okData({ value: '选择历史文件', matches_n: 1 }) };
    }
    return { stdout: okData({ value: 'OK', matches_n: 1 }) };
  });
  const pwLog = [];
  const r = await runPipeline(plan, {
    backend: 'auto',
    probe: async () => ({ available: true }),
    drivers: {
      opencli: new OpenCliDriver({ spawnImpl: h.spawnImpl, logger: silent }),
      playwright: FakeDriver.fromPlan(plan, { actionLog: pwLog, matchRows: [MD5_A, MD5_B] }),
    },
    aiReviewConfig: { mode: 'off' },
    params: { project: '我的项目', md5s: [MD5_A, MD5_B] },
    logger: silent,
  });
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.backend, 'playwright');
  assert.deepEqual(r.fallback, { from: 'opencli', to: 'playwright', reason: 'opencli 不支持 check_by_values（run-code 未返回结果）' });
  assert.ok(opencliCalls.includes('run-code'), 'opencli 应先尝试执行');
  assert.equal(pwLog.some((e) => e.action === 'open'), true, '回退后 playwright 应从第一步重跑');
});
