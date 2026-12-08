// Wraps release/win-unpacked (from `electron-builder --win dir`) into release/BimbaShell-<version>-portable.exe
// with our own launcher (build/launcher.nsi): the app is unpacked once next to the exe instead of at every start.
// Uses the tools electron-builder downloads for itself (makensis, its Nsis7z plugin, 7za): the app is packed in a 7z
// the launcher unpacks with Nsis7z, like electron-builder's own portable exe does, but straight to its final folder.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const product = pkg.build?.productName ?? pkg.productName
const appDir = join(root, 'release', 'win-unpacked')
const appExe = `${product}.exe`
const outFile = join(root, 'release', `${product}-${pkg.version}-portable.exe`)

if (!existsSync(join(appDir, appExe))) throw new Error(`${join(appDir, appExe)} not found: run "electron-builder --win dir" first`)

// Each build gets its own folder, so a rebuild with the same version number is unpacked again.
const hash = createHash('sha256')
for (const f of [join('resources', 'app.asar'), appExe, join('resources', 'native', 'wbclip.node')]) {
  const p = join(appDir, f)
  if (existsSync(p)) hash.update(readFileSync(p))
}
const buildId = hash.digest('hex').slice(0, 8)

const [maj = 0, min = 0, patch = 0] = pkg.version.split(/[.+-]/).map((n) => Number.parseInt(n, 10) || 0)

const { getMakeNsisPath, getNsisPluginsPath } = require('app-builder-lib/out/toolsets/windows.js')
const { archive } = require('app-builder-lib/out/targets/archive.js')
const makensis = await getMakeNsisPath()
const pluginsDir = await getNsisPluginsPath()

// options of electron-builder's NSIS package: BCJ filter only, the one Nsis7z can decode
const app7z = join(root, 'release', `${product}-${pkg.version}-app.7z`)
rmSync(app7z, { force: true })
await archive('7z', app7z, appDir, { withoutDir: true, compression: 'normal', installTimeDecodable: true })

const defines = {
  VERSION: pkg.version,
  VI_VERSION: `${maj}.${min}.${patch}.0`,
  BUILD_ID: buildId,
  APP_7Z: app7z,
  PLUGINS_DIR: pluginsDir,
  APP_EXE: appExe,
  OUT_FILE: outFile,
  ICON: join(root, 'build', 'icon.ico')
}
execFileSync(makensis.path, ['-V2', '-INPUTCHARSET', 'UTF8', ...Object.entries(defines).map(([k, v]) => `-D${k}=${v}`), join(root, 'build', 'launcher.nsi')], {
  stdio: 'inherit',
  env: { ...process.env, ...makensis.env }
})
rmSync(app7z, { force: true })
console.log(`build-portable: ${outFile} (build ${buildId})`)
