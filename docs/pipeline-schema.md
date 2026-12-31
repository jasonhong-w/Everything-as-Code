# Pipeline Schema (v1)

## Top-level structure

```yaml
version: 1
name: "Login example"
config:
  backend: auto            # auto | opencli | playwright
  ai_review: auto          # auto | on | off
  fail_open: false
  session: pipeline
steps:
  - id: open_page
    action: open
    url: "file:///path/to/site.html"
  - id: fill_email
    action: fill
    target: { label: "Email" }
    text: "Email"
    value: "user@example.com"
  - id: click_login
    action: click
    target: { role: button, name: "Login", exact: true }
    text: "Login"
```

Strict field allowlist: unknown top-level fields, unknown actions, unknown step fields, unknown target keys, missing required fields, duplicate ids, and non-specific locators
all raise `CompileError` at **compile time** (exit code 2). Navigation steps forbid `text`/`target`/`anchor`; interactive steps require `target` plus either `text` or `anchor: none` (mutually exclusive).

## Top-level fields

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `version` | number | yes | must be `1` |
| `name` | string | yes | pipeline name, used for the default plan filename |
| `config` | object | no | see table below for defaults |
| `params` | object | no | pipeline input parameter declarations, see table below |
| `steps` | array | yes | list of steps |

### config

| Field | Default | Values | Description |
| --- | --- | --- | --- |
| `backend` | `auto` | auto/opencli/playwright | backend selection |
| `ai_review` | `auto` | auto/on/off | AI review mode (playwright only) |
| `fail_open` | `false` | boolean | whether to allow through when the LLM review call fails |
| `session` | `pipeline` | string | opencli `--session` name |

### params: input parameter declarations

Declares only each parameter's **type / required / default / description**, never runtime values; declarations are baked into the plan and checksum, while runtime values never enter the plan/checksum.

```yaml
params:
  ips:
    type: array             # string (default) or array
    required: true          # CompileError (2) before driver init if no default and no runtime value
    description: "Target hosts"
  label:
    type: string
    default: "example"      # optional, must match the declared type
```

| Field | Default | Values | Description |
| --- | --- | --- | --- |
| `type` | `string` | string / array | parameter type |
| `required` | `false` | boolean | whether required (satisfied by `default` if present) |
| `default` | — | matches `type` | default value; array of strings for `type: array` |
| `description` | — | string | parameter description |

Parameter names must match `^[A-Za-z_][A-Za-z0-9_]*$` and must not collide with any `capture.save` name (to prevent silent shadowing). Once declared, they can be referenced in `value`/`values[]`/`url`/`match_values[]` as `${name}` / `${name[index]}`; plugins can read resolved values from `ctx.vars` starting at `beforeRun`.

Runtime value source priority (high → low): `capture.save` > `--param` > `--params-file` > `PIPELINE_PARAMS` > `params.<name>.default` > undefined (`resolveStep` throws `DriverError` at runtime).

```bash
node src/cli.js run pipeline.yaml --backend playwright --ai-review off \
  --param 'ips=10.0.0.1,10.0.0.2' --param 'ips=10.0.0.3'
node src/cli.js run pipeline.yaml --params-file ./params.yaml
PIPELINE_PARAMS='{"ips":["10.0.0.1","10.0.0.2"]}' node src/cli.js run pipeline.yaml
```

`--param` may be repeated and is split on the first `=`; for `type: array`, strings are split on ASCII commas with whitespace trimmed and repeated flags append; for `type: string`, arrays are joined with commas. `--params-file` accepts a JSON or YAML object mapping, and `PIPELINE_PARAMS` accepts a JSON string or a file path. Unknown parameter names, malformed `--param`, and invalid files all raise `CompileError` (2).

## Action table

