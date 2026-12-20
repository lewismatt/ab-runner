import { expect, it } from "vitest"
import { claudeAdapter } from "../src/harness/claude"
import { codexAdapter } from "../src/harness/codex"
import { grokAdapter } from "../src/harness/grok"
import { antigravityAdapter } from "../src/harness/antigravity"
import {
  orchestratorLimits,
  type ToolLimits,
} from "@agent-board/protocol/runs/profiles"

const ORCHESTRATOR_LIMITS = orchestratorLimits("example-team")

const paths = {
  home: "/home/agent",
  worktree: "/scratch",
  gitDir: "/scratch/.git",
  scratch: true,
}

it.each([undefined, "session"])(
  "Claude restricts the available tools and denies unapproved permissions (%s)",
  (resume) => {
    const args = claudeAdapter().command(
      { ...paths, limits: ORCHESTRATOR_LIMITS },
      resume
    ).args
    expect(args).not.toContain("--dangerously-skip-permissions")
    expect(args).toEqual(
      expect.arrayContaining([
        "--permission-mode",
        "dontAsk",
        "--tools",
        "Bash,Read,Glob,Grep",
        "--allowedTools",
        "Bash(vercel --scope example-team board *)",
        "--disallowedTools",
        "Edit",
        "Write",
        "--strict-mcp-config",
      ])
    )
    expect(() =>
      claudeAdapter().command({
        ...paths,
        limits: { kind: "codex", sandbox: "read-only" },
      })
    ).toThrow(/cannot enforce/)
  }
)
it.each(["read-only", "workspace-write"] as const)(
  "Codex enforces %s on starts and resumes",
  (sandbox) => {
    const adapter = codexAdapter({ exists: () => true })
    const limits: ToolLimits = { kind: "codex", sandbox }
    for (const resume of [undefined, "session"]) {
      const args = adapter.command({ ...paths, limits }, resume).args
      expect(args).not.toContain("--dangerously-bypass-approvals-and-sandbox")
      expect(args).toContain("--skip-git-repo-check")
      expect(args).toContain('approval_policy="never"')
      expect(args).toContain(resume ? `sandbox_mode="${sandbox}"` : sandbox)
    }
    expect(() =>
      adapter.command({ ...paths, limits: ORCHESTRATOR_LIMITS })
    ).toThrow(/cannot enforce/)
  }
)
it.each([grokAdapter(), antigravityAdapter()])(
  "$name refuses limits it cannot enforce",
  (adapter) => {
    for (const limits of [
      ORCHESTRATOR_LIMITS,
      { kind: "codex", sandbox: "read-only" } as const,
    ])
      expect(() => adapter.command({ ...paths, limits })).toThrow(
        /cannot enforce/
      )
    expect(() =>
      adapter.command({ ...paths, limits: { kind: "unrestricted" } })
    ).not.toThrow()
  }
)
