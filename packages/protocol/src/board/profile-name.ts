import { createHash } from "node:crypto"

/**
 * Board profile names (DESIGN §7.2): a letter, then up to 31 letters, digits,
 * or hyphens. Vercel usernames usually fit; the rest are normalized
 * deterministically (AB-01): a lowercase ASCII stem plus a 12-hex digest of
 * the original username, so the result starts with a letter and fits in 32
 * characters. The suffix reduces collisions; it isn't a globally unique id.
 */
export const PROFILE_NAME = /^[A-Za-z][A-Za-z0-9-]{0,31}$/

export function profileName(username: string): string {
  if (PROFILE_NAME.test(username)) return username
  const stem = username
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  const prefix = /^[a-z]/.test(stem) ? stem : `u-${stem}`
  const suffix = createHash("sha256")
    .update(username)
    .digest("hex")
    .slice(0, 12)
  return `${prefix.slice(0, 19)}-${suffix}`
}

/**
 * Vercel's id_token carries no `picture` (AB-01), so the avatar is Vercel's
 * own for the username; the account menu falls back to initials if it fails to load.
 */
export function avatarUrl(username: string): string {
  return `https://vercel.com/api/www/avatar?u=${encodeURIComponent(username)}&s=64`
}
