# dsh-continual-habbit

**让 DeepSeek Harness 在同一个 workspace 里接住上一次会话，并逐步适应用户的工作习惯。**

> 当前发布版本：**v0.2.2 · L1 + L2 结构**。新会话开始时，自动注入本 workspace 最近一次会话的活动摘要；L2 把反复出现的人类指令写成 workspace 规则。
> v0.2.2 适配 DSH 0.3.0-rc.4：`engines.dsh` 升到 `^0.3.0-rc.4`（插件行为不变）。
> v0.2.1 修复 PTC 模式嵌套工具调用（`tool/ptc-dispatch`）的 check 识别；语义评审按每批 2 对调用当前模型、增大 token 预算并在解析失败时退回逐对重试；修正 global.md 的 scope/timestamp 显示。
> DSH 版本要求：`^0.3.0-rc.4`（当前验证版本 0.3.0-rc.4）。
> 不需要额外的 provider / embedding；L1 不需要手动触发；L2 的重复规则（≥3 次）自动写入，1–2 次或未明确登记的指令作为候选等待审核；语义冲突评审使用 DSH 当前模型（可关闭）。

## 为什么做这个

DSH 的每个 session 上下文彼此独立。新开会话时，你往往要说「上次 / 继续 / 上次那版」，但模型并不知道指的是哪次会话、做到哪一步、最后结论是什么。

已有工具各有盲区：

- **全文检索**擅长关键词，搜不到「上次」这种时间指代；
- **文件 mtime** 只能反映落盘时间，漏掉没有产出文件的任务，也会被无关文件的修改误导；
- **memory 插件**主要解决长期事实与偏好，不负责回答「上一个会话的实时状态是什么」。

我们想做的是最基础的跨会话连续性：让新会话先接上上一个会话。它只使用本机已有的 session log，不需要额外服务；同一个 workspace 用得越久，可延续的上下文越完整——这是「在本机越来越适合用户习惯」的起点。

## L1 做什么（v0.1.1 起已发布，v0.2.2 保持）

当新会话启动（`agent/created`，`source=startup`）时；或者恢复的会话（`source=resume`）历史里还没有本插件摘要时：

1. 列出**同一 workspace**（cwd 完全相同）的历史会话；排除当前会话、`subagent`、`side`、子代理深度会话与已归档会话；
2. 对 fork / `rewind` 分支只读取**自有事件**（`seq >= inheritedEventCount`），不把继承的父历史重复计为一次会话活动；没有自有活动的分支跳过；
3. 按「最后一条**人类** user 消息的时间」排序（摘要的「最近一次」只按时间排序，不按文件时间、会话创建时间或关键词命中）；
4. 取最近 1 条：最后一个人问了什么 + 最后一条带文本的回答（过长保留首尾并标注省略）；再附最多 3 条更早会话标题；
5. 通过 `agent.inject()` 注入一段 `<system-reminder>` 摘要（`source.kind="continuity"`），作为新会话第一步的上下文。

**特点**：

- 只用 Node 内置模块与 DSH 自己的 session 服务（优先 `ctx.sessionPersistence`，回退 `ctx.sessionQuery`）；
- 不调用模型、不做 embedding、不发起网络请求；
- 确定性计算，有 3 秒超时；失败只记日志并跳过，不阻塞或破坏会话创建；
- L1 写操作仅限 `$DSH_HOME/continuity/` 下的派生 receipt（默认开启）和 debug JSONL（默认关闭），不存摘要正文。

L1 **不提供**长期事实库、`mem_*` 工具、主动调用命令或 UI 面板；摘要只在会话开始 / 缺失时的恢复路径自动注入。L2 结构见下节；D 类执行检查和 L3 流程 skill 尚未实现。

## L2 结构（v0.2.0 起）

在同一 workspace 的新会话启动时，插件在后台（不阻塞会话创建）扫描历史会话里的人类消息：

