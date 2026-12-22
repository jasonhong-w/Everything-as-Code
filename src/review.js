/**
 * AI 复核环节：每次交互动作后截图发给 LLM，结构化判断是否有异常。
 *
 * 三情形：
 *   1. has_error === true  -> 必中断（与 failOpen 无关）。
 *   2. LLM 调用失败        -> failOpen=true 放行并警告；否则 AIReviewError 中断。
 *   3. mode=off / 无 llm   -> 跳过。
 */

import { AIReviewError } from './errors.js';
import { buildReviewPrompt } from './llm.js';

export async function aiReviewStep({ driver, llm, step, config = {}, logger = console } = {}) {
  const mode = config.mode ?? 'auto';
  if (mode === 'off') return { skipped: true, reason: 'OFF' };
  if (!llm) return { skipped: true, reason: 'NO_API_KEY' };

  const prompt = buildReviewPrompt({
    step,
    expectedText: step?.text,
    action: step?.action,
  });

  let result;
  try {
    const screenshotBuffer = await driver.screenshot();
    result = await llm.review({ screenshotBuffer, prompt });
  } catch (err) {
    if (config.failOpen === true) {
      logger?.warn?.(`[ai-review] 复核失败，按 fail_open 放行: ${err.message}`);
      return { skipped: true, reason: 'LLM_ERROR', cause: err?.message ?? String(err) };
    }
    throw new AIReviewError(`AI 复核调用失败: ${err.message}`, {
      stepId: step?.id,
      seq: step?.seq,
      cause: err,
      category: 'LLM_FAILURE',
    });
  }

  if (result?.has_error === true) {
    throw new AIReviewError(result.message || 'LLM 报告异常', {
      stepId: step?.id,
      seq: step?.seq,
      raw: result.raw,
    });
  }

  return { has_error: false, message: result?.message ?? '', raw: result?.raw };
}
