import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { validateYaml, validatePlanObject, validateFile, formatReport, VALIDATE_RULES } from '../src/validate.js';
import { compileYaml, planChecksum } from '../src/compiler.js';
import { main } from '../src/cli.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

const BASE = `
version: 1
name: 校验示例
config:
  backend: playwright
  ai_review: off
steps:
  - id: open_page
    action: open
    url: "file:///tmp/site.html"
  - id: fill_email
    action: fill
    target: { label: "邮箱" }
    text: "邮箱"
    value: "a@b.com"
  - id: click_login
    action: click
    target: { role: button, name: "登录", exact: true }
    text: "登录"
`;

function captureOutput(fn) {
  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => logs.push(args.join(' '));
  console.error = (...args) => logs.push(`[stderr] ${args.join(' ')}`);
  return Promise.resolve().then(fn).finally(() => {
    console.log = origLog;
    console.error = origErr;
  }).then(() => logs.join('\n'));
}

test('VALIDATE_RULES covers all error and warning codes', () => {
  for (const code of [
    'E_COMPILE', 'E_YAML', 'E_IO', 'E_CHECKSUM', 'E_PLAN_NORMALIZED',
    'E_TEXT_ANCHOR_CONFLICT', 'E_EMPTY_TARGET_DIMENSION', 'E_URL_SCHEME',
    'E_EMPTY_STEPS', 'E_FIRST_STEP_NOT_OPEN',
    'W_ROLE_NAME_TEXT_DIFFERS', 'W_NTH_USED', 'W_CSS_TARGET',
    'W_INEFFECTIVE_EXACT', 'W_PRESS_TARGET_IGNORED', 'W_STEP_ID_STYLE',
    'W_NO_INTERACTIVE_STEPS', 'W_NO_TEXT_ANCHOR',
  ]) {
    assert.equal(typeof VALIDATE_RULES[code], 'string');
    assert.ok(VALIDATE_RULES[code].length > 0);
  }
});

test('valid examples -> ok:true, no errors, checksum present', () => {
  for (const name of ['login.yaml', 'form.yaml']) {
    const rep = validateFile(join(root, 'examples', name));
    assert.equal(rep.ok, true, formatReport(rep));
    assert.equal(rep.errors.length, 0);
    assert.equal(rep.kind, 'yaml');
    assert.match(rep.checksum, /^[0-9a-f]{64}$/);
    assert.ok(rep.steps > 1);
  }
  const rep = validateYaml(BASE, { source: 'base.yaml' });
  assert.equal(rep.ok, true);
  assert.equal(rep.source, 'base.yaml');
  assert.equal(rep.warnings.length, 0);
});

test('YAML syntax error -> E_YAML with code 2', () => {
  const rep = validateYaml('version: 1\nsteps: [unclosed\n');
  assert.equal(rep.ok, false);
  assert.equal(rep.errors.length, 1);
  assert.equal(rep.errors[0].rule, 'E_YAML');
  assert.equal(rep.errors[0].code, 2);
  assert.equal(rep.errors[0].exitCode, 2);
});

test('compile errors -> E_COMPILE with path/stepId/seq', () => {
  const unknownTop = validateYaml(`${BASE}\nextra_field: 1`);
  assert.equal(unknownTop.errors[0].rule, 'E_COMPILE');
  assert.equal(unknownTop.errors[0].path, 'extra_field');

  const badAction = validateYaml(BASE.replace('action: click', 'action: drag'));
  assert.equal(badAction.errors[0].rule, 'E_COMPILE');
  assert.equal(badAction.errors[0].stepId, 'click_login');

  const noText = validateYaml(BASE.replace('    text: "邮箱"\n', ''));
  assert.equal(noText.errors[0].rule, 'E_COMPILE');
  assert.equal(noText.errors[0].seq, 1);
  assert.match(noText.errors[0].path, /^steps\[1\]/);

  const dupId = validateYaml(BASE.replace('id: click_login', 'id: fill_email'));
  assert.equal(dupId.errors[0].rule, 'E_COMPILE');
  assert.equal(dupId.errors[0].stepId, 'fill_email');

  const vague = validateYaml(BASE.replace('target: { role: button, name: "登录", exact: true }', 'target: { exact: true }'));
  assert.equal(vague.errors[0].rule, 'E_COMPILE');
  assert.equal(vague.errors[0].seq, 2);
});

