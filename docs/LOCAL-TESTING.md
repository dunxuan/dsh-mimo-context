# 本地测试指南

插件在运行中的宿主里加载，**改完不能重载**——所以验证分两层：能在这里证明的，和必须重启才能证明的。

## 第一层：离线（现在就能跑）

```bash
npm test                 # 60 条：规划器、收缩、事务形状、守卫、自愈、配置、e2e 模拟
node --test test/e2e-sim.test.mjs   # 只跑端到端模拟
```

`test/e2e-sim.test.mjs` 用**真实的 `Store`（临时目录）+ 真实规划器 + 真实事务**，对着一个记录 append 的假 Session 跑完整路径：

```
写检查点（watermark=4，覆盖 0..3）
  → planBoundary 选出 [1,2,3]，保留 system 头与尾部 seq 4
  → insertBoundary 写 start / summary / replace / end
  → 断言 surfaceOp 是 replace(1,3)、dump 落在替换节点、尾部未被动
```

它证明的是**插件自己的逻辑闭环**；证明不了的是「宿主接受这次表层替换」。

## 第二层：真实会话（重启后）

1. 插件装进 profile（先本地 `file:` 链接或等 npm 版本）
2. 重启 DSH
3. 跑一条**足够长**的会话，直到压力越过 rebuild 线（小窗口模型更容易触发；`/mimo-status` 里会显示 `rebuildAt`）
4. 读三个观测量：

```
/mimo-status                    # boundaryInserts / engineFallbacks / hot:on|off
/mimo-engine status             # 每个 preset 挂的是哪个后端
```

| 观测量 | 期望 | 含义 |
|---|---|---|
| `boundaryInserts` > 0 | ✅ | 边界插入真的执行了 |
| `engineFallbacks` 有值 | ⚠️ | 压缩内容接管在位但回退了（适配问题） |
| `hot:on` | ✅ | 热装拿到了本会话的压缩服务 |
| 两者皆 0 | ⚠️ | 没到阈值，或 `boundary` / `hotSwap` 被关 |

5. 再对着会话日志确认事务成对：

```powershell
# 会话 JSONL 里找 compaction 对
Select-String -Path "$env:USERPROFILE\.dsh\sessions\**\*.jsonl" -Pattern 'compaction/(start|summary|end)' | Select-Object -Last 20
```

`start` 与 `end` 必须成对；`summary` 里的 `provider` 应是 `mimo`（模板结果，非模型调用）。

## 出问题时先看哪

| 症状 | 先看 |
|---|---|
| 会话没有变短、计数为 0 | `/mimo-status` 的 `rebuildAt` 与 `pressure`；`boundary` 是否为 true |
| 有 `compaction/start` 没有 `end` | 日志里的 `could not close the compaction bracket`；下一轮应被 `healStaleBoundary` 收掉 |
| 摘要质量退化 | `engineFallbacks` 的原因（`dump too large` / `span exceeds digest budget` / `read failed`） |
| 热装没生效 | `/mimo-engine status` 的 `hot:off`；说明 `serviceFor` 拿不到实例 |

## 回滚

```yaml
boundary: false     # 停用边界插入，回到「只在压缩时接管内容」
hotSwap: false      # 停用热装，完全交还宿主后端
```

两项都不需要卸载插件：模型工具、记忆、检查点继续工作。