| action | Alias | Navigation / interactive | Required fields | Forbidden fields |
| --- | --- | --- | --- | --- |
| `open` | `goto` | navigation | `url` | `text`, `target`, `anchor`, `value`, `values`, `key` |
| `click` | — | interactive | `target` + (`text` OR `anchor: none`) | `url`, `value`, `values`, `key` |
| `fill` | — | interactive | `target` + (`text` OR `anchor: none`), `value` | `url`, `values`, `key` |
| `type` | — | interactive | `target` + (`text` OR `anchor: none`), `value` | same as above |
| `select` | — | interactive | `target` + (`text` OR `anchor: none`), `value` or `values[]` | same as above |
| `select_custom` | — | interactive | `target` + (`text` OR `anchor: none`), `value`; optional `dropdown` | `url`, `values`, `key`, `match`, `match_values` |
| `check_by_values` | — | interactive | `target` + (`text` OR `anchor: none`), `match`, `match_values` | `url`, `value`, `values`, `key`, `dropdown` |
| `check` | — | interactive | `target` + (`text` OR `anchor: none`) | `url`, `value`, `values`, `key` |
| `uncheck` | — | interactive | `target` + (`text` OR `anchor: none`) | same as above |
| `press` | — | interactive | `target` + (`text` OR `anchor: none`), `key` | `url`, `value`, `values` |
| `hover` | — | interactive | `target` + (`text` OR `anchor: none`) | `url`, `value`, `values`, `key` |
| `capture` | — | interactive | `target` + (`text` OR `anchor: none`), `save`; optional `take` | `url`, `value`, `values`, `key` |
| `upload` | — | interactive | `target` + (`text` OR `anchor: none`), `value`; required `file_css` | `url`, `values`, `key`, `save`, `take` |
| `capture_text` | — | interactive | `target` + (`text` OR `anchor: none`), `save`; optional `output`, `take`, `content_css` | `url`, `value`, `values`, `key` |

**公共步字段 `when`**（与 `id`/`action` 同级，不写入 `STEP_FIELDS_BY_ACTION`）：取值 `always`（默认，省略不写入 plan）或
`execute_only`（仅 `execute` 模式执行，`--dry-run` 时跳过）。`when` 必须静态、禁 `${}`；非法值报
`CompileError(2)` / `E_WHEN_INVALID`。`when: execute_only` 触发信息性警告 `W_EXECUTE_ONLY_STEP`（退出码 0）。

字段白名单由 `STEP_FIELDS_BY_ACTION` 统一定义（错配字段编译期报 `CompileError(2)`）。
Drag actions are not supported for now. At compile time `text` is normalized with `normalizeText` (trim + collapse consecutive whitespace) and baked into the plan.

Optional `anchor` on interactive steps: the string literal `'none'` only, mutually exclusive with `text`, and forbidden on `open`/`goto`. It opts out of the displayed-text anchor for controls with no visible label/placeholder/innerText (e.g. `<input name="list[0].name">`); `text` and `anchor` cannot both be present, and one of them is required for every interactive step. `anchor` is a literal and is never interpolated.

### `select_custom`：antd 自定义下拉点选

`select` 仅用于原生 `<select>` 的 `selectOption`；`select_custom` 用于 antd 等自定义下拉：
点击静态 `target`（文字锚点 `text` 为占位符，如「请选择项目」）→ 等待下拉容器可见 → 在选项中按
`normalizeText` 精确匹配 `step.value` → 0 命中 `TextMismatchError(10)`，>1 命中 `AmbiguousTargetError(11)`，
唯一命中则点击。`value` 支持 `${name}` / `${name[index]}` 参数插值（沿用 `VALUE_ACTIONS`）。

可选 `dropdown` 全部静态（禁 `${`，进 checksum），缺省为 `DEFAULT_ANTD_DROPDOWN`：

```yaml
dropdown:
  container_css: ".ant-select-dropdown:not(.ant-select-dropdown-hidden)"
  item_css: ".ant-select-item-option"
```

TDesign 自定义下拉无需新动作，直接在 Form 1「B 其他」里给 `select_custom` 指定静态
`dropdown: { container_css, item_css }`（如 `.t-select__dropdown` / `.t-select-option`）即可；
`normalizeDropdown`、`selectCustomOption`、`OpenCliDriver.SELECT_CUSTOM_CODE` 均读取
`step.dropdown ?? DEFAULT_ANTD_DROPDOWN`。`snapshot` 仅识别 antd 下拉，不识别 TDesign 属预期。

### `check_by_values`：按运行时值集合勾选行

`target` 与 `text` 是静态唯一容器锚点（如弹窗标题 `.ant-modal-title` /「选择历史文件」），
`match` 全部静态且固化进 checksum，`match_values` 是运行时值数组（唯一新增插值点）：

```yaml
- id: check_history_files
  action: check_by_values
  target: { css: ".ant-modal-title" }
  text: "选择历史文件"
  match:
    row: { css: ".ant-modal .ant-table-tbody tr.ant-table-row" }
    value_header: "MD5"
    header_css: ".ant-modal th"      # 限定作用域，避免混入背景表头
    checkbox_css: "input.ant-checkbox-input"
    pick: "first"                    # first | last | all，缺省为严格唯一
    contains: false                  # false=精确比对，true=包含比对
    value_pattern: "^[0-9a-fA-F]{32}$"
  match_values: ["${md5s}"]
```

