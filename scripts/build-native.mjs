// Builds native/wbclip.node with MSVC (Visual Studio 2022 Build Tools).
// No node-gyp/Python needed: the addon resolves Node-API from the host process at runtime.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(root, 'src', 'native', 'wbclip.cc')
const outDir = join(root, 'native')
const out = join(outDir, 'wbclip.node')

if (process.platform !== 'win32') {
  console.log('build-native: not Windows, skipping')
  process.exit(0)
}
if (process.argv.includes('--if-missing') && existsSync(out) && statSync(out).mtimeMs >= statSync(src).mtimeMs) {
  process.exit(0)
}

const vswhere = join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
const install = execFileSync(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], {
  encoding: 'utf8'
}).trim()
if (!install) throw new Error('MSVC not found: install "Visual Studio 2022 Build Tools" with the C++ workload')
const vcvars = join(install, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat')

mkdirSync(outDir, { recursive: true })
const cl = [
  'cl /nologo /O2 /EHsc /std:c++17 /utf-8 /W3 /MT /LD',
  `"${src}"`,
  `/Fe:"${out}"`,
  `/Fo:"${join(outDir, 'wbclip.obj')}"`,
  '/link /NOLOGO user32.lib shell32.lib ole32.lib uuid.lib kernel32.lib crypt32.lib'
].join(' ')
execFileSync('cmd.exe', ['/d', '/s', '/c', `"call "${vcvars}" >nul && ${cl}"`], { stdio: 'inherit', windowsVerbatimArguments: true })
console.log(`build-native: ${out}`)
