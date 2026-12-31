import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  collectInteractiveElements,
  buildSnapshot,
  snapshotUrl,
  ALLOWED_SNAPSHOT_SCHEMES,
} from '../src/snapshot.js';
import { normalizeTarget } from '../src/locator.js';
import { stableStringify, compileYaml } from '../src/compiler.js';
import { DriverError } from '../src/errors.js';
import { main } from '../src/cli.js';

const here = dirname(fileURLToPath(import.meta.url));
const urlOf = (name) => pathToFileURL(resolve(here, 'fixtures', name)).href;

function raw(overrides = {}) {
  return {
    tag: 'input', role: 'textbox', name: '', label: '', rawLabelText: '',
    placeholder: '', innerText: '', testId: '', id: '', type: '', value: '',
    checked: false, disabled: false, options: [], css: '',
    ...overrides,
  };
}

function captureOutput(fn) {
  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => logs.push(args.join(' '));
  console.error = (...args) => logs.push(`[stderr] ${args.join(' ')}`);
  return Promise.resolve().then(fn).finally(() => {
    console.log = origLog;
    console.error = origErr;
  }).then(() => logs.join(''));
}

test('buildSnapshot: label -> exact label target, fill action, value input', () => {
  const snap = buildSnapshot([raw({
    tag: 'input', role: 'textbox', label: '邮箱', rawLabelText: '邮箱',
    name: '邮箱', id: 'email', css: '#email',
  })], { url: 'file:///tmp/site.html', pageTitle: 'T' });
  assert.equal(snap.version, 1);
  assert.equal(snap.url, 'file:///tmp/site.html');
  assert.equal(snap.pageTitle, 'T');
  assert.equal(snap.errors.length, 0);
  const e = snap.elements[0];
  assert.deepEqual(e.suggestedTarget, { label: '邮箱', exact: true });
  assert.equal(e.suggestedTextAnchor, '邮箱');
  assert.equal(e.suggestedAction, 'fill');
  assert.deepEqual(e.needsInput, ['value']);
  assert.equal(e.suggestedStepId, 'email');
  assert.deepEqual(e.suggestedStep, {
    id: 'email', action: 'fill', target: { label: '邮箱', exact: true }, text: '邮箱',
  });
  assert.equal(e.requiresDisambiguation, false);
});

test('buildSnapshot: placeholder, button, select, checkbox', () => {
  const snap = buildSnapshot([
    raw({ tag: 'input', role: 'textbox', placeholder: '备注', name: '备注', id: 'note' }),
    raw({ tag: 'button', role: 'button', innerText: '登录', name: '登录', id: 'login' }),
    raw({
      tag: 'select', role: 'combobox', label: '角色', rawLabelText: '角色',
      name: '角色', id: 'role', options: [
        { label: '普通用户', value: 'user' }, { label: '管理员', value: 'admin' },
      ],
    }),
    raw({ tag: 'input', role: 'checkbox', label: '同意协议', rawLabelText: '同意协议', name: '同意协议' }),
  ]);
  const [note, login, role, agree] = snap.elements;
  assert.deepEqual(note.suggestedTarget, { placeholder: '备注' });
  assert.equal(note.suggestedTextAnchor, '备注');
  assert.equal(note.suggestedAction, 'fill');

  assert.deepEqual(login.suggestedTarget, { role: 'button', name: '登录', exact: true });
  assert.equal(login.suggestedTextAnchor, '登录');
  assert.equal(login.suggestedAction, 'click');
  assert.deepEqual(login.needsInput, []);

  assert.deepEqual(role.suggestedTarget, { label: '角色', exact: true });
  assert.equal(role.suggestedAction, 'select');
  assert.deepEqual(role.needsInput, ['values']);
  assert.deepEqual(role.options, [
    { label: '普通用户', value: 'user' }, { label: '管理员', value: 'admin' },
  ]);

  assert.deepEqual(agree.suggestedTarget, { label: '同意协议', exact: true });
  assert.equal(agree.suggestedAction, 'check');
  for (const e of snap.elements) {
    assert.deepEqual(e.suggestedTarget, normalizeTarget(e.suggestedTarget));
    assert.match(e.suggestedStepId, /^[A-Za-z][A-Za-z0-9_]*$/);
    assert.equal(e.suggestedStep.text, e.suggestedTextAnchor);
  }
  assert.equal(new Set(snap.elements.map((e) => e.suggestedStepId)).size, 4);
});

test('buildSnapshot: no-anchor element is skipped, never emitted as a step', () => {
  const snap = buildSnapshot([
    raw({ tag: 'div', role: '', name: '', id: 'blank', css: '#blank' }),
    raw({ tag: 'button', role: 'button', name: '提交', innerText: '提交', id: 'submit' }),
  ]);
  assert.equal(snap.elements.length, 1);
  assert.deepEqual(snap.skipped, [{ index: 0, tag: 'div', reason: 'NO_TEXT_ANCHOR' }]);
  assert.ok(snap.warnings.some((w) => w.code === 'W_SKIPPED_NO_ANCHOR' && w.index === 0));
});

