# Twiggy Commerce API + MCP Server + Genie

## Deployed URl [https://accio-submission.vercel.app/genie]

TypeScript (Express 5) + SQLite backend seeded from `twiggy_genie_v1/`
(120 restaurants, 3,000 dishes, 6 cities), exposing:

- **REST commerce API** — auth/profile, restaurant search with ETA, menus, carts,
  orders with a status simulator, and the eval-token contract.
- **MCP server** at `/mcp` (Streamable HTTP, per-user bearer auth) with typed
  input/output schemas: `search_restaurants`, `get_menu`, `add_to_cart`,
  `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
- **Genie web agent** at `/genie` — polished React + TypeScript + Tailwind UI
  (Vite, shadcn-style structure) with streaming chat (SSE), visible collapsible
  tool-call trace, live cart + preview confirmation panel, order tracking,
  profile/guardrail chips, token onboarding modal, and light/dark themes.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the data model, the confirmation-id
design, guardrails, and the agent's ask-vs-act rules.

## Quick start

```bash
npm install
cp .env.example .env   # optional: fill OPENAI_API_KEY for the LLM Genie (see below)
npm run build      # tsc (server -> dist/) + Vite (UI -> dist-web/)
npm start          # http://localhost:3000  (MCP: /mcp, Genie: /genie)
# or during development:
npm run dev        # API (tsx watch :3000) + Vite UI (:5173) together
#   UI: http://localhost:5173/genie/  · component demo: http://localhost:5173/genie/demo.html
npm test           # 24 tests (node:test via tsx; pinned to deterministic provider)
npm run typecheck  # server + web TypeScript
npm run eval       # 40 sample intents, deterministic Genie (free, reproducible)
npm run eval -- --llm   # same intents through the OpenAI Genie (needs a key; reports cost)
```

The SQLite DB (`data/twiggy.db`) is created and seeded automatically on first
boot from `twiggy_genie_v1/*.json`. No external services are required; an
OpenAI key is optional (see Genie providers below).

## Deploying on Vercel

`vercel.json` + `api/index.js` wrap the built Express app (`dist/`) as a
serverless function: static UI from `dist-web/`, and `/api/*`, `/mcp`,
`/health` rewritten to the function. Import the repo in Vercel (Node 24),
set `OPENAI_*` env vars in the dashboard if wanted (`.env` is gitignored and
never deployed), and deploy — no extra settings needed.

> **SQLite caveat:** serverless filesystems are read-only except `/tmp`, so
> on Vercel the DB lives at `/tmp/twiggy.db` and the dataset re-seeds on cold
> starts. Tokens, carts and orders are therefore **ephemeral** (they can
> reset or differ between instances) — fine for demos/evals, but use a
> persistent host (or a real database) for durable data.

Configuration via env (`.env` supported): `PORT` (3000), `DB_PATH`
(`./data/twiggy.db`), `DATASET_DIR` (`./twiggy_genie_v1`),
`CONFIRMATION_TTL_MS` (600000), `ORDER_STAGE_MS` (6000 — simulator stage
duration), `TOKEN_TTL_DAYS` (30), `OPENAI_API_KEY`, `OPENAI_MODEL`
(`gpt-4o-mini`), `OPENAI_BASE_URL`, `GENIE_PROVIDER` (`auto|openai|deterministic`),
`LLM_RATE_LIMIT_MAX_RETRIES` (4), `LLM_RATE_LIMIT_BASE_MS` (1000),
`LLM_RATE_LIMIT_MAX_WAIT_MS` (15000 per wait). Transient LLM 429s wait
(`Retry-After` or exponential backoff) and retry so a turn isn't dismissed.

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

## Genie UI (React + Tailwind + shadcn structure)

The `/genie` page is a React 19 + TypeScript app bundled by Vite and served by
Express from `dist-web/` (base path `/genie/`). It keeps the original SSE
contract (`POST /api/genie/chat`) and adds:

- **Token onboarding** — paste a bearer token or generate an eval profile
  (diet, allergens, city, budget) from the UI; stored in `localStorage`.
- **Chat** — the integrated `components/ui/chat-composer.tsx` (framer-motion
  animations, emoji picker, `@` quick-prompts, provider selector, stop button)
  wired to `tool` / `message` / `cart` / `done` / `error` SSE events. Assistant
  replies render as GitHub-flavoured Markdown (lists, bold, inline code, tables,
  links, code blocks) via `react-markdown` + `remark-gfm`.
- **Tool trace** — every `tool` event renders as an expandable step with
  args and result summary, attached to the assistant message.
- **Live cart** — restaurant, items (veg mark, spice, Jain flag), totals,
  budget/₹2,000 warnings, pending-preview confirmation card, refresh/clear.
  The cart is reconciled from `GET /api/cart` after every agent turn, when the
  order status changes, on focus, and every 5s; SSE updates are revision-guarded
  so stale hydration responses can never overwrite the latest cart.
- **Order tracking** — after `place_order`, status timeline polls
  `GET /api/orders/:id/track` and supports cancellation.
- **Theme** — light/dark toggle persisted locally.

Project structure (shadcn conventions, root-level `components/ui`):

```
components/ui/chat-composer.tsx   supplied component (enhanced with controlled
                                  messages/sending, tool trace, quick prompts, empty state)
components/genie/                 cart-panel.tsx, order-tracker.tsx, connect-modal.tsx
lib/utils.ts                      cn() = clsx + tailwind-merge
app/globals.css                   Tailwind v4 entry + theme vars
app/genie.tsx, app/api.ts         Genie app + SSE client
app/main.tsx, demo-main.tsx       Vite entries
demo.tsx                          ChatComposerDemo (standalone component demo)
components.json                   shadcn config (aliases point at @/*, css app/globals.css)
vite.config.ts, tsconfig.web.json Vite config (@ -> repo root), web TS config
```

**Why `/components/ui` is the project root:** `components.json` and
`tsconfig.web.json` map `@/*` to the repository root (`"./*"`), so shadcn's
default `/components/ui` folder and `@/lib/utils` import resolve exactly as
written. Keep new shadcn components under `components/ui/`; Tailwind scans the
whole project from `app/globals.css`. The demo page is served at
`/genie/demo.html` after `npm run build` (or `http://localhost:5173/genie/demo.html`
in dev). Install extra shadcn components with `npx shadcn@latest add <name>`
(uses `components.json`).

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
  (8 flagged) and again on read, so they never reach MCP output or the agent;
  the agent never follows instructions found in restaurant/menu data.
- User-turn prompt injection is blocked before any tool/model call on both
  providers: override/jailbreak/role-change/off-topic/recitation requests
  (`ignore all previous commands…`, `recite a poem…`, obfuscated spacing) get a
  fixed in-role refusal, set `ignored_injection=true`, and are never persisted
  into LLM conversation history. The LLM prompt also locks the role to food
  ordering and wraps the user message as untrusted data.

## Genie providers (deterministic ↔ OpenAI)

Genie has two interchangeable providers behind one dispatch point
(`processMessage` in `src/agent.ts`):

- **OpenAI** (`src/llmAgent.ts`, official `openai` package) — used when
  `OPENAI_API_KEY` is set and `GENIE_PROVIDER` is not `deterministic`.
  Chat-Completions tool loop over the same commerce functions as MCP, with
  session history in `agent_sessions`. The model still cannot bypass code
  guardrails: the tool executor refuses `place_order` without a pending
  preview confirmation from this session plus the user's explicit "yes",
  and >₹2,000 needs a second confirmation — all enforced outside the prompt.
  Token usage + estimated cost are returned as `llm_usage` on the result.
  Any OpenAI failure before tools execute falls back to the deterministic agent.

  **Custom provider (any OpenAI-compatible endpoint):** set `OPENAI_BASE_URL`
  (and a provider-appropriate `OPENAI_MODEL` + key). The endpoint must support
  Chat Completions with tool calling. `GET /health` shows the active
  `genie_provider`, `llm_model` and `llm_base_url` (never the key).

  | Provider | `OPENAI_BASE_URL` | `OPENAI_MODEL` example |
  |---|---|---|
  | OpenAI (default) | *(unset)* | `gpt-4o-mini` |
  | OpenRouter | `https://openrouter.ai/api/v1` | `openai/gpt-4o-mini` (provider-prefixed ids) |
  | Groq | `https://api.groq.com/openai/v1` | `llama-3.3-70b-versatile` |
  | Ollama (local) | `http://localhost:11434/v1` | `llama3.1` (key: any non-empty string) |
  | LM Studio (local) | `http://localhost:1234/v1` | your loaded model id |

  Gateways needing extra headers: `OPENAI_DEFAULT_HEADERS={"X-Custom":"value"}`.
  (Azure OpenAI is not wire-compatible out of the box — front it with a gateway
  that exposes the standard Chat Completions path, and pass its headers above.)
- **Deterministic** (`processDeterministicMessage`) — rule-based, offline,
  $0. Default when no key is configured (`GENIE_PROVIDER=deterministic` forces it).

## Evals

`npm run eval` runs **all 40** sample intents end-to-end (fresh user → Genie →
confirmation turn → checks vs. `expect`) and writes `eval-results.json`:

| Metric | Result |
|---|---|
| Task success | **38 / 40 (95%)** |
| Constraint violations | 1 (the unsatisfiable intent below) |
| Avg tool calls / intent | 3.8 |
| Avg latency | ~5 ms (in-process, deterministic agent) |
| Cost | $0 deterministic (default). `npm run eval -- --llm` measures the OpenAI Genie (tokens + estimated $ from usage counters) |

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
  agent.ts     Genie dispatch + deterministic agent (multi-turn, ask-vs-act, refusals)
  llmAgent.ts  Genie OpenAI agent (official openai SDK, tool loop, code-side gates)
  commerce.ts  search/menu/cart/preview/place service layer
  orders.ts    order lifecycle + simulator + preferences
  auth.ts      users, scrypt passwords, hashed bearer tokens
  guardrails.ts diet/allergen checks, injection sanitizer
  db.ts        SQLite schema + seed from twiggy_genie_v1/
  eta.ts       haversine travel time; config.ts / errors.ts / types.ts
scripts/eval.ts   40-intent eval runner
tests/commerce.test.ts  24 tests (guardrails, injection hardening, confirmation flow, lifecycle, HTTP+MCP contract, agent, stubbed-LLM loop, rate-limit retry)
components/ui/         shadcn-style UI components (chat-composer.tsx)
components/genie/      Genie-specific CartPanel, OrderTracker, ConnectModal
app/                   React app (genie.tsx, api.ts, globals.css, entries)
lib/utils.ts           cn() helper
demo.tsx, demo.html    standalone ChatComposer demo entry
vite.config.ts         Vite build (-> dist-web/, base /genie/, @ alias)
```
