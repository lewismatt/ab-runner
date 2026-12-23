/**
 * Tailscale proxy isolation, tailnet-only verification, and browser origin
 * checks for the runner's web server (DESIGN §14.7, D42, D48, AB-66).
 *
 * Three gates must all pass before any route runs:
 * 1. The connection came from Tailscale's local proxy (`tailscaled`, UID 0):
 *    - In production, systemd creates `/run/ab-runner/runner.sock`
 *      owned by `root:root` mode `0600` (`ab-runner.socket`) and hands
 *      the listening fd (`LISTEN_FDS`) to the runner (`User=agent`). The Linux
 *      kernel refuses `connect()` from any non-root local process, including
 *      every agent run sharing `User=agent`.
 *    - When bound on `127.0.0.1:<port>` instead, the runner checks
 *      `/proc/net/tcp` to verify the connecting loopback socket is in an active
 *      full-socket state (`ESTABLISHED`, `FIN_WAIT1`, `FIN_WAIT2` — never
 *      `TIME_WAIT` or `NEW_SYN_RECV`, whose kernel mini-sockets report UID 0)
 *      and is owned by UID 0 (`tailscaled`).
 *    - On a Unix socket the runner makes itself (the container install,
 *      ABR-28), the kernel's record of who connected must say UID 0
 *      (`unix-peer.ts`); every run shares the socket's owner.
 * 2. The request arrived over the private tailnet (`tailscale serve`), never
 *    public Tailscale Funnel (`Tailscale-Funnel-Request` is rejected with 403).
 *    Any device on the owner's tailnet (including tagged nodes without
 *    `Tailscale-User-Login`) is authenticated (D48).
 * 3. Browser origin rules:
 *    - Cross-origin requests (`Origin` header present) are accepted only from
 *      the board's exact configured production origin (`RUNNER_BOARD_ORIGIN`),
 *      including Private Network Access (`Access-Control-Request-Private-Network`)
 *      preflights. Any other `Origin` (including `null` from sandboxed frames
 *      or preview URLs) gets 403 with no CORS headers.
 *    - Requests with no `Origin` header are accepted only for direct top-level
 *      navigation / same-origin fallback views (`Sec-Fetch-Site` not cross-site
 *      unless `Sec-Fetch-Mode: navigate`), and carry
 *      `Cross-Origin-Resource-Policy: same-origin` with no `Access-Control-Allow-Origin`.
 */
import type { IncomingHttpHeaders, IncomingMessage } from "node:http"
import type { Socket } from "node:net"
import { readFileSync } from "node:fs"
import { isLoopbackHttpUrl } from "../loopback"
import { recordedPeerUid } from "./unix-peer"

/** `127.0.0.1` in `/proc/net/tcp` little-endian hex (`0x7f000001` -> `0100007F`). */
const IPV4_LOOPBACK_HEX = "0100007F"

/**
 * Full-socket TCP states in `/proc/net/tcp` that carry a real `struct sock`
 * UID (`01` ESTABLISHED, `04` FIN_WAIT1, `05` FIN_WAIT2). `06` (`TIME_WAIT`)
 * and `0C` (`NEW_SYN_RECV`) are kernel mini-sockets without `sk_uid` and
 * print `uid = 0` regardless of who opened the connection, so they are never
 * trusted.
 */
const FULL_SOCKET_STATES = new Set(["01", "04", "05"])

/** Validates and normalizes `RUNNER_BOARD_ORIGIN` to a single origin (`https://host`). */
export function parseBoardOrigin(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed === "*") return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.username || url.password || url.search || url.hash) return null
  if (url.pathname !== "/") return null
  if (trimmed.replace(/\/$/, "") !== url.origin) return null
  if (url.protocol === "https:" || isLoopbackHttpUrl(url)) return url.origin
  return null
}

/**
 * Finds the kernel UID of the local client socket connected from
 * `127.0.0.1:remotePort` to `127.0.0.1:localPort` in `/proc/net/tcp` text.
 */
export function findTcpPeerUid(
  procNetTcp: string,
  localPort: number,
  remotePort: number
): number | null {
  if (
    !Number.isInteger(localPort) ||
    !Number.isInteger(remotePort) ||
    localPort <= 0 ||
    remotePort <= 0
  )
    return null
  const hexPort = (p: number) => p.toString(16).toUpperCase().padStart(4, "0")
  const clientLocal = `${IPV4_LOOPBACK_HEX}:${hexPort(remotePort)}`
  const clientRemote = `${IPV4_LOOPBACK_HEX}:${hexPort(localPort)}`

  const lines = procNetTcp.split("\n")
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]?.trim()
    if (!line) continue
    const cols = line.split(/\s+/)
    if (cols.length < 8) continue
    if (cols[1] !== clientLocal || cols[2] !== clientRemote) continue
    if (!FULL_SOCKET_STATES.has(cols[3])) continue
    const uid = Number(cols[7])
    return Number.isInteger(uid) && uid >= 0 ? uid : null
  }
  return null
}

/** Reads the connecting loopback TCP peer's UID from `/proc/net/tcp` on Linux. */
export function linuxLoopbackPeerUid(
  socket: Pick<Socket, "remoteAddress" | "localPort" | "remotePort">,
  readProc: () => string = () => readFileSync("/proc/net/tcp", "utf8")
): number | null {
  if (socket.remoteAddress !== "127.0.0.1") return null
  if (!socket.localPort || !socket.remotePort) return null
  try {
    return findTcpPeerUid(readProc(), socket.localPort, socket.remotePort)
  } catch {
    return null
  }
}

