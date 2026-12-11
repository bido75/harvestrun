// Offstage smoke test: create a Mac sandbox, run two commands, always kill it.
// Run: npm run offstage:verify   (needs OFFSTAGE_API_KEY in the environment or .env)
import { Sandbox } from "offstage-cloud"

const checks = []
const check = (name, ok, detail) => { checks.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`) }

const sandbox = await Sandbox.create({ timeoutMs: 10 * 60_000, idleTimeoutMs: 2 * 60_000, name: "harvestrun-verify" })
let killed = false
try {
  check("sandbox id starts with sbx_", sandbox.id.startsWith("sbx_"), sandbox.id)
  const version = await sandbox.commands.run("sw_vers -productVersion")
  const v = version.stdout.trim()
  check("macOS version starts with 27", v.startsWith("27"), v)
  check("sw_vers exit code 0", version.exitCode === 0, `exit ${version.exitCode}`)
  const hello = await sandbox.commands.run('echo "hello from a mac"')
  check("echo prints hello from a mac", hello.stdout.trim() === "hello from a mac", hello.stdout.trim())
  check("echo exit code 0", hello.exitCode === 0, `exit ${hello.exitCode}`)
} finally {
  try { await sandbox.kill(); killed = true } catch (e) { console.error("kill failed:", e.code ?? e.message, e.requestId ?? "") }
  check("sandbox killed", killed, sandbox.id)
}
process.exit(checks.every((c) => c.ok) ? 0 : 1)
