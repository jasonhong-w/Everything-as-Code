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
   ├─ assertPlanIntegrity → dryRun fail-closed pre-check → resolveParams
   ├─ backend selection / whole-run fallback ──► OpenCliDriver.probe()
   │       ├─ available   ──► OpenCliDriver runs the whole pipeline
   │       └─ unavailable / unrecoverable error ──► fall back as a whole to PlaywrightDriver, rerun from scratch
   │
   └─ step-by-step execution executeSteps
          ├─ dryRun && when=execute_only → skippedSteps.push(DRY_RUN), skip hooks/events
          ├─ open:            driver.open()
          └─ interactive steps:
                 ① exact comparison of readText(target) with step.text  → TextMismatchError
                 ② count(target) uniqueness check (capture / capture_text exempt) → AmbiguousTargetError
                 ③ driver.perform(step)                    → action
                    └─ capture_text: redactSensitiveText → vars[save] / outputs[outputKey]
                                       events records only outputKey
                 ④ playwright only: aiReviewStep()
                        ├─ screenshot → LlmVisionClient.review()
                        ├─ has_error=true   → AIReviewError (always interrupt)
                        └─ LLM failure → failOpen? allow through : interrupt
   ▼
RunResult { ok, backend, mode, events, outputs, skippedSteps, fallback,
            aiReviewSkipped, error, exitCode }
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

### 扩展动作：`select_custom` / `check_by_values`

- `select_custom`（antd 自定义下拉）：PlaywrightDriver 与 `author-session.mjs` 共用
  `src/actions/select-custom.js` 的 `selectCustomOption()`；OpenCliDriver 用 `SELECT_CUSTOM_CODE`
  的 `run-code` 镜像同样逻辑，保证录制与执行不漂移。`dropdown` 静态可选，缺省 `DEFAULT_ANTD_DROPDOWN`。
- `check_by_values`（按运行时值集合勾选行）：`resolveStep` 对 `match_values` 调用
  `resolveMatchValues()`（裸 `${arr}` flatMap 展开、字面片段保留、浅拷贝不改原 step），
  编译期 `checkVarRefs` 以 `arrayVars` 校验裸数组引用（`E_VAR_NOT_ARRAY`）。
  PlaywrightDriver._check_by_values 与 OpenCliDriver 的 `CHECK_BY_VALUES_CODE` 镜像实现：
  用静态 `header_css` 限定作用域解析 `value_header` 列索引，扫描 `match.row` 行单元格，
  按 `contains` / `value_pattern` / `pick`（`first`\|`last`\|`all`，缺省严格唯一）勾选复选框；
  错误码统一为 10 / 11 / 1。opencli run-code 缺失结果时抛「不支持」`DriverError`，
  在写操作前触发 `auto` 整体回退 playwright。运行期审计对象仅写入 `actionLog`，绝不进 plan/checksum。
- 文字锚点（`text`）、唯一性门禁（`count(target)>1` 且无 `nth` → 11）与插件 `ctx.step` 只读冻结保持不变。

### 扩展动作：`upload` / `capture_text` 与条件分支

- `upload`：`target`/`text` 指向可见触发按钮，`file_css` 是静态唯一 `input[type=file]` CSS（禁 `${}`），
  `value` 复用 `VALUE_ACTIONS` 的 `${oss_file}` 插值。playwright 通过 `locator.setInputFiles()` 执行；
  opencli 默认在任何 `_run`/写操作前抛含「不支持」的 `DriverError(UNSUPPORTED)`（无 `outcome:'unknown'`），
  触发 `auto` 整体干净回退 playwright（清空 events，重置 `vars`/`outputs`/`skippedSteps`）。
  三后端 `actionLog` 与错误消息经 `redactFilePath` 脱敏，绝不记录绝对文件路径。
- `capture_text`：读取静态 `content_css` 或 `target` 的唯一元素文本，经 `redactSensitiveText`
  （保留换行、凭据脱敏、默认 65536 字符截断）写入 `vars[save]` 与 `result.outputs[output ?? save]`，
  `event` 只记 `outputKey`。OpenCliDriver 的 `CAPTURE_TEXT_CODE` 与 playwright 语义镜像，
  空结果 → `UNSUPPORTED` 触发回退；语义码 `NO_CONTENT`/`AMBIGUOUS` 映射为 1 / 11。
- 条件分支：公共字段 `when: always|execute_only` 默认省略不写入 plan（旧 plan checksum 字节级不变）。
  `runPipeline(plan, { dryRun: true })` 在 `assertPlanIntegrity` 之后、`prepareDriver` 之前 fail-closed 校验
  （无 `execute_only` → `E_DRY_RUN_INVALID`；首个 `execute_only` 前无 `capture_text` → `E_DRY_RUN_NO_OUTPUT`）；
  跳过步不触发插件 hooks、不进 events，仅记录 `skippedSteps`。`result` 增 `mode` / `outputs` / `skippedSteps`，
  `afterRun` 插件通过 `readonlyView` 自动获得只读冻结副本。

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
