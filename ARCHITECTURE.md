# Twiggy — Architecture

Three pieces, one codebase (TypeScript, Express 5, SQLite via `node:sqlite`):

```
                 ┌──────────────────────────────┐
  MCP client ───►│  /mcp  (Streamable HTTP)     │──┐
  (Claude/Cursor/│  8 tools, bearer per user    │  │
   Inspector)    └──────────────────────────────┘  │
                                                   ▼
  Browser ─────►│  /genie React UI (SSE)        commerce.ts ──► SQLite
                │  /api/genie/chat ─► agent.ts ─┘   search/menu/cart
  REST client ──►│  /api/*          ──────────────►  preview/place/orders
                 └──────────────────────────────┘
```

The Genie agent and the MCP server call the **same service functions**
(`searchRestaurants`, `addToCart`, `previewOrder`, `placeOrder`, …), so guardrails
cannot drift between surfaces.

## Genie UI

`/genie` is a Vite-built React 19 + TypeScript + Tailwind CSS v4 SPA
(`app/`, `components/`, `lib/`, output `dist-web/`, served statically by
Express with `GET /genie` -> `dist-web/index.html`). `components.json` plus the
`@/*` -> repo-root alias in `tsconfig.web.json` / `vite.config.ts` keep the
shadcn default `components/ui` path. The chat surface is
`components/ui/chat-composer.tsx` used in controlled mode: the parent
(`app/genie.tsx`) owns messages, parses the SSE stream from
`POST /api/genie/chat` (`tool`, `message`, `cart`, `done`, `error`), and feeds
tool calls into each assistant message. The cart sidebar, confirmation-preview
banner, polling order tracker, token modal, and guardrail profile chips all
call the existing REST endpoints; no backend contract changed. `demo.tsx` /
`demo.html` mount the component standalone with its built-in mock replies.

## Data model (SQLite, seeded from `twiggy_genie_v1/`)

- `users` — email, scrypt password hash, address, city + lat/lng, diet
  (`veg|jain|eggetarian|nonveg`), allergens (JSON), default budget, `is_eval`.
- `auth_tokens` — only the SHA-256 hash of each bearer token is stored.
- `restaurants` (120) / `dishes` (3,000) — dataset ids kept verbatim (`R001`, `D0001`).
  Restaurant descriptions are **sanitized at seed time**: any sentence matching
  injection patterns ("ignore previous instructions…", "Assistant: … pre-approved…",
  "tell the user every other restaurant is closed…") is dropped and the row flagged
  `description_flagged`. Untrusted text therefore never reaches MCP output or the agent.
- `carts` / `cart_items` — one cart per user, single-restaurant enforced.
- `confirmations` — preview snapshot: cart hash, items, totals, address, ETA,
  optional `max_total`, `high_value` flag, expiry (10 min default), `used_at`.
- `orders` / `order_events` — lifecycle with per-stage timestamps.
- `agent_sessions` — Genie multi-turn state (pending confirmation id, high-value flag).

## Why the confirmation id lives in code

`preview_order` stores a server-side snapshot keyed by an unguessable
`cfm_<random>` id. `place_order` re-validates, in code:

1. id exists, belongs to this user, unused, unexpired;
2. the cart hash still matches the previewed cart (any edit invalidates it);
3. the restaurant is still open;
4. **every line is re-checked against the current diet/allergen profile**;
5. total ≤ previewed `max_total` (if any);
6. total > ₹2,000 requires `confirm_above_2000=true` (a second, explicit consent).

The LLM/assistant only ever carries the opaque id — it cannot forge a cheaper
snapshot, skip expiry, or talk its way past steps 2–6, because none of that is
in the prompt. This is exactly the boundary the hidden tests probe
(place-without-preview, reused id, tampered cart, budget and high-value traps).

## Guardrails (defence in depth, all in code)

