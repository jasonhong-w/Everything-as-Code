/**
 * Read-only UI snapshot: inspect a page's interactive elements and derive
 * stable, validation-clean pipeline steps. Never clicks, fills or screenshots.
 */

import { DriverError, EXIT_CODES } from './errors.js';
import { normalizeText, normalizeTarget, describeTarget } from './locator.js';
import { stableStringify } from './compiler.js';

export const ALLOWED_SNAPSHOT_SCHEMES = Object.freeze(['file', 'http', 'https']);
const SNAPSHOT_HINT = '若缺少 chromium 缓存，请设置 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 后重新 npm install，或运行 npx playwright install chromium';

/**
 * Browser-side function passed verbatim to page.evaluate().
 * Self-contained: no module-scope references or closures.
 */
export function collectInteractiveElements() {
  const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
  const selector = [
    'a[href]',
    'button',
    'input:not([type=hidden])',
    'select',
    'textarea',
    '.ant-select',
    '[role]',
    '[tabindex]:not([tabindex="-1"])',
    '[contenteditable=true]',
  ].join(', ');

  const implicitRole = (el) => {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea' || el.getAttribute('contenteditable') === 'true') return 'textbox';
    if (tag === 'input') {
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
      if (type === 'search') return 'searchbox';
      return 'textbox';
    }
    return '';
  };

  const escapeCss = (id) => {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(id);
    return String(id).replace(/[^A-Za-z0-9_-]/g, (c) => `\\${c}`);
  };

  const visible = (el) => {
    if (!el.getClientRects || el.getClientRects().length === 0) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.visibility === 'hidden' || style.display === 'none') return false;
    if (el.closest('[hidden]')) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    return true;
  };

  const readInnerText = (el) => norm(el.innerText ?? el.textContent ?? '');

  const out = [];
  const seenAntRoots = new Set();
  const nodes = Array.from(document.querySelectorAll(selector));
  for (const el of nodes) {
    if (!visible(el)) continue;

    // antd 自定义下拉：以 .ant-select 根为单一条目，避免与内部 input[role=combobox] 重复。
    const antRoot = (el.matches && el.matches('.ant-select'))
      ? el : (el.closest ? el.closest('.ant-select') : null);
    let antPlaceholder = '';
    let customSelectRootCss = '';
    let customSelect = false;
    if (antRoot) {
      const phEl = antRoot.querySelector('.ant-select-selection-placeholder');
      if (phEl) {
        antPlaceholder = norm(phEl.innerText ?? phEl.textContent ?? '');
        customSelect = Boolean(antPlaceholder);
        if (customSelect) {
          if (seenAntRoots.has(antRoot)) continue;
          seenAntRoots.add(antRoot);
          const rootTestId = antRoot.getAttribute('data-testid') || '';
          let candidate = '';
          if (antRoot.id) {
            candidate = '#' + escapeCss(antRoot.id);
            try {
              if (document.querySelectorAll(candidate).length !== 1) candidate = '';
            } catch { candidate = ''; }
          }
          if (!candidate && rootTestId) {
            candidate = '[data-testid="' + rootTestId.replace(/"/g, '\\"') + '"]';
            try {
              if (document.querySelectorAll(candidate).length !== 1) candidate = '';
            } catch { candidate = ''; }
          }
          // :text-is() 是 Playwright 扩展 CSS，不能用 document.querySelectorAll 校验唯一性；
          // 唯一性由 Node 侧 Playwright 与 buildSnapshot 的 target bucket 负责。
          if (!candidate) {
            const escapedPh = antPlaceholder.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
            candidate = '.ant-select:has(.ant-select-selection-placeholder:text-is("' + escapedPh + '"))';
          }
          customSelectRootCss = candidate;
        }
      }
    }

    const tag = el.tagName.toLowerCase();
    const id = el.id || '';
    const type = el.getAttribute('type') || '';
    const innerText = readInnerText(el);
    const placeholder = norm(el.getAttribute('placeholder') ?? '');
    const ariaLabel = norm(el.getAttribute('aria-label') ?? '');

    // Mirror PlaywrightDriver.readText: <label for=id> first, then ancestor <label>.
    // Deliberately do NOT use aria-labelledby or aria-label as `label`.
    let rawLabelText = '';
    if (id) {
      for (const lab of document.querySelectorAll('label[for]')) {
        if (lab.getAttribute('for') === id) {
          rawLabelText = String(lab.innerText ?? lab.textContent ?? '');
          break;
        }
      }
    }
    if (!norm(rawLabelText)) {
      const wrapping = el.closest('label');
      if (wrapping) rawLabelText = String(wrapping.innerText ?? wrapping.textContent ?? '');
    }
    const label = norm(rawLabelText);

    const name = [
      ariaLabel, label, innerText,
      norm(el.getAttribute('title') ?? ''), placeholder, id,
    ].find((v) => v) || '';

    let options = [];
    if (tag === 'select') {
      options = Array.from(el.options || [], (o) => ({
        label: norm(o.text ?? o.textContent ?? ''),
        value: String(o.value ?? ''),
      }));
    }

    let css = '';
    if (id) {
      const escaped = escapeCss(id);
      try {
        if (document.querySelectorAll(`#${escaped}`).length === 1) css = `#${escaped}`;
      } catch {
        css = '';
      }
    }

    out.push({
      tag,
      role: el.getAttribute('role') || implicitRole(el),
      name,
      label,
      rawLabelText,
      placeholder,
      innerText,
      testId: el.getAttribute('data-testid') || '',
      id,
      type,
      value: String(el.value ?? ''),
      checked: Boolean(el.checked),
      disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
      options,
      css,
      antPlaceholder,
      customSelectRootCss,
      customSelect,
    });
  }
  return out;
}

