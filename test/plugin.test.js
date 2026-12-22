import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileYaml } from '../src/compiler.js';
import { runPipeline } from '../src/engine.js';
import { loadPlugins, invokeHooks, HOOK_NAMES } from '../src/plugin.js';
import { FakeDriver } from '../src/drivers/fake.js';
import { PluginError, TextMismatchError, EXIT_CODES } from '../src/errors.js';
import { parseArgs, main } from '../src/cli.js';

const silent = { warn() {}, info() {} };
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

const YAML = `
version: 1
name: 插件扩展测试
config: { backend: playwright, ai_review: off }
steps:
  - { id: open_page, action: open, url: "https://example.test/" }
  - id: capture_ip
    action: capture
    target: { text: "主机列表" }
    text: "主机列表"
    save: ips
  - id: fill_ip
    action: fill
    target: { label: "地址" }
    text: "地址"
    value: "\${ips[0]}"
`;

function makePlan() {
  return compileYaml(YAML);
}

function makeDriver(extra = {}) {
  return FakeDriver.fromPlan(makePlan(), {
    captureResults: ['节点A 10.0.0.1'],
    ...extra,
  });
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

function recorderPlugin(state, name = 'recorder', overrides = {}) {
  return {
    name,
    hooks: {
      beforeRun(ctx) { state.calls.push('beforeRun'); state.ctxs.beforeRun = ctx; },
      afterDriverInit(ctx) { state.calls.push('afterDriverInit'); state.ctxs.afterDriverInit = ctx; },
      beforeStep(ctx) { state.calls.push(`beforeStep:${ctx.step.id}`); state.ctxs.beforeStep = ctx; },
      afterStep(ctx) { state.calls.push(`afterStep:${ctx.step.id}`); state.ctxs.afterStep = ctx; },
      onError(ctx) { state.calls.push('onError'); state.ctxs.onError = ctx; },
      afterRun(ctx) { state.calls.push('afterRun'); state.ctxs.afterRun = ctx; },
      ...overrides,
    },
  };
}

test('无插件时行为与现有一致：事件、finalUrl、无 pluginErrors', async () => {
  const driver = makeDriver();
  const r = await runPipeline(makePlan(), opts(driver));
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.stepsExecuted, 3);
  assert.deepEqual(r.events.map((e) => e.id), ['open_page', 'capture_ip', 'fill_ip']);
  assert.equal(r.finalUrl, 'https://example.test/');
  assert.equal('pluginErrors' in r, false);
  assert.equal(driver.closed, true);
});

