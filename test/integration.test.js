import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileYaml } from '../src/compiler.js';
import { runPipeline } from '../src/engine.js';
import { LlmVisionClient } from '../src/llm.js';
import { PlaywrightDriver } from '../src/drivers/playwright.js';

const here = dirname(fileURLToPath(import.meta.url));
const url = (name) => pathToFileURL(resolve(here, 'fixtures', name)).href;

function fullPlan(pageUrl) {
  return compileYaml(`
version: 1
name: 集成-完整交互
config: { backend: playwright, ai_review: on }
steps:
  - { id: open_page, action: open, url: "${pageUrl}" }
  - { id: fill_email, action: fill, target: { label: "邮箱" }, text: "邮箱", value: "user@example.com" }
  - { id: fill_pwd, action: fill, target: { label: "密码" }, text: "密码", value: "s3cret" }
  - { id: choose_role, action: select, target: { label: "角色" }, text: "角色", values: ["admin"] }
  - { id: agree, action: check, target: { label: "同意协议" }, text: "同意协议" }
  - { id: click_login, action: click, target: { role: button, name: "登录", exact: true }, text: "登录" }
`);
}

function mockFetch(hasError, counter) {
  return async () => ({
    ok: true,
    status: 200,
    async text() {
      counter.n += 1;
      const content = JSON.stringify({ has_error: hasError, message: hasError ? '模拟异常' : 'ok' });
      return JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] });
    },
  });
}
const silent = { warn() {} };

test('真实 playwright：完整 pipeline + 视觉复核放行', async () => {
  const plan = fullPlan(url('site.html'));
  const counter = { n: 0 };
  const llm = new LlmVisionClient({
    baseURL: 'https://gw.invalid/v1', apiKey: 'k', model: 'hy4-flash',
    fetchImpl: mockFetch(false, counter),
  });
  const driver = new PlaywrightDriver();
  const r = await runPipeline(plan, {
    backend: 'playwright',
    drivers: { playwright: driver },
    aiReviewConfig: { mode: 'on', llm },
    logger: silent,
  });
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.stepsExecuted, 6);
  assert.deepEqual(driver.actionLog.map((a) => a.action), [
    'open', 'fill', 'fill', 'select', 'check', 'click',
  ]);
  assert.ok(r.events.every((e) => e.textChecked || e.action === 'open'));
  assert.equal(counter.n, 5); // 5 个交互步各复核一次
  assert.equal(r.aiReviewSkipped.enabled, true);
});

test('真实 playwright：视觉复核 has_error=true 中断', async () => {
  const plan = fullPlan(url('site.html'));
  const counter = { n: 0 };
  const llm = new LlmVisionClient({
    baseURL: 'https://gw.invalid/v1', apiKey: 'k', model: 'hy4-flash',
    fetchImpl: mockFetch(true, counter),
  });
  const r = await runPipeline(plan, {
    backend: 'playwright',
    drivers: { playwright: new PlaywrightDriver() },
    aiReviewConfig: { mode: 'on', llm },
    logger: silent,
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 20); // AIReviewError
  assert.equal(counter.n, 1); // 第一步复核即中断
});

test('changed.html：按钮文字变化 -> TextMismatchError', async () => {
  const plan = fullPlan(url('changed.html'));
  const r = await runPipeline(plan, {
    backend: 'playwright',
    drivers: { playwright: new PlaywrightDriver() },
    aiReviewConfig: { mode: 'off' },
    logger: silent,
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 10);
  assert.equal(r.error.stepId, 'click_login');
  assert.equal(r.error.actual, '登录（已改）');
});

test('两个同名按钮 -> AmbiguousTargetError', async () => {
  const pageUrl = url('ambiguous.html');
  const plan = compileYaml(`
version: 1
name: 集成-歧义
config: { backend: playwright, ai_review: off }
steps:
  - { id: open_page, action: open, url: "${pageUrl}" }
  - { id: click_login, action: click, target: { role: button, name: "登录", exact: true }, text: "登录" }
`);
  const r = await runPipeline(plan, {
    backend: 'playwright',
    drivers: { playwright: new PlaywrightDriver() },
    aiReviewConfig: { mode: 'off' },
    logger: silent,
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 11);
  assert.equal(r.error.count, 2);
});

test('真实 gateway vision 冒烟（env 门控，无 key 则 skip）', async (t) => {
  if (!process.env.PIPELINE_REAL_LLM || !process.env.MY_MODEL_API_KEY) {
    t.skip('需要 PIPELINE_REAL_LLM=1 与 MY_MODEL_API_KEY 才运行');
    return;
  }
  const { resolveLlmConfig } = await import('../src/config.js');
  const cfg = resolveLlmConfig();
  const llm = new LlmVisionClient({ ...cfg, model: 'hy4-flash', maxTokens: 1200 });
  const result = await llm.review({
    screenshotBuffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64',
    ),
    prompt: '这张图是否有异常？只输出 JSON。',
  });
  assert.equal(typeof result.has_error, 'boolean');
});

test('opencli 端到端（环境门控）', (t) => {
  t.skip('需要真实 Chrome + Browser Bridge 扩展 + daemon，本 headless 环境不可用');
});
