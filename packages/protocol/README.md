# @ab-runner/protocol

The records an Agent Board app and its runner share on a Vercel Board: run
requests and run labels, machine and endpoint settings, model catalogs, agent
profiles, permission policy, handoffs and tasks. Both sides read and write
the board through these functions, so neither imports the other's code.

Every module is plain TypeScript with no I/O. The functions that need to know
which Vercel team a board lives on take the team as an argument.

```ts
import { parseRunLabel } from "@ab-runner/protocol/runs/records"
import { buildHandoffJson } from "@ab-runner/protocol/handoff"
```

See [docs/interface.md](../../docs/interface.md) for the full control-plane
contract, record ownership, trust rules, compatibility guidelines, and a worked
minimal example.

Licensed under Apache-2.0.
