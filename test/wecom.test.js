import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WECOM_WEBHOOK_BASE,
  NotifyError,
  parseWebhookUrl,
  resolveWebhookConfig,
  buildWebhookUrl,
  redactWebhook,
  createWeComNotifier,
} from '../src/wecom.js';

// 测试用假凭据（格式合法、非真实可用）。
const KEY = 'TestKey_abc123XYZ-987';
const URL_WITH_KEY = `${WECOM_WEBHOOK_BASE}?key=${KEY}`;
const CLEAN_ENV = {};

function okFetch(calls) {
  return async (url, init) => {
    calls.push({ url, init, payload: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ errcode: 0, errmsg: 'ok' }) };
  };
}

test('resolveWebhookConfig: 无凭据返回 null；优先级 options > PIPELINE_* > WOA_LOGIN_*', () => {
  assert.equal(resolveWebhookConfig({ env: CLEAN_ENV }), null);

  const legacy = resolveWebhookConfig({ env: { WOA_LOGIN_WEBHOOK_KEY: 'LegacyKey_111' } });
  assert.equal(legacy.webhookKey, 'LegacyKey_111');
  assert.equal(legacy.webhookUrl, `${WECOM_WEBHOOK_BASE}?key=LegacyKey_111`);
  assert.equal(legacy.maxRetries, 2);
  assert.equal(legacy.retryDelayMs, 1000);
  assert.equal(legacy.timeoutMs, 10000);
  assert.equal(legacy.maxImageBytes, 2 * 1024 * 1024);
  assert.equal(legacy.failOpen, true);
  assert.equal(legacy.skipInitialBlank, false);
  assert.equal(legacy.includeCaption, false);
  assert.equal(legacy.quality, 70);

  const pipelineWins = resolveWebhookConfig({
    env: { WOA_LOGIN_WEBHOOK_KEY: 'LegacyKey_111', PIPELINE_WEBHOOK_KEY: KEY },
  });
  assert.equal(pipelineWins.webhookKey, KEY);

  const optionsWin = resolveWebhookConfig({
    options: { webhookKey: 'OptionKey_222', quality: 55, includeCaption: true },
    env: { PIPELINE_WEBHOOK_KEY: KEY, PIPELINE_WEBHOOK_QUALITY: 80 },
  });
  assert.equal(optionsWin.webhookKey, 'OptionKey_222');
  assert.equal(optionsWin.quality, 55);
  assert.equal(optionsWin.includeCaption, true);

  const urlBackfillsKey = resolveWebhookConfig({ options: { webhookUrl: URL_WITH_KEY } });
  assert.equal(urlBackfillsKey.webhookKey, KEY);
  assert.equal(buildWebhookUrl(urlBackfillsKey), URL_WITH_KEY);
});

test('resolveWebhookConfig: webhookConfigPath 指向仓库外 JSON 文件，options 非凭据项覆盖文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wecom-cfg-'));
  const file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify({ webhookUrl: URL_WITH_KEY, quality: 40, maxRetries: 1 }));
  const cfg = resolveWebhookConfig({
    options: { webhookConfigPath: file, quality: 90 },
    env: CLEAN_ENV,
  });
  assert.equal(cfg.webhookUrl, URL_WITH_KEY);
  assert.equal(cfg.webhookKey, KEY);
  assert.equal(cfg.quality, 90);
  assert.equal(cfg.maxRetries, 1);
});

