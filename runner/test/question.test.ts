/** Asking a person to decide (ABR-32, decision AB-198): the shapes on the board. */
import { describe, expect, it, test } from "vitest"
import { createMemoryBoard, type Board } from "../src/board/testing"
import { buildHandoffJson } from "@ab-runner/protocol/handoff"
import { runRefusal } from "@ab-runner/protocol/runs/request"
import {
  answerReply,
  askedFrom,
  formatQuestion,
  mapTask,
  parseQuestion,
  questionLabels,
  waitsForAnswer,
} from "@ab-runner/protocol/tasks"
import { columnFor } from "@ab-runner/protocol/tasks/column"

const boardTest = test.extend<{ team: Board }>({
  // Vitest reads the fixture's dependencies from this destructuring pattern.
  team: async ({}, provide) => {
    const { team, close } = createMemoryBoard()
    await provide(team)
    await close()
  },
})

const INPUT = {
  question: "Which way should Cancel go?",
  context: "Today it needs a direct connection.\n\n- one\n- two",
  options: [
    {
      name: "Through the board",
      detail: "works anywhere, needs a runner release",
    },
    { name: "Direct only", detail: "works today: at home" },
  ],
  recommend: 1,
}

describe("the question's text", () => {
  it("reads back what it wrote", () => {
    expect(parseQuestion(formatQuestion(INPUT))).toEqual({
      question: INPUT.question,
      context: INPUT.context,
      options: [
        { number: 1, ...INPUT.options[0], recommended: true },
        { number: 2, ...INPUT.options[1], recommended: false },
      ],
    })
    expect(parseQuestion(formatQuestion({ question: "What name?" }))).toEqual({
      question: "What name?",
      context: "",
      options: [],
    })
  })

  it("reads the ways an agent may write options by hand", () => {
    const { question, options } = parseQuestion(
      "Which one?\n\n1) **A:** goes first\n   and on\n\n2. **B (recommended)** — goes second\n3. **C**"
    )
    expect(question).toBe("Which one?")
    expect(options).toEqual([
      {
        number: 1,
        name: "A",
        detail: "goes first and on",
        recommended: false,
      },
      { number: 2, name: "B", detail: "goes second", recommended: true },
      { number: 3, name: "C", detail: "", recommended: false },
    ])
  })

  it.each([
    ["one option", "Q?\n\n1. **A**: a"],
    [
      "five options",
      `Q?\n\n${[1, 2, 3, 4, 5].map((n) => `${n}. **O${n}**: x`).join("\n")}`,
    ],
    ["numbers out of order", "Q?\n\n1. **A**: a\n3. **B**: b"],
    ["plain numbered lines", "Q?\n\n1. a\n2. b"],
    ["options in a code block", "Q?\n\n```\n1. **A**: a\n2. **B**: b\n```"],
  ])("offers no options for %s, and keeps the text", (_, text) => {
    const read = parseQuestion(text)
    expect(read.options).toEqual([])
    expect(read.question).toBe("Q?")
    expect(read.context).toBe(text.slice(4))
  })

  it("marks none when two options are recommended", () => {
    const { options } = parseQuestion(
      "Q?\n\n1. **A** (recommended): a\n2. **B** (recommended): b"
    )
    expect(options.map((o) => o.recommended)).toEqual([false, false])
  })

  it("refuses what it couldn't read back", () => {
    const two = INPUT.options
    for (const bad of [
      { question: " " },
      { question: "Q?", options: two.slice(1) },
      { question: "Q?", options: [...two, ...two, ...two] },
      { question: "Q?", options: [two[0], two[0]] },
      { question: "Q?", options: [two[0], { name: "B", detail: " " }] },
      { question: "Q?", options: [two[0], { name: "a: b", detail: "x" }] },
      { question: "Q?", options: two, recommend: 3 },
      { question: "Q?", context: "1. **Z**: z", options: two },
    ])
      expect(() => formatQuestion(bad)).toThrow()
  })
})

describe("an answer", () => {
  it("names its question and option, with the person's words", () => {
    expect(
      answerReply({
        question: "msg_1",
        option: { number: 2, name: "Direct only" },
        text: " for now ",
      })
    ).toEqual({
      text: "Option 2: **Direct only**\n\nfor now",
      labels: { kind: "answer", question: "msg_1", option: "2" },
    })
    expect(() => answerReply({ question: null, text: " " })).toThrow()
  })
})

describe("a task with a question", () => {
  const CH = "demo/work"
  async function asked(team: Board, from: "implement" | "review") {
    await team.createChannel(CH)
    const { task } = await team.tasks.create(CH, {
      text: "X",
      labels: { key: "DM-1", stage: "question" },
    })
    const reply = await team.as("claude").reply(task.id, {
      text: formatQuestion(INPUT),
      labels: questionLabels(from),
    })
    return { id: task.id, question: reply.id }
  }
  const load = async (team: Board, id: string) => {
    const { message, replies } = await team.thread(id)
    return mapTask({ message, replies })
  }

  boardTest(
    "waits on a person: in Review, with no run and nothing to claim",
    async ({ team }) => {
      const { id, question } = await asked(team, "review")
      const task = await load(team, id)
      expect(task).toMatchObject({ column: "review", stage: "question" })
      expect(task.openQuestion?.id).toBe(question)
      expect(askedFrom(task.openQuestion)).toBe("review")
      expect(waitsForAnswer(task)).toBe(true)
      expect(runRefusal(task)).toContain("waits for a person's answer")
      const handoff = buildHandoffJson(task, { team: "example-team" })
      expect(handoff.role).toBeNull()
      expect(handoff.commands.map((c) => c.id)).toEqual(["read"])
    }
  )

  boardTest(
    "is settled by an answer to it, not by one to an earlier question",
    async ({ team }) => {
      const { id, question } = await asked(team, "implement")
      const again = await team.as("claude").reply(id, {
        text: formatQuestion({ question: "And now?" }),
        labels: questionLabels("implement"),
      })
      await team
        .as("ada")
        .reply(id, answerReply({ question, text: "to the first" }))
      let task = await load(team, id)
      expect(task.openQuestion?.id).toBe(again.id)
      expect(task.answers[0].question?.id).toBe(question)

      await team
        .as("ada")
        .reply(id, answerReply({ question: again.id, text: "to the second" }))
      task = await load(team, id)
      expect(task.openQuestion).toBeNull()
      expect(task.answers.map((a) => [a.question?.id, a.answer.text])).toEqual([
        [question, "to the first"],
        [again.id, "to the second"],
      ])
    }
  )

  it("sits in Review only while the task is ready or claimed", () => {
    expect(columnFor("ready", "question", false)).toBe("review")
    expect(columnFor("claimed", "question", false)).toBe("review")
    expect(columnFor("waiting", "question", false)).toBe("ready")
    expect(columnFor("completed", "question", false)).toBe("done")
  })

  boardTest("blocked the old way stays blocked", async ({ team }) => {
    await team.createChannel(CH)
    const { task: root } = await team.tasks.create(CH, { text: "X" })
    const claim = await team.as("claude").tasks.claim(root.id)
    await claim.block("Which?", { kind: "needs_input" })
    const task = await load(team, root.id)
    expect(task).toMatchObject({ column: "review", nativeState: "blocked" })
    expect(task.openQuestion).toBeNull()
    expect(waitsForAnswer(task)).toBe(false)
    expect(
      buildHandoffJson(task, { team: "example-team" }).warnings[0]
    ).toContain("needs_input")
  })
})
