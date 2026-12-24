import { build } from "esbuild"
import { chmod, cp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { isBuiltin } from "node:module"
import { fileURLToPath } from "node:url"

// The runner and the board CLI it uses for local claims need no installed SDKs.
// Keep their entry points separate so paths relative to import.meta.dirname
// still resolve to the shipped skills and CLI.
await rm("dist", { recursive: true, force: true })
const cli = fileURLToPath(
  new URL("./dist/cli.mjs", import.meta.resolve("@vercel/board/package.json"))
)
for (const [source, name] of [
  ["src/main.ts", "main"],
  ["src/files-door.ts", "files-door"],
  [cli, "vb"],
]) {
  const outfile = `dist/runner/src/${name}.mjs`
  const { metafile } = await build({
    entryPoints: [source],
    outfile,
    bundle: true,
    platform: "node",
    target: "node24",
    format: "esm",
    conditions: ["react-server"],
    metafile: true,
    // The SDK's CLI already has a shebang. Bundled CommonJS (undici, through
    // @vercel/sandbox) calls require() for Node's own modules.
    banner: {
      js: [
        ...(name === "main" ? ["#!/usr/bin/env node"] : []),
        'import { createRequire as __abCreateRequire } from "node:module"',
        "const require = __abCreateRequire(import.meta.url)",
      ].join("\n"),
    },
  })
  for (const output of Object.values(metafile.outputs)) {
    for (const dependency of output.imports) {
      if (dependency.external && !isBuiltin(dependency.path)) {
        throw new Error(`Unbundled dependency: ${dependency.path}`)
      }
    }
  }
  await chmod(outfile, 0o755)
}
await writeFile(
  "dist/runner/package.json",
  JSON.stringify({ private: true, scripts: { start: "node src/main.mjs" } }) +
    "\n"
)
await mkdir("dist/bin")
await symlink("../runner/src/vb.mjs", "dist/bin/vb")
await cp("../skills", "dist/skills", { recursive: true, dereference: true })
await cp("LICENSE", "dist/LICENSE")
await cp("README.md", "dist/README.md")
