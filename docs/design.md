# Design Notes

## Architecture (text diagram)

```
YAML file
   │  compileYaml / compileFile (strict allowlist + normalization + checksum)
   ▼
plan JSON ───────────────► assertPlanIntegrity
   │
   ▼
runPipeline (engine)
   ├─ backend selection / whole-run fallback ──► OpenCliDriver.probe()
   │       ├─ available   ──► OpenCliDriver runs the whole pipeline
   │       └─ unavailable / unrecoverable error ──► fall back as a whole to PlaywrightDriver, rerun from scratch
   │
   └─ step-by-step execution executeSteps
          ├─ open:            driver.open()
          └─ interactive steps:
                 ① exact comparison of readText(target) with step.text  → TextMismatchError
                 ② count(target) uniqueness check               → AmbiguousTargetError
                 ③ driver.perform(step)                    → action
                 ④ playwright only: aiReviewStep()
                       ├─ screenshot → LlmVisionClient.review()
                       ├─ has_error=true   → AIReviewError (always interrupt)
                       └─ LLM failure → failOpen? allow through : interrupt
   ▼
RunResult { ok, backend, events, fallback, aiReviewSkipped, error, exitCode }
```

## Module responsibilities

| Module | Responsibility |
| --- | --- |
| `src/schema` (concept) / `src/compiler.js` | YAML parsing, strict validation, normalization, checksum, integrity check |
| `src/locator.js` | Unified semantic locators: struct normalization, string shorthand, selector/locator generation for both backends, text normalization |
| `src/config.js` | Four-level LLM config priority, JSONC comment stripping, hy4 budget floor |
| `src/llm.js` | Vision client: parse `content` only, strict structure validation, vision signal detection |
| `src/review.js` | Handling of the three AI review cases |
| `src/drivers/*` | `Driver` abstraction + opencli / playwright / fake implementations, unified `perform(step)` dispatch |
| `src/engine.js` | Orchestration, whole-run fallback, event collection, structured results |
| `src/cli.js` | compile / run commands, exit code mapping |
| `src/errors.js` | Error classes with codes and `EXIT_CODES` |

## Unified semantic locators across both backends

`target` is a backend-agnostic semantic structure.

- **opencli v2.1.0 contract**: semantic selector strings only support `role=...` / `label=...` / `text=...`
  (and raw CSS); `exact` is embedded as `[exact]` (no official `--exact` flag); `placeholder` / `testid`
  are passed via `--placeholder` / `--testid` flags, and `nth` via `--nth`; the key command is `keys <key>`
  (there is no `press` or `count`). `_run()` uniformly appends `--session <name>` and parses the JSON envelope.
- **Displayed-text semantic alignment**:
  - `get text <target>` returns `data = {value, matches_n}`; buttons/links use `data.value`.
  - For `label` / `placeholder` form anchors, use `run-code '<async (page,arg)=>{...}>' --arg '<json>'`
    to apply the same rules as the playwright driver (`getByLabel`/`getByPlaceholder` → `<label for>` / wrapping label /
    `aria-label` / `aria-labelledby` / `placeholder`), returning `{value, matches_n}` and extracting `data.result`.
- **Uniqueness check**: reuse the `matches_n` number from the `get text` / `run-code` envelope;
  only if the envelope lacks that field, degrade to `null` and emit a warning log.

`toPlaywrightLocator()` produces a playwright `Locator`. Thus the same plan can switch as a whole between the two backends without rewriting locators.

## Fallback strategy (why fallback is whole-run)

The two backends do not share a session: opencli connects to a real Chrome Browser Bridge session, while playwright launches its own browser.
Mixing backends step by step mid-run would lose form state and produce inconsistent results. Therefore:

- `auto` probes first; if unavailable or an unrecoverable error occurs during execution (bridge down / unsupported command) → **discard executed events and rerun from scratch**;
- record `fallback: {from, to, reason}` in the result and log it;
- do **not** replay write operations with `error.outcome:"unknown"` (to avoid duplicate side effects);
- an explicit `backend` never falls back.

## Three AI review cases

1. **Review call itself fails** (network / parsing / empty content / finish_reason=length / vision unsupported):
   `fail_open=true` → warn and allow through; otherwise interrupt with `AIReviewError(category=LLM_FAILURE)`.
2. **No API key**: `mode=auto` → disable review with a stderr warning; `mode=on` → `AIReviewConfigError`; `mode=off` does not create a client.
3. **Vision unsupported**: heuristic detection only on HTTP error response bodies / specific error codes (`image_url|invalid_image|does not support image`
   etc. or codes such as `unsupported_media_type`) → a ReviewParseError with an `LLM_MODEL=hy4-flash` hint, handled as case 1.
   No substring matching is done on a normal successful `content` (to avoid false positives when a legitimate description contains words like vision/unsupported).

`hy4` is a reasoning model: `reasoning_content` can consume the entire budget and leave `content` empty; the client reads `content` only,
defaulting to `hy4-flash` + `max_tokens=1200`; explicitly selecting `hy4` raises the floor to 2048.

## Configuration priority

CLI `--*` > environment variables `OPENAI_*` / `LLM_*` > `opencode.jsonc` (parsed after stripping `//` comments) > `MY_MODEL_API_KEY`.
`opencode.jsonc` is read-only and never modified.

## Exit codes

See the exit code table in README; `src/errors.js` aligns `EXIT_CODES` with each error class's `code`, and the CLI exits with `result.exitCode`.

## Risks and unverified items

- **opencli end-to-end**: this headless environment has no real Chrome + Browser Bridge extension + daemon, so `opencli doctor` is unavailable.
  `test/opencli.test.js` injects `spawnImpl` to mock the official JSON envelope, covering `readText` (`data.value` /
  `run-code` form anchors), `matches_n` uniqueness, `keys` key presses, all action mappings, error handling, and engine orchestration (not FakeDriver);
  real opencli + Chrome extension end-to-end still needs manual/CI verification in an environment with the extension. If an envelope lacks `matches_n`,
  `count()` returns `null` and degrades with a warning to skipping the uniqueness check.
- **Real LLM boundaries**: mock fetchImpl covers content/reasoning/fenced content/empty content/HTTP vision signal branches; real-gateway
  `hy4-flash` vision smoke testing is gated by `PIPELINE_REAL_LLM=1` + `MY_MODEL_API_KEY`, skipped by default, and must be enabled manually in CI.
- The semantic judgment of visual review depends on LLM quality and may produce false positives/negatives; `fail_open` provides a compromise switch.
- Drag actions are ignored for now; complex Shadow DOM / iframe scenarios were not verified in this scope.
