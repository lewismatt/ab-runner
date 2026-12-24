import { spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createServer as createHttpServer, request } from "node:http"
import { createServer, type Server } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { defaultProxyCheck } from "../src/web/auth"
import {
  createRunnerHttpServer,
  startRunnerServer,
  type RunnerServerOptions,
} from "../src/web/server"
import { openFilesDoor } from "../src/web/files-door"
import { listenUnix } from "../src/web/unix-peer"

const BOARD_ORIGIN = "https://board.example.com"
const OWNER = "owner@example.com"
const RUN = "r_0123456789"
const uid = process.getuid!()

let dir: string
let path: string
const closers: (() => unknown)[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "runner-unix-"))
  path = join(dir, "state", "web.sock")
})
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  rmSync(dir, { recursive: true, force: true })
})

function options(
  overrides: Partial<RunnerServerOptions> = {}
): RunnerServerOptions {
  return {
    machine: "linux1",
    version: "0.1.0",
    logDir: join(dir, "runs"),
    reposDir: join(dir, "repos"),
    boardOrigin: BOARD_ORIGIN,
    state: () => ({ slots: 2, free: 2, running: [], waiting: [] }),
    activeLog: () => null,
    readOnly: true,
    ...overrides,
  }
}

/** The server as the container runs it, with the connecting user told by `peer`. */
async function serveFrom(
  peer: () => number | null,
  overrides: Partial<RunnerServerOptions> = {}
) {
  const { server } = createRunnerHttpServer({
    ...options(overrides),
    isProxy: defaultProxyCheck("unix"),
  })
  const listener = await listenUnix(server, path, async () => peer())
  closers.push(() => listener.close())
}

function ask(
  route: string,
  init: {
    method?: string
    headers?: Record<string, string>
    body?: string
    socket?: string
  } = {}
): Promise<{ status: number; body: string }> {
  return new Promise((done, reject) => {
    const req = request(
      {
        socketPath: init.socket ?? path,
        path: route,
        method: init.method ?? "GET",
        headers: init.headers,
        // The user is asked for per connection, so none is reused here.
        agent: false,
      },
      (res) => {
        let body = ""
        res.on("data", (chunk) => (body += String(chunk)))
        res.on("end", () => done({ status: res.statusCode ?? 0, body }))
      }
    )
    req.on("error", reject)
    req.end(init.body)
  })
}

/** Asks as another user, from another process. */
function askAs(user: number): Promise<string> {
  return new Promise((done) => {
    const child = spawn(
      "/usr/bin/python3",
      [
        "-I",
        "-c",
        `import socket,sys
s=socket.socket(socket.AF_UNIX)
s.connect(sys.argv[1])
s.sendall(b"GET /health HTTP/1.1\\r\\nHost: x\\r\\nConnection: close\\r\\n\\r\\n")
d=b""
while True:
  c=s.recv(4096)
  if not c: break
  d+=c
print(d.decode())`,
        path,
      ],
      { uid: user, gid: user, stdio: ["ignore", "pipe", "ignore"] }
    )
    let out = ""
    child.stdout.on("data", (chunk) => (out += String(chunk)))
    child.on("close", () => done(out))
  })
}

