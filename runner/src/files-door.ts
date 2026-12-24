/**
 * `files-door.mjs <door socket> <runner socket> <runner uid>`: the `files`
 * service in `compose.yaml` (`web/files-door.ts`). An entry of its own, so the
 * one process here that is root loads none of the runner.
 */
import { openFilesDoor } from "./web/files-door"

const [door, runner, uid] = process.argv.slice(2)
// Root is refused as the runner is (`config.ts`): it couldn't be told from the door.
if (!door || !runner || !/^[1-9]\d*$/.test(uid ?? "")) {
  console.error(
    "Usage: files-door <door socket> <runner socket> <runner uid: AB_RUNNER_UID, not root>"
  )
  process.exit(2)
}

const open = await openFilesDoor({ door, runner, runnerUid: Number(uid) })
console.log(`Files door open on ${door}`)
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => void open.close().then(() => process.exit(0)))
