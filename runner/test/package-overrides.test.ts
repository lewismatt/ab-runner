import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import { npmOverrides } from "../scripts/overrides.mjs"

it("carries the workspace's pnpm overrides into npm's nested form", () => {
  expect(
    npmOverrides(
      [
        "packages:",
        "  - runner",
        "overrides:",
        "  # a comment: with a colon",
        '  "@vercel/cli-config>zod": ^4.6.6',
        "  left-pad: '1.3.0'",
        "allowBuilds:",
        "  esbuild: false",
      ].join("\n")
    )
  ).toEqual({
    "@vercel/cli-config": { zod: "^4.6.6" },
    "left-pad": "1.3.0",
  })
})

it("reads the patched zod from this repo's own workspace file", () => {
  const yaml = readFileSync("pnpm-workspace.yaml", "utf8")
  expect(npmOverrides(yaml)["@vercel/cli-config"]).toMatchObject({
    zod: expect.stringMatching(/^\^4\./),
  })
})

it("copies every script the packaging step imports into the image's build stage", () => {
  const dockerfile = readFileSync("runner/Dockerfile", "utf8")
  const packageScript = readFileSync("runner/scripts/package.mjs", "utf8")
  const local = [...packageScript.matchAll(/from "\.\/([^"]+)"/g)].map(
    (m) => `runner/scripts/${m[1]}`
  )
  expect(local).toContain("runner/scripts/overrides.mjs")
  const copied = [...dockerfile.matchAll(/^COPY (.+) \S+$/gm)].flatMap((m) =>
    m[1].split(" ")
  )
  // The build context keeps only what the ignore file lets back in.
  const context = readFileSync("runner/Dockerfile.dockerignore", "utf8")
  for (const file of [
    "runner/scripts/package.mjs",
    ...local,
    "runner/LICENSE",
    "runner/README.md",
  ]) {
    expect(
      copied.some((c) => file === c || file.startsWith(`${c}/`)),
      file
    ).toBe(true)
    expect(context.split("\n"), file).toContain(`!${file}`)
  }
})

it("gives the bundle a require() for the CommonJS it carries", () => {
  // undici, bundled through @vercel/sandbox, requires Node's own modules.
  const packageScript = readFileSync("runner/scripts/package.mjs", "utf8")
  expect(packageScript).toContain("createRequire")
  expect(packageScript).toContain("const require =")
})
