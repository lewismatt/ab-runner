import { readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

const path = (p: string) => fileURLToPath(new URL(p, import.meta.url))

/** Test files that use `vi.mock(...)` need module isolation; the rest can reuse workers. */
function findMockedTests(root: string): string[] {
  const mocked: string[] = []
  const walk = (rel: string) => {
    for (const entry of readdirSync(path(`./${rel}`), {
      withFileTypes: true,
    })) {
      const next = `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(next)
      else if (
        /\.test\.[cm]?[jt]s$/.test(entry.name) &&
        readFileSync(path(`./${next}`), "utf8").includes("vi.mock(")
      )
        mocked.push(next)
    }
  }
  walk(root)
  return mocked
}

const mocked = findMockedTests("runner/test")

export default defineConfig({
  test: {
    environment: "node",
    projects: [
      {
        test: {
          name: "fast",
          isolate: false,
          include: ["runner/test/**/*.test.ts"],
          exclude: ["**/node_modules/**", ...mocked],
        },
      },
      { test: { name: "isolated", isolate: true, include: mocked } },
    ],
  },
})
