const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"])

export function isLoopbackHttpUrl(url: URL): boolean {
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    LOOPBACK_HOSTS.has(url.hostname)
  )
}
