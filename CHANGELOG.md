# Changelog

本文件记录 `dsh-mimo-context` 的对外变更。更早的版本细节见 git 历史与 tag。

## 0.12.5

### Fixed

- **writer 输入对齐（MiMo `checkpoint-align`）**：预算裁剪后的起点回退到最近的 user 消息，writer 不再从回合中间开始；回退受 25% 预算 slack 约束，绝不会把刚应用的预算撑爆。
- **覆盖保护（覆盖空洞修复）**：当输入裁剪会切掉「上次检查点尚未覆盖」的材料时，从锚点 `lastCheckpointSeq` 重新裁剪（此情况下牺牲前缀缓存），保证没有任何一段对话永远进不了检查点。
- **校验-反思重试（MiMo `checkpoint-retry`）**：direct writer 的输出结构校验失败时，把违规清单反馈进指令重跑一次；不再一次结构失误就消耗掉整档阈值。
- **writer 子会话自触发防护（MiMo `servesCheckpoint`）**：插件派生的 writer 子会话不再运行自己的检查点阶梯（`perActor` + 非 `mainOnly` 配置下会自触发）。
- **writer 超时可观测**：`awaitWriterBounded` 超时现在写 `logger.warn`，不再静默返回 timeout。
- **引擎收缩-再服务**：引擎路径的 rebuild dump 超过被遮蔽区时，先缩放非 checkpoint caps 重渲染（≤2 次，checkpoint § 永不缩放）再回退有损摘要——与边界路径同一策略，此前引擎路径一次超限就直接回退。
- **后端摘要失败的合成兜底（MiMo `buildOverflowSummaryFallback`）**：引擎摘要与后端 LLM 摘要都失败时，返回固定的历史指针摘要（`mimo_history_search` + 检查点文件路径），压缩不再因摘要器故障整体失败、窗口不再卡死；signal 中止仍照常抛出。
- **回退压缩收缩巨型工具结果（MiMo `shrinkLargeToolResults`）**：fallback compaction 的输入中超 8K token 的 tool result 替换为占位文本（提示重跑工具），单个巨型输出不再撑爆摘要调用。
- **`engines.dsh` 收紧为 `^0.3.0-rc.1`**：插件已依赖 0.3 线 seam（`agentPresets.serviceFor`、`agents.list`、`effect`），peer 的 `dsh-compaction-basic` 也要求 `>=0.3.0-rc.1`；范围声明与实际能力一致（0.4 起被拒）。

### Added

- `test/writer-hardening.test.mjs`：8 条新测试——对齐行为、slack 边界、工具结果收缩为**真跑**（从宿主耦合源码中抽取纯函数实例化）；覆盖保护、校验重试、子会话防护、超时日志、引擎收缩为源码断言。全量 **70 用例**。

### Notes

- 评审（review4 / mimo3）清单中**未采纳**的两项及理由：① MiMo `buildTail` 的尾部工具结果收缩——本插件的 rebuild dump 用 `replaceAll` 只保留 dump、不保留真实尾部消息，不存在可被巨型工具结果撑住的保留尾；② `.prev` 多代保留 + 索引渲染——低收益，维持单代（已有 `.prev` 备份与 CAS），留待后续。
## 0.12.4

### Fixed

- **0.12.3 仍挂载失败（`tool "undefined" must declare output`）**：`mimo_task_progress` 的「默认关闭」写成了 `register({ ...(taskProgress ? {...} : {}) })`——关闭时传给 `tools.register()` 的是一个空对象，宿主立刻拒绝整行。改为真正的 `if (runtime.config.taskProgress) { register({...}) }`，关闭时**不调用** register。

### Added

- `test/load-smoke.test.mjs` 升级：给桩 ctx 提供**会校验的** `tools` / `commands` 服务（无名、无 output、无 execute 的注册直接失败），`apply()` 必须注册出正好 5 个模型工具与全部命令。0.12.3 的失败在这一步就会暴露。

## 0.12.3

### Fixed

- **0.12.2 在真实宿主里挂载失败（`failed`: `createRebuildSummarizer is not defined`）**：`index.js` 里 0.9–0.12 新增的调用全部缺少对应的 `import`——用字符串锚点做替换时锚点不匹配而静默未生效，`node --check` 只验语法、离线测试也只测纯函数，所以 CI 与模拟全绿而插件根本没加载。补回 7 条 import：`dshHome` / `inspectPresets`、`hasOpenCompaction` / `planBoundary`、`healStaleBoundary` / `insertBoundary`、`createRebuildSummarizer`、`hasEngine` / `installEngine` / `uninstallEngine` / `verifyEngine`、`compactCheckpointSource` / `toolPairingBalancedBefore` / `toolPairingBalancedAfter`。