test('resolveWebhookConfig: URL 校验合法/错 host/http/缺 key/错 path/占位符 与 key 格式', () => {
  const bad = [
    { webhookUrl: 'http://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=' + KEY },
    { webhookUrl: 'https://evil.example/cgi-bin/webhook/send?key=' + KEY },
    { webhookUrl: 'https://qyapi.weixin.qq.com/other?key=' + KEY },
    { webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send' },
    { webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=YOUR_KEY_PLACEHOLDER' },
    { webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=<real-key>' },
    { webhookKey: 'has space!' },
    { webhookKey: 'CHANGEME' },
    { webhookKey: 'xxx-test-key' },
    { webhookKey: 'REPLACE_ME' },
    { webhookKey: 'TODO123' },
    { webhookKey: '<key>' },
  ];
  for (const options of bad) {
    assert.throws(() => resolveWebhookConfig({ options, env: CLEAN_ENV }), NotifyError,
      JSON.stringify(options));
  }
  assert.equal(buildWebhookUrl({ webhookKey: KEY }), URL_WITH_KEY);
  assert.throws(() => buildWebhookUrl({}), NotifyError);
});

test('parseWebhookUrl / resolveWebhookConfig / buildWebhookUrl: 拒绝端口与 userinfo，去除额外 query/片段', () => {
  const badUrls = [
    `${WECOM_WEBHOOK_BASE}:8443?key=${KEY}`,
    `https://user:pass@qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${KEY}`,
    `https://:pass@qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${KEY}`,
  ];
  for (const webhookUrl of badUrls) {
    assert.throws(() => parseWebhookUrl(webhookUrl), NotifyError, webhookUrl);
    assert.throws(() => resolveWebhookConfig({ options: { webhookUrl }, env: CLEAN_ENV }),
      NotifyError, webhookUrl);
    assert.throws(() => buildWebhookUrl({ webhookUrl }), NotifyError, webhookUrl);
  }

  const extra = `${WECOM_WEBHOOK_BASE}?key=${KEY}&debug=1&token=LEAK#frag`;
  assert.equal(parseWebhookUrl(extra), KEY);
  assert.equal(buildWebhookUrl({ webhookUrl: extra }), URL_WITH_KEY);
  const cfg = resolveWebhookConfig({ options: { webhookUrl: extra }, env: CLEAN_ENV });
  assert.equal(cfg.webhookKey, KEY);
  assert.equal(cfg.webhookUrl, URL_WITH_KEY);
  assert.equal(cfg.webhookUrl.includes('debug'), false);
  assert.equal(cfg.webhookUrl.includes('LEAK'), false);
  assert.equal(cfg.webhookUrl.includes('frag'), false);
});

test('resolveWebhookConfig: 数字/布尔解析（1/true/yes/on、0/false/no/off）、strict 与非法值', () => {
  const cfg = resolveWebhookConfig({
    options: {
      webhookKey: KEY,
      maxRetries: '3',
      retryDelayMs: '250',
      timeoutMs: '5000',
      maxImageBytes: '1024',
      quality: '60',
      includeCaption: 'YES',
      skipInitialBlank: 'on',
      failOpen: '0',
    },
    env: CLEAN_ENV,
  });
  assert.equal(cfg.maxRetries, 3);
  assert.equal(cfg.retryDelayMs, 250);
  assert.equal(cfg.timeoutMs, 5000);
  assert.equal(cfg.maxImageBytes, 1024);
  assert.equal(cfg.quality, 60);
  assert.equal(cfg.includeCaption, true);
  assert.equal(cfg.skipInitialBlank, true);
  assert.equal(cfg.failOpen, false);

  const strictCfg = resolveWebhookConfig({
    options: { webhookKey: KEY, strict: 'true' },
    env: CLEAN_ENV,
  });
  assert.equal(strictCfg.strict, true);
  assert.equal(strictCfg.failOpen, false);

  for (const bad of [
    { maxRetries: -1 }, { quality: 'abc' }, { timeoutMs: Infinity },
    { includeCaption: 'maybe' }, { failOpen: 'nope' },
  ]) {
    assert.throws(() => resolveWebhookConfig({
      options: { webhookKey: KEY, ...bad }, env: CLEAN_ENV,
    }), NotifyError, JSON.stringify(bad));
  }
});

test('sendText / sendImage payload: msgtype、纯 base64、md5 与解码字节一致、data URL 归一化', async () => {
  const calls = [];
  const config = resolveWebhookConfig({ options: { webhookKey: KEY }, env: CLEAN_ENV });
  const notifier = createWeComNotifier({ config, fetchImpl: okFetch(calls) });

  await notifier.sendText('hello world');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, URL_WITH_KEY);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(calls[0].payload, { msgtype: 'text', text: { content: 'hello world' } });
  assert.ok(calls[0].init.signal, 'AbortSignal.timeout 应注入');

  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x11, 0x22, 0x33]);
  const digest = createHash('md5').update(bytes).digest('hex');
  await notifier.sendImage({ buffer: bytes });
  assert.deepEqual(calls[1].payload, {
    msgtype: 'image',
    image: { base64: bytes.toString('base64'), md5: digest },
  });
  assert.equal(Buffer.from(calls[1].payload.image.base64, 'base64').equals(bytes), true);
  assert.equal(calls[1].payload.image.base64.startsWith('data:'), false);

  const dataUrl = `data:image/jpeg;base64,${bytes.toString('base64')}`;
  await notifier.sendImage({ base64: dataUrl, md5: digest });
  assert.deepEqual(calls[2].payload.image, { base64: bytes.toString('base64'), md5: digest });

  await assert.rejects(() => notifier.sendImage({ base64: dataUrl, md5: '0'.repeat(32) }), NotifyError);
});

