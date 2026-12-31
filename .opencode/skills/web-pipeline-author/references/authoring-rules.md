# Authoring rule card

Concise rules for `web-pipeline-author`; full schema: `docs/pipeline-schema.md`.

## Action whitelist

`open` (alias `goto`, prefer `open`), `click`, `fill`, `type`, `select`, `select_custom`,
`check_by_values`, `check`, `uncheck`, `press`, `hover`, `capture`, `capture_text`, `upload`.
Interactive steps require `id`, `action`, `target`, plus either `text` or `anchor: 'none'` (mutually exclusive); `open` requires `id`, `url` (`file:` / `http:` / `https:`) and forbids `anchor`.
`select` is native `<select>` only; `select_custom` covers antd **and TDesign** custom dropdowns via static
`dropdown: { container_css, item_css }` (snapshot only recognizes antd — choose `select_custom` explicitly via
Form 1「B 其他」for TDesign); `check_by_values` is not performable during authoring.
Common step field `when: always|execute_only` (default `always`, omitted from plan) marks execute-only steps skipped by `--dry-run`.

## Target dimension priority

Use the first specific, stable dimension from the snapshot:

1. `label` (associated `<label for>` / wrapping `<label>`), with `exact: true`
   only when the raw label text needs no whitespace folding;
2. `role` + `name` + `exact: true` for buttons/links;
3. `placeholder`;
4. `testid`;
5. `role` + `name` + `exact: true` for other roles;
6. `css: "#<unique-id>"` as a last resort (avoids volatile position selectors).

`nth` is allowed only when the **user explicitly chooses** it.

## Text anchor ↔ `PlaywrightDriver.readText`

| Target | `readText(target)` returns | Required `text` |
| --- | --- | --- |
| `label` | `<label for=id>` or ancestor `<label>` innerText (else `aria-label`) | `normalizeText(label)` |
| `placeholder` | element `placeholder` attribute | `normalizeText(placeholder)` |
| other (`role`, `text`, `css`, `testid`) | element `innerText` | `normalizeText(innerText)` |

All comparisons use `normalizeText` (trim + collapse whitespace). Copy
`suggestedTextAnchor` verbatim — no translation or paraphrasing.

When `suggestedStep.anchor === 'none'` (`W_NO_TEXT_ANCHOR`: no visible text
anchor but a unique stable `testid`/`css`/`id` target), append `anchor: none`
with the stable `target` and **never fabricate `text`**. The runtime skips
`readText` / `TextMismatchError` (`textChecked: false`), but `count`/`nth`
uniqueness is still enforced; note opencli may return `count: null` when
`matches_n` is missing, so verify target uniqueness on the live page.

## Fail-closed criteria and common codes

| Signal | Meaning | Fix |
| --- | --- | --- |
| `E_AMBIGUOUS_TARGET` / `requiresDisambiguation` (snapshot `errors`) → `AmbiguousTargetError(11)` at runtime | **Ambiguity → reject**: a semantic target matches >1 element and was not explicitly disambiguated | STOP; require the user to pick an explicit `nth`, add a unique semantic dimension (`label`/`name`/`testid`), or choose another element. Never accept auto-`nth` silently |
| `E_TEXT_ANCHOR_CONFLICT` | `text` differs from `readText(target)` | Copy `suggestedTextAnchor` verbatim, or re-snapshot if the page changed |
| `E_EMPTY_TARGET_DIMENSION` | A string target dimension is blank | Remove or fill the dimension |
| `E_URL_SCHEME` | `open` URL lacks `file:`/`http:`/`https:` | Use an absolute allowed-scheme URL |
| `E_COMPILE` / `E_YAML` | Schema or YAML syntax error | Follow `path` and `hint`; fix fields, not the checksum |
| `E_MATCH_INVALID` / `E_VAR_NOT_ARRAY` | Static `match`/`dropdown` invalid, or bare `${arr}` in `match_values` not an array variable | Fix static config; declare `params.<name>.type: array` or use `${arr[i]}` |
| `E_WHEN_INVALID` / `E_STATIC_CSS_INVALID` | `when` not `always`/`execute_only`, or `file_css`/`content_css` empty / contains `${}` | Use a static enum value and static CSS (no interpolation) |
| `E_DRY_RUN_INVALID` / `E_DRY_RUN_NO_OUTPUT` | `--dry-run` without any `execute_only` step, or without `capture_text` before the first `execute_only` step | Add `when: execute_only` to the submission step and a preceding `capture_text` step |
| `E_CHECKSUM` / `E_PLAN_NORMALIZED` | Plan was tampered with or not normalized | Regenerate via `compileYaml`, never hand-edit `checksum` |
| `W_SKIPPED_NO_ANCHOR` / `NO_TEXT_ANCHOR` | No visible text anchor and no stable non-text target (or non-interactive element) | Do not record this element; choose another locator or confirm with the user |
| `W_NO_TEXT_ANCHOR` | Soft warning: step opts out via `anchor: none` (skips `readText`, `count`/`nth` uniqueness still enforced) | Keep `anchor: none` + a unique `css`/`testid` target (or explicit `nth`); never fabricate `text`. Does not fail the §5 gate |
| `W_NTH_USED`, `W_CSS_TARGET`, `W_PRESS_TARGET_IGNORED`, `W_STEP_ID_STYLE`, `W_MULTIPLE_MATCH_PICK`, `W_CHECK_ALL_MATCHES`, `W_EXECUTE_ONLY_STEP` | Soft warnings (do not block save) | Explain to the user; prefer semantic locators and ASCII snake_case ids |

Validation gate: `ok: true && errors.length === 0` after every append and before
final save. Do not fabricate text or bypass a failing check.

