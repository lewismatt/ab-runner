/**
 * Who is at the other end of a Unix socket connection (ABR-28).
 *
 * In the container install the runner makes the socket itself, in its home
 * volume, and the root `files` service brings Tailscale's requests to it
 * (`files-door.ts`). The socket's owner is then the runner's user, which every run shares,
 * so file permissions alone can't keep a run out. The kernel can: it records
 * the user of the process that called `connect()` (`SO_PEERCRED`; to that
 * process, the user that called `listen()`), and nothing
 * in a run can be root (no capabilities, no-new-privileges; root in a user
 * namespace of its own is still reported as the user that made it).
 *
 * Node can't read `SO_PEERCRED`, so `python3` does, on the same open socket.
 * It is called by its absolute path, isolated and with an empty environment:
 * a run can write the runner's `~/.local/bin`, never `/usr/bin`.
 */
import { spawn } from "node:child_process"
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs"
import { createServer, type Server, type Socket } from "node:net"
import { dirname } from "node:path"

export const PEER_PYTHON = "/usr/bin/python3"

/** `struct ucred` is pid, uid, gid. Prints the uid, and never reads or closes the connection. */
const PEER_SCRIPT = `import socket, struct
s = socket.socket(fileno=3)
print(struct.unpack("iII", s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[1])`

/** The uid at the other end of this Unix socket connection, or null when it can't be told. */
export function unixPeerUid(
  socket: Socket,
  timeoutMs = 5000
): Promise<number | null> {
  return new Promise((resolve) => {
    let output = ""
    const child = spawn(PEER_PYTHON, ["-I", "-S", "-c", PEER_SCRIPT], {
      cwd: "/",
      env: {} as NodeJS.ProcessEnv,
      // Descriptor 3, not 0-2: libuv makes those blocking, for the runner's copy too.
      stdio: ["ignore", "pipe", "ignore", socket],
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    })
    child.stdout?.on("data", (chunk) => (output += String(chunk)))
    child.on("error", () => resolve(null))
    child.on("close", (code) =>
      resolve(
        code === 0 && /^\d+\n$/.test(output) ? Number(output.trim()) : null
      )
    )
  })
}

/** Uids of open connections, for `defaultProxyCheck("unix")`. */
const peers = new WeakMap<object, number | null>()

/** The uid recorded when this connection was accepted; null when unknown. */
export function recordedPeerUid(socket: object): number | null {
  return peers.get(socket) ?? null
}

/**
 * Clears a socket a stopped runner left behind, and makes its folder. Refuses
 * to remove anything that isn't a socket.
 */
function preparePath(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    return
  }
  if (!stat.isSocket())
    throw new Error(`RUNNER_LISTEN: ${path} exists and isn't a socket`)
  unlinkSync(path)
}

/**
 * Listens on `path` (mode 0600) and hands each connection to `http` only once
 * the user that opened it is known. `close` ends the open connections too:
 * `http` never listens itself, so it doesn't keep track of them.
 */
export async function listenUnix(
  http: Server,
  path: string,
  peerUid: (socket: Socket) => Promise<number | null> = unixPeerUid
): Promise<{ close: () => Promise<void> }> {
  preparePath(path)
  const open = new Set<Socket>()
  // Paused until the peer is known, so no byte of a request is read before then.
  const server = createServer(
    { pauseOnConnect: true, allowHalfOpen: true },
    (socket) => {
      open.add(socket)
      socket.on("close", () => open.delete(socket))
      socket.on("error", () => socket.destroy())
      void peerUid(socket)
        .catch(() => null)
        .then((uid) => {
          if (socket.destroyed) return
          peers.set(socket, uid)
          http.emit("connection", socket)
          socket.resume()
        })
    }
  )
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    // The socket is made in listen(), so the mask covers its first moment too.
    const mask = process.umask(0o177)
    try {
      server.listen(path, () => {
        server.off("error", reject)
        resolve()
      })
    } finally {
      process.umask(mask)
    }
  })
  chmodSync(path, 0o600)
  return {
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        for (const socket of open) socket.destroy()
      }),
  }
}
