# dsh-continual-habbit

**让 DeepSeek Harness 在同一个 workspace 里接住上一次会话，并逐步适应用户的工作习惯。**

> 当前版本：**v0.1.1 · L1（host-only）**。新会话开始时，自动注入本 workspace 最近一次会话的活动摘要。
> 不需要 LLM、embedding、外部 provider，也不需要手动触发。

## 为什么做这个

DSH 的每个 session 上下文彼此独立。新开会话时，你往往要说「上次 / 继续 / 上次那版」，但模型并不知道指的是哪次会话、做到哪一步、最后结论是什么。

已有工具各有盲区：

- **全文检索**擅长关键词，搜不到「上次」这种时间指代；
- **文件 mtime** 只能反映落盘时间，漏掉没有产出文件的任务，也会被无关文件的修改误导；
- **memory 插件**主要解决长期事实与偏好，不负责回答「上一个会话的实时状态是什么」。

我们想做的是最基础的跨会话连续性：让新会话先接上上一个会话。它只使用本机已有的 session log，不需要额外服务；同一个 workspace 用得越久，可延续的上下文越完整——这是「在本机越来越适合用户习惯」的起点。

## 当前版本做什么（v0.1.1 · L1）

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
- 写操作仅限 `$DSH_HOME/continuity/` 下的派生 receipt（默认开启）和 debug JSONL（默认关闭），不存摘要正文。

当前版本**不提供**长期事实库、`mem_*` 工具、主动调用命令或 UI 面板；摘要只在会话开始 / 缺失时的恢复路径自动注入。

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

| 维度 | 常见 memory 插件 | dsh-continual-habbit v0.1.1 |
|---|---|---|
| 解决的问题 | 长期事实、偏好、项目知识；跨会话召回 | 最近一次会话的上下文与进度；接住「上次 / 继续 / 上次那版」 |
| 写入 | 模型主动写入，或整理 Agent 归纳，通常需要判断「该记什么」 | 不写记忆库；只读已有 session log |
| 存储 | 事实库 / Markdown / JSONL / 向量库 / 外部 provider（因实现而异） | 不新建记忆存储；只有 receipt/debug 元数据 |
| 检索/使用 | 记忆工具、词法/语义检索、稳定前缀、向量召回等 | 按最后人类消息时间排序，新会话首步注入短摘要 |
| 额外依赖 | 可能需要模型调用、embedding、向量服务或外部 provider | 无额外 provider/embedding；只用 DSH 既有 session 服务和 Node 内置模块 |
| 与本插件的关系 | 可同时安装，互补 | 不做「第四个 memory store」，不复制完整 turn 证据投影 |

**联系**：

- 都在 DSH 插件生态里服务于「跨会话上下文」；可以同时使用：长期事实交给 memory 插件 / `AGENTS.md`，最近会话的连续性交给本插件；
- 在提取规则上借鉴了 memory 插件的经验：只取人类消息、取最后一条最终回答、忽略注入与工具噪声；但不引入其完整证据投影、整理 Agent 或存储后端。

**差别**：memory 插件更擅长回答「我知道关于你 / 这个项目的哪些事实」；本插件专注回答「上一次 / 刚才那次会话做到哪、最后结论是什么」。它不替代长期事实记忆，也不把摘要当成新的存储事实源——需要细节时，仍回原始 session log 查。

### 一张图

```mermaid
flowchart LR
  subgraph L1[dsh-continual-habbit v0.1.1 · L1]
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

- **现在（v0.1.1）**：零配置、完全本地、按 workspace 隔离；只读本机已有会话历史，数据不出本机。用得越久，同一个 workspace 能延续的上下文越完整，新会话越少重复解释。它不训练模型、不做用户画像、不自动写规则。
- **以后（尚未实现）**：从「接上最近会话」逐步走向「适配这个 workspace 的长期习惯」——例如把你确认过的规则、反复出现的流程沉淀下来，让新会话越来越贴合你的做法。具体设计与实现将在后续版本再定。

## 安装

```sh
dsh plugin --profile <profile> add dsh-continual-habbit
```

也可以在 DSH 的 Plugins 页面安装 `dsh-continual-habbit`。回滚：在 Plugins 里停用或删除「跨会话续接」。

从源码安装：克隆仓库后，把目录路径传给 `dsh plugin --profile <profile> add ./dsh-continual-habbit`（本地目录为 link 安装）。

> ⚠️ 搬目录后应 remove → install 重装 bundle：profile 里记录的是 `link:` 路径，旧链接失效会让插件行掉线。

## 隐私与本地数据

- 只读取本机 DSH 的会话存储，并按 cwd 过滤本 workspace 的会话；不发起网络请求，不调用 LLM。
- 写入仅限 `$DSH_HOME/continuity/` 下的 receipt（默认开启）和 debug JSONL（默认关闭）；receipt 只记录状态、hash/长度和来源会话，不保存摘要正文。

## 边界与已知限制

- **只覆盖同一 workspace**：跨 workspace 不注入；
- 当前只表达「最近一次会话」，不是「应该长期记住的事实」；长期事实仍归 `AGENTS.md`、`HANDOFF.md` 或 memory 插件；
- 摘要中不含「改了哪些文件」；当前版本只保证「上次问了什么 / 答了什么」；
- 若最近一次会话是测试/空会话，摘要会如实显示它；「更早的会话」列表可用于判断；
- `source="clear"`（清空上下文）暂不注入；`compact` 后摘要可能被压缩掉，暂不补注入；`resume` 只在历史没有 `source.kind="continuity"` 时补注入；
- 分支：只允许 `origin` 为 `rewind` 或普通会话参与；`subagent` / `side` / 子代理深度会话排除；seeded 分支无自有人类消息或读不到继承切点时跳过；
- 恢复会话查历史优先用 `agent.session.readEvents()`，旧宿主回退 `snapshotEvents()`；
- 若 workspace 根目录存在 `HANDOFF.md`，摘要会提示它的「当前状态」优先于本摘要；没有也能正常工作；
- 关键词查询依赖 DSH 已启用的会话搜索工具；本插件只把「时间指代→就近」「关键词→搜索」的路由写进摘要使用说明，不内置搜索索引；
- 摘要长度：用户问题 ≤260 字、回答 ≤1000 字（超出时保留首尾并标「中段省略 N 字」）、最多 4 个会话；可在 `index.js` 顶部 `DEFAULTS` 调整。

## 测试

```sh
node test/run.mjs
```

覆盖 19 项：排序与时间指代、时间指代/关键词路由文案、注入/标记过滤、图片消息、摘要转义与截断、archived/side/subagent 过滤、fork/rewind 继承前缀与自有事件、resume 补注入与去重、receipt/debug 行为、DSH 0.3 `readEvents()` 优先/回退。

## 文件

```text
index.js           插件本体（host-only，只用 Node 内置模块）
cordis.patch.yml   一行 insert
locale/{zh,en}.json 显示名 / 描述
icon.svg           图标
test/run.mjs       测试（纯函数 + fake source / receipt / apply）
README.md          本文件
LICENSE            MIT
```

## License

[MIT](LICENSE) © 2026 PerpetualAgony
