/**
 * opencli v2.1.0 后端。
 *
 * 官方契约（commands/browser.js / command-output.js / target-resolver.js / SKILL.md）：
 *   opencli doctor
 *   opencli browser <cmd> [args] --session <name>
 *   输出单个 JSON envelope：成功 {"ok":true,"data":...}；
 *   失败 {"ok":false,"error":{code,message,hint,outcome?}} 且非零退出码；日志走 stderr。
 *   退出码 69 = Browser Bridge down。
 *
 *   get text <target>     -> data = { value: string, matches_n: number }
 *   get attributes <target> -> data = 属性对象
 *   eval <js>             -> read-only in-page JS
 *   run-code '<async (page,arg)=>{...}>' --arg '<json>'
 *                         -> data = { result, logs, changes }
 *   keys <key>            -> 按键（没有 press 命令，也没有 count 命令）
 *
 * 语义 selector 字符串仅 role=... / label=... / text=...；
 * placeholder / testid 通过 --placeholder / --testid flag 传递；exact 用 [exact]。
 *
 * error.outcome === 'unknown' 时不自动重试/重放写操作（由 engine 保证）。
 */

import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Driver } from './driver.js';
import {
  DriverError, BackendUnavailableError, TextMismatchError, AmbiguousTargetError,
  redactFilePath,
} from '../errors.js';
import { normalizeTarget, normalizeText, toOpenCliSelector, toOpenCliFlags } from '../locator.js';
import { DEFAULT_ANTD_DROPDOWN } from '../schema.js';

/** 位置 selector 为空时省略，只传语义 flag（--placeholder / --testid）。 */
function selectorArgs(target) {
  const selector = toOpenCliSelector(target);
  return [...(selector ? [selector] : []), ...toOpenCliFlags(target)];
}

/** 读取表单控件显示文字锚点：与 playwright 驱动保持一致的规则。 */
const READ_FORM_ANCHOR_CODE = String.raw`async (page, arg) => {
  const normalize = (s) => String(s ?? '').trim().replace(/\s+/g, ' ');
  const kw = arg.exact ? { exact: true } : {};
  const locator = arg.label !== undefined
    ? page.getByLabel(arg.label, kw)
    : page.getByPlaceholder(arg.placeholder, kw);
  const matches_n = await locator.count();
  if (matches_n === 0) return { value: '', matches_n: 0 };
  const el = arg.nth !== undefined ? locator.nth(arg.nth) : locator.first();
  let value = '';
  if (arg.label !== undefined) {
    const id = await el.getAttribute('id');
    if (id) {
      const labelled = page.locator('label[for="' + id.replace(/"/g, '\\"') + '"]').first();
      if (await labelled.count()) value = normalize(await labelled.innerText());
    }
    if (!value) {
      const wrapping = el.locator('xpath=ancestor::label[1]').first();
      if (await wrapping.count()) value = normalize(await wrapping.innerText());
    }
    if (!value) value = normalize(await el.getAttribute('aria-label'));
    if (!value) {
      const labelledBy = await el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const parts = [];
        for (const ref of labelledBy.split(/\s+/).filter(Boolean)) {
          const node = page.locator('[id="' + ref.replace(/"/g, '\\"') + '"]').first();
          if (await node.count()) parts.push(normalize(await node.innerText()));
        }
        value = normalize(parts.join(' '));
      }
    }
  } else {
    value = normalize(await el.getAttribute('placeholder'));
  }
  return { value, matches_n };
}`;

/** capture: 读取 target 匹配到的所有元素的可见文本（忽略 nth）。 */
const CAPTURE_TEXTS_CODE = String.raw`async (page, arg) => {
  const opts = arg.exact !== undefined ? { exact: arg.exact } : {};
  let locator;
  if (arg.role) {
    locator = page.getByRole(arg.role, arg.name !== undefined ? { ...opts, name: arg.name } : opts);
  } else if (arg.label !== undefined) locator = page.getByLabel(arg.label, opts);
  else if (arg.text !== undefined) locator = page.getByText(arg.text, opts);
  else if (arg.placeholder !== undefined) locator = page.getByPlaceholder(arg.placeholder, opts);
  else if (arg.testid !== undefined) locator = page.getByTestId(arg.testid);
  else if (arg.css !== undefined) locator = page.locator(arg.css);
  if (!locator) return { values: [] };
  return { values: await locator.allInnerTexts() };
}`;

