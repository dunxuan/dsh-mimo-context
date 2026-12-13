# MiMo Code 无限上下文 → DSH 0.3 移植意见

本文回答一个问题：**MiMo Code 的无限上下文机制，应该以什么形态移植到 DSH 0.3.0-rc.1 上。**
它同时是本仓库 0.7.0 的设计依据，以及 0.8 的迁移清单。

- 上游核对对象：`XiaomiMiMo/MiMo-Code`，移植基线 v0.1.16 → `main`（2026-12-13）
- 下游接缝对象：`@deepseek-ai/dsh-compaction`（CompactionEngine seam）、`@deepseek-ai/dsh-timeline`
- 评审：三方（lead + linuxdo-hub/mimo-v2.6-flash + elysiver/glm-5.3-flash）

---

## 0. 结论

四句话：

1. **mimo 收缩为「记忆层」**：跨会话记忆、checkpoint 落盘、窗口重建的*内容*是它的价值；*什么时候压缩*不是。
2. **窗口管理接 `dsh-compaction` 后端 seam**，成为组合里正式的 `ctx.compaction`，而不是在原生压缩前抢跑。
3. **任务进度让位给 `dsh-timeline`**：同一件事不留两套账本（timeline 对 `todo_write` 就是这么处置的）。
4. **版本声明写死三段上限**：`engines.dsh: ">=0.2.2-rc.1 <0.4.0-0"`，不再靠 `includePrerelease` 的副作用过关。

0.7.0 落地了第 1、3、4 条里可离线验证的部分；第 2 条是 0.8 的里程碑，原因见 §5。

---

## 1. 上游最新源码核对

`git diff v0.1.16..main -- packages/cli/src` 共 162 项变更，与「无限上下文」直接相关的如下。

| 上游文件 | 变化 | 对移植的含义 |
|---|---|---|
| `session/prune.ts` | **未变** | checkpoint 阶梯（`usable() = 0.9 × effective`、`CHECKPOINT_RESERVED = 13000`、窗口相关 18 档默认、`maxAllowed` 的 clamp 顺序）仍然成立，本插件的 `lib/thresholds.js` + `resolveThresholds()` 无需重做 |
| `session/compaction.ts` | **+385 行** | 新增 `experimental.session.compacting` 插件触发点：插件可注入 context 或直接替换压缩提示词；另加 `experimental.chat.messages.transform`、prefix-snapshot 冻结、以及「无法自动摘要」时的降级指引（让模型用 `history` 工具的 `operation="around"` 自查） |
| `session/checkpoint.ts` | ±1 行 | writer 契约稳定 |
| `session/classify.ts` / `processor.ts` / `message-v2.ts` | +60 / +129 / +64 | 失败分类与流处理演进，属宿主行为，不影响移植语义 |
| `session/reminder.ts`、`session/skill-reminder.ts` | 新增 | 上游也把「提醒」做成独立模块——提醒应当去重、可关闭 |
| `memory/search-text.ts`、`memory/migration.ts` | 新增 | 记忆检索与迁移；`mimo_memory_search` / `mimo_history_search` 应对齐其检索口径 |

**最关键的一条**：上游在 v0.1.16 之后把扩展能力挂到了**压缩路径内部**（`plugin.trigger("experimental.session.compacting", ...)`），而不是允许插件在窗口外替换历史。这与 DSH 0.3 的 `CompactionEngine` seam 是同一个设计判断：**压缩是宿主拥有的路径，扩展点在其内部**。

结论：本插件当前「在 `agent/pre-step` 自己算压力、抢在原生压缩之前替换 surface」的做法，与上游演化方向相反。

---

## 2. 三方评审摘要

### glm（elysiver/glm-5.3-flash）

- **裁决 A**。理由：`lib/compaction.js` 注释自认「镜像 `dsh-compaction-basic@0.2.2` 的事务逻辑」——**不接 seam 却复制其内部**是最坏的耦合，0.3 一改就静默漂移。
- 工具面 **10 → 4**：`mimo_memory_search` / `mimo_memory_read` / `mimo_memory_write` / `mimo_history_search`；其余下沉命令。
- `mimo_task_progress`：**默认关 + 标 deprecated，留一版**（直接删会孤儿化已有进度文件）。
- `engines.dsh: ^0.3.0-rc.1`，并同步抬 peer。
- 风险：rc 期 seam 契约变动；后端成为压缩单点 → `compactIfNeeded` 必须 fail-open。

