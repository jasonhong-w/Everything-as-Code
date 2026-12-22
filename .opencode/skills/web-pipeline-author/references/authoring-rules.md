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
