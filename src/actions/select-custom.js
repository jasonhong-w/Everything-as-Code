/**
 * antd 自定义下拉点选（select_custom）的共享执行逻辑。
 *
 * PlaywrightDriver._select_custom 与 author-session.mjs 的 executeStep 共用此函数，
 * 避免录制期与运行期行为漂移。
 */

import { toPlaywrightLocator, normalizeText } from '../locator.js';
import { DEFAULT_ANTD_DROPDOWN } from '../schema.js';
import { TextMismatchError, AmbiguousTargetError } from '../errors.js';

/**
 * 点开自定义下拉 → 等 dropdown 容器可见 → 按 normalizeText 精确匹配选项文字并点击。
 * 0 命中 → TextMismatchError(10)；>1 → AmbiguousTargetError(11)；唯一 → click。
 */
export async function selectCustomOption(page, step, dropdown = DEFAULT_ANTD_DROPDOWN) {
  const d = dropdown ?? DEFAULT_ANTD_DROPDOWN;
  const trigger = toPlaywrightLocator(page, step.target);
  await trigger.click();

  const container = page.locator(d.container_css);
  if (container && typeof container.first === 'function') {
    const first = container.first();
    if (first && typeof first.waitFor === 'function') {
      await first.waitFor({ state: 'visible' });
    }
  }
  const items = container.locator(d.item_css);
  const texts = await items.allInnerTexts();
  const expected = normalizeText(step.value);
  const hits = [];
  texts.forEach((text, i) => {
    if (normalizeText(text) === expected) hits.push(i);
  });
  const details = { stepId: step?.id, seq: step?.seq };
  if (hits.length === 0) {
    throw new TextMismatchError(
      `未找到下拉选项 (${step?.id}): 期望 "${expected}"，实际 "${texts.map(normalizeText).join(' | ') || '(无选项)'}"`,
      { ...details, expected, actual: texts.map(normalizeText).join(' | ') || '(无选项)' },
    );
  }
  if (hits.length > 1) {
    throw new AmbiguousTargetError(
      `下拉选项 "${expected}" 匹配 ${hits.length} 项 (${step?.id})`,
      { ...details, count: hits.length, expected },
    );
  }
  await items.nth(hits[0]).click();
}
