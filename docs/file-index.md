# File index

Every meaningful file in the repository: what it holds, the important symbols
inside it, and the doc that explains it. Line counts are approximate and refer
to the current tree. **Frontend files are listed by name only** (out of scope
for this documentation set, per the agreed scope).

## Backend source — `src/` (TypeScript, ESM, `node:sqlite`)

| File | Approx. lines | Responsibility | Key exports | Explained in |
|---|---:|---|---|---|
| `src/server.ts` | 23 | Process entrypoint: init DB, build app, start order-simulator ticker, `listen()` | — (side-effectful module) | [08](code-explanation/08-http-and-mcp-transports.md) |
| `src/app.ts` | 391 | Express app factory: all REST routes, Genie SSE endpoint, `/mcp` mounting, static UI serving, error middleware | `createApp` | [08](code-explanation/08-http-and-mcp-transports.md), [REST](contracts/rest-api.md), [SSE](contracts/genie-chat-sse.md) |
| `src/config.ts` | 115 | Constants (cities, diets, allergens, fees/thresholds), frozen `CONFIG`, live-read `llmConfig()` | `CONFIG`, `llmConfig`, `CITY_CENTERS`, `DIETS`, `ALLERGEN_ALIASES`, numeric constants | [01](code-explanation/01-foundations.md) |
| `src/types.ts` | 55 | Core domain types + loose `Args` bag + `Violation` shape | `User`, `Restaurant`, `Dish`, `Diet`, `VegType`, `Args`, `Violation` | [01](code-explanation/01-foundations.md) |
| `src/errors.ts` | 23 | `AppError` class and the uniform error-body serializer | `AppError`, `errorBody` | [01](code-explanation/01-foundations.md) |
| `src/db.ts` | 278 | SQLite open/init, full schema, dataset seeding, row→domain mappers, JSON parsing helper | `initDb`, `getDb`, `closeDb`, `parseJson`, `nowIso`, `mapRestaurant`, `mapDish`, `Row` | [02](code-explanation/02-database.md), [dataset](dataset-and-seeding.md) |
| `src/guardrails.ts` | 203 | Profile normalisation, diet/allergen safety (single source of truth), prompt-injection detection/sanitisation | `checkDishForProfile`, `dietAllowsDish`, `detectInjection`, `sanitizeRestaurantDescription`, `normalize*`, `stripControlChars` | [03](code-explanation/03-guardrails.md) |
| `src/eta.ts` | 42 | Haversine distance, travel-time floor, delivery ETA composition | `haversineKm`, `travelMinutes`, `deliveryEta`, `LatLng` | [01](code-explanation/01-foundations.md) |
| `src/auth.ts` | 158 | scrypt password hashing, bearer tokens (SHA-256 at rest), user CRUD + profile updates | `hashPassword`, `verifyPassword`, `issueToken`, `getUserByToken`, `createUser`, `updateUserProfile` | [04](code-explanation/04-auth.md) |
| `src/commerce.ts` | 836 | **Core domain service** shared by REST, MCP and both agents: search, menu, cart, preview (confirmation snapshot), place (order transaction) | `searchRestaurants`, `getMenu`, `getRestaurant`, `buildCartView`/`viewCart`, `addToCart`, `updateCartItem`, `removeFromCart`, `clearCart`, `previewOrder`, `placeOrder`, `cartHashFromItems`, `tokenize` | [05](code-explanation/05-commerce-search-and-menu.md), [06](code-explanation/06-commerce-cart-and-checkout.md) |
| `src/orders.ts` | 297 | Order lifecycle simulator (time-based stage advancement), order serialisation, track/cancel/list, usual-order preferences | `trackOrder`, `cancelOrder`, `listOrders`, `getPreferences`, `advanceOrder`, `advanceAllActiveOrders`, `serializeOrder` | [07](code-explanation/07-orders.md) |
| `src/agent.ts` | 528 | Genie provider dispatch + deterministic rule-based agent + shared session store + tool-result summariser | `processMessage`, `processDeterministicMessage`, `loadSession`, `saveSession`, `AgentResult`, `ToolCallRecord`, `summarizeToolResult` | [09](code-explanation/09-agent-deterministic.md) |
| `src/llmAgent.ts` | 491 | OpenAI-compatible Genie agent: tool schemas, client cache, bounded rate-limit wait/retry, history, confirmation gates in the tool executor, token loop | `processMessageLLM`, `GENIE_TOOLS`, `ChatClientLike` | [10](code-explanation/10-agent-llm.md) |
| `src/mcp.ts` | 260 | MCP server factory: 8 tools with Zod input/output schemas wrapping the same commerce/orders functions | `createMcpServer` | [08](code-explanation/08-http-and-mcp-transports.md), [MCP](contracts/mcp-tools.md) |

