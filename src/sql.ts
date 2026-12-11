import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { ConnectionPool, Request, config as SqlConfig } from 'mssql'
import type { UsageEvent } from './usage.js'

export function settings(file = new URL('../.private/sql.json', import.meta.url)): SqlConfig {
  const { server, user, password } = JSON.parse(readFileSync(file, 'utf8'))
  if (typeof server !== 'string' || !/^(?:tcp:)?192\.168\.10\.203(?:,1433)?$/i.test(server) ||
      typeof user !== 'string' || !user.trim() || typeof password !== 'string' || !password.trim()) {
    throw new Error('插件 SQL 配置无效')
  }
  return {
    server: '192.168.10.203', port: 1433, database: 'hbcshdb', user, password,
    connectionTimeout: 15000, requestTimeout: 15000,
    pool: { min: 0, max: 2, idleTimeoutMillis: 30000 },
    options: { encrypt: true, trustServerCertificate: true, useUTC: true, appName: 'JiangBot ModelTokenUsage' }
  }
}

type Driver = typeof import('mssql')

// Each INSERT commits independently. Replaying a partially committed batch is safe.
export function bindBatch(driver: Driver, request: Request, rows: UsageEvent[]) {
  if (!rows.length || rows.length > 20) throw new Error('无效批次大小')
  return rows.map((row, i) => {
    request.input('event' + i, driver.UniqueIdentifier, row.eventId)
      .input('employee' + i, driver.NVarChar(64), row.employeeNo)
      .input('login' + i, driver.NVarChar(128), row.windowsLogin)
      .input('session' + i, driver.NVarChar(128), row.sessionId)
      .input('model' + i, driver.NVarChar(256), row.modelName)
      .input('kind' + i, driver.VarChar(32), row.requestKind)
      .input('used' + i, driver.DateTime2(3), new Date(row.usedAtUtc))
      .input('input' + i, driver.BigInt, row.inputTokens)
      .input('output' + i, driver.BigInt, row.outputTokens)
      .input('read' + i, driver.BigInt, row.cacheReadTokens)
      .input('write' + i, driver.BigInt, row.cacheWriteTokens)
      .input('total' + i, driver.BigInt, row.totalTokens)
    return `BEGIN TRY
      INSERT INTO [dbo].[ModelTokenUsage]
        (EventId, EmployeeNo, WindowsLogin, SessionId, ModelName, RequestKind,
         UsedAtUtc, InputTokens, OutputTokens, CacheReadTokens, CacheWriteTokens, TotalTokens)
      VALUES (@event${i}, @employee${i}, @login${i}, @session${i}, @model${i}, @kind${i},
              @used${i}, @input${i}, @output${i}, @read${i}, @write${i}, @total${i});
    END TRY
    BEGIN CATCH
      IF ERROR_NUMBER() NOT IN (2601, 2627)
        OR CHARINDEX('UQ_ModelTokenUsage_EventId', ERROR_MESSAGE()) = 0
      BEGIN
        ;THROW;
      END;
    END CATCH;`
  }).join('\n')
}

export function sqlWriter(config: SqlConfig, warn: (s: string) => void) {
  let pool: ConnectionPool | undefined
  let driver: Driver
  return {
    async write(rows: UsageEvent[]) {
      if (!pool) {
        driver = createRequire(import.meta.url)('./driver.cjs')
        pool = new driver.ConnectionPool(config)
        pool.on('error', () => warn('SQL 连接池异常'))
      }
      if (!pool.connected) await pool.connect()
      const request = pool.request()
      await request.query(bindBatch(driver, request, rows))
    },
    async close() {
      await pool?.close()
    }
  }
}
