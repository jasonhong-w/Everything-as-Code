/**
 * PlaywrightDriver 自动等待鲁棒性测试（全部使用注入桩，无真实浏览器/网络）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileYaml } from '../src/compiler.js';
import { runPipeline } from '../src/engine.js';
import { PlaywrightDriver } from '../src/drivers/playwright.js';

const silent = { warn() {}, info() {} };
const WAIT_TIMEOUT = 500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class TimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TimeoutError';
  }
}

function locatorKey(method, arg, opts = {}) {
  const extra = Object.entries(opts)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${v}`)
    .join(':');
  return `${method}:${arg}${extra ? `:${extra}` : ''}`;
}

/**
 * playwright-like 桩：
 * - elements[key] = { count, texts, attrs }，key 形如 'text:主机列表' / 'placeholder:请输入'
 * - appearAfterMs / appearByKey：元素在此之前 count()===0 且 waitFor 抛 TimeoutError
 * - waitForCalls / waitForErrors / countCalls 记录调用参数，便于断言等待确实发生
 */
function makePage(opts = {}) {
  const started = Date.now();
  const waitForCalls = [];
  const waitForErrors = [];
  const countCalls = [];
  const loadStateCalls = [];
  let currentUrl = opts.url ?? 'https://example.test/';

  const entryOf = (key) => opts.elements?.[key] ?? {};
  const appearDelay = (key) => {
    if (opts.appearByKey && Object.hasOwn(opts.appearByKey, key)) return opts.appearByKey[key];
    return opts.appearAfterMs ?? 0;
  };
  const ready = (key) => Date.now() - started >= appearDelay(key);
  const totalCount = (key) => {
    const e = entryOf(key);
    if (e.count !== undefined) return e.count;
    if (Array.isArray(e.texts)) return e.texts.length;
    return opts.defaultCount ?? 0;
  };

  function makeLocator(key, nthIndex) {
    const visibleCount = () => {
      if (!ready(key)) return 0;
      const total = totalCount(key);
      return nthIndex === undefined ? total : (nthIndex < total ? 1 : 0);
    };
    const textAt = () => {
      const { texts } = entryOf(key);
      const arr = Array.isArray(texts) ? texts : (texts === undefined ? [] : [texts]);
      return arr[nthIndex ?? 0] ?? arr[0] ?? '';
    };
    return {
      async count() {
        const result = visibleCount();
        countCalls.push({ key, nth: nthIndex, result });
        return result;
      },
      first() { return makeLocator(key, nthIndex); },
      nth(i) { return makeLocator(key, i); },
      locator(selector) { return makeLocator(`${key}>${selector}`); },
      async innerText() { return textAt(); },
      async getAttribute(name) { return entryOf(key).attrs?.[name] ?? null; },
      async allInnerTexts() {
        const e = entryOf(key);
        if (Array.isArray(e.texts)) return e.texts.slice();
        return Array.from({ length: visibleCount() }, () => e.texts ?? '');
      },
      async waitFor({ state, timeout } = {}) {
        waitForCalls.push({ key, nth: nthIndex, state, timeout });
        const delay = appearDelay(key);
        const elapsed = Date.now() - started;
        if (!Number.isFinite(delay) || delay > elapsed + (timeout ?? 0)) {
          const err = new TimeoutError(`waitFor timeout: ${key} (state=${state}, timeout=${timeout})`);
          waitForErrors.push({ key, state, timeout, message: err.message });
          throw err;
        }
        if (delay > elapsed) await sleep(delay - elapsed + 5);
      },
      async click() { opts.onAction?.({ type: 'click', key, nth: nthIndex }); },
      async fill() { opts.onAction?.({ type: 'fill', key, nth: nthIndex }); },
    };
  }

  return {
    getByRole: (role, o = {}) => makeLocator(locatorKey('role', role, o)),
    getByText: (text, o = {}) => makeLocator(locatorKey('text', text, o)),
    getByLabel: (label, o = {}) => makeLocator(locatorKey('label', label, o)),
    getByPlaceholder: (placeholder, o = {}) => makeLocator(locatorKey('placeholder', placeholder, o)),
    getByTestId: (testid) => makeLocator(locatorKey('testid', testid)),
    locator: (css) => makeLocator(locatorKey('css', css)),
    url: () => {
      if (opts.urlThrows) throw new Error('url unavailable');
      return currentUrl;
    },
    goto: async (u) => { currentUrl = u; },
    setUrlAfter: (ms, u) => { setTimeout(() => { currentUrl = u; }, ms); },
    waitForLoadState: async (state, options) => {
      loadStateCalls.push({ state, options });
      if (state === 'networkidle' && opts.networkidleThrows) throw new TimeoutError('networkidle timeout');
      if (opts.domcontentloadedThrows) throw new TimeoutError('domcontentloaded timeout');
    },
    keyboard: { press: async () => {} },
    waitForCalls,
    waitForErrors,
    countCalls,
    loadStateCalls,
  };
}

