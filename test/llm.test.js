import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LlmVisionClient,
  parseReviewResponse,
  buildReviewPrompt,
  ReviewParseError,
} from '../src/llm.js';

function mockFetch({ status = 200, ok = true, body }) {
  return async (url, init) => {
    mockFetch.lastInit = init;
    return {
      ok,
      status,
      async text() {
        return typeof body === 'string' ? body : JSON.stringify(body);
      },
    };
  };
}
function completion(content, finishReason = 'stop', extras = {}) {
  return { choices: [{ message: { content, ...extras }, finish_reason: finishReason }] };
}
function client(fetchImpl) {
  return new LlmVisionClient({ baseURL: 'https://gw/v1/', apiKey: 'k', model: 'hy4-flash', maxTokens: 1200, fetchImpl });
}
const shot = Buffer.from('png');

test('只取 content，忽略 reasoning_content', async () => {
  const c = client(mockFetch({
    body: completion('{"has_error":false,"message":"ok"}', 'stop', { reasoning_content: '很长的推理...' }),
  }));
  const r = await c.review({ screenshotBuffer: shot, prompt: '复核' });
  assert.deepEqual(r.has_error, false);
  assert.equal(r.message, 'ok');
  assert.equal(r.finishReason, 'stop');
  // 校验请求体确实用了 vision image_url + json_object
  const init = mockFetch.lastInit;
  const body = JSON.parse(init.body);
  assert.equal(body.response_format.type, 'json_object');
  assert.equal(body.messages[1].content[1].type, 'image_url');
  assert.match(body.messages[1].content[1].image_url.url, /^data:image\/png;base64,/);
  assert.equal(init.headers.Authorization, 'Bearer k');
});

test('兼容 ```json 围栏', async () => {
  const c = client(mockFetch({ body: completion('```json\n{"has_error":false,"message":"正常"}\n```') }));
  const r = await c.review({ screenshotBuffer: shot, prompt: 'x' });
  assert.equal(r.has_error, false);
  assert.equal(r.message, '正常');
});

test('空 content 与 finish_reason=length -> ReviewParseError 并给 hint', async () => {
  const c1 = client(mockFetch({ body: completion('') }));
  await assert.rejects(
    () => c1.review({ screenshotBuffer: shot, prompt: 'x' }),
    (e) => e instanceof ReviewParseError && /max_tokens|hy4-flash/.test(e.message) && e.model === 'hy4-flash',
  );

  const c2 = client(mockFetch({ body: completion('{"has_error":false,"message":"x"}', 'length') }));
  await assert.rejects(
    () => c2.review({ screenshotBuffer: shot, prompt: 'x' }),
    (e) => e instanceof ReviewParseError && e.finishReason === 'length',
  );
});

test('严格字段校验', () => {
  assert.throws(() => parseReviewResponse('{"has_error":"false"}'), ReviewParseError);
  assert.throws(() => parseReviewResponse('{"has_error":false,"message":123}'), ReviewParseError);
  assert.deepEqual(parseReviewResponse('{"has_error":false}'), { has_error: false, message: '' });
  assert.deepEqual(parseReviewResponse('{"has_error":true}'), {
    has_error: true, message: 'LLM 报告异常但未提供详情',
  });
  assert.deepEqual(parseReviewResponse('{"has_error":true,"message":"弹窗报错"}'), {
    has_error: true, message: '弹窗报错',
  });
});

test('HTTP 错误体中的不支持 vision 信号 -> 带 LLM_MODEL=hy4-flash hint 的 ReviewParseError', async () => {
  const c = client(mockFetch({
    ok: false, status: 400,
    body: { error: { message: 'image_url is not supported by this model' } },
  }));
  await assert.rejects(
    () => c.review({ screenshotBuffer: shot, prompt: 'x' }),
    (e) => e instanceof ReviewParseError && /LLM_MODEL=hy4-flash/.test(e.hint),
  );

  const c2 = client(mockFetch({
    ok: false, status: 400,
    body: { error: { code: 'unsupported_media_type', message: 'bad' } },
  }));
  await assert.rejects(
    () => c2.review({ screenshotBuffer: shot, prompt: 'x' }),
    (e) => e instanceof ReviewParseError && /LLM_MODEL=hy4-flash/.test(e.hint),
  );
});

test('成功 content 含 vision/unsupported 等词不误判', async () => {
  const msg = '页面正常，无 vision 或 unsupported 异常';
  const c = client(mockFetch({ body: completion(JSON.stringify({ has_error: false, message: msg })) }));
  const r = await c.review({ screenshotBuffer: shot, prompt: 'x' });
  assert.equal(r.has_error, false);
  assert.equal(r.message, msg);
});

test('has_error=true 正常解析', async () => {
  const c = client(mockFetch({ body: completion('{"has_error":true,"message":"登录失败提示"}') }));
  const r = await c.review({ screenshotBuffer: shot, prompt: 'x' });
  assert.equal(r.has_error, true);
  assert.equal(r.message, '登录失败提示');
});

test('buildReviewPrompt 含动作与预期文字', () => {
  const p = buildReviewPrompt({ step: { id: 's1' }, action: 'click', expectedText: '登录' });
  assert.match(p, /click/);
  assert.match(p, /登录/);
  assert.match(p, /s1/);
});