### mimo（opencode-go/mimo-v2.6-flash）

> 首次派发走 `linuxdo-hub/mimo-v2.6-flash`，该路由上的评审跑了 50 分钟无输出、会话停在无 assistant 消息的状态，已终止并改用 `opencode-go/mimo-v2.6-flash` 重跑。

- **同意 A**：记忆层 + compaction 后端是正确的分层，不需要替代方案。它独立复核了 §1 的论证（上游把扩展点挂进压缩路径内部，而 `lib/compaction.js` 自认镜像 `compaction-basic@0.2.2` 事务逻辑）。
- **最易错的一步**：`compactIfNeeded` 的 fail-open 与 markers 配对。后端一加载就是压缩单点，一次抛错或 `compaction/start`/`end` 未闭合即整会话上下文事故。
- **该改的是 `engines.dsh`**：0.7.0 保留 `>=0.2.2-rc.1` 合理，但 0.8 后端直接依赖 `compactCheckpointSource`、`toolPairingBalanced*` 等 seam 符号，**必须收紧为 `^0.3.0-rc.1`** 并同步抬 6 个 peer（采纳 glm 意见）。工具面留 5 个合适；`mimo_task_progress` 0.8 移除时要连带清掉 schema 残留。
- **补充的坑**：记忆按 cwd 键控 + 同 workspace 多会话无锁写。接管后端后压缩进入热路径、触发更频繁，两会话并发写 `checkpoint.md`/`MEMORY.md` 会互相覆盖，**rebuild dump 读到半写文件就产出损坏摘要**——0.8 必须与 seam 一起落地 session 键控 + 单写者锁，否则后端把「写记忆」变成竞态放大器。

### lead（本仓库）

同意 A 的方向，但主张**分两步**：0.7.0 先做可离线验证的收敛，0.8 再上后端。理由见 §5。

分歧点记录：

| 议题 | glm | lead | 0.7.0 采用 |
|---|---|---|---|
| `engines.dsh` | `^0.3.0-rc.1`（只留 0.3+） | `>=0.2.2-rc.1 <0.4.0-0`（保留 0.2.2 兼容） | lead：0.7.0 尚未上 seam，砍掉 0.2 支持没有收益；0.8 上后端时再收紧 |
| 工具面 | 4 个 | 5 个（保留 `mimo_context_status` 便于诊断） | lead：诊断工具的价值高于 1 个 schema 的成本（mimo 亦认可 5 个） |
| `mimo_checkpoint` 等 | 下沉命令 | 下沉命令 + `exposeAdminTools` 开关 | lead：给依赖旧工具面的用户留逃生门 |

---

## 3. 职责边界（三层）

| 层 | 谁负责 | 明确不负责 |
|---|---|---|
| **窗口压缩** | `ctx.compaction`（0.8 起由 mimo 后端实现，之前是 `dsh-compaction-basic`） | 插件不得在 `agent/pre-step` 自行替换 surface |
| **任务跟踪 / 进度 / 报告** | `@deepseek-ai/dsh-timeline` | mimo 不再维护第二套任务账本 |
| **记忆** | mimo：`checkpoint.md`（11 段）、`MEMORY.md`（项目/全局）、`notes.md`、rebuild dump | 不决定压缩时机；不抢 timeline 的任务树 |
| **诊断** | mimo：`mimo_context_status`、`/mimo-status` | — |

一句话：**mimo 提供「压缩之后记住什么」的答案，不提供「什么时候压缩」的答案。**

---

## 4. seam 契约映射（0.8 实施依据）

`@deepseek-ai/dsh-compaction` 的 `CompactionEngine` 要求实现三个操作：

| seam 操作 | 触发者 | mimo 侧实现 |
|---|---|---|
| `compactIfNeeded(agent, trigger, signal)` | 自动：`'pressure'` / `'context-overflow'` | 复用现有 checkpoint 阶梯判断；**产物必须是摘要节点语义**（seam 规定表层只变更一次，替换成一条 `user/message`），不是 dump |
| `compactNow(agent, signal, sourceCommandId?)` | 用户 `/compact` | 普通摘要；返回 `CompactionResult` |
| `compactRegion(start, end, agent, signal?)` | 调用方给定范围 | **这才是 rebuild/dump 的正确落点**：显式范围、显式调用 |

必须遵守的五条硬约束：

