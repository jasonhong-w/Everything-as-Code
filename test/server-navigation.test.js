import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaywrightDriver, isServerNavigationAllowed } from '../src/drivers/playwright.js';

test('服务端导航白名单：精确后缀、拒绝后缀混淆与非 HTTP 协议', () => {
  const env = { PIPELINE_ALLOWED_URL_SUFFIXES: '.example.test' };
  assert.equal(isServerNavigationAllowed('https://app.example.test/', env), true);
  assert.equal(isServerNavigationAllowed('https://example.test/', env), true);
  assert.equal(isServerNavigationAllowed('https://evilexample.test/', env), false);
  assert.equal(isServerNavigationAllowed('https://example.org/', env), false);
  assert.equal(isServerNavigationAllowed('file:///etc/passwd', env), false);
  assert.equal(isServerNavigationAllowed('not a url', env), false);
  assert.equal(isServerNavigationAllowed('https://example.com/', {}), true, '未配置时保持原 CLI 行为');
});

test('服务端导航白名单：route 仅阻断白名单外导航请求', async () => {
  const previous = process.env.PIPELINE_ALLOWED_URL_SUFFIXES;
  process.env.PIPELINE_ALLOWED_URL_SUFFIXES = '.example.test';
  const routes = [];
  const page = { on() {}, };
  const context = {
    async route(pattern, handler) { routes.push({ pattern, handler }); },
    async newPage() { return page; },
  };
  const browser = {
    async newContext() { return context; },
    async close() {},
  };
  try {
    const driver = new PlaywrightDriver({ browser });
    await driver.init();
    assert.equal(routes.length, 1);
    assert.equal(routes[0].pattern, '**/*');
    const decisions = [];
    const route = (url, navigation) => ({
      request: () => ({ url: () => url, isNavigationRequest: () => navigation }),
      abort: async (reason) => decisions.push(['abort', reason]),
      continue: async () => decisions.push(['continue']),
    });
    await routes[0].handler(route('https://example.com/', true));
    await routes[0].handler(route('https://app.example.test/', true));
    await routes[0].handler(route('https://example.com/asset.js', false));
    assert.deepEqual(decisions, [['abort', 'accessdenied'], ['continue'], ['continue']]);
    await driver.close();
  } finally {
    if (previous === undefined) delete process.env.PIPELINE_ALLOWED_URL_SUFFIXES;
    else process.env.PIPELINE_ALLOWED_URL_SUFFIXES = previous;
  }
});
