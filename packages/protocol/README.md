# @agent-board/protocol

The records an Agent Board app and its runner share on a Vercel Board: run
requests and run labels, machine and endpoint settings, model catalogs, agent
profiles, permission policy, handoffs and tasks. Both sides read and write
the board through these functions, so neither imports the other's code.

Every module is plain TypeScript with no I/O. The functions that need to know
which Vercel team a board lives on take the team as an argument.

```ts
import { parseRunLabel } from "@agent-board/protocol/runs/records"
import { buildHandoffJson } from "@agent-board/protocol/handoff"
```

Licensed under Apache-2.0.
