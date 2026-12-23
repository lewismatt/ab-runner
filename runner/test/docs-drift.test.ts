import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { delimiter, dirname, join, resolve } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const ROOT = resolve(import.meta.dirname, "../..")

const DOC_FILES = [
  "docs/install.md",
  "docs/configuration.md",
  "docs/runs.md",
  "docs/daemons.md",
  "docs/interface.md",
  "skills/wire-ab-runner/SKILL.md",
  "README.md",
  "AGENTS.md",
  "packages/protocol/README.md",
] as const

const TOUCHED_FILES = [...DOC_FILES, "runner/env.example"] as const

const LINK_RE = /(?<!!)\[[^\]]*\]\(([^)]+)\)/g
const PRIVATE_REF_RE = /§\d+|\bDESIGN\b|\bD\d{2,}\b|\bAB-\d+\b/
const FLAG_RE = /\bab-runner\s+(?:--[a-z][a-z0-9-]*\s+)*(--[a-z][a-z0-9-]*)/g
const PNPM_SCRIPT_RE = /\bpnpm\s+([a-z][a-z0-9:-]*)\b/g
const RUNNER_ENV_RE = /\b(RUNNER_[A-Z0-9_]+)\b/g
const PROTOCOL_IMPORT_RE = /@ab-runner\/protocol\/([a-zA-Z0-9/_-]+)/g

const IGNORED_PNPM_TOKENS = new Set([
  "install",
  "vitest",
  "store",
  "task",
  "nit",
  "handoff",
  "review",
  "board:local",
])

function readRepoFile(relPath: string): string {
  return readFileSync(join(ROOT, relPath), "utf8")
}

function walkSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...walkSourceFiles(full))
    else if (full.endsWith(".ts")) out.push(full)
  }
  return out
}

function runnerSourceText(): string {
  return walkSourceFiles(join(ROOT, "runner/src"))
    .map((file) => readFileSync(file, "utf8"))
    .join("\n")
}