/** select_custom: 点开 antd 自定义下拉并按文字锚点精确点选唯一选项。 */
export const SELECT_CUSTOM_CODE = String.raw`async (page, arg) => {
  const normalize = (s) => String(s ?? '').trim().replace(/\s+/g, ' ');
  const target = arg.target;
  let trigger;
  if (target.role) {
    const opts = {};
    if (target.name !== undefined) opts.name = target.name;
    if (target.exact !== undefined) opts.exact = target.exact;
    trigger = page.getByRole(target.role, opts);
  } else if (target.label !== undefined) trigger = page.getByLabel(target.label, { exact: !!target.exact });
  else if (target.text !== undefined) trigger = page.getByText(target.text, { exact: !!target.exact });
  else if (target.placeholder !== undefined) trigger = page.getByPlaceholder(target.placeholder, { exact: !!target.exact });
  else if (target.testid !== undefined) trigger = page.getByTestId(target.testid);
  else if (target.css !== undefined) trigger = page.locator(target.css);
  if (!trigger) return { ok: false, code: 'DRIVER', message: '不支持的 target' };
  if (target.nth !== undefined) trigger = trigger.nth(target.nth);
  await trigger.click();
  const dropdown = arg.dropdown;
  const container = page.locator(dropdown.container_css);
  if (container && typeof container.first === 'function' && typeof container.first().waitFor === 'function') {
    await container.first().waitFor({ state: 'visible' });
  }
  const items = container.locator(dropdown.item_css);
  const texts = await items.allInnerTexts();
  const expected = normalize(arg.value);
  const hits = [];
  texts.forEach((t, i) => { if (normalize(t) === expected) hits.push(i); });
  if (hits.length === 0) {
    return { ok: false, code: 'TEXT_MISMATCH', count: 0, value: expected, message: '未找到下拉选项: ' + expected };
  }
  if (hits.length > 1) {
    return { ok: false, code: 'AMBIGUOUS', count: hits.length, value: expected, message: '下拉选项不唯一: ' + expected };
  }
  await items.nth(hits[0]).click();
  return { ok: true, checked: [expected] };
}`;

/** check_by_values: 按静态表头定位列，扫描行并勾选匹配运行时值的复选框。 */
export const CHECK_BY_VALUES_CODE = String.raw`async (page, arg) => {
  const normalize = (s) => String(s ?? '').trim().replace(/\s+/g, ' ');
  const headers = (await page.locator(arg.header_css).allInnerTexts()).map(normalize);
  const expectedHeader = normalize(arg.value_header);
  const idxs = [];
  headers.forEach((h, i) => { if (h === expectedHeader) idxs.push(i); });
  if (idxs.length === 0) {
    return { ok: false, code: 'DRIVER', count: 0, message: '未找到列: ' + arg.value_header };
  }
  if (idxs.length > 1) {
    return { ok: false, code: 'AMBIGUOUS', count: idxs.length, value: arg.value_header, message: '表头列不唯一: ' + arg.value_header };
  }
  const idx = idxs[0];
  const row = arg.row;
  let rowLoc;
  if (row.role) {
    const opts = {};
    if (row.name !== undefined) opts.name = row.name;
    if (row.exact !== undefined) opts.exact = row.exact;
    rowLoc = page.getByRole(row.role, opts);
  } else if (row.label !== undefined) rowLoc = page.getByLabel(row.label, { exact: !!row.exact });
  else if (row.text !== undefined) rowLoc = page.getByText(row.text, { exact: !!row.exact });
  else if (row.placeholder !== undefined) rowLoc = page.getByPlaceholder(row.placeholder, { exact: !!row.exact });
  else if (row.testid !== undefined) rowLoc = page.getByTestId(row.testid);
  else if (row.css !== undefined) rowLoc = page.locator(row.css);
  if (!rowLoc) return { ok: false, code: 'DRIVER', message: '不支持的 row target' };
  if (row.nth !== undefined) rowLoc = rowLoc.nth(row.nth);
  let n = await rowLoc.count();
  if (n === 0 && rowLoc.first && typeof rowLoc.first().waitFor === 'function') {
    try { await rowLoc.first().waitFor({ state: 'attached' }); } catch {}
    n = await rowLoc.count();
  }
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    const cur = rowLoc.nth(i);
    const cell = cur.locator('th, td, [role=gridcell]').nth(idx);
    rows.push({ text: normalize(await cell.innerText()), checkbox: cur.locator(arg.checkbox_css) });
  }
  const checked = [];
  for (const value of arg.values) {
    if (arg.value_pattern && !new RegExp(arg.value_pattern).test(value)) {
      return { ok: false, code: 'DRIVER', value, count: 0, message: '值不符合 value_pattern: ' + value };
    }
    const hits = rows.filter((r) => arg.contains ? r.text.includes(value) : r.text === value);
    if (hits.length === 0) {
      return { ok: false, code: 'TEXT_MISMATCH', value, count: 0, message: '未找到匹配行: ' + value };
    }
    if (hits.length > 1 && !arg.pick) {
      return { ok: false, code: 'AMBIGUOUS', value, count: hits.length, message: '匹配行不唯一: ' + value };
    }
    const chosen = arg.pick === 'first' ? [hits[0]]
      : arg.pick === 'last' ? [hits[hits.length - 1]]
        : arg.pick === 'all' ? hits : [hits[0]];
    for (const r of chosen) {
      await r.checkbox.check();
      checked.push(r.text);
    }
  }
  return { ok: true, checked };
}`;

