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

> **三方状态**：两位独立评审（elysiver/glm-5.3-flash、opencode-go/mimo-v2.6-flash）各自从一手源码重新推导后，与本文档方向一致；两轮交叉复核后已在「该收缩为记忆层」「0.8 接管 seam」「dump 可作 pressure 产物（有条件）」「必须挂进 compaction 隔离组」四点达成一致，剩余分歧仅工具面 4 vs 5（0.7.0 按 5 落地）。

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

### 第二轮：独立调研（两位模型各自从一手源码重新推导，未给选项）

两位评审被要求先读上游 + DSH 包源码、**最后**才看本文档，各自独立给出判断。结论与本文档方向一致，但各自发现了本文档没写的东西：

| 发现 | 出处 | 已核实 |
|---|---|---|
| 插件 `lib/compaction.js:48` 手抄了 basic 的默认阈值 `min(W×0.8, W−output−65536)`，`:53` 还有 `W×0.75` 兜底；宿主改参即漂移 | glm2 | ✅ 属实 |
| 插件 `index.js` 的 `ctx.on('agent/pre-step', onPreStep)` **没有 `prepend`**，抢跑靠阈值而非监听顺序（`docs/MIMO-FIDELITY.md` 里「均 prepend」的说法已过时） | glm2 | ✅ 属实 |
| 单步同时跨过两条线时，原生先摘要、插件再整体替换，白付一次摘要调用 | glm2 | ✅ 逻辑成立 |
| 要接管 seam，**必须把插件挂进 preset 的 compaction 隔离组**（`isolate: { compaction: true }`），否则根级 `ctx.compaction` 与组内实例并存，`/compact` 仍走原生、两引擎互抢锁 | mimo2 | ✅ 用户 preset 里确有该 group |
| 阈值公式应直接 import `dsh-compaction-basic` 的 `resolveConfig` / `resolveCompactSpec`，不要手抄 | mimo2 | ✅ 可离线单测 |
| 本文档 §4 原写「测量自算」不准确：插件已用 `ctx.tokenMeter.measure`，真正自算的是**阈值公式** | mimo2 | ✅ 已按此修正 §4 |
| 进程崩在 `compaction/start` 与 `end` 之间会留下未配对 start，`assertCompactionInactive` 把它当全局锁 → 该会话压缩入口持续 busy 直到新的 `session/end-seed` | mimo2 | ✅ 接管后进热路径，风险放大 |

**第二轮交叉复核（两位评审互看对方结论后）**：

| 争点 | 结论 | 依据 |
|---|---|---|
| 能否 `import` basic 的 `resolveConfig` / `resolveCompactSpec` | **不能**（实际产物只有 `lib/`，`./src/*` 在 exports 里但源码目录不随 tarball 分发；实测本机 `src/` 存在仅因安装方式特殊） | 以已发布产物为准；替代方案见下 |
| 替代做法 | **继承 `BasicCompactionEngine`**，`super()` 后直接读 `this.config`（已解析的阈值/保留策略），零手抄、零深导入；`summarize()` 是公开成员可覆盖 | `lib/index.js` 的类成员表 |
| 根级 `ctx.get('compaction')` 能否读到隔离组里的引擎 | **不能**。官方给的是 `ctx.agentPresets.serviceFor(agent, 'compaction')` | `dsh-agent-preset-registry/src/index.ts:376`、`mount.ts:98`；`docs/subsystems/core.zh.md:645` |
| 「单步跨双阈值会白付一次摘要」 | **不成立**。原生压完保留的 tail 已低于 rebuild 线，真实代价是**抢占**（有损摘要顶掉重建），不是重复付费 | 评审自查更正 |
| `W×0.75` 兜底 | 第三处手抄，纳入同源化清单 | `lib/compaction.js:53` |

**一条被驳回的说法**（记录在此以免后续误传）：有评审认为 `compaction/end.error` 在 0.3 已改为 `errorChain(error)` 对象、插件写字符串属于类型漂移。核实：`dsh-compaction/src/types.ts` 中该字段类型就是 `string`，`dsh-llm/error.ts` 的 `errorChain(value): string` 返回的也是字符串。真实差异只是 **cause 链**——`dsh-compaction-basic` 用 `errorChain()` 保留 cause，插件用 `String(e.message)` 会丢。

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
4. 测量统一走 `ctx.tokenMeter`（插件**已经**这么做），真正要改的是**阈值公式**：`lib/compaction.js:48` 手抄了 basic 的 `min(W×0.8, W−output−65536)`，应改为 import `dsh-compaction-basic` 的 `resolveConfig` / `resolveCompactSpec` 并加「逐位一致」单测。
5. `compactIfNeeded` 必须 try/catch **fail-open**：异常时记日志并返回 `null`，让宿主保持原状——后端是压缩单点，一次抛错就是整会话上下文事故。

