/**
 * 可注入 fake driver：单测确定性，无浏览器/无 opencli。
 *
 * - texts:   { id -> string | string[] }，数组时按调用次数依次取值（测文字变化）
 * - counts:  { id -> number }，默认 1
 * - actionLog: 传入数组则记录每次 open/动作
 * - failBackend: true 时 open/动作抛 BackendUnavailableError（模拟 opencli 不可用）
 * - reviewHook: 可选函数，screenshot 时调用（便于测试注入副作用）
 * - captureResults: capture() 返回的文本数组（默认 []）
 */

import { Driver } from './driver.js';
import { BackendUnavailableError } from '../errors.js';

export class FakeDriver extends Driver {
  constructor({
    texts = {},
    counts = {},
    actionLog = null,
    screenshotBuffer = Buffer.from('fake-screenshot'),
    failBackend = false,
    reviewHook = null,
    captureResults = [],
    name = 'fake',
  } = {}) {
    super();
    this.name = name;
    this.texts = texts;
    this.counts = counts;
    this.actionLog = actionLog;
    this.screenshotBuffer = screenshotBuffer;
    this.failBackend = failBackend;
    this.reviewHook = reviewHook;
    this.captureResults = captureResults;
    this._textCalls = {};
    this.lastUrl = '';
    this.closed = false;
  }

  static fromPlan(plan, extra = {}) {
    const texts = {};
    const counts = {};
    for (const step of plan.steps || []) {
      if (step.action === 'open') continue;
      texts[step.id] = step.text;
      counts[step.id] = 1;
    }
    return new FakeDriver({ texts, counts, ...extra });
  }

  async open({ url } = {}) {
    if (this.failBackend) throw new BackendUnavailableError('fake: backend unavailable');
    this.lastUrl = url ?? '';
    this.actionLog?.push({ action: 'open', url });
  }

  async readText(_target, step) {
    const id = step?.id;
    const raw = this.texts[id];
    if (Array.isArray(raw)) {
      const i = this._textCalls[id] ?? 0;
      this._textCalls[id] = i + 1;
      return raw[Math.min(i, raw.length - 1)];
    }
    return raw ?? '';
  }

  async count(_target, step) {
    const id = step?.id;
    return this.counts[id] ?? 1;
  }

  async screenshot() {
    this.reviewHook?.();
    return this.screenshotBuffer;
  }

  async capture(target) {
    if (this.failBackend) throw new BackendUnavailableError('fake: backend unavailable');
    this.actionLog?.push({ action: 'capture', target });
    return this.captureResults;
  }

  async currentUrl() {
    return this.lastUrl;
  }

  async perform(step) {
    if (this.failBackend) throw new BackendUnavailableError('fake: backend unavailable');
    this.actionLog?.push({
      action: step.action,
      stepId: step.id,
      seq: step.seq,
      target: step.target,
      value: step.value,
      values: step.values,
      key: step.key,
    });
  }

  async close() {
    this.closed = true;
  }
}
