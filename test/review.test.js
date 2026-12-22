import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aiReviewStep } from '../src/review.js';
import { AIReviewError } from '../src/errors.js';

const step = { id: 'click_login', seq: 2, action: 'click', text: '登录' };
const driver = { screenshot: async () => Buffer.from('shot') };

test('mode=off / 无 llm -> 跳过', async () => {
  const llm = { review: async () => { throw new Error('不该被调用'); } };
  assert.deepEqual(
    await aiReviewStep({ driver, llm, step, config: { mode: 'off' } }),
    { skipped: true, reason: 'OFF' },
  );
  assert.deepEqual(
    await aiReviewStep({ driver, llm: null, step, config: { mode: 'on' } }),
    { skipped: true, reason: 'NO_API_KEY' },
  );
});

test('has_error=false -> 放行', async () => {
  const llm = { review: async () => ({ has_error: false, message: '正常', raw: '{}' }) };
  const r = await aiReviewStep({ driver, llm, step, config: { mode: 'on' } });
  assert.equal(r.has_error, false);
});

test('has_error=true -> 必中断 AIReviewError（与 failOpen 无关）', async () => {
  const llm = { review: async () => ({ has_error: true, message: '页面报错了', raw: '{"has_error":true}' }) };
  await assert.rejects(
    () => aiReviewStep({ driver, llm, step, config: { mode: 'on', failOpen: true } }),
    (e) => e instanceof AIReviewError && /页面报错了/.test(e.message) && e.stepId === 'click_login',
  );
});

test('LLM 调用失败：failClosed 抛 AIReviewError，failOpen 放行并警告', async () => {
  const failing = { review: async () => { throw new Error('network down'); } };

  await assert.rejects(
    () => aiReviewStep({ driver, llm: failing, step, config: { mode: 'on', failOpen: false } }),
    (e) => e instanceof AIReviewError && e.category === 'LLM_FAILURE',
  );

  const warns = [];
  const logger = { warn: (m) => warns.push(m) };
  const r = await aiReviewStep({ driver, llm: failing, step, config: { mode: 'on', failOpen: true }, logger });
  assert.equal(r.skipped, true);
  assert.equal(r.reason, 'LLM_ERROR');
  assert.equal(warns.length, 1);
});

test('screenshot 失败也按 failOpen / fail-closed 策略处理', async () => {
  const badDriver = { screenshot: async () => { throw new Error('screenshot failed'); } };
  const llm = { review: async () => { throw new Error('不该被调用'); } };

  await assert.rejects(
    () => aiReviewStep({ driver: badDriver, llm, step, config: { mode: 'on', failOpen: false } }),
    (e) => e instanceof AIReviewError && e.category === 'LLM_FAILURE',
  );

  const warns = [];
  const r = await aiReviewStep({
    driver: badDriver, llm, step,
    config: { mode: 'on', failOpen: true },
    logger: { warn: (m) => warns.push(m) },
  });
  assert.equal(r.skipped, true);
  assert.equal(r.reason, 'LLM_ERROR');
  assert.equal(warns.length, 1);
});
