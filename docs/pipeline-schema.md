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
all raise `CompileError` at **compile time** (exit code 2). Navigation steps forbid `text`/`target`; interactive steps must have both `target` and `text`.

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

Parameter names must match `^[A-Za-z_][A-Za-z0-9_]*$` and must not collide with any `capture.save` name (to prevent silent shadowing). Once declared, they can be referenced in `value`/`values[]`/`url` as `${name}` / `${name[index]}`; plugins can read resolved values from `ctx.vars` starting at `beforeRun`.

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
| `open` | `goto` | navigation | `url` | `text`, `target`, `value`, `values`, `key` |
| `click` | — | interactive | `target`, `text` | `url`, `value`, `values`, `key` |
| `fill` | — | interactive | `target`, `text`, `value` | `url`, `values`, `key` |
| `type` | — | interactive | `target`, `text`, `value` | same as above |
| `select` | — | interactive | `target`, `text`, `value` or `values[]` | same as above |
| `check` | — | interactive | `target`, `text` | `url`, `value`, `values`, `key` |
| `uncheck` | — | interactive | `target`, `text` | same as above |
| `press` | — | interactive | `target`, `text`, `key` | `url`, `value`, `values` |
| `hover` | — | interactive | `target`, `text` | `url`, `value`, `values`, `key` |
| `capture` | — | interactive | `target`, `text`, `save`; optional `take` | `url`, `value`, `values`, `key` |

Drag actions are not supported for now. At compile time `text` is normalized with `normalizeText` (trim + collapse consecutive whitespace) and baked into the plan.

### `capture`: dynamic cross-step values

Reads the visible text of **all** elements matching `target`, extracts IPv4 addresses with a regex, validates each octet in 0-255, deduplicates while preserving order, and stores the result in a variable:

| Field | Required | Description |
| --- | --- | --- |
| `save` | yes | variable name matching `^[A-Za-z_][A-Za-z0-9_]*$`; define before use |
| `take` | no | positive integer, keep only the first N IPs |

`capture` performs the same text-anchor check and AI review as other interactive steps, but allows `count(target) > 1` (no `AmbiguousTargetError`); if no IPv4 address is captured, it throws `DriverError`.

### Variable interpolation

In `value`, `values[]`, and `url` you can reference variables declared in `params` or saved by an earlier `capture` step:

- `${name}`: arrays are joined into a string with an ASCII comma `,` (e.g. `${ips}` → `10.0.0.1,10.0.0.2`);
- `${name[index]}`: 0-based single element (e.g. `${ips[0]}` → `10.0.0.1`).

**Only `value` / `values[]` / `url` are interpolated; `text`/`target` never are** (to prevent displayed-text anchor drift; `${` in `text` is a compile/validation error). A static check runs at compile time in step order: variables must first be declared in `params` or defined by `capture.save`; an undefined variable → `CompileError` / validation rule `E_UNDEFINED_VAR` (exit code 2); the index in `${name[index]}` must be a non-negative integer. At runtime, an undefined variable or out-of-range index → `DriverError` (exit code 1, with step id).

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

Execution results (`run --json` / `printHuman`) include `finalUrl: string|null`: the final page URL read via `driver.currentUrl()` before closing the driver; `null` when the read fails or the driver is absent (printed as `页面 URL: (无)` in human output; verbatim runtime output string).

## Definition of "stable and unambiguous"

1. **Stable**: normalization + fixed field order + sha256 checksum; `assertPlanIntegrity()` detects tampering.
2. **Unambiguous**: semantic locators (not volatile coordinates) plus a runtime `count()` uniqueness check (error when >1 and no `nth`).
3. **Drift-resistant**: exact text-anchor comparison; any displayed-text change interrupts execution.

## Runtime artifacts

Compilation writes `artifacts/<name>.plan.json` by default; opencli screenshots are written to `artifacts/screenshots/`; both are ignored by `.gitignore`.
