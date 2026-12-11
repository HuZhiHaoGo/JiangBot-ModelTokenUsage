import { mkdir, opendir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { uuid, validEvent, type Identity, type UsageEvent } from './usage.js'

interface Writer {
  write(rows: UsageEvent[]): Promise<void>
  close(): Promise<void>
}

export function outbox(dir: string, owner: Identity, writer: Writer, warn: (s: string) => void, retryMs = 5000) {
  const saving = new Set<Promise<void>>()
  let stopped = false
  let requested = false
  let running: Promise<void> | undefined
  let timer: NodeJS.Timeout | undefined
  let delay = retryMs
  let startup: Promise<void> | undefined

  // A crash can leave a flushed file just before its final rename. Complete the
  // hand-off before accepting new writes. The normal reader validates its contents.
  async function recover() {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    for await (const entry of await opendir(dir)) {
      if (!entry.isFile() || !entry.name.endsWith('.json.tmp') || !uuid.test(entry.name.slice(0, -9))) continue
      const path = join(dir, entry.name)
      await rename(path, path.slice(0, -4))
    }
  }

  function ready() {
    return startup ??= recover().catch(error => {
      startup = undefined
      throw error
    })
  }

  async function persist(row: UsageEvent) {
    await ready()
    const path = join(dir, row.eventId + '.json')
    await writeFile(path + '.tmp', JSON.stringify(row), { flag: 'wx', mode: 0o600, flush: true })
    await rename(path + '.tmp', path)
    wake()
  }

  async function send(rows: UsageEvent[]) {
    await writer.write(rows)
    for (const row of rows) {
      await unlink(join(dir, row.eventId + '.json')).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
    }
    delay = retryMs
  }

  async function drain() {
    await ready()
    do {
      requested = false
      let batch: UsageEvent[] = []
      for await (const entry of await opendir(dir)) {
        if (stopped) return
        if (!entry.isFile() || !entry.name.endsWith('.json') || !uuid.test(entry.name.slice(0, -5))) continue
        const path = join(dir, entry.name)
        const raw = await readFile(path, 'utf8')
        let row: unknown
        try { row = JSON.parse(raw) } catch { row = null }
        if (!validEvent(row, owner) || row.eventId + '.json' !== entry.name) {
          await rename(path, path + '.invalid')
          warn('已隔离无效的本地用量记录')
          continue
        }
        batch.push(row)
        if (batch.length === 20) {
          if (stopped) return
          await send(batch)
          batch = []
        }
      }
      if (batch.length && !stopped) await send(batch)
    } while (requested && !stopped)
  }

  function wake() {
    if (stopped) return
    requested = true
    if (running || timer) return
    running = drain().catch((error: unknown) => {
      if (stopped) return
      const number = error && typeof error === 'object' && 'number' in error ? error.number : undefined
      const code = typeof number === 'number' ? ' SQL ' + number : ''
      warn('用量补报失败' + code + '，保留记录并稍后重试')
      timer = setTimeout(() => {
        timer = undefined
        wake()
      }, delay)
      timer.unref()
      delay = Math.min(300000, delay * 2)
    }).finally(() => {
      running = undefined
      if (requested && !timer && !stopped) wake()
    })
  }

  wake()
  return {
    enqueue(row: UsageEvent) {
      if (stopped) return
      const task = persist(row).catch(() => warn('用量暂存失败，请检查磁盘空间和目录权限'))
      saving.add(task)
      void task.finally(() => saving.delete(task))
    },
    async close() {
      stopped = true
      clearTimeout(timer)
      await Promise.all([...saving, running])
      await writer.close()
    }
  }
}
