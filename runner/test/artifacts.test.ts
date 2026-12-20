import {
  mkdirSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { isArtifactListing } from "@agent-board/protocol/runs/artifacts"
import {
  artifactHeaders,
  artifactToken,
  checkArtifactToken,
  excludeArtifactsFolder,
  isServableArtifact,
  scanArtifacts,
} from "../src/web/artifacts"
import { writeWorktreeRecord } from "../src/web/files"
import { startRunnerServer, type RunningWebServer } from "../src/web/server"

const RUN = "r_0123456789"
const OTHER = "r_abcdef0123"
const BOARD_ORIGIN = "https://board.example.com"
const SECRET = Buffer.alloc(32, 7)

let dir: string
let wt: string
let logDir: string
let web: RunningWebServer

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "runner-artifacts-"))
  const repos = join(dir, "repos")
  logDir = join(dir, "runs")
  wt = join(repos, "agent-board.wt", "claude", "ab-72-artifacts")
  const outside = join(dir, "outside")
  mkdirSync(join(wt, ".agent-board", "artifacts", "shots"), { recursive: true })
  mkdirSync(join(wt, "preview", "assets"), { recursive: true })
  mkdirSync(join(wt, "src"), { recursive: true })
  mkdirSync(logDir, { recursive: true })
  mkdirSync(outside)
  writeFileSync(join(outside, "secret.txt"), "not yours\n")

  writeFileSync(
    join(wt, ".agent-board", "artifacts", "shots", "after.png"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2])
  )
  writeFileSync(
    join(wt, ".agent-board", "artifacts", "notes.md"),
    "# Notes\nAPI_KEY=abcdefghijklmnop1234\n"
  )
  writeFileSync(join(wt, ".agent-board", "artifacts", ".hidden"), "x")
  symlinkSync(
    join(outside, "secret.txt"),
    join(wt, ".agent-board", "artifacts", "escape.txt")
  )
  writeFileSync(
    join(wt, "preview", "index.html"),
    '<link rel="stylesheet" href="assets/site.css"><h1>Hi</h1>'
  )
  writeFileSync(join(wt, "preview", "assets", "site.css"), "h1{color:red}")
  writeFileSync(join(wt, "report.pdf"), "%PDF-1.4\n")
  writeFileSync(join(wt, "src", "app.ts"), "export const x = 1\n")
  writeFileSync(
    join(wt, ".agent-board", "artifacts.json"),
    JSON.stringify({
      artifacts: [
        { path: "preview/index.html", title: "Preview" },
        { path: "report.pdf", title: "  Report  " },
        "missing.png",
        { path: "../outside/secret.txt" },
        { path: "src" },
      ],
    })
  )

  writeWorktreeRecord(logDir, {
    run: RUN,
    path: wt,
    branch: "ab-72-artifacts",
    baseRef: "origin/main",
  })

  web = await startRunnerServer(
    { kind: "tcp", host: "127.0.0.1", port: 0 },
    {
      machine: "linux1",
      version: "0.1.0",
      logDir,
      reposDir: repos,
      boardOrigin: BOARD_ORIGIN,
      state: () => ({ slots: 2, free: 2, running: [], waiting: [] }),
      activeLog: () => null,
      isProxy: () => true,
      artifactSecret: SECRET,
    }
  )
})

afterAll(async () => {
  await web?.close()
  rmSync(dir, { recursive: true, force: true })
})

const url = (path: string) => `http://127.0.0.1:${web.port}${path}`