function runWith(plan, driver) {
  return runPipeline(plan, {
    backend: 'playwright',
    drivers: { playwright: driver },
    aiReviewConfig: { mode: 'off' },
    logger: silent,
  });
}

test('waitTimeout 解析：参数 > 正数环境变量 > 默认 3000，0 关闭等待，非法值回退', () => {
  const saved = process.env.PIPELINE_PLAYWRIGHT_WAIT_MS;
  try {
    delete process.env.PIPELINE_PLAYWRIGHT_WAIT_MS;
    assert.equal(new PlaywrightDriver().waitTimeout, 3000);
    assert.equal(new PlaywrightDriver({ waitTimeout: 0 }).waitTimeout, 0);
    assert.equal(new PlaywrightDriver({ waitTimeout: -1 }).waitTimeout, 3000);
    assert.equal(new PlaywrightDriver({ waitTimeout: Number.NaN }).waitTimeout, 3000);
    process.env.PIPELINE_PLAYWRIGHT_WAIT_MS = '1200';
    assert.equal(new PlaywrightDriver().waitTimeout, 1200);
    assert.equal(new PlaywrightDriver({ waitTimeout: 750 }).waitTimeout, 750);
    assert.equal(new PlaywrightDriver({ waitTimeout: 0 }).waitTimeout, 0);
    process.env.PIPELINE_PLAYWRIGHT_WAIT_MS = '-5';
    assert.equal(new PlaywrightDriver().waitTimeout, 3000);
    // 自定义等待参数不得进入 launchOptions
    assert.deepEqual(new PlaywrightDriver({ waitTimeout: 750 }).launchOptions, { headless: true });
  } finally {
    if (saved === undefined) delete process.env.PIPELINE_PLAYWRIGHT_WAIT_MS;
    else process.env.PIPELINE_PLAYWRIGHT_WAIT_MS = saved;
  }
});

test('readText: 元素延迟 60ms 出现 -> 归一化文字，首轮 count 为 0，waitFor 使用 visible/waitTimeout', async () => {
  const page = makePage({
    appearAfterMs: 60,
    elements: { 'text:主机列表': { count: 1, texts: ['  主机  列表  '] } },
  });
  const driver = new PlaywrightDriver({ page, waitTimeout: WAIT_TIMEOUT });
  assert.equal(await driver.readText({ text: '主机列表' }), '主机 列表');
  assert.equal(page.countCalls[0].result, 0, '首轮 count 必须为 0，证明走了自动等待');
  assert.equal(page.countCalls.length, 2);
  assert.equal(page.waitForCalls.length, 1);
  assert.equal(page.waitForCalls[0].state, 'visible');
  assert.equal(page.waitForCalls[0].timeout, WAIT_TIMEOUT);
  assert.equal(page.waitForErrors.length, 0);
});