- **反复出现的明确指令**（例如「以后…」「每次…」「不要…」，同一 workspace 内由人类发出 **≥3 次**）→ 自动写成 workspace 规则，写入 `<workspace>/AGENTS.md` 的 `<!-- continuity:rules:start --> ... <!-- continuity:rules:end -->` 受管区块；下一个新会话生效。**这 3 次可以在 3 个不同会话，也可以是同一个会话里的 3 条人类消息。**
- **出现 1–2 次（人类消息）的指令** → 保存为候选，不自动写入；用 `node l2-review.mjs list` 查看，再 `approve` 或 `reject`。
- **明确登记**：`node l2-review.mjs add`（别名 `register`）直接写入 active，`approve` 确认候选后也立即 active；对话里以 `记住：规则内容` 或 `登记为规则：规则内容` 开头也会直接 active（前缀会去掉）。三种方式都不受“重复 3 次”限制。
- **生命周期**（2026-12-19 实现）：
  - 状态：`candidate → active → compressed → dormant → forgotten`；另有 `rejected`、`superseded` 保留记录。`compressed` 表示预算不足被移出注入、仍保留正文与压缩摘要，新证据/approve 可恢复。
  - 评分（有效天数 × 衰减）：人类出现首次计 **1 天**、之后每次计 **0.5 天**；模型使用/命中每次计 **0.1 天**（`hit <id> [--kind use|hit]` 记录；带 `check` 的规则会在启动扫描时自动检查，见下）；如果使用后被人类改正，每次改正把权重乘以 **0.25**（快速降权；`correct <id>` 或检测到模型使用后的人类新证据自动记录）。最后按最近正向活跃时间做 30 天半衰期衰减；用于预算排序。
  - 老化：active 超过 45 天没有正向活跃 → `dormant`（保留正文和证据，不注入）；compressed 超过 30 天无正向活跃 → dormant；dormant 超过 90 天 → `forgotten`（清空正文/证据，只留记录）；candidate 超过 90 天未处理 → forgotten（`aged-candidate`）。global 作用域使用更保守的阈值（active 90 天、dormant 180 天、candidate 180 天）。
  - 预算：预算放不下时，低分 active 规则转为 `compressed`（`compressedReason=budget`，不注入、保留摘要/正文/证据）；刚 approve/register 的规则受保护优先入选。
  - 恢复：compressed/dormant 收到新的人类证据或明确登记可回到 active；forgotten 不能自动恢复，但可以用 `add`/`register` 重新登记；rejected 可用明确登记恢复。
  - 显式遗忘：`node l2-review.mjs forget <id> [--reason "..."]` 立即清除正文与证据。
  - 冲突：`register`/`add`/`approve` 支持 `--supersedes <old-id>`，旧规则记为 forgotten（`superseded`）并清空正文。
  - 自动冲突检测（2026-12-19 实现）：用确定性词法启发式检测同一 workspace 的 active 规则之间的冲突（否定/肯定极性相反且内容重合；或高度相似但内容不同），结果写入登记文件的 `conflicts` 列表，`list` 显示 open/resolved。
    - 自动晋升的新规则如果与已有 active 规则冲突：**不自动生效**，保持 candidate 并生成 open conflict；旧规则保持 active。
    - 人工 `register`/`add`/`approve` 的新规则如果冲突：旧规则转 `dormant`（`dormantReason=conflict`），新规则 active，冲突记为 resolved（`kept-new`）；`reject` 新规则则保留旧规则（`kept-old`）。
    - 与手写 `AGENTS.md`（workspace + global）的冲突：按行解析手写规则（跳过受管区块）；L2 规则与之冲突时不能保留 active——active 会被降回 candidate 并生成 open conflict（`manual:true`），`approve` 也会被挡住，直到你修改或删除 `AGENTS.md` 里的冲突行后再 approve；手写规则本身不会被插件改动。
    - 历史/批量重算：`lifecycle` / 启动扫描会对已同时 active 的规则做冲突检查——人类规则优先于自动规则，自动 vs 自动保留分高者，人类 vs 人类保留分高者并把另一条降为 candidate + open conflict；对 active 规则与手写 `AGENTS.md` 的冲突也会降为 candidate + open conflict。
    - 词法检测已补充常见同义写法归一（`md`/`Markdown`、`word`/`docx`、`ppt`/`slides`）与数字/比例差异（如 16:9 vs 4:3 → `numeric-difference`）；仍是确定性启发式，改写成其他措辞或语义隐含冲突仍可能漏，也可能误报；手写 `AGENTS.md` 按行解析，复杂 Markdown/多行规则可能漏读。
    - **离线语义冲突评审（2026-12-19 实现，默认使用当前模型）**：词法没判为冲突、但内容有重合的 L2 规则对（最多 `semanticMaxPairs=6` 对，每批最多 `semanticBatchSize=2` 对，`semanticMaxTokens=2048`，解析失败时退回逐对重试；缓存按规则内容 hash）交给当前模型判断 `conflict / refine / unrelated / uncertain`；支持改写成不同措辞、隐含矛盾、格式/顺序冲突等模糊语义。**自动**在 workspace 启动扫描的后台执行（不阻塞会话），也可用 `/l2 semantic` 手动重跑；模型 = 当前 agent 的模型选择，取不到时用默认模型；只生成 `open conflict`（`semantic:true`，含置信度/理由/模型），并把冲突的新 active 规则降回 candidate，**不会自动删除规则**；手写 `AGENTS.md` 仍只用词法/行解析检查，暂不送模型。未使用本地 NLI 模型；调用的是 DSH 现有模型路由，不新增 provider/密钥。
  - 审计：每条规则保留最多 50 条 `history`（时间、from、to、reason）；`node l2-review.mjs lifecycle [--now MS]` 可手动推进并查看状态转换。
  - 历史日志：每次写入会在 JSON 旁生成可读的 Markdown 日志（`rules/workspace-<hash>.md`、`rules/global.md`），含规则、分数、证据、模型事件、状态转换与冲突；Markdown 是单向生成的投影，不作为运行时输入。
  - 冲突处理入口：`node l2-review.mjs list` 查看 open conflicts；对冲突中的新规则执行 `approve <new-id>`（L2 冲突时保留新规则、旧规则转 dormant）或 `reject <new-id>`（保留旧规则）；与手写 `AGENTS.md` 冲突时先编辑 `AGENTS.md`，再 `approve`。
