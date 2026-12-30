/**
 * antd 自定义下拉快照识别与 author-session 录制期新动作行为。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectInteractiveElements, buildSnapshot,
} from '../src/snapshot.js';
import { runCommand } from '../.opencode/skills/web-pipeline-author/scripts/author-session.mjs';
import { TextMismatchError, AmbiguousTargetError } from '../src/errors.js';

/** 在注入的伪 document/window 上运行 collectInteractiveElements 的浏览器端函数。 */
function collectWithFakeDom(nodes, byId = {}, byTestId = {}) {
  const fn = new Function('document', 'window',
    `return (${collectInteractiveElements.toString()})()`);
  const document = {
    querySelectorAll(sel) {
      if (sel.startsWith('label[for]')) return [];
      if (sel.startsWith('#')) {
        const id = sel.slice(1).replace(/\\/g, '');
        return byId[id] ? [byId[id]] : [];
      }
      const tid = /^\[data-testid="([^"]+)"\]$/.exec(sel);
      if (tid) return byTestId[tid[1]] ? [byTestId[tid[1]]] : [];
      return nodes;
    },
  };
  const window = { getComputedStyle: () => ({ visibility: 'visible', display: 'block' }) };
  return fn(document, window);
}

function fakeEl({
  tagName = 'div', id = '', innerText = '', attrs = {},
  antRoot = null, isAntRoot = false, placeholderText = '',
  role = '', options = [],
} = {}) {
  const e = {
    tagName: tagName.toUpperCase(),
    id,
    innerText,
    textContent: innerText,
    value: '',
    checked: false,
    disabled: false,
    options,
    getAttribute: (k) => (Object.hasOwn(attrs, k) ? attrs[k] : null),
    hasAttribute: (k) => Object.hasOwn(attrs, k),
    getClientRects: () => [{}],
    closest: (sel) => (sel === '.ant-select' ? antRoot : null),
    matches: (sel) => (sel === '.ant-select' ? isAntRoot : false),
    querySelector: (sel) => {
      if (sel === '.ant-select-selection-placeholder' && placeholderText) {
        return { innerText: placeholderText, textContent: placeholderText };
      }
      return null;
    },
  };
  if (role) attrs.role = role;
  return e;
}

function antdRoot({ id = '', placeholder, testid = '' }) {
  const attrs = testid ? { 'data-testid': testid } : {};
  const root = fakeEl({
    tagName: 'div', id, attrs, isAntRoot: true, placeholderText: placeholder,
  });
  root.antRoot = root;
  const input = fakeEl({ tagName: 'input', attrs: { role: 'combobox' }, antRoot: root });
  return { root, input };
}

test('collectInteractiveElements + buildSnapshot：antd combobox → select_custom 唯一静态锚点', () => {
  const a = antdRoot({ id: 'project-select', placeholder: '请选择项目' });
  const b = antdRoot({ placeholder: '请先选择项目' });
  const raw = collectWithFakeDom([a.root, a.input, b.root, b.input], { 'project-select': a.root });
  assert.equal(raw.length, 2, '内嵌 input 不应重复产出');
  assert.deepEqual(raw.map((r) => r.antPlaceholder), ['请选择项目', '请先选择项目']);
  assert.equal(raw[0].customSelectRootCss, '#project-select');
  assert.equal(raw[1].customSelectRootCss,
    '.ant-select:has(.ant-select-selection-placeholder:text-is("请先选择项目"))');

  const snap = buildSnapshot(raw, { url: 'https://example.test/' });
  assert.equal(snap.errors.length, 0);
  assert.deepEqual(snap.elements.map((e) => e.suggestedAction), ['select_custom', 'select_custom']);
  assert.deepEqual(snap.elements.map((e) => e.needsInput), [['value'], ['value']]);
  assert.deepEqual(snap.elements.map((e) => e.suggestedTextAnchor), ['请选择项目', '请先选择项目']);
  assert.deepEqual(snap.elements[0].suggestedTarget, { css: '#project-select' });
  assert.deepEqual(snap.elements[1].suggestedTarget, {
    css: '.ant-select:has(.ant-select-selection-placeholder:text-is("请先选择项目"))',
  });
  for (const e of snap.elements) {
    assert.equal(e.requiresDisambiguation, false);
    assert.equal(e.suggestedStep.value, '');
    assert.equal(e.suggestedStep.action, 'select_custom');
    assert.equal(e.suggestedStep.text, e.suggestedTextAnchor);
  }
});