### Added

- `test/load-smoke.test.mjs`：**真正的加载冒烟测试**——把包复制到临时目录，用桩 `node_modules` 提供 `@deepseek-ai/{dsh-llm,dsh-compaction,dsh-session,dsh-compaction-basic}`，`import` 入口并调用 `apply(ctx)`，断言三个钩子注册成功。这一条本可以在发布前抓住上述失败。

## 0.12.2

### Added

- `test/e2e-sim.test.mjs`：**离线端到端模拟**——真实 `Store`（临时目录）+ 真实规划器 + 真实事务，对着记录 append 的假 Session 跑完整边界路径，断言 `surfaceOp replace(1,3)`、dump 落在替换节点、尾部未被动、且区间不含 watermark 节点。这是「不重启能证明的最大范围」。
- [`docs/LOCAL-TESTING.md`](docs/LOCAL-TESTING.md)：两层验证指南（离线 / 重启后真实会话）、四个观测量的判读表、故障对照表与两行回滚。

## 0.12.1

### Fixed

- **覆盖不变量 off-by-one**：`lastCheckpointSeq` 是保留尾的第一个节点，检查点覆盖的是**严格早于**它的内容；规划器原用 `seq <= watermark`，会把该节点一并替换——恰好静默丢一条消息。改为 `seq < watermark`，事务前断言同步改 `>=`，并补回归测试 `the watermark node itself is never replaced`。

### Added

- [`docs/INFINITE-CONTEXT.md`](docs/INFINITE-CONTEXT.md)：MiMo 无限上下文 → DSH 架构模块 → 本插件实现的完整映射，含覆盖不变量的推导、边界插入为何用真事务的源码依据、两位独立评审的结项陈述与验证状态（明确标注端到端未验证）。

## 0.12.0

### Added

- **writer 前缀缓存复用**：direct writer 现在把会话自己的工具表（`session.requestHeader().tools`）连同复现的前缀一起发给模型，使这次调用成为最后一次请求的**真实前缀**，提供商可直接命中前缀缓存；此前不发工具表，等于每次 checkpoint 都是一次冷调用。若模型无视指令仍发起工具调用，自动去掉工具表重试一次（文本 writer 无法执行工具）。
- **per-actor 分流（`perActor`，默认 false）**：子代理不再一律跳过。开启后每个子代理按自己的 session 作用域维护检查点与边界插入——作用域以 session id 为键，父与子永不混用；`mainOnly: true` 仍可整体关闭。

## 0.11.1

### Fixed

- **事务前自查取代官方的 `assertStable`**：dump 在事务外生成，进入 `compaction/start` 前比对一次 surface 快照，跨度变了就整条放弃——不把「为旧表层准备的摘要」提交到新表层。
- **覆盖度前置断言**：`plan.endSeq > watermark` 直接放弃（规划器本已保证，这里是显式不变量）。
- **闭合失败不再静默**：`compaction/end` 写入失败时同 turn 重试一次，仍失败则抛出并把未配对 `start` 的后果记进日志——不吞成一次成功。
- **陈旧括号自愈**：`healStaleBoundary()` 只关闭**本插件自己开的**（`compactionId` 以 `mimo-` 开头）且不属于当前 turn 的未配对 `start`。官方语义里只有新的 `session/end-seed` 能清锁，一次崩溃本会永久禁用该会话的压缩，这条路径把它收回来。
- `compaction/end` 的 `error` 改用 `errorChain()`（保留 cause 链），与官方补偿路径一致。

## 0.11.0

### Changed

- **边界插入改为真正的压缩事务**（此前用 pruner 同构的两件套）。理由来自源码对照：`compaction/summary` 是 `shadowedRange` / `shadowedSeqs` 的唯一载体，客户端靠 `compactCheckpointSource` 关联——只做影子定价不做事务，表层会「无声变短」，回放断账。
- **锁窗口是微秒级，不是秒级**：官方后端在 `compaction/start` 与 `end` 之间 `await` 一次模型调用；本实现的所有 append 都是同步的，dump 在进入事务前就已生成。因此「崩溃留下未配对 start」的概率从「一次 LLM 调用的时长」降到「几条同步 append」，这是选择事务语义的安全前提。
- **任何失败路径都闭合括号**：commit 抛错时在 `catch` 里补写 `compaction/end`（带 `error`），不再可能留下悬挂的 start。
- 事务要求开放 turn 编号（`turn`），拿不到就整条跳过——符合 seam 对自动事务的规则（编号事务必须被开放 turn 包住）。

