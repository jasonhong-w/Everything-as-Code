/**
 * Vision 结构化复核客户端。
 *
 * 关键约束：
 *   - 只解析 choices[0].message.content，完全忽略 reasoning_content。
 *   - content 为空或 finish_reason === 'length' 视为解析失败并给出明确 hint。
 *   - 严格校验 has_error(布尔) / message(字符串)。
 */

import { DEFAULT_LLM } from './config.js';

// 仅在 HTTP 错误响应体/错误码上做“不支持 vision”启发式；
// 正常成功的 content 绝不做子串匹配（正常描述里可能含 vision/unsupported 等词）。
const HTTP_VISION_ERROR_RE = /image_url|invalid_image|does not support image|vision.*(not support|unsupported)|(unsupported|not support).*vision/i;
const VISION_ERROR_CODES = new Set([
  'invalid_request_error', 'unsupported_media_type', 'unsupported_image', 'image_not_supported',
]);
const TOKEN_HINT = '增大 max_tokens（建议 ≥1200）或改用 hy4-flash';

function detectVisionUnsupported(responseText) {
  if (HTTP_VISION_ERROR_RE.test(responseText)) return true;
  try {
    const obj = JSON.parse(responseText);
    const code = obj?.error?.code ?? obj?.code;
    return typeof code === 'string' && VISION_ERROR_CODES.has(code.toLowerCase());
  } catch {
    return false;
  }
}

/** LLM 响应解析/校验失败。 */
export class ReviewParseError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ReviewParseError';
    Object.assign(this, details); // hint / model / finishReason / raw / cause
  }
}

/** 去掉 ```json ... ``` 围栏。 */
function stripFences(raw) {
  let s = String(raw ?? '').trim();
  const fence = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) s = fence[1].trim();
  return s;
}

/**
 * 严格解析复核 JSON。
 * @returns {{has_error:boolean, message:string}}
 */
export function parseReviewResponse(raw) {
  let obj;
  try {
    obj = JSON.parse(stripFences(raw));
  } catch (err) {
    throw new ReviewParseError(`复核响应不是合法 JSON: ${err.message}`, { raw, cause: err });
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new ReviewParseError('复核响应必须是 JSON 对象', { raw });
  }
  if (typeof obj.has_error !== 'boolean') {
    throw new ReviewParseError('复核响应 has_error 必须是布尔值', { raw });
  }
  if (obj.message !== undefined && obj.message !== null && typeof obj.message !== 'string') {
    throw new ReviewParseError('复核响应 message 必须是字符串', { raw });
  }

  let message = typeof obj.message === 'string' ? obj.message : '';
  if (!obj.has_error && !message) message = '';
  if (obj.has_error && !message) message = 'LLM 报告异常但未提供详情';
  return { has_error: obj.has_error, message };
}

const SYSTEM_PROMPT = [
  '你是 UI 自动化测试的截图复核助手。',
  '根据截图判断：在给定动作执行后，页面是否出现与预期不符的异常（例如报错弹窗、错误提示、',
  '跳到错误页、登录失败、元素未生效、加载失败、验证码/风控拦截等）。',
  '只输出一个 JSON 对象，不要输出任何其他文字或 Markdown：',
  '{"has_error": boolean, "message": string}',
  '无异常时 has_error=false 并用一句话简述页面状态；有异常时 has_error=true 并描述异常内容。',
].join('\n');

/** 构造 user prompt（含步骤上下文）。 */
export function buildReviewPrompt({ step = {}, expectedText, action } = {}) {
  const act = action ?? step.action ?? '(unknown)';
  const text = expectedText ?? step.text ?? '(none)';
  return [
    `步骤 id: ${step.id ?? '(unknown)'}`,
    `动作: ${act}`,
    `预期显示文字锚点: ${text}`,
    '请复核紧随其后的截图，并按要求输出 JSON。',
  ].join('\n');
}

function makeTimeoutSignal(timeoutMs) {
  if (!timeoutMs || timeoutMs <= 0) return { signal: undefined, clear() {} };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

/** Vision 客户端。fetchImpl 可注入以便测试。 */
export class LlmVisionClient {
  constructor({
    baseURL,
    apiKey,
    model = DEFAULT_LLM.model,
    maxTokens = DEFAULT_LLM.maxTokens,
    fetchImpl = fetch,
    timeoutMs = 30000,
  } = {}) {
    this.baseURL = String(baseURL ?? '').replace(/\/$/, '');
    this.apiKey = apiKey ?? null;
    this.model = model;
    this.maxTokens = maxTokens;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async review({ screenshotBuffer, prompt }) {
    if (!this.apiKey) throw new Error('LlmVisionClient 缺少 apiKey');
    if (!Buffer.isBuffer(screenshotBuffer)) {
      throw new Error('screenshotBuffer 必须是 Buffer');
    }

    const body = {
      model: this.model,
      max_tokens: this.maxTokens,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: String(prompt ?? '') },
            {
              type: 'image_url',
              image_url: { url: `data:image/png;base64,${screenshotBuffer.toString('base64')}` },
            },
          ],
        },
      ],
    };

    const { signal, clear } = makeTimeoutSignal(this.timeoutMs);
    let response;
    let responseText;
    try {
      response = await this.fetchImpl(`${this.baseURL}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      });
      responseText = await response.text();
    } catch (err) {
      throw err; // 网络/超时错误交给 review.js 处理
    } finally {
      clear();
    }

    if (!response.ok) {
      if (detectVisionUnsupported(responseText)) {
        throw new ReviewParseError(
          `LLM 网关似乎不支持 vision: ${responseText.slice(0, 300)}`,
          { hint: '建议设置 LLM_MODEL=hy4-flash', raw: responseText },
        );
      }
      throw new Error(`LLM HTTP ${response.status}: ${responseText.slice(0, 300)}`);
    }

    let parsed;
    try {
      parsed = JSON.parse(responseText);
    } catch (err) {
      throw new ReviewParseError(`LLM 响应不是合法 JSON: ${err.message}`, { raw: responseText, cause: err });
    }

    const choices = parsed?.choices;
    if (!Array.isArray(choices) || choices.length === 0) {
      throw new ReviewParseError('LLM 响应缺少 choices', { raw: responseText });
    }
    const choice = choices[0] || {};
    const message = choice.message;
    if (!message || typeof message !== 'object') {
      throw new ReviewParseError('LLM 响应缺少 message', { raw: responseText });
    }
    const finishReason = choice.finish_reason;
    // 注意：完全忽略 message.reasoning_content。
    const content = message.content;

    if (typeof content !== 'string' || !content.trim() || finishReason === 'length') {
      throw new ReviewParseError(
        `LLM 复核内容为空或被截断（finish_reason=${finishReason}）。${TOKEN_HINT}`,
        { model: this.model, finishReason, raw: responseText },
      );
    }

    const result = parseReviewResponse(content);
    return { ...result, raw: content, finishReason };
  }
}

export { DEFAULT_LLM };
