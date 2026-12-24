# Pipeline overview — architecture & boot

## One-sentence architecture

Three interfaces (REST, Genie chat, MCP) sit on **one shared commerce core**
in a single TypeScript process over one SQLite database — every interface
calls the same service functions, so guardrails cannot drift between them.

```mermaid
flowchart LR
    subgraph clients["Clients"]
        UI["Browser UI<br/>(frontend, out of scope)"]
        REST["REST clients / graders"]
        MCPc["MCP clients<br/>(Claude, Cursor, Inspector)"]
        EVAL["scripts/eval.ts"]
    end
    subgraph app["Express app · src/app.ts"]
        R["REST routes /api/*"]
        G["Genie SSE<br/>POST /api/genie/chat"]
        M["MCP transport<br/>/mcp"]
    end
    subgraph core["Shared core"]
        A["Agents<br/>agent.ts · llmAgent.ts"]
        C["commerce.ts<br/>search · menu · cart · preview · place"]
        O["orders.ts<br/>simulator · track · cancel · preferences"]
        AU["auth.ts"]
    end
    DB[("SQLite<br/>node:sqlite")]
    subgraph guard["Cross-cutting"]
        GR["guardrails.ts<br/>diet · allergens · injection"]
        CFG["config.ts + eta.ts + errors.ts"]
    end
    UI --> R & G
    REST --> R
    MCPc --> M
    EVAL --> A
    R --> C & O & AU
    G --> A
    M --> C & O
    A --> C & O
    C & O & AU --> DB
    C --> GR & CFG
    A --> GR
    DB -. "seeded from" .-> DS["twiggy_genie_v1/*.json"]
```

## Layers and dependency rules

| Layer | Files | May depend on | Rule |
|---|---|---|---|
| **Transports** | `app.ts`, `mcp.ts`, `server.ts`, `api/index.js` | core, guardrails | Translate HTTP/JSON-RPC ⇄ service calls; own auth extraction and error→HTTP mapping. No business rules. |
| **Agents** | `agent.ts`, `llmAgent.ts` | commerce, orders, guardrails | *Select* among safe candidates and orchestrate turns; never re-implement safety — commerce re-checks everything. |
| **Domain services** | `commerce.ts`, `orders.ts`, `auth.ts` | `db.ts`, `guardrails.ts`, config/eta/errors | All state transitions and refusals live here. Every public function takes `(user, Args)` and throws `AppError`. |
| **State & rules** | `db.ts`, `guardrails.ts` | config | SQLite access + row mappers; the single diet/allergen/injection rulebook. |
| **Foundations** | `config.ts`, `types.ts`, `errors.ts`, `eta.ts` | nothing (meta) | Constants, types, error type, pure geo maths. |

The arrow that matters most: **agents → commerce**. The deterministic agent
only picks dishes that `searchRestaurants` already deemed safe; the LLM agent
only *proposes* tool calls that `executeTool` runs through the same commerce
functions. A prompt can therefore never talk the system into an unsafe order —
the worst case is a refused tool call recorded in the trace.

## Boot sequence (local process)

```mermaid
sequenceDiagram
    participant OS as node dist/server.js
    participant CFG as src/config.ts
    participant DB as src/db.ts initDb()
    participant APP as src/app.ts createApp()
    participant TICK as 1s ticker
    OS->>CFG: import (loads .env, freezes CONFIG)
    OS->>DB: initDb()
    DB->>DB: mkdir db dir, open DatabaseSync
    DB->>DB: PRAGMA foreign_keys=ON, journal_mode=WAL
    DB->>DB: exec SCHEMA (CREATE TABLE IF NOT EXISTS…)
    DB->>DB: seedIfEmpty() — if restaurants table empty,<br/>load twiggy_genie_v1/*.json in one transaction,<br/>sanitising descriptions (see dataset doc)
    OS->>APP: createApp() — registers routes in order
    OS->>TICK: setInterval 1000ms → advanceAllActiveOrders() (unref'd)
    OS->>OS: app.listen(CONFIG.port)
```

Details per step: [02-database](../code-explanation/02-database.md) for
`initDb`/`seedIfEmpty`, [08-transports](../code-explanation/08-http-and-mcp-transports.md)
for `createApp`/`server.ts`.

Serverless variant (one paragraph): on Vercel, `api/index.js` lazily runs the
same `initDb()` + `createApp()` on first request and hands the Express app the
request; `vercel.json` rewrites `/api/*`, `/mcp`, `/health` to it and serves
`dist-web/` statically. DB path defaults to `/tmp/twiggy.db` when `VERCEL` is
set. No other code path differs.

## Where state lives

| State | Table(s) | Written by | Read by |
|---|---|---|---|
| Users, tokens | `users`, `auth_tokens` (hash only) | `auth.ts` | every authed request |
| Catalogue | `restaurants`, `dishes` | seeding only | search/menu/cart (read-only thereafter) |
| Carts | `carts`, `cart_items` | commerce cart functions | cart view, preview/place |
| Pending previews | `confirmations` (`used_at`, `expires_at`, snapshot) | `previewOrder` | `placeOrder` |
| Orders | `orders`, `order_events` | `placeOrder` (insert), `orders.ts` (advance/cancel) | track/list/preferences |
| Agent sessions | `agent_sessions` (`state_json`, `messages_json`) | both agents via `finish()` | next turn of same session |

There is **no in-memory domain state** except the module-level DB handle and
the cached LLM client — restart the process and everything except `/tmp`-DB
/serverless ephemera is intact from SQLite.

## The three requests in one picture

- **REST**: `app.ts` route → auth middleware → one commerce/orders/auth call →
  JSON. (`wrap()` forwards throws to the error middleware.)
- **Genie chat**: `app.ts` opens an SSE stream → `processMessage` dispatches
  deterministic vs LLM → both emit `AgentEvent`s (tool/message/cart) that the
  route frames as SSE; final `AgentResult` as `done`.
- **MCP**: `app.ts` authenticates the bearer token, creates a per-request
  `McpServer` bound to that user, and hands it a stateless Streamable HTTP
  transport; tool handlers are thin Zod-validated wrappers over the same
  commerce functions.

Sequence diagrams for each: [request lifecycles](request-lifecycles.md).
The money path state machine: [order & checkout lifecycle](order-checkout-lifecycle.md).
