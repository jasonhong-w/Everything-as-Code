/**
 * 可注入 fake driver：单测确定性，无浏览器/无 opencli。
 *
 * - texts:   { id -> string | string[] }，数组时按调用次数依次取值（测文字变化）
 * - counts:  { id -> number }，默认 1
 * - actionLog: 传入数组则记录每次 open/动作
 * - failBackend: true 时 open/动作抛 BackendUnavailableError（模拟 opencli 不可用）
 * - reviewHook: 可选函数，screenshot 时调用（便于测试注入副作用）
 * - captureResults: capture() 返回的文本数组（默认 []）
 * - matchRows: check_by_values 的行文本数组，元素可为字符串或 {text}
 * - matchCheckFailure: 注入 check_by_values 的失败（'TEXT_MISMATCH' / 'AMBIGUOUS' /
 *   'DRIVER' / Error 实例）
 * - captureTextResults: { id -> string | {text, outputKey} }，capture_text 返回值
 * - captureTextFailure / uploadFailure: 注入失败（'DRIVER' / 'AMBIGUOUS' / 数字 / Error）
 */

import { Driver } from './driver.js';
import {
  BackendUnavailableError, DriverError, TextMismatchError, AmbiguousTargetError,
} from '../errors.js';

export class FakeDriver extends Driver {
  constructor({
    texts = {},
    counts = {},
    actionLog = null,
    screenshotBuffer = Buffer.from('fake-screenshot'),
    failBackend = false,
    reviewHook = null,
    captureResults = [],
    matchRows = [],
    matchCheckFailure = null,
    captureTextResults = {},
    captureTextFailure = null,
    uploadFailure = null,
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
    this.matchRows = matchRows;
    this.matchCheckFailure = matchCheckFailure;
    this.captureTextResults = captureTextResults;
    this.captureTextFailure = captureTextFailure;
    this.uploadFailure = uploadFailure;
    this._textCalls = {};
    this.lastUrl = '';
    this.closed = false;
  }

  static fromPlan(plan, extra = {}) {
    const texts = {};
    const counts = {};
    for (const step of plan.steps || []) {
      if (step.action === 'open') continue;
      if (step.text !== undefined) texts[step.id] = step.text;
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

  /** 与 PlaywrightDriver._check_by_values 相同的 pick / contains / value_pattern 语义。 */
  _simulateCheckByValues(step) {
    const details = { stepId: step.id, seq: step.seq };
    const m = step.match;
    if (this.matchCheckFailure instanceof Error) throw this.matchCheckFailure;
    if (this.matchCheckFailure === 'TEXT_MISMATCH') {
      throw new TextMismatchError(`fake: 未找到匹配行 (${step.id})`, { ...details, actual: '(no row)' });
    }
    if (this.matchCheckFailure === 'AMBIGUOUS') {
      throw new AmbiguousTargetError(`fake: 匹配行不唯一 (${step.id})`, { ...details, count: 2 });
    }
    if (this.matchCheckFailure === 'DRIVER') {
      throw new DriverError(`fake: check_by_values 失败 (${step.id})`, details);
    }
    const rows = this.matchRows.map((r) => (typeof r === 'string' ? { text: r } : r));
    const matched = [];
    const checked = [];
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
      matched.push(...hits.map((r) => r.text));
      const chosen = m.pick === 'first' ? [hits[0]]
        : m.pick === 'last' ? [hits.at(-1)]
          : m.pick === 'all' ? hits
            : [hits[0]];
      checked.push(...chosen.map((r) => r.text));
    }
    return { matched, checked };
  }

  _injectedFailure(failure, action, step) {
    if (!failure) return;
    if (failure instanceof Error) throw failure;
    if (failure === 'AMBIGUOUS' || failure === 11) {
      throw new AmbiguousTargetError(`fake: ${action} 目标不唯一 (${step.id})`,
        { stepId: step.id, seq: step.seq, count: 2 });
    }
    if (failure === 'TEXT_MISMATCH' || failure === 10) {
      throw new TextMismatchError(`fake: ${action} 文字不匹配 (${step.id})`,
        { stepId: step.id, seq: step.seq });
    }
    throw new DriverError(`fake: ${action} 失败 (${step.id})`,
      { stepId: step.id, seq: step.seq, errorCode: failure === 'UNSUPPORTED' ? 'UNSUPPORTED' : undefined });
  }

  async _capture_text(step) {
    if (this.failBackend) throw new BackendUnavailableError('fake: backend unavailable');
    this._injectedFailure(this.captureTextFailure, 'capture_text', step);
    const raw = this.captureTextResults[step.id];
    const text = typeof raw === 'string' ? raw : String(raw?.text ?? '');
    return { text, outputKey: raw?.outputKey ?? step.output ?? step.save };
  }

  async _upload(step) {
    if (this.failBackend) throw new BackendUnavailableError('fake: backend unavailable');
    this.actionLog?.push({
      action: 'upload',
      stepId: step.id,
      seq: step.seq,
      target: step.target,
      file_css: step.file_css,
      value: '[redacted-file-path]',
    });
    this._injectedFailure(this.uploadFailure, 'upload', step);
    return { uploaded: true };
  }

  async perform(step) {
    if (this.failBackend) throw new BackendUnavailableError('fake: backend unavailable');
    if (step.action === 'check_by_values') {
      const { matched, checked } = this._simulateCheckByValues(step);
      this.actionLog?.push({
        action: 'check_by_values',
        stepId: step.id,
        seq: step.seq,
        values: step.match_values,
        matched,
        checked,
        pick: step.match?.pick,
      });
      return;
    }
    if (step.action === 'upload') return this._upload(step);
    this.actionLog?.push({
      action: step.action,
      stepId: step.id,
      seq: step.seq,
      target: step.target,
      value: step.value,
      values: step.values,
      key: step.key,
      ...(step.action === 'capture_text'
        ? { content_css: step.content_css, outputKey: step.output ?? step.save } : {}),
    });
    if (step.action === 'capture_text') return this._capture_text(step);
  }

  async close() {
    this.closed = true;
  }
}
