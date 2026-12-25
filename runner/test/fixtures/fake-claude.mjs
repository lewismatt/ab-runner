// A stand-in for `claude -p --input-format stream-json --output-format stream-json`
// in runner tests: it reads the first message, replays recorded output, and
// behaves as FAKE_MODE says.
//
// - replay: everything, then waits for stdin to close (the real CLI's way)
// - exit:   everything but the result, then exits 0: the CLI is gone with its
//           turn unended, so the run just ends (no carry-on, ABR-34)
// - gate:   everything but the result, waits for the file FAKE_GATE, then the
//           result, or exits as above when the file says "exit"
// - silent: nothing at all, and waits
//
// FAKE_BACKGROUND=<file> first starts a server in its own session, as an
// agent's backgrounded dev server is (AB-86), writes a file in TMPDIR, and
// writes the server's pid and port to <file> once it has connected to the
// server itself (`listening: true`), so a test needn't probe a port the run's
// teardown may already have closed. FAKE_EXIT_CODE sets exit's code.
import { spawn } from "node:child_process"
import {
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { connect } from "node:net"
import { join } from "node:path"
import { createInterface } from "node:readline"

if (process.argv.includes("resume") || process.argv.includes("--resume")) {
  writeFileSync(
    process.env.FAKE_PROMPT_OUT + ".args",
    JSON.stringify(process.argv.slice(2))
  )
}
const mode = process.env.FAKE_MODE ?? "replay"
const lines = readFileSync(process.env.FAKE_STREAM, "utf8")
  .split("\n")
  .filter(Boolean)
const result = lines.filter((l) => JSON.parse(l).type === "result")
const before = lines.filter((l) => JSON.parse(l).type !== "result")

if (process.env.FAKE_ENV_OUT)
  writeFileSync(process.env.FAKE_ENV_OUT, JSON.stringify(process.env))

if (process.env.FAKE_BACKGROUND) {
  const scratch = join(process.env.TMPDIR, "scratch.txt")
  writeFileSync(scratch, "scratch")
  const started = process.env.FAKE_BACKGROUND + ".started"
  const server = spawn(
    process.execPath,
    [
      "-e",
      `const s = require("node:net").createServer().listen(0, "127.0.0.1", () =>
         require("node:fs").writeFileSync(${JSON.stringify(started)},
           JSON.stringify({ pid: process.pid, port: s.address().port })))`,
    ],
    { detached: true, stdio: "ignore" }
  )
  server.unref()
  while (!existsSync(started)) await new Promise((r) => setTimeout(r, 20))
  const info = JSON.parse(readFileSync(started, "utf8"))
  info.listening = await new Promise((resolve) => {
    const socket = connect(info.port, "127.0.0.1")
    socket.on("connect", () => (socket.destroy(), resolve(true)))
    socket.on("error", () => resolve(false))
  })
  info.scratch = existsSync(scratch) ? scratch : null
  writeFileSync(started, JSON.stringify(info))
  renameSync(started, process.env.FAKE_BACKGROUND)
}

const input = createInterface({ input: process.stdin })
let first = true
input.on("line", async (line) => {
  if (!first) return
  first = false
  if (process.env.FAKE_PROMPT_OUT) {
    writeFileSync(process.env.FAKE_PROMPT_OUT, line)
    // Every turn's prompt, one JSON string a line.
    appendFileSync(
      process.env.FAKE_PROMPT_OUT + ".all",
      JSON.stringify(JSON.parse(line).message.content) + "\n"
    )
  }
  if (mode === "silent") return
  for (const l of before) process.stdout.write(`${l}\n`)
  if (mode === "gate") {
    while (!existsSync(process.env.FAKE_GATE))
      await new Promise((r) => setTimeout(r, 10))
  }
  if (
    mode === "exit" ||
    (mode === "gate" &&
      readFileSync(process.env.FAKE_GATE, "utf8").trim() === "exit")
  )
    process.exit(Number(process.env.FAKE_EXIT_CODE ?? 0))
  for (const l of result) process.stdout.write(`${l}\n`)
})
input.on("close", () => process.exit(0))
