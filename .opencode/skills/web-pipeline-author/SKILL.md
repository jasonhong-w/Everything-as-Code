---
name: web-pipeline-author
description: Inspect a Web UI with a read-only snapshot tool and interactively record a stable action-pipeline YAML step by step, asking the user to choose each step's action and target, then validate/normalize it before saving. Use when authoring, reviewing, or checking a pipeline YAML for a web page.
---

# Web pipeline author

Interactively author a stable, unambiguous `action-pipeline` YAML for a Web page.
Everything below uses paths relative to the project root. Never edit gitignored `opencode.jsonc`.

## 1. Ask for the URL and take a read-only snapshot

Ask the user for the target URL, then run:

```bash
node .opencode/skills/web-pipeline-author/scripts/inspect-ui.mjs <url>
```

This is read-only: it navigates and reads the DOM, never clicks, fills, or screenshots.
Summarize `elements` as a numbered list using:

`index | role/name | suggestedAction | suggestedTextAnchor | targetDescription`

Echo **all** `warnings`, and prominently surface **all** `errors` (especially
`E_AMBIGUOUS_TARGET` and `W_SKIPPED_NO_ANCHOR` / `NO_TEXT_ANCHOR` skips).
Elements in `skipped` cannot be recorded as steps.

## 2. Start the draft

Keep a draft in memory (or `artifacts/draft.yaml`, which is gitignored) with
`version: 1`, `name`, `config`, and the first step:

```yaml
steps:
  - { id: open_page, action: open, url: "<url>" }
```

## 3. Interactive step-by-step loop

For each turn, present 2–5 concrete options taken from `suggestedStep` of the
snapshot elements, using labels that show the asserted displayed text, e.g.:

`click "登录" — role=button name="登录" exact`

Always include `Custom step` and `Finish and save` as options.
Use the `question` tool (or numbered options if unavailable) to let the user pick.

If the chosen element has `needsInput` (`fill`/`type` → `value`, `select` →
`values` chosen from `options[].value`, `press` → `key`), **first ask the user
for that input**; append the step only after the input is provided.
Before appending, ensure the `id` is unique and the `action` is in the whitelist
(prefer `open` over the alias `goto`).

## 4. Ambiguity → reject (cannot-skip gate)

**Invariant:** authoring rejects "a semantic target matches more than one element
and the user has not explicitly disambiguated it". This matches execution's
`AmbiguousTargetError` (exit code 11), where `count() > 1 && nth === undefined`
aborts the run.

The snapshot emits `E_AMBIGUOUS_TARGET` into `errors` for every duplicate group
and marks those elements `requiresDisambiguation: true` with
`ambiguity: { matchCount, nth, resolved: false }`. Auto-`nth` candidates exist
only so the user can explicitly choose one; they are **not** ready-to-use steps
(`suggestedStep` is `null` for those elements).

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

Silently accepting an auto-`nth` suggestion is **FORBIDDEN**. Never let a draft
containing an unresolved ambiguity pass the validation gate.

## 5. Mandatory validation gate (cannot skip)

After **each append** and again **before final save**, run:

```bash
node .opencode/skills/web-pipeline-author/scripts/validate-pipeline.mjs <draft>
```

On `ok: false`, show `rule`, `path`, `message`, and `hint` to the user, fix per
the hint or re-snapshot, and re-run until `ok: true && errors.length === 0`.
It is **FORBIDDEN** to bypass a failure by fabricating text, deleting text,
loosening fields, or hand-editing `checksum`. Explain any remaining `warnings`
to the user (soft warnings do not block saving).

## 6. Save and re-validate

After validation succeeds, save to `examples/<slug>.yaml`, then run the
validator once more on that final path. Report the checksum, step count, and
saved path. Do not write final artifacts to `artifacts/`; do not commit
`opencode.jsonc`.

## 7. Anti-drift rule

`text` must be copied **verbatim** from `suggestedTextAnchor` (derived by
`normalizeText`, identical to `PlaywrightDriver.readText`) — never translate,
summarize, reorder, or invent it. If a later snapshot shows a changed anchor,
stop and tell the user "displayed-text drift", ask them to confirm the new
text, and never silently rewrite it.

## 8. Optional trial run

Only with **explicit user consent**, run a side-effecting trial:

```bash
node src/cli.js run <yaml> --backend playwright --ai-review off
```

Explain that this performs real interactions on the page.

## References & discovery

Read `references/authoring-rules.md` for the rule card; the full schema is in
`docs/pipeline-schema.md`. OpenCode V2 auto-discovers project-level skills from
`.opencode/skills/.../SKILL.md`, so no configuration edit is needed.
