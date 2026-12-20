import { build } from "esbuild"
import { chmod, cp, mkdir, readFile, writeFile } from "node:fs/promises"
import pkg from "../package.json" with { type: "json" }
import { npmOverrides } from "./overrides.mjs"

// Bundle shared TypeScript, leaving the SDKs to Node's conditional exports.
const entry = "runner/src/main.mjs"
await build({
  entryPoints: ["src/main.ts"],
  outfile: "dist/" + entry,
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  external: ["@vercel/board", "@vercel/blob"],
  conditions: ["react-server"],
  // Bundled CommonJS (undici, through @vercel/sandbox) calls require() for
  // Node's own modules, which an ES module only has through createRequire.
  banner: {
    js: [
      "#!/usr/bin/env node",
      'import { createRequire as __abCreateRequire } from "node:module"',
      "const require = __abCreateRequire(import.meta.url)",
    ].join("\n"),
  },
})
await chmod("dist/" + entry, 0o755)
await cp("../skills", "dist/skills", { recursive: true, dereference: true })
await mkdir("dist/runner", { recursive: true })
await writeFile(
  "dist/runner/package.json",
  JSON.stringify({ private: true, scripts: { start: "node src/main.mjs" } })
)
await cp("LICENSE", "dist/LICENSE")
await cp("README.md", "dist/README.md")
const { name, version, description, license, engines, dependencies } = pkg

const overrides = npmOverrides(
  await readFile(new URL("../../pnpm-workspace.yaml", import.meta.url), "utf8")
)
await writeFile(
  "dist/package.json",
  JSON.stringify({
    name,
    version,
    description,
    license,
    repository: {
      type: "git",
      url: "git+https://github.com/lewismatt/ab-runner.git",
      directory: "runner",
    },
    engines,
    type: "module",
    bin: { "ab-runner": entry },
    files: ["skills", "runner"],
    dependencies: {
      "@vercel/board": dependencies["@vercel/board"],
      "@vercel/blob": dependencies["@vercel/blob"],
    },
    ...(Object.keys(overrides).length ? { overrides } : {}),
  })
)
