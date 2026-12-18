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
// npm publish 返回后官方源可能仍在后台处理（"being processed"），此时立即催镜像会得到
// state=success 但版本还不存在。遇到这种竞态就隔一会儿重新排队，直到版本真的出现。
const REQUEUE_MAX = 6
const REQUEUE_MS = 10000

const fail = (message) => {
  console.error(`[sync-mirror] ${message}`)
  process.exit(1)
}

const queued = await fetch(`${base}/${name}/syncs`, { method: 'PUT' })
if (!queued.ok) fail(`sync request rejected: HTTP ${queued.status}`)

const job = await queued.json()
if (!job.ok) fail(`sync not accepted: ${JSON.stringify(job)}`)

console.log(`[sync-mirror] queued ${job.id} (state=${job.state})`)

let requeues = 0
let polls = 0
let jobId = job.id
for (;;) {
  polls += 1
  if (polls > MAX_POLLS + REQUEUE_MAX * 3) fail(`timed out after ${MAX_POLLS + REQUEUE_MAX * 3} polls (job ${jobId})`)
  await new Promise((resolve) => setTimeout(resolve, POLL_MS))

  const status = await (await fetch(`${base}/${name}/syncs/${jobId}`)).json()
  console.log(`[sync-mirror] ${polls}/${MAX_POLLS + REQUEUE_MAX * 3} state=${status.state} (job ${jobId})`)

  if (status.state === 'failed') {
    fail(`sync failed (job ${jobId}${status.logUrl ? `, log ${status.logUrl}` : ''})`)
  }

  if (status.state !== 'success') continue

  const packument = await (await fetch(`https://registry.npmmirror.com/${name}`)).json()
  const latest = packument['dist-tags']?.latest
  const hasVersion = version ? Boolean(packument.versions?.[version]) : true
  const publishedAt = version ? packument.time?.[version] : undefined

  console.log(`[sync-mirror] mirror latest=${latest} hasVersion=${hasVersion} time=${publishedAt ?? 'n/a'}`)

  if (!hasVersion) {
    if (requeues >= REQUEUE_MAX) fail(`mirror reported success but ${version} is still missing after ${requeues} requeues`)
    requeues += 1
    console.log(`[sync-mirror] mirror has no ${version} yet (npm may still be processing); requeue ${requeues}/${REQUEUE_MAX}`)
    await new Promise((resolve) => setTimeout(resolve, REQUEUE_MS))
    const again = await fetch(`${base}/${name}/syncs`, { method: 'PUT' })
    const requeued = again.ok ? await again.json() : null
    if (!requeued?.ok) fail(`sync requeue rejected: HTTP ${again.status}`)
    jobId = requeued.id
    continue
  }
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
