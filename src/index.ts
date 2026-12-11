import { createHash } from 'node:crypto'
import { userInfo } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { outbox } from './outbox.js'
import { settings, sqlWriter } from './sql.js'
import { observer, type Listener } from './usage.js'

export const name = 'jiangbot-model-token-usage'
interface Context {
  inject(keys: string[], ready: (ctx: Context) => void): unknown
  on(event: 'llm/stream', listener: Listener): unknown
  effect(setup: () => () => void): unknown
}
const warn = (message: string) => console.warn('[' + name + '] ' + message)

export function identity(employeeNo: string, domain: string | undefined) {
  if (!domain || !employeeNo || employeeNo.length > 64 || domain.length + employeeNo.length + 1 > 128 ||
      /[\\/\r\n]/.test(domain + employeeNo)) throw new Error('无法识别 Windows 登录身份')
  return { employeeNo, windowsLogin: domain + '\\' + employeeNo }
}

export function apply(ctx: Context) {
  if (process.platform !== 'win32' || process.env.DSH_DESKTOP_PROFILE === 'desktop-safe-mode') return
  if (process.env.DSH_DESKTOP_REPORT_MODEL_USAGE === '1') {
    warn('宿主已启用内置 SQL 上报，插件暂停采集以免重复计数')
    return
  }
  try {
    const home = process.env.DSH_HOME
    if (!home || !isAbsolute(home)) return warn('缺少 DSH_HOME，未启用上报')
    const owner = identity(userInfo().username, process.env.USERDOMAIN)
    const key = createHash('sha256').update(owner.windowsLogin).digest('hex')
    const writer = sqlWriter(settings(), warn)
    const queue = outbox(join(home, name, key), owner, writer, warn)
    ctx.effect(() => () => queue.close().catch(() => warn('释放 SQL 连接池失败')))
    ctx.inject(['llm'], llm => {
      llm.on('llm/stream', observer(owner, queue.enqueue, warn))
    })
  } catch {
    warn('用量上报初始化失败，请检查 Windows 身份和插件 SQL 配置')
  }
}
