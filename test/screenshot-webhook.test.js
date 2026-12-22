import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileYaml } from '../src/compiler.js';
import { runPipeline } from '../src/engine.js';
import { FakeDriver } from '../src/drivers/fake.js';
import { PluginError, EXIT_CODES } from '../src/errors.js';
import { loadPlugins } from '../src/plugin.js';
import { WECOM_WEBHOOK_BASE } from '../src/wecom.js';
import plugin, { setupScreenshotWebhook } from '../src/plugins/screenshot-webhook.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const KEY = 'ShotKey_abc123XYZ-987';
const silent = { warn() {} };
const IMAGE = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

const YAML = `
version: 1
name: 截图插件测试
config: { backend: playwright, ai_review: off }
steps:
  - { id: open_page, action: open, url: "https://example.test/" }
  - id: fill_secret
    action: fill
    target: { label: "口令" }
    text: "口令"
    value: "SUPER_SECRET_VALUE_999"
  - id: click_login
    action: click
    target: { role: button, name: "登录", exact: true }
    text: "登录"
`;

async function withCleanWebhookEnv(fn) {
  const saved = {};
  for (const k of Object.keys(process.env)) {
    if (/^(PIPELINE_WEBHOOK_|WOA_LOGIN_WEBHOOK_)/.test(k)) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) process.env[k] = v;
  }
}

function okFetch(calls) {
  return async (url, init) => {
    calls.push({ url, init, payload: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ errcode: 0, errmsg: 'ok' }) };
  };
}

function makeDriver(log) {
  const driver = FakeDriver.fromPlan(compileYaml(YAML));
  const origOpen = driver.open.bind(driver);
  const origPerform = driver.perform.bind(driver);
  driver.open = async (args) => { log.push(`driver:open:${args?.url}`); return origOpen(args); };
  driver.perform = async (step) => { log.push(`driver:${step.action}:${step.id}`); return origPerform(step); };
  driver.page = {
    screenshot: async (opts) => {
      log.push('screenshot');
      assert.equal(opts.type, 'jpeg');
      assert.equal(opts.fullPage, false);
      assert.equal(opts.animations, 'disabled');
      return IMAGE;
    },
    url: () => 'https://example.test/',
  };
  driver.context = {};
  return driver;
}

function opts(driver, extra = {}) {
  return {
    backend: 'playwright',
    drivers: { playwright: driver },
    aiReviewConfig: { mode: 'off' },
    logger: silent,
    ...extra,
  };
}

test('插件导出形状：default export 单插件对象', () => {
  assert.equal(plugin.name, 'screenshot-webhook');
  assert.equal(plugin.version, '1.0.0');
  assert.equal(plugin.failOpen, true);
  assert.equal(typeof plugin.setup, 'function');
  assert.deepEqual(Object.keys(plugin.hooks), ['beforeStep']);
});

test('无凭据：setup warn 一次，beforeStep 为 no-op', async () => {
  await withCleanWebhookEnv(async () => {
    const warnings = [];
    plugin.setup({}, { logger: { warn: (m) => warnings.push(m) } });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /未配置/);

    const log = [];
    const driver = makeDriver(log);
    const r = await runPipeline(compileYaml(YAML), opts(driver, { plugins: [plugin] }));
    assert.equal(r.ok, true);
    assert.equal(log.filter((x) => x === 'screenshot').length, 0);
    assert.equal('pluginErrors' in r, false);
  });
});

