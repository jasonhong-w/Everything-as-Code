#!/usr/bin/env node
// Fail-closed incremental check of commit author/committer identities.
// Requires GitHub noreply addresses so real corporate emails never enter git metadata.
// Does NOT rewrite or audit full history; use --from/--to to bound the inspected range.

import { execFileSync } from 'node:child_process';

const ALLOWED_SUFFIXES = ['@users.noreply.github.com'];
const BOT_NOREPLY_ALLOWLIST = new Set([
  'noreply@github.com',
  'actions@github.com',
]);

class UsageError extends Error {}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

function maskEmail(email) {
  const at = email.indexOf('@');
  if (at <= 0) return '*'.repeat(Math.min(8, email.length));
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  const domainName = dot > 0 ? domain.slice(0, dot) : domain;
  const tld = dot > 0 ? domain.slice(dot) : '';
  return `${local[0]}***@${domainName[0] || '*'}***${tld}`;
}

function isAllowed(email) {
  const lower = email.trim().toLowerCase();
  if (BOT_NOREPLY_ALLOWLIST.has(lower)) return true;
  return ALLOWED_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

function parseArgs(argv) {
  let from = process.env.GITHUB_EVENT_BEFORE || null;
  let to = 'HEAD';
  let toExplicit = false;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--from') from = argv[++i];
    else if (a === '--to') { to = argv[++i]; toExplicit = true; }
    else if (a === '--json') json = true;
    else throw new UsageError(`unknown argument: ${a}`);
  }
  if (!to) throw new UsageError('--to requires a revision');
  if (from && /^0{40}$/.test(from)) from = null; // initial push has no previous SHA
  return { from, to, toExplicit, json };
}

function main(argv) {
  const { from, to, toExplicit, json } = parseArgs(argv);
  // Never inspect all history by default: without --from, bound the range to the tip commit.
  let range;
  if (from) {
    range = `${from}..${to}`;
  } else if (!toExplicit) {
    const parents = git(['rev-list', '--parents', '-n', '1', to]).trim().split(/\s+/);
    range = parents.length > 1 ? `${parents[1]}..${to}` : to;
  } else {
    range = to;
  }

  const raw = git(['log', '--format=%H%x00%ae%x00%ce', range]);
  const violations = [];
  let checked = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [commit, author, committer] = line.split('\0');
    if (!commit) continue;
    checked += 1;
    for (const [field, email] of [['author', author || ''], ['committer', committer || '']]) {
      if (!email || !isAllowed(email)) {
        violations.push({ commit, field, email: maskEmail(email) });
      }
    }
  }

  const result = { range, checked, violations };
  if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else if (violations.length === 0) process.stdout.write(`Identity check passed (${checked} commit(s), range ${range}).\n`);
  else for (const v of violations) process.stdout.write(`non-noreply ${v.field} in ${v.commit.slice(0, 12)}: ${v.email}\n`);
  return violations.length ? 1 : 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`check-commit-identities: ${err.message}\n`);
  process.exitCode = 2;
}
