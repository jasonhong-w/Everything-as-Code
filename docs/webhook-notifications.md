# Webhook notifications (WeCom group robot)

Both the bundled `screenshot-webhook` plugin and the interactive authoring session can push JPEG
page screenshots to a WeCom group robot. Screenshots contain the visible page content; treat them
as sensitive.

## Credentials and configuration priority

Credentials are never hardcoded or written into the repository. Resolution order (high → low):

1. `options` passed to plugin `setup` (i.e. the `screenshot-webhook` entry of `--plugin-config` /
   `PIPELINE_PLUGIN_CONFIG`), including `webhookConfigPath` pointing to a JSON file **outside** the
   repository; for `author-session.mjs`, `PIPELINE_WEBHOOK_CONFIG_PATH` supplies the same external
   JSON config file;
2. `PIPELINE_WEBHOOK_URL` / `PIPELINE_WEBHOOK_KEY`;
3. compatibility fallback `WOA_LOGIN_WEBHOOK_URL` / `WOA_LOGIN_WEBHOOK_KEY`;
4. none → notifications are disabled (fail-open warning on stderr).

`webhookUrl` must be HTTPS on `qyapi.weixin.qq.com` with path `/cgi-bin/webhook/send`, no port or
userinfo, and a `key` query parameter; `webhookKey` must match `^[A-Za-z0-9_-]+$`. Placeholder
values (`<...>`, `YOUR_`, `CHANGEME`, `REPLACE`, `TODO`, `xxx`) are rejected. A `key` in
`webhookUrl` backfills `webhookKey`; the outgoing request URL is rebuilt from the public base and
that `key` only (extra query parameters and fragments are dropped).

| Environment variable | Option key | Default | Description |
| --- | --- | --- | --- |
| `PIPELINE_WEBHOOK_URL` / `WOA_LOGIN_WEBHOOK_URL` | `webhookUrl` | — | Full HTTPS webhook URL with `key` |
| `PIPELINE_WEBHOOK_KEY` / `WOA_LOGIN_WEBHOOK_KEY` | `webhookKey` | — | Webhook key (URL is built from the public base) |
| — | `webhookConfigPath` | — | Path to a JSON config file outside the repo (plugin `setup`) |
| `PIPELINE_WEBHOOK_CONFIG_PATH` | — | — | Path to a JSON config file outside the repo (`author-session.mjs` only; never logged) |
| `PIPELINE_WEBHOOK_INCLUDE_CAPTION` | `includeCaption` | `false` | Send a text caption before each image |
| `PIPELINE_WEBHOOK_MAX_RETRIES` | `maxRetries` | `2` | Retry count for transient failures |
| `PIPELINE_WEBHOOK_RETRY_DELAY_MS` | `retryDelayMs` | `1000` | Linear backoff base (ms): `retryDelayMs * (attempt + 1)` |
| `PIPELINE_WEBHOOK_TIMEOUT_MS` | `timeoutMs` | `10000` | Per-request timeout (ms) |
| `PIPELINE_WEBHOOK_MAX_IMAGE_BYTES` | `maxImageBytes` | `2097152` | Max raw JPEG bytes (2 MB) |
| `PIPELINE_WEBHOOK_FAIL_OPEN` | `failOpen` | `true` | Allow pipeline through on notification failure |
| `PIPELINE_WEBHOOK_SKIP_INITIAL_BLANK` | `skipInitialBlank` | `false` | Skip the screenshot before the initial blank/open step |
| `PIPELINE_WEBHOOK_QUALITY` | `quality` | `70` | JPEG quality (0–100) |
| `PIPELINE_WEBHOOK_STRICT` | `strict` | `false` | Inverse of `failOpen` (`strict=1` → `failOpen=false`) |

Numeric options accept non-negative finite numbers; boolean options accept `1/true/yes/on` and
`0/false/no/off` (case-insensitive).

## WeCom message formats

- Text: `{ "msgtype": "text", "text": { "content": "...", "mentioned_list": [...] } }`
  (only `content` is sent by the notifier).
- Image: `{ "msgtype": "image", "image": { "base64": "<raw base64, no data: prefix>", "md5": "<lowercase hex md5 of raw bytes>" } }`.
  The image digest is computed from the decoded bytes, so `data:`-prefixed or base64 inputs are
  normalized before sending. Images larger than `maxImageBytes` are rejected.
- `errcode === 0` means success. HTTP 429, 5xx, `errcode === 45009`, and network errors are retried;
  other errors fail immediately. A failed request raises `NotifyError` with `errcode` and `retryable`.

## Failure policy and `--json` stdout

- Default **fail-open**: missing credentials, screenshot errors, and send failures produce a single
  redacted warning on **stderr**; the pipeline continues and its exit code is unchanged.
- **fail-closed (`strict`)**: set `strict: true` in plugin config (or
  `PIPELINE_WEBHOOK_STRICT=1`) to turn notification failures into `PluginError` (exit code `40`).
- `redactWebhook` removes full webhook URLs, `key=...`, long base64 strings, and
  `cookie`/`token`/`secret`/`password`/`authorization` assignments, replacing them with
  `<REDACTED*>`. Captions contain only step `seq`/`id`/`action` and a redacted target description —
  never `step.value`, `values`, URL query strings, cookies, or keys.
- The plugin and authoring CLI **never** call `console.log` or `logger.info` for diagnostics, so
  `--json` stdout stays valid JSON with no warning text mixed in.

## Enabling the bundled plugin

```bash
PIPELINE_WEBHOOK_KEY='<your-key>' \
  node src/cli.js run examples/login.yaml --backend playwright --ai-review off \
  --plugin ./src/plugins/screenshot-webhook.js
```

Or enable it for every run via `PIPELINE_PLUGINS`:

```bash
PIPELINE_PLUGINS='./src/plugins/screenshot-webhook.js' \
PIPELINE_WEBHOOK_KEY='<your-key>' \
  node src/cli.js run examples/login.yaml --backend playwright --ai-review off --json
```

Per-plugin options via `--plugin-config` (JSON string or path to a JSON file outside the repo):

```bash
node src/cli.js run examples/login.yaml --plugin ./src/plugins/screenshot-webhook.js \
  --plugin-config '{"screenshot-webhook":{"includeCaption":true,"quality":60}}'
```

The `beforeStep` hook fires before `driver.open/readText/count/perform`, so each step's screenshot
shows the page **before** that step executes. Non-playwright backends (`opencli`, `fake`) skip the
screenshot with one redacted warning.

## Interactive authoring session

```bash
node .opencode/skills/web-pipeline-author/scripts/author-session.mjs open <url> --notify
node .opencode/skills/web-pipeline-author/scripts/author-session.mjs snapshot [--notify]
node .opencode/skills/web-pipeline-author/scripts/author-session.mjs notify [caption]
node .opencode/skills/web-pipeline-author/scripts/author-session.mjs perform '<step-json>' --confirm-danger --notify
node .opencode/skills/web-pipeline-author/scripts/author-session.mjs close
```

Each command is a separate process that restores login state from a persistent Chromium profile and
reads `<tmpdir>/action-pipeline-author-session.json` (`userDataDir` + `currentUrl` only). `headless`
defaults to headed unless `PIPELINE_AUTHOR_HEADLESS=1` or `--headless` is set. `snapshot` is
read-only; `perform` requires `--confirm-danger` (exit code `2` otherwise) and pushes the
post-action screenshot automatically. `close` deletes only the session metadata file, not the
persistent profile. Set `PIPELINE_WEBHOOK_CONFIG_PATH` to load credentials and options from a JSON
file outside the repository; the path and its contents are never logged or written into the repo.
