# Pipeline Schema（v1）

## 顶层结构

```yaml
version: 1
name: "登录示例"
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
    target: { label: "邮箱" }
    text: "邮箱"
    value: "user@example.com"
  - id: click_login
    action: click
    target: { role: button, name: "登录", exact: true }
    text: "登录"
```

严格字段白名单：未知顶层字段、未知 action、未知 step 字段、未知 target 键、缺必填、重复 id、定位器不具体，
均在**编译期**报 `CompileError`（退出码 2）。导航步禁止 `text`/`target`；交互步必须同时有 `target` 与 `text`。

## 顶层字段

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `version` | number | 是 | 必须为 `1` |
| `name` | string | 是 | 流水线名，用于默认 plan 文件名 |
| `config` | object | 否 | 见下表，缺省值如下 |
| `params` | object | 否 | 流水线输入参数声明，见下表 |
| `steps` | array | 是 | 步骤列表 |

### config

| 字段 | 默认值 | 取值 | 说明 |
| --- | --- | --- | --- |
| `backend` | `auto` | auto/opencli/playwright | 后端选择 |
| `ai_review` | `auto` | auto/on/off | AI 复核模式（仅 playwright 生效） |
| `fail_open` | `false` | boolean | LLM 复核调用失败是否放行 |
| `session` | `pipeline` | string | opencli `--session` 名 |

### params：输入参数声明

只声明参数的**类型/必填/默认值/描述**，不写运行时值；声明固化进 plan 与 checksum，运行时传入的值绝不进 plan/checksum。

```yaml
params:
  ips:
    type: array             # string（默认）或 array
    required: true          # 无 default 且运行期缺值时在 driver 启动前报 CompileError（2）
    description: "目标主机列表"
  label:
    type: string
    default: "example"      # 可选，与声明类型一致
```

| 字段 | 默认值 | 取值 | 说明 |
| --- | --- | --- | --- |
| `type` | `string` | string / array | 参数类型 |
| `required` | `false` | boolean | 是否必填（有 `default` 时由默认值满足） |
| `default` | — | 与 `type` 一致 | 缺省值；`type: array` 时为字符串数组 |
| `description` | — | string | 参数说明 |

参数名须匹配 `^[A-Za-z_][A-Za-z0-9_]*$`，且不得与任何 `capture.save` 同名（防静默遮蔽）。声明后可直接在 `value`/`values[]`/`url` 中用 `${name}` / `${name[index]}` 引用，插件从 `beforeRun` 起即可在 `ctx.vars` 读到解析后的值。

运行期值来源优先级（高 → 低）：`capture.save` > `--param` > `--params-file` > `PIPELINE_PARAMS` > `params.<name>.default` > 未定义（运行期 `resolveStep` 抛 `DriverError`）。

```bash
node src/cli.js run pipeline.yaml --backend playwright --ai-review off \
  --param 'ips=10.0.0.1,10.0.0.2' --param 'ips=10.0.0.3'
node src/cli.js run pipeline.yaml --params-file ./params.yaml
PIPELINE_PARAMS='{"ips":["10.0.0.1","10.0.0.2"]}' node src/cli.js run pipeline.yaml
```

`--param` 可重复并按第一个 `=` 切分；`type: array` 时字符串按英文逗号分割去空白，重复传入追加；`type: string` 时数组按逗号连接。`--params-file` 支持 JSON 或 YAML 对象映射，`PIPELINE_PARAMS` 支持 JSON 字符串或文件路径。未知参数名、非法 `--param`、非法文件均报 `CompileError`（2）。

## 动作表

| action | 别名 | 导航/交互 | 需要字段 | 禁止字段 |
| --- | --- | --- | --- | --- |
| `open` | `goto` | 导航 | `url` | `text`, `target`, `value`, `values`, `key` |
| `click` | — | 交互 | `target`, `text` | `url`, `value`, `values`, `key` |
| `fill` | — | 交互 | `target`, `text`, `value` | `url`, `values`, `key` |
| `type` | — | 交互 | `target`, `text`, `value` | 同上 |
| `select` | — | 交互 | `target`, `text`, `value` 或 `values[]` | 同上 |
| `check` | — | 交互 | `target`, `text` | `url`, `value`, `values`, `key` |
| `uncheck` | — | 交互 | `target`, `text` | 同上 |
| `press` | — | 交互 | `target`, `text`, `key` | `url`, `value`, `values` |
| `hover` | — | 交互 | `target`, `text` | `url`, `value`, `values`, `key` |
| `capture` | — | 交互 | `target`, `text`, `save`；可选 `take` | `url`, `value`, `values`, `key` |

拖动（drag）暂不支持。`text` 编译期会经 `normalizeText`（trim + 折叠连续空白）固化进 plan。

### `capture`：跨步动态取值

读取 `target` 匹配到的**所有**元素的可见文本，用 IPv4 正则提取地址、逐段校验 0-255、去重保序后存入变量：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `save` | 是 | 变量名，须匹配 `^[A-Za-z_][A-Za-z0-9_]*$`；先定义后使用 |
| `take` | 否 | 正整数，只保留前 N 个 IP |