describe("scanning a worktree for artifacts (AB-72)", () => {
  it("lists the artifacts folder and the manifest, skipping what isn't a file inside", () => {
    const scan = scanArtifacts(wt)
    const paths = scan.artifacts.map((a) => a.path).sort()
    expect(paths).toEqual([
      ".agent-board/artifacts/notes.md",
      ".agent-board/artifacts/shots/after.png",
      "preview/index.html",
      "report.pdf",
    ])
    const byPath = Object.fromEntries(scan.artifacts.map((a) => [a.path, a]))
    expect(byPath["preview/index.html"]).toMatchObject({
      kind: "html",
      title: "Preview",
      source: "manifest",
    })
    expect(byPath["report.pdf"]).toMatchObject({ kind: "pdf", title: "Report" })
    expect(byPath[".agent-board/artifacts/shots/after.png"]).toMatchObject({
      kind: "image",
      source: "folder",
      size: 7,
    })
    expect(scan.problems).toEqual([
      "Entry 4 has no usable path inside the worktree.",
      "missing.png is listed in .agent-board/artifacts.json but isn't a file in the worktree.",
      "src is listed in .agent-board/artifacts.json but isn't a file in the worktree.",
    ])
  })

  it("is empty, with no problems, when nothing is marked", () => {
    const empty = mkdtempSync(join(dir, "empty-"))
    expect(scanArtifacts(empty)).toEqual({
      artifacts: [],
      problems: [],
      truncated: false,
    })
  })

  it("serves only marked files, the artifacts folder, and an HTML preview's own folder", () => {
    const { artifacts } = scanArtifacts(wt)
    expect(isServableArtifact(artifacts, "report.pdf")).toBe(true)
    expect(isServableArtifact(artifacts, "preview/assets/site.css")).toBe(true)
    expect(isServableArtifact(artifacts, ".agent-board/artifacts/x.png")).toBe(
      true
    )
    expect(isServableArtifact(artifacts, "src/app.ts")).toBe(false)
    expect(isServableArtifact(artifacts, ".agent-board/artifacts.json")).toBe(
      false
    )
  })
})

describe("capability tokens", () => {
  it("are per run and checked exactly", () => {
    const token = artifactToken(SECRET, RUN)
    expect(token).toMatch(/^[0-9a-f]{32}$/)
    expect(checkArtifactToken(SECRET, RUN, token)).toBe(true)
    expect(checkArtifactToken(SECRET, OTHER, token)).toBe(false)
    expect(checkArtifactToken(Buffer.alloc(32, 8), RUN, token)).toBe(false)
    expect(checkArtifactToken(SECRET, RUN, token.toUpperCase())).toBe(false)
  })
})

describe("artifact headers", () => {
  it("sandboxes HTML, with scripts but no same origin, no network, framed only by the board", () => {
    const h = artifactHeaders(
      "preview/index.html",
      BOARD_ORIGIN,
      "linux1.ts.net"
    )
    const csp = h["content-security-policy"]
    expect(csp).toMatch(/^sandbox allow-scripts;/)
    expect(csp).not.toContain("allow-same-origin")
    expect(csp).not.toContain("allow-top-navigation")
    expect(csp).toContain("connect-src 'none'")
    expect(csp).toContain("form-action 'none'")
    expect(csp).toContain(`frame-ancestors ${BOARD_ORIGIN}`)
    expect(h["content-type"]).toBe("text/html; charset=utf-8")
    expect(h["x-content-type-options"]).toBe("nosniff")
  })

  it("gives images (SVG too) a script-less sandbox and lets PDFs use the viewer", () => {
    expect(
      artifactHeaders("a.svg", BOARD_ORIGIN, null)["content-security-policy"]
    ).toMatch(/^sandbox; default-src 'none'/)
    expect(
      artifactHeaders("a.pdf", BOARD_ORIGIN, null)["content-security-policy"]
    ).toBe(`frame-ancestors ${BOARD_ORIGIN}`)
  })
})