Dependency direction (no cycles): `server/app/mcp/agents → commerce/orders/auth
→ db/guardrails/eta → config/types/errors`. See
[pipeline overview](pipeline/overview.md).

## Tests & scripts

| File | Approx. lines | Responsibility | Explained in |
|---|---:|---|---|
| `tests/commerce.test.ts` | 565 | The whole automated suite: 24 `node:test` tests (guardrails, injection, commerce traps, confirmation flow, lifecycle, HTTP+MCP contract, both agents, rate-limit retry, provider config). Run with `npm test` (pins `GENIE_PROVIDER=deterministic`). | [Tests](tests-and-eval/tests.md) |
| `scripts/eval.ts` | 202 | Offline eval runner over the 40 intents in `twiggy_genie_v1/intents.json`; writes `eval-results.json`. `npm run eval` / `npm run eval -- --llm`. | [Eval harness](tests-and-eval/eval-harness.md) |
| `eval-results.json` | generated | Last eval report (summary + per-intent rows). Generated output, not source. | [Eval harness](tests-and-eval/eval-harness.md) |

## Dataset & seed data — `twiggy_genie_v1/`

| File | Contents | Used by code? |
|---|---|---|
| `restaurants.json` | 120 restaurants (20 per city × 6 cities), fields § [dataset](dataset-and-seeding.md) | **Yes** — seeded by `seedIfEmpty()` |
| `dishes.json` | 3,000 dishes, 25 per restaurant | **Yes** — seeded by `seedIfEmpty()` |
| `intents.json` | 40 eval intents: `profile` + `text` + `expect` | **Yes** — read by `scripts/eval.ts` only |
| `restaurants.csv` / `dishes.csv` | CSV mirrors of the two JSON files (allergens `;`-separated) | No — reference copies from the original dataset package |
| `README.md` | Upstream dataset notes (ids must be kept, ETA rule, injection warning) | No — documentation |

Full detail: [Dataset & seeding](dataset-and-seeding.md).

## Root configuration & deployment glue

One-line roles only (build/deploy has no dedicated doc in this set):

| File | Role |
|---|---|
| `package.json` | Scripts (`build`, `start`, `dev`, `typecheck`, `test`, `eval`), dependencies, Node `24.x` engines pin. |
| `tsconfig.json` | Server TS config → emits `src/` to `dist/` (ESM/NodeNext). |
| `tsconfig.web.json` | Web TS config for the frontend (out of scope here). |
| `vite.config.ts` | Frontend build to `dist-web/` with base `/genie/` (out of scope). |
| `vercel.json` | Vercel: build command, static output `dist-web`, rewrites `/api/*`, `/mcp`, `/health` → `api/index.js`, includes dataset in the function bundle. |
| `api/index.js` | Serverless entrypoint wrapping the built Express app from `dist/`; lazily inits DB (falls back to `/tmp/twiggy.db`). |
| `.env.example` | Documents every env var (PORT, DB_PATH, LLM provider settings, TTLs). |
| `.gitignore` | Ignores `node_modules/`, `dist/`, `dist-web/`, `data/`, `*.db*`, `.env`, `.vercel`. Its presence is why local `.env`/DB never deploy. |
| `components.json` | shadcn configuration for the frontend (out of scope). |
| `problem_statement.txt`, `README.md`, `ARCHITECTURE.md` | Assignment statement and pre-existing project docs. |

Generated at runtime/build (gitignored, never source):
`dist/` (compiled server), `dist-web/` (compiled UI), `data/twiggy.db`
(+ `-wal`/`-shm`) local SQLite file.

## Frontend — listed only, not documented here

| Path | What it is (name-level only) |
|---|---|
| `index.html`, `demo.html`, `demo.tsx` | Vite entry pages / standalone component demo. |
| `app/main.tsx`, `app/demo-main.tsx`, `app/genie.tsx`, `app/api.ts`, `app/globals.css` | React app entrypoints, the Genie page, REST/SSE client, styles. |
| `components/ui/chat-composer.tsx`, `components/ui/markdown.tsx` | Chat UI component and Markdown renderer. |
| `components/genie/cart-panel.tsx`, `components/genie/order-tracker.tsx`, `components/genie/connect-modal.tsx` | Cart sidebar, order tracker, token modal. |
| `lib/utils.ts` | `cn` class-name helper. |

The backend contract the frontend consumes is fully documented in
[contracts/](contracts/rest-api.md) regardless.
