# 发布、镜像同步与安装故障排查

本文记录 `dsh-mimo-context` 从 `npm publish` 到用户真正装上之间的全部环节，重点是 **npmmirror 镜像同步**——这一环没有自动化时会静默落后，且落后后用户看到的报错完全不像"镜像没同步"。

写作时间：2026-12-09，对应 `v0.6.2` 发布后镜像滞留 21 天的真实事件（见文末「事件记录」）。

---

## 1. 发布流程

```powershell
# 1. 改版本号（package.json）
# 2. 写 CHANGELOG.md（对外的变更，按 Fixed/Added/Changed 分组）
# 3. 跑测试
npm test

# 4. 提交 + 打 tag
git add -A
git commit -m "release 0.6.x"
git tag v0.6.x
git push origin main --tags

# 5. 发布
npm publish

# 6. 催镜像同步（见第 3 节，或第 4 节的自动化）
```

`package.json` 里已有 `publishConfig`：

```json
"publishConfig": { "access": "public", "registry": "https://registry.npmjs.org" }
```

所以 `npm publish` 一定打到官方源，不受本机 `.npmrc` 里的镜像配置影响——这点是刻意的，别改。

---

## 2. 镜像同步：为什么必须单独关心

国内大量用户（以及 DSH 插件管理器的「中国大陆镜像源」选项）走 `registry.npmmirror.com`，而不是 `registry.npmjs.org`。

镜像**不是实时反向代理**，它按同步任务把上游的 packument 和 tarball 拉到本地 CDN。任务没跑过、或跑了但失败，镜像就停在旧版本上——而 npm 侧一切正常，所以**从发布者的视角看不出任何问题**。

### 2.1 落后的后果：两种报错，都不像"镜像旧了"

**A. pnpm 11+：整次安装直接失败**

pnpm 11 在写 lockfile / 校验 lockfile 时会跑供应链策略（`minimumReleaseAge`、`trustPolicy`、tarball-URL 绑定）。它需要每个已锁定版本在 registry manifest 里的发布时间。镜像的 packument 里没有那个版本 → 取不到时间 → 判定为无法核验：

```
? Verifying lockfile against supply-chain policies (253 entries)...
✗ Lockfile failed supply-chain policy check (253 entries in 2.5s)
[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entries failed verification:
  dsh-mimo-context@0.6.2 could not be checked against minimumReleaseAge
  (version not present in registry manifest)
```

注意这句话的字面意思：**不是"版本太新"，而是"你查的这个源里没有这个版本"**。pnpm 11 的规则是取不到时间就整单失败，不做降级。

这条报错后面还会跟一句建议：

```
run "pnpm clean --lockfile" and then "pnpm install" to rebuild from a fresh resolution
```

**别照做。** 在镜像缺版本的前提下，"fresh resolution" 同样解析不到该版本，只会把原本可用的 lockfile 一起弄丢，问题从"校验失败"恶化成"依赖装不上"。

**B. 任意 pnpm 版本：解析阶段直接找不到版本**

```
[ERR_PNPM_NO_MATCHING_VERSION] No matching version found for dsh-mimo-context@0.6.2
while fetching it from https://registry.npmmirror.com/
The latest release of dsh-mimo-context is "0.6.1". Published at 2026/11/13
```

只要 profile 的 `package.json` 里钉着 `dsh-mimo-context@0.6.2`，任何一次 `pnpm add`（装**别的**插件也算，因为它要重新解析整个 workspace）都会撞在这上面。用户会以为是这个包坏了，实际是源里没有。

**C. 更隐蔽的：静默装到旧版本**

pnpm 9/10 对查不到时间的条目更宽松，会挑一个镜像里存在的旧版本装上，用户拿到的功能和你发布的不一致，且没有任何提示。

### 2.2 诊断：三步确认是不是镜像落后

```powershell
# ① 看镜像的 packument 里有什么
curl.exe -sS https://registry.npmmirror.com/dsh-mimo-context |
  node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log('dist-tags',JSON.stringify(j['dist-tags']));console.log('versions',Object.keys(j.versions||{}).join(','));console.log('time',JSON.stringify(j.time))})"

# ② 对比 npm 官方源
curl.exe -sS https://registry.npmjs.org/dsh-mimo-context |
  node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log('dist-tags',JSON.stringify(j['dist-tags']));console.log('versions',Object.keys(j.versions||{}).join(','));console.log('time',JSON.stringify(j.time))})"
```

判据：

- 镜像 `dist-tags.latest` 低于 npm 侧 → 确定落后
- 镜像 `time.modified` 早于最新版本发布时间 → 同一条结论
- `versions` 里缺新版本 → 不用再查，直接去同步

### 2.3 修复：调用 npmmirror 的官方同步接口

```powershell
# 触发同步（等价的两个端点，任选其一）
curl.exe -sS -X PUT https://registry.npmmirror.com/-/package/dsh-mimo-context/syncs
curl.exe -sS -X PUT "https://registry.npmmirror.com/dsh-mimo-context/sync?sync_upstream=true"
```