describe("GET /runs/:id/artifacts", () => {
  it("lists the run's artifacts with a capability base, for the board only", async () => {
    const res = await fetch(url(`/runs/${RUN}/artifacts`), {
      headers: { origin: BOARD_ORIGIN },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("access-control-allow-origin")).toBe(BOARD_ORIGIN)
    const body = await res.json()
    expect(isArtifactListing(body)).toBe(true)
    expect(body.base).toBe(
      `/runs/${RUN}/artifacts/${artifactToken(SECRET, RUN)}/`
    )
    expect(body.artifacts).toHaveLength(4)

    const other = await fetch(url(`/runs/${RUN}/artifacts`), {
      headers: { origin: "https://evil.example" },
    })
    expect(other.status).toBe(403)
  })

  it("says when the run has no worktree record", async () => {
    const res = await fetch(url(`/runs/${OTHER}/artifacts`), {
      headers: { origin: BOARD_ORIGIN },
    })
    expect(res.status).toBe(404)
    expect((await res.json()).error).toBe("worktree_not_found")
  })
})

describe("GET /runs/:id/artifacts/<token>/<path>", () => {
  const base = () => `/runs/${RUN}/artifacts/${artifactToken(SECRET, RUN)}/`

  it("serves a marked HTML preview sandboxed, to a frame with no Origin", async () => {
    const res = await fetch(url(`${base()}preview/index.html`), {
      headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-security-policy")).toMatch(
      /^sandbox allow-scripts;/
    )
    expect(res.headers.get("x-frame-options")).toBeNull()
    expect(await res.text()).toContain("<h1>Hi</h1>")
  })

  it("serves a preview's own subresources and images cross-site", async () => {
    const css = await fetch(url(`${base()}preview/assets/site.css`), {
      headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" },
    })
    expect(css.status).toBe(200)
    expect(css.headers.get("cross-origin-resource-policy")).toBe("cross-origin")
    const png = await fetch(
      url(`${base()}.agent-board/artifacts/shots/after.png`)
    )
    expect(png.status).toBe(200)
    expect(png.headers.get("content-type")).toBe("image/png")
    expect(Buffer.from(await png.arrayBuffer())).toHaveLength(7)
  })

  it("masks secrets in text", async () => {
    const res = await fetch(url(`${base()}.agent-board/artifacts/notes.md`))
    const text = await res.text()
    expect(text).not.toContain("abcdefghijklmnop1234")
  })

  it("refuses a wrong token, another run's token, unmarked files and paths out", async () => {
    const bad = await fetch(
      url(`/runs/${RUN}/artifacts/${"0".repeat(32)}/report.pdf`)
    )
    expect(bad.status).toBe(404)
    const crossRun = await fetch(
      url(`/runs/${OTHER}/artifacts/${artifactToken(SECRET, RUN)}/report.pdf`)
    )
    expect(crossRun.status).toBe(404)
    expect((await fetch(url(`${base()}src/app.ts`))).status).toBe(404)
    expect(
      (await fetch(url(`${base()}.agent-board/artifacts/escape.txt`))).status
    ).toBe(403)
    expect(
      (await fetch(url(`${base()}preview%2F..%2F..%2F..%2Fetc%2Fpasswd`)))
        .status
    ).toBe(403)
    expect((await fetch(url(`${base()}.git/config`))).status).toBe(403)
  })

  it("still refuses requests that didn't come through the tailnet", async () => {
    const res = await fetch(url(`${base()}report.pdf`), {
      headers: { "tailscale-funnel-request": "1" },
    })
    expect(res.status).toBe(403)
  })
})

describe("keeping artifacts out of commits", () => {
  it("adds .agent-board/ to the clone's info/exclude once", () => {
    const clone = mkdtempSync(join(dir, "clone-"))
    mkdirSync(join(clone, ".git", "info"), { recursive: true })
    writeFileSync(join(clone, ".git", "info", "exclude"), "*.log")
    excludeArtifactsFolder(clone)
    excludeArtifactsFolder(clone)
    const text = readFileSync(join(clone, ".git", "info", "exclude"), "utf8")
    expect(text).toBe(
      "*.log\n# Agent Board run artifacts (AB-72)\n/.agent-board/\n"
    )
  })
})
