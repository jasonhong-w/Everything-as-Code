import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileYaml, planChecksum } from '../src/compiler.js';
import { runPipeline } from '../src/engine.js';
import { FakeDriver } from '../src/drivers/fake.js';

function makePlan(backend = 'playwright') {
  return compileYaml(`
version: 1
name: 引擎测试
config:
  backend: ${backend}
  ai_review: off
steps:
  - { id: open_page, action: open, url: "file:///tmp/site.html" }
  - { id: fill_email, action: fill, target: { label: "邮箱" }, text: "邮箱", value: "a@b.c" }
  - { id: click_login, action: click, target: { role: button, name: "登录", exact: true }, text: "登录" }
`);
}
const silent = { warn() {}, info() {} };

test('文字匹配放行，事件序列正确', async () => {
  const plan = makePlan();
  const actionLog = [];
  const driver = FakeDriver.fromPlan(plan, { actionLog });
  const r = await runPipeline(plan, {
    backend: 'playwright',
    drivers: { playwright: driver },
    aiReviewConfig: { mode: 'off' },
    logger: silent,
  });
  assert.equal(r.ok, true);
  assert.equal(r.stepsExecuted, 3);
  assert.equal(r.backend, 'playwright');
  assert.deepEqual(r.events.map((e) => e.id), ['open_page', 'fill_email', 'click_login']);
  assert.deepEqual(r.events.map((e) => e.seq), [0, 1, 2]);
  assert.equal(r.events[0].textChecked, false);
  assert.equal(r.events[1].textChecked, true);
  assert.equal(r.events[1].aiReview.reason, 'OFF');
  assert.equal(actionLog.length, 3); // 1 open + 2 动作
  assert.equal(driver.closed, true);
});

