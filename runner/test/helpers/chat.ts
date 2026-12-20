/**
 * Writes a chat the way the app's Sessions page does (DESIGN §14.10): a root
 * in the sessions channel and the admin's run request under it. The runner's
 * tests use this rather than the app's code, so they run on their own
 * (decision AB-153).
 */
import { createHash } from "node:crypto"
import type { Board } from "../../src/board/testing"
import { CHAT_CHANNEL } from "@agent-board/protocol/runs/records"
import type { Choice } from "@agent-board/protocol/runs/models"
import {
  requestedLabel,
  runIdFromDigest,
  runRequestReply,
} from "@agent-board/protocol/runs/request"

export async function startChat(
  team: Board,
  input: {
    repo?: string
    machine: string
    harness: string
    prompt: string
    id: string
    profile?: { name: string; choice: Choice }
  }
): Promise<string> {
  const { id, repo = "", profile } = input
  const text = input.prompt.trim()
  const request = {
    machine: input.machine,
    harness: input.harness,
    mode: "implement" as const,
    run: runIdFromDigest(
      createHash("sha256")
        .update("chat-" + id)
        .digest("hex")
    ),
    ...(profile ? { profile: profile.name, choice: profile.choice } : {}),
  }
  await team.createChannel(CHAT_CHANNEL)
  const root = await team.post(CHAT_CHANNEL, {
    id: "chat:" + id,
    text,
    labels: {
      kind: "chat",
      ...(repo ? { repo } : {}),
      ...(profile ? { profile: profile.name } : {}),
      machine: input.machine,
      harness: input.harness,
      run: requestedLabel(request),
    },
  })
  const reply = runRequestReply(request)
  await team.reply(root.id, {
    id: "chat-run:" + id,
    labels: { ...reply.labels, ...(repo ? { repo } : {}) },
    text,
  })
  return root.id
}
