# Changelog

本文件记录 `dsh-mimo-context` 的对外变更。更早的版本细节见 git 历史与 tag。

## 0.6.2

### Fixed

- **xAI / `xai-oauth` 路由下整轮 400 `[invalid_client_tool_schema]`**（[#1](https://github.com/dunxuan/dsh-mimo-context/issues/1)）。DSH 的 `tools.register()` 把 `definition.parameters` 当原始 JSON Schema 原样存储，不跑 `defineTool()` 的「作者简写 → 对象根」编译器；插件此前直接注册裸属性表（如 `{ focus: { type: 'string' } }`），根上缺 `type: 'object'`。OpenAI 兼容厂商容忍，xAI Responses 在采样前严格校验工具根，于是 `mimo_checkpoint` 被点名、整轮请求作废（修掉第一个还会报下一个）。
  - 新增 `lib/tool-schema.js`：`toParameterSchema()` 编译作者简写为对象根 schema（`required` 收集并剥离、`type: 'json'` 降级为 annotation-only、非法条目丢弃、输入不改写、已对象根的原始 schema 幂等透传不再二次嵌套）；`normalizeToolDefinition()` 供注册包装器使用。
  - `lib/tools.js` 的 `register()` 统一走 `normalizeToolDefinition()`，10 个 `mimo_*` 工具的 `parameters` 现在都是 `{"type":"object","properties":{...}}`。
  - 注册末尾新增 `parameterSchemaViolations()` 兜底：若将来有定义绕过包装器直接 `tools.register()`，插件会在日志里点名报出坏 schema，而不是等换厂商路由时才 400。
  - 新增 `npm test`（12 个用例，纯 Node，不需要宿主）：覆盖上述编译规则、10 个工具真名与 required 列表不漂移、`tools.register()` 只能经包装器调用、坏 schema 检测。
  - README 补充「工具 schema 契约」小节：`parameters` 必须是对象根 JSON Schema。

## 0.6.1

- 新增 `NOTICE`，补齐 MiMo Code 的 MIT 归属声明。
- 安装文档改以 npm registry 为主，补 `publishConfig`（public + registry.npmjs.org）。

## 0.6.0

- 首个发布版：MiMo Code 风格「无限上下文」移植——阈值 checkpoint 阶梯、watermark writer、MiMo `renderRebuildContext` dump、session/project/global 记忆布局、ordinary compaction 兜底，以及 10 个 `mimo_*` 工具与 `/mimo-*` 命令。逐项对照见 `docs/MIMO-FIDELITY.md`。
