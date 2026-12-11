import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { settings } from '../dist/sql.js'

try { settings() } catch { throw new Error('请先提供有效的 .private/sql.json') }
const { scripts, devDependencies, files, ...manifest } = JSON.parse(readFileSync('package.json', 'utf8'))
const output = resolve('release/intranet', manifest.name + '-' + manifest.version + '-intranet.tgz')
mkdirSync('release/intranet', { recursive: true })
const stage = mkdtempSync('.private/stage-')
try {
  const dir = join(stage, 'package')
  mkdirSync(join(dir, 'dist'), { recursive: true })
  mkdirSync(join(dir, '.private'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, 2))
  for (const file of ['cordis.patch.yml', '.private/sql.json', 'dist/driver.cjs',
    'dist/THIRD-PARTY.txt', 'dist/index.js', 'dist/usage.js', 'dist/outbox.js', 'dist/sql.js']) {
    copyFileSync(file, join(dir, file))
  }
  execFileSync('tar', ['-czf', output, '-C', stage, 'package'], { windowsHide: true })
  console.log('仅限内网分发，安装包含 SQL 凭据。\n' + output)
} finally {
  rmSync(stage, { recursive: true, force: true })
}
