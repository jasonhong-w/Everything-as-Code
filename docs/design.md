# 设计说明

## 架构（文字图）

```
YAML 文件
   │  compileYaml / compileFile（严格白名单 + 归一化 + checksum）
   ▼
plan JSON ───────────────► assertPlanIntegrity
   │
   ▼
runPipeline (engine)
   ├─ 后端选择/整体回退 ──► OpenCliDriver.probe()
   │       ├─ 可用   ──► OpenCliDriver 跑完全程
   │       └─ 不可用/不可恢复错误 ──► 整体回退 PlaywrightDriver 从头重跑
   │
   └─ 逐步执行 executeSteps
          ├─ open:            driver.open()
          └─ 交互步:
                 ① readText(target) 与 step.text 精确比对  → TextMismatchError
                 ② count(target) 唯一性检查               → AmbiguousTargetError
                 ③ driver.perform(step)                    → 动作
                 ④ 仅 playwright: aiReviewStep()
                        ├─ screenshot → LlmVisionClient.review()
                        ├─ has_error=true   → AIReviewError（必中断）
                        └─ LLM 失败 → failOpen? 放行 : 中断
   ▼
RunResult { ok, backend, events, fallback, aiReviewSkipped, error, exitCode }
```

## 模块职责

| 模块 | 职责 |
| --- | --- |
| `src/schema` 概念 / `src/compiler.js` | YAML 解析、严格校验、归一化、checksum、完整性校验 |
| `src/locator.js` | 统一语义定位：结构体规范化、字符串简写、两后端 selector/locator 生成、文字归一化 |
| `src/config.js` | LLM 配置四级优先级、JSONC 注释剥离、hy4 预算下限 |
| `src/llm.js` | vision 客户端：只解析 `content`、严格结构校验、vision 信号识别 |
| `src/review.js` | AI 复核三情形处理 |
| `src/drivers/*` | `Driver` 抽象 + opencli / playwright / fake 实现，`perform(step)` 统一分发 |
| `src/engine.js` | 编排、整体回退、事件收集、结构化结果 |
| `src/cli.js` | compile / run 命令、退出码映射 |
| `src/errors.js` | 带 code 的错误类与 `EXIT_CODES` |

## 双后端统一语义定位

`target` 是后端无关的语义结构。

- **opencli v2.1.0 契约**：语义 selector 字符串仅 `role=...` / `label=...` / `text=...`
  （以及原始 CSS），`exact` 内嵌为 `[exact]`（官方未声明 `--exact`）；`placeholder` / `testid`
  通过 `--placeholder` / `--testid` flag 传递，`nth` 用 `--nth`；按键命令是 `keys <key>`
  （没有 `press`，也没有 `count`）。`_run()` 统一附加 `--session <name>` 并解析 JSON envelope。
- **显示文字语义对齐**：
  - `get text <target>` 返回 `data = {value, matches_n}`；按钮/链接取 `data.value`。
  - 对 `label` / `placeholder` 表单锚点，用 `run-code '<async (page,arg)=>{...}>' --arg '<json>'`
    执行与 playwright 驱动相同规则（`getByLabel`/`getByPlaceholder` → `<label for>` / 包裹 label /
    `aria-label` / `aria-labelledby` / `placeholder`），返回 `{value, matches_n}` 并提取 `data.result`。
- **唯一性检查**：复用 `get text` / `run-code` 信封中的 `matches_n` 返回数字；
  仅在信封缺失该字段时降级 `null` 并输出警告日志。

`toPlaywrightLocator()` 产出 playwright `Locator`。因此同一份 plan 可在两后端间整体切换而无需改写定位。

## 回退策略（整体回退的理由）

两后端会话不共享：opencli 连的是真实 Chrome 的 Browser Bridge 会话，playwright 启动独立浏览器。
若中途逐单步混用，表单填写状态会丢失、结果不一致。因此：

- `auto` 先 probe，不可用或执行中出现不可恢复错误（bridge down / 命令不支持）→ **丢弃已执行事件，从头重跑**；
- 结果记录 `fallback: {from, to, reason}` 并打日志；
- `error.outcome:"unknown"` 的写操作错误**不重放**（避免重复副作用）；
- 显式 `backend` 不回退。

## AI 复核三情形

1. **复核本身失败**（网络 / 解析 / 空 content / finish_reason=length / 不支持 vision）：
   `fail_open=true` → 警告并放行；否则 `AIReviewError(category=LLM_FAILURE)` 中断。
2. **无密钥**：`mode=auto` → 关闭复核并 stderr 警告；`mode=on` → `AIReviewConfigError`；`mode=off` 不建客户端。
3. **不支持 vision**：仅在 HTTP 错误响应体/特定错误码上做启发式判断（`image_url|invalid_image|does not support image`
   等或 `unsupported_media_type` 等码）→ 带 `LLM_MODEL=hy4-flash` hint 的 ReviewParseError，按情形 1 处理。
   正常成功的 `content` 不做子串匹配（避免正常描述含 vision/unsupported 等词误判）。

`hy4` 是推理模型，`reasoning_content` 会吃光预算导致 `content` 为空；客户端只取 `content`，
默认模型 `hy4-flash` + `max_tokens=1200`；显式选 `hy4` 时下限提到 2048。

## 配置优先级

CLI `--*` > 环境变量 `OPENAI_*` / `LLM_*` > `opencode.jsonc`（剥离 `//` 注释后解析）> `MY_MODEL_API_KEY`。
`opencode.jsonc` 只读不改。

## 退出码

见 README 的退出码表；由 `src/errors.js` 的 `EXIT_CODES` 与错误类 `code` 对齐，CLI 用 `result.exitCode` 退出。

## 风险与未验证项

- **opencli 端到端**：本 headless 环境无真实 Chrome + Browser Bridge 扩展 + daemon，`opencli doctor` 不可用。
  已用注入 `spawnImpl` 的 `test/opencli.test.js` 模拟官方 JSON envelope，覆盖 `readText`（`data.value` /
  `run-code` 表单锚点）、`matches_n` 唯一性、`keys` 按键、全部动作映射、错误处理与引擎编排（非 FakeDriver）；
  但真实 opencli + Chrome 扩展端到端仍需在具备扩展的环境手动/CI 验证。若信封不含 `matches_n`，
  `count()` 返回 `null` 并警告降级为不检查唯一性。
- **真实 LLM 边界**：mock fetchImpl 已覆盖 content/reasoning/围栏/空内容/HTTP vision 信号等分支；真实网关的
  `hy4-flash` vision 冒烟测试通过 `PIPELINE_REAL_LLM=1` + `MY_MODEL_API_KEY` 门控，默认跳过，需 CI 手动开启。
- 视觉复核的语义判断依赖 LLM 质量，可能出现误报/漏报；`fail_open` 提供折中开关。
- 先忽略拖动动作；复杂 Shadow DOM / iframe 场景未在本次范围内验证。