test('buildSnapshot: duplicate targets are REJECTED via E_AMBIGUOUS_TARGET, not auto-resolved', () => {
  const dup = raw({ tag: 'button', role: 'button', name: '登录', innerText: '登录' });
  const snap = buildSnapshot([dup, dup]);
  assert.equal(snap.elements.length, 2);
  assert.equal(snap.errors.length, 1);
  assert.equal(snap.errors[0].rule, 'E_AMBIGUOUS_TARGET');
  assert.equal(snap.errors[0].code, 11);
  assert.deepEqual(snap.errors[0].indices, [0, 1]);

  for (const [i, e] of snap.elements.entries()) {
    assert.equal(e.requiresDisambiguation, true);
    assert.equal(e.ambiguity.matchCount, 2);
    assert.equal(e.ambiguity.nth, i);
    assert.equal(e.ambiguity.resolved, false);
    assert.equal(e.suggestedTarget.nth, i);
    assert.equal(e.suggestedStep, null);
    assert.deepEqual(e.suggestedTarget, normalizeTarget(e.suggestedTarget));
    assert.notEqual(e.suggestedStepId, snap.elements[1 - i].suggestedStepId);
  }
  assert.equal(snap.warnings.filter((w) => w.code === 'W_AMBIGUOUS_TARGET').length, 2);
  assert.equal(stableStringify(buildSnapshot([dup, dup])), stableStringify(snap));
});

test('buildSnapshot: deterministic output and unique ASCII step ids', () => {
  const items = [
    raw({ tag: 'button', role: 'button', name: '登录', innerText: '登录', id: 'a' }),
    raw({ tag: 'button', role: 'button', name: '登录', innerText: '登录', id: 'b' }),
    raw({ tag: 'input', role: 'textbox', label: '邮箱', rawLabelText: '邮箱', name: '邮箱', id: 'email' }),
    raw({ tag: 'div', role: 'button', innerText: '提交', name: '提交', id: 'x-1' }),
    raw({ tag: 'div', role: 'button', innerText: '提交', name: '提交', id: 'x-2' }),
  ];
  const s1 = buildSnapshot(items, { url: 'file:///tmp/x.html' });
  const s2 = buildSnapshot(items, { url: 'file:///tmp/x.html' });
  assert.equal(stableStringify(s1), stableStringify(s2));
  const ids = s1.elements.map((e) => e.suggestedStepId);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every((id) => /^[A-Za-z][A-Za-z0-9_]*$/.test(id)));
  assert.ok(s1.elements.every((e) => e.requiresDisambiguation === (e.ambiguity !== null)));
});

test('snapshotUrl with fake page: only goto + evaluate, no perform/screenshot, browser untouched', async () => {
  const calls = [];
  const fakePage = {
    async goto(u) { calls.push(['goto', u]); },
    async evaluate(fn) {
      calls.push(['evaluate', typeof fn]);
      return [raw({ tag: 'button', role: 'button', name: '提交', innerText: '提交', id: 'submit' })];
    },
    perform() { calls.push(['perform']); },
    screenshot() { calls.push(['screenshot']); },
  };
  let browserClosed = false;
  const fakeBrowser = { async close() { browserClosed = true; } };

  const snap = await snapshotUrl('file:///tmp/site.html', { page: fakePage, browser: fakeBrowser });
  assert.deepEqual(calls, [['goto', 'file:///tmp/site.html'], ['evaluate', 'function']]);
  assert.equal(browserClosed, false);
  assert.equal(snap.elements.length, 1);
  assert.equal(snap.elements[0].suggestedTextAnchor, '提交');
  assert.deepEqual(ALLOWED_SNAPSHOT_SCHEMES, ['file', 'http', 'https']);
});

test('snapshotUrl: invalid scheme throws DriverError(code 1)', async () => {
  await assert.rejects(
    () => snapshotUrl('javascript:alert(1)'),
    (err) => err instanceof DriverError && err.code === 1,
  );
});

test('real chromium: site.html interactive elements enumerated with correct anchors', async () => {
  const snap = await snapshotUrl(urlOf('site.html'));
  const byAnchor = new Map(snap.elements.map((e) => [e.suggestedTextAnchor, e]));
  for (const anchor of ['邮箱', '密码', '角色', '同意协议', '备注', '提交', '登录']) {
    assert.ok(byAnchor.has(anchor), `missing ${anchor}`);
  }
  assert.equal(byAnchor.get('邮箱').suggestedTarget.label, '邮箱');
  assert.equal(byAnchor.get('邮箱').suggestedTextAnchor, '邮箱');
  assert.equal(byAnchor.get('邮箱').suggestedAction, 'fill');
  assert.deepEqual(byAnchor.get('备注').suggestedTarget, { placeholder: '备注' });
  assert.deepEqual(byAnchor.get('登录').suggestedTarget, { role: 'button', name: '登录', exact: true });
  assert.equal(byAnchor.get('角色').options.length, 2);
  assert.equal(byAnchor.get('角色').suggestedAction, 'select');
  assert.equal(snap.errors.length, 0);
  assert.ok(snap.elements.every((e) => !e.requiresDisambiguation));
});