- 规则与证据（sessionId + seq + 短引用）保存在 `$DSH_HOME/continuity/rules/workspace-<hash>.json`（global 在 `rules/global.json`）；日常扫描与在线注入不调用模型、不做 embedding；仅离线语义冲突评审调用当前模型（可配置 `semanticReview:false` 关闭）。活跃规则按重复次数排序，受 600 字（保守 token 上限）预算限制，超出的暂不注入。
- **自动可观测检查（2026-12-19 实现，非 D 类）**：带 `check` 的 active 规则会在启动扫描时检查：
  - `check=markdown-first`：文档请求会话里若先写 `.md` 再写 `.docx/.pdf/.pptx`（或只写 `.md`）→ 记模型命中（`hit`）；先写重格式 → 记违规（`violation`，按改正惩罚降权）；
  - `check=forbidden-terms:词1,词2`：规则生效后的助手回复出现这些词 → 记违规；
  - `check=skill:名称`：规则生效后调用了该 skill → 记命中（包含 PTC 模式下 `tool/ptc-dispatch` 的嵌套调用）。
  - 事件保存在规则 `modelEvents`（含 sessionId/seq/checkId/证据），自动去重；**只覆盖这些确定性信号**；任意语义规则的“是否真的使用/遵守”仍需后续 D 类检查，当前不能自动判断。
  - 规则可带 `check` 字段（审核时 `--check`）；未识别的 `check` 文本不会自动执行，只保留给 D 类或人工。
- **global 作用域（2026-12-19 实现）**：`--scope global`（或 `--global`）操作 `$DSH_HOME/AGENTS.md` 受管区块与 `rules/global.json`；global 规则只能显式 `add/register/approve`，不会从反复出现的 workspace 消息自动升级；global 使用更保守的老化阈值。
- **workspace 优先于 global（2026-12-19 实现）**：跨作用域冲突时 workspace 规则胜出，global 规则保持 active（不影响其他 workspace），冲突记为 resolved（`scope:'cross-scope'`、`resolution.outcome='kept-workspace'`、`precedence='workspace-over-global'`）；词法与模型语义冲突都按此处理。DSH 加载顺序是 user-global 链在前、workspace 链在后，所以 workspace 指令后出现、优先级更高。
- **非阻塞命令界面（2026-12-19 实现）**：DSH 内可用 `/l2` 命令（Web 输入框可发现；不打断任务、不弹窗）：`/l2 list`、`/l2 approve <id>`、`/l2 reject <id>`、`/l2 register <文本>`、`/l2 hit <id> [use|hit]`、`/l2 correct <id>`、`/l2 conflicts`、`/l2 lifecycle`、`/l2 semantic`、`/l2 help`；`/l2 global list` 等切到 global。**独立 client 面板按用户决定不做**；当前 UI 入口是 `/l2` 命令 + CLI。
- 活跃规则通过 workspace `AGENTS.md` 生效，需要 DSH 启用 `agent-instructions`（本机 P0 bundle 已启用）。
- 提取是确定性的启发式规则：会过滤问题、观点、一次性请求和过长消息；不保证理解语义，候选中可能有噪声。重复判定按规范化后的原文精确匹配，措辞相近但不同的提示不会自动合并。

