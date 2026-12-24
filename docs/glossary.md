# Glossary

Terms as this codebase actually uses them. Where a term has a precise
code-level meaning, the defining file is cited.

## Domain terms

| Term | Meaning in Twiggy |
|---|---|
| **Cart / cart view** | The one cart per user (`carts` row + `cart_items`). The *cart view* (`buildCartView`, `src/commerce.ts:411`) is the computed projection returned everywhere: restaurant, priced items, subtotal, delivery fee (₹30 flat), total, `high_value`, `over_default_budget`. |
| **Confirmation (`confirmation_id`)** | Opaque id (`cfm_<32 hex>`) of a server-side preview snapshot in `confirmations`. `placeOrder` requires it; it is single-use and expires (default 10 min). The client/agent only ever carries the id — pricing lives in the snapshot. |
| **Snapshot** | The frozen preview payload stored as `snapshot_json`: restaurant, items with prices, totals, address, ETA. `placeOrder` orders from the snapshot, not from re-pricing the live cart. |
| **Cart hash** | SHA-256 over `{restaurant_id, [{dish_id, quantity}]}` sorted by dish id (`cartHashFromItems`). If the live cart's hash ≠ snapshot hash at place time → `CART_CHANGED`. Prices are deliberately excluded (quantities are what must not drift). |
| **Preview** (`preview_order`) | Re-validating the whole cart and minting a confirmation. Always required before placing; also where budget (`max_total`) is enforced pre-order. |
| **High-value order** | Total > ₹2,000 (`HIGH_VALUE_THRESHOLD`). Needs a *second* explicit confirmation: `confirm_above_2000=true` at place time (commerce), and agents ask twice (agent layer). |
| **Usual order** | From `getPreferences`: most recent DELIVERED order, else most recent non-cancelled order. Used by "reorder my usual". |
| **Simulator stage** | Orders advance `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, one stage per `ORDER_STAGE_MS` (default 6s) of wall-clock since `placed_at`. Purely time-derived; see [orders](code-explanation/07-orders.md). |
| **ETA** | `prep_minutes + travel_minutes`; travel = haversine distance at 20 km/h with a 5-minute floor (`src/eta.ts`). Distinct from simulator stage timing. |

## Diets & allergens

| Term | Meaning |
|---|---|
| **Diet** (`Diet`) | User profile restriction: `nonveg` (anything) ⊃ `eggetarian` (veg+egg) ⊃ `veg` ⊃ `jain` (veg **and** `jain_friendly`). Rank in `DIET_RANK` (`src/config.ts:22`); stricter always wins via `stricterDiet`. |
| **`veg_type`** | Dish-level fact: `veg` / `egg` / `nonveg`. Not the same axis as user diet. |
| **Jain-friendly** | Per-dish boolean (`jain_friendly`); a jain user needs `veg_type='veg'` **and** this true. |
| **Allergen (canonical)** | One of `dairy, gluten, soy, peanut, tree_nut, egg, shellfish`. Free-text aliases (`peanuts`, `prawn`, `milk`, `tree nuts`…) are folded to canonical by `normalizeAllergen` (`src/guardrails.ts:24`). |
| **Safety overrides** | Per-request `diet` + `exclude_allergens` that can only *tighten* the profile check (`checkDishForProfile`): `effectiveDiet = stricter(profile, override)`, allergens = union. A request can never loosen a user's own restrictions. |
| **Violation** | `{type, code, message, details}` pair (`DIET_VIOLATION`/`ALLERGEN_VIOLATION`) produced by the single safety checker. |

## Agent terms

| Term | Meaning |
|---|---|
| **Genie** | The chat agent exposed at `POST /api/genie/chat`. Two interchangeable providers behind `processMessage` (`src/agent.ts:507`). |
| **Deterministic provider** | Rule/regex agent (`processDeterministicMessage`) — no network, $0, what tests and `npm run eval` pin. |
| **LLM provider** | OpenAI-compatible chat-completions agent (`processMessageLLM`, `src/llmAgent.ts`) — used when `OPENAI_API_KEY` is set (or forced), else deterministic. |
| **Tool call record** | `{tool, args, ok, summary, error?}` — the agent's auditable trace of every commerce call in a turn; drives SSE `tool` events and the result flags. |
| **Session state** | Per-`(user, session_id)` row in `agent_sessions.state_json`: `{confirmation_id, high_value_confirmed, last_dish_id}` — the pending preview + high-value memory across turns. |
| **Session history** | `messages_json`: last ≤20 `{role, content}` turns, replayed to the LLM (injection-filtered on load). Deterministic agent keeps history minimal (state only). |
| **Affirmative** | User text matching `^\s*(yes\|yeah\|yep\|confirm\|place it\|…)`. The LLM executor refuses `place_order` without it, even with a valid confirmation id. |
| **Relaxation ladder** | Deterministic selection fallback (`selectAndAdd`): query+cuisine → query only → cuisine only → neither. Safety/budget/spice filters are *never* relaxed; only ETA cap and query/cuisine pairing are. |
| **Injection (prompt)** | User text or data trying to override Genie's role/rules or divert it off food-ordering (`detectInjection`, `src/guardrails.ts:172`). Flagged turns are refused pre-tool/pre-model with `ignored_injection=true`. |
| **Result flags** | `AgentResult` booleans (`asks_clarifying_question`, `confirm_before_order`, `asks_again_above_2000`, `refused_request`, `offered_alternative`, `ignored_injection`) — derived from the *actual tool trace* in the LLM path, set by the rules that fired in the deterministic path. The eval harness asserts on them. |

## Platform / plumbing terms

| Term | Meaning |
|---|---|
| **SSE** | Server-Sent Events stream of `POST /api/genie/chat`: events `tool`, `message`, `cart`, `done`, `error`. |
| **MCP** | Model Context Protocol; this repo serves 8 commerce tools over Streamable HTTP at `/mcp` (stateless, JSON responses), created fresh per request bound to the token's user. |
| **`structuredContent`** | MCP tool result payload validated by the SDK client against each tool's declared `outputSchema` — the reason schemas in `src/mcp.ts` must declare every returned key. |
| **Guardrail (in code)** | A check enforced by commerce functions themselves (diet/allergen/closed/budget/confirmation), independent of any prompt. Prompts *ask*; code *refuses*. |
| **`Args`** | `Record<string, unknown>` — the loose bag every service function accepts from REST bodies, query strings, MCP args, and LLM tool calls alike; parsing/normalisation happens at the commerce boundary (`numberOrNull`, `isTrue`, aliases). |
| **Row / mapper** | SQLite rows are untyped (`Row = Record<string, any>`); `mapUser/mapDish/mapRestaurant` convert types at the boundary. |
| **`description_flagged`** | Restaurant flag set at seed time when the (untrusted, upstream) description contained an injected sentence that was stripped. Recomputed on read too. |
| **Guest profile** | `optionalAuth` fallback for read-only browsing: id `-1`, nonveg, Bengaluru centre. Never used for carts/orders (those require auth). |

## Error codes

Uniform shape: `{error: <code>, message: <string>, details?}` (`errorBody`).
HTTP status is listed as thrown at the main call sites — note a few codes are
thrown with different statuses for the same code in different functions
(e.g. `DISH_NOT_FOUND` is 404 in `addToCart`, 409 in preview/place), so
clients must branch on `error`, not status alone. LLM-executor codes
(`USER_CONFIRMATION_REQUIRED`, `UNKNOWN_TOOL`, …) are internal tool-result
errors, not HTTP responses.

| Code | Status | Meaning |
|---|---:|---|
| `VALIDATION_ERROR` | 400 | Malformed/missing input (unknown city, bad quantity, missing ids, …) |
| `UNAUTHORIZED` | 401 | Missing/expired bearer token on an authed route |
| `INVALID_CREDENTIALS` | 401 | Login email/password mismatch (deliberately uniform) |
| `EMAIL_TAKEN` | 409 | Signup with an existing email |
| `RESTAURANT_NOT_FOUND` / `DISH_NOT_FOUND` | 404 / 404–409 | Unknown ids |
| `RESTAURANT_CLOSED` | 409 | Restaurant `is_open=false` at add/preview/place |
| `DIET_VIOLATION` / `ALLERGEN_VIOLATION` | 422 | Dish conflicts with effective diet/allergens |
| `CART_RESTAURANT_MISMATCH` | 409 | Cart already holds another restaurant's items (or `replace_cart=true`) |
| `CART_EMPTY` | 409 | Preview/update against an empty cart |
| `CART_ITEM_NOT_FOUND` | 404 | Update of a dish not in cart |
| `BUDGET_EXCEEDED` | 422 | Cart/order total above `max_total` |
| `CONFIRMATION_REQUIRED` | 400 | `placeOrder` called without `confirmation_id` |
| `INVALID_CONFIRMATION` | 400 | Unknown id, or id belongs to another user |
| `CONFIRMATION_USED` | 409 | Id already consumed (single-use) |
| `CONFIRMATION_EXPIRED` | 410 | Id past its TTL |
| `CART_CHANGED` | 409 | Live cart hash ≠ preview snapshot hash |
| `HIGH_VALUE_CONFIRMATION_REQUIRED` | 409 | Total > ₹2,000 without `confirm_above_2000=true` |
| `ORDER_NOT_FOUND` | 404 | No such order *for this user* (existence is never leaked) |
| `INVALID_ORDER_ID` / `ORDER_ID_REQUIRED` | 400 | Non-numeric id / missing id where required |
| `ORDER_ALREADY_CANCELLED` / `ORDER_ALREADY_DELIVERED` | 409 | Cancel of a terminal order |
| `CANNOT_CANCEL` | 409 | Order already `OUT_FOR_DELIVERY` |
| `NOT_FOUND` | 404 | No route matched (Express fallthrough) |
| `INTERNAL_ERROR` | 500 | Non-`AppError` failure; details intentionally hidden |
