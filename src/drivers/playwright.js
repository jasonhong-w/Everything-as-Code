/**
 * playwright 后端 + 语义定位。
 *
 * 文字锚点读取规则（与 YAML 的 text 一致比对）：
 *   - 表单控件用 label 定位：读取 <label for> / 包裹的 <label> / aria-label 的文字；
 *   - 用 placeholder 定位：读取元素 placeholder 属性；
 *   - 其他（role=button/link、text、css 等）：读取元素 innerText。
 * 上述结果都经 normalizeText 折叠空白后与 step.text 精确比对。
 */

import { Driver } from './driver.js';
import { toPlaywrightLocator, normalizeText } from '../locator.js';
import { selectCustomOption } from '../actions/select-custom.js';
import {
  TextMismatchError, AmbiguousTargetError, DriverError, redactFilePath,
} from '../errors.js';

const DEFAULT_WAIT_MS = 3000;
const URL_POLL_MS = 100;
const URL_QUIET_SAMPLES = 2;
const NETWORKIDLE_CAP_MS = 1500;
const ACTION_SETTLE_MS = 400;

/** 服务端可选导航白名单；未设置环境变量时保持原 CLI 行为。 */
export function isServerNavigationAllowed(rawUrl, env = process.env) {
  const configured = String(env.PIPELINE_ALLOWED_URL_SUFFIXES ?? '').trim();
  if (!configured) return true;
  const suffixes = configured.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  try {
    const url = new URL(rawUrl);
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    return suffixes.some((suffix) => suffix === '*'
      || (suffix.startsWith('.') && (host === suffix.slice(1) || host.endsWith(suffix))));
  } catch {
    return false;
  }
}

export class PlaywrightDriver extends Driver {
  constructor({ browser, page, launchOptions, waitTimeout } = {}) {
    super();
    this.name = 'playwright';
    this.browser = browser || null;
    this.page = page || null;
    this.context = null;
    this.launchOptions = launchOptions || { headless: true };
    this.actionLog = [];
    this._pendingRequests = 0;
    this._trackingPage = null;
    const envWait = Number(process.env.PIPELINE_PLAYWRIGHT_WAIT_MS);
    const requested = waitTimeout !== undefined
      ? waitTimeout
      : (Number.isFinite(envWait) && envWait > 0 ? envWait : DEFAULT_WAIT_MS);
    this.waitTimeout = Number.isFinite(requested) && requested >= 0 ? requested : DEFAULT_WAIT_MS;
  }

  /** 等待元素出现；对简化桩友好，所有等待异常一律吞掉。 */
  async _waitForLocator(locator, state = 'visible') {
    if (this.waitTimeout <= 0 || !locator || typeof locator.first !== 'function') return;
    const first = locator.first();
    if (!first || typeof first.waitFor !== 'function') return;
    try {
      await first.waitFor({ state, timeout: this.waitTimeout });
    } catch {
      // 元素未如期出现时交给调用方的 count 结果处理
    }
  }

  /** 跟踪在途请求，便于 currentUrl 判断提交类异步动作是否已落定。 */
  _attachRequestTracking() {
    const page = this.page;
    if (!page || typeof page.on !== 'function' || this._trackingPage === page) return;
    this._trackingPage = page;
    this._pendingRequests = 0;
    page.on('request', () => { this._pendingRequests += 1; });
    const done = () => { this._pendingRequests = Math.max(0, this._pendingRequests - 1); };
    page.on('requestfinished', done);
    page.on('requestfailed', done);
  }

  /** 惰性启动 chromium；可被注入 browser/page 以便测试。幂等。 */
  async init() {
    if (this.page) { this._attachRequestTracking(); return; }
    const { chromium } = await import('playwright');
    if (!this.browser) this.browser = await chromium.launch(this.launchOptions);
    if (!this.context) this.context = await this.browser.newContext();
    if (process.env.PIPELINE_ALLOWED_URL_SUFFIXES && typeof this.context.route === 'function') {
      // route 在发起网络请求前生效，覆盖初始导航、iframe 与重定向；普通静态资源不受限制。
      await this.context.route('**/*', (route) => {
        const request = route.request();
        if (request.isNavigationRequest() && !isServerNavigationAllowed(request.url())) {
          return route.abort('accessdenied');
        }
        return route.continue();
      });
    }
    if (!this.page) this.page = await this.context.newPage();
    this._attachRequestTracking();
  }

  async open({ url } = {}) {
    if (!this.page) await this.init();
    this.actionLog.push({ action: 'open', url });
    return this.page.goto(url);
  }