```sh
node l2-review.mjs list --workspace <workspace>
node l2-review.mjs approve <id> [--text "..."] [--check "..."]
node l2-review.mjs reject <id>
node l2-review.mjs add --text "..." [--check "..."]
node l2-review.mjs register --text "..." [--check "..."]  # add 的别名，明确登记
node l2-review.mjs forget <id> [--reason "..."]
node l2-review.mjs lifecycle [--now MS]
node l2-review.mjs hit <id> [--kind use|hit] [--now MS]
node l2-review.mjs correct <id> [--reason "..."] [--now MS]
node l2-review.mjs sync
# add/register/approve 可加 --supersedes <old-id>
# 任意命令加 --scope global（或 --global）操作 global 规则
# DSH 内：/l2 list | approve <id> | reject <id> | register <文本> | conflicts | lifecycle | semantic
```

CLI 默认使用当前目录作为 workspace；`--data-dir` 可指定 continuity 数据根目录（默认 `$DSH_HOME/continuity`）。

## 最近一次，还是关键词？

摘要本身在会话创建时生成，此时还没看到第一条用户消息，所以它不做关键词路由——只提供按时间就近的「最近一次」。真正的路由写在摘要的使用说明里，由模型结合已有会话搜索工具完成：

| 你的第一条消息 | 应该走哪条路 |
|---|---|
| 「上次 / 继续 / 刚才 / 上次那版」等纯时间指代，没有具体关键词 | 直接用摘要里的「最近一次」（按最后人类消息时间） |
| 明确名称、术语、项目或主题（关键词） | 优先按关键词搜本 workspace 会话：`session_search` / `session_event_search` |
| 混合：「上次那个 X」 | 先用关键词过滤，再在匹配结果里按时间就近 |
| 关键词没有匹配 | 回退到「最近一次」，并说明不确定 |

> 纯 L1 不打包会话搜索工具；如果当前 DSH 环境没有启用 `session-query` / `tool-session-query`，关键词路径只能依赖摘要里的「更早的会话」标题和原会话工具，无法做全文关键词匹配。

## 与 memory 插件：联系与差别

以当前常见的几类 memory 插件为例（如 `dsh-mnemon`、`@hr98w/dsh-memory`、`@restregular/dsh-memory`；此处只做类型比较，不评价各自实现，也不构成完整清单）：

| 维度 | 常见 memory 插件 | dsh-continual-habbit v0.2.2 |
|---|---|---|
| 解决的问题 | 长期事实、偏好、项目知识；跨会话召回 | 最近一次会话的上下文与进度；接住「上次 / 继续 / 上次那版」 |
| 写入 | 模型主动写入，或整理 Agent 归纳，通常需要判断「该记什么」 | L1 不写记忆库，只读 session log；L2 把反复出现的人类指令写成 workspace 规则（或由人审核候选） |
| 存储 | 事实库 / Markdown / JSONL / 向量库 / 外部 provider（因实现而异） | 不新建事实/向量库；`$DSH_HOME/continuity/` 下 receipt、debug 与 L2 规则登记；活跃规则在 workspace `AGENTS.md` |
| 检索/使用 | 记忆工具、词法/语义检索、稳定前缀、向量召回等 | 按最后人类消息时间排序，新会话首步注入短摘要 |
| 额外依赖 | 可能需要模型调用、embedding、向量服务或外部 provider | 无额外 provider/embedding；只用 DSH 既有 session 服务、Node 内置模块和 `AGENTS.md` 加载 |
| 与本插件的关系 | 可同时安装，互补 | 不做「第四个 memory store」，不复制完整 turn 证据投影；L2 只保存工作规则，长期事实仍归 memory 插件/`AGENTS.md`/`HANDOFF.md` |

