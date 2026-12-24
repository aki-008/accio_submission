# Contract: REST API

Base semantics: JSON everywhere; auth is `Authorization: Bearer <token>`
unless noted public. Errors always `{error, message, details?}` with the
error's HTTP status (see [glossary error table](../glossary.md#error-codes) —
branch on `error`, statuses occasionally vary by call site). All routes are
registered in `createApp()` (`src/app.ts`); handlers are one-liners over the
service layer — this table is the contract, [08](../code-explanation/08-http-and-mcp-transports.md)
is the wiring.

## Meta & onboarding

| Method & path | Auth | Request | Response |
|---|---|---|---|
| `GET /health` | public | — | `{ok, service, restaurants, dishes, genie_provider, llm_model, llm_base_url, time}` — provider/model/base-url expose *which* Genie is live (never the key); `llm_*` null on deterministic. |
| `POST /api/eval/token` | public | `{diet?, allergens?, city?, budget?, name?, address?, lat?, lng?}` | **201** `{token, expires_at, user}` — creates a fresh `is_eval` user per call. Defaults nonveg/Bengaluru/500. This is the required grading contract. |
| `POST /api/auth/signup` | public | `{email, password(≥6), name?, address?, city?, lat?, lng?, diet?, allergens?, budget?}` | **201** `{token, expires_at, user}`. Errors: invalid email 400, short password 400, duplicate `EMAIL_TAKEN` 409, unknown city 400. |
| `POST /api/auth/login` | public | `{email, password}` | `{token, expires_at, user}`; wrong credentials → `INVALID_CREDENTIALS` 401 (uniform for unknown email too). |
| `GET /api/auth/me` · `GET /api/profile` | bearer | — | `{user}` (no `password_hash`, ever). |
| `PATCH\|PUT /api/auth/me` · `PATCH\|PUT /api/profile` | bearer | any of `{name, address, city, lat, lng, diet, allergens, budget}` | `{user}` updated. Unknown city → 400; city change recentres coords unless lat/lng also sent. |

`user` shape: `{id, email, name, address, city, lat, lng, diet, allergens[],
budget, is_eval, created_at}`.

## Catalogue (public browsing: valid token honoured, else guest profile)

Guest = id −1, nonveg, no allergens, Bengaluru centre, budget 500 — so
unauthenticated results are *someone else's* safety view. With a token,
results are filtered/annotated for that user.

| Method & path | Query/body args (all optional unless noted) | Response |
|---|---|---|
| `GET /api/restaurants` | `query/q, cuisine, city, veg/vegetarian, jain/jain_only, max_price, min_price, min_rating, max_eta_minutes(+aliases), open_only/open_now/open, min/max_spice_level, diet, exclude_allergens, sort(rating\|eta\|price\|relevance), limit(≤50)` | `{restaurants[], count, total_matches, city, applied_filters, blocked_by_guardrails[≤10]}`; unknown city → 400. See [05](../code-explanation/05-commerce-search-and-menu.md). |
| `GET /api/restaurants/:id` | — | restaurant + `distance_km, travel_minutes, dish_count`; 404 unknown. |
| `GET /api/restaurants/:id/menu` | `safe_only, veg_only/veg, jain_only/jain, max/min_price, min/max_spice_level, max_prep_minutes, query, diet, exclude_allergens, limit` | `{restaurant{…+distance/travel}, dishes[annotated], count, applied_filters}`; closed restaurants still list dishes. |
| `GET /api/menu` | same as menu + `restaurant_id` in query | alias of above. |

## Cart (bearer required)

Cart view shape (all cart responses): `{empty, restaurant|null, items[],
item_count, subtotal, delivery_fee, total, currency:'INR', high_value,
over_default_budget}`; items `{dish_id, name, quantity, unit_price,
line_total, veg_type, jain_friendly, spice_level, allergens, prep_minutes,
safe_for_user, violations}`. Money in ₹ (numbers, 2dp-rounded).