  /** 读取“显示的文字锚点”，规则见文件头注释。 */
  async readText(target) {
    if (!this.page) await this.init();
    const locator = toPlaywrightLocator(this.page, target);
    let count = await locator.count();
    if (count === 0) {
      await this._waitForLocator(locator, 'visible');
      count = await locator.count();
    }
    if (count === 0) return '';
    const el = locator.first();

    if (target.label !== undefined) {
      const id = await el.getAttribute('id');
      if (id) {
        const labelled = this.page.locator(`label[for="${id.replace(/"/g, '\\"')}"]`).first();
        if (await labelled.count()) return normalizeText(await labelled.innerText());
      }
      const wrapping = el.locator('xpath=ancestor::label[1]').first();
      if (await wrapping.count()) return normalizeText(await wrapping.innerText());
      const aria = await el.getAttribute('aria-label');
      return normalizeText(aria ?? '');
    }

    if (target.placeholder !== undefined) {
      return normalizeText((await el.getAttribute('placeholder')) ?? '');
    }

    return normalizeText(await el.innerText());
  }

  /** 匹配数量（去掉 nth 再数，避免 nth 把歧义隐藏成 1）。 */
  async count(target) {
    if (!this.page) await this.init();
    const base = { ...target };
    delete base.nth;
    const locator = toPlaywrightLocator(this.page, base);
    const initial = await locator.count();
    if (initial > 0) return initial;
    await this._waitForLocator(locator, 'attached');
    return locator.count();
  }

  async screenshot() {
    if (!this.page) await this.init();
    return this.page.screenshot();
  }

  /** 读取 target 匹配到的所有元素的可见文本（去掉 nth 以捕获全部）。 */
  async capture(target) {
    if (!this.page) await this.init();
    const base = { ...target };
    delete base.nth;
    const locator = toPlaywrightLocator(this.page, base);
    const texts = await locator.allInnerTexts();
    if (texts.length === 0) {
      await this._waitForLocator(locator, 'attached');
      return locator.allInnerTexts();
    }
    return texts;
  }

  async currentUrl() {
    if (!this.page) return '';
    try {
      await this.page.waitForLoadState('domcontentloaded');
    } catch {}
    const budget = this.waitTimeout;
    if (budget <= 0 || typeof this.page.url !== 'function') return this.page.url();
    const deadline = Date.now() + budget;
    try {
      await this.page.waitForLoadState('networkidle', { timeout: Math.min(budget, NETWORKIDLE_CAP_MS) });
    } catch {}
    let last = this.page.url();
    let quiet = 0;
    const pendingDeadline = Math.min(deadline, Date.now() + NETWORKIDLE_CAP_MS);
    while (Date.now() < deadline
      && (quiet < URL_QUIET_SAMPLES
        || (this._pendingRequests > 0 && Date.now() < pendingDeadline))) {
      await new Promise((r) => setTimeout(r, URL_POLL_MS));
      const cur = this.page.url();
      if (cur === last) quiet += 1;
      else { last = cur; quiet = 0; }
    }
    return last;
  }

  async _click(step) { return toPlaywrightLocator(this.page, step.target).click(); }

  async _fill(step) {
    return toPlaywrightLocator(this.page, step.target).fill(String(step.value));
  }

  async _type(step) {
    const locator = toPlaywrightLocator(this.page, step.target);
    if (typeof locator.pressSequentially === 'function') {
      return locator.pressSequentially(String(step.value));
    }
    return locator.type(String(step.value));
  }

  async _select(step) {
    const values = (step.values ?? [step.value]).map(String);
    return toPlaywrightLocator(this.page, step.target).selectOption(values);
  }

  async _select_custom(step) {
    return selectCustomOption(this.page, step, step.dropdown);
  }

  /** 按运行时值集合在静态表头列中扫描行并勾选复选框。 */
  async _check_by_values(step) {
    const m = step.match;
    const details = { stepId: step.id, seq: step.seq };
    const headerTexts = await this.page.locator(m.header_css).allInnerTexts();
    const headers = headerTexts.map(normalizeText);
    const expectedHeader = normalizeText(m.value_header);
    const idxs = [];
    headers.forEach((h, i) => { if (h === expectedHeader) idxs.push(i); });
    if (idxs.length === 0) {
      throw new DriverError(`未找到列: ${m.value_header}`, {
        ...details, expected: m.value_header, actual: headers.join(' | ') || '(无表头)',
      });
    }
    if (idxs.length > 1) {
      throw new AmbiguousTargetError(`列 "${m.value_header}" 在 ${m.header_css} 中重复出现 ${idxs.length} 次`, {
        ...details, count: idxs.length, expected: m.value_header,
      });
    }
    const idx = idxs[0];
    const rowLoc = toPlaywrightLocator(this.page, m.row);
    let n = await rowLoc.count();
    if (n === 0) await this._waitForLocator(rowLoc, 'attached');
    n = await rowLoc.count();
    const rows = [];
    for (let i = 0; i < n; i += 1) {
      const row = rowLoc.nth(i);
      const cell = row.locator('th, td, [role=gridcell]').nth(idx);
      rows.push({
        text: normalizeText(await cell.innerText()),
        checkbox: row.locator(m.checkbox_css),
      });
    }

    for (const value of step.match_values) {
      if (m.value_pattern && !new RegExp(m.value_pattern).test(value)) {
        throw new DriverError(`值不符合 value_pattern: ${value} (${step.id})`,
          { ...details, value, expected: m.value_pattern });
      }
      const hits = rows.filter((r) => (m.contains ? r.text.includes(value) : r.text === value));
      if (hits.length === 0) {
        throw new TextMismatchError(`未找到匹配行 (${step.id}): 期望 "${value}"，实际 "(no row)"`,
          { ...details, expected: value, actual: '(no row)' });
      }
      if (hits.length > 1 && !m.pick) {
        throw new AmbiguousTargetError(`值 "${value}" 命中 ${hits.length} 行 (${step.id})，需指定 pick`,
          { ...details, count: hits.length, value });
      }
      const chosen = m.pick === 'first' ? [hits[0]]
        : m.pick === 'last' ? [hits.at(-1)]
          : m.pick === 'all' ? hits
            : [hits[0]];
      for (const row of chosen) await row.checkbox.check();
    }
    return { checked: step.match_values.length };
  }