**联系**：

- 都在 DSH 插件生态里服务于「跨会话上下文」；可以同时使用：长期事实交给 memory 插件 / `AGENTS.md`，最近会话的连续性交给本插件；
- 在提取规则上借鉴了 memory 插件的经验：只取人类消息、取最后一条最终回答、忽略注入与工具噪声；但不引入其完整证据投影、整理 Agent 或存储后端。

**差别**：memory 插件更擅长回答「我知道关于你 / 这个项目的哪些事实」；本插件专注回答「上一次 / 刚才那次会话做到哪、最后结论是什么」。它不替代长期事实记忆，也不把摘要当成新的存储事实源——需要细节时，仍回原始 session log 查。

### 一张图

```mermaid
flowchart LR
  subgraph L1[dsh-continual-habbit v0.2.2 · L1]
    direction TB
    S1[旧会话 A] --> SCAN[确定性扫描<br/>同 workspace · 按最后人类消息时间]
    S2[旧会话 B] --> SCAN
    SCAN --> DIGEST[短摘要<br/>最近一问 + 最后回答 + 更早标题]
    DIGEST --> INJECT[agent.inject()<br/>新会话首步注入]
  end

  subgraph MEM[常见 memory 插件]
    direction TB
    M1[会话 / 消息] --> M2[模型或整理 Agent<br/>决定记什么]
    M2 --> M3[事实库 / 向量库 / 外部 provider]
    M3 --> M4[工具 / 检索 / 向量召回]
  end

  INJECT --> NEW[新会话：知道「上次做到哪」]
  NEW -.->|可与 memory 插件同时使用| M1
```

文本版：

```text
L1：    旧会话日志 ──按最后人类消息时间──> 短摘要 ──agent.inject()──> 新会话
Memory：会话/消息 ──模型/整理──> 事实库/向量库 ──检索/召回──> 模型上下文
```

## 自适应用户的习惯：现在与以后

- **现在（v0.2.2）**：L1 保持本地、按 workspace 隔离；L2 结构从历史人类消息里提取出现 3 次及以上的指令（可跨会话或同会话），写进 workspace `AGENTS.md` 受管区块；1–2 次或未明确登记的指令留给人工审核。数据不出本机，不训练模型，不做用户画像。
- **以后（尚未实现）**：D 类统一执行检查（规则已写进 `AGENTS.md`/skill 但未执行）与 L3 流程 skill。它们需要在 L2 规则质量、审核负担和误报率上经过实测后再定。

## 安装

```sh
dsh plugin --profile <profile> add dsh-continual-habbit
```

也可以在 DSH 的 Plugins 页面安装 `dsh-continual-habbit`。回滚：在 Plugins 里停用或删除「跨会话续接」。

从源码安装：克隆仓库后，把目录路径传给 `dsh plugin --profile <profile> add ./dsh-continual-habbit`（本地目录为 link 安装）。

> ⚠️ 搬目录后应 remove → install 重装 bundle：profile 里记录的是 `link:` 路径，旧链接失效会让插件行掉线。

## 隐私与本地数据

- 只读取本机 DSH 的会话存储，并按 cwd 过滤本 workspace 的会话；L1 不发起网络请求、不调用 LLM；L2 仅在语义冲突评审时通过 DSH 当前模型路由调用模型（`semanticReview:false` 可关闭），不新增 provider / 密钥。
- L1 写入仅限 `$DSH_HOME/continuity/` 下的 receipt（默认开启）和 debug JSONL（默认关闭）；receipt 只记录状态、hash/长度和来源会话，不保存摘要正文。
- L2 写入 `$DSH_HOME/continuity/rules/workspace-<hash>.json`（规则文本、sessionId/seq、短引用、审核状态；显式登记 global 时写 `global.json`）和对应 `AGENTS.md` 的受管区块，并同步生成 Markdown 日志；规则和证据保存在本机，可删除；删除规则后再次运行 `l2-review.mjs sync` 会移除受管区块。

## 边界与已知限制

