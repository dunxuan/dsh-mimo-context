# 无限上下文：MiMo Code → DSH 的机制映射

这份文档回答一个问题：**MiMo Code 的「无限上下文」到底是怎么工作的，它在 DSH 上靠哪些架构模块落地，本插件对应实现了什么。**

- 上游：`XiaomiMiMo/MiMo-Code`（移植基线 v0.1.16 → `main`，2026-12-13 核对）
- 下游：DeepSeek Harness 0.3.0-rc.1
- 本插件：`dsh-mimo-context` 0.12.0

---

## 1. 机制本身：三个动作，不是一个功能

MiMo 的「无限上下文」不是「压缩」这一个动作，而是三个动作组成的闭环：

```
① 越线写记忆   会话增长到阶梯点 → writer 把前缀写成结构化检查点（不删历史）
② 边界插入     真正吃紧时 → 把窗口「起点」推到该检查点，尾部原样保留
③ 按需重建     需要时 → 用检查点渲染一份 dump，作为新的上下文起点
```

关键不变量：**下一次请求的表示由 store 推导，而不是由「历史被裁剪成什么样」决定。** 这是它和「压缩摘要」的根本差别——摘要是把历史弄短，边界插入是把起点挪到记忆上。

---

## 2. DSH 有哪些模块接得住

| MiMo 需要什么 | DSH 提供的模块 | 形态 |
|---|---|---|
| 会话事件日志（append-only，可回放） | `@deepseek-ai/dsh-session` 的 `Session` / `surface` | 事件日志 + 表层视图 |
| 表层改写（把某段换成一条） | `surfaceOp: { op:'replace', startSeq, endSeq }` | 事件级原语 |
| 影子定价（替换后如何记账） | `compaction/prune` / `compaction/summary` 事件 | 计量协议 |
| 压缩生命周期与锁 | `compaction/start` → `summary` → `end` + `CompactionEngine` seam | 事务 |
| token 计量 | `ctx.tokenMeter.measure / estimateMessage` | 单例服务 |
| 工具配对守卫 | `toolPairingBalancedBefore/After` | 导出函数 |
| 检查点落盘时机 | `agent/pre-step`（含 pre-step 瀑布） | 插件钩子 |
| 请求溢出恢复 | `agent/request-error` | 插件钩子 |
| 子代理作用域 | `agent.session.id` + `agentPresets.serviceFor` | 分级作用域 |
| 服务替换（可选） | `CompactionEngine` 后端 / 运行时热装 | 两种接管方式 |

DSH 没有提供的：记忆文件、检查点模板、writer 提示词、dump 渲染。**这些正是插件要补的部分。**

---

## 3. 逐项映射到实现

| MiMo 机制（上游位置） | DSH 模块 | 本插件实现 | 状态 |
|---|---|---|---|
| 阶梯阈值 `defaultThresholdsFor` / `checkpointReserved` / clamp（`prune.ts`） | `agent/pre-step` + `tokenMeter` | `lib/thresholds.js` + `resolveCheckpointLadder` | ✅ |
| writer 覆盖边界 `computeBoundary`（10K–20K 尾、≥5 条文本消息） | 表层消息 + tokenMeter | `computeWriterWatermark` | ✅ |
| watermark 只在成功后推进 | `Store.meta` | `writeCheckpoint` 成功路径 | ✅ |
| 11 段检查点 / MEMORY 4 段 / NOTES 模板 | 无（插件自有） | `lib/storage.js` 逐字采用 | ✅ |
| writer 提示词（§1 block quote、exact-form、§4 不得发明） | `ctx.llm.stream` | `lib/prompts.js` | ✅ |
| writer 复用前缀缓存 | 请求头工具表 + 复现前缀 | 0.12.0：带 `tools` 发前缀，工具调用则去表重试 | ✅ |
| 重建 `renderRebuildContext` | 无（插件自有） | `lib/rebuild-context.js` | ✅ |
| **边界插入 `insertRebuildBoundary`** | `surfaceOp replace` + `compaction/prune` + 三件套事务 | `lib/boundary.js` + `lib/boundary-insert.js` | ✅ |
| 压缩内容接管（把摘要换成 dump） | `CompactionEngine.summarize` 钩子 | `lib/engine.js`（挂载式）+ `lib/hot-swap.js`（热装式） | ✅ |
| per-actor 压缩 | `agent.session.id` 作用域 | `perActor` 开关 | ✅ |
| dream / distill（记忆整合、技能沉淀） | 无（插件自有） | `lib/memory.js` | ✅ |
| 记忆检索（FTS5 / 关键词回退） | `ctx.sessionQuery`（历史）+ 自有索引 | `lib/memory.js` + `lib/tools.js` | ✅ |

---

## 4. 为什么边界插入要走真事务

两条路都验证过：

- **pruner 同构（影子定价 + 原地 1:1）**：不持锁，最安全；但 `shadowedRange/shadowedSeqs` 只存在于 `compaction/summary`，没有它，表层会「无声变短」，回放断账、UI 无记录。
- **完整事务（`start → summary → replace → end`）**：有记录、可关联、可回放；代价是持锁。

