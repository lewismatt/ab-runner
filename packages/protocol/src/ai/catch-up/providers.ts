/**
 * The providers "Catch me up" can use (AB-62, D49), as plain data: no AI
 * SDK import, so Settings (AB-88) can list them and say which key each
 * needs without loading a provider package. The board app's `./config.ts`
 * builds the model from these settings on the server.
 */
export const CATCH_UP_PROVIDERS = [
  "google",
  "anthropic",
  "openai",
  "xai",
] as const

export type CatchUpProvider = (typeof CATCH_UP_PROVIDERS)[number]

export type ProviderFacts = {
  /** A person-readable name for the drawer, Settings and errors. */
  label: string
  /** The environment variable that holds this provider's API key. */
  keyVar: string
  /** A small, fast model: a summary is short and runs on demand. */
  defaultModel: string
}

export const PROVIDER_FACTS: Record<CatchUpProvider, ProviderFacts> = {
  google: {
    label: "Gemini",
    keyVar: "GOOGLE_GENERATIVE_AI_API_KEY",
    defaultModel: "gemini-flash-latest",
  },
  anthropic: {
    label: "Claude",
    keyVar: "ANTHROPIC_API_KEY",
    defaultModel: "claude-haiku-5-5",
  },
  openai: {
    label: "OpenAI",
    keyVar: "OPENAI_API_KEY",
    defaultModel: "gpt-5.4-mini",
  },
  xai: {
    label: "Grok",
    keyVar: "XAI_API_KEY",
    defaultModel: "grok-4-1-fast-non-reasoning",
  },
}

/** The provider when neither Settings nor the environment names one. */
export const DEFAULT_CATCH_UP_PROVIDER: CatchUpProvider = "google"

export const isCatchUpProvider = (value: string): value is CatchUpProvider =>
  (CATCH_UP_PROVIDERS as readonly string[]).includes(value)
