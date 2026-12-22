import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../.opencode/skills/web-pipeline-author/scripts/author-session.mjs';
import { WECOM_WEBHOOK_BASE } from '../src/wecom.js';

const KEY = 'AuthorKey_abc123XYZ-987';
const IMAGE = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x00, 0x01, 0x02]);
const START_URL = 'https://app.test/login?key=SECRET_QUERY_VALUE';
const HOME_URL = 'https://app.test/home';

const BASE_ELEMENTS = [
  { tag: 'input', role: 'textbox', label: '用户名', innerText: '', placeholder: '', id: 'user', type: 'text' },
  { tag: 'button', role: 'button', name: '登录', innerText: '登录', id: 'login', css: '#login' },
];

function makeHarness({ elements = BASE_ELEMENTS, env = {}, webhook = true } = {}) {
  const state = {
    calls: [],
    warnings: [],
    launches: [],
    fetchCalls: [],
    counts: {},
    url: START_URL,
    elements,
    sessionFile: join(mkdtempSync(join(tmpdir(), 'author-session-')), 'session.json'),
  };
  const locator = (name) => ({
    count: async () => state.counts[name] ?? 1,
    first() { return this; },
    nth() { return this; },
    click: async () => {
      state.calls.push(`click:${name}`);
      state.url = HOME_URL;
    },
    fill: async (value) => {
      state.calls.push(`fill:${name}:${value}`);
    },
    pressSequentially: async (value) => state.calls.push(`type:${name}:${value}`),
    selectOption: async (values) => state.calls.push(`select:${name}:${values.join(',')}`),
    check: async () => state.calls.push(`check:${name}`),
    uncheck: async () => state.calls.push(`uncheck:${name}`),
    hover: async () => state.calls.push(`hover:${name}`),
  });
  const page = {
    goto: async (url) => { state.calls.push(`goto:${url}`); state.url = url; },
    url: () => state.url,
    title: async () => 'Mock Title',
    evaluate: async () => { state.calls.push('evaluate'); return state.elements; },
    screenshot: async (opts) => {
      state.calls.push(`screenshot:${opts?.type ?? 'png'}`);
      return IMAGE;
    },
    waitForLoadState: async () => { state.calls.push('waitForLoadState'); },
    getByRole: (role, opts) => locator(`role:${role}:${opts?.name ?? ''}`),
    getByLabel: (label) => locator(`label:${label}`),
    getByText: (text) => locator(`text:${text}`),
    getByPlaceholder: (p) => locator(`placeholder:${p}`),
    getByTestId: (t) => locator(`testid:${t}`),
    locator: (css) => locator(`css:${css}`),
    keyboard: { press: async (key) => state.calls.push(`press:${key}`) },
  };
  const context = {
    pages: async () => [page],
    close: async () => { state.calls.push('close'); },
  };
  const launchImpl = async ({ userDataDir, headless }) => {
    state.launches.push({ userDataDir, headless });
    return context;
  };
  const fetchImpl = webhook ? async (url, init) => {
    const payload = JSON.parse(init.body);
    state.fetchCalls.push({ url, init, payload });
    return { ok: true, status: 200, json: async () => ({ errcode: 0 }) };
  } : undefined;
  const deps = {
    launchImpl,
    fetchImpl,
    sleepImpl: async () => {},
    waitTimeout: 0,
    sessionPath: state.sessionFile,
    env: webhook ? { PIPELINE_WEBHOOK_KEY: KEY, ...env } : env,
    logger: { warn: (m) => state.warnings.push(m) },
  };
  return { state, deps };
}

