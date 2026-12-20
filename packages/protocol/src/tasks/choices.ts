/**
 * The values a task's priority, type and review policy may take (AB-143),
 * in the order the UI lists them: one list for the New task form, Inbox
 * triage, the filters, server validation and the registry. Client-safe.
 */
export const TASK_PRIORITIES = ["P0", "P1", "P2", "P3"] as const
export const TASK_TYPES = [
  "feature",
  "bug",
  "chore",
  "research",
  "docs",
] as const
export const REVIEW_POLICIES = ["agent", "human", "none"] as const