test('E_TEXT_ANCHOR_CONFLICT matches PlaywrightDriver.readText rule', () => {
  const labelMismatch = validateYaml(BASE.replace('    text: "邮箱"', '    text: "邮箱地址"'));
  assert.ok(labelMismatch.errors.some((d) => d.rule === 'E_TEXT_ANCHOR_CONFLICT'
    && d.path === 'steps[1].text' && d.stepId === 'fill_email'));

  const placeholderYaml = BASE.replace(
    'target: { label: "邮箱" }', 'target: { placeholder: "请输入" }',
  );
  const placeholderMismatch = validateYaml(placeholderYaml);
  assert.ok(placeholderMismatch.errors.some((d) => d.rule === 'E_TEXT_ANCHOR_CONFLICT'
    && d.path === 'steps[1].text'));
  assert.ok(formatReport(placeholderMismatch).includes('E_TEXT_ANCHOR_CONFLICT'));
});

test('E_EMPTY_TARGET_DIMENSION for empty/whitespace string dimensions', () => {
  const rep = validateYaml(BASE.replace('target: { label: "邮箱" }', 'target: { label: "" }'));
  assert.equal(rep.ok, false);
  assert.ok(rep.errors.some((d) => d.rule === 'E_EMPTY_TARGET_DIMENSION'
    && d.path === 'steps[1].target.label'));
});

test('E_URL_SCHEME for missing scheme and javascript:', () => {
  const noScheme = validateYaml(BASE.replace('file:///tmp/site.html', 'example.com'));
  assert.ok(noScheme.errors.some((d) => d.rule === 'E_URL_SCHEME' && d.path === 'steps[0].url'));
  const js = validateYaml(BASE.replace('file:///tmp/site.html', 'javascript:alert(1)'));
  assert.ok(js.errors.some((d) => d.rule === 'E_URL_SCHEME'));
});

test('E_EMPTY_STEPS and E_FIRST_STEP_NOT_OPEN', () => {
  const emptyDoc = YAML.parse(BASE);
  emptyDoc.steps = [];
  const empty = validateYaml(YAML.stringify(emptyDoc));
  assert.ok(empty.errors.some((d) => d.rule === 'E_EMPTY_STEPS'));

  const noOpen = YAML.parse(BASE);
  noOpen.steps = noOpen.steps.slice(1);
  const rep = validateYaml(YAML.stringify(noOpen));
  assert.ok(rep.errors.some((d) => d.rule === 'E_FIRST_STEP_NOT_OPEN' && d.seq === 0));
});

test('soft warnings keep ok:true', () => {
  const yaml = `
version: 1
name: 警告示例
steps:
  - { id: open_page, action: open, url: "file:///tmp/site.html" }
  - { id: 1bad-id, action: click, target: { css: "#btn", exact: true, nth: 0 }, text: "按钮" }
  - { id: press_enter, action: press, target: { role: textbox, name: "邮箱" }, text: "输入", key: "Enter" }
`;
  const rep = validateYaml(yaml);
  assert.equal(rep.ok, true);
  const rules = rep.warnings.map((d) => d.rule);
  for (const expected of [
    'W_ROLE_NAME_TEXT_DIFFERS', 'W_NTH_USED', 'W_CSS_TARGET',
    'W_INEFFECTIVE_EXACT', 'W_PRESS_TARGET_IGNORED', 'W_STEP_ID_STYLE',
  ]) {
    assert.ok(rules.includes(expected), `missing ${expected}`);
  }
  for (const d of rep.warnings) {
    assert.equal(d.severity, 'warning');
    assert.equal(d.exitCode, 0);
  }
  const onlyOpen = validateYaml(BASE.split('  - id: fill_email')[0]);
  assert.equal(onlyOpen.ok, true);
  assert.ok(onlyOpen.warnings.some((d) => d.rule === 'W_NO_INTERACTIVE_STEPS'));
});

