---
name: web-pipeline-author
description: Inspect a Web UI with a read-only snapshot tool and interactively record a stable action-pipeline YAML step by step, asking the user to choose each step's action and target, then validate/normalize it before saving. Use when authoring, reviewing, or checking a pipeline YAML for a web page.
---

# Web pipeline author

Interactively author a stable, unambiguous `action-pipeline` YAML for a Web page.
Everything below uses paths relative to the project root. Never edit gitignored `opencode.jsonc`.

## 0. Pre-flight disclosure & screenshot webhook

Before starting, tell the user: this workflow **sends page screenshots (containing visible page
content) to the configured WeCom group robot** at each page view / interaction so they can follow
along. Screenshots are pushed by `author-session.mjs` (`--notify`, and automatically after `perform`):

- Credentials come **only** from environment variables (`PIPELINE_WEBHOOK_KEY` or
  `PIPELINE_WEBHOOK_URL`, with compatibility fallback `WOA_LOGIN_WEBHOOK_KEY` /
  `WOA_LOGIN_WEBHOOK_URL`) or a setup config file **outside** this repository.
- Never echo, log, or write webhook keys, cookies, tokens, or credentials to stdout/stderr, draft
  YAML, session metadata, or any repository file. URL query strings and base64 payloads are redacted
  from captions and warnings.
- If no credentials are configured, notifications are **fail-open**: one redacted stderr warning and
  authoring continues with `screenshotSent: false`.

## 1. Ask for the URL and open an authoring session

Ask the user for the target URL, then run:

```bash
node .opencode/skills/web-pipeline-author/scripts/author-session.mjs open <url> --notify
```

This creates/reuses a persistent Chromium profile plus `<tmpdir>/action-pipeline-author-session.json`
(`userDataDir` + `currentUrl` only, no credentials), opens `<url>`, renders a snapshot, and (with
`--notify`) pushes a **current-page screenshot** to WeCom. Check `screenshotSent` in the JSON result
and confirm to the user whether the screenshot was sent (or note the fail-open warning).

Read-only fallback when no persistent session is needed:
`node .opencode/skills/web-pipeline-author/scripts/inspect-ui.mjs <url>` — navigates and reads the
DOM only; never clicks, fills, or screenshots.

Summarize `snapshot.elements` as a numbered list using:

`index | role/name | suggestedAction | suggestedTextAnchor | targetDescription`

Echo **all** `warnings`, and prominently surface **all** `errors` (especially
`E_AMBIGUOUS_TARGET` and `W_SKIPPED_NO_ANCHOR` / `NO_TEXT_ANCHOR` skips).
Explain `W_NO_TEXT_ANCHOR` soft warnings (no visible text anchor; opt-in
`anchor: none` with a unique non-text target). Elements in `skipped` cannot be
recorded as steps.

## 2. Start the draft

Keep a draft in memory (or `artifacts/draft.yaml`, which is gitignored) with
`version: 1`, `name`, `config`, and the first step:

```yaml
steps:
  - { id: open_page, action: open, url: "<url>" }
```

## 3. Interactive step-by-step loop (two forms)

"Every operation or UI transition" maps to two screenshots: before **Form 1** the current page was
already rendered and pushed by `open <url> --notify` (or by the previous **Form 2** B execution), and
after **Form 2** B the `perform` command automatically pushes the **post-action / post-transition**
screenshot. A/B semantics are literal: **A = do not click, record only (end authoring); B = *danger*
really click / perform and move to the next screen**. Multi-step recording advances by choosing B
repeatedly, and ends by choosing A.

### Form 1 — step selection

Use the `question` tool:

