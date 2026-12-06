// Local SSH server for manual testing: node scripts/test-sshd.mts [port]
// user "tester", password "secret"; type "size" or "exit" in the shell.
import { startTestServer } from '../tests/helpers/testServer.ts'

const port = Number(process.argv[2] ?? 2222)
const s = await startTestServer({ port })
console.log(`test sshd listening on 127.0.0.1:${s.port} (tester / secret)`)
