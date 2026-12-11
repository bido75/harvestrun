// Build HarvestRun for the iOS Simulator on an Offstage Mac sandbox, launch it, and bring back a screenshot + logs.
//
//   npm run offstage:ios               (key from the shell env or .env, see .env.example)
//
// Env:
//   OFFSTAGE_API_KEY        required, sk_offstage_… (never commit it)
//   OFFSTAGE_API_URL        optional, defaults to https://api.offstage.cloud
//   OFFSTAGE_IOS_DEVICE     simulator model (default "iPhone 18 Pro")
//   OFFSTAGE_IOS_RUNTIME    simulator runtime id fragment (default "iOS-27-2")
//   OFFSTAGE_IOS_CONFIG     Release (default, JS bundled into the app) or Debug (needs a reachable Metro server)
//   OFFSTAGE_KEEP_SANDBOX   1 = leave the sandbox open and print its id (it still closes after 15 min idle)
//   EXPO_PUBLIC_API_URL     baked into the JS bundle; point it at a public API to get past the loading screen
//
// Output goes to ./offstage-out (screenshot.png, xcodebuild.log, pod-install.log, summary.json).
// The sandbox is killed in `finally` and on SIGINT/SIGTERM, so a failed or cancelled run does not keep billing.
// This touches nothing in the app: ios/ is generated on the Mac by `expo prebuild` and never comes back.
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Sandbox } from "offstage-cloud"

const DEVICE = process.env.OFFSTAGE_IOS_DEVICE || "iPhone 18 Pro"
const RUNTIME = process.env.OFFSTAGE_IOS_RUNTIME || "iOS-27-2"
const CONFIG = process.env.OFFSTAGE_IOS_CONFIG || "Release"
const KEEP = process.env.OFFSTAGE_KEEP_SANDBOX === "1"
const OUT = "offstage-out"
const BUNDLE_ID = JSON.parse(readFileSync("app.json", "utf8")).expo.ios.bundleIdentifier
// The Mac has Ruby 2.6 and no Homebrew, which current CocoaPods can't use: install Homebrew's portable Ruby 3.4 into the sandbox home.
const RUBY_URL = "https://github.com/Homebrew/homebrew-portable-ruby/releases/download/3.4.5/portable-ruby-3.4.5.arm64_big_sur.bottle.tar.gz"
const RUBY_ENV = 'R=$(echo ~/prb/portable-ruby/*/bin); export GEM_HOME=~/gems PATH=~/gems/bin:$R:$PATH LANG=en_US.UTF-8'

const t0 = Date.now()
const log = (msg) => console.log(`[offstage ${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s] ${msg}`)
const summary = { device: DEVICE, runtime: RUNTIME, configuration: CONFIG, steps: [] }

// Pack the working tree. .env* stays home: it holds secrets.
// tar is called by absolute path (bsdtar ships in System32 on Windows 10+), never looked up through PATH.
const TAR = process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "/usr/bin/tar"
const tgz = join(tmpdir(), `harvestrun-src-${process.pid}.tgz`)
execFileSync(TAR, ["-czf", tgz, "--exclude=.git", "--exclude=.env*", "--exclude=node_modules", "--exclude=ios", "--exclude=android",
  "--exclude=.expo", "--exclude=.storage", "--exclude=dist", `--exclude=${OUT}`, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } })
const archive = readFileSync(tgz)
rmSync(tgz)

async function createSandbox() {
  for (let waited = 0; ; waited += 15) {
    try {
      return await Sandbox.create({ name: "harvestrun-ios", timeoutMs: 60 * 60_000, idleTimeoutMs: (KEEP ? 15 : 3) * 60_000 })
    } catch (error) {
      if (error.code !== "no-capacity" || waited >= 10 * 60) throw error
      log(`${error.code}, retrying in 15 s`)
      await new Promise((r) => setTimeout(r, 15_000))
    }
  }
}

const sandbox = await createSandbox()
let killing = null
const kill = () => (killing ??= sandbox.kill().then(() => log(`killed ${sandbox.id}`)))
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) process.once(signal, () => kill().finally(() => process.exit(code)))