test('readText: 元素始终不存在 -> 吞掉 TimeoutError；runPipeline 失败分支 TextMismatchError/10/actual=""', async () => {
  const page = makePage({ appearAfterMs: Infinity });
  const driver = new PlaywrightDriver({ page, waitTimeout: WAIT_TIMEOUT });
  let text = null;
  await assert.doesNotReject(async () => { text = await driver.readText({ text: '缺失锚点' }); });
  assert.equal(text, '');
  assert.equal(page.waitForCalls.length, 1);
  assert.equal(page.waitForCalls[0].state, 'visible');
  assert.equal(page.waitForErrors.length, 1);
  assert.match(page.waitForErrors[0].message, /TimeoutError|waitFor timeout/);

  const plan = compileYaml(`
version: 1
name: 缺失锚点失败分支
config: { backend: playwright, ai_review: off }
steps:
  - { id: open_page, action: open, url: "https://example.test/" }
  - { id: click_submit, action: click, target: { role: button, name: "提交", exact: true }, text: "提交" }
`);
  const r = await runWith(plan, driver);
  assert.equal(r.ok, false);
  assert.equal(r.error.name, 'TextMismatchError');
  assert.equal(r.exitCode, 10);
  assert.equal(r.error.actual, '');
  assert.equal(r.checksum, undefined);
});

test('count: 元素延迟出现 -> 首轮 0、等待后返回 N、state=attached', async () => {
  const page = makePage({
    appearAfterMs: 60,
    elements: { 'text:主机列表': { count: 4, texts: ['主机'] } },
  });
  const driver = new PlaywrightDriver({ page, waitTimeout: WAIT_TIMEOUT });
  assert.equal(await driver.count({ text: '主机列表' }), 4);
  assert.equal(page.countCalls[0].result, 0);
  assert.equal(page.waitForCalls.length, 1);
  assert.equal(page.waitForCalls[0].state, 'attached');
  assert.equal(page.waitForCalls[0].timeout, WAIT_TIMEOUT);
  assert.equal(page.waitForErrors.length, 0);
});

test('count: 元素始终不存在 -> 返回 0 不抛错，超时被吞', async () => {
  const page = makePage({ appearAfterMs: Infinity });
  const driver = new PlaywrightDriver({ page, waitTimeout: WAIT_TIMEOUT });
  assert.equal(await driver.count({ text: '缺失锚点' }), 0);
  assert.equal(page.waitForCalls.length, 1);
  assert.equal(page.waitForCalls[0].state, 'attached');
  assert.equal(page.waitForErrors.length, 1);
});

test('nth 不回归：placeholder 延迟出现、count 去 nth 返回总数、越界返回空串', async () => {
  const target = { placeholder: '请输入', nth: 2 };
  const page = makePage({
    appearAfterMs: 40,
    elements: {
      'placeholder:请输入': { count: 3, texts: ['A', 'B', 'C'], attrs: { placeholder: '请输入' } },
    },
  });
  const driver = new PlaywrightDriver({ page, waitTimeout: WAIT_TIMEOUT });
  assert.equal(await driver.readText(target), '请输入');
  assert.equal(page.countCalls[0].result, 0);
  assert.equal(page.waitForCalls[0].state, 'visible');
  assert.equal(await driver.count(target), 3);
  assert.equal(await driver.readText({ placeholder: '请输入', nth: 9 }), '');
  assert.equal(await driver.readText({ placeholder: '请输入', nth: 9 }), '');
});

test('label 不回归：延迟出现覆盖 label[for] / ancestor::label[1] / aria-label 三分支', async () => {
  const cases = [
    {
      name: 'label[for]',
      elements: {
        'label:主机': { count: 1, attrs: { id: 'host' } },
        'css:label[for="host"]': { count: 1, texts: ['  主机  '] },
      },
    },
    {
      name: 'ancestor::label[1]',
      elements: {
        'label:主机': { count: 1, attrs: {} },
        'label:主机>xpath=ancestor::label[1]': { count: 1, texts: ['主机'] },
      },
    },
    {
      name: 'aria-label',
      elements: {
        'label:主机': { count: 1, attrs: { 'aria-label': '主机' } },
        'label:主机>xpath=ancestor::label[1]': { count: 0 },
      },
    },
  ];
  for (const c of cases) {
    const page = makePage({ appearAfterMs: 40, elements: c.elements });
    const driver = new PlaywrightDriver({ page, waitTimeout: WAIT_TIMEOUT });
    assert.equal(await driver.readText({ label: '主机' }), '主机', c.name);
    assert.equal(page.countCalls[0].result, 0, c.name);
    assert.equal(page.waitForCalls[0].state, 'visible', c.name);
    assert.equal(page.waitForCalls[0].timeout, WAIT_TIMEOUT, c.name);
  }
});