- `header: "步骤 N"` (N = current step number).
- `question` text explicitly states `A 执行<具体动作+目标显示文字> / B 其他(请输入)` (fill in the
  concrete action and the element's displayed text from the current snapshot).
- `options`: the A option with `label: "A 执行<动作>"` (e.g. `A 执行click`), and a `description`
  containing `targetDescription`, `suggestedTextAnchor`, and any `needsInput` hints
  (`fill`/`type` → `value`, `select` → `values`, `press` → `key`).
- The `question` tool **automatically appends** a `Type your own answer` free-input choice — this
  *is* `B 其他(请输入)`. Do **not** add a separate custom free-input option.

Present 2–5 concrete A options taken from `suggestedStep` of the snapshot elements (labels show the
asserted displayed text, e.g. `A 执行click "登录" — role=button name="登录" exact`). If the user
chooses B / types a free-form answer, ask them to describe the other operation in words, map it to a
whitelist `action` plus a legal `target` (prefer elements from the current snapshot; still enforce
the §4 ambiguity gate and `needsInput`), and **return to Form 1 to confirm** the resulting step.
When the `question` tool is unavailable, degrade to an explicit numbered text form
`A / B 其他(请输入)` with the same semantics.

If the chosen element has `needsInput`, **first ask the user for that input**; append the step only
after the input is provided. Before appending, ensure the `id` is unique and the `action` is in the
whitelist (prefer `open` over the alias `goto`). When `suggestedStep.anchor === 'none'`
(the element has no visible text anchor but a unique stable `testid`/`css`/`id` target),
append `anchor: 'none'` plus the stable `target` from `suggestedStep` and **NEVER
fabricate `text`**. Otherwise copy `text` verbatim from `suggestedTextAnchor` (§7).
After each append, run the mandatory §5 validation gate.

### Form 2 — danger confirmation (default safe A)

Immediately after appending a step, use the `question` tool:

- `question: "当前是否真实点击执行？"`
- `header: "危险确认"`
- `options` (**A first, default safe**):
  - `{ label: "A 不点击，仅记录（结束录入）", description: "不触碰页面，结束录入并保存草稿（默认安全）" }`
  - `{ label: "B *危险* 点击并跳转到下一个界面", description: "真实执行该步（click/fill/...）并在页面上产生副作用，自动推送操作后截图" }`

Anything other than an **exact** selection of B (including no answer, vague text, or A) is treated as
**A**:

- **A** → do **not** call `perform`; end the loop → final §5 validate → save to
  `examples/<slug>.yaml` → re-validate that path → run
  `node .opencode/skills/web-pipeline-author/scripts/author-session.mjs close` → report checksum,
  step count, and saved path.
- **B** → run:

  ```bash
  node .opencode/skills/web-pipeline-author/scripts/author-session.mjs perform '<step-json>' --confirm-danger --notify
  ```

  This truly executes the step (for non-click actions, performs that operation; for `open`, changes
  `currentUrl`), waits for the page to settle, writes the new URL to the session, **automatically
  pushes the post-action / post-transition screenshot** to WeCom, and returns the new `snapshot`.
  Display the new screen, confirm the screenshot was sent, then go back to the top of the loop for
  Form 1. `perform` without `--confirm-danger` is always rejected (exit code 2).

## 4. Ambiguity → reject (cannot-skip gate)

**Invariant:** authoring rejects "a semantic target matches more than one element
and the user has not explicitly disambiguated it". This matches execution's
`AmbiguousTargetError` (exit code 11), where `count() > 1 && nth === undefined`
aborts the run.

The snapshot emits `E_AMBIGUOUS_TARGET` into `errors` for every duplicate group
and marks those elements `requiresDisambiguation: true` with
`ambiguity: { matchCount, nth, resolved: false }`. Auto-`nth` candidates exist
only so the user can explicitly choose one; they are **not** ready-to-use steps
(`suggestedStep` is `null` for those elements). `perform` also refuses such
targets with `E_AMBIGUOUS_TARGET` (exit code 11).

If the user selects an element with `requiresDisambiguation` or covered by an
`E_AMBIGUOUS_TARGET` error:

1. **STOP** — do not append the step.
2. Ask the user to explicitly disambiguate by choosing one of:
   - an explicit `nth` value (`0`-based within the duplicate group),
   - a more specific semantic dimension (unique `label`, `name`, `testid`, or
     another stable attribute), or
   - a different element.
3. Set `ambiguity.resolved` in your reasoning only after the user explicitly
   chooses; only then construct the step with their chosen target.

Silently accepting an auto-`nth` suggestion is **FORBIDDEN**. Anchor-free steps
(`anchor: none`) are **still subject to the same ambiguity gate**: they need a
unique `css`/`testid` target or an explicit `nth`, and runtime `count() > 1`
still aborts with `AmbiguousTargetError` (exit code 11). Note that opencli may
return `count: null` when `matches_n` is missing, so uniqueness is not guaranteed
on that backend; verify the target on the live page. Never let a draft containing
an unresolved ambiguity pass the validation gate.

## 5. Mandatory validation gate (cannot skip)

After **each append** and again **before final save**, run:

```bash
node .opencode/skills/web-pipeline-author/scripts/validate-pipeline.mjs <draft>
```

On `ok: false`, show `rule`, `path`, `message`, and `hint` to the user, fix per
the hint or re-snapshot, and re-run until `ok: true && errors.length === 0`.
It is **FORBIDDEN** to bypass a failure by fabricating text, deleting text,
loosening fields, or hand-editing `checksum`. `W_NO_TEXT_ANCHOR` and
`W_CSS_TARGET` are soft warnings (`exitCode: 0`) and do **not** fail this gate
(`ok: true && errors.length === 0`); explain any remaining `warnings` to the
user (soft warnings do not block saving).

## 6. Save and re-validate

After validation succeeds, save to `examples/<slug>.yaml`, then run the
validator once more on that final path. Report the checksum, step count, and
saved path. Do not write final artifacts to `artifacts/`; do not commit
`opencode.jsonc`. Close the authoring session with
`node .opencode/skills/web-pipeline-author/scripts/author-session.mjs close`
after the final re-validation (this removes only the session metadata file).

## 7. Anti-drift rule

When a `text` anchor is present, it must be copied **verbatim** from
`suggestedTextAnchor` (derived by `normalizeText`, identical to
`PlaywrightDriver.readText`) — never translate, summarize, reorder, or invent
it. For elements emitting `W_NO_TEXT_ANCHOR` there is no displayed-text anchor:
use `anchor: none` with the stable `target` and **never fabricate `text`**. If a
later snapshot shows a changed anchor, stop and tell the user "displayed-text
drift", ask them to confirm the new text, and never silently rewrite it.

## 8. Optional trial run

Only with **explicit user consent**, run a side-effecting trial:

```bash
node src/cli.js run <yaml> --backend playwright --ai-review off
```

Explain that this performs real interactions on the page. To additionally push a screenshot before
every step of that trial run, enable the bundled plugin:

```bash
node src/cli.js run <yaml> --backend playwright --ai-review off \
  --plugin ./src/plugins/screenshot-webhook.js
```

## References & discovery

Read `references/authoring-rules.md` for the rule card; the full schema is in
`docs/pipeline-schema.md`; webhook configuration and redaction are in
`docs/webhook-notifications.md`. OpenCode V2 auto-discovers project-level skills from
`.opencode/skills/.../SKILL.md`, so no configuration edit is needed.