  /**
   * capture_text: content_css 要求唯一；缺省时读取 target 全部匹配文本并以 \n 连接。
   * 绝不写正文进 actionLog。
   */
  async _capture_text(step) {
    if (!this.page) await this.init();
    const details = { stepId: step.id, seq: step.seq };
    const locator = step.content_css !== undefined
      ? this.page.locator(step.content_css)
      : toPlaywrightLocator(this.page, step.target);
    let count = await locator.count();
    if (count === 0) {
      await this._waitForLocator(locator, 'attached');
      count = await locator.count();
    }
    if (count === 0) {
      throw new DriverError(`capture_text 未找到内容 (${step.id})`, details);
    }
    if (step.content_css !== undefined) {
      if (count > 1) {
        throw new AmbiguousTargetError(
          `capture_text 内容不唯一 (${step.id})：命中 ${count} 个元素`,
          { ...details, count },
        );
      }
      // SPA 正文常「先挂载元素、后异步填充文字」：等待 innerText 非空，
      // 避免把空壳读成空输出；等待预算受 waitTimeout 约束，超时返回当前文本。
      const deadline = Date.now() + Math.max(0, this.waitTimeout);
      let text = await locator.innerText();
      while (!text.trim() && this.waitTimeout > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
        text = await locator.innerText();
      }
      return { text, outputKey: step.output ?? step.save };
    }
    const texts = typeof locator.allInnerTexts === 'function'
      ? await locator.allInnerTexts() : [await locator.innerText()];
    return { text: texts.join('\n'), outputKey: step.output ?? step.save };
  }

  /** upload: 通过静态 file_css 指向唯一 input[type=file] 执行 setInputFiles。 */
  async _upload(step) {
    if (!this.page) await this.init();
    const details = { stepId: step.id, seq: step.seq };
    const locator = this.page.locator(step.file_css);
    if (typeof locator.setInputFiles !== 'function') {
      throw new DriverError('playwright 不支持 upload（locator.setInputFiles 不可用）',
        { ...details, errorCode: 'UNSUPPORTED' });
    }
    let count = await locator.count();
    if (count === 0) {
      await this._waitForLocator(locator, 'attached');
      count = await locator.count();
    }
    if (count === 0) {
      throw new DriverError(`upload 未找到文件输入控件 (${step.id}): ${step.file_css}`, details);
    }
    if (count > 1) {
      throw new AmbiguousTargetError(
        `upload 文件输入控件不唯一 (${step.id})：命中 ${count} 个元素`,
        { ...details, count },
      );
    }
    try {
      await locator.setInputFiles(String(step.value));
    } catch (err) {
      const reason = redactFilePath(err?.message ?? String(err));
      throw new DriverError(`upload 失败 (${step.id}): ${reason}`, { ...details, cause: reason });
    }
    return { uploaded: true };
  }

  async _check(step) { return toPlaywrightLocator(this.page, step.target).check(); }
  async _uncheck(step) { return toPlaywrightLocator(this.page, step.target).uncheck(); }
  async _press(step) { return this.page.keyboard.press(String(step.key)); }
  async _hover(step) { return toPlaywrightLocator(this.page, step.target).hover(); }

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
    const result = await super.perform(step);
    // 动作后等待 SPA 异步请求与局部渲染落定，避免下一步读取到旧页面状态。
    if (this.waitTimeout > 0) {
      const started = Date.now();
      if (typeof this.page?.waitForLoadState === 'function') {
        try {
          await this.page.waitForLoadState('networkidle', {
            timeout: Math.min(this.waitTimeout, NETWORKIDLE_CAP_MS),
          });
        } catch {}
      }
      const remaining = Math.min(this.waitTimeout, ACTION_SETTLE_MS) - (Date.now() - started);
      if (remaining > 0) await new Promise((r) => setTimeout(r, remaining));
    }
    return result;
  }

  async close() {
    if (this.browser) await this.browser.close();
    this.browser = null;
    this.page = null;
    this.context = null;
  }
}