test('成功路径 hook 顺序覆盖 open/capture 步，ctx 内容正确且 pluginState 共享', async () => {
  const state = { calls: [], ctxs: {} };
  const driver = makeDriver();
  driver.page = { tag: 'page' };
  driver.context = { tag: 'context' };
  const plugin = recorderPlugin(state);
  plugin.setup = (options, { logger } = {}) => {
    state.setup = { options, logger };
  };
  const plugins = await loadPlugins([], { pluginConfig: {} });
  assert.deepEqual(plugins, []);
  await plugin.setup({ mode: 'check' }, { logger: silent });

  const r = await runPipeline(makePlan(), opts(driver, {
    plugins: [plugin],
    aiReviewConfig: { mode: 'off', llmConfig: { apiKey: 'should-not-leak' } },
  }));
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.finalUrl, 'https://example.test/');
  assert.equal('pluginErrors' in r, false);
  assert.deepEqual(state.calls, [
    'beforeRun',
    'afterDriverInit',
    'beforeStep:open_page', 'afterStep:open_page',
    'beforeStep:capture_ip', 'afterStep:capture_ip',
    'beforeStep:fill_ip', 'afterStep:fill_ip',
    'afterRun',
  ]);
  assert.deepEqual(state.setup, { options: { mode: 'check' }, logger: silent });

  const c = state.ctxs;
  assert.equal(Object.isFrozen(c.beforeRun), true);
  assert.equal(c.beforeRun.backend, null); // beforeRun 在 driver/probe 之前
  assert.equal(c.beforeRun.step, null);
  assert.equal(c.beforeRun.event, null);
  assert.equal(c.beforeRun.driver, null);
  assert.equal(c.beforeRun.result, null);
  assert.equal(c.beforeRun.options.aiReviewConfig.apiKey, undefined);
  assert.equal(c.beforeRun.options.drivers, undefined);
  assert.equal(JSON.stringify(c.beforeRun.options).includes('should-not-leak'), false);
  assert.equal(c.afterDriverInit.step, null);
  assert.equal(c.afterDriverInit.event, null);
  assert.equal(c.afterDriverInit.driver, driver);
  assert.equal(c.afterDriverInit.page, driver.page);
  assert.equal(c.afterDriverInit.context, driver.context);
  assert.equal(c.afterDriverInit.pluginState, c.beforeRun.pluginState);
  c.beforeRun.pluginState.token = 'shared-value';

  assert.equal(c.afterStep.pluginState.token, 'shared-value');
  assert.equal(c.beforeStep.step.action, 'fill');
  assert.equal(c.beforeStep.step.id, 'fill_ip');
  assert.equal(c.beforeStep.event, null);
  assert.equal(c.beforeStep.vars.ips[0], '10.0.0.1');
  assert.equal(c.afterStep.step.id, 'fill_ip');
  assert.equal(c.afterStep.event.textChecked, true);
  assert.equal(c.afterStep.event.id, 'fill_ip');
  assert.equal(c.afterRun.step, null);
  assert.equal(c.afterRun.event, null);
  assert.equal(c.afterRun.result.ok, true);
  assert.equal(c.afterRun.result.finalUrl, 'https://example.test/');
  assert.equal(c.afterRun.pluginState.token, 'shared-value');
  assert.equal(driver.closed, true);
});

test('hook ctx 的 step/event 契约：非 step hook 为 null，beforeStep/afterStep 按当前步填充', async () => {
  const snapshots = [];
  const plugin = {
    name: 'ctx-contract',
    hooks: {
      beforeRun(ctx) { snapshots.push({ hook: 'beforeRun', step: ctx.step, event: ctx.event }); },
      afterDriverInit(ctx) { snapshots.push({ hook: 'afterDriverInit', step: ctx.step, event: ctx.event }); },
      beforeStep(ctx) { snapshots.push({ hook: 'beforeStep', step: ctx.step, event: ctx.event }); },
      afterStep(ctx) { snapshots.push({ hook: 'afterStep', step: ctx.step, event: ctx.event }); },
      onError(ctx) { snapshots.push({ hook: 'onError', step: ctx.step, event: ctx.event }); },
      afterRun(ctx) { snapshots.push({ hook: 'afterRun', step: ctx.step, event: ctx.event }); },
    },
  };

  const r = await runPipeline(makePlan(), opts(makeDriver(), { plugins: [plugin] }));
  assert.equal(r.ok, true, JSON.stringify(r.error));
  const stepHooks = snapshots.filter((s) => s.hook === 'beforeStep' || s.hook === 'afterStep');
  assert.deepEqual(stepHooks.map((s) => [s.hook, s.step.id]), [
    ['beforeStep', 'open_page'], ['afterStep', 'open_page'],
    ['beforeStep', 'capture_ip'], ['afterStep', 'capture_ip'],
    ['beforeStep', 'fill_ip'], ['afterStep', 'fill_ip'],
  ]);
  for (const s of stepHooks) {
    if (s.hook === 'beforeStep') assert.equal(s.event, null, s.step.id);
    else assert.equal(s.event.id, s.step.id, s.step.id);
  }
  const nonStep = snapshots.filter((s) => s.hook === 'beforeRun' || s.hook === 'afterDriverInit' || s.hook === 'afterRun');
  assert.deepEqual(nonStep.map((s) => s.hook), ['beforeRun', 'afterDriverInit', 'afterRun']);
  for (const s of nonStep) {
    assert.equal(s.step, null, s.hook);
    assert.equal(s.event, null, s.hook);
  }

  snapshots.length = 0;
  const failingDriver = makeDriver();
  failingDriver.readText = async () => { throw new TextMismatchError('锚点不匹配'); };
  const r2 = await runPipeline(makePlan(), opts(failingDriver, { plugins: [plugin] }));
  assert.equal(r2.ok, false);
  const terminal = snapshots.filter((s) => s.hook === 'onError' || s.hook === 'afterRun');
  assert.deepEqual(terminal.map((s) => s.hook), ['onError', 'afterRun']);
  for (const s of terminal) {
    assert.equal(s.step, null, s.hook);
    assert.equal(s.event, null, s.hook);
  }
});