## Interactive forms & default-safe confirmation

| Form | Tool / command | Protocol |
| --- | --- | --- |
| 1 — step selection | `question` (`header: "步骤 N"`) | Question text states `A 执行<具体动作+目标显示文字> / B 其他(请输入)`. A options have `label: "A 执行<动作>"`, description with `targetDescription`, `suggestedTextAnchor`, `needsInput`. The tool's auto-appended `Type your own answer` is B — do not create a custom free-input option. B/free text → describe the operation, map to whitelist action + legal target (prefer current snapshot elements), then return to Form 1 to confirm. No `question` tool → explicit `A / B 其他(请输入)` numbered form. Ask `needsInput` values before appending; copy `text` verbatim from `suggestedTextAnchor` |
| 2 — danger confirmation | `question` (`header: "危险确认"`, `question: "当前是否真实点击执行？"`) | Options in order: `A 不点击，仅记录（结束录入）` (default safe), `B *危险* 点击并跳转到下一个界面`. Anything other than an exact B (including blank/vague answers) is A |

- **A** ends authoring without calling `perform` → final validate → save
  `examples/<slug>.yaml` → re-validate → `author-session.mjs close` → report
  checksum, step count, path.
- **B** calls
  `node .opencode/skills/web-pipeline-author/scripts/author-session.mjs perform '<step-json>' --confirm-danger --notify`.
  `perform` **requires `--confirm-danger`** (exit code 2 otherwise), refuses
  ambiguous targets with `E_AMBIGUOUS_TARGET` (exit code 11), and pushes the
  post-action screenshot automatically.
- Multi-step advancement uses consecutive B; the final A records and ends.

## New action recording rules

- `select_custom`: snapshot emits `suggestedAction: 'select_custom'`, `needsInput: ['value']`,
  `suggestedTextAnchor` = verbatim placeholder (e.g. `请选择项目`), and `suggestedTarget` = unique
  `customSelectRootCss`. In Form 1, ask for a **literal test option value** and use it in
  `perform` (which executes `selectCustomOption`). **Never write the literal test value into the
  YAML**: replace it with a `${project}`-style parameter reference declared in `params` and
  re-validate with `validate-pipeline.mjs`.
- `check_by_values`: `perform` explicitly rejects it (`CompileError(2)` — runtime values cannot be
  supplied during recording). Record it via Form 1 **「B 其他」**: set static `target`/`text`,
  `match` (`row`, `value_header`, scoped `header_css`, `checkbox_css`, `pick`, `contains`,
  `value_pattern`), and `match_values: ["${<array-param>}"]`; declare the array param in `params`,
  then run `validate-pipeline.mjs` before saving. Runtime values are passed via `pipeline run --param`.

- `upload`: snapshot does not emit an upload step (the `input[type=file]` has empty `innerText` and cannot be a
  `target`). Record via Form 1「B 其他」: `target` + `text` = visible trigger (e.g. button `选择文件`),
  `file_css` = static unique `input[type=file]` CSS (e.g.
  `div.t-upload.t-upload--theme-file-input input[type=file]`), `value: "${<string-param>}"` declared in `params`.
  During recording, `perform` accepts only a **literal test file path** (any `${...}` in `upload` /
  `capture_text` is rejected with `CompileError(2)` — use `pipeline run --param` for runtime values).
  **Never write the literal file path into the YAML.** `perform` uses `file_css` + `setInputFiles`, and
  captions/actionLog/errors never include the path (`[redacted-file-path]`).
- `capture_text` + `--dry-run`: `capture_text` reads a static `content_css` (exactly 1 match) or `target`
  text, `save` declares a string variable, optional `output` sets the `result.outputs` key. Put
  `when: execute_only` on the final submit step, and validate with `pipeline run --dry-run` to obtain
  `result.outputs` without submitting. Runtime text never enters plan/checksum/events/caption.
- TDesign dropdowns: use `select_custom` with explicit static `dropdown: { container_css, item_css }`;
  no new action is needed.

## SPA hash routes

`sanitizeNavigationUrl` strips `?query` and hash query (`#/route?bizID=...` → `#/route`) so secrets and
runtime `bizID` are never persisted to the session file, while **hash paths are preserved** for SPA routing.
Persistent-profile commands (`snapshot`, `notify`, `perform`) prefer the live `page.url()` (including full
hash + query) and only `goto(session.currentUrl)` when the live URL is empty or its origin differs, so
in-page navigation state is not lost. Captions append only the redacted hash path (never query strings).

## Screenshots, webhook & redaction

- Screenshots contain visible page content and are pushed to the WeCom group robot on page view /
  interaction: `open <url> --notify`, `snapshot --notify`, `notify [caption]`, and `perform ... --notify`.
- Credentials only from env (`PIPELINE_WEBHOOK_KEY` / `PIPELINE_WEBHOOK_URL`, compat
  `WOA_LOGIN_WEBHOOK_KEY` / `WOA_LOGIN_WEBHOOK_URL`) or a config file outside the repo. Never echo,
  log, or write keys, cookies, tokens, or credentials to stdout/stderr, drafts, or session metadata.
- Session metadata (`<tmpdir>/action-pipeline-author-session.json`) stores only `userDataDir` and
  `currentUrl`; `close` removes that file but keeps the persistent login profile.
- Captions contain only step `seq`/`id`/`action` and a redacted target description. Query strings,
  cookies, tokens, webhook keys, and long base64 payloads are redacted (`<REDACTED*>`).
- No credentials configured → fail-open with a single redacted stderr warning, `screenshotSent: false`.
  `--json` / stdout output must remain pure JSON; all warnings go to stderr.
