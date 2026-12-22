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

export class PlaywrightDriver extends Driver {
  constructor({ browser, page, launchOptions } = {}) {
    super();
    this.name = 'playwright';
    this.browser = browser || null;
    this.page = page || null;
    this.context = null;
    this.launchOptions = launchOptions || { headless: true };
    this.actionLog = [];
  }

  /** 惰性启动 chromium；可被注入 browser/page 以便测试。幂等。 */
  async init() {
    if (this.page) return;
    const { chromium } = await import('playwright');
    if (!this.browser) this.browser = await chromium.launch(this.launchOptions);
    if (!this.context) this.context = await this.browser.newContext();
    if (!this.page) this.page = await this.context.newPage();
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
    const count = await locator.count();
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
    return toPlaywrightLocator(this.page, base).count();
  }

  async screenshot() {
    if (!this.page) await this.init();
    return this.page.screenshot();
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
      value: step.value,
      values: step.values,
      key: step.key,
    });
    return super.perform(step);
  }

  async close() {
    if (this.browser) await this.browser.close();
    this.browser = null;
    this.page = null;
    this.context = null;
  }
}
