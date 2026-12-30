import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { parseConfig, scanContent } from '../scripts/check-staged-secrets.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const repoPath = (p) => join(root, p);

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { cwd: root, encoding: 'utf8', ...opts });
}

function git(cmd, args, opts = {}) {
  return execFileSync('git', args, { cwd: cmd, encoding: 'utf8', ...opts }).trim();
}

// All sensitive samples are assembled at runtime so this test file itself is clean.
const sample = {
  host: `https://internal-app${'.woa' + '.com'}/api`,
  email: `owner@${'acme-corp' + '.com'}`,
  uuid: `key=${['123e4567', 'e89b', '12d3', 'a456', '426614174000'].join('-')}`,
  template: 'template' + '_id=987654',
  cjkEntity: '业务' + '名: "虚构内部业务"',
};

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'eac-secret-scan-'));
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@users.noreply.github.com']);
  mkdirSync(join(dir, '.githooks'), { recursive: true });
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  copyFileSync(repoPath('.gitleaks.toml'), join(dir, '.gitleaks.toml'));
  copyFileSync(repoPath('.githooks/pre-commit'), join(dir, '.githooks/pre-commit'));
  chmodSync(join(dir, '.githooks/pre-commit'), 0o755);
  copyFileSync(repoPath('scripts/check-staged-secrets.mjs'), join(dir, 'scripts/check-staged-secrets.mjs'));
  copyFileSync(repoPath('scripts/install-hooks.sh'), join(dir, 'scripts/install-hooks.sh'));
  return dir;
}

test('gitleaks config parses, keeps useDefault, has unique ids and compiles every regex', () => {
  const cfg = parseConfig(readFileSync(repoPath('.gitleaks.toml'), 'utf8'));
  assert.equal(cfg.title.length > 0, true);
  assert.equal(cfg.extend.useDefault, true);
  assert.equal(cfg.rules.length, 5);
  const ids = cfg.rules.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, [
    'eac-internal-host-suffix',
    'eac-corporate-email',
    'eac-uuid-secret',
    'eac-template-id',
    'eac-internal-entity-cjk',
  ]);
  for (const rule of cfg.rules) assert.equal(rule._regex instanceof RegExp, true);
  assert.equal(cfg.allowlist._regexes.length > 0, true);
  assert.equal(cfg.allowlist._stopwords.length > 0, true);
});

test('custom rules detect synthetic sensitive content without matching public examples', () => {
  const cfg = parseConfig(readFileSync(repoPath('.gitleaks.toml'), 'utf8'));
  const hits = [
    ...scanContent(cfg, 'leak.txt', sample.host),
    ...scanContent(cfg, 'leak.txt', sample.email),
    ...scanContent(cfg, 'leak.txt', sample.uuid),
    ...scanContent(cfg, 'leak.txt', sample.template),
    ...scanContent(cfg, 'config.yaml', sample.cjkEntity),
  ].map((f) => f.rule);
  assert.deepEqual(new Set(hits), new Set([
    'eac-internal-host-suffix',
    'eac-corporate-email',
    'eac-uuid-secret',
    'eac-template-id',
    'eac-internal-entity-cjk',
  ]));

  // The CJK entity rule is restricted to YAML/JSON files.
  assert.deepEqual(scanContent(cfg, 'notes.txt', sample.cjkEntity), []);

  const legitimate = [
    'value: "user@example.com"',
    'value: "a@b.com"',
    'url: "https://example.test/"',
    'checksum: 63121d397c4479a5d66843b70b89178c46d02b78d9da1dfdb698d9190e82d3f9',
    'base: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send"',
    'Authorization: `Bearer ${apiKey}`',
    'const KEY = "TestKey_abc123XYZ-987";',
  ].join('\n');
  assert.deepEqual(scanContent(cfg, 'src/app.js', legitimate), []);
  assert.deepEqual(scanContent(cfg, '.gitleaks.toml', readFileSync(repoPath('.gitleaks.toml'), 'utf8')), []);
});

