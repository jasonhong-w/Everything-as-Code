/**
 * OpenCliDriver 单测：用注入 spawnImpl 模拟 opencli v2.1.0 官方 JSON envelope，
 * 不依赖真实 Chrome / Browser Bridge。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { OpenCliDriver } from '../src/drivers/opencli.js';
import { compileYaml } from '../src/compiler.js';
import { runPipeline } from '../src/engine.js';
import { DriverError, BackendUnavailableError } from '../src/errors.js';
import { toOpenCliSelector, toOpenCliFlags } from '../src/locator.js';

const ok = (data = {}) => JSON.stringify({ ok: true, data });
const fail = (message, extra = {}) =>
  JSON.stringify({ ok: false, error: { code: 'BRIDGE_ERROR', message, hint: '检查扩展', ...extra } });

/** 构造 spawnImpl，捕获所有 argv，并按 handler 输出 stdout/stderr/exit code。 */
function makeSpawn(handler = () => ({ stdout: ok({}) })) {
  const calls = [];
  const spawnImpl = (bin, args) => {
    calls.push({ bin, args });
    const res = handler(args, calls.length) || { stdout: ok({}) };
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

const silent = { warn() {} };

test('B1: get text 的 {value, matches_n} 正确提取文字字符串（兼容裸字符串）', async () => {
  const h = makeSpawn(() => ({ stdout: ok({ value: '登录', matches_n: 1 }) }));
  const driver = new OpenCliDriver({ spawnImpl: h.spawnImpl, logger: silent });
  assert.equal(await driver.readText({ role: 'button', name: '登录', exact: true }), '登录');
  assert.deepEqual(h.calls[0].args, [
    'browser', 'get', 'text', 'role=button[name="登录"][exact]', '--session', 'pipeline',
  ]);

  const h2 = makeSpawn(() => ({ stdout: ok('登录') }));
  const driver2 = new OpenCliDriver({ spawnImpl: h2.spawnImpl, logger: silent });
  assert.equal(await driver2.readText({ text: '登录' }), '登录');
});

test('B2: label/placeholder 锚点走 run-code 并提取 result 中的显示文字', async () => {
  const h = makeSpawn(() => ({
    stdout: ok({ result: { value: '邮箱', matches_n: 1 }, logs: [], changes: [] }),
  }));
  const driver = new OpenCliDriver({ spawnImpl: h.spawnImpl, logger: silent });

  const text = await driver.readText({ label: '邮箱' });
  assert.equal(text, '邮箱');
  const args = h.calls[0].args;
  assert.equal(args[0], 'browser');
  assert.equal(args[1], 'run-code');
  assert.match(args[2], /getByLabel/);
  assert.match(args[2], /aria-labelledby/);
  assert.equal(typeof new Function(`return (${args[2]})`)(), 'function'); // run-code 体语法合法
  assert.equal(args[3], '--arg');
  assert.deepEqual(JSON.parse(args[4]), { label: '邮箱' });
  assert.equal(args[5], '--session');
  assert.equal(args[6], 'pipeline');

  // placeholder 锚点：语义 selector 为空，仅传 --placeholder flag
  const h2 = makeSpawn(() => ({
    stdout: ok({ result: { value: '备注', matches_n: 1 }, logs: [], changes: [] }),
  }));
  const driver2 = new OpenCliDriver({ spawnImpl: h2.spawnImpl, logger: silent });
  assert.equal(await driver2.readText({ placeholder: '备注', exact: true }), '备注');
  const args2 = h2.calls[0].args;
  assert.equal(args2[1], 'run-code');
  assert.match(args2[2], /getByPlaceholder/);
  assert.deepEqual(JSON.parse(args2[4]), { placeholder: '备注', exact: true });
  assert.deepEqual(args2.slice(5), ['--session', 'pipeline']);
});

test('B3: press 动作发出 keys 命令而非 press', async () => {
  const h = makeSpawn(() => ({ stdout: ok({}) }));
  const driver = new OpenCliDriver({ spawnImpl: h.spawnImpl, logger: silent });
  await driver.perform({ action: 'press', key: 'Enter' });
  assert.deepEqual(h.calls[0].args, ['browser', 'keys', 'Enter', '--session', 'pipeline']);
  assert.ok(!h.calls[0].args.includes('press'));
});

test('B4: count 基于 matches_n 返回数字（含 label 分支），无信号降级 null 并警告', async () => {
  const h = makeSpawn((args) => {
    if (args.includes('run-code')) {
      return { stdout: ok({ result: { value: '邮箱', matches_n: 3 }, logs: [], changes: [] }) };
    }
    return { stdout: ok({ value: '登录', matches_n: 2 }) };
  });
  const driver = new OpenCliDriver({ spawnImpl: h.spawnImpl, logger: silent });
  assert.equal(await driver.count({ role: 'button', name: '登录', exact: true }), 2);
  assert.equal(await driver.count({ label: '邮箱' }), 3);
  assert.equal(await driver.count({ placeholder: '备注' }), 3);

  const warns = [];
  const h2 = makeSpawn(() => ({ stdout: ok('无计数') }));
  const driver2 = new OpenCliDriver({
    spawnImpl: h2.spawnImpl, logger: { warn: (m) => warns.push(m) },
  });
  assert.equal(await driver2.count({ text: '登录' }), null);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /matches_n/);
});

test('B5: 官方 selector 字符串与 flags 文法', () => {
  assert.equal(toOpenCliSelector({ role: 'button', name: '登录', exact: true }), 'role=button[name="登录"][exact]');
  assert.equal(toOpenCliSelector({ label: '邮箱', exact: true }), 'label="邮箱"[exact]');
  assert.equal(toOpenCliSelector({ text: '登录' }), 'text="登录"');
  assert.equal(toOpenCliSelector({ placeholder: '备注' }), '');
  assert.equal(toOpenCliSelector({ testid: 'ok' }), '');
  assert.deepEqual(toOpenCliFlags({ placeholder: '备注', nth: 1 }), ['--placeholder', '备注', '--nth', '1']);
  assert.deepEqual(toOpenCliFlags({ testid: 'ok' }), ['--testid', 'ok']);
  assert.deepEqual(toOpenCliFlags({ role: 'button', name: '登录', exact: true }), []);
});

test('动作命令映射与 --session', async () => {
  const h = makeSpawn(() => ({ stdout: ok({}) }));
  const driver = new OpenCliDriver({ session: 's1', spawnImpl: h.spawnImpl, logger: silent });
  const target = { role: 'button', name: '登录', exact: true };
  const sel = 'role=button[name="登录"][exact]';
  const cases = [
    [{ action: 'click', target }, ['browser', 'click', sel, '--session', 's1']],
    [{ action: 'fill', target, value: 'a@b.c' }, ['browser', 'fill', sel, 'a@b.c', '--session', 's1']],
    [{ action: 'type', target, value: 'hi' }, ['browser', 'type', sel, 'hi', '--session', 's1']],
    [{ action: 'select', target, values: ['admin'] }, ['browser', 'select', sel, 'admin', '--session', 's1']],
    [{ action: 'check', target }, ['browser', 'check', sel, '--session', 's1']],
    [{ action: 'uncheck', target }, ['browser', 'uncheck', sel, '--session', 's1']],
    [{ action: 'press', key: 'Tab' }, ['browser', 'keys', 'Tab', '--session', 's1']],
    [{ action: 'hover', target }, ['browser', 'hover', sel, '--session', 's1']],
  ];
  for (const [step, expected] of cases) {
    h.calls.length = 0;
    await driver.perform(step);
    assert.deepEqual(h.calls[0].args, expected, `action=${step.action}`);
  }
  // placeholder / testid 的 flag 与实际命令结合，且没有 --exact
  h.calls.length = 0;
  await driver.perform({ action: 'click', target: { placeholder: '备注', exact: true, nth: 2 } });
  assert.deepEqual(h.calls[0].args, [
    'browser', 'click', '--placeholder', '备注', '--nth', '2', '--session', 's1',
  ]);
});

test('JSON envelope 错误处理：ok:false / 退出码 69 / outcome:unknown / probe', async () => {
  const h = makeSpawn(() => ({
    code: 1, stdout: fail('元素未找到', { outcome: 'unknown', hint: '检查选择器' }),
  }));
  const driver = new OpenCliDriver({ spawnImpl: h.spawnImpl, logger: silent });
  await assert.rejects(
    () => driver.perform({ action: 'click', target: { text: '登录' } }),
    (e) => e instanceof DriverError && e.outcome === 'unknown' && e.hint === '检查选择器',
  );

  const h69 = makeSpawn(() => ({ code: 69, stdout: '', stderr: 'bridge down' }));
  const d69 = new OpenCliDriver({ spawnImpl: h69.spawnImpl, logger: silent });
  await assert.rejects(() => d69.open({ url: 'file:///x' }), BackendUnavailableError);

  const probeOk = makeSpawn(() => ({ stdout: 'ok' }));
  assert.deepEqual(await OpenCliDriver.probe({ spawnImpl: probeOk.spawnImpl }), {
    available: true, reason: 'doctor ok',
  });
  const probeBad = makeSpawn(() => ({ code: 69, stdout: '' }));
  const r = await OpenCliDriver.probe({ spawnImpl: probeBad.spawnImpl });
  assert.equal(r.available, false);
  assert.match(r.reason, /exit 69/);
});

test('引擎通过真实 OpenCliDriver 跑通整条流水线（不用 FakeDriver）', async () => {
  const plan = compileYaml(`
version: 1
name: opencli 真实驱动编排
config: { backend: opencli, ai_review: on, session: s1 }
steps:
  - { id: open_page, action: open, url: "file:///tmp/site.html" }
  - { id: fill_email, action: fill, target: { label: "邮箱" }, text: "邮箱", value: "user@example.com" }
  - { id: click_login, action: click, target: { role: button, name: "登录", exact: true }, text: "登录" }
`);
  const h = makeSpawn((args) => {
    if (args.includes('run-code')) {
      return { stdout: ok({ result: { value: '邮箱', matches_n: 1 }, logs: [], changes: [] }) };
    }
    if (args.includes('get') && args.includes('text')) {
      return { stdout: ok({ value: '登录', matches_n: 1 }) };
    }
    return { stdout: ok({}) };
  });
  let llmCalls = 0;
  const llm = { review: async () => { llmCalls += 1; throw new Error('opencli 不应复核'); } };
  const r = await runPipeline(plan, {
    backend: 'opencli',
    drivers: { opencli: new OpenCliDriver({ session: 's1', spawnImpl: h.spawnImpl, logger: silent }) },
    aiReviewConfig: { mode: 'on', llm },
    logger: silent,
  });
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.backend, 'opencli');
  assert.equal(r.stepsExecuted, 3);
  assert.equal(llmCalls, 0);
  assert.ok(h.calls.some((c) => c.args.join(' ') === 'browser fill label="邮箱" user@example.com --session s1'));
  assert.ok(h.calls.some((c) => c.args.join(' ') === 'browser click role=button[name="登录"][exact] --session s1'));
});