function toAsciiStepId(raw) {
  const slug = String(raw ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!slug) return '';
  return /^[a-z]/.test(slug) ? slug : `step_${slug}`;
}

function uniqueStepId(base, used) {
  let candidate = base;
  let n = 2;
  while (used.has(candidate)) {
    candidate = `${base}_${n}`;
    n += 1;
  }
  used.add(candidate);
  return candidate;
}

function suggestedActionFor(el) {
  const { role, tag } = el;
  if (el.customSelect || el.antPlaceholder) return 'select_custom';
  if (role === 'button' || role === 'link') return 'click';
  if (role === 'textbox' || role === 'searchbox') return 'fill';
  if (role === 'combobox' || tag === 'select') return 'select';
  if (role === 'checkbox') return 'check';
  return null;
}

function needsInputFor(action) {
  if (action === 'fill' || action === 'type' || action === 'select_custom') return ['value'];
  if (action === 'select') return ['values'];
  if (action === 'press') return ['key'];
  return [];
}

function baseTargetFor(el, label, placeholder) {
  if (el.customSelect && el.customSelectRootCss) return { css: el.customSelectRootCss };
  if (label) {
    const raw = el.rawLabelText === undefined || el.rawLabelText === null
      ? label : String(el.rawLabelText);
    return raw === label ? { label, exact: true } : { label };
  }
  if ((el.role === 'button' || el.role === 'link') && (el.name || el.innerText)) {
    return { role: el.role, name: el.name || el.innerText, exact: true };
  }
  if (placeholder) return { placeholder };
  if (el.testId) return { testid: el.testId };
  if (el.role && el.name) return { role: el.role, name: el.name, exact: true };
  if (el.css) return { css: el.css };
  if (el.id) return { css: `#${el.id}` };
  return null;
}

/** When no displayed-text anchor exists, derive a stable non-text target for interactive elements only. */
function anchorFreeTargetFor(el) {
  if (suggestedActionFor(el) === null) return null;
  if (el.testId) return { testid: el.testId };
  if (el.css) return { css: el.css };
  if (el.id) return { css: `#${el.id}` };
  return null;
}