/** capture_text: 读取静态 content_css 或 target 的唯一元素可见文本。 */
export const CAPTURE_TEXT_CODE = String.raw`async (page, arg) => {
  const t = arg.target || {};
  const opts = arg.exact !== undefined ? { exact: arg.exact } : {};
  let locator;
  if (arg.content_css !== undefined) locator = page.locator(arg.content_css);
  else if (t.role) locator = page.getByRole(t.role, t.name !== undefined ? { ...opts, name: t.name } : opts);
  else if (t.label !== undefined) locator = page.getByLabel(t.label, opts);
  else if (t.text !== undefined) locator = page.getByText(t.text, opts);
  else if (t.placeholder !== undefined) locator = page.getByPlaceholder(t.placeholder, opts);
  else if (t.testid !== undefined) locator = page.getByTestId(t.testid);
  else if (t.css !== undefined) locator = page.locator(t.css);
  if (!locator) return { ok: false, code: 'DRIVER', message: '不支持的 capture_text target' };
  let n = await locator.count();
  if (n === 0 && locator.first && typeof locator.first().waitFor === 'function') {
    try { await locator.first().waitFor({ state: 'attached' }); } catch {}
    n = await locator.count();
  }
  if (n === 0) return { ok: false, code: 'NO_CONTENT', count: 0, message: '未找到 capture_text 内容' };
  if (arg.content_css !== undefined) {
    if (n > 1) return { ok: false, code: 'AMBIGUOUS', count: n, message: 'capture_text 内容不唯一' };
    return { ok: true, text: await locator.innerText(), outputKey: arg.outputKey };
  }
  const texts = typeof locator.allInnerTexts === 'function'
    ? await locator.allInnerTexts() : [await locator.innerText()];
  return { ok: true, text: texts.join('\n'), outputKey: arg.outputKey };
}`;

/**
 * upload（默认关闭）：仅在 PIPELINE_OPENCLI_UPLOAD=1 且路径命中白名单时，
 * 由 _upload 通过 run-code 调用；语法保持可编译供单测校验。
 */
export const UPLOAD_FILE_CODE = String.raw`async (page, arg) => {
  if (!arg.file_css || !arg.file) return { ok: false, code: 'DRIVER', message: '缺少 file_css 或 file' };
  const locator = page.locator(arg.file_css);
  let n = await locator.count();
  if (n === 0 && locator.first && typeof locator.first().waitFor === 'function') {
    try { await locator.first().waitFor({ state: 'attached' }); } catch {}
    n = await locator.count();
  }
  if (n === 0) return { ok: false, code: 'NO_CONTENT', count: 0, message: '未找到文件输入控件' };
  if (n > 1) return { ok: false, code: 'AMBIGUOUS', count: n, message: '文件输入控件不唯一' };
  await locator.setInputFiles(arg.file);
  return { ok: true, uploaded: true };
}`;