| `match` 字段 | 必填 | 说明 |
| --- | --- | --- |
| `row` | 是 | 结构化 target（至少一语义维度），候选行 CSS |
| `value_header` | 是 | 表头显示文字（如 `"MD5"`） |
| `header_css` | 是 | 静态 CSS，用于读取表头单元格文字（限定弹窗作用域） |
| `checkbox_css` | 是 | 行内复选框相对 CSS |
| `pick` | 否 | `first` / `last` / `all`；缺省 = 每个值必须恰好命中 1 行，否则 `AmbiguousTargetError(11)` |
| `contains` | 否 | 默认 `false`；`false` 用 `normalizeText(cellText) === value`，`true` 用 `cellText.includes(value)` |
| `value_pattern` | 否 | 编译期 `new RegExp()` 校验；运行期对每个展开值断言，不符 → `DriverError(1)` |

执行时先用 `header_css` 读取表头并定位 `value_header` 的列索引（找不到 → `DriverError(1)`，
重复 → `AmbiguousTargetError(11)`），再按行 `th, td, [role=gridcell]` 同索引读取单元格文字。
对每个展开值：0 命中 → `TextMismatchError(10)`；>1 且无 `pick` → `AmbiguousTargetError(11)`；
按 `pick` 选择并逐一 `checkbox.check()`，任一失败立即抛出。`pick` 会触发 `W_MULTIPLE_MATCH_PICK`，
`pick=all` 另触发 `W_CHECK_ALL_MATCHES`；`match.row.css` / `header_css` / `checkbox_css` 与
`dropdown.*_css` 会触发 `W_CSS_TARGET`。

### `capture`: dynamic cross-step values

Reads the visible text of **all** elements matching `target`, extracts IPv4 addresses with a regex, validates each octet in 0-255, deduplicates while preserving order, and stores the result in a variable:

| Field | Required | Description |
| --- | --- | --- |
| `save` | yes | variable name matching `^[A-Za-z_][A-Za-z0-9_]*$`; define before use |
| `take` | no | positive integer, keep only the first N IPs |

`capture` performs the same text-anchor check (unless `anchor: none`) and AI review as other interactive steps, but allows `count(target) > 1` (no `AmbiguousTargetError`); if no IPv4 address is captured, it throws `DriverError`.

### `upload`：文件上传

`target` + `text` 是可见的触发控件锚点（如「选择文件」按钮；**禁止**用 `input[type=file]` 当 target，其 `innerText` 为空）；
`file_css` 是必填静态 CSS，指向唯一的 `input[type=file]`（禁 `${}`，编译期 `E_STATIC_CSS_INVALID`）；
`value` 必填并沿用 `value` 插值（典型写法 `value: "${oss_file}"`，运行期由 `--param oss_file=/abs/path` 提供）。

```yaml
- id: upload_oss_file
  action: upload
  target: { role: button, name: "选择文件" }
  text: "选择文件"
  file_css: "div.t-upload.t-upload--theme-file-input input[type=file]"
  value: "${oss_file}"
```

执行期 `file_css` 命中 0 → `DriverError(1)`，>1 → `AmbiguousTargetError(11)`。
playwright 通过 `locator.setInputFiles(String(step.value))` 上传；locator 无该方法则在写操作前抛
「不支持」`DriverError(UNSUPPORTED)`。opencli 默认在任何 `_run`/写操作前抛「不支持」`UNSUPPORTED`
（无 `outcome:'unknown'`），使 `auto` 整体干净回退 playwright。
三后端 `actionLog` 与错误消息一律经 `redactFilePath` 脱敏为 `[redacted-file-path]`；
文件绝对路径绝不进 plan/checksum/events/日志/caption。

### `capture_text`：文本返回（dry-run 输出源）

读取页面静态文本并返回字符串变量，供 `--dry-run` 预览且绝不写入正文到 events/plan/checksum：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `save` | 是 | 字符串变量名，须匹配 `^[A-Za-z_][A-Za-z0-9_]*$`；不加入 `arrayVars` |
| `output` | 否 | 输出键名（默认等于 `save`），写入 `result.outputs[output]` |
| `content_css` | 否 | 可选静态 CSS（禁 `${}`），要求匹配数恰为 1；缺省时读取 `target` 所有匹配文本并以 `\n` 连接 |
| `take` | 否 | 正整数（仅用于归一化校验，语义保留供扩展） |