### Fixed

- 移除了 0.10.0 中「逐节点原地收缩」的实现与其测试，改由事务一次性替换整段区间。

## 0.10.0

### Added

- **边界插入（`boundary`，默认开）——MiMo `insertRebuildBoundary` 的等价物**：当没有引擎接管压缩、且压力越过 rebuild 线时，插件在 `agent/pre-step` 主动把窗口起点推到检查点：对区间内每个节点先写 `compaction/prune` 影子定价、再以 `surfaceOp: { op:'replace', startSeq:seq, endSeq:seq }` **原地**回落——与官方 `compaction-tool-result-pruner` 完全同构，不新增/删除节点，因此后续表层位置不变，任何并发压缩的区间稳定性检查仍然成立。
- **无损由构造保证**：区间上界取检查点水位（`lastCheckpointSeq`），水位之后的内容原样保留；因此不存在「既不在检查点、也不在保留尾」的空档。
- **礼让而非竞争**：存在未配对 `compaction/start` 时本轮不动；`planBoundary` 还要求保留尾 ≥ `tailMinTokens`、区间 token > 0、dump 小于被遮蔽区，任一不满足即放弃，交给宿主后端。
- 只收缩 proxy 文本，**不动 tool_use / tool_result / 图片块**，配对关系天然保持；检查点 dump 挂到首个被收缩节点上。
- `boundaryInserts` / `lastBoundaryAt` 写进记忆 meta，`/mimo-status` 可见。
- 关闭：`boundary: false`。

### Notes

- 边界插入采用官方 `compaction-tool-result-pruner` 同构的「影子定价 + 原地 1:1 替换」，因此**不持有压缩锁**：不写 `compaction/start|summary|end`，也就不存在崩溃留下未配对 start、把会话锁死的风险。代价是这次收缩不会以「一次压缩」出现在 UI 的压缩记录里（节点原地变短，位置不变）。
- 若需要 UI 可见的压缩记录，替代实现是完整三件套（start/summary/end + 一次 `user/message` 替换）——评审提出过，但它把「崩溃后会话永久 busy」的风险一并引入，本版本不采用。

### 版本

- 按维护者要求，版本号继续停在 0.x。

## 0.9.1

### Changed

- **无损或不做（`spanDigestTokens`，默认 24000）**：跨度大于原文携带预算时，说明检查点水位覆盖不到的部分无法完整保留——此时直接回退后端摘要，而不是丢事实。小于预算时，整段原文随 dump 一起落地，事实不丢。

### Fixed

- **跨度尾部不再被丢**：写手的 watermark 与被替换跨度由两套策略决定（前者刻意停在尾部之前），只交 dump 会丢掉 `(watermark, 跨度末]` 之间的内容。新增 `renderSpanDigest()`，把这段以原文（按预算截断）附在 dump 之后，再交给 `fitsWithin` 判定；装不下就整体回退后端摘要。
- **覆盖度守卫**：没有任何成功写手（无 watermark）时不再渲染 dump——模板不能顶替真实历史。
- **避免二次包裹**：热装遇到自家引擎（`MimoCompactionEngine`）直接跳过，不再把 dump 逻辑叠一层。
- **失败可见**：热装失败只告警一次，并在 `/mimo-engine status` 里显示 `hot:off`。

## 0.9.0

### Changed

- **装完即接管，不改文件、不重启（`hotSwap`，默认开）**：插件在 `agent/created` 与每次 `agent/pre-step` 上，通过 `agentPresets.serviceFor(agent, 'compaction')` 取到本会话真正在用的压缩服务，给这个**活实例**装一个自有属性 `summarize`——宿主的 `regionDependencies()` 每次都重新取 `this.summarize`，所以自有属性立即生效；阈值、保留、标记对、锁、错误分类全部仍是后端自己的。
- **可逆**：装过的实例记在集合里，插件卸载时 `uninstallEngine()` 把方法还原；`hotSwap: false` 可关闭。
- **幂等且防双包**：`WeakSet` 在同步块内加锁，`verifyEngine()` 用 wrapper 自带的 symbol 验证「装的是不是当前这一个」，HMR 换掉实例后下一次 pre-step 自动重装。
- **存量 agent 也覆盖**：`apply()` 结束时对 `ctx.agents.list()` 全量装一遍，避免插件中途启用时第一步先走一次有损摘要。
- 引擎的逻辑抽成 `createRebuildSummarizer()`，挂载式（`./engine`）与热装式共用一份实现，两条路不会漂移。