async function step(name, cmd, timeoutMin = 10) {
  log(`${name}…`)
  const r = await sandbox.commands.run(cmd, { cwd: "src", envs: { CI: "1", EXPO_PUBLIC_API_URL: process.env.EXPO_PUBLIC_API_URL || "" }, timeoutMs: timeoutMin * 60_000 })
  summary.steps.push({ name, exitCode: r.exitCode, timedOut: r.timedOut, seconds: Math.round(r.durationMs / 1000) })
  if (r.exitCode !== 0) {
    console.error(r.stdout.slice(-4000), r.stderr.slice(-4000))
    throw new Error(`${name} failed (exit ${r.exitCode}${r.timedOut ? ", timed out" : ""})`)
  }
  return r.stdout
}

async function fetchOut(remote, local) {
  try { writeFileSync(join(OUT, local), await sandbox.files.read(`src/${remote}`, { format: "bytes" })) } catch { /* file was never written */ }
}

let code = 1
mkdirSync(OUT, { recursive: true })
try {
  log(`sandbox ${sandbox.id}, source ${(archive.length / 2 ** 20).toFixed(1)} MiB`)
  summary.sandbox = sandbox.id
  await sandbox.files.write("src.tgz", archive)
  await sandbox.commands.run("mkdir -p src && tar -xzf src.tgz -C src && rm src.tgz")

  summary.macos = (await step("macOS version", "sw_vers -productVersion")).trim()
  summary.xcode = (await step("Xcode version", "xcodebuild -version | head -1")).trim()
  await step("npm ci", "npm ci --no-audit --no-fund > npm-ci.log 2>&1", 15)
  await step("expo prebuild (ios)", "npx expo prebuild --platform ios --no-install > prebuild.log 2>&1", 10)
  await step("portable Ruby + CocoaPods", `cd ~ && curl -fsSL -o pr.tgz ${RUBY_URL} && mkdir -p prb && tar -xzf pr.tgz -C prb && rm pr.tgz && ${RUBY_ENV} && gem install --no-document cocoapods > ~/gem.log 2>&1 && pod --version`, 10)
  await step("pod install", `${RUBY_ENV} && cd ios && pod install > ../pod-install.log 2>&1`, 20)
  await step(`xcodebuild ${CONFIG} for simulator`, `set -o pipefail; xcodebuild -workspace ios/HarvestRun.xcworkspace -scheme HarvestRun -configuration ${CONFIG} -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' -derivedDataPath build CODE_SIGNING_ALLOWED=NO > xcodebuild.log 2>&1`, 30)

  const udid = (await step("pick simulator", `xcrun simctl list devices available -j | python3 -c 'import json,sys
d=json.load(sys.stdin)["devices"]
print(next(x["udid"] for k,v in d.items() if "${RUNTIME}" in k for x in v if x["name"]=="${DEVICE}"))'`)).trim()
  summary.udid = udid
  await step("boot simulator", `xcrun simctl boot ${udid} && xcrun simctl bootstatus ${udid} -b > /dev/null`, 5)
  await step("install app", `xcrun simctl install ${udid} build/Build/Products/${CONFIG}-iphonesimulator/HarvestRun.app`, 5)
  await step("launch app", `xcrun simctl launch ${udid} ${BUNDLE_ID} && sleep 15`, 3)
  await step("screenshot", `xcrun simctl io ${udid} screenshot screenshot.png && xcrun simctl spawn ${udid} log show --last 2m --predicate 'process == "HarvestRun"' --style compact > app.log 2>&1 || true`, 3)
  code = 0
} catch (error) {
  console.error(`[offstage] ${error.code ? `${error.code}: ` : ""}${error.message}${error.requestId ? ` (requestId ${error.requestId})` : ""}`)
} finally {
  for (const f of ["screenshot.png", "xcodebuild.log", "pod-install.log", "prebuild.log", "npm-ci.log", "app.log"]) await fetchOut(f, f)
  summary.ok = code === 0
  summary.seconds = Math.round((Date.now() - t0) / 1000)
  writeFileSync(join(OUT, "summary.json"), JSON.stringify(summary, null, 2))
  if (KEEP) log(`kept ${sandbox.id} open (closes after 15 min idle); kill it with: node -e "import('offstage-cloud').then(m=>m.Sandbox.kill('${sandbox.id}'))"`)
  else await kill()
}
log(code === 0 ? `done, see ./${OUT}/screenshot.png` : `failed, logs in ./${OUT}`)
process.exit(code)
