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
| `steps` | array | 是 | 步骤列表 |

### config

| 字段 | 默认值 | 取值 | 说明 |
| --- | --- | --- | --- |
| `backend` | `auto` | auto/opencli/playwright | 后端选择 |
| `ai_review` | `auto` | auto/on/off | AI 复核模式（仅 playwright 生效） |
| `fail_open` | `false` | boolean | LLM 复核调用失败是否放行 |
| `session` | `pipeline` | string | opencli `--session` 名 |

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

拖动（drag）暂不支持。`text` 编译期会经 `normalizeText`（trim + 折叠连续空白）固化进 plan。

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

## “稳定无歧义”的定义

1. **稳定**：归一化 + 固定字段顺序 + sha256 checksum，`assertPlanIntegrity()` 可检测篡改。
2. **无歧义**：语义定位器（非易变坐标）、执行期 `count()` 唯一性检查（>1 且无 `nth` 报错）。
3. **防漂移**：文字锚点精确比对，显示文字变化即中断。

## 运行产物

编译默认写 `artifacts/<name>.plan.json`；opencli 截图写 `artifacts/screenshots/`；均被 `.gitignore` 忽略。