test('超时重试：errcode=45009 / 429 / 5xx / 网络异常按 maxRetries 与线性退避重试；非重试错误立即失败', async () => {
  const config = resolveWebhookConfig({
    options: { webhookKey: KEY, maxRetries: 2, retryDelayMs: 100 },
    env: CLEAN_ENV,
  });

  const cases = [
    {
      name: '45009',
      responses: [
        { ok: true, status: 200, json: async () => ({ errcode: 45009, errmsg: 'rate limit' }) },
        { ok: true, status: 200, json: async () => ({ errcode: 0 }) },
      ],
      expectedCalls: 2,
      sleeps: [100],
    },
    {
      name: '429 + 503',
      responses: [
        { ok: false, status: 429, json: async () => ({ errcode: 0 }) },
        { ok: false, status: 503, json: async () => ({ errcode: 0 }) },
        { ok: true, status: 200, json: async () => ({ errcode: 0 }) },
      ],
      expectedCalls: 3,
      sleeps: [100, 200],
    },
    {
      name: 'network error exhausted',
      responses: [() => { throw new Error('ECONNRESET'); }, () => { throw new Error('ECONNRESET'); }, () => { throw new Error('ECONNRESET'); }],
      expectedCalls: 3,
      sleeps: [100, 200],
      rejects: true,
    },
    {
      name: 'non-retryable 40013',
      responses: [{ ok: true, status: 200, json: async () => ({ errcode: 40013, errmsg: 'invalid key' }) }],
      expectedCalls: 1,
      sleeps: [],
      rejects: true,
      errcode: 40013,
    },
  ];

  for (const c of cases) {
    let count = 0;
    const sleeps = [];
    const fetchImpl = async () => {
      const item = c.responses[count++];
      return typeof item === 'function' ? item() : item;
    };
    const notifier = createWeComNotifier({
      config, fetchImpl, sleepImpl: async (ms) => sleeps.push(ms), logger: { warn() {} },
    });
    if (c.rejects) {
      await assert.rejects(() => notifier.sendText('x'), (err) => {
        assert.ok(err instanceof NotifyError, c.name);
        if (c.errcode !== undefined) assert.equal(err.errcode, c.errcode);
        return true;
      }, c.name);
    } else {
      const data = await notifier.sendText('x');
      assert.equal(data.errcode, 0, c.name);
    }
    assert.equal(count, c.expectedCalls, c.name);
    assert.deepEqual(sleeps, c.sleeps, c.name);
  }
});

test('超 maxImageBytes 拒绝；includeCaption 先发文本再发图片', async () => {
  const calls = [];
  const config = resolveWebhookConfig({
    options: { webhookKey: KEY, maxImageBytes: 16, includeCaption: true },
    env: CLEAN_ENV,
  });
  const warnings = [];
  const notifier = createWeComNotifier({
    config, fetchImpl: okFetch(calls), logger: { warn: (m) => warnings.push(m) },
  });
  const big = Buffer.alloc(32, 1);
  await assert.rejects(() => notifier.sendImage({ buffer: big }), (err) =>
    err instanceof NotifyError && /超过大小上限/.test(err.message));
  assert.equal(calls.length, 0);

  await assert.rejects(() => notifier.sendStepScreenshot({ buffer: big, caption: 'cap' }), NotifyError);
  assert.equal(calls.length, 1, 'caption 文本仍可发送，图片超限被拒绝');
  assert.equal(calls[0].payload.msgtype, 'text');

  calls.length = 0;
  await notifier.sendStepScreenshot({ buffer: Buffer.from('abc'), caption: 'cap' });
  assert.deepEqual(calls.map((c) => c.payload.msgtype), ['text', 'image']);
});

test('脱敏：错误与日志不含 key、完整 URL、长 base64 与 cookie', async () => {
  const config = resolveWebhookConfig({ options: { webhookKey: KEY }, env: CLEAN_ENV });
  const b64 = Buffer.from('supersecret-image-bytes-padding-1234567890').toString('base64');
  const raw = `failed ${URL_WITH_KEY} key=${KEY} cookie: sid=SECRET123 token=ABCDEF password=hunter2 ${b64}`;
  const clean = redactWebhook(raw, config);
  for (const secret of [KEY, 'SECRET123', 'ABCDEF', 'hunter2', b64, 'qyapi.weixin.qq.com']) {
    assert.equal(clean.includes(secret), false, `泄漏: ${secret}`);
  }
  assert.match(clean, /<REDACTED/);

  const warnings = [];
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ errcode: 40013, errmsg: `bad ${URL_WITH_KEY} ${b64}` }) });
  const notifier = createWeComNotifier({
    config, fetchImpl, logger: { warn: (m) => warnings.push(m) },
  });
  await assert.rejects(() => notifier.sendText(`Bearer ${KEY}`), (err) => {
    const text = JSON.stringify({ message: err.message });
    return err instanceof NotifyError && !text.includes(KEY) && !text.includes(b64);
  });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].includes(KEY), false);
  assert.equal(warnings[0].includes(b64), false);
});
