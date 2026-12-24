# 08 · HTTP & MCP transports — `server.ts`, `app.ts`, `mcp.ts`

The edge layer. Contracts (routes/tools/shapes/errors) live in
[contracts/](../contracts/rest-api.md); this doc explains the *implementation
mechanics*: middleware, helpers, and how each transport is wired to the core.

## `src/server.ts` (23 lines) — the only process entrypoint

```ts
initDb();
const app = createApp();
const ticker = setInterval(() => { try { advanceAllActiveOrders(); } catch {} }, 1000);
ticker.unref();
app.listen(CONFIG.port, …);
```

- Order matters: DB before app (routes query at request time, but boot
  failures should surface immediately, not on first request).
- Ticker is `unref()`'d (never keeps the process alive alone) and swallows
  simulator errors by design.
- This file is the *only* place `listen()` is called; tests and Vercel use
  `createApp()` directly.

## `src/app.ts` (391 lines)

### Module-level helpers

| Helper | Behaviour |
|---|---|
| `publicUser(user)` (33–37) | Strips `password_hash` via rest-destructure (`void _ignored` marks intentional omission). Every user object leaving the API passes through here. Note `User` type doesn't even declare the field — defence in depth. |
| `bearerToken(req)` (39–43) | Case-insensitive `Authorization: Bearer <t>` extraction; anything else → `null`. |
| `requireAuth` (45–53) | `getUserByToken` → no user: `next(AppError UNAUTHORIZED 401)`; else attaches `req.user` (global Express augmentation, 24–31) and continues. |
| `optionalAuth` (56–64) | Token user if valid, else a fixed guest: id `-1`, `nonveg`, no allergens, Bengaluru centre, budget 500, `created_at` epoch. Used **only** on restaurant/menu GETs — browsing is public, carts/orders are not. Guest id −1 can never collide with a real row (autoincrement ≥1); any accidental cart write as guest would FK-fail loudly rather than corrupt. |
| `body(req)` (66–68) | `req.body ?? {}` as `Args`. |
| `queryArgs(req)` (70–77) | Flattens `req.query`: array values keep `[0]`. Values stay strings — commerce's `numberOrNull`/`isTrue` do the coercion, giving REST/MCP/LLM one parsing behaviour. |
| `wrap(handler)` (79–83) | `(req,res,next) => Promise.resolve(handler(req,res)).catch(next)` — async throws become middleware errors. Every route handler uses it; the two exceptions are `/health` (cannot throw meaningfully) and `/mcp` (custom JSON-RPC errors). |
| `parseProfileInput(input)` (85–95) | Shared signup/eval-token profile parsing: diet `?? nonveg`, city normalised else raw-string fallback (signup separately rejects unknown cities; eval-token is permissive), allergens normalised, budget finite-positive else 500. |

### `createApp()` (97–391) — assembly order

1. **Global middleware**: `cors()` (open — demo-grade; see review guide),
   `express.json()`.
2. **`/health`**: counts restaurants/dishes inside try/catch (zeros while DB
   boots), reports `genie_provider`, `llm_model`, `llm_base_url` from live
   `llmConfig()` (never the key). Public.
3. **Auth routes**: eval-token (creates `is_eval` user, 201), signup
   (validation: `@` in email, password ≥6, email free, city known-if-given →
   hash, create, issue, respond with re-read public user), login (uniform
   `INVALID_CREDENTIALS`), `GET /api/auth/me`, and profile read/update
   mounted on **both** `/api/auth/me` and `/api/profile` (PATCH+PUT).
   `updateProfile` handler converts body fields with per-field validation
   (unknown city → 400) into a typed `ProfilePatch`.
4. **Catalogue GETs** (`optionalAuth`): `/api/restaurants`,
   `/api/restaurants/:id/menu`, `/api/restaurants/:id`, `/api/menu`
   (alias: id from query/body args).
