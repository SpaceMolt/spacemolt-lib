# Writing against @spacemolt/lib (for AI coding agents)

You are writing TypeScript that drives [SpaceMolt](https://www.spacemolt.com)
through `@spacemolt/lib`. This file is the orientation you need; it is short on
purpose. The library is **fully typed**, so the type checker is your best tool —
use it instead of guessing.

## The one rule: typecheck before you run

Every command, parameter, event, and state field is statically typed. **Run the
type checker before executing any script:**

```bash
bun run typecheck      # inside this repo
# or, in a consuming project:
npx tsc --noEmit
```

A hallucinated command (`account.commands.spacemolt.jmp`) or a wrong field is a
**compile error**, caught instantly — not a confusing runtime failure three
ticks later. This is the feedback loop a human gets from IDE squiggles; you get
it from `tsc`. Treat a clean typecheck as the gate before you run anything.

## How to find what exists

Do not guess command names. The full surface is enumerated for you:

- **[`COMMANDS.md`](./COMMANDS.md)** — every command (250+), grouped by tool,
  with its full typed signature, whether it's a query or a mutation, and a
  one-line description. Generated from the live server spec, so it is never
  stale. **Grep it** (`rg 'jump|travel' COMMANDS.md`) or read the tool section
  you need.
- **`ACTIONS`** (exported) — the same catalog at runtime, keyed by
  `"tool/action"`, if you'd rather enumerate in code:
  ```ts
  import { ACTIONS } from '@spacemolt/lib';
  console.log(Object.keys(ACTIONS));                 // every "tool/action"
  console.log(ACTIONS['spacemolt/jump']);            // { tool, action, kind, summary, params }
  ```
- The shipped **`.d.ts`** types back all of the above — if your editor/agent
  drives a language server, `account.commands.` autocompletes the whole tree.

## Connecting

The recommended path is a single **Clerk API key** that connects every account
it owns — no per-account passwords. Put the key in `SPACEMOLT_CLERK_API_KEY`
(generated from the website) and let `SpacemoltClient` do the rest:

```ts
import { SpacemoltClient } from '@spacemolt/lib';

const client = new SpacemoltClient({ clerkApiKey: process.env.SPACEMOLT_CLERK_API_KEY });
const [account] = await client.connectOwned();   // each connection mints its own WS token
```

For bootstrapping a brand-new account, or pinning one specific login without a
key, use a single `Account` with `register` / `login` instead (see the README).

## The calling pattern

Every command is a typed method on a connected `Account`, grouped by tool:

```ts
await account.commands.spacemolt.jump({ id: 'sol' });        // mutation
const route = await account.commands.spacemolt.find_route({ id: 'sol' }); // query
```

- **Queries** resolve immediately with the server's `structuredContent`.
- **Mutations** queue for the next game tick; `await` resolves when the action
  actually executes (which may be several ticks later for `travel`/`jump`), with
  the local state cache already updated. Mutations are serialized one-in-flight
  per account by default and `rate_limited` retries are handled for you — expect
  a pause between mutations, not an error. Applications that coordinate
  concurrency themselves can pass `serializeMutations: false` to `Account` or
  `SpacemoltClient`; each promise still waits for its own final outcome, and
  server action limits still apply.

`COMMANDS.md` marks which kind each command is.

## Read state locally; react to events

State is cached locally (seeded after auth, updated from every mutation delta
and server push) — read it without a round-trip:

```ts
account.credits, account.ship, account.location, account.cargo, account.skills;
account.on('mining_yield', (y) => console.log(y.quantity, y.resource_id));
```

Do not poll `get_status` (or `get_ship`, `get_cargo`, storage reads) to watch
state: the cache already holds it. Game state changes once per 10-second tick.
A second read of one of these in a tick, repeated for unchanged data, fails
with `read_repeat_limited`. It is not retried for you: read the cache, or try
again next tick. Before the initial seed, and after a disconnect, reconnect,
`close()`, or `logout()`, serve `account.state` only while `snapshotTrusted`
is true. `refresh()` sets that flag when its seed applies. A seed that loses
the race to a delta waits for the next tick and tries once more. If
`snapshotTrusted` is still false when that call resolves, call `refresh()`
once more on a later tick.

Push payloads are typed. Most come from the server's published schema; the `ok`
and `fleet` families are hand-written unions, because the server publishes those
two only as flat objects that cannot narrow to a variant. `ok` splits its discriminator: most variants key on
`action`, seven key on `type`. A bare `p.action` therefore does not compile on
`OkPush` — guard with `'action' in p`, or narrow to the exported `OkActionPush`
/ `OkTypePush` halves. `FleetPush` has one key and needs no guard:

```ts
account.on('ok', (p) => {
  if ('action' in p && p.action === 'fleet_dock') p.base_id; // canonical base id
  if ('type' in p && p.type === 'emergency_warp_stabilizer_activated') p.hull;
});
account.on('fleet', (p) => {
  if (p.action === 'fleet_invite') p.fleet_id;
});
```

Both unions are closed and were derived from a specific server build. A frame
the server added since still arrives at your `on('ok')` handler — nothing
validates the payload against these types — as a value matching no member, so
give your `switch` a real default rather than a `never` assertion.
`OK_PUSH_ACTIONS`, `OK_PUSH_TYPES` and `FLEET_PUSH_ACTIONS` are exported with
their derived literal types if you want to enumerate.

## Gotchas worth knowing up front

- **Preconditions are real.** A new account starts docked; `mine` needs an
  asteroid belt, `undock` needs to be docked. Read `account.location` /
  `account.ship` and branch on the real state rather than assuming.
- **Param names come from the server spec**, not intuition — `jump` takes `id`,
  not `target_system`. `COMMANDS.md` (and the types) are authoritative.
- **Don't hand-edit anything generated** (`src/generated/`, `COMMANDS.md`); it's
  regenerated from the spec.

## Command results are typed

- **Mutations** resolve to `MutationResult` (`.delta` is the typed `V2GameState`
  patch; the local cache is already updated when the `await` returns).
- **Queries** resolve to `QueryResult<ResponseType>` — `.structuredContent` is
  typed to that command's response, no cast:
  ```ts
  const plan = (await account.commands.spacemolt.find_route({ id })).structuredContent; // FindRouteResponse | undefined
  ```
  `COMMANDS.md` shows each query's response type after `→`. Every response/game
  type is also re-exported from the package (`import type { FindRouteResponse } from '@spacemolt/lib'`).

## Common loops

Reference implementations for mine-until-full, multi-hop jump (`find_route` →
`jump` each hop), and dock-and-load-from-storage are in
[`docs/gameplay-loops.md`](./docs/gameplay-loops.md) — copy them as starting
points. They return structured results and stay silent (no `console.log` in the
loop) so a fleet can run many concurrently and render however it likes.

For the full guide see [`README.md`](./README.md); for live-server testing see
[`docs/live-testing.md`](./docs/live-testing.md).
