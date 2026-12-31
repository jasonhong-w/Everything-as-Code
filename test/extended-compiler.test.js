/**
 * 扩展动作（select_custom / check_by_values）的 schema / compiler / validate 单测。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  compileYaml,
  resolveStep,
  resolveMatchValues,
  normalizeMatch,
  normalizeDropdown,
  stableStringify,
  planChecksum,
  assertPlanIntegrity,
} from '../src/compiler.js';
import {
  STEP_FIELDS_BY_ACTION,
  MATCH_KEYS,
  DROPDOWN_KEYS,
  DEFAULT_ANTD_DROPDOWN,
  STEP_KEYS,
  ACTIONS,
  VALUE_ACTIONS,
} from '../src/schema.js';
import {
  validateYaml,
  validatePlanObject,
  formatReport,
  VALIDATE_RULES,
} from '../src/validate.js';
import { CompileError, DriverError } from '../src/errors.js';

const MD5_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MD5_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const EXT_YAML = `
version: 1
name: 扩展动作参数化测试
config: { backend: playwright, ai_review: off }
params:
  project:
    type: string
    required: true
  md5s:
    type: array
    required: true
  label:
    type: string
    default: "L"
steps:
  - { id: open_page, action: open, url: "https://example.test/" }
  - id: select_project
    action: select_custom
    target: { css: ".ant-select:has(.ant-select-selection-placeholder:text-is(\\"请选择项目\\"))" }
    text: "请选择项目"
    value: "\${project}"
  - id: check_files
    action: check_by_values
    target: { css: ".ant-modal-title" }
    text: "选择历史文件"
    match:
      row: { css: ".ant-modal .ant-table-tbody tr.ant-table-row" }
      value_header: "MD5"
      header_css: ".ant-modal th"
      checkbox_css: "input.ant-checkbox-input"
      pick: "first"
      contains: false
      value_pattern: "^[0-9a-fA-F]{32}$"
    match_values: ["\${md5s}"]
  - id: check_all
    action: check_by_values
    target: { css: ".ant-modal-title" }
    text: "选择历史文件"
    match:
      row: { css: ".ant-modal .ant-table-tbody tr.ant-table-row" }
      value_header: "MD5"
      header_css: ".ant-modal th"
      checkbox_css: "input.ant-checkbox-input"
      pick: "all"
    match_values: ["\${md5s[0]}"]
`;

test('schema 常量与固定键序白名单', () => {
  assert.ok(ACTIONS.includes('select_custom'));
  assert.ok(ACTIONS.includes('check_by_values'));
  assert.ok(VALUE_ACTIONS.includes('select_custom'));
  for (const key of ['match', 'match_values', 'dropdown', 'anchor']) assert.ok(STEP_KEYS.includes(key));
  assert.deepEqual(Object.keys(DEFAULT_ANTD_DROPDOWN), [...DROPDOWN_KEYS]);
  assert.deepEqual(MATCH_KEYS, [
    'row', 'value_header', 'header_css', 'checkbox_css', 'pick', 'contains', 'value_pattern',
  ]);
  assert.deepEqual(STEP_FIELDS_BY_ACTION.open, ['url']);
  assert.deepEqual(STEP_FIELDS_BY_ACTION.select_custom, ['target', 'text', 'anchor', 'value', 'dropdown']);
  assert.deepEqual(STEP_FIELDS_BY_ACTION.check_by_values, ['target', 'text', 'anchor', 'match', 'match_values']);
});

test('STEP_FIELDS_BY_ACTION 拒绝错配字段（编译期 CompileError 2）', () => {
  const cases = [
    EXT_YAML.replace('    text: "请选择项目"\n', '    text: "请选择项目"\n    match_values: ["x"]\n'),
    EXT_YAML.replace('    value: "${project}"\n', '    value: "${project}"\n    values: ["x"]\n'),
    EXT_YAML.replace('    text: "请选择项目"\n', '    text: "请选择项目"\n    dropdown: { container_css: ".d", item_css: ".i" }\n')
      .replace('action: select_custom', 'action: click'),
    EXT_YAML.replace('    match_values: ["${md5s}"]\n', '    match_values: ["${md5s}"]\n    value: "x"\n'),
    EXT_YAML.replace('    match_values: ["${md5s}"]\n', '    match_values: ["${md5s}"]\n    dropdown: { container_css: ".d", item_css: ".i" }\n'),
    EXT_YAML.replace('url: "https://example.test/"', 'url: "https://example.test/", match: {}\n    '),
    EXT_YAML.replace('    text: "请选择项目"\n', '    text: "请选择项目"\n    key: "Enter"\n'),
  ];
  for (const yaml of cases) {
    assert.throws(() => compileYaml(yaml), (err) => err instanceof CompileError && err.code === 2, yaml);
  }
});

test('normalizeMatch / normalizeDropdown 规范化与固定键序、静态字段禁 ${}', () => {
  const m = normalizeMatch({
    value_pattern: '^[0-9a-fA-F]{32}$',
    checkbox_css: 'input.ant-checkbox-input',
    header_css: '.ant-modal th',
    value_header: 'MD5',
    pick: 'first',
    row: { css: '.ant-modal tr', exact: true },
  });
  assert.deepEqual(Object.keys(m), [
    'row', 'value_header', 'header_css', 'checkbox_css', 'pick', 'contains', 'value_pattern',
  ]);
  assert.equal(m.contains, false);
  assert.deepEqual(m.row, { css: '.ant-modal tr', exact: true });

  const d = normalizeDropdown({ item_css: '.item', container_css: '.box' });
  assert.deepEqual(Object.keys(d), ['container_css', 'item_css']);
  assert.deepEqual(d, { container_css: '.box', item_css: '.item' });
  assert.deepEqual(normalizeDropdown(DEFAULT_ANTD_DROPDOWN), DEFAULT_ANTD_DROPDOWN);

  for (const raw of [
    { ...m, value_header: '${col}' },
    { ...m, header_css: '.${tbl} th' },
    { ...m, row: { css: '.${row}' } },
    { ...m, value_pattern: '[' },
    { ...m, pick: 'middle' },
    { ...m, contains: 'yes' },
    { ...m, extra: 1 },
    { ...m, row: { exact: true } },
  ]) {
    assert.throws(() => normalizeMatch(raw), (err) => err instanceof CompileError
      && err.details?.rule === 'E_MATCH_INVALID');
  }
  assert.throws(() => normalizeDropdown({ container_css: '.a', item_css: '.b', extra: 1 }), CompileError);
  assert.throws(() => normalizeDropdown({ container_css: '.${a}', item_css: '.b' }), CompileError);
  for (const yaml of [
    EXT_YAML.replace('value_header: "MD5"', 'value_header: "${col}"'),
    EXT_YAML.replace('header_css: ".ant-modal th"', 'header_css: ".ant-${x} th"'),
    EXT_YAML.replace('    text: "请选择项目"\n', '    text: "${project}"\n'),
    EXT_YAML.replace('    target: { css: ".ant-select', '    target: { css: ".${x}.ant-select'),
  ]) {
    const rep = validateYaml(yaml);
    assert.equal(rep.ok, false, yaml);
    assert.ok(rep.errors.some((e) => e.rule === 'E_COMPILE' || e.rule === 'E_MATCH_INVALID'), formatReport(rep));
  }
});

test('resolveMatchValues 数组展开 / ${arr[i]} / 字面片段 / 未定义·越界·非数组 DriverError', () => {
  const vars = { md5s: [MD5_A, MD5_B], project: 'proj-a' };
  const out = resolveMatchValues([
    '${md5s}', '${md5s[1]}', 'prefix-${md5s[0]}-${md5s[1]}', 'literal',
  ], vars, { stepId: 'check_files', seq: 2 });
  assert.deepEqual(out, [MD5_A, MD5_B, MD5_B, `prefix-${MD5_A}-${MD5_B}`, 'literal']);
  assert.deepEqual(vars.md5s, [MD5_A, MD5_B]); // 不改原值

  const step = { id: 'check_files', seq: 2, match_values: ['${md5s}'] };
  const resolved = resolveStep(step, vars);
  assert.deepEqual(resolved.match_values, [MD5_A, MD5_B]);
  assert.deepEqual(step.match_values, ['${md5s}']); // 浅拷贝

  for (const [vals, v, re] of [
    [['${missing}'], vars, /变量未定义/],
    [['${md5s[9]}'], vars, /索引越界/],
    [['${project}'], vars, /变量不是数组/],
    [['x-${project}'], vars, /变量不是数组/],
    [['${project[0]}'], vars, /索引越界/],
  ]) {
    assert.throws(
      () => resolveMatchValues(vals, v, { stepId: 'check_files', seq: 2 }),
      (err) => err instanceof DriverError && err.code === 1 && err.stepId === 'check_files'
        && err.seq === 2 && re.test(err.message),
    );
  }
});

test('resolveStep 对 url/value/values 旧语义完全不变', () => {
  const step = {
    id: 'legacy', action: 'fill', text: '${ips}',
    url: 'https://x.test/${ips[1]}',
    value: '${ips}',
    values: ['${ips[0]}', '${tag}'],
  };
  const r = resolveStep(step, { ips: ['10.0.0.1', '10.0.0.2'], tag: 'T' });
  assert.equal(r.text, '${ips}');
  assert.equal(r.url, 'https://x.test/10.0.0.2');
  assert.equal(r.value, '10.0.0.1,10.0.0.2');
  assert.deepEqual(r.values, ['10.0.0.1', 'T']);
  assert.equal(resolveStep({ id: 'legacy', value: '${ips}' }, { ips: [] }).value, '');
});

test('参数化 YAML 编译通过；checksum 稳定且不含运行时 md5/项目名；${stringParam} 报 E_VAR_NOT_ARRAY', () => {
  const p1 = compileYaml(EXT_YAML);
  const p2 = compileYaml(EXT_YAML);
  assert.match(p1.checksum, /^[0-9a-f]{64}$/);
  assert.equal(p1.checksum, p2.checksum);
  assert.equal(planChecksum(p1), p1.checksum);
  assert.equal(assertPlanIntegrity(p1), true);
  assert.equal(stableStringify(p1), stableStringify(p2));
  assert.equal(p1.steps[1].value, '${project}');
  assert.deepEqual(p1.steps[2].match_values, ['${md5s}']);
  assert.deepEqual(p1.steps[2].match.contains, false);

  const planText = stableStringify(p1);
  for (const runtime of [MD5_A, MD5_B, '我的项目', 'prod-cluster']) {
    assert.equal(planText.includes(runtime), false);
  }
  const validateRep = validateYaml(EXT_YAML);
  assert.equal(validateRep.ok, true, formatReport(validateRep));
  assert.equal(validateRep.errors.length, 0);
  assert.equal(validatePlanObject(p1).ok, true, formatReport(validatePlanObject(p1)));

  const badArray = EXT_YAML.replace('match_values: ["${md5s}"]', 'match_values: ["${label}"]');
  assert.throws(() => compileYaml(badArray), (err) => err instanceof CompileError
    && err.code === 2 && err.details?.rule === 'E_VAR_NOT_ARRAY');
  const badRep = validateYaml(badArray);
  assert.equal(badRep.ok, false);
  const d = badRep.errors.find((e) => e.rule === 'E_VAR_NOT_ARRAY');
  assert.ok(d, formatReport(badRep));
  assert.equal(d.exitCode, 2);
  assert.equal(d.path, 'steps[2].match_values[0]');

  const captureArray = EXT_YAML
    .replace('  - id: check_files', '  - id: cap\n    action: capture\n    target: { text: "列表" }\n    text: "列表"\n    save: cap_ips\n  - id: check_files')
    .replace('match_values: ["${md5s}"]', 'match_values: ["${cap_ips}"]');
  assert.equal(validateYaml(captureArray).ok, true, formatReport(validateYaml(captureArray)));
});

test('新规则码；新动作静态锚点的 E_TEXT_ANCHOR_CONFLICT 与 count 门禁不变', () => {
  for (const code of [
    'E_MATCH_INVALID', 'E_VAR_NOT_ARRAY', 'W_MULTIPLE_MATCH_PICK', 'W_CHECK_ALL_MATCHES',
  ]) {
    assert.equal(typeof VALIDATE_RULES[code], 'string');
    assert.ok(VALIDATE_RULES[code].length > 0);
  }
  const labelConflict = validateYaml(EXT_YAML
    .replace('    target: { css: ".ant-select', '    target: { label: "请选择项目", css: ".ant-select')
    .replace('    text: "请选择项目"', '    text: "项目"'));
  assert.ok(labelConflict.errors.some((e) => e.rule === 'E_TEXT_ANCHOR_CONFLICT'
    && e.path === 'steps[1].text'));
  const placeholderConflict = validateYaml(EXT_YAML
    .replace('    target: { css: ".ant-select', '    target: { placeholder: "请选择项目", css: ".ant-select')
    .replace('    text: "请选择项目"', '    text: "项目"'));
  assert.ok(placeholderConflict.errors.some((e) => e.rule === 'E_TEXT_ANCHOR_CONFLICT'
    && e.path === 'steps[1].text'));
  // 静态锚点 text 与 target 含 ${} 仍报 E_COMPILE
  const textInterp = validateYaml(EXT_YAML.replace('    text: "请选择项目"', '    text: "${project}"'));
  assert.ok(textInterp.errors.some((e) => e.rule === 'E_COMPILE' && e.path === 'steps[1].text'));
  const targetInterp = validateYaml(EXT_YAML
    .replace('    target: { css: ".ant-select', '    target: { label: "${project}", css: ".ant-select'));
  assert.ok(targetInterp.errors.some((e) => e.rule === 'E_COMPILE'));
});

test('W_MULTIPLE_MATCH_PICK / W_CHECK_ALL_MATCHES / W_CSS_TARGET 与 E_PLAN_NORMALIZED round-trip', () => {
  const rep = validateYaml(EXT_YAML);
  const rules = rep.warnings.map((w) => w.rule);
  assert.ok(rules.includes('W_MULTIPLE_MATCH_PICK'));
  assert.ok(rules.includes('W_CHECK_ALL_MATCHES'));
  const cssPaths = rep.warnings.filter((w) => w.rule === 'W_CSS_TARGET').map((w) => w.path);
  for (const path of [
    'steps[1].target.css', 'steps[2].target.css', 'steps[2].match.row.css',
    'steps[2].match.header_css', 'steps[2].match.checkbox_css',
  ]) {
    assert.ok(cssPaths.includes(path), `missing W_CSS_TARGET: ${path}`);
  }
  for (const w of rep.warnings) {
    assert.equal(w.severity, 'warning');
    assert.equal(w.exitCode, 0);
  }

  const plan = compileYaml(EXT_YAML);
  const normalized = structuredClone(plan);
  normalized.checksum = planChecksum(normalized);
  assert.equal(validatePlanObject(normalized).ok, true, formatReport(validatePlanObject(normalized)));

  const drifted = structuredClone(plan);
  drifted.steps[2].match.row = 'css=.ant-modal .ant-table-tbody tr.ant-table-row';
  drifted.checksum = planChecksum(drifted);
  assert.ok(validatePlanObject(drifted).errors.some((d) => d.rule === 'E_PLAN_NORMALIZED'));

  const noPick = structuredClone(plan);
  delete noPick.steps[3].match.pick;
  noPick.checksum = planChecksum(noPick);
  assert.equal(validatePlanObject(noPick).ok, true, formatReport(validatePlanObject(noPick)));

  const extraMatchField = structuredClone(plan);
  extraMatchField.steps[2].match.extra = 1;
  extraMatchField.checksum = planChecksum(extraMatchField);
  assert.ok(validatePlanObject(extraMatchField).errors.some((d) => d.rule === 'E_PLAN_NORMALIZED'));
});