`capture` 与其他交互步一样执行文字锚点比对与 AI 复核，但允许 `count(target) > 1`（不报 `AmbiguousTargetError`）；未捕获到 IPv4 时抛 `DriverError`。

### 变量插值

在 `value`、`values[]`、`url` 中可引用由 `params` 声明或前面 `capture` 步 `save` 的变量：

- `${name}`：数组按英文逗号 `,` 连接为字符串（如 `${ips}` → `10.0.0.1,10.0.0.2`）；
- `${name[index]}`：0 基单个元素（如 `${ips[0]}` → `10.0.0.1`）。

**只解析 `value` / `values[]` / `url`；绝不解析 `text`/`target`**（防止显示文字锚点漂移，`text` 中出现 `${` 视为编译/校验错误）。编译期按步骤顺序静态检查：变量必须先由 `params` 声明或 `capture.save` 定义，未定义变量 → `CompileError` / 校验规则 `E_UNDEFINED_VAR`（退出码 2）；`${name[index]}` 的 index 必须是非负整数。执行期未定义变量或索引越界 → `DriverError`（退出码 1，带 step id）。

## target 语义定位器

结构化对象，允许键（同时是规范化输出顺序）：

| 键 | 类型 | 含义 |
| --- | --- | --- |
| `role` | string | ARIA role，如 `button` |
| `name` | string | 可访问名称（配合 `role`） |
| `exact` | boolean | 精确匹配 |
| `label` | string | 关联 `<label>` 文字 |
| `text` | string | 可见文字 |
| `placeholder` | string | 占位文字 |
| `testid` | string | data-testid |
| `css` | string | CSS 选择器 |
| `nth` | 0 基整数 | 第 n 个匹配（用于消除歧义） |

至少需要一个语义维度：`role` / `label` / `text` / `placeholder` / `testid` / `css`（`name` 仅是 `role` 的修饰）。

也接受字符串简写，编译期解析成结构化对象：

- `role=button[name="登录"][exact]` → `{role:button, name:"登录", exact:true}`
- `label="邮箱"` → `{label:"邮箱"}`
- `text="登录"` → `{text:"登录"}`

同一套 target 同时驱动两个后端：

- opencli v2.1.0：`toOpenCliSelector()` 仅生成 `role=...` / `label=...` / `text=...`（以及原始 CSS），
  `exact` 内嵌为 `[exact]`；`placeholder` / `testid` 由 `toOpenCliFlags()` 生成 `--placeholder` / `--testid`
  flag，`nth` 为 `--nth N`（官方未声明 `--exact`）。
- playwright：`toPlaywrightLocator()` 生成 `getByRole/getByLabel/getByText/getByPlaceholder/getByTestId/locator`。

## 文字锚点规则

`text` 是**显示文字**锚点：

- 按钮 / 链接：可见 `innerText`（opencli 侧为 `get text` 信封的 `data.value`）；
- 表单控件：关联 label 文字（`<label for>` / 包裹 label / `aria-label` / `aria-labelledby`）或 placeholder
  （两后端执行相同规则；opencli 侧通过 `run-code` 读取，返回 `data.result`）。

执行期 `readText(target)` 的结果经 `normalizeText` 后与 `step.text` **精确比对**，不一致 → `TextMismatchError`。
唯一性由 `count(target)` 保证：opencli 用信封 `matches_n`，playwright 用 `locator.count()`。

## plan JSON 结构

```json
{
  "version": 1,
  "name": "登录示例",
  "source": "examples/login.yaml",
  "config": {"backend":"auto","ai_review":"auto","fail_open":false,"session":"pipeline"},
  "steps": [
    {"seq":0,"id":"open_page","action":"open","url":"file:///..."},
    {"seq":1,"id":"fill_email","action":"fill","target":{"label":"邮箱"},"text":"邮箱","value":"user@example.com"}
  ],
  "checksum": "<sha256 of stableStringify(plan without checksum)>"
}
```

字段顺序固定（对象键递归排序），`seq` 为 0 基序号，`checksum` 覆盖除自身外的全部内容。

执行结果（`run --json` / `printHuman`）包含 `finalUrl: string|null`：关闭 driver 前通过 `driver.currentUrl()` 读取的最终页面 URL；读取失败或 driver 为空时为 `null`（人类输出显示 `页面 URL: (无)`）。

## “稳定无歧义”的定义

1. **稳定**：归一化 + 固定字段顺序 + sha256 checksum，`assertPlanIntegrity()` 可检测篡改。
2. **无歧义**：语义定位器（非易变坐标）、执行期 `count()` 唯一性检查（>1 且无 `nth` 报错）。
3. **防漂移**：文字锚点精确比对，显示文字变化即中断。

## 运行产物

编译默认写 `artifacts/<name>.plan.json`；opencli 截图写 `artifacts/screenshots/`；均被 `.gitignore` 忽略。
