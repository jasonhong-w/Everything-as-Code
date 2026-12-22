import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveLlmConfig,
  stripJsoncComments,
  DEFAULT_BASE_URL,
  DEFAULT_LLM,
} from '../src/config.js';

test('JSONC 注释剥离（保留字符串里的 // 与花括号逗号）', () => {
  const raw = `{
    // 注释
    "url": "https://x/y//z", /* 块注释 */
    "key": "abc",
  }`;
  const cleaned = stripJsoncComments(raw);
  const obj = JSON.parse(cleaned);
  assert.equal(obj.url, 'https://x/y//z');
  assert.equal(obj.key, 'abc');
});

test('四级优先级：cli > env > opencode > MY_MODEL_API_KEY', () => {
  const cfg = resolveLlmConfig({
    cliOptions: { apiKey: 'cli-key', model: 'cli-model', maxTokens: 777, baseUrl: 'http://cli' },
    env: { OPENAI_API_KEY: 'env-key', LLM_MODEL: 'env-model', LLM_MAX_TOKENS: '888', OPENAI_BASE_URL: 'http://env' },
    opencodeConfig: { apiKey: 'oc-key', baseURL: 'http://oc' },
  });
  assert.equal(cfg.apiKey, 'cli-key');
  assert.equal(cfg.model, 'cli-model');
  assert.equal(cfg.maxTokens, 777);
  assert.equal(cfg.baseURL, 'http://cli');
  assert.equal(cfg.source.apiKey, 'cli');
  assert.equal(cfg.source.baseURL, 'cli');
});

test('env 覆盖 opencode；opencode 作为兜底', () => {
  const cfg = resolveLlmConfig({
    env: { OPENAI_API_KEY: 'env-key' },
    opencodeConfig: { apiKey: 'oc-key', baseURL: 'http://oc' },
  });
  assert.equal(cfg.apiKey, 'env-key');
  assert.equal(cfg.baseURL, 'http://oc');

  const cfg2 = resolveLlmConfig({ env: {}, opencodeConfig: { apiKey: 'oc-key' } });
  assert.equal(cfg2.apiKey, 'oc-key');
  assert.equal(cfg2.source.apiKey, 'opencode');
});

test('无 key 返回 apiKey:null，默认值正确', () => {
  const cfg = resolveLlmConfig({ env: {}, opencodeConfig: {} });
  assert.equal(cfg.apiKey, null);
  assert.equal(cfg.baseURL, DEFAULT_BASE_URL);
  assert.equal(cfg.model, DEFAULT_LLM.model);
  assert.equal(cfg.maxTokens, DEFAULT_LLM.maxTokens);
});

test('MY_MODEL_API_KEY 回退', () => {
  const cfg = resolveLlmConfig({ env: { MY_MODEL_API_KEY: 'envkey-123' }, opencodeConfig: {} });
  assert.equal(cfg.apiKey, 'envkey-123');
  assert.equal(cfg.source.apiKey, 'env:MY_MODEL_API_KEY');
});

test('hy4 显式选择时 maxTokens 下限提到 2048；从文件读取 JSONC', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
  const path = join(dir, 'opencode.jsonc');
  writeFileSync(path, `{
    // 网关配置
    "providers": { "team-api": { "settings": {
      "baseURL": "https://gw.example/v1",
      "apiKey": "file-key"
    } } }
  }`, 'utf8');
  const cfg = resolveLlmConfig({
    env: { LLM_MODEL: 'hy4', LLM_MAX_TOKENS: '100' },
    opencodePath: path,
  });
  assert.equal(cfg.apiKey, 'file-key');
  assert.equal(cfg.baseURL, 'https://gw.example/v1');
  assert.equal(cfg.maxTokens, 2048);
});