test('open：产出 snapshot、可选截图推送，会话元数据不含凭据', async () => {
  const { state, deps } = makeHarness();
  const out = await runCommand('open', [START_URL, '--notify'], deps);
  assert.equal(out.url, 'https://app.test/login');
  assert.equal(out.screenshotSent, true);
  assert.equal(out.snapshot.version, 1);
  assert.equal(out.snapshot.elements.length, 2);
  assert.deepEqual(state.launches, [{ userDataDir: join(tmpdir(), 'action-pipeline-author-profile'), headless: false }]);
  assert.ok(state.calls.includes('evaluate'));

  const rawSession = readFileSync(state.sessionFile, 'utf8');
  const session = JSON.parse(rawSession);
  assert.equal(session.currentUrl, 'https://app.test/login');
  assert.ok(typeof session.userDataDir === 'string');
  for (const secret of [KEY, 'SECRET_QUERY_VALUE', 'cookie', WECOM_WEBHOOK_BASE]) {
    assert.equal(rawSession.includes(secret), false, `会话元数据泄漏: ${secret}`);
  }
  assert.equal(state.fetchCalls.length, 1);
  const img = state.fetchCalls[0].payload.image;
  assert.equal(state.fetchCalls[0].payload.msgtype, 'image');
  assert.equal(img.md5, createHash('md5').update(IMAGE).digest('hex'));
  assert.equal(Buffer.from(img.base64, 'base64').equals(IMAGE), true);
  assert.equal(JSON.stringify(state.fetchCalls.map((c) => c.payload)).includes(KEY), false);

  const headless = await runCommand('open', [START_URL, '--headless'], deps);
  assert.equal(headless.screenshotSent, false, '未带 --notify 不发送');
  assert.equal(state.launches[1].headless, true);
});

test('snapshot：只读（仅 goto/evaluate），绝不 perform/click；无凭据 fail-open', async () => {
  const { state, deps } = makeHarness({ webhook: false });
  await runCommand('open', [START_URL], deps);
  state.calls.length = 0;
  const out = await runCommand('snapshot', ['--notify'], deps);
  assert.equal(out.screenshotSent, false);
  assert.equal(out.snapshot.elements.length, 2);
  assert.ok(state.calls.includes('evaluate'));
  assert.equal(state.calls.some((c) => c.startsWith('click:') || c.startsWith('fill:') || c.startsWith('perform')), false);
  assert.equal(state.warnings.some((w) => /未配置企微 webhook/.test(w)), true);
  assert.equal(state.fetchCalls.length, 0);
});

test('perform：缺 --confirm-danger 一律拒绝(2)；非法 step 被拒', async () => {
  const { deps } = makeHarness();
  await runCommand('open', [START_URL], deps);
  const stepJson = JSON.stringify({ id: 'click_login', action: 'click', target: { role: 'button', name: '登录', exact: true }, text: '登录' });
  await assert.rejects(
    () => runCommand('perform', [stepJson], deps),
    (err) => err.code === 2 && /--confirm-danger/.test(err.message),
  );
  await assert.rejects(
    () => runCommand('perform', [JSON.stringify({ id: 'bad', action: 'eval', target: { text: 'x' }, text: 'x' }), '--confirm-danger'], deps),
    (err) => err.code === 2,
  );
});

test('perform：真实执行后推送操作后截图、保存新 URL 并返回新 snapshot', async () => {
  const { state, deps } = makeHarness();
  await runCommand('open', [START_URL], deps);
  state.calls.length = 0;
  state.fetchCalls.length = 0;
  const step = { id: 'click_login', action: 'click', target: { role: 'button', name: '登录', exact: true }, text: '登录' };
  const out = await runCommand('perform', [JSON.stringify(step), '--confirm-danger', '--notify'], deps);

  assert.equal(out.step.action, 'click');
  assert.equal(out.event.action, 'click');
  assert.equal(out.event.url, HOME_URL);
  assert.equal(out.snapshot.url, HOME_URL);
  assert.equal(out.screenshotSent, true);
  assert.ok(state.calls.includes('click:role:button:登录'));
  assert.ok(state.calls.indexOf('click:role:button:登录') < state.calls.indexOf('screenshot:jpeg'));
  assert.equal(state.fetchCalls.length, 1);
  assert.equal(state.fetchCalls[0].payload.msgtype, 'image');
  const sentPayload = JSON.stringify(state.fetchCalls.map((c) => c.payload));
  assert.equal(sentPayload.includes('SECRET_QUERY_VALUE'), false);
  assert.equal(sentPayload.includes(KEY), false);
  assert.equal(JSON.parse(readFileSync(state.sessionFile, 'utf8')).currentUrl, HOME_URL);
});

test('perform open 改 currentUrl；fill 与 press 在白名单内执行', async () => {
  const { state, deps } = makeHarness();
  await runCommand('open', [START_URL], deps);
  const r1 = await runCommand('perform', [
    JSON.stringify({ id: 'fill_user', action: 'fill', target: { label: '用户名' }, text: '用户名', value: 'alice' }),
    '--confirm-danger',
  ], deps);
  assert.equal(r1.screenshotSent, true, 'perform 操作后自动推送截图');
  assert.ok(state.calls.includes('fill:label:用户名:alice'));

  const r2 = await runCommand('perform', [
    JSON.stringify({ id: 'goto_home', action: 'open', url: HOME_URL }),
    '--confirm-danger',
  ], deps);
  assert.equal(r2.event.url, HOME_URL);
  assert.equal(JSON.parse(readFileSync(state.sessionFile, 'utf8')).currentUrl, HOME_URL);
});