**dump 能不能响应 pressure？** 本文档初稿说「不能」，第二轮评审提出反对并说服了我：

- seam 的类型只要求 `summary: ContentBlock[]` 与诚实的 `shadowedSeqs`，**没有禁止 dump 作为内容**；rebuild-first 本来就是 MiMo 的 pressure 策略。
- 所以 **dump 可以作为 pressure 产物**，但有三个条件：① `shadowedSeqs` / `shadowedRange` 必须如实反映被遮蔽的真实范围；② 替换消息仍用 `compactCheckpointSource` 携带 `CompactionId`；③ 面向用户的文案不能说成「摘要」——它是「重建」，UI 语义要能区分。
- 仍然成立的那半句：**不要用 dump 去伪装成一次「摘要压缩」**（例如把 dump 塞进 `compaction/summary` 却声称是模型摘要）。

---

## 5. 为什么 0.7.0 不直接上后端

四个理由，按权重：

1. **接管即顶替**：加载后端就成为 `ctx.compaction`，顶掉 `dsh-compaction-basic`。写错不是「功能少一点」，是上下文丢失。
2. **契约必须 live 验证**：markers 配对、durable lock、`ManualCompactionError` 的 busy/cancelled/changed/summary/commit/persistence 六类失败、range 平衡——只能在真实组合里跑出来。
3. **本会话无法重载插件**：插件已在运行宿主里加载，改完无法 e2e 验证，只能离线单测。
4. **上游还在动**：`compaction.ts` 在 v0.1.16 之后改了 385 行，seam 的语义锚点应以上游下一次稳定为准。

因此 0.7.0 只做**不需要 live 验证**的部分；0.8 的验收标准写死为：组合级 e2e（pressure 触发 + `/compact` + overflow 三条路径）+ 与 `dsh-compaction-basic` 的 A/B 对比（token 曲线、摘要质量、失败率）。

---

## 5.5 三方商定的实施路径（0.8）

按风险从低到高，每一步都写清验证方式。**顺序是评审互相修正后的结果**：原先把「删自算触发线」放第一步，被指出在接管前删除会让 pressure 直接落到有损摘要、过渡期失去 rebuild-first，故后移到接管同批。

| 步 | 做什么 | 验证 |
|---|---|---|
| 0 | **可见性验证**：确认 `ctx.agentPresets.serviceFor(agent, 'compaction')` 能拿到隔离组内的引擎实例（3 行探针，写临时命令） | 真实组合，一次性 |
| 1 | **同源化阈值**：继承 `BasicCompactionEngine` 后读 `this.config`，替换 `lib/compaction.js:48`（`min(W×0.8, W−output−65536`）、`:53`（`W×0.75`）两处手抄；补「逐位一致」单测 | 离线单测 |
| 2 | **补失败语义**：`String(e.message)` 改为 `errorChain(e)`（`dsh-llm/error.ts:178`，返回 string 但保留 cause 链）；失败补偿路径补 pruner 与 `compaction/summary-error` waterfall | 离线单测 + 注入异常 |
| 3 | **接管 seam**：`class MimoCompactionEngine extends BasicCompactionEngine`，覆盖 `compactIfNeeded`（rebuild-first）/ `compactNow`（MiMo 摘要）/ `compactRegion`（显式 dump），整函数 fail-open 返回 `null`；**挂进 preset 的 `isolate: { compaction: true }` 组顶替 basic** | 组合级 e2e：pressure、`/compact`、overflow 重试、模型切换四路径 + 与 basic 的 A/B |
| 4 | **撤 pre-step 决策**：接管生效后，`index.js` 的 `onPreStep` 只留 `fireCheckpoints`（阶梯仍是纯函数，补单测），撤掉 rebuild 决策与 prepend 的 `request-error` | 离线单测 + 组合回归 |
| 5 | **记忆并发安全**：`checkpoint.md`/`MEMORY.md` 写盘改 session 键控 + 单写者锁 | 两会话并发写测试 |

阻塞项（不满足不进 3）：第 0 步可见性、第 5 步并发锁。理由：崩溃遗留的未配对 `compaction/start` 会被 `assertCompactionInactive` 当作全局锁，接管后压缩进热路径，一次崩溃即该会话所有压缩入口持续 busy。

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