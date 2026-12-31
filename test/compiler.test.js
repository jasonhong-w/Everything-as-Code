import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  compileYaml,
  stableStringify,
  planChecksum,
  assertPlanIntegrity,
  resolveStep,
} from '../src/compiler.js';
import { CompileError } from '../src/errors.js';

const VALID = `
version: 1
name: 登录示例
config:
  backend: auto
  ai_review: auto
  fail_open: false
  session: pipeline
steps:
  - id: open_page
    action: open
    url: "file:///tmp/site.html"
  - id: fill_email
    action: fill
    target: { label: "邮箱" }
    text: "邮箱"
    value: "user@example.com"
  - id: click_login
    action: click
    target: { role: button, name: "登录", exact: true }
    text: "登录"
`;

test('合法 YAML -> plan 结构 + checksum 稳定', () => {
  const p1 = compileYaml(VALID, { source: 'a.yaml' });
  const p2 = compileYaml(VALID, { source: 'a.yaml' });
  assert.equal(p1.version, 1);
  assert.equal(p1.source, 'a.yaml');
  assert.deepEqual(p1.config, { backend: 'auto', ai_review: 'auto', fail_open: false, session: 'pipeline' });
  assert.equal(p1.steps.length, 3);
  assert.deepEqual(p1.steps.map((s) => s.seq), [0, 1, 2]);
  assert.equal(p1.steps[0].action, 'open');
  assert.equal(p1.steps[1].target.label, '邮箱');
  assert.equal(p1.steps[1].text, '邮箱');
  assert.match(p1.checksum, /^[0-9a-f]{64}$/);
  assert.equal(p1.checksum, p2.checksum);
  assert.equal(stableStringify(p1), stableStringify(p2));
  assert.equal(planChecksum(p1), p1.checksum);
  assert.equal(assertPlanIntegrity(p1), true);
});

test('字符串简写 target 被解析为结构化对象', () => {
  const yaml = `
version: 1
name: 简写
steps:
  - { id: o, action: open, url: "file:///tmp/x.html" }
  - { id: c, action: click, target: 'role=button[name="登录"][exact]', text: "登录" }
`;
  const plan = compileYaml(yaml);
  assert.deepEqual(plan.steps[1].target, { role: 'button', name: '登录', exact: true });

  const yaml2 = yaml.replace('role=button[name="登录"][exact]', 'label="邮箱"');
  assert.deepEqual(compileYaml(yaml2).steps[1].target, { label: '邮箱' });
});

test('goto 别名归一化为 open', () => {
  const yaml = VALID.replace('action: open', 'action: goto');
  assert.equal(compileYaml(yaml).steps[0].action, 'open');
});

test('缺少 text / 未知 action / 未知字段 / 重复 id 均报 CompileError', () => {
  const noText = VALID.replace('    text: "邮箱"\n', '');
  assert.throws(() => compileYaml(noText), CompileError);

  const badAction = VALID.replace('action: click', 'action: drag');
  assert.throws(() => compileYaml(badAction), CompileError);

  const unknownTop = `${VALID}\nextra_field: 1`;
  assert.throws(() => compileYaml(unknownTop), CompileError);

  const unknownStep = VALID.replace('    text: "邮箱"\n', '    text: "邮箱"\n    mystery: 1\n');
  assert.throws(() => compileYaml(unknownStep), CompileError);

  const dupId = VALID.replace('id: click_login', 'id: fill_email');
  assert.throws(() => compileYaml(dupId), CompileError);
});

test('未知 target 键 / 定位器不具体 / 导航步带 text 均报错', () => {
  const badTargetKey = VALID.replace('target: { label: "邮箱" }', 'target: { label: "邮箱", bogus: 1 }');
  assert.throws(() => compileYaml(badTargetKey), CompileError);

  const vague = VALID.replace('target: { role: button, name: "登录", exact: true }', 'target: { exact: true }');
  assert.throws(() => compileYaml(vague), CompileError);

  const navText = VALID.replace('    url: "file:///tmp/site.html"', '    url: "file:///tmp/site.html"\n    text: "x"');
  assert.throws(() => compileYaml(navText), CompileError);
});

test('assertPlanIntegrity 检测篡改', () => {
  const plan = compileYaml(VALID);
  const tampered = structuredClone(plan);
  tampered.steps[1].value = 'hacked';
  assert.throws(() => assertPlanIntegrity(tampered), CompileError);
});

const ANCHOR_FREE = `
version: 1
name: 无文字锚点示例
steps:
  - { id: open_page, action: open, url: "file:///tmp/site.html" }
  - { id: fill_item_name, action: fill, target: { css: 'input[name="list[0].name"]' }, anchor: none, value: "powerapp" }
`;

test('anchor: none 交互步编译通过，checksum 稳定；既有 text plan checksum 不变', () => {
  const p1 = compileYaml(ANCHOR_FREE);
  const p2 = compileYaml(ANCHOR_FREE);
  assert.equal(p1.steps[1].anchor, 'none');
  assert.equal('text' in p1.steps[1], false);
  assert.deepEqual(p1.steps[1].target, { css: 'input[name="list[0].name"]' });
  assert.equal(p1.checksum, p2.checksum);
  assert.equal(assertPlanIntegrity(p1), true);

  assert.equal(
    compileYaml(VALID).checksum,
    '81818955798b062a81ea7555b5f5196dbd356231be32b7dfb9209dad50282f8d',
  );
});

test('anchor 与 text 互斥、open 禁止 anchor、非法值与同时缺失均报 CompileError', () => {
  const both = ANCHOR_FREE.replace('anchor: none', 'anchor: none, text: "名字"');
  assert.throws(() => compileYaml(both), CompileError);

  const navAnchor = ANCHOR_FREE.replace(
    'url: "file:///tmp/site.html"', 'url: "file:///tmp/site.html", anchor: none',
  );
  assert.throws(() => compileYaml(navAnchor), CompileError);

  for (const val of ['null', '""', 'auto', 'true']) {
    const bad = ANCHOR_FREE.replace('anchor: none', `anchor: ${val}`);
    assert.throws(() => compileYaml(bad), CompileError, `anchor: ${val} 应被拒绝`);
  }

  const neither = ANCHOR_FREE.replace(', anchor: none', '');
  assert.throws(() => compileYaml(neither), CompileError);

  const interp = VALID.replace('text: "邮箱"', 'text: "${x}"');
  assert.throws(() => compileYaml(interp), CompileError);
});

test('anchor: none + value 变量插值编译通过，resolveStep 保留 anchor', () => {
  const yaml = `
version: 1
name: 变量插值
params:
  item:
    type: string
    required: true
steps:
  - { id: open_page, action: open, url: "file:///tmp/site.html" }
  - { id: fill_item_name, action: fill, target: { css: 'input[name="list[0].name"]' }, anchor: none, value: "\${item}" }
`;
  const plan = compileYaml(yaml);
  assert.equal(plan.steps[1].anchor, 'none');
  const resolved = resolveStep(plan.steps[1], { item: 'powerapp' });
  assert.equal(resolved.anchor, 'none');
  assert.equal(resolved.value, 'powerapp');
  assert.equal('text' in resolved, false);
});