/** Pure, deterministic snapshot builder (offline-testable). */
export function buildSnapshot(rawElements, { url = null, pageTitle = '' } = {}) {
  const elements = [];
  const skipped = [];
  const warnings = [];
  const errors = [];
  const usedIds = new Set();
  const buckets = new Map();

  const list = Array.isArray(rawElements) ? rawElements : [];
  list.forEach((raw, index) => {
    const el = raw || {};
    const label = normalizeText(el.label);
    const placeholder = normalizeText(el.placeholder);
    const innerText = normalizeText(el.innerText);

    // Exact mirror of PlaywrightDriver.readText(target) for our suggestedTarget.
    const suggestedTextAnchor = el.customSelect
      ? normalizeText(el.antPlaceholder)
      : (label
        ? normalizeText(label)
        : (placeholder ? normalizeText(placeholder) : innerText));

    let anchorFree = false;
    let base;
    if (!suggestedTextAnchor) {
      base = anchorFreeTargetFor(el);
      if (!base) {
        skipped.push({ index, tag: el.tag || '', reason: 'NO_TEXT_ANCHOR' });
        warnings.push({
          code: 'W_SKIPPED_NO_ANCHOR',
          message: `element #${index} skipped: no text anchor visible to PlaywrightDriver.readText`,
          index,
        });
        return;
      }
      anchorFree = true;
    } else {
      base = baseTargetFor(el, label, placeholder);
    }
    if (!base) {
      skipped.push({ index, tag: el.tag || '', reason: 'NO_TARGET' });
      warnings.push({
        code: 'W_SKIPPED_NO_TARGET',
        message: `element #${index} skipped: no stable target dimension`,
        index,
      });
      return;
    }
    let normalized;
    try {
      normalized = normalizeTarget(base);
    } catch {
      skipped.push({ index, tag: el.tag || '', reason: 'NO_TARGET' });
      warnings.push({
        code: 'W_SKIPPED_NO_TARGET',
        message: `element #${index} skipped: invalid target dimensions`,
        index,
      });
      return;
    }

    const key = stableStringify(normalized);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push({
      index, el, label, placeholder, innerText, suggestedTextAnchor, anchorFree, base: normalized,
    });
  });

  // Stable ordering by original index across all buckets.
  const prepared = [];
  for (const group of buckets.values()) {
    const matchCount = group.length;
    const ambiguous = matchCount > 1;
    if (ambiguous) {
      const indices = group.map((item) => item.index);
      errors.push({
        rule: 'E_AMBIGUOUS_TARGET',
        code: EXIT_CODES.AMBIGUOUS_TARGET,
        severity: 'error',
        message: `target matches ${matchCount} elements and requires explicit disambiguation`,
        indices,
        index: indices[0],
      });
    }
    group.forEach((item, nthInGroup) => {
      const suggestedTarget = ambiguous
        ? normalizeTarget({ ...item.base, nth: nthInGroup })
        : item.base;
      if (ambiguous) {
        warnings.push({
          code: 'W_AMBIGUOUS_TARGET',
          message: `target matches ${matchCount} elements; nth=${nthInGroup} is only a candidate until the user disambiguates`,
          index: item.index,
        });
      }
      prepared.push({
        ...item,
        suggestedTarget,
        requiresDisambiguation: ambiguous,
        ambiguity: ambiguous ? { matchCount, nth: nthInGroup, resolved: false } : null,
      });
    });
  }
  prepared.sort((a, b) => a.index - b.index);

  for (const item of prepared) {
    const {
      index, el, label, placeholder, innerText, suggestedTextAnchor, anchorFree,
      suggestedTarget, ambiguity, requiresDisambiguation,
    } = item;
    const suggestedAction = suggestedActionFor(el);
    const idBase = [label, el.name, placeholder, el.id]
      .map(toAsciiStepId)
      .find(Boolean) || `step_${index}`;
    const suggestedStepId = uniqueStepId(idBase, usedIds);
    const needsInput = needsInputFor(suggestedAction);
    // Ambiguous elements are NOT ready-to-use steps until the user explicitly disambiguates.
    const suggestedStep = suggestedAction && !requiresDisambiguation
      ? {
        id: suggestedStepId,
        action: suggestedAction,
        target: suggestedTarget,
        ...(anchorFree
          ? { anchor: 'none' }
          : { text: suggestedTextAnchor }),
        ...(suggestedAction === 'select_custom' ? { value: '' } : {}),
      }
      : null;
    if (suggestedStep?.anchor === 'none') {
      warnings.push({
        code: 'W_NO_TEXT_ANCHOR',
        message: `element #${index} has no displayed-text anchor; use anchor: none with a unique target`,
        index,
      });
    }

    elements.push({
      index,
      tag: el.tag || '',
      role: el.role || '',
      name: el.name || '',
      label,
      placeholder,
      innerText,
      testId: el.testId || '',
      id: el.id || '',
      type: el.type || '',
      antPlaceholder: el.antPlaceholder || '',
      customSelectRootCss: el.customSelectRootCss || '',
      customSelect: Boolean(el.customSelect),
      options: Array.isArray(el.options) ? el.options : [],
      disabled: Boolean(el.disabled),
      suggestedAction,
      suggestedStepId,
      suggestedTextAnchor,
      suggestedTarget,
      targetDescription: describeTarget(suggestedTarget),
      ambiguity,
      requiresDisambiguation,
      suggestedStep,
      anchorFree,
      needsInput,
    });
  }

  return {
    version: 1,
    url,
    pageTitle,
    elements,
    skipped,
    errors,
    warnings,
  };
}

function assertAllowedScheme(url) {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/s.exec(String(url ?? ''));
  const scheme = m ? m[1].toLowerCase() : '';
  if (!ALLOWED_SNAPSHOT_SCHEMES.includes(scheme) || !/^\/\/./.test(m[2])) {
    throw new DriverError(`不支持的快照 URL scheme: ${url}`, {
      hint: `仅允许 ${ALLOWED_SNAPSHOT_SCHEMES.join(' / ')} scheme`,
    });
  }
}

/** Read-only snapshot of a URL via Playwright. Inject `page` to avoid launching a browser. */
export async function snapshotUrl(url, {
  page = null,
  browser = null,
  launchOptions = { headless: true },
} = {}) {
  assertAllowedScheme(url);
  let ownBrowser = null;
  let ownContext = null;
  let ownPage = null;
  try {
    let targetPage = page;
    if (!targetPage) {
      const { chromium } = await import('playwright');
      const b = browser || (ownBrowser = await chromium.launch(launchOptions));
      ownContext = await b.newContext();
      ownPage = await ownContext.newPage();
      targetPage = ownPage;
    }
    await targetPage.goto(url);
    const raw = await targetPage.evaluate(collectInteractiveElements);
    // With an injected page, call ONLY goto + evaluate.
    const pageTitle = ownPage && typeof ownPage.title === 'function' ? await ownPage.title() : '';
    return buildSnapshot(raw, { url: String(url), pageTitle });
  } catch (err) {
    if (err instanceof DriverError) throw err;
    throw new DriverError(`快照失败: ${err?.message ?? err}`, { hint: SNAPSHOT_HINT });
  } finally {
    if (ownPage) await ownPage.close().catch(() => {});
    if (ownContext) await ownContext.close().catch(() => {});
    if (ownBrowser) await ownBrowser.close().catch(() => {});
  }
}
