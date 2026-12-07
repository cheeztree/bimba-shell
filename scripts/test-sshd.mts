// Local SSH + SFTP server for manual testing: node scripts/test-sshd.mts [port]
// user "tester", password "secret". In the shell: "cd <dir>" (emits OSC 7), "size", "exit".
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startTestServer } from '../tests/helpers/testServer.ts'

const port = Number(process.argv[2] ?? 2222)
const root = mkdtempSync(join(tmpdir(), 'sshwb-demo-'))
const home = join(root, 'home', 'tester')
for (const d of ['progetti àè/sub dir', 'progetti àè/src', '.config', 'www-data/public/assets']) mkdirSync(join(home, d), { recursive: true })
mkdirSync(join(root, 'var', 'www', 'app', 'public'), { recursive: true })
writeFileSync(join(home, '.bashrc'), '# bashrc\n')
writeFileSync(join(home, 'leggimi ✓.txt'), 'ciao\n')
writeFileSync(join(home, 'progetti àè', 'composer.json'), '{}\n')
writeFileSync(join(home, 'progetti àè', 'package.json'), '{}\n')
writeFileSync(join(root, 'var', 'www', 'app', 'public', 'index.php'), '<?php\n')
const s = await startTestServer({
  port,
  // SSHWB_TEST_LATENCY=150: behaves like a far-away server (keys echoed 150 ms late)
  latencyMs: Number(process.env.SSHWB_TEST_LATENCY) || 0,
  sftp: {
    root,
    links: { '/home/tester/www': '/var/www/app', '/home/tester/link-rotto': '/non/esiste' },
    bigDirs: { '/home/tester/cinquantamila': 50_000 }
  }
})
console.log(`test sshd listening on 127.0.0.1:${s.port} (tester / secret), sftp root ${root}`)