test('real chromium: ambiguous.html -> E_AMBIGUOUS_TARGET rejection signal', async () => {
  const snap = await snapshotUrl(urlOf('ambiguous.html'));
  const logins = snap.elements.filter((e) => e.suggestedTextAnchor === '登录');
  assert.equal(logins.length, 2);
  assert.deepEqual(logins.map((e) => e.suggestedTarget.nth), [0, 1]);
  assert.ok(logins.every((e) => e.requiresDisambiguation === true
    && e.ambiguity.matchCount === 2
    && e.ambiguity.resolved === false
    && e.suggestedStep === null));
  assert.ok(snap.errors.some((e) => e.rule === 'E_AMBIGUOUS_TARGET' && e.code === 11));
  assert.ok(snap.warnings.some((w) => w.code === 'W_AMBIGUOUS_TARGET'));
});

test('main(["snapshot", ...]) prints JSON and returns exit code 0/1', async () => {
  const out = await captureOutput(() => main(['snapshot', urlOf('site.html'), '--json']));
  const snap = JSON.parse(out);
  assert.equal(snap.version, 1);
  assert.ok(snap.elements.length >= 7);
  assert.equal(await main(['snapshot', urlOf('site.html')]), 0);

  const errOut = await captureOutput(() => main(['snapshot', 'javascript:alert(1)']));
  assert.match(errOut, /DriverError/);
  assert.equal(await main(['snapshot', 'javascript:alert(1)']), 1);
});

test('buildSnapshot: anchor-less interactive element with css/testId -> anchor: none suggestedStep', () => {
  const snap = buildSnapshot([
    raw({ tag: 'input', role: 'textbox', name: '', id: 'username', css: '#username' }),
    raw({ tag: 'input', role: 'textbox', name: '', testId: 'list-0-name', id: 'other', css: '#other' }),
  ]);
  assert.equal(snap.elements.length, 2);
  assert.deepEqual(snap.skipped, []);
  assert.equal(snap.errors.length, 0);
  assert.equal(snap.warnings.some((w) => w.code === 'W_SKIPPED_NO_ANCHOR'), false);
  assert.equal(snap.warnings.filter((w) => w.code === 'W_NO_TEXT_ANCHOR').length, 2);
  assert.deepEqual(snap.warnings[0], {
    code: 'W_NO_TEXT_ANCHOR',
    message: snap.warnings[0].message,
    index: 0,
  });

  const [first, second] = snap.elements;
  assert.equal(first.suggestedTextAnchor, '');
  assert.equal(first.anchorFree, true);
  assert.equal(first.suggestedAction, 'fill');
  assert.equal(first.targetDescription, 'css=#username');
  assert.deepEqual(first.suggestedStep, {
    id: 'username', action: 'fill', target: { css: '#username' }, anchor: 'none',
  });
  assert.deepEqual(second.suggestedStep, {
    id: 'other', action: 'fill', target: { testid: 'list-0-name' }, anchor: 'none',
  });

  const yaml = `version: 1\nname: 建议步骤\nsteps:\n  - { id: open_page, action: open, url: "file:///tmp/site.html" }\n  - ${JSON.stringify({ ...first.suggestedStep, value: 'powerapp' })}\n`;
  const plan = compileYaml(yaml);
  assert.equal(plan.steps[1].anchor, 'none');
  assert.equal(plan.steps[1].text, undefined);
});

test('buildSnapshot: two anchor-less elements sharing a target require disambiguation', () => {
  const a = raw({ tag: 'input', role: 'textbox', name: '', testId: 'dup', id: 'a1', css: '#a1' });
  const b = raw({ tag: 'input', role: 'textbox', name: '', testId: 'dup', id: 'a2', css: '#a2' });
  const snap = buildSnapshot([a, b]);
  assert.equal(snap.elements.length, 2);
  assert.equal(snap.errors.length, 1);
  assert.equal(snap.errors[0].rule, 'E_AMBIGUOUS_TARGET');
  assert.deepEqual(snap.errors[0].indices, [0, 1]);
  for (const [i, e] of snap.elements.entries()) {
    assert.equal(e.requiresDisambiguation, true);
    assert.equal(e.suggestedStep, null);
    assert.equal(e.suggestedTarget.nth, i);
    assert.equal(e.suggestedTextAnchor, '');
    assert.equal(e.anchorFree, true);
  }
  assert.equal(snap.warnings.some((w) => w.code === 'W_NO_TEXT_ANCHOR'), false);
});

test('collectInteractiveElements is a self-contained browser function', () => {
  const src = collectInteractiveElements.toString();
  assert.ok(src.includes('document.querySelectorAll'));
  assert.ok(src.includes('getClientRects'));
  assert.ok(!src.includes('normalizeText('));
  assert.ok(!src.includes('describeTarget('));
});