`count(content_css)` 为 0 → `DriverError(1)`，>1 → `AmbiguousTargetError(11)`；
`target` 与 `text` 仍走精确文字锚点比对（除非使用 `anchor: none`），并允许 `count(target) > 1`（不报 11）。
返回正文经 `redactSensitiveText` 脱敏（凭据脱敏、保留换行、超长截断，默认 65536 字符），
`event` 只记录 `outputKey`。`capture_text.save` / `output` 不得与 `params` 重名，两个 capture 类步骤也不得重复 `save`。

### 条件分支：`--dry-run` / `--mode`

```bash
node src/cli.js run pipeline.yaml --dry-run --param 'oss_file=/abs/path/oss.xml'
node src/cli.js run pipeline.yaml --mode dry-run --param 'oss_file=/abs/path/oss.xml'
node src/cli.js run pipeline.yaml --mode execute --param 'oss_file=/abs/path/oss.xml'
```

- `--dry-run`（或 `--mode dry-run`）只执行到首个 `when: execute_only` 步之前；跳过步不触发
  `beforeStep`/`afterStep`，不出现在 `events` 中，而是记入 `result.skippedSteps`（`reason:'DRY_RUN'`）。
- fail-closed 前置校验（driver 启动前，退出码 2）：无 `execute_only` 步 → `E_DRY_RUN_INVALID`；
  首个 `execute_only` 步前无 `capture_text` 步 → `E_DRY_RUN_NO_OUTPUT`；`dryRun` 非布尔 → `E_DRY_RUN_INVALID`。
- 结果增量字段：`mode: 'dry_run' | 'execute'`、`outputs: { ... }`（完整正文仅在 `--json`）、
  `skippedSteps: [...]`。人类输出仅显示模式、跳过步数与 `outputs` 键名，绝不回显正文。

### Variable interpolation

In `value`, `values[]`, and `url` you can reference variables declared in `params` or saved by an earlier `capture` step:

- `${name}`: arrays are joined into a string with an ASCII comma `,` (e.g. `${ips}` → `10.0.0.1,10.0.0.2`);
- `${name[index]}`: 0-based single element (e.g. `${ips[0]}` → `10.0.0.1`).

**Only `value` / `values[]` / `url` / `match_values[]` are interpolated; `text`/`target`/`match`/`dropdown`/`file_css`/`content_css`/`when` never are** (to prevent displayed-text anchor drift; `${` in `text` is a compile/validation error). A static check runs at compile time in step order: variables must first be declared in `params` or defined by `capture.save`; an undefined variable → `CompileError` / validation rule `E_UNDEFINED_VAR` (exit code 2); the index in `${name[index]}` must be a non-negative integer. At runtime, an undefined variable or out-of-range index → `DriverError` (exit code 1, with step id).

`match_values[]` 是唯一额外的插值点，展开语义不同：

- 整条字符串为裸 `${arr}`：要求 `arr` 是数组（`params` 中 `type: array` 或 `capture.save` 定义的数组变量），**flatMap 展开为多个值**（如 `["${md5s}"]` → `["md5a","md5b"]`）；传字符串参数报 `CompileError` / `E_VAR_NOT_ARRAY`（2），运行期非数组报 `DriverError(1)`；
- `${arr[i]}`：取单个元素；可与其他字面片段混排。

### antd 自定义下拉快照识别

`snapshot` 对带兄弟 `span.ant-select-selection-placeholder` 的 `input[role=combobox]` / `.ant-select`
生成 `suggestedAction: 'select_custom'`、`needsInput: ['value']`、`suggestedTextAnchor` 为逐字占位符
（如「请选择项目」「请先选择项目」「请选择集群」「请选择区」）、`suggestedTarget` 为唯一 `customSelectRootCss`
（优先根 `id` / `data-testid`，否则 Playwright 扩展 CSS
`.ant-select:has(.ant-select-selection-placeholder:text-is("<placeholder>"))`，
该 CSS 仅由 Playwright 定位器求值，不用 `document.querySelectorAll` 校验）。
多个元素产生相同 target 时走既有 bucket → `E_AMBIGUOUS_TARGET` / `requiresDisambiguation`。

## `target` semantic locators

A structured object with allowed keys (also the normalized output order):

| Key | Type | Meaning |
| --- | --- | --- |
| `role` | string | ARIA role, e.g. `button` |
| `name` | string | accessible name (with `role`) |
| `exact` | boolean | exact match |
| `label` | string | associated `<label>` text |
| `text` | string | visible text |
| `placeholder` | string | placeholder text |
| `testid` | string | data-testid |
| `css` | string | CSS selector |
| `nth` | 0-based integer | nth match (for disambiguation) |

