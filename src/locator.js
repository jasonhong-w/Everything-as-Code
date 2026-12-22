/**
 * 统一语义定位器。
 *
 * 同一套结构化 target 同时驱动两个后端：
 *   - opencli:  toOpenCliSelector() 生成 'role=button[name="登录"][exact]' 形式
 *   - playwright: toPlaywrightLocator() 生成 getByRole/getByLabel/... 的 Locator
 */

/** 允许出现在 target 中的键（同时决定规范化的固定输出顺序）。 */
export const TARGET_KEYS = Object.freeze([
  'role', 'name', 'exact', 'label', 'text', 'placeholder', 'testid', 'css', 'nth',
]);

/** 至少一个语义维度才足以定位。 */
export const DIMENSION_KEYS = Object.freeze([
  'role', 'label', 'text', 'placeholder', 'testid', 'css',
]);

const STRING_KEYS = Object.freeze(['role', 'name', 'label', 'text', 'placeholder', 'testid', 'css']);

/** 折叠连续空白并 trim —— 全项目共用的文字比对规则。 */
export function normalizeText(s) {
  return String(s ?? '').trim().replace(/\s+/g, ' ');
}

function unquote(s) {
  const v = String(s).trim();
  if (v.length >= 2 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))) {
    return v.slice(1, -1).replace(/\\(["'\\])/g, '$1');
  }
  return v;
}

/**
 * 解析语义字符串简写，例如：
 *   role=button[name="登录"][exact]
 *   label="邮箱"
 *   text="登录"
 *   placeholder="搜索"  (opencli 侧转为 --placeholder flag)
 */
export function parseTargetShorthand(input) {
  const s = String(input).trim();
  const result = {};

  const roleMatch = s.match(/^role\s*=\s*([^\s\[]+)/i);
  let rest = s;
  if (roleMatch) {
    result.role = unquote(roleMatch[1]);
    rest = rest.slice(roleMatch[0].length);
  }

  const bracketRe = /\[\s*([A-Za-z]+)\s*(?:=\s*("[^"]*"|'[^']*'|[^\]]+?))?\s*\]/g;
  let match;
  let consumed = '';
  while ((match = bracketRe.exec(rest)) !== null) {
    const key = match[1].toLowerCase();
    const rawValue = match[2];
    if (rawValue === undefined) {
      if (key === 'exact') result.exact = true;
      else throw new TypeError(`无法解析 target 简写中的 flag [${key}]: ${s}`);
    } else {
      const value = unquote(rawValue);
      if (key === 'nth') result.nth = Number(value);
      else if (key === 'exact') result.exact = value === 'true';
      else result[key] = value;
    }
    consumed += match[0];
  }

  // 去掉所有已消费的方括号段后，剩余部分要么是空（role=...[...] 形式），
  // 要么是一个裸键值（label="邮箱" / text="登录" / css=#id 等）。
  let leftover = rest;
  // 重新逐段移除，避免 lastIndex 影响。
  leftover = leftover.replace(bracketRe, '').trim();
  if (leftover) {
    const bareRe = /^(label|text|placeholder|testid|css|name|role)\s*=\s*("[^"]*"|'[^']*'|\S+)$/i;
    const bare = s.match(bareRe);
    if (!bare) throw new TypeError(`无法解析 target 简写: ${s}`);
    const key = bare[1].toLowerCase();
    result[key] = unquote(bare[2]);
  }
  return result;
}

/**
 * 规范化结构化 target：解析简写、校验键/类型/充分具体性、固定键顺序。
 * 校验失败时抛出 TypeError（由 compiler 包装成 CompileError）。
 */
export function normalizeTarget(input) {
  let target;
  if (typeof input === 'string') {
    target = parseTargetShorthand(input);
  } else if (input && typeof input === 'object' && !Array.isArray(input)) {
    target = { ...input };
  } else {
    throw new TypeError('target 必须是结构化对象或语义字符串');
  }

  for (const key of Object.keys(target)) {
    if (!TARGET_KEYS.includes(key)) {
      throw new TypeError(`target 含未知键: ${key}（允许: ${TARGET_KEYS.join(', ')}）`);
    }
  }
  if ('exact' in target && typeof target.exact !== 'boolean') {
    throw new TypeError('target.exact 必须是布尔值');
  }
  if ('nth' in target && (!Number.isInteger(target.nth) || target.nth < 0)) {
    throw new TypeError('target.nth 必须是 0 基非负整数');
  }
  for (const key of STRING_KEYS) {
    if (key in target && typeof target[key] !== 'string') {
      throw new TypeError(`target.${key} 必须是字符串`);
    }
  }
  if (targetDimensionCount(target) < 1) {
    throw new TypeError('target 至少需要一个人语义维度 (role/label/text/placeholder/testid/css)');
  }

  const out = {};
  for (const key of TARGET_KEYS) if (key in target) out[key] = target[key];
  return out;
}

/** 目标包含多少个语义维度。 */
export function targetDimensionCount(target) {
  let n = 0;
  for (const key of DIMENSION_KEYS) if (key in (target || {})) n += 1;
  return n;
}

/** target 是否足够具体（至少一维度）。 */
export function isSpecificTarget(target) {
  return targetDimensionCount(target) >= 1;
}

/** opencli selector 中的属性值转义。 */
function escapeAttr(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * 生成 opencli 的语义 selector 字符串。
 *
 * 官方仅支持 role=... / label=... / text=... 三种语义 selector（以及原始 CSS）；
 * exact 以 [exact] 内嵌在 selector 字符串中；placeholder/testid 不是 selector
 * string，改由 toOpenCliFlags() 生成 --placeholder/--testid flag；nth 用 --nth。
 *
 * 当 target 仅由 placeholder/testid 构成时返回 ''（省略位置参数，只传 flag）。
 */
export function toOpenCliSelector(target) {
  const t = normalizeTarget(target);
  const exactSuffix = t.exact ? '[exact]' : '';
  if (t.role) {
    let s = `role=${t.role}`;
    if (t.name !== undefined) s += `[name="${escapeAttr(t.name)}"]`;
    return s + exactSuffix;
  }
  if (t.label !== undefined) return `label="${escapeAttr(t.label)}"${exactSuffix}`;
  if (t.text !== undefined) return `text="${escapeAttr(t.text)}"${exactSuffix}`;
  if (t.css !== undefined) return t.css;
  return '';
}

/**
 * opencli 的附加 flag：
 *   --placeholder / --testid（官方语义 flag，非 selector 字符串）
 *   --nth N
 * exact 已内嵌到 selector 的 [exact]，官方未声明 --exact。
 */
export function toOpenCliFlags(target) {
  const t = normalizeTarget(target);
  const flags = [];
  if (t.placeholder !== undefined) flags.push('--placeholder', t.placeholder);
  if (t.testid !== undefined) flags.push('--testid', t.testid);
  if (t.nth !== undefined) flags.push('--nth', String(t.nth));
  return flags;
}

/** 人类可读描述，用于日志与错误。 */
export function describeTarget(target) {
  const t = normalizeTarget(target);
  const parts = [];
  if (t.role) parts.push(`role=${t.role}`);
  if (t.name !== undefined) parts.push(`name="${t.name}"`);
  if (t.label !== undefined) parts.push(`label="${t.label}"`);
  if (t.text !== undefined) parts.push(`text="${t.text}"`);
  if (t.placeholder !== undefined) parts.push(`placeholder="${t.placeholder}"`);
  if (t.testid !== undefined) parts.push(`testid="${t.testid}"`);
  if (t.css !== undefined) parts.push(`css=${t.css}`);
  if (t.exact) parts.push('exact');
  if (t.nth !== undefined) parts.push(`nth=${t.nth}`);
  return parts.join(' ');
}

/**
 * 生成 playwright Locator。返回的对象支持 getByRole/getByLabel/.../locator 与 .nth()。
 * 引号无需额外转义——这里传的是真正的 JS 字符串，由 playwright 自行处理。
 */
export function toPlaywrightLocator(page, target) {
  const t = normalizeTarget(target);
  let locator;
  if (t.role) {
    const opts = {};
    if (t.name !== undefined) opts.name = t.name;
    if (t.exact !== undefined) opts.exact = t.exact;
    locator = page.getByRole(t.role, opts);
  } else if (t.label !== undefined) {
    const opts = {};
    if (t.exact !== undefined) opts.exact = t.exact;
    locator = page.getByLabel(t.label, opts);
  } else if (t.text !== undefined) {
    const opts = {};
    if (t.exact !== undefined) opts.exact = t.exact;
    locator = page.getByText(t.text, opts);
  } else if (t.placeholder !== undefined) {
    const opts = {};
    if (t.exact !== undefined) opts.exact = t.exact;
    locator = page.getByPlaceholder(t.placeholder, opts);
  } else if (t.testid !== undefined) {
    locator = page.getByTestId(t.testid);
  } else if (t.css !== undefined) {
    locator = page.locator(t.css);
  } else {
    throw new TypeError('target 无法生成 playwright locator');
  }
  if (t.nth !== undefined) locator = locator.nth(t.nth);
  return locator;
}
