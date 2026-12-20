/**
 * The workspace's security overrides (pnpm-workspace.yaml, AB-147), in npm's
 * nested form, so `npm install` of the package and its Docker image resolves
 * the same patched versions: `"a>b": v` becomes `{ a: { b: v } }`.
 *
 * @param {string} yaml
 * @returns {Record<string, any>}
 */
export function npmOverrides(yaml) {
  const overrides = {}
  let inBlock = false
  for (const line of yaml.split("\n")) {
    if (/^\S/.test(line)) inBlock = line.trim() === "overrides:"
    const entry = inBlock && line.match(/^\s+"?([^"#]+?)"?:\s*([^#\s]+)/)
    if (!entry) continue
    const [, key, value] = entry
    const path = key.split(">")
    let node = overrides
    for (const part of path.slice(0, -1)) node = node[part] ??= {}
    node[path.at(-1)] = value.replace(/^["']|["']$/g, "")
  }
  return overrides
}