test('open 步的 afterStep 事件为 textChecked=false/NAVIGATION，capture 步事件为 textChecked=true', async () => {
  const events = [];
  const plugin = {
    name: 'observer',
    hooks: {
      afterStep(ctx) {
        events.push({ id: ctx.step.id, action: ctx.step.action, event: ctx.event, vars: ctx.vars });
      },
    },
  };
  const r = await runPipeline(makePlan(), opts(makeDriver(), { plugins: [plugin] }));
  assert.equal(r.ok, true);
  assert.deepEqual(events.map((e) => e.id), ['open_page', 'capture_ip', 'fill_ip']);
  assert.equal(events[0].event.textChecked, false);
  assert.equal(events[0].event.aiReview.reason, 'NAVIGATION');
  assert.deepEqual(events[0].vars, {});
  assert.equal(events[1].event.textChecked, true);
  assert.deepEqual(events[1].vars, { ips: ['10.0.0.1'] });
});

test('beforeRun/afterDriverInit 抛错 -> fail-closed (exitCode 40) 且 driver 已关闭', async () => {
  for (const hook of ['beforeRun', 'afterDriverInit']) {
    const driver = makeDriver();
    const plugin = {
      name: 'strict-plugin',
      hooks: { [hook]: async () => { throw new Error('阻断执行'); } },
    };
    const r = await runPipeline(makePlan(), opts(driver, { plugins: [plugin] }));
    assert.equal(r.ok, false, hook);
    assert.equal(r.exitCode, EXIT_CODES.PLUGIN, hook);
    assert.equal(r.error.name, 'PluginError', hook);
    assert.equal(r.error.code, 40, hook);
    if (hook === 'afterDriverInit') assert.equal(driver.closed, true, hook);
    assert.deepEqual(r.pluginErrors.map((e) => e.hook), [hook]);
    assert.equal(r.pluginErrors[0].plugin, 'strict-plugin');
    assert.match(r.pluginErrors[0].message, /阻断执行/);
  }
});

test('插件 failOpen:true 显式放行，错误仍记入 result.pluginErrors', async () => {
  const driver = makeDriver();
  const plugin = {
    name: 'soft-plugin',
    failOpen: true,
    hooks: {
      beforeRun() { throw new Error('可放行异常'); },
    },
  };
  const r = await runPipeline(makePlan(), opts(driver, { plugins: [plugin] }));
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.stepsExecuted, 3);
  assert.equal(r.pluginErrors.length, 1);
  assert.deepEqual(
    { plugin: r.pluginErrors[0].plugin, hook: r.pluginErrors[0].hook },
    { plugin: 'soft-plugin', hook: 'beforeRun' },
  );
  assert.match(r.pluginErrors[0].message, /可放行异常/);
});

