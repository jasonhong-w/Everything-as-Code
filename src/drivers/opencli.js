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
import { DriverError, BackendUnavailableError } from '../errors.js';
import { normalizeTarget, normalizeText, toOpenCliSelector, toOpenCliFlags } from '../locator.js';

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

/** currentUrl: 读取 location.href。 */
const CURRENT_URL_CODE = String.raw`async (page) => ({ url: location.href })`;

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
  async _press(step) { return this._run(['keys', String(step.key)]); }
  async _hover(step) { return this._run(['hover', ...selectorArgs(step.target)]); }

  async perform(step) {
    this.actionLog.push({
      action: step.action,
      stepId: step.id,
      seq: step.seq,
      target: step.target,
      value: step.value,
      values: step.values,
      key: step.key,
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