test('错误码不回归：ambiguous -> 11，文字不同 -> TextMismatchError/10 且 actual 正确', async () => {
  const plan = compileYaml(`
version: 1
name: 错误码校验
config: { backend: playwright, ai_review: off }
steps:
  - { id: open_page, action: open, url: "https://example.test/" }
  - { id: click_submit, action: click, target: { role: button, name: "提交", exact: true }, text: "提交" }
`);
  const ambiguousPage = makePage({
    elements: { 'role:button:name=提交:exact=true': { count: 2, texts: ['提交', '提交'] } },
  });
  const r1 = await runWith(plan, new PlaywrightDriver({ page: ambiguousPage, waitTimeout: 0 }));
  assert.equal(r1.ok, false);
  assert.equal(r1.exitCode, 11);
  assert.equal(r1.error.name, 'AmbiguousTargetError');
  assert.equal(r1.error.count, 2);

  const changedPage = makePage({
    elements: { 'role:button:name=提交:exact=true': { count: 1, texts: ['已改变'] } },
  });
  const r2 = await runWith(plan, new PlaywrightDriver({ page: changedPage, waitTimeout: 0 }));
  assert.equal(r2.ok, false);
  assert.equal(r2.exitCode, 10);
  assert.equal(r2.error.name, 'TextMismatchError');
  assert.equal(r2.error.actual, '已改变');
});

test('极简桩兼容：无 waitFor / 无 first / 无 waitForLoadState 时不抛错且不调用 waitFor', async () => {
  let waitForInvocations = 0;
  const minimalFull = {
    getByText: () => ({
      count: async () => 1,
      first: () => ({
        innerText: async () => '主机',
        getAttribute: async () => null,
        waitFor: async () => { waitForInvocations += 1; },
      }),
    }),
    getByLabel: () => ({
      count: async () => 1,
      first: () => ({
        getAttribute: async () => '主机',
        locator: () => ({ first: () => ({ count: async () => 0 }) }),
      }),
    }),
    locator: () => ({ first: () => ({ count: async () => 0 }) }),
    url: () => 'https://example.test/end',
  };
  const driver1 = new PlaywrightDriver({ page: minimalFull, waitTimeout: WAIT_TIMEOUT });
  assert.equal(await driver1.readText({ text: '主机' }), '主机');
  assert.equal(await driver1.readText({ label: '主机' }), '主机');
  assert.equal(await new PlaywrightDriver({ page: minimalFull, waitTimeout: 0 }).currentUrl(), 'https://example.test/end');
  assert.equal(waitForInvocations, 0);

  // 仿 test/capture.test.js：locator 只有 allInnerTexts / count，无 first / waitFor
  const minimalTiny = {
    getByText: () => ({
      count: async () => 0,
      allInnerTexts: async () => ['10.0.0.1'],
    }),
    url: () => 'https://example.test/end',
  };
  const driver2 = new PlaywrightDriver({ page: minimalTiny, waitTimeout: WAIT_TIMEOUT });
  assert.deepEqual(await driver2.capture({ text: '主机列表', nth: 1 }), ['10.0.0.1']);
  assert.equal(await driver2.count({ text: '主机列表' }), 0);
  assert.equal(await new PlaywrightDriver({ page: minimalTiny, waitTimeout: 0 }).currentUrl(), 'https://example.test/end');
  assert.equal(waitForInvocations, 0);
});