test('afterRun 抛错不覆盖成功结果，仅告警并记入 pluginErrors', async () => {
  const state = { calls: [], ctxs: {} };
  const plugin = recorderPlugin(state, 'late-plugin', {
    afterRun(ctx) {
      state.calls.push('afterRun');
      state.ctxs.afterRun = ctx;
      throw new Error('收尾失败');
    },
  });
  const warnings = [];
  const r = await runPipeline(makePlan(), opts(makeDriver(), {
    plugins: [plugin],
    logger: { warn: (m) => warnings.push(m), info() {} },
  }));
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.stepsExecuted, 3);
  assert.equal(r.finalUrl, 'https://example.test/');
  assert.equal(r.pluginErrors.length, 1);
  assert.equal(r.pluginErrors[0].hook, 'afterRun');
  assert.match(r.pluginErrors[0].message, /收尾失败/);
  assert.equal(state.calls.filter((c) => c === 'afterRun').length, 1);
  assert.equal(warnings.length, 1);
});

test('失败路径 onError 收到原始错误，afterRun 只调用一次且不覆盖结果', async () => {
  const sentinel = new TextMismatchError('原始锚点不匹配');
  const driver = makeDriver();
  driver.readText = async () => { throw sentinel; };
  const state = { calls: [], ctxs: {} };
  const plugin = recorderPlugin(state, 'error-plugin', {
    onError(ctx) {
      state.calls.push('onError');
      state.ctxs.onError = ctx;
      throw new Error('onError 自身失败');
    },
    afterRun(ctx) {
      state.calls.push('afterRun');
      state.ctxs.afterRun = ctx;
      throw new Error('afterRun 自身失败');
    },
  });
  const r = await runPipeline(makePlan(), opts(driver, { plugins: [plugin] }));
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, 10);
  assert.equal(r.error.code, 10);
  assert.equal(r.error.message, '原始锚点不匹配');
  assert.equal(r.finalUrl, 'https://example.test/');
  assert.equal(state.ctxs.onError.error, sentinel);
  assert.equal(state.ctxs.onError.step, null);
  assert.equal(state.ctxs.onError.event, null);
  assert.equal(state.ctxs.afterRun.error, sentinel);
  assert.equal(state.ctxs.afterRun.step, null);
  assert.equal(state.ctxs.afterRun.event, null);
  assert.equal(state.ctxs.afterRun.result.ok, false);
  assert.equal(state.calls.filter((c) => c === 'afterRun').length, 1);
  assert.deepEqual(r.pluginErrors.map((e) => e.hook), ['onError', 'afterRun']);
  assert.equal(driver.closed, true);
});

test('hook 不可写 plan/events/vars：修改尝试触发 PluginError', async () => {
  const driver = makeDriver();
  const plugin = {
    name: 'mutator',
    failOpen: true,
    hooks: {
      beforeStep(ctx) { ctx.events.push({ forged: true }); },
      afterStep(ctx) { ctx.plan.name = 'changed'; },
    },
  };
  const r = await runPipeline(makePlan(), opts(driver, { plugins: [plugin] }));
  assert.equal(r.ok, true);
  assert.equal(r.events.length, 3);
  assert.equal(r.events.some((e) => e.forged), false);
  assert.equal(r.pluginErrors.length, 6); // 3 次 beforeStep + 3 次 afterStep
  assert.ok(r.pluginErrors.every((e) => e.plugin === 'mutator'));
});

test('afterDriverInit 覆盖显式 playwright、显式 opencli、auto probe 可用与回退四条路径', async () => {
  const cases = [
    { backend: 'playwright', drivers: { playwright: 'pw' }, probe: null, expected: 'playwright' },
    { backend: 'opencli', drivers: { opencli: 'oc' }, probe: null, expected: 'opencli' },
    { backend: 'auto', drivers: { opencli: 'oc' }, probe: async () => ({ available: true }), expected: 'opencli' },
    { backend: 'auto', drivers: { playwright: 'pw' }, probe: async () => ({ available: false, reason: 'none' }), expected: 'playwright' },
  ];
  for (const c of cases) {
    const calls = [];
    const plugin = {
      name: 'paths',
      hooks: {
        afterDriverInit(ctx) { calls.push({ backend: ctx.backend, driver: ctx.driver }); },
      },
    };
    const pw = c.drivers.playwright ? makeDriver() : null;
    const oc = c.drivers.opencli ? makeDriver() : null;
    const drivers = {};
    if (pw) drivers.playwright = pw;
    if (oc) drivers.opencli = oc;
    const r = await runPipeline(makePlan(), opts(pw || oc, {
      backend: c.backend,
      drivers,
      probe: c.probe,
      plugins: [plugin],
    }));
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(r.backend, c.expected);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].backend, c.expected);
    assert.equal(calls[0].driver, c.expected === 'opencli' ? oc : pw);
  }
});