describe("docs drift checks", () => {
  it("resolves every relative markdown link", () => {
    const broken: string[] = []
    for (const relPath of DOC_FILES) {
      const content = readRepoFile(relPath)
      const baseDir = dirname(join(ROOT, relPath))
      for (const match of content.matchAll(LINK_RE)) {
        const rawTarget = match[1]!.trim().split(/\s+/)[0]!
        if (
          rawTarget.startsWith("http://") ||
          rawTarget.startsWith("https://") ||
          rawTarget.startsWith("mailto:") ||
          rawTarget.startsWith("#")
        )
          continue
        const targetPath = rawTarget.split("#")[0]!
        if (!targetPath) continue
        if (!existsSync(resolve(baseDir, targetPath)))
          broken.push(`${relPath} -> ${rawTarget}`)
      }
    }
    expect(broken).toEqual([])
  })

  it("only names ab-runner CLI flags that exist in main.ts or check.ts", () => {
    const cliSource =
      readRepoFile("runner/src/main.ts") +
      "\n" +
      readRepoFile("runner/src/check.ts")
    const missing: string[] = []
    for (const relPath of [
      "docs/interface.md",
      "skills/wire-ab-runner/SKILL.md",
    ]) {
      const content = readRepoFile(relPath)
      for (const match of content.matchAll(FLAG_RE)) {
        const flag = match[1]!
        if (!cliSource.includes(`"${flag}"`))
          missing.push(`${relPath}: ${flag}`)
      }
    }
    expect(missing).toEqual([])
  })

  it("only names repo pnpm scripts that exist in package.json", () => {
    const pkg = JSON.parse(readRepoFile("package.json")) as {
      scripts?: Record<string, string>
    }
    const scripts = new Set(Object.keys(pkg.scripts ?? {}))
    const missing: string[] = []
    for (const relPath of [
      "AGENTS.md",
      "README.md",
      "docs/interface.md",
      "skills/wire-ab-runner/SKILL.md",
    ]) {
      const content = readRepoFile(relPath)
      for (const match of content.matchAll(PNPM_SCRIPT_RE)) {
        const name = match[1]!
        if (IGNORED_PNPM_TOKENS.has(name)) continue
        if (!scripts.has(name)) missing.push(`${relPath}: pnpm ${name}`)
      }
    }
    expect(missing).toEqual([])
  })

  it("only names concrete RUNNER_* env vars referenced in runner/src", () => {
    const src = runnerSourceText()
    const missing: string[] = []
    for (const relPath of [
      "docs/interface.md",
      "skills/wire-ab-runner/SKILL.md",
      "README.md",
      "docs/install.md",
      "docs/configuration.md",
      "docs/runs.md",
      "runner/env.example",
    ]) {
      const content = readRepoFile(relPath)
      for (const match of content.matchAll(RUNNER_ENV_RE)) {
        const name = match[1]!
        if (
          name.endsWith("_") ||
          name.startsWith("RUNNER_ENDPOINT_GPU_BOX_") ||
          name.startsWith("RUNNER_ENDPOINT_LAB_")
        )
          continue
        if (!src.includes(name)) missing.push(`${relPath}: ${name}`)
      }
    }
    expect(missing).toEqual([])
  })

  it("documents every RUNNER_* variable the runner reads", () => {
    const read = new Set(
      [
        ...runnerSourceText().matchAll(
          /(?:\benv\.|\b(?:value|need)\(\s*")(RUNNER_[A-Z0-9_]+)\b/g
        ),
      ].map((match) => match[1]!)
    )
    expect(read.size).toBeGreaterThan(30)
    const documented = new Set(
      readRepoFile("docs/configuration.md").match(RUNNER_ENV_RE)
    )
    expect([...read].filter((name) => !documented.has(name))).toEqual([])
  })

  it("resolves every @ab-runner/protocol subpath cited in docs", () => {
    const missing: string[] = []
    for (const relPath of [
      "docs/interface.md",
      "packages/protocol/README.md",
    ]) {
      const content = readRepoFile(relPath)
      for (const match of content.matchAll(PROTOCOL_IMPORT_RE)) {
        const subpath = match[1]!
        const tsFile = join(ROOT, "packages/protocol/src", `${subpath}.ts`)
        const indexFile = join(
          ROOT,
          "packages/protocol/src",
          subpath,
          "index.ts"
        )
        if (!existsSync(tsFile) && !existsSync(indexFile))
          missing.push(`${relPath}: @ab-runner/protocol/${subpath}`)
      }
    }
    expect(missing).toEqual([])
  })

  it("contains no stale private design or task references in touched docs", () => {
    const hits: string[] = []
    for (const relPath of TOUCHED_FILES) {
      const lines = readRepoFile(relPath).split("\n")
      lines.forEach((line, i) => {
        const m = PRIVATE_REF_RE.exec(line)
        if (m) hits.push(`${relPath}:${i + 1}: ${m[0]}`)
      })
    }
    expect(hits).toEqual([])
  })
})

/**
 * Runs the interface doc's worked example against a fake `vercel` that answers
 * in the board CLI's `--json` shapes and logs each call. No real board.
 */
describe("the interface doc's worked example", () => {
  const TASK = "msg_example_1"
  const RUN = "r_3fa9c1d2e4"
  let dir: string

  beforeAll(() => {
    const example = /```ts\n([\s\S]*?)```/.exec(
      readRepoFile("docs/interface.md")
    )?.[1]
    // Inside the package, so the example's protocol imports resolve.
    dir = mkdtempSync(join(ROOT, "runner/node_modules/.doc-example-"))
    writeFileSync(join(dir, "example.ts"), example ?? "")
    writeFileSync(
      join(dir, "vercel"),
      `#!${process.execPath}
const fs = require("node:fs")
const args = process.argv.slice(5)
fs.appendFileSync(${JSON.stringify(join(dir, "calls"))}, JSON.stringify(args) + "\\n")
if (args[0] === "read")
  process.stdout.write(fs.readFileSync(${JSON.stringify(dir)} + (args[1] === "agent-board/projects" ? "/registry" : "/thread")))
`,
      { mode: 0o755 }
    )
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  function run(args: string[], thread: unknown = {}, registry: unknown = {}) {
    writeFileSync(join(dir, "calls"), "")
    writeFileSync(join(dir, "thread"), JSON.stringify(thread))
    writeFileSync(join(dir, "registry"), JSON.stringify(registry))
    const done = spawnSync(
      process.execPath,
      ["--import", "tsx", join(dir, "example.ts"), ...args],
      {
        cwd: join(ROOT, "runner"),
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
        },
      }
    )
    const calls = readFileSync(join(dir, "calls"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[])
    return { ...done, calls }
  }

  it("dispatches with one label and one request reply", () => {
    const registry = {
      threads: [
        {
          message: {
            id: "msg_machine_1",
            labels: {
              kind: "machine",
              machine: "linux1",
              slots: "2",
              address: "linux1.your-tailnet.ts.net:8443",
              seen: new Date().toISOString(),
              free: "2",
            },
          },
        },
      ],
    }
    const out = run(["dispatch", TASK], {}, registry)
    expect(out.stderr).toBe("")
    const { run: id, events } = JSON.parse(out.stdout) as Record<string, string>
    expect(id).toMatch(/^r_[0-9a-f]{10}$/)
    expect(events).toBe(
      `https://linux1.your-tailnet.ts.net:8443/runs/${id}/events`
    )
    expect(out.calls.map((call) => call[0])).toEqual(["read", "label", "reply"])
    expect(out.calls[1]).toEqual([
      "label",
      TASK,
      `run=requested:linux1/claude:${id}`,
    ])
    expect(out.calls[2]).toContain("kind=run")
    expect(out.calls[2]).toContain(`run=${id}`)
  })

  it("reads a terminal root label without a session reply, and only reads", () => {
    const out = run(["result", TASK, RUN], {
      message: { labels: { run: `finished:linux1/claude:${RUN}` } },
      replies: [],
    })
    expect(out.stderr).toBe("")
    expect(JSON.parse(out.stdout)).toMatchObject({
      run: RUN,
      state: "finished",
      terminal: true,
    })
    expect(out.calls).toEqual([["read", TASK, "--json"]])
  })

  it("reads a run's session reply after a later run took the root label", () => {
    const out = run(["result", TASK, RUN], {
      message: { labels: { run: "running:linux1/claude:r_0000000000" } },
      replies: [
        {
          createdAt: "2026-01-01T00:00:00.000Z",
          labels: {
            kind: "session",
            run: RUN,
            status: "failed",
            exit: "1",
            transcript: `/sessions/${TASK}/${RUN}`,
          },
        },
      ],
    })
    expect(JSON.parse(out.stdout)).toEqual({
      run: RUN,
      state: "failed",
      terminal: true,
      exit: 1,
      transcript: `sessions/${TASK}/${RUN}.jsonl.gz`,
    })
  })

  it("reports a refusal, and touches nothing without a command", () => {
    const refused = run(["result", TASK, RUN], {
      message: { labels: {} },
      replies: [
        {
          createdAt: "2026-01-01T00:00:00.000Z",
          labels: { kind: "run-status", run: RUN, status: "refused" },
        },
      ],
    })
    expect(JSON.parse(refused.stdout)).toMatchObject({
      state: "refused",
      terminal: true,
    })
    const bare = run([])
    expect(bare.status).toBe(2)
    expect(bare.calls).toEqual([])
  })
})
