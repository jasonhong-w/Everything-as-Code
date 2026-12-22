# Authoring rule card

Concise rules for `web-pipeline-author`; full schema: `docs/pipeline-schema.md`.

## Action whitelist

`open` (alias `goto`, prefer `open`), `click`, `fill`, `type`, `select`, `check`,
`uncheck`, `press`, `hover`. Interactive steps require `id`, `action`, `target`,
`text`; `open` requires `id`, `url` (`file:` / `http:` / `https:`).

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

## Fail-closed criteria and common codes

| Signal | Meaning | Fix |
| --- | --- | --- |
| `E_AMBIGUOUS_TARGET` / `requiresDisambiguation` (snapshot `errors`) → `AmbiguousTargetError(11)` at runtime | **Ambiguity → reject**: a semantic target matches >1 element and was not explicitly disambiguated | STOP; require the user to pick an explicit `nth`, add a unique semantic dimension (`label`/`name`/`testid`), or choose another element. Never accept auto-`nth` silently |
| `E_TEXT_ANCHOR_CONFLICT` | `text` differs from `readText(target)` | Copy `suggestedTextAnchor` verbatim, or re-snapshot if the page changed |
| `E_EMPTY_TARGET_DIMENSION` | A string target dimension is blank | Remove or fill the dimension |
| `E_URL_SCHEME` | `open` URL lacks `file:`/`http:`/`https:` | Use an absolute allowed-scheme URL |
| `E_COMPILE` / `E_YAML` | Schema or YAML syntax error | Follow `path` and `hint`; fix fields, not the checksum |
| `E_CHECKSUM` / `E_PLAN_NORMALIZED` | Plan was tampered with or not normalized | Regenerate via `compileYaml`, never hand-edit `checksum` |
| `W_SKIPPED_NO_ANCHOR` / `NO_TEXT_ANCHOR` | No visible text anchor exists for the element | Do not record this element; choose another locator or confirm with the user |
| `W_NTH_USED`, `W_CSS_TARGET`, `W_PRESS_TARGET_IGNORED`, `W_STEP_ID_STYLE` | Soft warnings (do not block save) | Explain to the user; prefer semantic locators and ASCII snake_case ids |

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