test('歧义元素仍产出 E_AMBIGUOUS_TARGET 且不可直接 perform', async () => {
  const duplicate = [
    { tag: 'button', role: 'button', name: '重复', innerText: '重复', id: 'a1' },
    { tag: 'button', role: 'button', name: '重复', innerText: '重复', id: 'a2' },
  ];
  const { state, deps } = makeHarness({ elements: duplicate });
  const opened = await runCommand('open', [START_URL, '--notify'], deps);
  assert.ok(opened.snapshot.errors.some((e) => e.rule === 'E_AMBIGUOUS_TARGET'));
  assert.equal(opened.snapshot.elements.filter((e) => e.requiresDisambiguation).length, 2);
  assert.ok(opened.snapshot.elements.every((e) => e.suggestedStep === null));

  state.counts['role:button:重复'] = 2;
  const ambiguousStep = {
    id: 'click_dup',
    action: 'click',
    target: { role: 'button', name: '重复', exact: true },
    text: '重复',
  };
  await assert.rejects(
    () => runCommand('perform', [JSON.stringify(ambiguousStep), '--confirm-danger'], deps),
    (err) => err.code === 11 && err.rule === 'E_AMBIGUOUS_TARGET' && /E_AMBIGUOUS_TARGET/.test(err.message),
  );
  assert.equal(state.calls.some((c) => c.startsWith('click:')), false);
});

test('notify [caption] 脱敏 caption 并发送；close 删除 session 文件', async () => {
  const { state, deps } = makeHarness({ env: { PIPELINE_WEBHOOK_INCLUDE_CAPTION: '1' } });
  await runCommand('open', [START_URL], deps);
  state.fetchCalls.length = 0;
  const out = await runCommand('notify', [`key=${KEY} cookie=sid=SECRET123 hello`], deps);
  assert.equal(out.screenshotSent, true);
  assert.deepEqual(state.fetchCalls.map((c) => c.payload.msgtype), ['text', 'image']);
  const caption = state.fetchCalls[0].payload.text.content;
  assert.equal(caption.includes(KEY), false);
  assert.equal(caption.includes('SECRET123'), false);
  assert.match(caption, /<REDACTED/);

  assert.equal(existsSync(state.sessionFile), true);
  assert.deepEqual(await runCommand('close', [], deps), { closed: true });
  assert.equal(existsSync(state.sessionFile), false);
});

test('PIPELINE_WEBHOOK_CONFIG_PATH：仓库外 config 文件提供凭据，路径与凭据不泄漏', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'author-wecom-cfg-'));
  const file = join(dir, 'webhook.json');
  writeFileSync(file, JSON.stringify({ webhookUrl: `${WECOM_WEBHOOK_BASE}?key=${KEY}` }));
  const { state, deps } = makeHarness({ webhook: false });
  deps.env = { PIPELINE_WEBHOOK_CONFIG_PATH: file };
  deps.fetchImpl = async (url, init) => {
    state.fetchCalls.push({ url, init, payload: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ errcode: 0 }) };
  };

  const out = await runCommand('open', [START_URL, '--notify'], deps);
  assert.equal(out.screenshotSent, true);
  assert.equal(state.fetchCalls.length, 1);
  assert.equal(state.fetchCalls[0].url, `${WECOM_WEBHOOK_BASE}?key=${KEY}`);
  const rawSession = readFileSync(state.sessionFile, 'utf8');
  const dumped = JSON.stringify({ out, warnings: state.warnings, rawSession });
  for (const secret of [file, dir, KEY, 'webhook.json']) {
    assert.equal(dumped.includes(secret), false, `泄漏: ${secret}`);
  }

  // 路径无效时也不得把路径写进 stderr 告警
  deps.env = { PIPELINE_WEBHOOK_CONFIG_PATH: join(dir, 'missing.json') };
  const missing = await runCommand('snapshot', ['--notify'], deps);
  assert.equal(missing.screenshotSent, false);
  assert.equal(state.warnings.join(' ').includes(dir), false);
});
