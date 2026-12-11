import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

// Run against a read-only reference installation. Replace the pool before activating the plugin.
const host = createRequire(resolve(process.argv[2], 'package.json'))
const { Context } = await import(pathToFileURL(host.resolve('@deepseek-ai/cordis')))
const boot = await import(pathToFileURL(host.resolve('@deepseek-ai/dsh-app-boot')))
const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
const archive = resolve('release/intranet', manifest.name + '-' + manifest.version + '-intranet.tgz')
const stage = resolve(mkdtempSync('.private/check-'))
try {
  execFileSync('tar', ['-xzf', archive, '-C', stage], { windowsHide: true })
  const dir = join(stage, 'package')
  const bytes = readFileSync(join(dir, '.private/sql.json'))
  if (!bytes.equals(readFileSync('.private/sql.json'))) throw Error('内网配置与打包输入不一致')
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  const entries = boot.composeEntries([boot.bundlePatchPaths(dir, pkg.dsh.bundle)
    .flatMap(file => boot.loadOverlayPatches('dsh', file))])
  assert.equal(entries[0].name, pkg.name)
  const driver = createRequire(import.meta.url)(join(dir, 'dist/driver.cjs'))
  let writes = 0
  let closed = 0
  const RealRequest = driver.Request
  driver.ConnectionPool = class {
    on() {}
    async connect() { this.connected = true }
    request() {
      const request = new RealRequest(this)
      request.query = async () => {
        assert.equal(request.parameters.total0.value, 9)
        writes++
      }
      return request
    }
    async close() { closed++ }
  }
  process.env.DSH_HOME = join(stage, 'profile')
  process.env.USERDOMAIN = 'TEST'
  process.env.DSH_DESKTOP_PROFILE = 'desktop'
  process.env.DSH_DESKTOP_REPORT_MODEL_USAGE = ''
  const plugin = await import(pathToFileURL(join(dir, pkg.main)))
  const ctx = new Context()
  ctx.provide('llm', {})
  const fiber = await ctx.plugin(plugin)
  const run = async () => {
    const chunks = [{ type: 'usage', usage: { inputTokens: 7, outputTokens: 2 } }, { type: 'finish' }]
    const output = ctx.waterfall(ctx.llm, 'llm/stream', { model: 'test' }, async function* () { yield* chunks })
    assert.deepEqual(await Array.fromAsync(output), chunks)
  }
  await run()
  for (let i = 0; i < 100 && !writes; i++) await delay(20)
  assert.equal(writes, 1)
  await fiber.dispose()
  await run()
  await delay(100)
  assert.equal(writes, 1)
  assert.equal(closed, 1)
  console.log('内网配置、DSH 插件注册、模型监听、模拟写入、卸载检查通过。')
} finally {
  rmSync(stage, { recursive: true, force: true })
}