test('beforeStep 在 open/capture/click 各步之前调用：截图发送顺序早于 driver.perform，caption 无敏感字段', async () => {
  const calls = [];
  const log = [];
  const fetchImpl = async (url, init) => {
    const payload = JSON.parse(init.body);
    calls.push({ url, init, payload });
    log.push(`fetch:${payload.msgtype}`);
    return { ok: true, status: 200, json: async () => ({ errcode: 0 }) };
  };
  setupScreenshotWebhook(
    { webhookKey: KEY, includeCaption: true, quality: 60 },
    { fetchImpl, logger: silent, env: {} },
  );

  const driver = makeDriver(log);
  const r = await runPipeline(compileYaml(YAML), opts(driver, { plugins: [plugin] }));
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.stepsExecuted, 3);

  // 每步顺序：screenshot -> fetch(text caption) -> fetch(image) -> driver 动作
  assert.deepEqual(log, [
    'screenshot', 'fetch:text', 'fetch:image', 'driver:open:https://example.test/',
    'screenshot', 'fetch:text', 'fetch:image', 'driver:fill:fill_secret',
    'screenshot', 'fetch:text', 'fetch:image', 'driver:click:click_login',
  ]);
  assert.equal(calls.length, 6);
  const images = calls.filter((c) => c.payload.msgtype === 'image');
  assert.equal(images.length, 3);
  for (const img of images) {
    assert.equal(img.url, `${WECOM_WEBHOOK_BASE}?key=${KEY}`);
    const bytes = Buffer.from(img.payload.image.base64, 'base64');
    assert.equal(bytes.equals(IMAGE), true);
    assert.equal(img.payload.image.md5, createHash('md5').update(IMAGE).digest('hex'));
    assert.equal(img.payload.image.base64.startsWith('data:'), false);
  }

  const texts = calls.filter((c) => c.payload.msgtype === 'text').map((c) => c.payload.text.content);
  assert.equal(texts.length, 3);
  assert.match(texts[1], /seq=1 id=fill_secret action=fill/);
  assert.match(texts[1], /label="口令"/);
  for (const caption of texts) {
    assert.equal(caption.includes('SUPER_SECRET_VALUE_999'), false);
    assert.equal(caption.includes(KEY), false);
    assert.equal(caption.includes('qyapi.weixin.qq.com'), false);
    assert.equal(caption.includes('cookie'), false);
  }
});

test('成功发送时每步恰好 1 次图片推送（注入 fetchImpl 校验 payload）', async () => {
  const calls = [];
  setupScreenshotWebhook(
    { webhookKey: KEY, includeCaption: false },
    { fetchImpl: okFetch(calls), logger: silent, env: {} },
  );
  const log = [];
  const r = await runPipeline(compileYaml(YAML), opts(makeDriver(log), { plugins: [plugin] }));
  assert.equal(r.ok, true);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.payload.msgtype === 'image'));
});

test('strict 下发送失败 -> PluginError(40)，消息脱敏', async () => {
  const warnings = [];
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ errcode: 40013, errmsg: `bad key=${KEY}` }),
  });
  setupScreenshotWebhook(
    { webhookKey: KEY, strict: true },
    { fetchImpl, logger: { warn: (m) => warnings.push(m) }, env: {} },
  );
  plugin.failOpen = false;

  const r = await runPipeline(compileYaml(YAML), opts(makeDriver([]), { plugins: [plugin] }));
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, EXIT_CODES.PLUGIN);
  assert.equal(r.error.name, 'PluginError');
  assert.equal(r.error.code, 40);
  assert.equal(JSON.stringify(r.error).includes(KEY), false);
  assert.equal(warnings.join(' ').includes(KEY), false);
  assert.equal(new PluginError('x').code, 40);
});

test('默认 fail-open：发送失败仅 ctx.logger.warn 脱敏告警，管线继续', async () => {
  const warnings = [];
  const fetchImpl = async () => { throw new Error(`network failed with key=${KEY}`); };
  setupScreenshotWebhook({ webhookKey: KEY }, { fetchImpl, logger: { warn: (m) => warnings.push(m) }, env: {} });

  const r = await runPipeline(compileYaml(YAML), opts(makeDriver([]), {
    plugins: [plugin],
    logger: { warn: (m) => warnings.push(m) },
  }));
  assert.equal(r.ok, true);
  assert.equal(r.stepsExecuted, 3);
  assert.equal(warnings.join(' ').includes(KEY), false);
  assert.equal(warnings.join(' ').includes('qyapi.weixin.qq.com'), false);
});

test('非 playwright（page=null）跳过并只 warn 一次（同类去重）', async () => {
  const warnings = [];
  setupScreenshotWebhook(
    { webhookKey: KEY },
    { fetchImpl: okFetch([]), logger: { warn: (m) => warnings.push(m) }, env: {} },
  );
  const driver = FakeDriver.fromPlan(compileYaml(YAML));
  driver.page = null;
  const r = await runPipeline(compileYaml(YAML), opts(driver, {
    plugins: [plugin],
    logger: { warn: (m) => warnings.push(m) },
  }));
  assert.equal(r.ok, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /非 playwright/);
});