test('validatePlanObject: good plan passes; tampered value -> E_CHECKSUM', () => {
  const plan = compileYaml(BASE);
  const good = validatePlanObject(plan);
  assert.equal(good.ok, true, formatReport(good));
  assert.equal(good.kind, 'plan');
  assert.equal(good.checksum, plan.checksum);

  const tampered = structuredClone(plan);
  tampered.steps[1].value = 'hacked';
  const bad = validatePlanObject(tampered);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((d) => d.rule === 'E_CHECKSUM' && d.path === 'checksum'
    && d.hint.includes('expected=') && d.hint.includes('actual=')));
});

test('validatePlanObject: recomputed checksum but extra field / un-normalized target -> E_PLAN_NORMALIZED', () => {
  const plan = compileYaml(BASE);
  const extra = structuredClone(plan);
  extra.extra = true;
  extra.checksum = planChecksum(extra);
  const repExtra = validatePlanObject(extra);
  assert.ok(repExtra.errors.some((d) => d.rule === 'E_PLAN_NORMALIZED'));

  const unnormalized = structuredClone(plan);
  unnormalized.steps[0].action = 'goto'; // alias not normalized
  unnormalized.steps[2].seq = 99; // wrong seq
  unnormalized.checksum = planChecksum(unnormalized);
  const repUnnorm = validatePlanObject(unnormalized);
  assert.ok(repUnnorm.errors.some((d) => d.rule === 'E_PLAN_NORMALIZED'));
});

test('validateFile: missing file / invalid JSON -> E_IO exitCode 1', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pipeline-io-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missing = validateFile(join(dir, 'missing.yaml'));
  assert.equal(missing.ok, false);
  assert.equal(missing.errors[0].rule, 'E_IO');
  assert.equal(missing.errors[0].code, 1);
  assert.equal(missing.errors[0].exitCode, 1);

  const badJsonPath = join(dir, 'bad.json');
  writeFileSync(badJsonPath, '{broken', 'utf8');
  const badJson = validateFile(badJsonPath);
  assert.equal(badJson.ok, false);
  assert.equal(badJson.errors[0].rule, 'E_IO');
  assert.equal(badJson.errors[0].exitCode, 1);
});

