import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { describe, expect, it } from "vitest"

const ROOT = resolve(import.meta.dirname, "../..")

const DOC_FILES = [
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
