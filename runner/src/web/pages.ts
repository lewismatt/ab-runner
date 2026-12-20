/**
 * Direct-open fallback pages served by the runner on its own tailnet address
 * (DESIGN §14.7, AB-66 AC 6): when a phone or desktop browser blocks the
 * public board page from calling a private tailnet address, opening
 * `https://<machine>.<tailnet>.ts.net/` or `/runs/<run id>` directly in the
 * browser still lets the owner watch the live stream over Tailscale.
 */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

const BASE_STYLES = `
:root {
  color-scheme: dark;
  --bg: #0b0d10;
  --panel: #13171d;
  --border: #232a34;
  --text: #e6edf3;
  --muted: #8b95a5;
  --accent: #e65400;
  --ok: #2fa37a;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, sans-serif;
}
main { max-width: 960px; margin: 0 auto; padding: 24px 16px 64px; }
header { border-bottom: 1px solid var(--border); padding-bottom: 16px; margin-bottom: 20px; }
.eyebrow {
  font: 11px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--muted);
}
h1 {
  margin: 6px 0 8px;
  font: 600 20px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace;
}
.meta { color: var(--muted); font-size: 13px; display: flex; flex-wrap: wrap; gap: 12px; }
.badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--panel);
  font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
}
.dot { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); }
.dot.ok { background: var(--ok); }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
ul.runs { list-style: none; padding: 0; margin: 16px 0; display: grid; gap: 8px; }
ul.runs li a {
  display: flex;
  justify-content: space-between;
  align-items: center;
  min-height: 44px;
  padding: 10px 14px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--panel);
  color: var(--text);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
ul.runs li a:hover { border-color: var(--accent); text-decoration: none; }
.events { display: grid; gap: 10px; }
.event {
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--panel);
  padding: 10px 12px;
}
.event-head {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
  color: var(--muted);
  font: 11px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
}
.event pre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font: 12.5px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
}
.empty { color: var(--muted); padding: 20px 0; }
`

export type IndexPageData = {
  machine: string
  version: string
  user: string | null
  slots: number
  free: number
  running: readonly string[]
  savedRuns: readonly string[]
}

export function renderIndexPage(data: IndexPageData): string {
  const runningSet = new Set(data.running)
  const allRuns = [
    ...data.running,
    ...data.savedRuns.filter((id) => !runningSet.has(id)),
  ]
  const items =
    allRuns.length === 0
      ? `<p class="empty">No active or saved local runs on ${escapeHtml(data.machine)}.</p>`
      : `<ul class="runs">${allRuns
          .map((id) => {
            const live = runningSet.has(id)
            return `<li><a href="/runs/${encodeURIComponent(id)}"><span>${escapeHtml(id)}</span><span class="badge"><span class="dot${live ? "" : " ok"}"></span>${live ? "live" : "saved"}</span></a></li>`
          })
          .join("")}</ul>`

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(data.machine)} · Agent Board runner</title>
  <style>${BASE_STYLES}</style>
</head>
<body>
  <main>
    <header>
      <div class="eyebrow">agent-board runner · ${escapeHtml(data.version)}</div>
      <h1>${escapeHtml(data.machine)}</h1>
      <div class="meta">
        <span class="badge"><span class="dot ok"></span>${escapeHtml(data.user ?? "tailnet")}</span>
        <span class="badge">slots ${data.free}/${data.slots} free</span>
      </div>
    </header>
    <section>
      <div class="eyebrow">Sessions on this machine</div>
      ${items}
    </section>
  </main>
</body>
</html>`
}

export function renderRunPage(data: {
  machine: string
  runId: string
  user: string | null
  live: boolean
}): string {
  const runJson = JSON.stringify(data.runId).replace(/</g, "\\u003c")
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(data.runId)} · ${escapeHtml(data.machine)}</title>
  <style>${BASE_STYLES}</style>
</head>
<body>
  <main>
    <header>
      <div class="eyebrow"><a href="/">← ${escapeHtml(data.machine)}</a> · ${escapeHtml(data.user ?? "tailnet")}</div>
      <h1>${escapeHtml(data.runId)}</h1>
      <div class="meta">
        <span class="badge"><span id="dot" class="dot"></span><span id="state">${data.live ? "connecting" : "replaying log"}</span></span>
        <a class="badge" href="/runs/${encodeURIComponent(data.runId)}/log">raw .jsonl</a>
      </div>
    </header>
    <section id="events" class="events" aria-live="polite"></section>
  </main>
  <script>
    (() => {
      const runId = ${runJson};
      const list = document.getElementById("events");
      const stateEl = document.getElementById("state");
      const dotEl = document.getElementById("dot");
      const setState = (words, ok) => {
        stateEl.textContent = words;
        dotEl.className = ok ? "dot ok" : "dot";
      };
      const summarize = (ev) => {
        switch (ev.type) {
          case "message":
            return { label: "message · " + ev.role, body: ev.text || "" };
          case "tool_call":
            return { label: "tool · " + ev.name, body: JSON.stringify(ev.input, null, 2) || "" };
          case "tool_result":
            return { label: "result · " + (ev.ok ? "ok" : "error"), body: ev.output || "" };
          case "file_change":
            return { label: "file · " + ev.change, body: ev.path || "" };
          case "status":
            return { label: "status · " + ev.state, body: ev.text || "" };
          default:
            return { label: String(ev.type || "event"), body: JSON.stringify(ev) };
        }
      };
      const source = new EventSource("/runs/" + encodeURIComponent(runId) + "/events");
      source.onopen = () => setState("live", true);
      source.onmessage = (msg) => {
        let ev;
        try { ev = JSON.parse(msg.data); } catch { return; }
        const info = summarize(ev);
        const card = document.createElement("article");
        card.className = "event";
        const head = document.createElement("div");
        head.className = "event-head";
        const kind = document.createElement("span");
        kind.textContent = info.label;
        const time = document.createElement("span");
        time.textContent = typeof ev.at === "string" ? ev.at.slice(11, 19) + "Z" : "";
        head.append(kind, time);
        const pre = document.createElement("pre");
        pre.textContent = info.body;
        card.append(head, pre);
        list.append(card);
      };
      source.addEventListener("end", () => {
        setState("ended", true);
        source.close();
      });
      source.onerror = () => {
        if (source.readyState === EventSource.CLOSED) return;
        setState("reconnecting", false);
      };
    })();
  </script>
</body>
</html>`
}