test('HOOK_NAMES 白名单固定；invokeHooks 顺序执行并支持 failOpen', async () => {
  assert.deepEqual([...HOOK_NAMES], [
    'beforeRun', 'afterDriverInit', 'beforeStep', 'afterStep', 'onError', 'afterRun',
  ]);
  assert.equal(Object.isFrozen(HOOK_NAMES), true);
  const calls = [];
  const plugins = [
    { name: 'p1', hooks: { beforeRun: async () => { calls.push('p1'); } } },
    { name: 'p2', hooks: { beforeRun: async () => { calls.push('p2'); throw new Error('oops'); } } },
    { name: 'p3', hooks: { beforeRun: async () => { calls.push('p3'); } } },
  ];
  const errors = await invokeHooks(plugins, 'beforeRun', { pluginState: {} }, { failOpen: true, logger: silent });
  assert.deepEqual(calls, ['p1', 'p2', 'p3']);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].plugin, 'p2');
  assert.equal(errors[0].hook, 'beforeRun');
  await assert.rejects(
    () => invokeHooks(plugins, 'beforeRun', { pluginState: {} }),
    (err) => err instanceof PluginError && err.code === 40 && err.details.plugin === 'p2',
  );
});

test('loadPlugins: 相对/绝对/file:// 路径解析与去重、具名导出、setup 配置', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'pipeline-plugin-'));
  const file = join(baseDir, 'my-plugin.mjs');
  writeFileSync(file, `
    export const name = 'my-plugin';
    export function setup(options, { logger } = {}) {
      logger?.info?.(JSON.stringify(options));
    }
    export const hooks = { beforeRun() {} };
  `);
  const imports = [];
  const importImpl = async (url) => { imports.push(url); return import(url); };
  const info = [];
  const logger = { info: (m) => info.push(m), warn() {} };

  const plugins = await loadPlugins(
    ['./my-plugin.mjs', file, pathToFileURL(file).href],
    { baseDir, importImpl, pluginConfig: { 'my-plugin': { flag: 7 } }, logger },
  );
  assert.equal(plugins.length, 1);
  assert.equal(imports.length, 1);
  assert.equal(imports[0], pathToFileURL(file).href);
  assert.deepEqual(info, ['{"flag":7}']);

  // 裸包名：createRequire 从 baseDir/package.json 解析 node_modules，失败退回 import(spec)
  const pkgDir = join(baseDir, 'node_modules', 'pkg-plugin');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(baseDir, 'package.json'), '{"name":"sandbox","type":"module"}');
  writeFileSync(join(pkgDir, 'package.json'), '{"name":"pkg-plugin","type":"module","exports":"./index.mjs"}');
  writeFileSync(join(pkgDir, 'index.mjs'), 'export const plugin = { name: "pkg-plugin", hooks: {} };');
  const pkgPlugins = await loadPlugins(['pkg-plugin'], { baseDir, importImpl });
  assert.equal(pkgPlugins.length, 1);
  assert.equal(pkgPlugins[0].name, 'pkg-plugin');
  assert.equal(imports[1], pathToFileURL(join(pkgDir, 'index.mjs')).href);

  const calls = [];
  const virtual = await loadPlugins(['virtual-plugin'], {
    baseDir,
    importImpl: async (spec) => {
      calls.push(spec);
      return { default: [{ name: 'v1', hooks: {} }, { name: 'v2', hooks: {} }] };
    },
  });
  assert.deepEqual(calls, ['virtual-plugin']);
  assert.deepEqual(virtual.map((p) => p.name), ['v1', 'v2']);
});