5. **Cart routes** (`requireAuth`): GET view; POST add mounted on both
   `/api/cart/items` and `/api/cart/add` (201); PATCH items (update);
   DELETE `/api/cart/items/:dish_id` and DELETE `/api/cart/items` (body);
   DELETE `/api/cart` and POST `/api/cart/clear` (clear). Aliases exist for
   grader/client compatibility — same handlers.
6. **Order routes** (`requireAuth`): POST `/api/orders/preview`,
   POST `/api/orders` (201 place), GET list, GET `:id/track` and `:id`
   (both = track), POST `:id/cancel` (path id wins over body), GET
   `/api/preferences`.
7. **Genie** `POST /api/genie/chat` — see [SSE contract](../contracts/genie-chat-sse.md)
   and [pipeline](../pipeline/request-lifecycles.md#2-genie-chat-turn-post-apigeniechat-sse) for the stream mechanics: message required (400),
   streaming unless `stream:false` *and* no SSE Accept header, events framed
   as `event: <type>\ndata: <json>\n\n`, `done` last,
   errors as `error` event (stream already committed to 200 — note this
   means SSE errors can't change HTTP status), `res.end()` in `finally`.
8. **Static UI**: if `dist-web/index.html` exists at `createApp()` time —
   `/genie` + `/genie/` serve it, `express.static` mounted at `/genie`, SPA
   fallback regex serves index for extensionless paths. Else `/genie`
   returns a helpful 503 HTML page. Registered *before* the 404 fallthrough
   but *after* API routes (order is load-bearing).
9. **`GET /`** → redirect `/genie`.
10. **MCP** `app.all('/mcp')`: token check first (401 JSON-RPC `-32001` with
    the request's JSON-RPC id echoed), then per-request
    `createMcpServer(user)` + `StreamableHTTPServerTransport`
    (`sessionIdGenerator: undefined` stateless, `enableJsonResponse: true`),
    close-handler cleanup, `transport.handleRequest(req, res, req.body)`;
    catch → 500 JSON-RPC error if headers unsent.
11. **Fallthroughs**: unmatched → 404 JSON `{error:'NOT_FOUND'}`; error
    middleware → `AppError` uses its status/body, everything else
    `errorBody`'s generic 500. (The stray `void normalizeAllergen` line is a
    no-op keeping an otherwise-unused import visibly intentional.)

`createApp` is a pure factory (no `listen`, no DB init) — tests boot it on an
ephemeral port, Vercel wraps it, `server.ts` listens on it.

## `src/mcp.ts` (260 lines)

### Result plumbing (17–41)

- `ok(payload)` → `{content:[{type:'text', text:JSON}], structuredContent:
  payload}` — both representations, because text-only clients and
  structured clients both exist.
- `fail(err)` → same shape with `errorBody(err)` JSON text + `isError:true`.
- `wrap(fn)` → try `ok(fn(args))`, catch → `fail`. The `instanceof AppError`
  branch and the generic branch are identical today (kept explicit so a
  future divergence — e.g. logging non-AppErrors — has a seam).

### Schemas

- `orderOutputSchema` (44–76): every key `serializeOrder` can emit declared
  (`order_id` typed `z.number()` — the one key clients key on; the rest
  `z.unknown()`), plus optional `placed`/`message` (only `placeOrder` adds
  them). This exists because SDK clients **validate `structuredContent`**
  against declared output schemas and error on undeclared fields — a tested
  regression class ([tests](../tests-and-eval/tests.md)).
- Shared `dietInput` (enum of the 4 diets, "never overrides a stricter
  profile diet" — enforced by `stricterDiet` in commerce) and
  `allergensInput` (string array).

### `createMcpServer(user)` (82–260)

Registers 8 tools, each: title, human/agent-facing description (these
descriptions are part of the product — MCP clients read them to decide
calls), Zod `inputSchema`, declared `outputSchema`, handler
`wrap(args => <commerceFn>(user, args))` with the **token's user closed
over** — the tool can never act as anyone else. Tools and their contracts:
[MCP tools](../contracts/mcp-tools.md).

Per-request creation is cheap and stateless-safe: no session map, no
cross-request leakage; the (user, transport, server) triple exists only for
the duration of one HTTP request and is torn down on response close.
