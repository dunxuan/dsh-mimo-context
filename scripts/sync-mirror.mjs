// 发布后把 npmmirror 的同步任务催起来，并等到 success / failed / 超时。
//
// 用途：镜像不会自动追每一个新版本，落后时安装端会直接失败
// （pnpm 11: ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION / 任意 pnpm: ERR_PNPM_NO_MATCHING_VERSION）。
// 细节与诊断步骤见 docs/PUBLISHING.md。
//
// 用法：node scripts/sync-mirror.mjs [name] [version]
//   缺省从本仓库 package.json 读 name/version，所以 postpublish 里直接裸跑即可
//   （Windows 的 npm 用 cmd 执行 scripts，$npm_package_version 不会展开，读文件才跨平台安全）。
//
// 退出码：0 成功；1 接口拒绝、同步失败、超时、或同步完成但版本仍缺失。

import { readFile } from 'node:fs/promises'

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const name = process.argv[2] ?? pkg.name
const version = process.argv[3] ?? pkg.version
const base = 'https://registry.npmmirror.com/-/package'
const POLL_MS = 5000
const MAX_POLLS = 60 // 5 分钟上限

const fail = (message) => {
  console.error(`[sync-mirror] ${message}`)
  process.exit(1)
}

const queued = await fetch(`${base}/${name}/syncs`, { method: 'PUT' })
if (!queued.ok) fail(`sync request rejected: HTTP ${queued.status}`)

const job = await queued.json()
if (!job.ok) fail(`sync not accepted: ${JSON.stringify(job)}`)

console.log(`[sync-mirror] queued ${job.id} (state=${job.state})`)

for (let i = 1; i <= MAX_POLLS; i++) {
  await new Promise((resolve) => setTimeout(resolve, POLL_MS))

  const status = await (await fetch(`${base}/${name}/syncs/${job.id}`)).json()
  console.log(`[sync-mirror] ${i}/${MAX_POLLS} state=${status.state}`)

  if (status.state === 'failed') {
    fail(`sync failed (job ${job.id}${status.logUrl ? `, log ${status.logUrl}` : ''})`)
  }

  if (status.state !== 'success') continue

  const packument = await (await fetch(`https://registry.npmmirror.com/${name}`)).json()
  const latest = packument['dist-tags']?.latest
  const hasVersion = version ? Boolean(packument.versions?.[version]) : true
  const publishedAt = version ? packument.time?.[version] : undefined

  console.log(`[sync-mirror] mirror latest=${latest} hasVersion=${hasVersion} time=${publishedAt ?? 'n/a'}`)

  if (!hasVersion) fail(`mirror reported success but ${version} is still missing`)
  if (version && !publishedAt) {
    fail(`mirror has ${version} but no publish timestamp; pnpm will still reject the lockfile`)
  }

  // packument 更新不等于 tarball 就位，实测一次下载。
  const tarball = `https://registry.npmmirror.com/${name}/-/${name}-${version}.tgz`
  const head = await fetch(tarball, { method: 'GET', redirect: 'follow' })
  if (!head.ok) fail(`tarball not reachable: HTTP ${head.status} ${tarball}`)

  const bytes = Number(head.headers.get('content-length') ?? 0)
  console.log(`[sync-mirror] tarball ok (${bytes} bytes)`)
  console.log('[sync-mirror] done')
  process.exit(0)
}

fail(`timed out after ${(POLL_MS * MAX_POLLS) / 1000}s (job ${job.id})`)
