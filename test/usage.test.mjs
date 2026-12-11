import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import driver from '../dist/driver.cjs'
import { identity } from '../dist/index.js'
import { observer, validEvent } from '../dist/usage.js'
import { bindBatch } from '../dist/sql.js'
import { outbox } from '../dist/outbox.js'

const owner = identity('001234', 'CORP')
const options = { model: 'requested', sessionId: 'session', messages: ['secret-text'] }
const usage = { type: 'usage', usage: { inputTokens: 11, outputTokens: 2, cacheReadTokens: 5, totalTokens: 18 } }
const finish = { type: 'finish', replayState: { response: { kind: 'pi-ai', version: 2, responseModel: 'served' } } }
const makeRow = () => ({
  ...owner, modelName: 'served', sessionId: null, requestKind: 'session-title',
  eventId: randomUUID(), usedAtUtc: '2026-01-01T02:03:04.567Z',
  inputTokens: 11, outputTokens: 2, cacheReadTokens: 5, cacheWriteTokens: null, totalTokens: 18
})
const stream = async function* (chunks) { yield* chunks }
async function eventually(condition) {
  for (let i = 0; i < 200; i++) {
    if (await condition()) return
    await delay(15)
  }
  assert.fail('等待异步操作超时')
}
async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'jiangbot-usage-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('工号保留前导零，域身份不能为空', () => {
  assert.equal(owner.windowsLogin, 'CORP\\001234')
  assert.throws(() => identity('001234', ''))
})

test('按 finish 取最后一次用量、实际模型，原流不变且不保存正文', async () => {
  const rows = []
  const listen = observer(owner, row => rows.push(row), assert.fail)
  const chunks = [{ type: 'text-delta', text: 'secret-text' },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }, usage, finish, finish]
  assert.deepEqual(await Array.fromAsync(listen(options, () => stream(chunks))), chunks)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].modelName, 'served')
  assert.equal(rows[0].totalTokens, 18)
  assert.equal(rows[0].cacheWriteTokens, null)
  assert.equal(rows[0].requestKind, 'chat')
  assert.ok(!JSON.stringify(rows).includes('secret-text'))
})

test('辅助请求、取消、上游异常、无用量和无效计数', async () => {
  const rows = []
  const warnings = []
  const listen = observer(owner, row => rows.push(row), value => warnings.push(value))
  const opts = { model: 'aux', purpose: 'compaction' }
  for await (const item of listen(opts, () => stream([usage, finish]))) {
    if (item.type === 'usage') break
  }
  assert.equal(rows[0].sessionId, null)
  assert.equal(rows[0].requestKind, 'compaction')
  await assert.rejects(Array.fromAsync(listen(options, async function* () {
    yield usage
    throw new Error('upstream')
  })), /upstream/)
  await Array.fromAsync(listen(opts, () => stream([finish,
    { type: 'usage', usage: { inputTokens: -1, outputTokens: 2 } }, finish])))
  assert.equal(rows.length, 2)
  assert.equal(warnings.length, 1)
  assert.ok(!validEvent({ ...makeRow(), totalTokens: 1 }, owner))
  assert.ok(!validEvent({ ...makeRow(), employeeNo: '999' }, owner))
})

test('上报调用异常不影响模型响应', async () => {
  const listen = observer(owner, () => { throw Error('sink') }, () => {})
  const chunks = [usage, finish]
  assert.deepEqual(await Array.fromAsync(listen(options, () => stream(chunks))), chunks)
})

test('驱动批量参数绑定，保留 UTC 和空值，限定唯一约束重试', () => {
  const pool = new driver.ConnectionPool({ server: 'localhost' })
  const request = pool.request()
  const row = { ...makeRow(), modelName: "x'; DROP TABLE t;--" }
  const sql = bindBatch(driver, request, [row, makeRow()])
  assert.equal(Object.keys(request.parameters).length, 24)
  assert.equal(request.parameters.used0.value.toISOString(), row.usedAtUtc)
  assert.equal(request.parameters.used0.scale, 3)
  assert.equal(request.parameters.write0.value, null)
  assert.equal(request.parameters.employee0.value, '001234')
  assert.doesNotMatch(sql, /DROP TABLE|InsertedAtUtc|\bId\b/i)
  assert.match(sql, /UQ_ModelTokenUsage_EventId/)
  assert.match(sql, /THROW;/)
  assert.throws(() => bindBatch(driver, request, []))
})

test('离线后重启补报，沿用原事件和时间，确认前不清理', async t => {
  const dir = await temporary(t)
  const row = makeRow()
  const messages = []
  const first = outbox(dir, owner, {
    async write() { throw new Error('sensitive-error') }, async close() {}
  }, message => messages.push(message))
  first.enqueue(row)
  await eventually(() => messages.length > 0)
  await first.close()
  assert.doesNotMatch(messages.join(), /sensitive-error/)
  assert.deepEqual(JSON.parse(await readFile(join(dir, row.eventId + '.json'), 'utf8')), row)
  const received = []
  const second = outbox(dir, owner, {
    async write(batch) { received.push(...batch) }, async close() {}
  }, assert.fail)
  await eventually(async () => (await readdir(dir)).length === 0)
  await second.close()
  assert.deepEqual(received, [row])
})

test('批次中断后自动重试，相同 EventId 只计一次，损坏文件隔离', async t => {
  const dir = await temporary(t)
  const rows = Array.from({ length: 23 }, makeRow)
  for (const row of rows) await writeFile(join(dir, row.eventId + '.json'), JSON.stringify(row))
  await writeFile(join(dir, randomUUID() + '.json'), '{')
  const saved = new Set()
  const sizes = []
  const queue = outbox(dir, owner, {
    async write(batch) {
      sizes.push(batch.length)
      for (const row of batch) {
        saved.add(row.eventId)
        if (sizes.length === 1) throw Error('connection lost after commit')
      }
    }, async close() {}
  }, () => {}, 10)
  await eventually(async () => saved.size === 23 && (await readdir(dir)).length === 1)
  await queue.close()
  assert.deepEqual(sizes, [20, 20, 3])
  assert.match((await readdir(dir))[0], /\.invalid$/)
})

test('恢复崩溃时已写完的临时记录，正常卸载等待新记录落盘', async t => {
  const dir = await temporary(t)
  const saved = makeRow()
  const fresh = makeRow()
  await writeFile(join(dir, saved.eventId + '.json.tmp'), JSON.stringify(saved))
  const queue = outbox(dir, owner, { async write() { assert.fail() }, async close() {} }, assert.fail)
  queue.enqueue(fresh)
  await queue.close()
  assert.deepEqual((await readdir(dir)).sort(), [saved, fresh].map(row => row.eventId + '.json').sort())
})
