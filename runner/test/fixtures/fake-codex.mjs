// A stand-in for `codex exec --json … -` in runner tests: like the real CLI it
// reads the prompt until stdin closes, replays recorded output, and exits
// after its one turn (1 when the turn failed, as `codex exec` does).
//
// - replay: everything, then exits
// - gate:   everything but the turn's end, waits for the file FAKE_GATE, then the end
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs"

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
const isEnd = (l) => /^turn\.(completed|failed)$/.test(JSON.parse(l).type)

if (process.env.FAKE_ENV_OUT)
  writeFileSync(process.env.FAKE_ENV_OUT, JSON.stringify(process.env))

let prompt = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => (prompt += chunk))
process.stdin.on("end", async () => {
  if (process.env.FAKE_PROMPT_OUT) {
    writeFileSync(process.env.FAKE_PROMPT_OUT, prompt)
    // Every turn's prompt, one JSON string a line.
    appendFileSync(
      process.env.FAKE_PROMPT_OUT + ".all",
      JSON.stringify(prompt) + "\n"
    )
  }
  for (const l of lines.filter((l) => !isEnd(l))) process.stdout.write(`${l}\n`)
  if (mode === "gate")
    while (!existsSync(process.env.FAKE_GATE))
      await new Promise((r) => setTimeout(r, 20))
  const end = lines.filter(isEnd)
  for (const l of end) process.stdout.write(`${l}\n`)
  process.exit(end.some((l) => JSON.parse(l).type === "turn.failed") ? 1 : 0)
})