test('currentUrl: 60ms 后 URL 跳转，networkidle 抛错仍返回新 URL', async () => {
  const page = makePage({
    url: 'https://example.test/paramfill',
    networkidleThrows: true,
  });
  page.setUrlAfter(60, 'https://example.test/execute?instance_id=1');
  const driver = new PlaywrightDriver({ page, waitTimeout: WAIT_TIMEOUT });
  assert.equal(await driver.currentUrl(), 'https://example.test/execute?instance_id=1');
  assert.equal(page.loadStateCalls[0].state, 'domcontentloaded');
  assert.equal(page.loadStateCalls[1].state, 'networkidle');
  assert.equal(page.loadStateCalls[1].options.timeout, WAIT_TIMEOUT);
});

test('currentUrl: URL 不变时及时返回，url() 抛错时行为与原实现一致', async () => {
  const page = makePage({ url: 'https://example.test/paramfill', networkidleThrows: true });
  const driver = new PlaywrightDriver({ page, waitTimeout: WAIT_TIMEOUT });
  const t0 = Date.now();
  assert.equal(await driver.currentUrl(), 'https://example.test/paramfill');
  assert.ok(Date.now() - t0 <= WAIT_TIMEOUT + 200, 'URL 稳定时不应吃满 waitTimeout');

  const throwingPage = makePage({ urlThrows: true });
  const driver2 = new PlaywrightDriver({ page: throwingPage, waitTimeout: WAIT_TIMEOUT });
  await assert.rejects(() => driver2.currentUrl(), /url unavailable/);
});

test('端到端：无等待插件，延迟锚点 + 末步后 60ms URL 变化，checksum 不变', async () => {
  const page = makePage({
    url: 'https://example.test/paramfill',
    networkidleThrows: true,
    appearByKey: {
      'role:button:name=新建:exact=true': 60,
      'role:button:name=下一步:exact=true': 60,
      'role:button:name=提交:exact=true': 60,
    },
    elements: {
      'role:button:name=新建:exact=true': { count: 1, texts: ['新建'] },
      'role:button:name=下一步:exact=true': { count: 1, texts: ['下一步'] },
      'role:button:name=提交:exact=true': { count: 1, texts: ['提交'] },
    },
    onAction: ({ key }) => {
      if (key === 'role:button:name=提交:exact=true') {
        page.setUrlAfter(60, 'https://example.test/execute?instance_id=42');
      }
    },
  });
  const plan = compileYaml(`
version: 1
name: 自动等待端到端
config: { backend: playwright, ai_review: off }
steps:
  - { id: open_page, action: open, url: "https://example.test/paramfill" }
  - { id: click_new, action: click, target: { role: button, name: "新建", exact: true }, text: "新建" }
  - { id: click_next, action: click, target: { role: button, name: "下一步", exact: true }, text: "下一步" }
  - { id: click_submit, action: click, target: { role: button, name: "提交", exact: true }, text: "提交" }
`);
  const driver = new PlaywrightDriver({ page, waitTimeout: 100 });
  const r = await runWith(plan, driver);
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.stepsExecuted, 4);
  assert.equal(r.checksum, plan.checksum);
  assert.equal(r.finalUrl, 'https://example.test/execute?instance_id=42');
  assert.equal(page.waitForErrors.length, 0);
});

test('快路径：元素已存在时 waitFor 零调用', async () => {
  const page = makePage({
    elements: {
      'text:主机列表': { count: 1, texts: ['主机列表'] },
      'placeholder:请输入': { count: 1, texts: ['A'], attrs: { placeholder: '请输入' } },
    },
  });
  const driver = new PlaywrightDriver({ page, waitTimeout: WAIT_TIMEOUT });
  assert.equal(await driver.readText({ text: '主机列表' }), '主机列表');
  assert.equal(await driver.readText({ placeholder: '请输入' }), '请输入');
  assert.equal(await driver.count({ text: '主机列表' }), 1);
  assert.deepEqual(await driver.capture({ text: '主机列表' }), ['主机列表']);
  assert.equal(page.waitForCalls.length, 0);
});