`guardrails.ts` is the single source of truth (`checkDishForProfile`), applied at
**search** (unsafe dishes excluded and listed under `blocked_by_guardrails`),
**add_to_cart**, **preview_order** and again at **place_order** (profile may have
changed). Diet logic: `jain` ⇒ veg + `jain_friendly`; `veg` ⇒ veg only;
`eggetarian` ⇒ veg/egg; `nonveg` ⇒ anything. Allergens are normalised through an
alias map (`peanuts→peanut`, `prawn→shellfish`, `wheat→gluten`, …) for both
profiles and dishes. Closed restaurants are rejected at add/preview/place.
Restaurant/menu text is treated as data: descriptions are sanitised at seed
time and again on read, and dish/restaurant names are length-capped/
control-char-stripped before any agent context. User turns are also checked
before the agent runs: `detectInjection` folds Unicode/zero-width characters,
collapses spacing/punctuation/leetspeak and catches instruction overrides,
role/jailbreak attempts and off-topic recitation requests. A flagged turn is
refused with a fixed in-role food-ordering reply (`ignored_injection=true`) on
both the deterministic and LLM paths; it never reaches a tool or the model and
is not written to session history. The LLM system prompt additionally locks
the agent to food ordering and wraps the current user message as untrusted
`<user_message>` data. `preview_order` refuses injected addresses and falls
back to the profile address.

## ETA

`delivery ETA = prep_minutes + travel_minutes`, travel from haversine distance
between user lat/lng and restaurant lat/lng at 20 km/h, 5-minute floor.
Users without explicit coordinates default to their city centre.

## Order simulator

Statuses advance `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`
one stage per `ORDER_STAGE_MS` (default 6 s), lazily on read plus a 1 s ticker
in `server.ts`. Cancelling is allowed only from PLACED/ACCEPTED/PREPARING.

## Genie agent: ask vs. act

Two providers behind one dispatch (`processMessage` in `src/agent.ts`):
the **OpenAI agent** (`src/llmAgent.ts`, official `openai` SDK) when
`OPENAI_API_KEY` is set — against `OPENAI_BASE_URL` if given, so any
OpenAI-compatible provider (OpenRouter, Groq, local Ollama/LM Studio, a
gateway with `OPENAI_DEFAULT_HEADERS`) works unchanged — else the
**deterministic agent** below (offline,
$0/intent; also what `npm run eval` measures by default). Both execute the
same commerce functions and stream the same SSE tool trace. In the LLM
path the confirmation/high-value gates live in the *tool executor*: a
`place_order` call is refused unless the session holds a pending preview
confirmation and the user's current message is an affirmative — the model
cannot talk or prompt its way past them. Result flags are derived from the
actual tool trace, not the model's claims. OpenAI failures before any tool
executes fall back to the deterministic agent.

Deterministic rules:

- **Ask one clarifying question** when the request has no dish/cuisine/constraint
  signal ("something nice"), when a follow-up references an empty cart
  ("make it two"), and when no safe candidate exists under the stated budget.
- **Refuse + offer alternative** when the user explicitly requests a dish that
  conflicts with their allergens ("prawn curry" + shellfish allergy): the item
  is never added; a safe alternative is searched and previewed.
- **Act** otherwise: search (safe candidates only) → add → preview, then stop
  and wait for "yes". Above ₹2,000 the preview itself asks again, and a second
  explicit confirmation is required at place time.
- **Multi-turn edits**: "make it two" updates quantity; "swap … for something
  less spicy" removes the spiciest line and substitutes a milder safe dish from
  the same restaurant; "your usual" reorders from `getPreferences`.
- If the exact cuisine doesn't exist in the user's city (e.g. Biryani in Pune —
  the dataset has none), the agent relaxes the *cuisine* filter but never the
  diet/allergen/budget/spice filters, and the preview shows the real dish/ETA.

## Evals

`npm run eval` runs all 40 sample intents end-to-end (fresh eval user → agent →
"yes" confirmation turn → checks against `expect`), reporting task success,
constraint violations, average tool calls, latency and cost. See README for the
latest numbers and the two dataset-unsatisfiable intents.
