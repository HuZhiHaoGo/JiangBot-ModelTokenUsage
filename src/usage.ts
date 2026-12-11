import { randomUUID } from 'node:crypto'

export interface Identity {
  employeeNo: string
  windowsLogin: string
}

export interface UsageEvent extends Identity {
  eventId: string
  sessionId: string | null
  modelName: string
  requestKind: string
  usedAtUtc: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  totalTokens: number
}

// Keep the interface limited to fields used by this plugin. Never persist a chunk or request.
interface Options {
  model: string
  sessionId?: string
  purpose?: string
  system?: string
}
interface Chunk {
  type: string
  usage?: unknown
  replayState?: unknown
}
export type Listener = (options: Options, next: () => AsyncIterable<Chunk>) => AsyncIterable<Chunk>

const kindPattern = /^[a-z0-9][a-z0-9-]{0,31}$/
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const field = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function counts(raw: unknown) {
  if (!raw || typeof raw !== 'object') return
  const { inputTokens, outputTokens, cacheReadTokens = null, cacheWriteTokens = null } = raw as Record<string, unknown>
  if (!count(inputTokens) || !count(outputTokens) ||
      (cacheReadTokens !== null && !count(cacheReadTokens)) ||
      (cacheWriteTokens !== null && !count(cacheWriteTokens))) return
  // JiangBot's adapters expose standalone cache counters. Do not add them to a provider total.
  const totalTokens = inputTokens + outputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
  if (count(totalTokens)) return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens }
}

export function validEvent(raw: unknown, owner: Identity): raw is UsageEvent {
  if (!raw || typeof raw !== 'object') return false
  const row = raw as Partial<UsageEvent>
  const totals = counts(row)
  return !!totals && totals.totalTokens === row.totalTokens &&
    row.employeeNo === owner.employeeNo && row.windowsLogin === owner.windowsLogin &&
    field(row.eventId, 36) && uuid.test(row.eventId) && field(row.modelName, 256) &&
    (row.sessionId === null || field(row.sessionId, 128)) &&
    field(row.requestKind, 32) && kindPattern.test(row.requestKind) &&
    field(row.usedAtUtc, 24) && Number.isFinite(Date.parse(row.usedAtUtc)) &&
    new Date(row.usedAtUtc).toISOString() === row.usedAtUtc
}

function kind(options: Options) {
  if (typeof options.purpose === 'string' && kindPattern.test(options.purpose)) return options.purpose
  if (typeof options.system === 'string') {
    if (options.system.startsWith('REVIEW_POLICY')) return 'auto-review'
    if (options.system.startsWith('Translate the following text')) return 'translation'
  }
  return options.sessionId == null ? 'other' : 'chat'
}

function model(replay: unknown, fallback: string) {
  if (!replay || typeof replay !== 'object' || !('response' in replay)) return fallback
  const body = replay.response as Record<string, unknown> | null
  return body?.kind === 'pi-ai' && body.version === 2 && field(body.responseModel, 256)
    ? body.responseModel : fallback
}

export function observer(owner: Identity, publish: (row: UsageEvent) => void, warn: (s: string) => void): Listener {
  return (options, next) => observe(options, next())

  async function* observe(options: Options, stream: AsyncIterable<Chunk>) {
    let usedAtUtc = new Date().toISOString()
    let pending: unknown
    function finish(replay?: unknown) {
      if (pending === undefined) return
      const raw = pending
      pending = undefined
      try {
        const usage = counts(raw)
        if (!usage) return warn('无效的模型用量，已跳过')
        const row = {
          ...owner, ...usage, usedAtUtc, eventId: randomUUID(),
          modelName: model(replay, options.model), requestKind: kind(options),
          sessionId: options.sessionId ?? null
        }
        if (validEvent(row, owner)) publish(row)
        else warn('用量字段不符合表结构，已跳过')
      } catch {
        warn('采集用量失败')
      }
    }
    try {
      for await (const chunk of stream) {
        if (chunk.type === 'usage') pending = chunk.usage
        if (chunk.type === 'finish') {
          finish(chunk.replayState)
          usedAtUtc = new Date().toISOString()
        }
        yield chunk
      }
    } finally {
      // The consumer may cancel after receiving usage but before finish.
      finish()
    }
  }
}