describe("the runner's own socket, for a container's host (ABR-28)", () => {
  it("answers Tailscale (root) and refuses every other user", async () => {
    let peer: number | null = 0
    await serveFrom(() => peer)
    const headers = { origin: BOARD_ORIGIN }
    expect((await ask("/health", { headers })).status).toBe(200)
    for (const other of [1001, 65534, null]) {
      peer = other
      const refused = await ask("/health", { headers })
      expect(refused.status).toBe(403)
      expect(JSON.parse(refused.body).reason).toBe("not_tailscale_proxy")
    }
  })

  it("keeps the origin and Funnel rules for root", async () => {
    await serveFrom(() => 0)
    const status = async (headers: Record<string, string>) =>
      (await ask("/health", { headers })).status
    expect(await status({ origin: "https://evil.example.com" })).toBe(403)
    expect(
      await status({ origin: BOARD_ORIGIN, "tailscale-funnel-request": "?1" })
    ).toBe(403)
  })

  it("asks the kernel who connected", async () => {
    const web = await startRunnerServer({ kind: "unix", path }, options())
    closers.push(() => web.close())
    expect(web.port).toBeNull()
    // This process stands where a run does: the socket's owner, and not root in CI.
    const res = await ask("/health", { headers: { origin: BOARD_ORIGIN } })
    expect(res.status).toBe(uid === 0 ? 200 : 403)
  })

  it.skipIf(uid !== 0)(
    "refuses another user's process even when it can open the socket",
    async () => {
      const web = await startRunnerServer({ kind: "unix", path }, options())
      closers.push(() => web.close())
      for (const open of [dir, join(dir, "state")]) chmodSync(open, 0o755)
      chmodSync(path, 0o666)
      expect(await askAs(0)).toContain("HTTP/1.1 200")
      expect(await askAs(1001)).toContain("not_tailscale_proxy")
    }
  )

  it("opens no network port, and the compose file publishes none", async () => {
    await serveFrom(() => 0)
    const lines = spawnSync("cat", ["/proc/net/unix"], { encoding: "utf8" })
    expect(lines.stdout).toContain(path)
    const compose = readFileSync(
      resolve(import.meta.dirname, "../../compose.yaml"),
      "utf8"
    )
    expect(compose).not.toMatch(/^\s*(ports|privileged):/m)
    const [runner, files] = compose
      .slice(0, compose.indexOf("\nvolumes:"))
      .split("\n  files:\n")
    for (const service of [runner, files]) {
      expect(service).toMatch(/no-new-privileges:true/)
      expect(service).toMatch(/cap_drop:\s+- ALL/)
    }
    // Tailscale's socket is where no run can put a link, and its service is
    // opt-in and can reach nothing but the runner's volume.
    expect(runner).not.toMatch(/network_mode|cap_add|- ab-runner-files:/)
    expect(files).toMatch(/profiles: \[files\]/)
    expect(files).toMatch(/network_mode: none/)
    expect(files!.match(/^ {6}- [\w./-]+:\/.*$/gm)).toEqual([
      "      - ab-runner-files:/door",
      "      - ab-runner-home:/runner:ro",
    ])
  })

  it("is read-only: no reply, Stop or Cancel, even from the owner", async () => {
    const controls: string[] = []
    await serveFrom(() => 0, {
      controlLogin: OWNER,
      control: (id) => controls.push(id) > 0,
    })
    const res = await ask(`/runs/${RUN}/control`, {
      method: "POST",
      headers: {
        origin: BOARD_ORIGIN,
        "tailscale-user-login": OWNER,
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "stop" }),
    })
    expect(res.status).toBe(405)
    expect(controls).toEqual([])
  })

  it("makes the socket for its own user only, and replaces one left behind", async () => {
    await serveFrom(() => 0)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(join(dir, "state")).mode & 0o777).toBe(0o700)
    // A killed runner leaves its socket; the next one takes the path over.
    await serveFrom(() => 0)
    expect((await ask("/health")).status).toBe(200)
  })

  it("never removes a file that isn't a socket", async () => {
    mkdirSync(join(dir, "state"))
    writeFileSync(path, "keep me")
    await expect(
      startRunnerServer({ kind: "unix", path }, options())
    ).rejects.toThrow(/isn't a socket/)
    expect(readFileSync(path, "utf8")).toBe("keep me")
  })

  it("reads no request before the user is known", async () => {
    let tell = (_: number | null) => {}
    let bytes = 0
    const http = createServer() as Server
    http.on("connection", (socket) =>
      socket.on("data", (d) => {
        bytes += d.length
        socket.end()
      })
    )
    const listener = await listenUnix(
      http,
      path,
      () => new Promise((done) => (tell = done))
    )
    closers.push(() => listener.close())
    const answer = ask("/health").catch(() => null)
    await new Promise((done) => setTimeout(done, 100))
    expect(bytes).toBe(0)
    tell(0)
    await answer
    expect(bytes).toBeGreaterThan(0)
  })
})

// The rest of it needs containers: `scripts/files-door-test.sh`, which CI runs.
describe("the door the host's Tailscale opens (ABR-28)", () => {
  /** A listener that keeps what it was sent, and answers `name`. */
  async function listener(name: string, at: string) {
    const got = { connections: 0, bytes: 0 }
    const server = createHttpServer((req, res) => {
      req.resume()
      req.on("end", () => res.end(`${name} ${req.method} ${req.url}`))
    })
    server.on("connection", (socket) => {
      got.connections += 1
      socket.on("data", (data: Buffer) => (got.bytes += data.length))
    })
    await new Promise<void>((done) => server.listen(at, done))
    closers.push(() => server.close())
    return got
  }

  async function openDoor(runnerUid: number, caller: number | null = 0) {
    mkdirSync(join(dir, "state"), { recursive: true })
    const door = join(dir, "door", "web.sock")
    const open = await openFilesDoor({
      door,
      runner: path,
      runnerUid,
      callerUid: async () => caller,
    })
    closers.push(() => open.close())
    return door
  }

  it("takes requests to the runner and answers back, whatever their size", async () => {
    const socket = await openDoor(uid)
    const got = await listener("runner", path)
    expect(await ask("/health", { socket })).toEqual({
      status: 200,
      body: "runner GET /health",
    })
    const body = "x".repeat(300_000)
    const res = await ask("/runs", { socket, method: "POST", body })
    expect(res.body).toBe("runner POST /runs")
    expect(got.bytes).toBeGreaterThan(body.length)
  })

  it("passes Tailscale's headers on, so the runner still refuses Funnel", async () => {
    const socket = await openDoor(uid)
    await serveFrom(() => 0)
    const status = async (headers: Record<string, string>) =>
      (await ask("/health", { socket, headers })).status
    expect(await status({ origin: BOARD_ORIGIN })).toBe(200)
    expect(
      await status({ origin: BOARD_ORIGIN, "tailscale-funnel-request": "?1" })
    ).toBe(403)
  })

  it("sends nothing to another listener a run linked the socket to", async () => {
    // The listener here is this process's; the runner is said to be another user.
    const socket = await openDoor(uid + 1)
    const other = join(dir, "docker.sock")
    const got = await listener("host-secret", other)
    symlinkSync(other, path)
    await expect(ask("/health", { socket })).rejects.toThrow()
    expect(got).toEqual({ connections: 1, bytes: 0 })
  })

  it("closes when the runner is gone, and answers again once it's back", async () => {
    const socket = await openDoor(uid)
    await expect(ask("/health", { socket })).rejects.toThrow()
    await listener("runner", path)
    expect((await ask("/health", { socket })).status).toBe(200)
  })

  it("opens for root only", async () => {
    mkdirSync(join(dir, "state"))
    const got = await listener("runner", path)
    for (const caller of [1001, null]) {
      const socket = await openDoor(uid, caller)
      await expect(ask("/health", { socket })).rejects.toThrow()
    }
    expect(got.connections).toBe(0)
  })
})