export type ProxyCheck = (req: IncomingMessage) => boolean

/**
 * Default proxy check for how the server is bound:
 * - `"systemd"`: root-owned `0600` Unix socket from `ab-runner.socket`
 *   (only root / `tailscaled` can connect; confirms no remote IP address).
 * - `"tcp"`: IPv4 loopback (`127.0.0.1`), verifying via `/proc/net/tcp` that
 *   the peer socket belongs to UID 0 (`tailscaled`).
 * - `"unix"`: the runner's own socket, where the kernel's peer credentials,
 *   read when the connection was accepted, must say UID 0.
 */
export function defaultProxyCheck(
  mode: "systemd" | "tcp" | "unix"
): ProxyCheck {
  if (mode === "systemd") {
    return (req) => req.socket.remoteAddress === undefined
  }
  if (mode === "unix") return (req) => recordedPeerUid(req.socket) === 0
  return (req) => linuxLoopbackPeerUid(req.socket) === 0
}

export type AuthOptions = {
  /** Exact board origin allowed to read cross-origin (`https://board.example.com`). */
  boardOrigin: string
  /** Verifies the request arrived through Tailscale's local proxy (`tailscaled`). */
  isProxy: ProxyCheck
}

export type AuthDecision =
  | {
      ok: true
      /** Tailscale user login when `tailscale serve` sent one; null for tagged tailnet nodes. */
      user: string | null
      isPreflight: boolean
      headers: Record<string, string>
    }
  | {
      ok: false
      status: 403
      reason:
        | "not_tailscale_proxy"
        | "funnel_forbidden"
        | "forbidden_origin"
        | "cross_site_subresource"
    }

function singleHeader(
  headers: IncomingHttpHeaders,
  name: string
): string | undefined | null {
  const value = headers[name]
  if (value === undefined) return undefined
  if (Array.isArray(value)) return null
  return value
}

/**
 * Gates 1 and 2 only: the request came through Tailscale's local proxy and
 * not over public Funnel. Artifact files (AB-72) pass only these, plus their
 * capability token, since an `<img>` or a sandboxed frame sends no board
 * `Origin`.
 */
export function authorizeTailnet(
  req: IncomingMessage,
  isProxy: ProxyCheck
):
  | { ok: true }
  | {
      ok: false
      status: 403
      reason: "not_tailscale_proxy" | "funnel_forbidden"
    } {
  // 1. Must come from Tailscale's local proxy (`tailscaled`).
  if (!isProxy(req)) {
    return { ok: false, status: 403, reason: "not_tailscale_proxy" }
  }
  // 2. Must arrive over the private tailnet (`tailscale serve`), never public Funnel.
  if (req.headers["tailscale-funnel-request"] !== undefined) {
    return { ok: false, status: 403, reason: "funnel_forbidden" }
  }
  return { ok: true }
}

/**
 * Evaluates Tailscale proxy origin, blocks public Funnel requests, and enforces
 * browser CORS / PNA rules (D48). Any failure returns 403 with zero CORS headers.
 */
export function authorizeRequest(
  req: IncomingMessage,
  options: AuthOptions
): AuthDecision {
  // 1–2. Through `tailscaled`, over the private tailnet.
  const tailnet = authorizeTailnet(req, options.isProxy)
  if (!tailnet.ok) return tailnet

  const rawUser = singleHeader(req.headers, "tailscale-user-login")
  const user = rawUser?.trim() ? rawUser.trim().toLowerCase() : null

  // 3. Browser origin check.
  const origin = singleHeader(req.headers, "origin")
  if (origin === null) {
    return { ok: false, status: 403, reason: "forbidden_origin" }
  }

  if (origin !== undefined) {
    if (origin !== options.boardOrigin) {
      return { ok: false, status: 403, reason: "forbidden_origin" }
    }
    const headers: Record<string, string> = {
      "access-control-allow-origin": options.boardOrigin,
      vary: "Origin",
    }
    const isPreflight = req.method === "OPTIONS"
    if (isPreflight) {
      headers["access-control-allow-methods"] = "GET, HEAD, POST, OPTIONS"
      headers["access-control-allow-headers"] =
        "Cache-Control, Last-Event-ID, Content-Type"
      headers["access-control-max-age"] = "600"
      if (req.headers["access-control-request-private-network"] === "true") {
        headers["access-control-allow-private-network"] = "true"
      }
    }
    return { ok: true, user, isPreflight, headers }
  }

  // No `Origin` header: preflights without Origin are malformed; cross-site
  // subresource probes (`mode: "no-cors"`, `<img>`, `<script>`) carry
  // `Sec-Fetch-Site: cross-site` / `same-site` with `Sec-Fetch-Mode !== "navigate"`.
  if (req.method === "OPTIONS") {
    return { ok: false, status: 403, reason: "forbidden_origin" }
  }
  const secSite = singleHeader(req.headers, "sec-fetch-site")
  const secMode = singleHeader(req.headers, "sec-fetch-mode")
  if (
    (secSite === "cross-site" || secSite === "same-site") &&
    secMode !== "navigate"
  ) {
    return { ok: false, status: 403, reason: "cross_site_subresource" }
  }

  return {
    ok: true,
    user,
    isPreflight: false,
    headers: {
      "cross-origin-resource-policy": "same-origin",
      vary: "Origin",
    },
  }
}
