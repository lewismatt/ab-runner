/**
 * The door between the host's Tailscale and the runner's own socket (ABR-28).
 *
 * `tailscaled` is root on the host and opens whatever its Serve path leads to.
 * The runner's socket is in the volume runs can write, so a run could swap it,
 * or a folder above it, for a link to another of the host's sockets, such as
 * Docker's. Serve is therefore never pointed there. It opens this socket, in a
 * volume only root can write, and this process takes the bytes across from
 * inside a container of its own: a link in the runner's volume leads nowhere
 * outside that container, which has no network and nobody else's socket.
 *
 * It also asks the kernel who listens at the other end, and sends nothing
 * unless that is the runner's user. It reads no requests: Tailscale's headers
 * reach the runner as they came, and the runner decides on them.
 */
import { connect, createServer, type Socket } from "node:net"
import { PassThrough } from "node:stream"
import { listenUnix, recordedPeerUid, unixPeerUid } from "./unix-peer"

export type FilesDoorOptions = {
  /** The socket Serve opens, in a folder only root can write. */
  door: string
  /** The runner's socket, where runs can write too. */
  runner: string
  /** The user the runner listens as. */
  runnerUid: number
  /** Who opened the door; the kernel's answer by default. */
  callerUid?: (socket: Socket) => Promise<number | null>
}

export async function openFilesDoor({
  door,
  runner,
  runnerUid,
  callerUid = unixPeerUid,
}: FilesDoorOptions): Promise<{ close: () => Promise<void> }> {
  const server = createServer()
  server.on("connection", (caller: Socket) => {
    if (recordedPeerUid(caller) !== 0) return void caller.destroy()
    // Holds what Tailscale sends until the other end is known.
    const waiting = caller.pipe(new PassThrough())
    const backend = connect({ path: runner, allowHalfOpen: true })
    caller.on("close", () => backend.destroy())
    backend.on("error", () => caller.destroy())
    backend.on("close", () => caller.destroySoon())
    backend.once("connect", () => {
      void unixPeerUid(backend).then((uid) => {
        if (uid !== runnerUid) return void caller.destroy()
        waiting.pipe(backend)
        backend.pipe(caller)
      })
    })
  })
  return listenUnix(server, door, callerUid)
}