test('loadPlugins: 模块导出单个对象/数组/具名 plugin 均可', async () => {
  const shapes = [
    { default: { name: 'single', hooks: {} } },
    { default: [{ name: 'a', hooks: {} }, { name: 'b', hooks: {} }] },
    { plugin: { name: 'named', hooks: {} } },
  ];
  for (const mod of shapes) {
    const plugins = await loadPlugins(['any-spec'], {
      baseDir: root,
      importImpl: async () => mod,
    });
    assert.ok(plugins.length >= 1);
  }
});

test('loadPlugins: 无名/重复/未知 hook/加载失败/setup 失败均报 PluginError 且脱敏', async () => {
  const badCases = [
    { mod: { default: { hooks: {} } }, match: /name/ },
    { mod: { default: { name: '', hooks: {} } }, match: /name/ },
    { mod: { default: { name: 'dup', hooks: {} } }, specs: ['a', 'b'], match: /重复/ },
    { mod: { default: { name: 'x', hooks: { unknownHook() {} } } }, match: /未知 hook/ },
    { mod: { default: { name: 'x', hooks: [] } }, match: /hooks/ },
    { mod: { default: { name: 'x', hooks: { beforeRun: 'not-a-fn' } } }, match: /函数/ },
  ];
  for (const c of badCases) {
    const spec = c.specs || ['x'];
    await assert.rejects(
      () => loadPlugins(spec, { importImpl: async () => c.mod }),
      (err) => err instanceof PluginError && err.code === 40 && c.match.test(err.message),
    );
  }

  const secret = 'Cookie: sid=TOKEN_SECRET_1234567890; api_key=KEY_ABCDEF1234567890';
  const b64 = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVoxMjM0NTY=';
  await assert.rejects(
    () => loadPlugins(['broken'], {
      importImpl: async () => { throw new Error(`boom ${secret} ${b64}`); },
    }),
    (err) => {
      const text = JSON.stringify({ message: err.message, details: err.details });
      return err instanceof PluginError && err.code === 40
        && !text.includes('TOKEN_SECRET_1234567890')
        && !text.includes('KEY_ABCDEF1234567890')
        && !text.includes(b64);
    },
  );

  await assert.rejects(
    () => loadPlugins(['setup-fail'], {
      importImpl: async () => ({
        name: 'setup-fail',
        setup() { throw new Error('setup broken'); },
        hooks: {},
      }),
    }),
    (err) => err instanceof PluginError && err.code === 40 && err.details.hook === 'setup',
  );
});

test('parseArgs: 重复 --plugin 累积为数组，不破坏既有 flag', () => {
  const { positionals, flags } = parseArgs([
    'run', 'examples/login.yaml', '--plugin', './a.mjs', '--plugin=./b.mjs',
    '--plugin', './c.mjs', '--backend', 'playwright', '--json', '--plugin-config', '{"x":1}',
  ]);
  assert.deepEqual(positionals, ['run', 'examples/login.yaml']);
  assert.deepEqual(flags.plugin, ['./a.mjs', './b.mjs', './c.mjs']);
  assert.equal(flags.backend, 'playwright');
  assert.equal(flags.json, true);
  assert.equal(flags['plugin-config'], '{"x":1}');
});

