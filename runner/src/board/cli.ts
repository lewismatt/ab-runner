import { join } from "node:path"
import { fileURLToPath } from "node:url"

/** npm can hoist the CLI outside the installed runner's directory. */
export function localCli(url: string) {
  const command = import.meta.filename.endsWith(".mjs")
    ? [
        process.execPath,
        fileURLToPath(
          new URL("./cli.mjs", import.meta.resolve("@vercel/board"))
        ),
      ]
    : [join(import.meta.dirname, "../../node_modules/.bin/vb")]
  return [...command, "--url", url]
}
