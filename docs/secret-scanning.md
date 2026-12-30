# Secret scanning

This repository uses a two-gate secret-scanning setup:

1. **Local gate**: `.githooks/pre-commit` runs gitleaks on staged changes, with a zero-dependency Node scanner as a fail-closed fallback.
2. **CI gate**: `.github/workflows/gitleaks.yml` runs a pinned gitleaks build over the full checkout and checks commit identities on the incremental commit range.

Both gates read the same rule source of truth: `.gitleaks.toml`. There is no skip environment variable and no `.gitleaksignore`.

## Rules

`.gitleaks.toml` sets `[extend] useDefault = true` (all gitleaks v8 default rules) and adds five generic custom rules:

| Rule ID | Detects | Scope / exceptions |
| --- | --- | --- |
| `eac-internal-host-suffix` | Hostnames ending in the generic internal/IDC suffix labels `(?:woa\|oa)\.com` | All files; suffix labels only, no concrete hostnames in the rule |
| `eac-corporate-email` | Email addresses outside reserved public/placeholder domains | Per-rule allowlist for `example.com`, `example.test`, `example.org`, `example.net`, `@invalid`, `@users.noreply.github.com`, and the public WeCom API host |
| `eac-uuid-secret` | UUID-shaped credential values such as webhook keys | Per-rule allowlist for the nil UUID placeholder |
| `eac-template-id` | Numeric template identifiers (`template_id` / `template-id` with 3+ digits) | Per-rule allowlist for all-zero placeholder IDs |
| `eac-internal-entity-cjk` | Internal business/flow/project/product/app names with key/value context (CJK or `business_name` / `flow_name` / `project_name`) | `.yaml` / `.yml` / `.json` only; per-rule allowlist for public example pipelines and `.gitleaks.toml` itself |

Global `[allowlist]` exceptions are narrow literal regexes with English comments naming the corresponding file and reason: hermetic test-stub values, a deterministic plan checksum, public API host constants, authorization header templates, and reserved example-domain addresses. Whole-directory bypasses such as `^test/` are deliberately forbidden. `.gitleaks.toml` must never match its own rules.

### Why only generic internal domain suffixes?

This is a public repository. Listing concrete internal system hostnames in a public config would itself disclose the internal topology we are trying to protect. The rule therefore matches only the generic `(?:woa|oa)\.com` suffix labels and relies on `[rules.allowlist]` for known public hosts. This is an intentional trade-off: it catches accidental internal URLs without publishing a target inventory, at the cost of not distinguishing individual internal systems. If a specific public-looking host needs an exception, add a narrowly commented `[rules.allowlist]` regex for that host only.

## Install and run

To enable the local gate (called automatically by `npm install` via `prepare`):

```bash
npm run secrets:install-hook    # sets core.hooksPath=.githooks, idempotent
git config --get core.hooksPath # -> .githooks
```

Disable it at any time with `git config --unset core.hooksPath`. In CI (`CI=1`) or outside a git worktree the installer exits 0 without changing configuration. It never downloads or installs a binary.

Manual scans:

```bash
# Zero-dependency fallback scanner over all tracked working-tree files
npm run secrets:check

# Prefer the real gitleaks binary when available
GITLEAKS_BIN=gitleaks gitleaks protect --staged --config .gitleaks.toml --redact --no-banner
gitleaks detect --source . --config .gitleaks.toml --redact --no-banner --exit-code 1

# Identity metadata check over the incremental range
node scripts/check-commit-identities.mjs --from <base-sha> --to HEAD --json
```

`.githooks/pre-commit` locates the repository root and uses `${GITLEAKS_BIN:-gitleaks}` if the binary is on `PATH` (or pointed to by `GITLEAKS_BIN`). It tries `gitleaks protect --staged`, falls back to `gitleaks detect --staged` for version compatibility, and falls back to `node scripts/check-staged-secrets.mjs` when the binary is missing or the CLI is incompatible. Any leak or runtime failure blocks the commit with a non-zero exit code; only redacted diagnostics are printed to stderr.

### Fallback scanner scope

`scripts/check-staged-secrets.mjs` is a zero-dependency safety net, not a full gitleaks reimplementation:

- Parses the supported subset of `.gitleaks.toml`: `[extend]`, `[[rules]]` (`id`, `description`, `regex`, `keywords`, `entropy`, `paths`), `[allowlist]`, and `[rules.allowlist]` (`paths`, `regexes`, `stopwords`), including TOML literal strings and inline/multiline arrays.
- Default mode reads `git diff --cached --no-ext-diff --no-color --unified=0` for added line numbers and `git show :<path>` for staged blobs; `--all` reads tracked working-tree files. Files over 1 MB and binary files are skipped.
- Applies regex, `keywords` prefilter, Shannon `entropy`, path filters, and allowlists; prints only `rule-id`, `path:line`, and a masked snippet.
- Exit codes: `0` clean, `1` findings, `2` config or runtime error (fail-closed).
- Covers the custom rules only; gitleaks default rules require the real binary. Always install gitleaks locally for full parity with CI.

