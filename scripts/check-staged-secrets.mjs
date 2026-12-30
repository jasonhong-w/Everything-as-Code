#!/usr/bin/env node
// Zero-dependency fallback secret scanner for the supported subset of .gitleaks.toml.
// Default mode inspects staged content (git diff --cached + git show :<path>).
// --all inspects tracked working-tree files. Output is always redacted.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_LINE_BYTES = 16 * 1024;

class ConfigError extends Error {}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function repoRoot() {
  return git(['rev-parse', '--show-toplevel']).trim();
}

// Strip comments outside TOML literal/basic strings.
function stripComment(line) {
  let state = null; // null | 'single' | 'triple' | 'basic'
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (state === 'triple') {
      if (line.startsWith("'''", i)) { state = null; i += 2; }
      continue;
    }
    if (state === 'single' || state === 'basic') {
      if (state === 'basic' && ch === '\\') i += 1;
      else if (ch === (state === 'single' ? "'" : '"')) state = null;
      continue;
    }
    if (ch === '#') return line.slice(0, i);
    if (line.startsWith("'''", i)) { state = 'triple'; i += 2; continue; }
    if (ch === "'") { state = 'single'; continue; }
    if (ch === '"') { state = 'basic'; continue; }
  }
  return line;
}

function unquote(value) {
  const s = value.trim();
  if (s.startsWith("'''") && s.endsWith("'''") && s.length >= 6) return s.slice(3, -3);
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1);
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return s.slice(1, -1).replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return s;
}

// Split a TOML inline array on commas that are outside quotes.
function splitArray(body) {
  const items = [];
  let cur = '';
  let state = null; // null | 'single' | 'triple' | 'basic'
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (state === 'triple') {
      cur += ch;
      if (body.startsWith("'''", i)) { cur += body[i + 1] + body[i + 2]; state = null; i += 2; }
      continue;
    }
    if (state === 'single' || state === 'basic') {
      cur += ch;
      if (state === 'basic' && ch === '\\' && i + 1 < body.length) cur += body[++i];
      else if (ch === (state === 'single' ? "'" : '"')) state = null;
      continue;
    }
    if (body.startsWith("'''", i)) { state = 'triple'; cur += "'''"; i += 2; continue; }
    if (ch === "'" || ch === '"') { state = ch === "'" ? 'single' : 'basic'; cur += ch; continue; }
    if (ch === ',') { if (cur.trim()) items.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) items.push(cur.trim());
  return items.map(unquote);
}

// Index of the closing "]" of a TOML inline array, ignoring brackets inside strings.
function findArrayClose(value) {
  let state = null;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (state === 'triple') {
      if (value.startsWith("'''", i)) { state = null; i += 2; }
      continue;
    }
    if (state === 'single' || state === 'basic') {
      if (state === 'basic' && ch === '\\') i += 1;
      else if (ch === (state === 'single' ? "'" : '"')) state = null;
      continue;
    }
    if (value.startsWith("'''", i)) { state = 'triple'; i += 2; continue; }
    if (ch === "'" || ch === '"') { state = ch === "'" ? 'single' : 'basic'; continue; }
    if (ch === ']') return i;
  }
  return -1;
}

function compilePattern(pattern, label) {
  let flags = 'g';
  let body = pattern;
  // gitleaks/RE2 uses leading inline flags; translate the supported ones to JS flags.
  while (/^\(\?[imsU]+\)/.test(body)) {
    const prefix = /^\(([?imsU]+)\)/.exec(body)[1];
    if (prefix.includes('i')) flags += 'i';
    if (prefix.includes('m')) flags += 'm';
    if (prefix.includes('s')) flags += 's';
    body = body.slice(prefix.length + 2);
  }
  try {
    return new RegExp(body, flags);
  } catch (err) {
    throw new ConfigError(`invalid regex for ${label}: ${err.message}`);
  }
}

function toRegexList(values, label) {
  return values.map((v) => compilePattern(v, label));
}

