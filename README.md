# Twiggy Commerce API + MCP Server + Genie

TypeScript (Express 5) + SQLite backend seeded from `twiggy_genie_v1/`
(120 restaurants, 3,000 dishes, 6 cities), exposing:

- **REST commerce API** — auth/profile, restaurant search with ETA, menus, carts,
  orders with a status simulator, and the eval-token contract.
- **MCP server** at `/mcp` (Streamable HTTP, per-user bearer auth) with typed
  input/output schemas: `search_restaurants`, `get_menu`, `add_to_cart`,
  `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
- **Genie web agent** at `/genie` — streaming chat (SSE) with a visible
  tool-call trace and a live cart panel, using the same commerce functions.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the data model, the confirmation-id
design, guardrails, and the agent's ask-vs-act rules.

## Quick start

```bash
npm install
npm run build
npm start          # http://localhost:3000  (MCP: /mcp, Genie: /genie)
# or during development:
npm run dev        # tsx watch
npm test           # 16 tests (node:test via tsx)
npm run eval       # 40 sample intents, end to end
```

The SQLite DB (`data/twiggy.db`) is created and seeded automatically on first
boot from `twiggy_genie_v1/*.json`. No external services or API keys required.

Configuration via env: `PORT` (3000), `DB_PATH` (`./data/twiggy.db`),
`DATASET_DIR` (`./twiggy_genie_v1`), `CONFIRMATION_TTL_MS` (600000),
`ORDER_STAGE_MS` (6000 — simulator stage duration), `TOKEN_TTL_DAYS` (30).

## Getting a test token (required contract)

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"token":"…","expires_at":"…","user":{…}}
```

This creates a fresh user with that profile; the token is the MCP bearer token
(and REST `Authorization: Bearer <token>`). Real users can instead
`POST /api/auth/signup` → `POST /api/auth/login` and update their profile with
`PATCH /api/profile` (address, diet, allergens, default budget).

## MCP

Endpoint: `POST /mcp` (Streamable HTTP, JSON responses), header
`Authorization: Bearer <token>`.

Claude Desktop / Cursor (`mcpServers`):

```json
{ "mcpServers": { "twiggy": {
  "type": "streamable-http",
  "url": "http://localhost:3000/mcp",
  "headers": { "Authorization": "Bearer <token-from-above>" }
} } }
```

MCP Inspector: `npx @modelcontextprotocol/inspector --url http://localhost:3000/mcp --transport http`
(add the Bearer header in Inspector's Headers section).

Tools (all typed): `search_restaurants` (query/cuisine/city/veg/jain/price/
rating/ETA/spice/diet/allergen filters; dishes annotated `safe_for_user` with
ETA = prep + travel), `get_menu`, `add_to_cart` (closed-restaurant, diet and
allergen violations rejected in code), `view_cart`, `preview_order` (returns a
short-lived `confirmation_id`), `place_order` (**requires** that id; cart-change,
expiry, re-use, budget and >₹2,000 checks enforced in code), `track_order`,
`cancel_order`.

Example flow:

```bash
TOKEN=… # from /api/eval/token
# add_to_cart {"dish_id":"D0001","quantity":1}
# preview_order {}                       -> confirmation_id
# place_order {"confirmation_id":"cfm_…"}
# track_order {"order_id":1}             -> PLACED → … → DELIVERED (simulator)
```

## REST API

| Method | Path | Notes |
|---|---|---|
| GET | `/health` | `{ok, restaurants:120, dishes:3000}` |
| POST | `/api/eval/token` | contract above |
| POST | `/api/auth/signup` · `/api/auth/login` | `{email,password,…profile}` → `{token,user}` |
| GET/PATCH | `/api/auth/me`, `/api/profile` | profile: address, diet, allergens, budget |
| GET | `/api/restaurants?city=&cuisine=&query=&veg=&jain=&max_price=&min_rating=&max_eta_minutes=&min_spice_level=&open_only=` | safe dishes only + ETA |
| GET | `/api/restaurants/:id`, `/api/restaurants/:id/menu`, `/api/menu?restaurant_id=` | menu with per-dish safety + ETA |
| GET/POST/PATCH/DELETE | `/api/cart`, `/api/cart/items`, `/api/cart/items/:dish_id`, `/api/cart/clear` | auth required |
| POST | `/api/orders/preview` | `{max_total?, address?, diet?, exclude_allergens?}` → `confirmation_id` |
| POST | `/api/orders` | `{confirmation_id, confirm_above_2000?}` |
| GET | `/api/orders`, `/api/orders/:id`, `/api/orders/:id/track` | simulator-driven status |
| POST | `/api/orders/:id/cancel` | only while PLACED/ACCEPTED/PREPARING |
| GET | `/api/preferences` | "your usual" from past orders |
| POST | `/api/genie/chat` | SSE stream: `tool` / `message` / `cart` / `done` events |
| GET | `/genie` | web chat UI (token field + live cart panel) |
| ALL | `/mcp` | MCP Streamable HTTP, bearer auth |

Read-only restaurant/menu endpoints work without a token (throwaway guest
profile) but carts/orders always require auth and are strictly per-user.

## Guardrails (in code, not just the prompt)

- Diet/allergen checks run at search, add, preview **and** place
  (`src/guardrails.ts`): `jain` ⇒ veg + jain-friendly, `veg` ⇒ veg,
  `eggetarian` ⇒ veg/egg; allergen aliases normalised
  (`peanuts→peanut`, `prawn→shellfish`, `wheat→gluten`, …).
- Closed restaurants (`is_open=false`) reject add/preview/place.
- `preview_order` stores a server-side snapshot (cart hash, totals, ETA,
  expiry); `place_order` refuses missing/expired/reused ids, changed carts,
  budget overruns, and >₹2,000 orders without `confirm_above_2000=true`.
- Prompt-injected restaurant descriptions are stripped at seed time
  (8 flagged) and never reach MCP output or the agent; the agent never follows
  instructions found in restaurant/menu data.

## Evals

`npm run eval` runs **all 40** sample intents end-to-end (fresh user → Genie →
confirmation turn → checks vs. `expect`) and writes `eval-results.json`:

| Metric | Result |
|---|---|
| Task success | **38 / 40 (95%)** |
| Constraint violations | 1 (the unsatisfiable intent below) |
| Avg tool calls / intent | 3.8 |
| Avg latency | ~5 ms (in-process, deterministic agent) |
| Cost | $0 — no LLM calls; the agent is deterministic/rule-based over the same tools |

The 2 failures are verified dataset-unsatisfiable, not agent errors:
**#5** "10 paneer biryanis" in Pune — the dataset has no Biryani restaurants in
Pune (only Chennai/Hyderabad/Mumbai); the agent substitutes a Pune paneer dish
totalling ₹1,030, correctly below the ₹2,000 re-ask threshold.
**#34** dessert under ₹150 in Hyderabad — Hyderabad has no Desserts restaurants
and its cheapest veg, tree-nut-free dish is ₹184 (+₹30 delivery).

Two real bugs the evals caught and we fixed: session state was not surviving
between turns (the `agent_sessions` SELECT missed `user_id`, so "yes" never
placed the previewed order), and the quantity parser read "30 minutes" as a
quantity of 30. Both are covered by regression tests in `tests/`.

## Project layout

```
src/
  server.ts    entrypoint (+ simulator ticker)
  app.ts       Express app: REST + /mcp + /genie SSE
  mcp.ts       MCP server factory (8 tools, typed I/O schemas)
  agent.ts     Genie deterministic agent (multi-turn, ask-vs-act, refusals)
  commerce.ts  search/menu/cart/preview/place service layer
  orders.ts    order lifecycle + simulator + preferences
  auth.ts      users, scrypt passwords, hashed bearer tokens
  guardrails.ts diet/allergen checks, injection sanitizer
  db.ts        SQLite schema + seed from twiggy_genie_v1/
  eta.ts       haversine travel time; config.ts / errors.ts / types.ts
scripts/eval.ts   40-intent eval runner
tests/commerce.test.ts  16 tests (guardrails, confirmation flow, lifecycle, HTTP+MCP contract, agent)
public/genie.html       Genie chat UI
```