test('skipInitialBlank 跳过首个 open 步截图', async () => {
  const calls = [];
  const log = [];
  setupScreenshotWebhook(
    { webhookKey: KEY, skipInitialBlank: true },
    { fetchImpl: okFetch(calls), logger: silent, env: {} },
  );
  const r = await runPipeline(compileYaml(YAML), opts(makeDriver(log), { plugins: [plugin] }));
  assert.equal(r.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(log.filter((x) => x === 'screenshot').length, 2);
});

test('PIPELINE_WEBHOOK_FAIL_OPEN=0（不带 strict）：plugin.failOpen=false 且发送失败以 PluginError(40) fail-closed', async () => {
  await withCleanWebhookEnv(async () => {
    const prevFailOpen = plugin.failOpen;
    process.env.PIPELINE_WEBHOOK_KEY = KEY;
    process.env.PIPELINE_WEBHOOK_FAIL_OPEN = '0';
    const env = { ...process.env };
    const warnings = [];
    const logger = { warn: (m) => warnings.push(m) };
    try {
      plugin.setup({}, { logger });
      assert.equal(plugin.failOpen, false);

      const fetchImpl = async () => { throw new Error(`network failed with key=${KEY}`); };
      const cfg = setupScreenshotWebhook({}, { fetchImpl, logger, env });
      assert.equal(cfg.failOpen, false);
      assert.equal(plugin.failOpen, false, 'setupScreenshotWebhook 不应覆盖 plugin.failOpen');

      const r = await runPipeline(compileYaml(YAML), opts(makeDriver([]), {
        plugins: [plugin],
        logger,
      }));
      assert.equal(r.ok, false);
      assert.equal(r.exitCode, EXIT_CODES.PLUGIN);
      assert.equal(r.error.name, 'PluginError');
      assert.equal(r.error.code, 40);
      assert.equal(JSON.stringify(r.error).includes(KEY), false);
      assert.equal(warnings.join(' ').includes(KEY), false);
    } finally {
      plugin.failOpen = prevFailOpen;
    }
  });
});

test('PIPELINE_WEBHOOK_STRICT=1 + 非法凭据：仅来自 env 的 strict 使 setup 抛 PluginError(40)', async () => {
  await withCleanWebhookEnv(async () => {
    const prevFailOpen = plugin.failOpen;
    process.env.PIPELINE_WEBHOOK_STRICT = '1';
    process.env.PIPELINE_WEBHOOK_KEY = 'bad key!';
    try {
      assert.throws(() => plugin.setup({}, { logger: silent }), (err) =>
        err instanceof PluginError && err.code === 40 && err.details?.hook === 'setup');
      assert.equal(plugin.failOpen, false);

      await assert.rejects(() => loadPlugins(['./screenshot-webhook.js'], {
        importImpl: async () => ({ default: plugin }),
        logger: silent,
      }), (err) => err instanceof PluginError && err.code === 40
        && err.details?.hook === 'setup');
    } finally {
      plugin.failOpen = prevFailOpen;
    }
  });
});

test('--json stdout 为合法 JSON 且不含告警字样（告警仅 stderr）', () => {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(PIPELINE_WEBHOOK_|WOA_LOGIN_WEBHOOK_)/.test(k)) delete env[k];
  }
  const res = spawnSync(process.execPath, [
    join(root, 'src', 'cli.js'), 'run', join(root, 'examples', 'login.yaml'),
    '--backend', 'playwright', '--ai-review', 'off', '--json',
    '--plugin', './src/plugins/screenshot-webhook.js',
  ], { cwd: root, env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const result = JSON.parse(res.stdout);
  assert.equal(result.ok, true);
  assert.equal(result.stepsExecuted, 4);
  assert.equal(res.stdout.includes('未配置'), false);
  assert.equal(res.stdout.includes('screenshot-webhook'), false);
  assert.match(res.stderr, /未配置企微 webhook/);
});