test('fallback scanner --all returns 0 findings and valid JSON on this repository', () => {
  const res = run('node', ['scripts/check-staged-secrets.mjs', '--all']);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /No secrets found\./);
  const json = run('node', ['scripts/check-staged-secrets.mjs', '--all', '--json']);
  assert.equal(json.status, 0);
  assert.deepEqual(JSON.parse(json.stdout), []);
});

test('pre-commit hook blocks staged secrets, allows unstaged ones, redacts output, and fails closed', () => {
  const dir = makeTempRepo();
  try {
    const payload = [sample.host, sample.uuid].join('\n') + '\n';
    writeFileSync(join(dir, 'leak.txt'), payload);

    // Unstaged sensitive content must not block the commit.
    const clean = spawnSync('sh', ['.githooks/pre-commit'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GITLEAKS_BIN: 'definitely-not-installed-gitleaks' },
    });
    assert.equal(clean.status, 0);

    git(dir, ['add', 'leak.txt']);
    const blocked = spawnSync('sh', ['.githooks/pre-commit'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GITLEAKS_BIN: 'definitely-not-installed-gitleaks' },
    });
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /eac-internal-host-suffix/);
    assert.match(blocked.stderr, /eac-uuid-secret/);
    assert.equal(blocked.stderr.includes(sample.host), false);
    assert.equal(blocked.stderr.includes(sample.uuid), false);
    assert.equal(blocked.stdout, '');

    const json = spawnSync('node', ['scripts/check-staged-secrets.mjs', '--json'], { cwd: dir, encoding: 'utf8' });
    assert.equal(json.status, 1);
    const findings = JSON.parse(json.stdout);
    assert.equal(findings.length >= 2, true);
    for (const f of findings) {
      assert.equal(f.snippet.includes('*'), true);
      assert.equal(f.snippet.length < 32, true);
    }
    assert.equal(json.stdout.includes(sample.host), false);
    assert.equal(json.stdout.includes(sample.uuid), false);

    // A broken config must fail closed with exit code 2.
    writeFileSync(join(dir, '.gitleaks.toml'), '[[rules]]\nid = "broken"\n');
    const broken = spawnSync('node', ['scripts/check-staged-secrets.mjs'], { cwd: dir, encoding: 'utf8' });
    assert.equal(broken.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shell scripts pass sh -n and install-hooks.sh is idempotent and CI-safe', () => {
  const syntax = run('sh', ['-n', '.githooks/pre-commit', 'scripts/install-hooks.sh']);
  assert.equal(syntax.status, 0);

  const dir = makeTempRepo();
  try {
    const ci = spawnSync('sh', ['scripts/install-hooks.sh'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, CI: '1' },
    });
    assert.equal(ci.status, 0);
    assert.throws(() => git(dir, ['config', '--get', 'core.hooksPath']));

    for (let i = 0; i < 2; i += 1) {
      const install = spawnSync('sh', ['scripts/install-hooks.sh'], { cwd: dir, encoding: 'utf8', env: { ...process.env, CI: '' } });
      assert.equal(install.status, 0);
      assert.match(install.stdout, /git config --unset core\.hooksPath/);
      assert.equal(git(dir, ['config', '--get', 'core.hooksPath']), '.githooks');
    }
    git(dir, ['config', '--unset', 'core.hooksPath']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('commit identity check accepts noreply and rejects real emails in the incremental range', () => {
  const dir = makeTempRepo();
  try {
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    git(dir, ['add', 'a.txt']);
    git(dir, ['commit', '-q', '-m', 'noreply commit']);
    const ok = spawnSync('node', [repoPath('scripts/check-commit-identities.mjs')], { cwd: dir, encoding: 'utf8' });
    assert.equal(ok.status, 0);

    git(dir, ['config', 'user.email', `owner@${'acme-corp' + '.com'}`]);
    writeFileSync(join(dir, 'b.txt'), 'b\n');
    git(dir, ['add', 'b.txt']);
    git(dir, ['commit', '-q', '-m', 'real email commit']);
    const bad = spawnSync('node', [repoPath('scripts/check-commit-identities.mjs'), '--json'], { cwd: dir, encoding: 'utf8' });
    assert.equal(bad.status, 1);
    const report = JSON.parse(bad.stdout);
    assert.equal(report.violations.length, 2);
    assert.equal(JSON.stringify(report).includes(`owner@${'acme-corp' + '.com'}`), false);

    // A later noreply commit is checked incrementally without failing on the older bad email.
    git(dir, ['config', 'user.email', 'test@users.noreply.github.com']);
    writeFileSync(join(dir, 'c.txt'), 'c\n');
    git(dir, ['add', 'c.txt']);
    git(dir, ['commit', '-q', '-m', 'noreply commit again']);
    const badSha = git(dir, ['rev-parse', 'HEAD~1']);
    const scoped = spawnSync('node', [repoPath('scripts/check-commit-identities.mjs'), '--from', badSha], { cwd: dir, encoding: 'utf8' });
    assert.equal(scoped.status, 0);

    // Invalid revision fails closed with exit code 2.
    const invalid = spawnSync('node', [repoPath('scripts/check-commit-identities.mjs'), '--from', 'no-such-ref'], { cwd: dir, encoding: 'utf8' });
    assert.equal(invalid.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CI workflow parses with yaml and enforces pinned version, checksum and fail-closed scan', () => {
  const wf = parse(readFileSync(repoPath('.github/workflows/gitleaks.yml'), 'utf8'));
  assert.deepEqual(wf.on, ['push', 'pull_request', 'workflow_dispatch']);
  assert.equal(wf.permissions.contents, 'read');
  const steps = wf.jobs.gitleaks.steps;
  const checkout = steps.find((s) => s.uses === 'actions/checkout@v4');
  assert.ok(checkout);
  assert.equal(checkout.with['fetch-depth'], 0);
  assert.equal(checkout.with['persist-credentials'], false);

  const install = steps.find((s) => /Install pinned gitleaks/.test(s.name));
  assert.match(install.run, /set -eu/);
  assert.match(install.run, /8\.18\.4/);
  assert.match(install.run, /checksums\.txt/);
  assert.match(install.run, /sha256sum -c/);
  assert.equal(install.run.includes('|| true'), false);

  // The checksum asset is versioned, and the checked path must match the downloaded tarball.
  assert.ok(install.run.includes('curl -fsSL "${BASE}/gitleaks_${VERSION}_checksums.txt" -o /tmp/checksums.txt'));
  assert.equal(install.run.includes('"${BASE}/checksums.txt"'), false);
  const download = install.run.match(/curl -fsSL "\$\{BASE\}\/\$\{ARCHIVE\}" -o "([^"]+)"/);
  assert.ok(download);
  assert.equal(download[1], '/tmp/${ARCHIVE}');
  assert.ok(install.run.includes('grep -E "[[:space:]]${ARCHIVE}\\$" /tmp/checksums.txt | sed'));
  assert.ok(install.run.includes(`sed "s#  \${ARCHIVE}\\$#  ${download[1]}#"`));
  assert.ok(install.run.includes(`tar -xzf "${download[1]}" -C /tmp gitleaks`));

  const scan = steps.find((s) => /Scan repository with gitleaks/.test(s.name));
  assert.match(scan.run, /--config \.gitleaks\.toml/);
  assert.match(scan.run, /--redact/);
  assert.match(scan.run, /--exit-code 1/);

  const identity = steps.find((s) => /Check commit identities/.test(s.name));
  assert.match(identity.run, /node scripts\/check-commit-identities\.mjs/);

  const owners = readFileSync(repoPath('.github/CODEOWNERS'), 'utf8');
  assert.match(owners, /^\/\.gitleaks\.toml @jasonhong-w$/m);
  assert.match(owners, /^\/\.github\/workflows\/gitleaks\.yml @jasonhong-w$/m);
  assert.match(owners, /^\/\.githooks\/pre-commit @jasonhong-w$/m);
  assert.match(owners, /^\/scripts\/check-staged-secrets\.mjs @jasonhong-w$/m);
});
