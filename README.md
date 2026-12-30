# Everything-as-Code

> Anything-as-Pipeline

Represent Web/GUI operations as **stable, unambiguous** YAML pipelines (web first). Built on Playwright; it tries
[opencli](https://github.com/jackwener/opencli) first and **falls back as a whole** to playwright + semantic locators when opencli is unavailable.

Core guarantees:

1. **Text-unchanged check**: if the displayed text of a clicked button / operated form differs from the YAML anchor, it errors and exits immediately.
2. **AI review**: on the playwright path, a screenshot is sent to an LLM after every interaction; a structured anomaly output interrupts execution (only `content` is parsed, reasoning is ignored).
3. **Stable & unambiguous**: normalized plan + checksum + semantic locators + runtime uniqueness check + strict field allowlist.

## Install

```bash
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install
```

(Reuses a cached chromium; remove the env var to download the browser yourself.)

## Quick start

```bash
# 1. Compile YAML -> plan JSON (written to artifacts/)
node src/cli.js compile examples/login.yaml

# 2. Run (use playwright directly, AI review off, so it works without a key)
node src/cli.js run examples/login.yaml --backend playwright --ai-review off

# Or via npm scripts
npm run compile -- examples/login.yaml
npm run run -- examples/login.yaml --backend playwright --ai-review off
```

Example success output (`--json`, abbreviated):

```json
{
  "ok": true,
  "backend": "playwright",
  "stepsExecuted": 4,
  "aiReviewSkipped": { "enabled": false, "reason": "OFF" }
}
```

## YAML example

```yaml
version: 1
name: "Login example"
config:
  backend: auto            # auto | opencli | playwright
  ai_review: auto          # auto | on | off (playwright path only)
  fail_open: false         # whether to allow through on AI review call failure
  session: pipeline        # opencli --session name
steps:
  - id: open_page
    action: open
    url: "file:///path/to/site.html"
  - id: fill_email
    action: fill
    target: { label: "Email" }
    text: "Email"            # displayed-text anchor (required for interactive steps)
    value: "user@example.com"
  - id: click_login
    action: click
    target: { role: button, name: "Login", exact: true }
    text: "Login"
```

Displayed-text anchors must match the target page's visible text exactly (after whitespace normalization).

### Cross-step values & final URL

Use `capture` to extract deduplicated IPv4 addresses from all elements matching `target` into a variable (`save`, optional `take: N`), then reference it in later `value` / `values[]` / `url` fields with `${name}` (comma-joined) or `${name[index]}` (0-based single element). `text` is never interpolated. Both success and failure results include `finalUrl` (the page URL read before closing the driver, or `null`), printed as `页面 URL: ...` in human output. See [docs/pipeline-schema.md](docs/pipeline-schema.md).

### Input parameters (`params`)

Declare pipeline inputs under top-level `params` (declarations only — runtime values never enter the plan or checksum):

```yaml
version: 1
name: "Parameterized example"
config: { backend: playwright, ai_review: off }
params:
  ips:
    type: array
    required: true
    description: "Target hosts"
steps:
  - { id: open_page, action: open, url: "https://example.test/" }
  - id: fill_ips
    action: fill
    target: { label: "Hosts" }
    text: "Hosts"
    value: "${ips}"
```

Reference declared names via `${ips}` or `${ips[0]}`. Priority (high → low): `capture.save` > `--param` > `--params-file` > `PIPELINE_PARAMS` > `params.<name>.default` > undefined (`DriverError` at runtime). `required: true` without a default fails before driver init (`CompileError`, exit 2). Repeated `--param ips=...` appends for `type: array`; `--param` values may contain `=` after the name. Plugins see resolved values in `ctx.vars` from `beforeRun` onwards (`ctx.vars` is read-only).

```bash
node src/cli.js run pipeline.yaml --backend playwright --ai-review off \
  --param 'ips=10.0.0.1,10.0.0.2' --param 'ips=10.0.0.3'
node src/cli.js run pipeline.yaml --params-file ./params.yaml    # JSON or YAML object mapping
PIPELINE_PARAMS='{"ips":["10.0.0.1","10.0.0.2"]}' node src/cli.js run pipeline.yaml
```

Full schema: [docs/pipeline-schema.md](docs/pipeline-schema.md); architecture: [docs/design.md](docs/design.md).

### Plugin extension

General-purpose plugins can observe a run via a fixed set of hooks (`beforeRun`, `afterDriverInit`,
`beforeStep`, `afterStep`, `onError`, `afterRun`) using `--plugin` (repeatable, or `PIPELINE_PLUGINS`)
and optional `--plugin-config` (`{ "<plugin.name>": {...} }` JSON string or file). Hooks receive a
read-only context plus a shared `pluginState` object. See [docs/plugin-api.md](docs/plugin-api.md).

#### Screenshot webhook plugin

The bundled `screenshot-webhook` plugin takes a JPEG screenshot before every playwright step and
pushes it to a WeCom group robot (`beforeStep` runs before `open`/`readText`/`count`/`perform`):

```bash
PIPELINE_WEBHOOK_KEY='<your-key>' \
  node src/cli.js run examples/login.yaml --backend playwright --ai-review off \
  --plugin ./src/plugins/screenshot-webhook.js --json
```

Set `PIPELINE_PLUGINS='./src/plugins/screenshot-webhook.js'` to enable it for every run. Failures are
fail-open by default (redacted warnings on stderr only; `--json` stdout remains valid JSON); set
`strict` in plugin config for fail-closed behavior (`PluginError`, exit code 40). Screenshots contain
visible page content; keys, cookies, tokens, URL queries, and long base64 payloads are redacted from
all captions and warnings. See [docs/webhook-notifications.md](docs/webhook-notifications.md).

| Environment variable | Description |
| --- | --- |
| `PIPELINE_WEBHOOK_URL` / `WOA_LOGIN_WEBHOOK_URL` | Full HTTPS webhook URL with `key` (compatibility fallback) |
| `PIPELINE_WEBHOOK_KEY` / `WOA_LOGIN_WEBHOOK_KEY` | Webhook key (compatibility fallback) |
| `PIPELINE_WEBHOOK_INCLUDE_CAPTION` | Send a redacted caption before each image (`false`) |
| `PIPELINE_WEBHOOK_MAX_RETRIES` | Retry count for 429/5xx/`45009`/network errors (`2`) |
| `PIPELINE_WEBHOOK_RETRY_DELAY_MS` | Linear backoff base in ms (`1000`) |
| `PIPELINE_WEBHOOK_TIMEOUT_MS` | Request timeout in ms (`10000`) |
| `PIPELINE_WEBHOOK_MAX_IMAGE_BYTES` | Max raw JPEG bytes (`2097152`) |
| `PIPELINE_WEBHOOK_FAIL_OPEN` | Allow through on notification failure (`true`) |
| `PIPELINE_WEBHOOK_SKIP_INITIAL_BLANK` | Skip the initial blank/open screenshot (`false`) |
| `PIPELINE_WEBHOOK_QUALITY` | JPEG quality (`70`) |
| `PIPELINE_WEBHOOK_STRICT` | Inverse of `failOpen`; `1` enables fail-closed (`false`) |

## Validate / normalize a pipeline

Read-only validation (no browser, no `artifacts/` writes) checks schema compilation,
plan checksum/normalization, text-anchor conflicts, target dimensions, and URL schemes:

```bash
node src/cli.js validate examples/login.yaml --json
npm run validate -- examples/login.yaml
node src/cli.js validate artifacts/login.plan.json   # checksum + normalization
npm run snapshot -- file:///path/to/site.html --out snapshot.json
```

The report contains `ok`, `kind`, `source`, `checksum`, `steps`, `errors`, `warnings`.
Exit codes: `0` clean, `2` compile/validation errors, `1` unreadable file or invalid JSON.

## Authoring with the OpenCode skill (`web-pipeline-author`)

OpenCode V2 auto-discovers project-level skills from `.opencode/skills/`, so no edit to
gitignored `opencode.jsonc` is needed. The skill guides read-only inspection, interactive
step selection, and a mandatory validation gate:

```bash
node .opencode/skills/web-pipeline-author/scripts/author-session.mjs open <url> --notify
node .opencode/skills/web-pipeline-author/scripts/validate-pipeline.mjs <draft.yaml> [--human]
node .opencode/skills/web-pipeline-author/scripts/author-session.mjs perform '<step-json>' --confirm-danger --notify
node .opencode/skills/web-pipeline-author/scripts/author-session.mjs close
node .opencode/skills/web-pipeline-author/scripts/inspect-ui.mjs <url>   # read-only fallback
node src/cli.js run <yaml> --backend playwright --ai-review off   # optional trial run (side-effecting)
```

`author-session.mjs` restores login state from a persistent Chromium profile and a small session
metadata file (no credentials); `--notify` and `perform` push page screenshots to the configured
WeCom robot (fail-open if unset). The snapshot reports `E_AMBIGUOUS_TARGET` for elements that can't
be uniquely identified, and the skill refuses to record such a step until the user explicitly
disambiguates (matching the engine's `AmbiguousTargetError`). See
`.opencode/skills/web-pipeline-author/SKILL.md` for the two-form workflow (default-safe A =
record only / end, B = *danger* really execute) and
[docs/webhook-notifications.md](docs/webhook-notifications.md) for webhook setup.

## Backend strategy

- `backend: auto` (default): probe with `opencli doctor` first. If available, opencli runs the whole pipeline; if unavailable (or an unrecoverable backend error occurs mid-run), **fall back as a whole** to a fresh playwright run from the beginning, and record the reason in the result's `fallback` field.
- `backend: opencli` / `playwright`: explicit, no fallback.
- The two backends do not share a session; mixing backends per step is forbidden. opencli's `error.outcome:"unknown"` never auto-replays a write operation.

## Text-unchanged check

The `text` of every interactive step is a displayed-text anchor:

- Button / link: visible `innerText`;
- Form control: associated `<label>` text or `placeholder`.

At runtime `readText(target)` and `normalizeText` (trim + collapse whitespace) are compared exactly against the anchor; a mismatch yields
`TextMismatchError` (exit code 10). Then, if `count(target)` matches more than one element and `nth` is not specified → `AmbiguousTargetError` (11).

## AI review (playwright only)

After every interactive action `page.screenshot()` is sent to the LLM, which must return structured output `{"has_error": boolean, "message": string}`:

- `has_error: true` → always interrupt (`AIReviewError`, 20), regardless of `fail_open`;
- LLM call failure (network / parse / empty content / no vision support) → allow through with a warning when `fail_open: true`, otherwise interrupt;
- `mode: off` or no key (with `auto`) → skip; `mode: on` without a key → `AIReviewConfigError` (21).

Only `choices[0].message.content` is parsed; `reasoning_content` is ignored entirely. Recommended: `model: hy4-flash` + `max_tokens: 1200`.

## Configuration

Priority (high → low): CLI flags → environment variables → `opencode.jsonc`'s `providers.team-api.settings` → `MY_MODEL_API_KEY`.

| CLI | Env var | Description |
| --- | --- | --- |
| `--base-url` | `OPENAI_BASE_URL` | gateway base URL |
| `--api-key` | `OPENAI_API_KEY` / `MY_MODEL_API_KEY` | API key |
| `--model` | `LLM_MODEL` | model, default `hy4-flash` |
| `--max-tokens` | `LLM_MAX_TOKENS` | default 1200; min 2048 when choosing `hy4` |
| `--ai-review` | — | auto/on/off |
| `--fail-open` | — | allow through when LLM fails |
| `--backend` | — | auto/opencli/playwright |
| `--plugin` | `PIPELINE_PLUGINS` | repeatable plugin path or package name |
| `--plugin-config` | `PIPELINE_PLUGIN_CONFIG` | JSON string or file path with per-plugin options |
| `--param` | — | repeatable `name=value` input parameter (values never enter checksum) |
| `--params-file` | — | JSON/YAML file with `{ "<name>": <value> }` parameter mapping |
| — | `PIPELINE_PARAMS` | JSON string or file path with parameter mapping |
| `--json` | — | structured output |

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | success |
| 1 | driver / other error |
| 2 | compile error (CompileError) |
| 10 | text anchor mismatch |
| 11 | semantic locator ambiguity |
| 20 | AI review anomaly / call failure (fail-closed) |
| 21 | AI review config error (no key and mode=on) |
| 30 | backend unavailable / fallback |
| 40 | plugin load / setup / hook error (PluginError) |

## Tests

```bash
npm test                  # unit tests (incl. integration tests with local fixtures)
npm run test:integration  # integration tests only (real playwright + cached chromium)
```

When scanning the repository for internal-network identifiers, exclude `node_modules/` to avoid unrelated keyword matches in dependencies.

## Secret scanning

A two-gate setup prevents sensitive data from entering git history:

- **Local pre-commit gate**: `npm run secrets:install-hook` sets `core.hooksPath` to `.githooks`; `.githooks/pre-commit` runs pinned-compatible `gitleaks protect --staged --config .gitleaks.toml --redact --no-banner` (with a zero-dependency Node fallback scanner when gitleaks is unavailable). Any leak blocks the commit; there is no skip environment variable.
- **CI gate**: `.github/workflows/gitleaks.yml` installs a SHA256-verified gitleaks binary and runs `gitleaks detect --source . --config .gitleaks.toml --redact --no-banner --exit-code 1`, plus an incremental noreply author/committer identity check.

All custom rules live in `.gitleaks.toml` (generic internal domain suffix labels, non-placeholder emails, UUID-shaped keys, numeric template IDs, and CJK business/flow entity names in structured files). To run the local fallback scanner over tracked files:

```bash
npm run secrets:check
```

Use a GitHub noreply address (`<account-id>+<username>@users.noreply.github.com`) for commits. `--no-verify` bypasses the local hook only; CI still enforces the same rules. For allowlist maintenance, version/checksum upgrades, incident response, and the internal suffix trade-off, see [docs/secret-scanning.md](docs/secret-scanning.md).

## Known limitations

- Drag actions are ignored for now.
- Read-only snapshots do not wait for SPA hydration or async content; wait for the page to settle before re-snapshotting.
- opencli requires real Chrome + the Browser Bridge extension + a daemon; probing fails in headless environments and falls back.
- opencli v2.1.0 contract: semantic selectors are only `role=`/`label=`/`text=`; `placeholder`/`testid` use flags, the key command is `keys`; uniqueness reuses `matches_n` from `get text` / `run-code` envelopes, returning `null` and degrading when missing.
- Real-gateway vision and opencli end-to-end need CI / manual environment verification (see "unverified items" in docs/design.md).