// Minimal line-oriented TOML state machine covering .gitleaks.toml.
export function parseConfig(text) {
  const cfg = { title: '', extend: { useDefault: false }, rules: [], allowlist: allowlistEmpty() };
  let section = 'root';
  let lastRule = null;
  let allowTarget = null;
  let arrayKey = null;
  let arrayLines = [];

  const flushArray = () => {
    if (!arrayKey) return;
    const values = splitArray(arrayLines.join('\n'));
    if (allowTarget) {
      if (arrayKey in allowTarget) allowTarget[arrayKey].push(...values);
    } else if (lastRule && arrayKey in lastRule) {
      if (Array.isArray(lastRule[arrayKey])) lastRule[arrayKey].push(...values);
    }
    arrayKey = null;
    arrayLines = [];
  };

  const lines = text.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const raw = lines[idx];
    if (arrayKey) {
      const clean = stripComment(raw);
      const end = clean.indexOf(']');
      if (end >= 0) {
        arrayLines.push(clean.slice(0, end));
        flushArray();
        // Ignore trailing content on the closing line (comments only in our config).
        continue;
      }
      arrayLines.push(clean);
      continue;
    }

    const line = stripComment(raw).trim();
    if (!line) continue;

    const header = /^\[{1,2}([^\]]+)\]{1,2}$/.exec(line);
    if (header) {
      const name = header[1].trim();
      if (name === 'extend') { section = 'extend'; lastRule = null; allowTarget = null; }
      else if (name === 'allowlist') { section = 'allowlist'; allowTarget = cfg.allowlist; }
      else if (name === 'rules.allowlist') {
        if (!lastRule) throw new ConfigError('[rules.allowlist] without a preceding [[rules]]');
        section = 'ruleAllowlist';
        lastRule.allowlist = allowlistEmpty();
        allowTarget = lastRule.allowlist;
      } else if (name === 'rules') {
        section = 'rules';
        lastRule = { id: '', description: '', regex: '', keywords: [], entropy: 0, paths: [], allowlist: allowlistEmpty() };
        cfg.rules.push(lastRule);
        allowTarget = null;
      } else {
        throw new ConfigError(`unsupported TOML table: [${name}]`);
      }
      continue;
    }

    const pair = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!pair) throw new ConfigError(`unsupported TOML line ${idx + 1}`);
    const key = pair[1];
    let value = pair[2].trim();

    const target = allowTarget || (section === 'root' ? cfg : section === 'extend' ? cfg.extend : lastRule);
    if (!target) throw new ConfigError(`unsupported key "${key}" at line ${idx + 1}`);
    if (key === 'description' && allowTarget) continue;

    if (value.startsWith('[')) {
      const close = findArrayClose(value);
      if (close < 0) {
        arrayKey = key;
        arrayLines = [value.slice(1)];
        continue;
      }
      const body = value.slice(1, close);
      const values = splitArray(body);
      if (allowTarget) allowTarget[key].push(...values);
      else if (Array.isArray(target[key])) target[key].push(...values);
      continue;
    }

    if (key === 'useDefault') cfg.extend.useDefault = value === 'true';
    else if (key === 'title') cfg.title = unquote(value);
    else if (key === 'regex' || key === 'id' || key === 'description') target[key] = unquote(value);
    else if (key === 'entropy') {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) throw new ConfigError(`invalid entropy at line ${idx + 1}`);
      target.entropy = n;
    } else if (allowTarget && ['paths', 'regexes', 'stopwords'].includes(key)) {
      allowTarget[key].push(unquote(value));
    } else {
      throw new ConfigError(`unsupported key "${key}" at line ${idx + 1}`);
    }
  }
  flushArray();

  // Compile every regex at load time so a broken config fails closed.
  for (const rule of cfg.rules) {
    if (!rule.id || !rule.regex) throw new ConfigError('a rule is missing id or regex');
    rule._regex = compilePattern(rule.regex, `rule ${rule.id}`);
    rule._paths = toRegexList(rule.paths, `rule ${rule.id} paths`);
    rule._keywords = rule.keywords.map((k) => k.toLowerCase());
    compileAllowlist(rule.allowlist, `rule ${rule.id} allowlist`);
  }
  compileAllowlist(cfg.allowlist, 'global allowlist');
  return cfg;
}

function allowlistEmpty() {
  return { paths: [], regexes: [], stopwords: [] };
}

function compileAllowlist(al, label) {
  al._paths = toRegexList(al.paths, `${label} paths`);
  al._regexes = toRegexList(al.regexes, `${label} regexes`);
  al._stopwords = al.stopwords.map((s) => s.toLowerCase());
}

function allowlisted(al, filePath, secret) {
  if (al._paths.some((re) => { re.lastIndex = 0; return re.test(filePath); })) return true;
  if (al._regexes.some((re) => { re.lastIndex = 0; return re.test(secret); })) return true;
  const lower = secret.toLowerCase();
  if (al._stopwords.some((w) => lower.includes(w))) return true;
  return false;
}

function shannonEntropy(str) {
  if (!str) return 0;
  const counts = new Map();
  for (const ch of str) counts.set(ch, (counts.get(ch) || 0) + 1);
  let entropy = 0;
  for (const n of counts.values()) {
    const p = n / str.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isBinary(buf) {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  return sample.includes(0);
}

function maskSecret(secret) {
  if (secret.length <= 6) return '*'.repeat(secret.length);
  const head = secret.slice(0, 2);
  const tail = secret.slice(-2);
  const stars = '*'.repeat(Math.min(12, Math.max(3, secret.length - 4)));
  return `${head}${stars}${tail}`;
}

function scanLines(cfg, filePath, lines, findings) {
  const seen = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length > MAX_LINE_BYTES) continue;
    const lowerLine = line.toLowerCase();
    for (const rule of cfg.rules) {
      if (rule._paths.length && !rule._paths.some((re) => { re.lastIndex = 0; return re.test(filePath); })) continue;
      if (rule._keywords.length && !rule._keywords.some((k) => lowerLine.includes(k))) continue;
      rule._regex.lastIndex = 0;
      let m;
      while ((m = rule._regex.exec(line)) !== null) {
        const secret = m[1] !== undefined ? m[1] : m[0];
        if (!secret) { rule._regex.lastIndex += 1; continue; }
        if (rule.entropy > 0 && shannonEntropy(secret) < rule.entropy) continue;
        if (allowlisted(rule.allowlist, filePath, secret)) continue;
        if (allowlisted(cfg.allowlist, filePath, secret)) continue;
        const key = `${rule.id}:${i + 1}:${secret}`;
        if (!seen.has(key)) {
          seen.add(key);
          findings.push({ rule: rule.id, path: filePath, line: i + 1, snippet: maskSecret(secret) });
        }
      }
    }
  }
}