| Method & path | Body | Response / errors |
|---|---|---|
| `GET /api/cart` | — | cart view |
| `POST /api/cart/items` · `POST /api/cart/add` | `{dish_id, quantity?, replace_cart?, replace_dish_id?, diet?, exclude_allergens?}` | **201** cart view + `{added, message}`. Errors: 400 validation, 404 dish/restaurant, 409 closed/mismatch, 422 diet/allergen. |
| `PATCH /api/cart/items` | `{dish_id, quantity(1–99)}` | cart view; 409 `CART_EMPTY`, 404 `CART_ITEM_NOT_FOUND`. |
| `DELETE /api/cart/items/:dish_id` | — | cart view (idempotent) |
| `DELETE /api/cart/items` | `{dish_id}` | cart view (idempotent) |
| `DELETE /api/cart` · `POST /api/cart/clear` | — | emptied cart view |

## Orders (bearer required)

| Method & path | Body | Response / errors |
|---|---|---|
| `POST /api/orders/preview` | `{max_total?, address?, diet?, exclude_allergens?}` | preview payload (§ below); 409 empty/closed, 422 unsafe/budget. |
| `POST /api/orders` | `{confirmation_id, confirm_above_2000?}` | **201** serialised order + `{order_id, placed:true, message}`. Errors per [glossary](../glossary.md#error-codes): `CONFIRMATION_REQUIRED` 400, `INVALID_CONFIRMATION` 400, `CONFIRMATION_USED` 409, `CONFIRMATION_EXPIRED` 410, `CART_CHANGED` 409, `RESTAURANT_CLOSED` 409, diet/allergen 422, `HIGH_VALUE_CONFIRMATION_REQUIRED` 409, `BUDGET_EXCEEDED` 422. |
| `GET /api/orders` | — | `{orders: SerializedOrder[]}` newest first (advances simulator first). |
| `GET /api/orders/:id/track` · `GET /api/orders/:id` | — | `SerializedOrder`; 404 if not owned. Id parser accepts `12`, `#12`, `ORD-12`. |
| `POST /api/orders/:id/cancel` | `{reason?}` (path id wins) | `SerializedOrder` CANCELLED; 409 already-cancelled/delivered/too-late. |
| `GET /api/preferences` | — | `{total_orders, favorite_restaurant, favorite_dishes[], usual_order, message}`. |

**Preview payload**: `{confirmation_id, expires_at, expires_in_seconds,
restaurant{id,name,city,cuisine,is_open}, items[], item_count, subtotal,
delivery_fee, total, currency, address, eta_minutes, estimated_prep_minutes,
travel_minutes, distance_km, requires_high_value_confirmation,
high_value_threshold:2000, over_default_budget, guardrails{diet,
allergens_excluded, all_items_safe:true, budget_ok, max_total}, message}`.

**SerializedOrder**: `{id, order_id, status, status_timeline[{status,at,
reached}], events[{status,at,note}], next_status, can_cancel,
restaurant|null, items[], item_count, subtotal, delivery_fee, total,
currency, address, eta_minutes, estimated_prep_minutes, travel_minutes,
estimated_delivery_at, placed_at, accepted_at, preparing_at,
out_for_delivery_at, delivered_at, cancelled_at, cancel_reason,
confirmation_id, simulator_stage_ms}` (+ `placed/message` after place).

## Genie & MCP & UI routes

| Method & path | Auth | Pointer |
|---|---|---|
| `POST /api/genie/chat` | bearer | [SSE contract](genie-chat-sse.md) |
| `ALL /mcp` | bearer (else JSON-RPC 401) | [MCP contract](mcp-tools.md) |
| `GET /` | public | 302 → `/genie` |
| `GET /genie`, `/genie/*` | public | built UI (503 page if `dist-web` missing) |

Unknown routes → `404 {error:'NOT_FOUND', message:'Route not found.'}`.
Non-`AppError` failures → `500 {error:'INTERNAL_ERROR', …}` with no internal
detail leaked.