function isUploadPathAllowed(raw) {
  const configured = String(process.env.PIPELINE_OPENCLI_UPLOAD_PATHS ?? '').trim();
  const prefixes = configured ? configured.split(',').map((s) => s.trim()).filter(Boolean)
    : ['/tmp/opencode/'];
  const file = String(raw ?? '');
  return prefixes.some((prefix) => file.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`));
}

/** currentUrl: 读取 location.href。 */
const CURRENT_URL_CODE = String.raw`async (page) => ({ url: location.href })`;

/** 解析 run-code 信封；缺失结果时按“不支持”处理，触发 auto 后端干净回退。 */
function parseRunCodeResult(data, action) {
  let payload = data;
  if (payload && typeof payload === 'object' && 'result' in payload) payload = payload.result;
  if (!payload || typeof payload !== 'object' || Object.keys(payload).length === 0) {
    throw new DriverError(`opencli 不支持 ${action}（run-code 未返回结果）`, {
      errorCode: 'UNSUPPORTED',
    });
  }
  return payload;
}

/** 将 run-code 返回的语义错误码映射为统一的 PipelineError 子类。 */
function throwRunCodeError(payload, step) {
  const details = { stepId: step?.id, seq: step?.seq, count: payload.count, value: payload.value };
  if (payload.code === 'TEXT_MISMATCH') {
    throw new TextMismatchError(payload.message || '文字不匹配', {
      ...details, expected: payload.value, actual: '(no match)',
    });
  }
  if (payload.code === 'AMBIGUOUS') {
    throw new AmbiguousTargetError(payload.message || '目标不唯一', details);
  }
  throw new DriverError(payload.message || 'opencli run-code 失败', {
    ...details, errorCode: payload.code,
  });
}

/** 从 capture 的 run-code data 中提取文本数组。 */
function parseCapturePayload(data) {
  let payload = data;
  if (payload && typeof payload === 'object' && 'result' in payload) {
    payload = payload.result;
  }
  if (Array.isArray(payload)) return payload.map((v) => String(v ?? ''));
  if (payload && typeof payload === 'object' && Array.isArray(payload.values)) {
    return payload.values.map((v) => String(v ?? ''));
  }
  if (typeof payload === 'string') return [payload];
  return [];
}

/** 从 get text / run-code 的 data 中统一提取 {value, matches_n}。 */
function parseAnchorPayload(data) {
  let payload = data;
  if (payload && typeof payload === 'object' && 'result' in payload) {
    payload = payload.result;
  }
  if (typeof payload === 'string') {
    return { value: normalizeText(payload), matches_n: null };
  }
  if (payload && typeof payload === 'object') {
    let value = '';
    if (typeof payload.value === 'string') value = payload.value;
    else if (typeof payload.text === 'string') value = payload.text;
    else if (Array.isArray(payload.values)) value = payload.values.join(' ');
    let matches = null;
    if (typeof payload.matches_n === 'number') matches = payload.matches_n;
    else if (typeof payload.count === 'number') matches = payload.count;
    return { value: normalizeText(value), matches_n: matches };
  }
  return { value: '', matches_n: null };
}

export class OpenCliDriver extends Driver {
  constructor({ session = 'pipeline', bin = 'opencli', spawnImpl, timeoutMs = 30000, logger = console } = {}) {
    super();
    this.name = 'opencli';
    this.session = session;
    this.bin = bin;
    this._spawn = spawnImpl || spawn;
    this.timeoutMs = timeoutMs;
    this.logger = logger;
    this.actionLog = [];
  }

  /** 底层执行：spawn bin + args，收集 stdout/stderr，解析 envelope。 */
  _exec(args, { expectJson = true } = {}) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = this._spawn(this.bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        reject(new BackendUnavailableError(`无法启动 opencli: ${err.message}`, { cause: err }));
        return;
      }

      let out = '';
      let errBuf = '';
      child.stdout?.on('data', (d) => { out += d; });
      child.stderr?.on('data', (d) => { errBuf += d; });

      let settled = false;
      let timer = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        fn(value);
      };

      if (this.timeoutMs > 0) {
        timer = setTimeout(() => {
          try { child.kill?.(); } catch { /* ignore */ }
          finish(reject, new DriverError(`opencli 命令超时 (${this.timeoutMs}ms)`, {
            hint: '检查 Browser Bridge 是否响应',
          }));
        }, this.timeoutMs);
      }

      child.on('error', (err) => {
        finish(reject, new BackendUnavailableError(`opencli 启动失败: ${err.message}`, { cause: err }));
      });

      child.on('close', (code) => {
        if (code === 69) {
          finish(reject, new BackendUnavailableError('Browser Bridge down (opencli exit 69)', {
            hint: '启动真实 Chrome + Browser Bridge 扩展与 daemon',
          }));
          return;
        }

        let parsed = null;
        if (expectJson) {
          try {
            parsed = JSON.parse(out.trim());
          } catch {
            finish(reject, new DriverError(
              `opencli 输出不是 JSON: ${out.slice(0, 200)} ${errBuf.slice(0, 200)}`,
            ));
            return;
          }
          if (parsed && parsed.ok === false) {
            const e = parsed.error || {};
            finish(reject, new DriverError(e.message || 'opencli 命令失败', {
              errorCode: e.code,
              hint: e.hint,
              outcome: e.outcome,
            }));
            return;
          }
        }

        finish(resolve, parsed ? parsed.data : out.trim());
      });
    });
  }

  /** 运行一个 browser 子命令（自动附加 --session）。 */
  _run(browserArgs, options) {
    return this._exec(['browser', ...browserArgs, '--session', this.session], options);
  }

  /** 探测连通性：opencli doctor。 */
  static async probe({ bin = 'opencli', spawnImpl, timeoutMs = 30000 } = {}) {
    const driver = new OpenCliDriver({ bin, spawnImpl, timeoutMs });
    try {
      await driver._exec(['doctor'], { expectJson: false });
      return { available: true, reason: 'doctor ok' };
    } catch (err) {
      return { available: false, reason: err.message };
    }
  }

  async open({ url } = {}) {
    this.actionLog.push({ action: 'open', url });
    return this._run(['open', url]);
  }

  /** label/placeholder 锚点用 run-code 读取“显示文字”；其余用 get text 的 data.value。 */
  async readText(target) {
    const t = normalizeTarget(target);
    if (t.label !== undefined || t.placeholder !== undefined) {
      const arg = {};
      for (const key of ['label', 'placeholder', 'exact', 'nth']) {
        if (t[key] !== undefined) arg[key] = t[key];
      }
      const data = await this._run(['run-code', READ_FORM_ANCHOR_CODE, '--arg', JSON.stringify(arg)]);
      return parseAnchorPayload(data).value;
    }
    const data = await this._run(['get', 'text', ...selectorArgs(t)]);
    return parseAnchorPayload(data).value;
  }

  /** 返回匹配元素数（get text 的 matches_n 或 run-code 的 count）；取不到降级 null 并警告。 */
  async count(target) {
    const t = normalizeTarget(target);
    try {
      let data;
      if (t.label !== undefined || t.placeholder !== undefined) {
        const arg = {};
        for (const key of ['label', 'placeholder', 'exact', 'nth']) {
          if (t[key] !== undefined) arg[key] = t[key];
        }
        data = await this._run(['run-code', READ_FORM_ANCHOR_CODE, '--arg', JSON.stringify(arg)]);
      } else {
        data = await this._run(['get', 'text', ...selectorArgs(t)]);
      }
      const { matches_n } = parseAnchorPayload(data);
      if (typeof matches_n === 'number') return matches_n;
    } catch (err) {
      this.logger?.warn?.(`[opencli] 获取匹配数失败，降级跳过唯一性检查: ${err.message}`);
      return null;
    }
    this.logger?.warn?.('[opencli] 信封缺少 matches_n，降级跳过唯一性检查');
    return null;
  }

  /** 通过 run-code 读取所有匹配元素的 innerText 数组。 */
  async capture(target) {
    const t = normalizeTarget(target);
    const { nth: _nth, ...arg } = t;
    const data = await this._run(['run-code', CAPTURE_TEXTS_CODE, '--arg', JSON.stringify(arg)]);
    return parseCapturePayload(data);
  }

  async currentUrl() {
    const data = await this._run(['run-code', CURRENT_URL_CODE]);
    let payload = data;
    if (payload && typeof payload === 'object' && 'result' in payload) payload = payload.result;
    if (payload && typeof payload === 'object' && typeof payload.url === 'string') return payload.url;
    if (typeof payload === 'string') return payload;
    return null;
  }

  async screenshot() {
    mkdirSync(join('artifacts', 'screenshots'), { recursive: true });
    const path = join('artifacts', 'screenshots', `step-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`);
    const data = await this._run(['screenshot', path]);
    if (Buffer.isBuffer(data)) return data;
    return readFileSync(path);
  }

  async _click(step) { return this._run(['click', ...selectorArgs(step.target)]); }
  async _fill(step) { return this._run(['fill', ...selectorArgs(step.target), String(step.value)]); }
  async _type(step) { return this._run(['type', ...selectorArgs(step.target), String(step.value)]); }
  async _select(step) {
    const values = step.values ?? [step.value];
    return this._run(['select', ...selectorArgs(step.target), ...values.map(String)]);
  }
  async _check(step) { return this._run(['check', ...selectorArgs(step.target)]); }
  async _uncheck(step) { return this._run(['uncheck', ...selectorArgs(step.target)]); }
  async _select_custom(step) {
    const arg = {
      target: step.target,
      value: step.value,
      dropdown: step.dropdown ?? DEFAULT_ANTD_DROPDOWN,
    };
    const data = await this._run(['run-code', SELECT_CUSTOM_CODE, '--arg', JSON.stringify(arg)]);
    const payload = parseRunCodeResult(data, 'select_custom');
    if (payload.ok === false) throwRunCodeError(payload, step);
    return payload;
  }

  async _check_by_values(step) {
    const m = step.match;
    const arg = {
      row: m.row,
      value_header: m.value_header,
      header_css: m.header_css,
      checkbox_css: m.checkbox_css,
      pick: m.pick,
      contains: Boolean(m.contains),
      value_pattern: m.value_pattern,
      values: step.match_values,
    };
    const data = await this._run(['run-code', CHECK_BY_VALUES_CODE, '--arg', JSON.stringify(arg)]);
    const payload = parseRunCodeResult(data, 'check_by_values');
    if (payload.ok === false) throwRunCodeError(payload, step);
    return payload;
  }

  async _capture_text(step) {
    const outputKey = step.output ?? step.save;
    const arg = { target: step.target, content_css: step.content_css, outputKey };
    const data = await this._run(['run-code', CAPTURE_TEXT_CODE, '--arg', JSON.stringify(arg)]);
    const payload = parseRunCodeResult(data, 'capture_text');
    if (payload.ok === false) throwRunCodeError(payload, step);
    return { text: String(payload.text ?? ''), outputKey: payload.outputKey ?? outputKey };
  }

  /** 默认在任何 _run/写操作前拒绝 upload，触发 auto 干净整体回退。 */
  async _upload(step) {
    const details = { stepId: step.id, seq: step.seq };
    const file = String(step.value ?? '');
    if (process.env.PIPELINE_OPENCLI_UPLOAD !== '1' || !isUploadPathAllowed(file)) {
      throw new DriverError(
        'opencli 不支持 upload（无官方文件上传命令且 run-code 宿主机文件路径不可验证）',
        { ...details, errorCode: 'UNSUPPORTED' },
      );
    }
    const data = await this._run([
      'run-code', UPLOAD_FILE_CODE, '--arg',
      JSON.stringify({ file_css: step.file_css, file }),
    ]);
    const payload = parseRunCodeResult(data, 'upload');
    if (payload.ok === false) throwRunCodeError(payload, step);
    return payload;
  }

  async _press(step) { return this._run(['keys', String(step.key)]); }
  async _hover(step) { return this._run(['hover', ...selectorArgs(step.target)]); }

  async perform(step) {
    this.actionLog.push({
      action: step.action,
      stepId: step.id,
      seq: step.seq,
      target: step.target,
      value: step.action === 'upload' ? redactFilePath(step.value) : step.value,
      values: step.values,
      key: step.key,
      match: step.match,
      match_values: step.match_values,
      ...(step.action === 'upload' ? { file_css: step.file_css } : {}),
      ...(step.action === 'capture_text'
        ? { content_css: step.content_css, outputKey: step.output ?? step.save } : {}),
    });
    return super.perform(step);
  }

  async close() {
    try {
      await this._run(['close']);
    } catch {
      // 关闭失败不影响流水线结果
    }
  }
}