- **只覆盖同一 workspace**：跨 workspace 不注入；
- L1 的摘要只表达「最近一次会话」，不是「应该长期记住的事实」；长期事实仍归 `AGENTS.md`、`HANDOFF.md` 或 memory 插件；
- 摘要中不含「改了哪些文件」；当前版本只保证「上次问了什么 / 答了什么」；
- 若最近一次会话是测试/空会话，摘要会如实显示它；「更早的会话」列表可用于判断；
- `source="clear"`（清空上下文）暂不注入；`compact` 后摘要可能被压缩掉，暂不补注入；`resume` 只在历史没有 `source.kind="continuity"` 时补注入；
- 分支：只允许 `origin` 为 `rewind` 或普通会话参与；`subagent` / `side` / 子代理深度会话排除；seeded 分支无自有人类消息或读不到继承切点时跳过；
- 恢复会话查历史优先用 `agent.session.readEvents()`，旧宿主回退 `snapshotEvents()`；
- 若 workspace 根目录存在 `HANDOFF.md`，摘要会提示它的「当前状态」优先于本摘要；没有也能正常工作；
- 关键词查询依赖 DSH 已启用的会话搜索工具；本插件只把「时间指代→就近」「关键词→搜索」的路由写进摘要使用说明，不内置搜索索引；
- 摘要长度：用户问题 ≤260 字、回答 ≤1000 字（超出时保留首尾并标「中段省略 N 字」）、最多 4 个会话；可在 `index.js` 顶部 `DEFAULTS` 调整。
- L2 限制：默认只写入 workspace 规则，global 只能显式登记（`--scope global` / `/l2 global`），不会从重复消息自动升级；重复判定为规范化原文精确匹配；1–2 条人类消息必须人工审核或明确登记；`记住：` / `登记为规则：` 直接按后面的原文写入，不做语义总结；同一会话里重复发送/重试也会计数；提取启发式会漏掉/误收候选；活跃规则需 `agent-instructions` 加载 AGENTS.md；规则预算 600 字（保守估算）。
- 生命周期限制：模型使用/命中只对带上述 `check` 的确定性规则自动观测，其余仍需显式 `hit` 或后续 D 类；语义冲突评审调用当前模型（仅 L2 规则对，手写 AGENTS 仍走词法；无本地 NLI 模型）；独立 client 面板不做；人类改正检测依赖“模型使用后出现新的同句人类证据”或 `correct`；老化只在启动扫描或 CLI `lifecycle` 时推进，没有定时器；D 类执行检查未实现；`forgotten` 只留 tombstone，`rejected` 不会自动过期。

## 测试

```sh
npm test
# 等价于：node test/run.mjs && node test/l2.mjs
```

覆盖 51 项：L1 19 项（排序与时间指代、路由文案、注入/标记过滤、图片消息、转义与截断、archived/side/subagent 过滤、fork/rewind 自有事件、resume 补注入与去重、receipt/debug、DSH 0.3 `readEvents()` 优先/回退）；L2 32 项（指令提取与噪声过滤、重复 3 次自动激活（跨会话与同会话）、候选审核与明确登记、受管区块幂等与 token 预算、后台观察、CLI、生命周期评分/衰减/休眠/遗忘、预算压缩、候选过期、审计、dormant 恢复、`forget`、`supersedes`、冲突检测与冲突处理、手动 AGENTS 冲突、历史 active 批量重算、人工/模型/改正权重、模型使用后改正检测、可观测检查（含 PTC 嵌套调用）、`compressed`、global 作用域、Markdown 日志、`/l2` 命令、语义评审（含分批与逐对重试）、跨作用域优先级）。

## 文件

```text
index.js           插件入口：L1 摘要 + 后台触发 L2 观察（host-only，只用 Node 内置模块）
l2.js              L2 规则提取、登记、生命周期/评分、冲突检测、token 预算、AGENTS.md 受管区块
l2-review.mjs      L2 规则审核 CLI（list / approve / reject / add|register / hit / correct / forget / lifecycle / conflicts / semantic / sync）
cordis.patch.yml   一行 insert
locale/{zh,en}.json 显示名 / 描述
icon.svg           图标
test/run.mjs       L1 测试
test/l2.mjs        L2 测试
README.md          本文件
LICENSE            MIT
```

## License

[MIT](LICENSE) © 2026 PerpetualAgony
