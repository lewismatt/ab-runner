import type { DuplicateKeyGroup, Task } from "./types.ts"

/**
 * Finds duplicate non-empty `key` values across a list of tasks (DESIGN §6.5).
 * Grouping is case-insensitive while preserving the first seen key casing.
 */
export function findDuplicateKeys(
  tasks: readonly Pick<Task, "id" | "key">[]
): DuplicateKeyGroup[] {
  const groups = new Map<string, DuplicateKeyGroup>()

  for (const task of tasks) {
    const raw = task.key?.trim()
    if (!raw) continue

    const normalized = raw.toUpperCase()
    const existing = groups.get(normalized)
    if (existing) {
      existing.taskIds.push(task.id)
    } else {
      groups.set(normalized, { key: raw, taskIds: [task.id] })
    }
  }

  return Array.from(groups.values()).filter((group) => group.taskIds.length > 1)
}
