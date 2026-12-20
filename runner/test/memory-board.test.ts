import { afterEach, describe, expect, it } from "vitest"
import {
  createMemoryRunnerBoard,
  type MemoryRunnerBoard,
} from "../src/board/testing"

describe("the runner's memory board (D63)", () => {
  let memory: MemoryRunnerBoard
  afterEach(() => memory.close())

  it("refuses a thread read naming no channel, as the team board does", async () => {
    memory = createMemoryRunnerBoard()
    await expect(memory.team.threads({})).rejects.toMatchObject({
      code: "not_supported",
    })
    await expect(
      memory.team.as("claude").threads({ channel: "agent-board/" })
    ).rejects.toMatchObject({ code: "not_supported" })
  })

  it("reads a whole thread past one 200-reply page (AB-133)", async () => {
    memory = createMemoryRunnerBoard()
    await memory.team.createChannel("demo/work")
    const root = await memory.team.post("demo/work", { text: "machine" })
    for (let i = 0; i < 205; i++)
      await memory.team.reply(root.id, { text: `note ${i}` })
    const thread = await memory.board.thread(root.id)
    expect(thread.replies).toHaveLength(205)
    expect(thread.replies[0].text).toBe("note 0")
    expect(thread.replies.at(-1)?.text).toBe("note 204")
  })

  it("still reads a thread that names its channel", async () => {
    memory = createMemoryRunnerBoard()
    await memory.team.post("demo/work", "hello")
    const page = await memory.team.threads({ channel: "demo/work" })
    expect(page.threads).toHaveLength(1)
  })
})