1. 写入 `compaction/start` → 摘要 → 恰好一次 `compaction/end`；闭合失败留下的未配对 start 是有意的 busy 信号。
2. 替换消息必须用 `compactCheckpointSource` 携带该次 `CompactionId`，客户端才能识别压缩历史。
3. 范围两端用 `toolPairingBalancedBefore` / `toolPairingBalancedAfter` 校验，禁止切断 tool call/result 配对。
4. 测量统一走 `ctx.tokenMeter`，**不再自算**（现状自算与宿主差约 10k token，接管 seam 后会造成阈值漂移）。
5. `compactIfNeeded` 必须 try/catch **fail-open**：异常时记日志并返回 `null`，让宿主保持原状——后端是压缩单点，一次抛错就是整会话上下文事故。

**dump ≠ compaction**：seam 要求「压缩后像摘要一直存在那样继续」。所以 rebuild 只能映射到 `compactRegion` 或留在 seam 外做手动命令，**不能拿它响应 pressure**，否则 UI 的压缩标识和回放语义会说谎。

---

## 5. 为什么 0.7.0 不直接上后端

四个理由，按权重：

1. **接管即顶替**：加载后端就成为 `ctx.compaction`，顶掉 `dsh-compaction-basic`。写错不是「功能少一点」，是上下文丢失。
2. **契约必须 live 验证**：markers 配对、durable lock、`ManualCompactionError` 的 busy/cancelled/changed/summary/commit/persistence 六类失败、range 平衡——只能在真实组合里跑出来。
3. **本会话无法重载插件**：插件已在运行宿主里加载，改完无法 e2e 验证，只能离线单测。
4. **上游还在动**：`compaction.ts` 在 v0.1.16 之后改了 385 行，seam 的语义锚点应以上游下一次稳定为准。

因此 0.7.0 只做**不需要 live 验证**的部分；0.8 的验收标准写死为：组合级 e2e（pressure 触发 + `/compact` + overflow 三条路径）+ 与 `dsh-compaction-basic` 的 A/B 对比（token 曲线、摘要质量、失败率）。

---

## 6. 0.7.0 已实施

| 项 | 变更 |
|---|---|
| 版本声明 | 新增 `engines.dsh: ">=0.2.2-rc.1 <0.4.0-0"`（三段上限，避开 `<0.3` → `<0.3.0-0` 的 X-range 陷阱）；6 个 dsh peer 同步为同一条 range |
| 工具面 | 默认 10 → **5**：`mimo_context_status`、`mimo_memory_read/write/search`、`mimo_history_search` |
| 运维工具 | `mimo_checkpoint` / `mimo_rebuild` / `mimo_dream` / `mimo_distill` 移出默认工具面，由 `exposeAdminTools: true` 恢复；`/mimo-*` 命令不受影响 |
| 任务进度 | `mimo_task_progress` 默认关闭（`taskProgress: false`），标记 deprecated，0.8 移除；已有 `tasks/<id>/progress.md` 保持可读 |
| 日志 | 挂载日志改为输出**实际**注册的工具名，不再是硬编码清单 |
| 测试 | 12 → 14 条：新增默认工具面断言、`engines.dsh` 三段式断言 |

---

## 7. 风险与回滚

| 风险 | 触发条件 | 处置 |
|---|---|---|
| 依赖 `mimo_checkpoint` 等工具的既有提示词失效 | 升级到 0.7.0 | 设 `exposeAdminTools: true` 恢复旧工具面 |
| 未启用 timeline 的部署失去任务进度记录 | `taskProgress` 默认关 | 设 `taskProgress: true` 恢复 |
| 抢跑竞态仍在（0.7.0 未上 seam） | 原生压缩触发线调整 | 已知限制；0.8 用 seam 消除，期间 `fallbackCompaction` 保持兜底 |
| 记忆按 cwd 键控，换 workspace/worktree 后断档 | 切目录 | 待办：改为 session 键控 + 显式迁移命令 |
| 同 workspace 多会话并发写 checkpoint/MEMORY.md 无锁 | 并发；**接管后端后压缩进热路径，触发更频繁** | **0.8 阻塞项**：与 seam 一起落地 session 键控 + 单写者锁，否则 rebuild dump 可能读到半写文件产出损坏摘要 |

回滚：0.7.0 未改动压缩控制流，降级到 0.6.2 不会丢失任何已写入的记忆文件；仅工具面与版本声明变化。