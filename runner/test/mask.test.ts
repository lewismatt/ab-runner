import { describe, expect, it } from "vitest"
import { MASK, maskLine, maskLog, maskPartialText, maskText } from "../src/mask"

// Built at run time so the test file itself holds no token-shaped literal.
const fake = (prefix: string, length = 36) =>
  `${prefix}${"aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0hJ".repeat(3).slice(0, length)}`

describe("masking before upload (§14.8)", () => {
  it.each([
    ["a GitHub token", fake("ghp_")],
    ["a fine-grained GitHub token", fake("github_pat_", 60)],
    ["an Anthropic key", fake("sk-ant-api03-", 60)],
    ["an OpenAI key", fake("sk-proj-", 48)],
    ["a Vercel Blob token", fake("vercel_blob_rw_", 40)],
    ["an AWS access key id", "AKIAIOSFODNN7EXAMPLE"],
    ["a Google API key", fake("AIza", 35)],
    ["a Slack token", fake("xoxb-", 40)],
    ["an npm token", fake("npm_", 36)],
    ["a Stripe key", fake("sk_live_", 24)],
    [
      "a JWT",
      `${fake("eyJ", 20)}.${fake("eyJ", 30)}.${fake("", 30).replace(/\W/g, "")}`,
    ],
  ])("masks %s wherever it appears", (_what, token) => {
    const out = maskText(`before ${token} after`)
    expect(out).toBe(`before ${MASK} after`)
  })

  it("masks a PEM private key, whole", () => {
    const pem = `-----BEGIN OPENSSH PRIVATE KEY-----\n${fake("", 64)}\n${fake("", 64)}\n-----END OPENSSH PRIVATE KEY-----`
    expect(maskText(`key:\n${pem}\ndone`)).toBe(`key:\n${MASK}\ndone`)
  })

  it("masks the value of a secret-sounding assignment and keeps the name", () => {
    expect(maskText("export DATABASE_PASSWORD=hunter2hunter2")).toBe(
      `export DATABASE_PASSWORD=${MASK}`
    )
    expect(maskText(`{"client_secret": "a1b2c3d4e5f6g7h8"}`)).toBe(
      `{"client_secret": "${MASK}"}`
    )
    expect(maskText("SESSION_SECRET: 0123456789abcdef0123")).toBe(
      `SESSION_SECRET: ${MASK}`
    )
  })

  it("masks bearer tokens and credentials in URLs", () => {
    expect(maskText(`Authorization: Bearer ${fake("", 32)}`)).toBe(
      `Authorization: Bearer ${MASK}`
    )
    expect(
      maskText("git clone https://x-access-token:abcdEFGH1234@github.com/a/b")
    ).toBe(`git clone https://x-access-token:${MASK}@github.com/a/b`)
  })

  it("leaves ordinary text, code and placeholders alone", () => {
    const text = [
      "const token = getToken()",
      "password: string",
      "BLOB_READ_WRITE_TOKEN=${BLOB_READ_WRITE_TOKEN}",
      "apiKey: process.env.OPENAI_API_KEY",
      "secret=<your secret>",
      "commit 3fa9c1d2e4b5 on main, run r_3fa9c1d2e4",
      "max_tokens: 600",
      "The author reviewed the tokenizer.",
    ].join("\n")
    expect(maskText(text)).toBe(text)
  })

  it("masks inside a session event's strings and keeps the line valid JSON", () => {
    const token = fake("ghp_")
    const line = JSON.stringify({
      v: 1,
      at: "2026-12-16T09:00:00.000Z",
      run: "r_0123456789",
      type: "tool_result",
      id: "t1",
      ok: true,
      output: `GITHUB_TOKEN="${token}"\nok`,
    })
    const out = maskLine(line)
    const event = JSON.parse(out) as { output: string; run: string }
    expect(out).not.toContain(token)
    expect(event.output).toContain(MASK)
    expect(event.run).toBe("r_0123456789")
  })

  it("masks a tool call's structured input", () => {
    const token = fake("sk-ant-api03-", 50)
    const line = JSON.stringify({
      v: 1,
      at: "2026-12-16T09:00:00.000Z",
      run: "r_0123456789",
      type: "tool_call",
      id: "t1",
      name: "Bash",
      input: { command: `curl -H "x-api-key: ${token}" https://api.example` },
    })
    expect(maskLine(line)).not.toContain(token)
  })

  it("masks a line that isn't JSON as text, and keeps blank lines", () => {
    const token = fake("ghp_")
    expect(maskLog(`not json ${token}\n\n`)).toBe(`not json ${MASK}\n\n`)
  })
})

describe("masking a live partial reply as it grows (AB-139)", () => {
  // Each token's prefix, then its body: the body is the secret.
  const tokens: [prefix: string, token: string][] = [
    ["ghp_", fake("ghp_")],
    ["github_pat_", fake("github_pat_", 60)],
    ["sk-", fake("sk-ant-api03-", 60)],
    ["vercel_blob_rw_", fake("vercel_blob_rw_", 40)],
    ["AKIA", "AKIAIOSFODNN7EXAMPLE"],
    ["AIza", fake("AIza", 35)],
    ["xoxb-", fake("xoxb-", 40)],
    ["sk_live_", fake("sk_live_", 24)],
    ["eyJ", `${fake("eyJ", 20)}.${fake("eyJ", 30)}.${fake("", 30)}`],
  ]
  // What a token can follow or sit inside, overlapping other shapes:
  // punctuation (PREFIXED's \b), a URL's password, a header, an assignment.
  const before = [
    " ",
    "see.",
    "x-",
    "(",
    '"',
    "key:",
    "a/",
    "https://user:ordinary-secret-",
    "Authorization: Bearer ",
    "export API_KEY=",
  ]
  const after = ["@example.test end", " end"]

  it.each(tokens)(
    "never sends any of a %s token's body early, cut anywhere",
    (prefix, token) => {
      const secret = token.slice(prefix.length, prefix.length + 2)
      for (const lead of before)
        for (const tail of after) {
          const text = `${lead}${token}${tail} `
          for (let k = 1; k <= text.length; k++) {
            const sent = maskPartialText(text.slice(0, k))
            expect(sent, `${JSON.stringify(lead)} cut at ${k}`).not.toContain(
              secret
            )
            // Nothing sent is ever more than the whole reply masked would show.
            expect(
              maskText(text).startsWith(sent) || sent.length <= lead.length,
              `${JSON.stringify(lead)} cut at ${k}: ${sent}`
            ).toBe(true)
          }
          expect(maskPartialText(text)).toBe(maskText(text))
        }
    }
  )

  it("holds back a URL's password whole, even with a token inside it", () => {
    // Masked first, the token would turn into [masked] and let out the rest.
    const head = `https://user:ordinary-secret-${fake("ghp_", 20)}`
    expect(maskPartialText(head)).toBe("")
    expect(maskPartialText(`${head}@example.test `)).toBe(
      `https://user:${MASK}@example.test `
    )
    expect(maskPartialText(`Clone https://user:ordinary-sec`)).toBe("Clone ")
  })

  it("sends each word once the next one starts", () => {
    expect(maskPartialText("see.github")).toBe("")
    expect(maskPartialText("see.github docs")).toBe("see.github ")
    expect(maskPartialText("re-run it\n")).toBe("re-run it\n")
  })
})