选后者，依据是源码对照：官方 `compactSurfaceRegion` 在 `start` 与 `end` 之间 `await` 一次模型调用，**锁窗口是秒级**；本插件的 dump 在进入事务前已渲染，事务内全是同步 append，**锁窗口是微秒级**。因此「崩溃留下未配对 start」的概率比官方后端低几个数量级，而插件还额外提供了 `healStaleBoundary()`——只关闭自己开的、且不属于当前 turn 的括号。

---

## 4.5 覆盖不变量（两位评审唯一的共识风险，已列为硬条件）

`Store.meta.lastCheckpointSeq` 记的是 **保留尾的第一个节点**，所以检查点覆盖的是 **严格早于它** 的内容。

由此得到唯一一条不能破的条件：

```
边界插入的区间必须满足   endSeq < lastCheckpointSeq
```

违反它 = 把检查点**没有收录**的内容当作已被记忆，属于静默丢失，而边界不可逆。落地方式：

1. 规划器只把 `seq < watermark` 的节点纳入区间（`planBoundary`）
2. 事务前再断言一次 `plan.endSeq >= watermark` 就整条放弃（`insertBoundary`）
3. 红/绿测试：`the watermark node itself is never replaced` —— 断言 watermark 节点本身永远留在表层

**这条曾经是错的**：初版用 `seq <= watermark` 规划，会把「保留尾的第一个节点」也替换掉，恰好丢一条消息。两位评审在结项时各自独立指出「水位只保证写过、不保证覆盖」，核对源码后确认是 off-by-one，已修正并补了回归测试。

---
## 5. 验证状态（必须如实标注）

| 层级 | 手段 | 结果 |
|---|---|---|
| 纯逻辑 | 57 条 `node --test`（规划器、收缩、事务形状、守卫、自愈、配置） | 全绿 |
| 模块可加载 | `node --check`（20 个 lib 模块） | 通过 |
| 打包 | `npm pack --dry-run` | 31 files |
| **真实会话** | pressure / `/compact` / overflow 三条路径 | **未验证** |

最后一行是这份文档唯一诚实的空白：插件在运行中的宿主里加载，改完不能重载，所以端到端必须重启后跑一次。三个观测量在 `/mimo-status` 里：`boundaryInserts`（边界插入次数）、`engineFallbacks`（压缩内容接管回退次数）、`hot:on/off`（热装是否在位）。

---

## 6. 三方共识与保留

| 议题 | 结论 |
|---|---|
| 是否算移植 | 机制层面成立：三个动作都在，且不变量（起点由 store 推导）由边界插入实现；**但只有重启跑过才算证实** |
| 接管方式 | 挂载后端（架构正）与运行时热装（零配置）并存，`hotSwap` 默认开 |
| 边界插入形态 | 完整事务，不采用 pruner 两件套（理由见 §4） |
| 版本策略 | 停在 0.x（维护者要求），当前 0.12.0 |

---

## 6.5 两位独立评审的结项陈述

**mimo（opencode-go/mimo-v2.6-flash）**：

> 机制成立到「压缩那一刻的内容由检查点推导、pressure 与 overflow 两条路径都产出 dump」——请求表示层与 MiMo 等价，但完整成立以 watermark 覆盖不变量和遗留锁恢复落地为准。最该写进文档的风险：watermark 只保证「上次写过」、不保证覆盖被替换区间，违反时中段事实静默丢失——这是唯一会直接击穿「无限上下文」承诺的失效模式。只做一件事：跑通并留存一条真实组合的端到端轨迹。

**review3（opencode-go/deepseek-v4.1-flash）**：

> 成立但只在「边界时刻」：DSH 侧等价于 insertRebuildBoundary 的一次性起点推进 + 压缩事务，越线后窗口从检查点重算，非越线步仍由宿主 surface 主导，所以是「上限被移除」，不是「表示持续由 store 派生」。最该写的风险同样是覆盖率未证明。只做一件事：把覆盖率做成可断言的硬条件，并为「不覆盖时必须回退」补一条红/绿测试。

两者的分歧在措辞，不在事实：**能否说「表示持续由 store 派生」取决于你怎么定义那一刻。** 本插件的立场是：边界之后，窗口确实从检查点重算；边界之间，宿主的 surface 仍然主导。这是 DSH 现有钩子能给到的最大程度。

---
## 7. 已知边界

- **保留几何可能打架**：边界插入后，宿主后端仍按自己的 `retainRatio` 选尾；两套几何在同一会话里出现时，下一次压缩可能选到已被推过的区域（现状靠 `assertStable` / 事务前自查退让，不会写坏，但会空转一次）。
- **子代理默认不参与**：`perActor` 默认 false，避免给短命子会话写检查点的净开销。
- **热装是运行时补丁**：宿主若改为在构造时缓存 `this.summarize`，热装会静默失效——`verifyEngine()` 每步复查并在 `/mimo-engine status` 显示 `hot:off`。
- **writer 仍是单次调用**：没有移植 fork 子代理去原地编辑文件；`writerBackend: auto|subagent` 提供等价的隔离执行器，但写入始终由插件加锁完成。
