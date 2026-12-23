/**
 * The harness CLIs a Vercel Sandbox run uses (AB-152): the ones on the box's
 * own PATH, with Claude on the owner's login and never a paid key.
 */
import { claudeAdapter } from "../harness/claude"
import { codexAdapter } from "../harness/codex"
import type { HarnessAdapter } from "../harness/types"

/**
 * `host` are the runner's own adapters. Their model lists stand in for the
 * box's, as the heartbeat advertises them: without one, preflight refuses
 * every request that names a model (ABR-02).
 */
export function sandboxAdapters(
  host: { claude: HarnessAdapter; codex: HarnessAdapter },
  models: { claude?: string; codex?: string }
): HarnessAdapter[] {
  const claude = claudeAdapter({ command: "claude", model: models.claude })
  claude.models = host.claude.models
  const codex = codexAdapter({ command: "codex", model: models.codex })
  codex.models = host.codex.models
  return [claude, codex]
}