At least one semantic dimension is required: `role` / `label` / `text` / `placeholder` / `testid` / `css` (`name` is only a modifier of `role`).

String shorthand is also accepted and parsed into a structured object at compile time:

- `role=button[name="Login"][exact]` → `{role:button, name:"Login", exact:true}`
- `label="Email"` → `{label:"Email"}`
- `text="Login"` → `{text:"Login"}`

The same target drives both backends:

- opencli v2.1.0: `toOpenCliSelector()` emits only `role=...` / `label=...` / `text=...` (plus raw CSS),
  `exact` embedded as `[exact]`; `placeholder` / `testid` become `--placeholder` / `--testid` flags via `toOpenCliFlags()`,
  and `nth` becomes `--nth N` (no official `--exact` flag).
- playwright: `toPlaywrightLocator()` generates `getByRole/getByLabel/getByText/getByPlaceholder/getByTestId/locator`.

## Text-anchor rules

`text` is a **displayed-text** anchor:

- Button / link: visible `innerText` (`data.value` of the `get text` envelope on the opencli side);
- Form control: associated label text (`<label for>` / wrapping label / `aria-label` / `aria-labelledby`) or placeholder
  (both backends apply the same rules; on the opencli side this is read via `run-code`, returning `data.result`).

At runtime, the result of `readText(target)` is normalized with `normalizeText` and **compared exactly** against `step.text`; a mismatch → `TextMismatchError`.
Uniqueness is ensured by `count(target)`: opencli uses the envelope's `matches_n`, playwright uses `locator.count()`.

### Opting out with `anchor: none`

An interactive step may explicitly opt out of the displayed-text anchor with `anchor: none` (and **no** `text`) when the element has no visible label/placeholder/innerText but is uniquely located by a non-text dimension such as `testid` or `css`:

```yaml
- id: fill_item_name
  action: fill
  target: { css: 'input[name="list[0].name"]' }
  anchor: none
  value: "powerapp"
```

- `readText(target)` and `TextMismatchError` are skipped; execution events record `textChecked: false` and `anchor: 'none'`.
- Uniqueness is **still enforced** by `count(target)` (`> 1` without `nth` → `AmbiguousTargetError`, exit code 11), so the target must be unique or use an explicit `nth`.
- `validate` / `validate-pipeline.mjs` emits a soft warning `W_NO_TEXT_ANCHOR` (exit code 0) so the opt-out remains auditable; `ok` stays `true` when there are no errors.
- Known opencli limitation: when the `matches_n` field is absent, `count()` may return `null`; in that case the runtime uniqueness check is skipped and uniqueness is not guaranteed for `anchor: none` steps. Verify the target on the live page.

## plan JSON structure

```json
{
  "version": 1,
  "name": "Login example",
  "source": "examples/login.yaml",
  "config": {"backend":"auto","ai_review":"auto","fail_open":false,"session":"pipeline"},
  "steps": [
    {"seq":0,"id":"open_page","action":"open","url":"file:///..."},
    {"seq":1,"id":"fill_email","action":"fill","target":{"label":"Email"},"text":"Email","value":"user@example.com"}
  ],
  "checksum": "<sha256 of stableStringify(plan without checksum)>"
}
```

Field order is fixed (object keys recursively sorted), `seq` is a 0-based index, and `checksum` covers everything except itself.

Execution results (`run --json` / `printHuman`) include `finalUrl: string|null`: the final page URL read via `driver.currentUrl()` before closing the driver; `null` when the read fails or the driver is absent (printed as `页面 URL: (无)` in human output; verbatim runtime output string). They also include `mode`, `outputs`, and `skippedSteps` (see 条件分支); the full text in `outputs` appears only in `--json` results and is never written to events/plan/checksum/caption.

## Definition of "stable and unambiguous"

1. **Stable**: normalization + fixed field order + sha256 checksum; `assertPlanIntegrity()` detects tampering.
2. **Unambiguous**: semantic locators (not volatile coordinates) plus a runtime `count()` uniqueness check (error when >1 and no `nth`).
3. **Drift-resistant**: exact text-anchor comparison; any displayed-text change interrupts execution.

## Runtime artifacts

Compilation writes `artifacts/<name>.plan.json` by default; opencli screenshots are written to `artifacts/screenshots/`; both are ignored by `.gitignore`.
