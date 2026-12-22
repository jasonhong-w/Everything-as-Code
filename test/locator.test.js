import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeTarget,
  parseTargetShorthand,
  normalizeText,
  toOpenCliSelector,
  toOpenCliFlags,
  toPlaywrightLocator,
  describeTarget,
  targetDimensionCount,
} from '../src/locator.js';

function fakePage() {
  const calls = [];
  const locator = {
    nth(n) { calls.push(['nth', n]); return this; },
  };
  const mk = (name) => (value, options) => {
    calls.push([name, value, options]);
    return locator;
  };
  return {
    calls,
    getByRole: mk('getByRole'),
    getByLabel: mk('getByLabel'),
    getByText: mk('getByText'),
    getByPlaceholder: mk('getByPlaceholder'),
    getByTestId: mk('getByTestId'),
    locator: mk('locator'),
  };
}

test('规范化结构化 target：键顺序 / 类型校验 / 维度检查', () => {
  const t = normalizeTarget({ exact: true, label: '邮箱', nth: 0 });
  assert.deepEqual(t, { label: '邮箱', exact: true, nth: 0 });
  assert.deepEqual(Object.keys(t), ['exact', 'label', 'nth']); // TARGET_KEYS 固定顺序
  assert.equal(targetDimensionCount(t), 1);
  assert.throws(() => normalizeTarget({ exact: true }), /至少需要/);
  assert.throws(() => normalizeTarget({ label: 'x', nth: -1 }), /nth/);
  assert.throws(() => normalizeTarget({ label: 'x', exact: 'yes' }), /exact/);
  assert.throws(() => normalizeTarget({ label: 'x', bogus: 1 }), /未知键/);
});

test('字符串简写解析', () => {
  assert.deepEqual(parseTargetShorthand('role=button[name="登录"][exact]'), {
    role: 'button', name: '登录', exact: true,
  });
  assert.deepEqual(parseTargetShorthand('label="邮箱"'), { label: '邮箱' });
  assert.deepEqual(parseTargetShorthand('text="登录"'), { text: '登录' });
  assert.deepEqual(normalizeTarget('placeholder="搜索"'), { placeholder: '搜索' });
});

test('normalizeText 折叠连续空白', () => {
  assert.equal(normalizeText('  登录\n\t按钮  '), '登录 按钮');
  assert.equal(normalizeText(null), '');
});

test('toOpenCliSelector / flags / 引号转义（官方文法）', () => {
  assert.equal(toOpenCliSelector({ role: 'button', name: '登录', exact: true }), 'role=button[name="登录"][exact]');
  assert.equal(toOpenCliSelector({ label: '邮箱' }), 'label="邮箱"');
  assert.equal(toOpenCliSelector({ label: '邮箱', exact: true }), 'label="邮箱"[exact]');
  assert.equal(toOpenCliSelector({ text: '登录', exact: true }), 'text="登录"[exact]');
  assert.equal(toOpenCliSelector({ role: 'button', name: 'He said "hi"' }), 'role=button[name="He said \\"hi\\""]');
  // placeholder / testid 不是 selector string
  assert.equal(toOpenCliSelector({ placeholder: '备注' }), '');
  assert.equal(toOpenCliSelector({ testid: 'ok' }), '');
  assert.equal(toOpenCliSelector({ css: '#login' }), '#login');

  assert.deepEqual(toOpenCliFlags({ role: 'button', name: '登录', exact: true, nth: 2 }), ['--nth', '2']);
  assert.deepEqual(toOpenCliFlags({ label: '邮箱', exact: true }), []); // exact 内嵌进 [exact]，无 --exact
  assert.deepEqual(toOpenCliFlags({ placeholder: '备注', exact: true, nth: 1 }), ['--placeholder', '备注', '--nth', '1']);
  assert.deepEqual(toOpenCliFlags({ testid: 'ok' }), ['--testid', 'ok']);
});

test('toPlaywrightLocator 分派到正确方法并支持 nth', () => {
  const page = fakePage();
  toPlaywrightLocator(page, normalizeTarget({ role: 'button', name: '登录', exact: true }));
  assert.deepEqual(page.calls[0], ['getByRole', 'button', { name: '登录', exact: true }]);

  toPlaywrightLocator(page, normalizeTarget({ label: '邮箱' }));
  assert.deepEqual(page.calls[1], ['getByLabel', '邮箱', {}]);

  toPlaywrightLocator(page, normalizeTarget({ text: '登录' }));
  assert.deepEqual(page.calls[2], ['getByText', '登录', {}]);

  toPlaywrightLocator(page, normalizeTarget({ placeholder: '备注' }));
  assert.deepEqual(page.calls[3], ['getByPlaceholder', '备注', {}]);

  toPlaywrightLocator(page, normalizeTarget({ testid: 'ok' }));
  assert.deepEqual(page.calls[4], ['getByTestId', 'ok', undefined]);

  toPlaywrightLocator(page, normalizeTarget({ css: '#login', nth: 2 }));
  assert.deepEqual(page.calls[5], ['locator', '#login', undefined]);
  assert.deepEqual(page.calls[6], ['nth', 2]);
});

test('describeTarget 人类可读', () => {
  assert.match(describeTarget({ role: 'button', name: '登录', exact: true }), /role=button/);
  assert.match(describeTarget({ label: '邮箱' }), /label="邮箱"/);
});