### Why not YAML

结构化编辑 YAML 在技术上可行，但**不再需要**：热装让「改文件」这一步消失。`/mimo-engine` 保留为显式管理入口（legacy 预设目录可直接改；声明式预设会给 override 模板），不再是使用前提。

## 0.8.0

### Added

- **MiMo 的「无限上下文」成为 DSH 正式压缩后端**：新增 `dsh-mimo-context/engine` 子路径，`MimoCompactionEngine extends BasicCompactionEngine`，只覆盖 seam 注释里点名的唯一钩子 `summarize()`——触发线、阈值、保留尾部、溢出恢复、`compaction/start|summary|end` 标记对、durable 锁、平衡范围选择、工具结果剪枝、`compaction/summary-error` waterfall 全部继承，不再复制。
- **预缩放守卫**：宿主的「替换必须小于被遮蔽区」校验发生在钩子返回之后，且不可恢复；引擎在返回前用 `fitsWithin()` 自估，不收缩就交回继承的 LLM 摘要器，模型切换与 overflow 路径不再被拖死。
- **`engine` 开关**（默认 `false`）：开启后主插件不再在 `agent/pre-step` 决策 rebuild、也不再 prepend `agent/request-error`，避免两个 surface 抢同一把压缩锁。
- **降级不再无痕**：引擎每次回退到 LLM 摘要都会写 `engineFallbacks`/`lastEngineFallbackReason` 到记忆 meta，`/mimo-status` 直接显示。
- 检查点只取 text block（`textOnlyBlocks`），避免图片被后续定价误算；`summarize` 开头尊重 `signal`。
- 测试 20 → 24 条：fit 守卫边界、text-only、引擎源码契约（含「不得出现 0.8/65536/thresholdRatio」反向断言）、主插件让位断言。

### Fixed

- **`/mimo-engine` 不再假装通用**：DSH 0.3 的宿主已不再读取 `$DSH_HOME/.agent-presets/<id>/`，那是声明式预设之前的约定；该目录只有在插件（例如预设管理器）重新 `register()` 时才继续生效。命令现在会判断本机属于哪种：legacy 目录 → 直接可改；声明式 → 明确说明只能通过覆盖 `@deepseek-ai/dsh-agent-preset` 那一行，并给出模板。避免在别人的机器上「跑了但什么也没改」。

### Deployment

**默认零配置**：安装即按 0.7.0 的行为工作（记忆层 + 检查点 + 重建内容），窗口仍归宿主的压缩后端，不需要改任何 YAML。

要让本包的引擎接管 `ctx.compaction`（完整 MiMo 无限上下文），执行 `/mimo-engine enable`：它把各 preset 里 `@deepseek-ai/dsh-compaction-basic` 那一行换成 `dsh-mimo-context/engine`，原文件备份为 `.bak-engine-<stamp>`；`/mimo-engine disable` 撤销，`/mimo-engine status` 查看，`/mimo-engine verify` 做体检（引擎是否真的挂上、检查点是否可用、水位是否推进、当前压力）。启动时若引擎可用但未挂载，日志会提示这条命令。

接管后主插件自动让位（通过 `agentPresets.serviceFor(agent, 'compaction')` 识别自己的引擎），不再决策 rebuild、不再抢 `agent/request-error`。

## 0.7.0

### Changed

- **工具面 10 → 5**：默认只注册 `mimo_context_status`、`mimo_memory_read`、`mimo_memory_write`、`mimo_memory_search`、`mimo_history_search`。工具 schema 每轮都计入请求，运维动作不该占模型的决定空间。
- **运维工具改为按需开启**：`mimo_checkpoint` / `mimo_rebuild` / `mimo_dream` / `mimo_distill` 默认不再注册，设 `exposeAdminTools: true` 恢复；同样的能力仍可经 `/mimo-checkpoint`、`/mimo-rebuild`、`/mimo-dream`、`/mimo-distill` 使用。
- **`mimo_task_progress` 默认关闭**（`taskProgress: false`），标记 deprecated，计划 0.8 移除：DSH 0.3 起任务树由官方 Timeline 插件负责，不再维护第二套任务账本。已有 `tasks/<id>/progress.md` 保持可读。
- **版本声明显式化**：新增 `engines.dsh: ">=0.2.2-rc.1 <0.4.0-0"`，6 个 `@deepseek-ai/dsh*` peer 同步为同一 range。此前只靠 peer 的 `<0.3.0` 在 `includePrerelease` 下意外放行 0.3.0-rc.1；而两段写法 `<0.3` 会被 semver 改写成 `<0.3.0-0`，反而拒绝所有 0.3 预发布。
- 挂载日志改为输出实际注册的工具名。

