import { execFileSync, spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expect, it } from "vitest"
import pkg from "../package.json"

it("runs the bundle and board CLI outside the workspace with only Node on PATH", () => {
  execFileSync(process.execPath, ["scripts/package.mjs"], {
    cwd: resolve("runner"),
  })
  const scratch = mkdtempSync(join(tmpdir(), "runner-package-"))
  try {
    const install = join(scratch, "install")
    cpSync("runner/dist", install, { recursive: true, verbatimSymlinks: true })
    const path = join(scratch, "bin")
    mkdirSync(path)
    symlinkSync(process.execPath, join(path, "node"))
    const env = { PATH: path, HOME: scratch, NODE_ENV: "test" as const }
    const options = { cwd: scratch, env, encoding: "utf8" as const }
    const runner = join(install, "runner/src/main.mjs")
    expect(execFileSync(runner, ["--version"], options).trim()).toBe(
      pkg.version
    )
    expect(
      execFileSync(join(install, "bin/vb"), ["--version"], options).trim()
    ).toBe(pkg.dependencies["@vercel/board"])
    const check = spawnSync(runner, ["--check"], options)
    expect(check.status).toBe(1)
    expect(check.stderr).toBe("")
    expect(check.stdout).toMatch(/ok\s+node\s+Node 24/)
    expect(check.stdout).toMatch(/missing\s+pnpm\s/)
    expect(check.stdout).toMatch(/missing\s+claude\s/)
    expect(check.stdout).toContain("required check(s) failed.")

    // The check command in the run prompt must also work from an installed release.
    const pnpmCheck = spawnSync(
      "pnpm",
      ["--dir", join(install, "runner"), "start", "--check"],
      {
        ...options,
        env: {
          ...env,
          PATH: process.env.PATH,
          COREPACK_HOME:
            process.env.COREPACK_HOME ??
            join(homedir(), ".cache/node/corepack"),
        },
      }
    )
    expect(pnpmCheck.status).toBe(1)
    expect(pnpmCheck.stdout).toMatch(/ok\s+node\s+Node 24/)
    expect(pnpmCheck.stdout).toContain("required check(s) failed.")
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}, 30_000)
