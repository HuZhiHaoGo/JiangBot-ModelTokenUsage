import { build } from 'esbuild'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'

// A local DSH install should not need npm registry access to resolve the SQL driver.
const result = await build({
  entryPoints: ['mssql'], bundle: true, platform: 'node', format: 'cjs',
  target: 'node22', outfile: 'dist/driver.cjs', metafile: true, keepNames: true
})
const packages = new Set(Object.keys(result.metafile.inputs).map(path =>
  path.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)/)?.[1]).filter(Boolean))
const notices = [...packages].sort().map(dir => {
  const { name, version } = JSON.parse(readFileSync(dir + '/package.json', 'utf8'))
  const license = readdirSync(dir).find(file => /^licen[cs]e(\.|$)/i.test(file))
  if (!license) throw new Error('缺少第三方许可文件 ' + name)
  return name + '@' + version + '\n' + readFileSync(dir + '/' + license, 'utf8')
})
writeFileSync('dist/THIRD-PARTY.txt', notices.join('\n\n'))