test('文字变化 -> TextMismatchError', async () => {
  const plan = makePlan();
  const texts = {};
  for (const s of plan.steps) if (s.action !== 'open') texts[s.id] = s.text;
  texts.fill_email = '电子邮箱'; // 锚点被改
  const driver = new FakeDriver({ texts });
  const r = await runPipeline(plan, {
    backend: 'playwright', drivers: { playwright: driver },
    aiReviewConfig: { mode: 'off' }, logger: silent,
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 10);
  assert.equal(r.error.stepId, 'fill_email');
  assert.equal(r.error.actual, '电子邮箱');
  assert.equal(r.exitCode, 10);
});

test('count>1 -> AmbiguousTargetError', async () => {
  const plan = makePlan();
  const counts = { click_login: 2 };
  const driver = FakeDriver.fromPlan(plan, { counts });
  const r = await runPipeline(plan, {
    backend: 'playwright', drivers: { playwright: driver },
    aiReviewConfig: { mode: 'off' }, logger: silent,
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 11);
  assert.equal(r.error.count, 2);
});

test('指定 nth 时不报歧义', async () => {
  const plan = makePlan();
  plan.steps[2].target.nth = 0;
  plan.checksum = undefined; // 重新计算，绕过篡改检测
  const { planChecksum } = await import('../src/compiler.js');
  plan.checksum = planChecksum(plan);
  const driver = FakeDriver.fromPlan(plan, { counts: { click_login: 5 } });
  const r = await runPipeline(plan, {
    backend: 'playwright', drivers: { playwright: driver },
    aiReviewConfig: { mode: 'off' }, logger: silent,
  });
  assert.equal(r.ok, true);
});

test('opencli probe 失败 -> 整体回退 playwright 且记录 fallback', async () => {
  const plan = makePlan('auto');
  const pw = FakeDriver.fromPlan(plan);
  let probeCalled = false;
  const r = await runPipeline(plan, {
    backend: 'auto',
    probe: async () => { probeCalled = true; return { available: false, reason: 'no bridge' }; },
    drivers: { playwright: pw },
    aiReviewConfig: { mode: 'off' }, logger: silent,
  });
  assert.equal(probeCalled, true);
  assert.equal(r.ok, true);
  assert.equal(r.backend, 'playwright');
  assert.deepEqual(r.fallback, { from: 'opencli', to: 'playwright', reason: 'no bridge' });
  assert.ok(r.events.every((e) => e.backend === 'playwright'));
});

test('opencli 执行中不可恢复错误 -> 整体重跑 playwright', async () => {
  const plan = makePlan('auto');
  const oc = FakeDriver.fromPlan(plan, { failBackend: true });
  const pw = FakeDriver.fromPlan(plan);
  const r = await runPipeline(plan, {
    backend: 'auto',
    probe: async () => ({ available: true }),
    drivers: { opencli: oc, playwright: pw },
    aiReviewConfig: { mode: 'off' }, logger: silent,
  });
  assert.equal(r.ok, true);
  assert.equal(r.backend, 'playwright');
  assert.match(r.fallback.reason, /unavailable/);
  assert.equal(r.events.length, 3);
});

test('playwright 路径逐步 AI 复核；has_error 中断', async () => {
  const plan = makePlan();
  let calls = 0;
  const llm = {
    async review() {
      calls += 1;
      return calls === 2
        ? { has_error: true, message: '出现错误弹窗', raw: '{}' }
        : { has_error: false, message: 'ok', raw: '{}' };
    },
  };
  const r = await runPipeline(plan, {
    backend: 'playwright',
    drivers: { playwright: FakeDriver.fromPlan(plan) },
    aiReviewConfig: { mode: 'on', llm }, logger: silent,
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 20);
  assert.equal(calls, 2);
  assert.equal(r.aiReviewSkipped.enabled, true);

  // 全放行
  calls = 0;
  const okLlm = { async review() { calls += 1; return { has_error: false, message: 'ok', raw: '{}' }; } };
  const r2 = await runPipeline(plan, {
    backend: 'playwright',
    drivers: { playwright: FakeDriver.fromPlan(plan) },
    aiReviewConfig: { mode: 'on', llm: okLlm }, logger: silent,
  });
  assert.equal(r2.ok, true);
  assert.equal(calls, 2);
  assert.equal(r2.aiReviewSkipped.steps, 2);
});

test('opencli 路径不调用 AI 复核', async () => {
  const plan = makePlan('opencli');
  let calls = 0;
  const llm = { async review() { calls += 1; throw new Error('不该调用'); } };
  const r = await runPipeline(plan, {
    backend: 'opencli',
    drivers: { opencli: FakeDriver.fromPlan(plan) },
    aiReviewConfig: { mode: 'on', llm }, logger: silent,
  });
  assert.equal(r.ok, true);
  assert.equal(calls, 0);
  assert.ok(r.events
    .filter((e) => e.action !== 'open')
    .every((e) => e.aiReview?.reason === 'OPENCLI_BACKEND'));
});

test('outcome=unknown 的后端错误绝不触发整体重放', async () => {
  const { BackendUnavailableError } = await import('../src/errors.js');
  const plan = makePlan('auto');
  let pwCreated = false;
  const oc = FakeDriver.fromPlan(plan);
  // 在第一次 perform 时抛出带 outcome=unknown 的后端错误
  oc.perform = async () => {
    throw new BackendUnavailableError('写操作结果未知，禁止重放', { outcome: 'unknown' });
  };
  const r = await runPipeline(plan, {
    backend: 'auto',
    probe: async () => ({ available: true }),
    drivers: {
      opencli: oc,
      playwright: { init: async () => { pwCreated = true; } },
    },
    aiReviewConfig: { mode: 'off' }, logger: silent,
  });
  assert.equal(r.ok, false);
  assert.equal(r.fallback, null);
  assert.equal(pwCreated, false);
  assert.equal(r.error.outcome, 'unknown');
});

function makeAnchorFreePlan() {
  return compileYaml(`
version: 1
name: 锚点豁免引擎测试
config:
  backend: playwright
  ai_review: off
steps:
  - { id: open_page, action: open, url: "file:///tmp/site.html" }
  - { id: fill_item_name, action: fill, target: { css: 'input[name="list[0].name"]' }, anchor: none, value: "powerapp" }
`);
}

test('anchor: none 跳过 readText，事件 textChecked:false，唯一性仍检查', async () => {
  const plan = makeAnchorFreePlan();
  const actionLog = [];
  const driver = FakeDriver.fromPlan(plan, { actionLog });
  assert.equal('fill_item_name' in driver.texts, false);
  let readTextCalls = 0;
  driver.readText = async () => { readTextCalls += 1; return '不该读取'; };

  const r = await runPipeline(plan, {
    backend: 'playwright',
    drivers: { playwright: driver },
    aiReviewConfig: { mode: 'off' },
    logger: silent,
  });
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(readTextCalls, 0);
  assert.equal(r.events[1].textChecked, false);
  assert.equal(r.events[1].anchor, 'none');
  assert.equal('text' in r.events[1], false);
  assert.ok(actionLog.some((a) => a.action === 'fill' && a.stepId === 'fill_item_name'
    && a.value === 'powerapp'));
});

test('anchor: none + count>1 -> AmbiguousTargetError(11) 且不执行动作；nth=0 放行', async () => {
  const plan = makeAnchorFreePlan();
  const actionLog = [];
  const driver = FakeDriver.fromPlan(plan, { actionLog, counts: { fill_item_name: 2 } });
  const r = await runPipeline(plan, {
    backend: 'playwright',
    drivers: { playwright: driver },
    aiReviewConfig: { mode: 'off' },
    logger: silent,
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 11);
  assert.equal(r.error.count, 2);
  assert.equal(actionLog.some((a) => a.action === 'fill'), false);

  const nthPlan = structuredClone(plan);
  nthPlan.steps[1].target.nth = 0;
  nthPlan.checksum = planChecksum(nthPlan);
  const actionLog2 = [];
  const driver2 = FakeDriver.fromPlan(nthPlan, { actionLog: actionLog2, counts: { fill_item_name: 2 } });
  const r2 = await runPipeline(nthPlan, {
    backend: 'playwright',
    drivers: { playwright: driver2 },
    aiReviewConfig: { mode: 'off' },
    logger: silent,
  });
  assert.equal(r2.ok, true, JSON.stringify(r2.error));
  assert.ok(actionLog2.some((a) => a.action === 'fill' && a.stepId === 'fill_item_name'));
});