test('collectInteractiveElements + buildSnapshot：data-testid 优先于 :text-is()；同锚点重复仍报 E_AMBIGUOUS_TARGET', () => {
  const a = antdRoot({ testid: 'cluster-select', placeholder: '请选择集群' });
  const b = antdRoot({ placeholder: '请选择区' });
  const raw = collectWithFakeDom([a.root, a.input, b.root, b.input], {}, { 'cluster-select': a.root });
  assert.equal(raw[0].customSelectRootCss, '[data-testid="cluster-select"]');
  assert.match(raw[1].customSelectRootCss, /:text-is\("请选择区"\)/);

  const dup1 = antdRoot({ placeholder: '请选择项目' });
  const dup2 = antdRoot({ placeholder: '请选择项目' });
  const dupRaw = collectWithFakeDom([dup1.root, dup1.input, dup2.root, dup2.input], {});
  const snap = buildSnapshot(dupRaw);
  assert.equal(snap.errors.length, 1);
  assert.equal(snap.errors[0].rule, 'E_AMBIGUOUS_TARGET');
  assert.equal(snap.errors[0].code, 11);
  assert.ok(snap.elements.every((e) => e.requiresDisambiguation && e.suggestedStep === null));
});

function makeAuthorHarness({ dropdownItems = ['项目A', '项目B'] } = {}) {
  const state = { calls: [], counts: {}, url: 'https://app.test/' };
  const locator = (name) => ({
    count: async () => state.counts[name] ?? 1,
    first() { return this; },
    nth() { return this; },
    locator: (css) => locator(`${name}>${css}`),
    click: async () => state.calls.push(`click:${name}`),
    fill: async (v) => state.calls.push(`fill:${name}:${v}`),
    selectOption: async (v) => state.calls.push(`select:${name}:${v.join(',')}`),
    async allInnerTexts() { return dropdownItems.slice(); },
    async waitFor() {},
  });
  const page = {
    goto: async (u) => { state.url = u; state.calls.push(`goto:${u}`); },
    url: () => state.url,
    title: async () => 'T',
    evaluate: async () => [],
    screenshot: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    waitForLoadState: async () => {},
    getByRole: (r, o) => locator(`role:${r}:${o?.name ?? ''}`),
    getByLabel: (l) => locator(`label:${l}`),
    getByText: (t) => locator(`text:${t}`),
    getByPlaceholder: (p) => locator(`placeholder:${p}`),
    getByTestId: (t) => locator(`testid:${t}`),
    locator: (css) => locator(`css:${css}`),
    keyboard: { press: async () => {} },
  };
  const deps = {
    launchImpl: async () => ({ pages: async () => [page], close: async () => {} }),
    sleepImpl: async () => {},
    waitTimeout: 0,
    sessionPath: join(mkdtempSync(join(tmpdir(), 'author-ext-')), 'session.json'),
    env: {},
    logger: { warn() {} },
  };
  return { state, deps };
}

test('author-session perform：select_custom 与运行时共用 selectCustomOption；0/多命中按 10/11 拒绝', async () => {
  const { state, deps } = makeAuthorHarness();
  await runCommand('open', ['https://app.test/'], deps);
  state.calls.length = 0;

  const step = {
    id: 'pick_project', action: 'select_custom',
    target: { css: '#project-select' }, text: '请选择项目', value: '项目B',
  };
  const out = await runCommand('perform', [JSON.stringify(step), '--confirm-danger'], deps);
  assert.equal(out.step.action, 'select_custom');
  assert.ok(state.calls.includes('click:css:#project-select'));
  assert.ok(state.calls.includes(
    'click:css:.ant-select-dropdown:not(.ant-select-dropdown-hidden)>.ant-select-item-option',
  ), JSON.stringify(state.calls));

  await assert.rejects(
    () => runCommand('perform', [
      JSON.stringify({ ...step, value: '不存在' }), '--confirm-danger',
    ], deps),
    (err) => err instanceof TextMismatchError && err.code === 10,
  );

  const many = makeAuthorHarness({ dropdownItems: ['项目B', '项目B'] });
  await runCommand('open', ['https://app.test/'], many.deps);
  await assert.rejects(
    () => runCommand('perform', [JSON.stringify(step), '--confirm-danger'], many.deps),
    (err) => err instanceof AmbiguousTargetError && err.code === 11,
  );
});

test('author-session perform：check_by_values 在录制期拒绝（CompileError 2），不触发任何写操作', async () => {
  const { state, deps } = makeAuthorHarness();
  await runCommand('open', ['https://app.test/'], deps);
  state.calls.length = 0;
  const step = {
    id: 'check_files', action: 'check_by_values',
    target: { css: '.ant-modal-title' }, text: '选择历史文件',
    match: {
      row: { css: '.ant-modal tbody tr' },
      value_header: 'MD5',
      header_css: '.ant-modal th',
      checkbox_css: 'input.ant-checkbox-input',
    },
    match_values: ['${md5s}'],
  };
  await assert.rejects(
    () => runCommand('perform', [JSON.stringify(step), '--confirm-danger'], deps),
    (err) => err.code === 2 && /check_by_values/.test(err.message),
  );
  assert.equal(state.calls.length, 0);
});