test('CLI: PIPELINE_PLUGINS 拆分 + --plugin 合并 + --plugin-config JSON/路径（无需真实浏览器）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pipeline-cli-plugin-'));
  const setupLog = join(dir, 'setups.jsonl');
  const envA = join(dir, 'env-a.mjs');
  const envB = join(dir, 'env-b.mjs');
  const flagPlugin = join(dir, 'flag-plugin.mjs');
  const mkPlugin = (name, stop) => `
    import { appendFileSync } from 'node:fs';
    export default {
      name: '${name}',
      setup(options, { logger } = {}) {
        appendFileSync(${JSON.stringify(setupLog)}, JSON.stringify({ name: '${name}', options }) + '\\n');
      },
      hooks: { ${stop ? "beforeRun() { throw new Error('stop-before-driver'); }" : ''} },
    };
  `;
  writeFileSync(envA, mkPlugin('env-one', true));
  writeFileSync(envB, mkPlugin('env-two', false));
  writeFileSync(flagPlugin, mkPlugin('flag-one', false));
  const configFile = join(dir, 'plugin-config.json');
  writeFileSync(configFile, JSON.stringify({ 'env-one': { source: 'file' } }));

  const env = { ...process.env, PIPELINE_PLUGINS: `${envA},${envB}` };
  const cmd = [
    join(root, 'src', 'cli.js'), 'run', join(root, 'examples', 'login.yaml'),
    '--backend', 'playwright', '--ai-review', 'off', '--json',
    '--plugin', flagPlugin, '--plugin', flagPlugin,
    '--plugin-config', configFile,
  ];
  let stdout = '';
  let status = 0;
  try {
    stdout = execFileSync(process.execPath, cmd, { cwd: root, env, encoding: 'utf8' });
  } catch (err) {
    stdout = err.stdout;
    status = err.status;
  }
  assert.equal(status, EXIT_CODES.PLUGIN);
  const result = JSON.parse(stdout);
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 40);
  assert.equal(result.error.name, 'PluginError');
  assert.deepEqual(result.pluginErrors.map((e) => e.plugin), ['env-one']);
  const setups = readFileSync(setupLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(setups.map((s) => s.name).sort(), ['env-one', 'env-two', 'flag-one']);
  assert.deepEqual(setups.find((s) => s.name === 'env-one').options, { source: 'file' });
  assert.deepEqual(setups.find((s) => s.name === 'env-two').options, {});

  // --plugin-config JSON 字符串形式
  writeFileSync(setupLog, '');
  const cmd2 = [
    ...cmd.slice(0, -2), '--plugin-config', JSON.stringify({ 'env-one': { source: 'json' } }),
  ];
  let out2 = '';
  try {
    out2 = execFileSync(process.execPath, cmd2, { cwd: root, env, encoding: 'utf8' });
  } catch (err) {
    out2 = err.stdout;
  }
  assert.equal(JSON.parse(out2).exitCode, 40);
  const setups2 = readFileSync(setupLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(setups2.length, 3);
  assert.deepEqual(setups2.find((s) => s.name === 'env-one').options, { source: 'json' });
});

test('checksum 稳定性：有无插件编译与执行均不改变 plan.checksum', async () => {
  const plan = makePlan();
  const before = plan.checksum;
  await runPipeline(plan, opts(makeDriver()));
  assert.equal(plan.checksum, before);

  const plugin = { name: 'noop', hooks: {} };
  const r = await runPipeline(plan, opts(makeDriver(), { plugins: [plugin] }));
  assert.equal(r.checksum, before);
  assert.equal(plan.checksum, before);
  assert.equal(compileYaml(YAML).checksum, before);

  const compileWithPlugin = execFileSync(process.execPath, [
    join(root, 'src', 'cli.js'), 'compile', join(root, 'examples', 'login.yaml'), '--json',
  ], { cwd: root, env: { ...process.env, PIPELINE_PLUGINS: '' }, encoding: 'utf8' });
  const compileWithoutPlugin = execFileSync(process.execPath, [
    join(root, 'src', 'cli.js'), 'compile', join(root, 'examples', 'login.yaml'), '--json',
    '--plugin', './nonexistent-plugin.mjs',
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(
    JSON.parse(compileWithPlugin).checksum,
    JSON.parse(compileWithoutPlugin).checksum,
  );
});

test('main: 无效 --plugin-config 返回 CompileError 退出码 2', async () => {
  const code = await main([
    'run', join(root, 'examples', 'login.yaml'),
    '--backend', 'playwright', '--ai-review', 'off', '--plugin-config', '{bad json',
  ]);
  assert.equal(code, 2);
});