成功时返回 `201`：

```json
{"ok":true,"id":"6b18c669e4a14939f0286acb","type":"sync_package","state":"waiting"}
```

查询任务状态（把 `id` 填进去）：

```powershell
curl.exe -sS https://registry.npmmirror.com/-/package/dsh-mimo-context/syncs/6b18c669e4a14939f0286acb
```

`state` 走 `waiting` → `running` → `success`。失败时是 `failed`，同目录下的 `logUrl` 指向 CDN 上的原始日志：

```
https://cdn.npmmirror.com/packages/dsh-mimo-context/syncs/2026/12/091109-<id>.log
```

实测 2 分钟内从 `waiting` 到 `success`。

> 这个接口是匿名可用的，不需要 npm token，也不需要登录 npmmirror。访问时**不要走代理**：国内镜像加海外代理会绕路，反而会超时。

### 2.4 验证：四个都要过

```powershell
# ① dist-tags.latest 追上新版本
# ② versions 里出现新版本
# ③ time 里有该版本的发布时间戳（不用和 npm 完全一致到毫秒，但必须在）
curl.exe -sS https://registry.npmmirror.com/dsh-mimo-context |
  node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log('latest',j['dist-tags'].latest);console.log('has', !!j.versions['0.6.2']);console.log('time',j.time['0.6.2'])})"

# ④ tarball 真的能下（packument 更新了但 tarball 没跟上也会发生）
curl.exe -sS -L -o NUL -w "http=%{http_code} size=%{size_download}`n" `
  https://registry.npmmirror.com/dsh-mimo-context/-/dsh-mimo-context-0.6.2.tgz
```

第 ④ 步返回 `200` 且 `size` 与 npm 侧一致，才算真正修好。只看到 packument 更新就宣布完成是不够的。

---

## 3. 自动化：让 `npm publish` 自己催同步

`scripts/sync-mirror.mjs`：

```js
// 发布后把 npmmirror 的同步任务催起来，并等到 success / failed / 超时。
// 用法：node scripts/sync-mirror.mjs [name] [version]
const name = process.argv[2] ?? 'dsh-mimo-context'
const version = process.argv[3]
const base = 'https://registry.npmmirror.com/-/package'
const POLL_MS = 5000
const MAX_POLLS = 60 // 5 分钟上限

const queued = await fetch(`${base}/${name}/syncs`, { method: 'PUT' })
if (!queued.ok) throw new Error(`sync request rejected: HTTP ${queued.status}`)
const job = await queued.json()
if (!job.ok) throw new Error(`sync not accepted: ${JSON.stringify(job)}`)
console.log(`mirror sync queued: ${job.id} (state=${job.state})`)

for (let i = 0; i < MAX_POLLS; i++) {
  await new Promise((r) => setTimeout(r, POLL_MS))
  const status = await (await fetch(`${base}/${name}/syncs/${job.id}`)).json()
  console.log(`  [${i + 1}] state=${status.state}`)
  if (status.state === 'success') {
    const packument = await (await fetch(`https://registry.npmmirror.com/${name}`)).json()
    const latest = packument['dist-tags']?.latest
    const hasVersion = version ? Boolean(packument.versions?.[version]) : true
    console.log(`mirror latest=${latest} hasVersion=${hasVersion}`)
    if (!hasVersion) throw new Error(`mirror synced but ${version} still missing`)
    process.exit(0)
  }
  if (status.state === 'failed') {
    throw new Error(`mirror sync failed: ${status.logUrl ?? job.id}`)
  }
}

throw new Error(`mirror sync timed out after ${(POLL_MS * MAX_POLLS) / 1000}s (job ${job.id})`)
```

挂到 `postpublish`（`npm publish` 成功后才跑）：

```json
"scripts": {
  "postpublish": "node scripts/sync-mirror.mjs dsh-mimo-context $npm_package_version"
}
```

`postpublish` 失败会让整条发布命令以非零退出，但**版本已经发出去了**——这时不要重发版本，改成手动跑一次脚本即可。如果 CI 里不想因为镜像问题红，把它改成单独的一步并在失败时只告警。

`scripts/` 不在 `package.json` 的 `files` 白名单里，所以**不会打进 npm 包**。它是发布机专用工具，`postpublish` 在发布者本地执行，与包内容无关；别人 `npm i dsh-mimo-context` 拿不到它，也不需要。

---

## 4. 发布后检查清单

- [ ] `npm view dsh-mimo-context version` 是本机新版本
- [ ] `git tag` 已推上去，且 `github:dunxuan/dsh-mimo-context#vX.Y.Z` 可解析
- [ ] CHANGELOG 有对应条目，且和 `package.json` 版本一致
- [ ] **npmmirror：`dist-tags.latest` 追上了**（第 2.4 节 ①②）
- [ ] **npmmirror：该版本 tarball 能下**（第 2.4 节 ④）
- [ ] 在一个干净目录里真装一次：

