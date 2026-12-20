export type Choice = { model: string; effort: string }
export type Models = Record<string, string[]>
export type Catalog = Record<string, Models>
export type Defaults = Record<string, Choice>

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/
export function supported(
  models: Models | undefined,
  choice: Choice | undefined
): choice is Choice {
  return (
    !!choice &&
    !!models &&
    typeof choice.model === "string" &&
    Object.hasOwn(models, choice.model) &&
    models[choice.model].includes(choice.effort)
  )
}

// One 256-character label per adapter. Group models with identical efforts.
export function encodeModels(models: Models) {
  const groups = new Map<string, string[]>()
  for (const [name, levels] of Object.entries(models)) {
    if (
      !identifier.test(name) ||
      !levels.length ||
      !levels.every((l) => identifier.test(l))
    )
      continue
    const key = levels.join(",")
    groups.set(key, [...(groups.get(key) ?? []), name])
  }
  return Array.from(
    groups,
    ([levels, names]) => names.join(",") + ":" + levels
  ).join(";")
}
export function decodeModels(label: string): Models {
  const entries: [string, string[]][] = []
  for (const group of label.split(";")) {
    const [names, levels, extra] = group.split(":")
    if (!levels || extra !== undefined) return {}
    const efforts = levels.split(",")
    if (!efforts.every((l) => identifier.test(l))) return {}
    for (const name of names.split(",")) {
      if (!identifier.test(name)) return {}
      entries.push([name, efforts])
    }
  }
  return Object.fromEntries(entries)
}

export function preferred(models: Models | undefined, saved?: Choice) {
  if (saved) return saved
  const model = Object.keys(models ?? {})[0]
  if (!model || !models) return undefined
  const levels = models[model]
  return { model, effort: levels.includes("medium") ? "medium" : levels[0] }
}