export function scanContent(cfg, filePath, text) {
  const findings = [];
  scanLines(cfg, filePath, text.split(/\r?\n/), findings);
  return findings;
}

function parseStagedDiff(diffText) {
  const added = new Map();
  let filePath = null;
  let expectHeader = false;
  let newLine = 0;
  for (const line of diffText.split(/\r?\n/)) {
    if (expectHeader) {
      expectHeader = false;
      if (line.startsWith('+++ b/')) {
        filePath = line.slice(6);
        if (!added.has(filePath)) added.set(filePath, new Set());
      }
      continue;
    }
    if (line.startsWith('--- ')) { expectHeader = true; continue; }
    if (line.startsWith('@@ ')) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(line);
      newLine = m ? Number(m[1]) : 1;
      continue;
    }
    if (filePath && line.startsWith('+')) {
      added.get(filePath).add(newLine);
      newLine += 1;
    } else if (filePath && line.startsWith(' ')) {
      newLine += 1;
    }
  }
  return added;
}

function stagedPaths() {
  const raw = git(['diff', '--cached', '--name-status', '-z']).split('\0');
  const paths = new Set();
  for (let i = 0; i < raw.length; i += 1) {
    const status = raw[i];
    if (!status) continue;
    const op = status[0];
    if (op === 'R' || op === 'C') { if (raw[i + 2]) paths.add(raw[i + 2]); i += 2; }
    else if (op === 'A' || op === 'M' || op === 'T') { if (raw[i + 1]) paths.add(raw[i + 1]); i += 1; }
    else if (op === 'D') i += 1;
  }
  return [...paths].sort();
}

function readTrackedFile(path, fromIndex) {
  let buf;
  if (fromIndex) buf = execFileSync('git', ['show', `:${path}`], { maxBuffer: 32 * 1024 * 1024 });
  else buf = readFileSync(path);
  if (buf.length > MAX_FILE_BYTES || isBinary(buf)) return null;
  return buf.toString('utf8').split(/\r?\n/);
}

function main(argv) {
  let all = false;
  let json = false;
  let configPath = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--all') all = true;
    else if (a === '--json') json = true;
    else if (a === '--config') configPath = argv[++i];
    else throw new ConfigError(`unknown argument: ${a}`);
  }
  if (!configPath || configPath === '.gitleaks.toml') configPath = join(repoRoot(), '.gitleaks.toml');
  else configPath = resolve(process.cwd(), configPath);
  const cfg = parseConfig(readFileSync(configPath, 'utf8'));
  process.chdir(repoRoot());
  const findings = [];

  if (all) {
    const files = git(['ls-files', '-z']).split('\0').filter(Boolean);
    for (const file of files) {
      const lines = readTrackedFile(file, false);
      if (lines) scanLines(cfg, file, lines, findings);
    }
  } else {
    const diff = git(['-c', 'core.quotePath=false', 'diff', '--cached', '--no-ext-diff', '--no-color', '--unified=0']);
    const added = parseStagedDiff(diff);
    for (const file of stagedPaths()) {
      const lines = readTrackedFile(file, true);
      if (!lines) continue;
      const allowed = added.get(file);
      if (!allowed || allowed.size === 0) continue;
      const selected = [];
      for (const n of allowed) if (n >= 1 && n <= lines.length) selected.push({ no: n, text: lines[n - 1] });
      selected.sort((a, b) => a.no - b.no);
      // Scan with real line numbers by building a sparse array of line-length.
      const sparse = new Array(selected[selected.length - 1]?.no || 0).fill('');
      for (const entry of selected) sparse[entry.no - 1] = entry.text;
      scanLines(cfg, file, sparse, findings);
    }
  }

  findings.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.rule.localeCompare(b.rule));
  if (json) process.stdout.write(`${JSON.stringify(findings, null, 2)}\n`);
  else if (findings.length === 0) process.stdout.write('No secrets found.\n');
  else for (const f of findings) process.stdout.write(`${f.rule}\t${f.path}:${f.line}\t${f.snippet}\n`);
  return findings.length ? 1 : 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (err) {
  const message = err instanceof ConfigError ? err.message : `scanner error: ${err.message}`;
  process.stderr.write(`check-staged-secrets: ${message}\n`);
  process.exitCode = 2;
}