test('main(["validate", ...]) --json returns parseable Report + exit 0/2/1; read-only', async () => {
  const artifactsBefore = existsArtifacts();
  const dir = mkdtempSync(join(tmpdir(), 'pipeline-cli-'));
  const okYaml = join(dir, 'ok.yaml');
  writeFileSync(okYaml, BASE, 'utf8');
  const badYaml = join(dir, 'bad.yaml');
  writeFileSync(badYaml, BASE.replace('    text: "邮箱"', '    text: "不同"'), 'utf8');

  try {
    let out = await captureOutput(() => main(['validate', okYaml, '--json']));
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(await main(['validate', okYaml]), 0);

    out = await captureOutput(() => main(['validate', badYaml, '--json']));
    const bad = JSON.parse(out);
    assert.equal(bad.ok, false);
    assert.equal(bad.errors[0].rule, 'E_TEXT_ANCHOR_CONFLICT');
    assert.equal(await main(['validate', badYaml]), 2);
    assert.equal(await main(['validate', join(dir, 'nope.yaml'), '--json']), 1);
    assert.equal(existsArtifacts(), artifactsBefore);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function existsArtifacts() {
  try {
    return readdirSync(join(root, 'artifacts')).sort().join('\n');
  } catch {
    return '';
  }
}

const ANCHOR_FREE = `
version: 1
name: 锚点豁免示例
steps:
  - { id: open_page, action: open, url: "file:///tmp/site.html" }
  - { id: fill_item_name, action: fill, target: { css: 'input[name="list[0].name"]' }, anchor: none, value: "powerapp" }
`;

test('anchor: none -> W_NO_TEXT_ANCHOR 软警告，ok:true 且无错误', () => {
  const rep = validateYaml(ANCHOR_FREE);
  assert.equal(rep.ok, true, formatReport(rep));
  assert.deepEqual(rep.errors, []);
  const w = rep.warnings.find((d) => d.rule === 'W_NO_TEXT_ANCHOR');
  assert.ok(w);
  assert.equal(w.severity, 'warning');
  assert.equal(w.code, 0);
  assert.equal(w.exitCode, 0);
  assert.equal(w.path, 'steps[1].anchor');
  assert.equal(w.stepId, 'fill_item_name');
  assert.equal(w.seq, 1);
  assert.equal(w.field, 'anchor');
  assert.match(w.hint, /readText/);
  assert.match(w.hint, /count/);
});

test('anchor: none 不触发 E_TEXT_ANCHOR_CONFLICT / W_ROLE_NAME_TEXT_DIFFERS，其他软警告仍生效', () => {
  const semantic = `
version: 1
name: 语义目标豁免
steps:
  - { id: open_page, action: open, url: "file:///tmp/site.html" }
  - { id: click_target, action: click, target: { label: "邮箱" }, anchor: none }
  - { id: click_role, action: click, target: { role: button, name: "登录" }, anchor: none }
`;
  const rep = validateYaml(semantic);
  assert.equal(rep.ok, true, formatReport(rep));
  const rules = rep.warnings.map((d) => d.rule);
  assert.equal(rules.includes('E_TEXT_ANCHOR_CONFLICT'), false);
  assert.equal(rules.includes('W_ROLE_NAME_TEXT_DIFFERS'), false);
  assert.equal(rules.filter((r) => r === 'W_NO_TEXT_ANCHOR').length, 2);

  const other = `
version: 1
name: 其他警告
steps:
  - { id: open_page, action: open, url: "file:///tmp/site.html" }
  - { id: fill_item, action: fill, target: { css: "#x", exact: true, nth: 0 }, anchor: none, value: "v" }
`;
  const rep2 = validateYaml(other);
  assert.equal(rep2.ok, true);
  for (const rule of ['W_CSS_TARGET', 'W_NTH_USED', 'W_INEFFECTIVE_EXACT', 'W_NO_TEXT_ANCHOR']) {
    assert.ok(rep2.warnings.some((d) => d.rule === rule), `missing ${rule}`);
  }
});

test('validatePlanObject: anchor: none plan 正常；篡改 anchor 或加 text -> E_PLAN_NORMALIZED', () => {
  const plan = compileYaml(ANCHOR_FREE);
  const good = validatePlanObject(plan);
  assert.equal(good.ok, true, formatReport(good));
  assert.ok(good.warnings.some((d) => d.rule === 'W_NO_TEXT_ANCHOR'));

  const noAnchor = structuredClone(plan);
  delete noAnchor.steps[1].anchor;
  noAnchor.checksum = planChecksum(noAnchor);
  assert.ok(validatePlanObject(noAnchor).errors.some((d) => d.rule === 'E_PLAN_NORMALIZED'));

  const badAnchor = structuredClone(plan);
  badAnchor.steps[1].anchor = 'auto';
  badAnchor.checksum = planChecksum(badAnchor);
  assert.ok(validatePlanObject(badAnchor).errors.some((d) => d.rule === 'E_PLAN_NORMALIZED'));

  const withText = structuredClone(plan);
  withText.steps[1].text = '编造文字';
  withText.checksum = planChecksum(withText);
  assert.ok(validatePlanObject(withText).errors.some((d) => d.rule === 'E_PLAN_NORMALIZED'));
});
