import { join } from "node:path"

/** The release bundles the CLI alongside the runner; source uses the workspace CLI. */
export function localCli(url: string) {
  const command = import.meta.filename.endsWith(".mjs")
    ? [process.execPath, join(import.meta.dirname, "vb.mjs")]
    : [join(import.meta.dirname, "../../node_modules/.bin/vb")]
  return [...command, "--url", url]
}