## False positives and allowlist maintenance

1. Prefer fixing the code or moving real values out of the repository (environment variables, secret manager).
2. For a genuinely public constant or hermetic test fixture, add the **narrowest** possible entry to `.gitleaks.toml`:
   - Use `[rules.allowlist]` with a `regexes` entry matching only the exact literal, or `paths` limited to one specific file.
   - Add an English comment stating why the value is safe and which file contains it.
   - Never add `^test/` or a wildcard directory to `[allowlist].paths`, never create `.gitleaksignore`, and never weaken a rule regex to hide a finding.
3. Verify with both `npm run secrets:check` and `gitleaks detect --source . --config .gitleaks.toml --exit-code 0`, and confirm that a deliberate sensitive sample still triggers the rule.
4. `.github/CODEOWNERS` requires owner review for changes to `.gitleaks.toml`, the workflow, hooks, and scanners.

## Upgrading gitleaks and checksums

The version is pinned in `.github/workflows/gitleaks.yml` (currently `8.18.4`). To upgrade:

1. Choose a release tag and its `gitleaks_<version>_linux_x64.tar.gz` asset.
2. Update `VERSION` in the workflow. The job downloads `checksums.txt` from the **same release tag** and verifies the archive with `sha256sum -c` before extraction; a missing or mismatched checksum fails the job.
3. Re-run `gitleaks detect --source . --config .gitleaks.toml --exit-code 1` locally with the new binary, adjust narrow allowlists if new default rules fire, and update the version note in this document.

Never add `|| true` to download, checksum, or scan commands: all failures must be fail-closed.

## GitHub noreply commit identities

Git author/committer emails are metadata, so content scanners cannot see them. `scripts/check-commit-identities.mjs` checks only the incremental commit range (`--from <base> --to HEAD`, defaulting to the tip commit) and fails if either email is not a GitHub noreply address (`@users.noreply.github.com`) or an approved bot noreply identity. It does not perform a full-history audit and does not maintain a SHA exemption file.

Configure your local identity before committing:

```bash
git config user.name "<your GitHub username>"
git config user.email "<account-id>+<username>@users.noreply.github.com"
```

Set "Keep my email addresses private" and "Block command line pushes that expose my email" in GitHub account settings as well.

**Existing history boundary**: commit `fa46d70` already contains a real corporate email in git metadata. The incremental identity check intentionally does not fail on pre-existing commits; removing it from history requires a separate, coordinated history rewrite (e.g. `git filter-repo` plus force push and collaborator re-clone), which is out of scope for this change.

## Relationship to GitHub Secret Scanning and Push Protection

- **GitHub Secret Scanning / Push Protection** (server-side, repository/org setting) catches known token formats before they reach the remote and scans existing history. It is not a replacement for local/CI scanning because it does not know internal host suffixes, UUID webhook keys, numeric template IDs, or internal entity names.
- **Pre-commit hook** stops accidental commits before they are created and gives immediate feedback.
- **CI gate** is the backstop when a developer bypasses the local hook (see below) or does not install hooks.
- Server-side settings and branch protection are repository administration tasks and are not configured by these files.

## Bypassing the local hook

`git commit --no-verify` skips the pre-commit hook. It is not blocked by a skip env var and is not the intended workflow; the CI workflow re-runs the same `.gitleaks.toml` over the full checkout and will fail on any leak. Do not push `GITLEAKS_BIN` pointing at a stub binary to bypass the gate.

## Incident response

If a real secret is committed or pushed:

1. **Rotate/revoke first** at the issuer (webhook robot, API gateway, LLM provider, internal service). Treat the secret as compromised even if the commit is later deleted.
2. **Stop further propagation**: do not just add an allowlist entry; remove the value from working tree, staged content, and all history.
3. **Clean history** with `git filter-repo` (or BFG), force-push the rewritten refs, and ask collaborators to re-clone; purge GitHub Actions caches/artifacts that may contain the value.
4. **Review access logs** for the exposed credential window and contact repository owners (`@jasonhong-w` via `.github/CODEOWNERS`).
5. **Improve detection**: add a generic rule or a narrowly documented allowlist adjustment, then verify both gates with a synthetic sample before closing the incident.

## History cleanup boundary

With this configuration, `gitleaks detect --source . --config .gitleaks.toml` reports **0 findings across the existing 7 commits** because the known test-stub fake values are narrowly allowlisted. Running with gitleaks default rules and no allowlists reports 3 `generic-api-key` findings from those test stubs. Existing history is not rewritten by this change; if strict default-rule scanning over all historical commits is required later, handle the test fixtures and the `fa46d70` metadata as a separate planned history rewrite.