```powershell
mkdir $env:TEMP\mimo-install-test; cd $env:TEMP\mimo-install-test
'{"name":"t","private":true,"dependencies":{"dsh-mimo-context":"0.6.x"}}' | Set-Content package.json
pnpm install --registry https://registry.npmmirror.com
```

这一步过了，才说明镜像用户装得上。

---

## 5. 附录：pnpm 侧的两个坑

### 5.1 `minimumReleaseAge` 与 `minimumReleaseAgeExclude`

pnpm 11 默认启用发布年龄策略（新版本需满一定时长才允许装）。镜像落后时，**连"某个版本存在"都查不到**，策略直接判失败，与版本新旧无关。

项目侧的 profile 可以用 `minimumReleaseAgeExclude` 给单个包开口子（写在 `pnpm-workspace.yaml`）：

```yaml
minimumReleaseAgeExclude:
  - dsh-mimo-context@0.6.2
```

但注意这只是**让校验绕过**，解决不了解析阶段的问题：如果镜像里根本没有该版本，`pnpm add` 仍会报 `NO_MATCHING_VERSION`。**正确的修法永远是让镜像有版本**，exclude 只在"必须立刻装、镜像暂时补不上"时用作过渡。

### 5.2 lockfile 验证缓存会让"重跑"骗你

pnpm 会把"某份 lockfile 已按某套策略验证通过"记在：

```
%LOCALAPPDATA%\pnpm-cache\lockfile-verified.jsonl
```

只要 lockfile 内容和策略签名都没变，下次 install 直接输出：

```
✓ Lockfile passes supply-chain policies (verified 15m ago)
```

于是你可能看到"重跑就通过了"的假象——其实它根本没校验。要在清掉缓存后复现真实结果：

```powershell
Remove-Item "$env:LOCALAPPDATA\pnpm-cache\lockfile-verified.jsonl" -Force
```

这个文件可以随便删，pnpm 会重建。`pnpm store prune` 不会动它。

---

## 6. 事件记录：2026-12-09

| 项 | 值 |
|---|---|
| 受影响版本 | `dsh-mimo-context@0.6.2` |
| npm 发布时间 | 2026-11-18T01:17:55Z |
| 发现时间 | 2026-12-09T10:23（DSH 安装插件时） |
| 镜像状态（发现时） | `dist-tags.latest = 0.6.1`，`time.modified = 2026-11-13T01:34:28Z` |
| 落后时长 | 约 21 天 |
| 用户侧表现 | `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` → 随后 `ERR_PNPM_NO_MATCHING_VERSION` |
| 处理 | `PUT /-/package/dsh-mimo-context/syncs` → job `6b18c669e4a14939f0286acb` → `success` |
| 恢复后 | `latest = 0.6.2`，`time["0.6.2"] = 2026-11-18T01:17:55.293Z`，tarball 82890 bytes / 0.36s |

同一次排查中确认的两件事，一并记下：

1. 同一份 lockfile，用 npmjs 校验 253 条目通过（25s），用镜像只有 `dsh-mimo-context@0.6.2` 一条失败——所以"1 条失败"就是镜像缺版本的典型指纹。
2. 该 profile 的 `pnpm-workspace.yaml` 里原本已积压了二十多条 `minimumReleaseAgeExclude`，全是历史上各次镜像滞后的补丁。这说明问题不是偶发，**每次发版都可能重现**，第 3 节自动化不是可选项。

> 补充：`dsh-mimo-context` 的 GitHub Release tarball 走国内网络同样不稳（代理对 release-assets 返回 504，直连约 1.5 KB/s）。所以「等不及镜像就用 GitHub 装」这条退路对大文件并不可靠，别把它当成镜像同步的替代方案。

## 7. 事件记录：2026-12-18（0.12.5 发布）

| 项 | 值 |
|---|---|
| 发布版本 | `dsh-mimo-context@0.12.5`（此前 registry 停在 0.6.2） |
| npm 可查到时间 | 2026-12-18T07:28Z 左右（`npm publish` 返回后约 4 分钟才在 packument 可见，期间 npm 提示 "being processed"） |
| 发布认证 | `npm login --auth-type=web`（浏览器 + 保存的通行密钥/Windows Hello）；`npm publish` 需要 TTY 才会走浏览器 OTP 流程（非 TTY 直接 `EOTP`） |
| 遇到的竞态 | `postpublish` 立即催镜像 → 镜像 `state=success` 但 `0.12.5` 仍缺失（上游还没处理完）→ 脚本按设计报错退出 |
| 处理 | 官方源可见后重跑 `node scripts/sync-mirror.mjs` → 镜像 `latest=0.12.5`，tarball 132189 bytes 可下 |
| 修复 | `scripts/sync-mirror.mjs` 遇到「success 但版本缺失」不再立刻失败，而是隔 10s 重新排队（最多 6 次）；`npm publish` 本身的 postpublish 失败不影响已发布的版本 |

另：本次发布前清掉了 `lib/` 下遗留的 `*.bak-*` 备份文件（`files` 里的 `lib` 是整目录打包，备份会被一并带进 tarball）。