### Added

- [`docs/SEAM-MIGRATION.md`](docs/SEAM-MIGRATION.md)：MiMo Code 无限上下文移植到 DSH 0.3 的意见书——上游 v0.1.16→main 源码核对、三方评审、职责边界、`dsh-compaction` 后端 seam 的契约映射与 0.8 验收标准。三方评审由 elysiver/glm-5.3-flash 与 opencode-go/mimo-v2.6-flash 两位独立模型给出（后者一并指出：接管后端后并发写记忆会成为竞态放大器，须与 seam 同批落地 session 键控 + 单写者锁）。
- 测试 12 → 14 条：默认工具面、`engines.dsh` 三段式上限。

## 0.6.2

### Fixed

- **xAI / `xai-oauth` 路由下整轮 400 `[invalid_client_tool_schema]`**（[#1](https://github.com/dunxuan/dsh-mimo-context/issues/1)）。DSH 的 `tools.register()` 把 `definition.parameters` 当原始 JSON Schema 原样存储，不跑 `defineTool()` 的「作者简写 → 对象根」编译器；插件此前直接注册裸属性表（如 `{ focus: { type: 'string' } }`），根上缺 `type: 'object'`。OpenAI 兼容厂商容忍，xAI Responses 在采样前严格校验工具根，于是 `mimo_checkpoint` 被点名、整轮请求作废（修掉第一个还会报下一个）。
  - 新增 `lib/tool-schema.js`：`toParameterSchema()` 编译作者简写为对象根 schema（`required` 收集并剥离、`type: 'json'` 降级为 annotation-only、非法条目丢弃、输入不改写、已对象根的原始 schema 幂等透传不再二次嵌套）；`normalizeToolDefinition()` 供注册包装器使用。
  - `lib/tools.js` 的 `register()` 统一走 `normalizeToolDefinition()`，10 个 `mimo_*` 工具的 `parameters` 现在都是 `{"type":"object","properties":{...}}`。
  - 注册末尾新增 `parameterSchemaViolations()` 兜底：若将来有定义绕过包装器直接 `tools.register()`，插件会在日志里点名报出坏 schema，而不是等换厂商路由时才 400。
  - 新增 `npm test`（12 个用例，纯 Node，不需要宿主）：覆盖上述编译规则、10 个工具真名与 required 列表不漂移、`tools.register()` 只能经包装器调用、坏 schema 检测。
  - README 补充「工具 schema 契约」小节：`parameters` 必须是对象根 JSON Schema。

### Docs

- 新增 [`docs/PUBLISHING.md`](docs/PUBLISHING.md)：发布流程、npmmirror 镜像同步的成因/诊断/修复/验证、发布后检查清单，以及 2026-12-09 镜像滞留 21 天的事件记录。附 pnpm 侧两个坑：`minimumReleaseAge` 对"镜像缺版本"的硬失败语义，和 `lockfile-verified.jsonl` 缓存造成的"重跑就好"假象。
- 新增 `scripts/sync-mirror.mjs`，并挂到 `postpublish` 与 `npm run sync:mirror`：发布后自动催镜像同步，并验证 packument、发布时间戳和 tarball 三者齐备。该目录不进 `files` 白名单，不影响包内容。
- README 安装节补充镜像落后时的报错识别（`ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` / `ERR_PNPM_NO_MATCHING_VERSION`）与「别跑 `pnpm clean --lockfile`」的提醒。
- 修正 `docs/REPORT.md` 里指向不存在的 `plugin/README.md` 的死链。

## 0.6.1

- 新增 `NOTICE`，补齐 MiMo Code 的 MIT 归属声明。
- 安装文档改以 npm registry 为主，补 `publishConfig`（public + registry.npmjs.org）。

## 0.6.0

- 首个发布版：MiMo Code 风格「无限上下文」移植——阈值 checkpoint 阶梯、watermark writer、MiMo `renderRebuildContext` dump、session/project/global 记忆布局、ordinary compaction 兜底，以及 10 个 `mimo_*` 工具与 `/mimo-*` 命令。逐项对照见 `docs/MIMO-FIDELITY.md`。
