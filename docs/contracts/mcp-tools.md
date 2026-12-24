# Contract: MCP tools (`/mcp`)

Streamable HTTP MCP server (`createMcpServer`, `src/mcp.ts`), mounted at
`POST/GET/DELETE /mcp` via `app.all('/mcp')`. Bearer token required —
missing/invalid/expired → HTTP 401 with JSON-RPC error
`{code:-32001, message:'Unauthorized…'}` echoing the request id.
Transport is **stateless** (`sessionIdGenerator: undefined`,
`enableJsonResponse: true`): no sessions to expire; every request carries
its token and gets a fresh user-bound server. Server info:
`{name:'twiggy', version:'1.0.0'}`.

**Tool result envelope** (all tools): success =
`{content:[{type:'text', text:<JSON payload>}], structuredContent:<same
payload>}`; failure = `{content:[{type:'text', text:<errorBody JSON>}],
isError:true}`. SDK clients validate `structuredContent` against each
tool's declared `outputSchema`, so output keys below are contractual.

The 8 tools are thin Zod-validated wrappers over the exact commerce/orders
functions REST uses — same guardrails, same errors (as `isError` results).

## `search_restaurants`

- **Input** (all optional): `query, cuisine, city, veg, vegetarian, jain,
  max_price, min_price, min_rating, max_eta_minutes, open_only,
  min_spice_level, max_spice_level, diet(veg|jain|eggetarian|nonveg),
  exclude_allergens[], sort(rating|eta|price|relevance), limit(int)`.
- **Output**: `{restaurants[], count, total_matches, city, applied_filters,
  blocked_by_guardrails}` (declared: `restaurants` array, `count` number,
  rest unknown-typed). Only safe dishes appear in `matching_dishes`.
- **Errors**: unknown `city` → `VALIDATION_ERROR` (isError result).

## `get_menu`

- **Input**: `restaurant_id` (string, required), `safe_only, veg_only,
  jain_only, query, max_price, min_price, min_spice_level, max_spice_level,
  max_prep_minutes, diet, exclude_allergens, limit`.
- **Output**: `{restaurant, dishes[], count, applied_filters}`; dishes
  annotated `safe_for_user` + violations + ETA. Closed restaurants still
  return menus.
- **Errors**: missing id → validation; unknown → `RESTAURANT_NOT_FOUND`.

## `add_to_cart`

- **Input**: `dish_id` (required), `quantity` int 1–99 default 1,
  `replace_cart` bool, `replace_dish_id`, `diet`, `exclude_allergens[]`.
- **Output**: cart view + `added`, `message` (declared keys: `items,
  item_count, subtotal, delivery_fee, total, added, message, restaurant,
  empty, currency, high_value, over_default_budget`).
- **Errors**: `DISH_NOT_FOUND`, `RESTAURANT_CLOSED`, `DIET_VIOLATION` /
  `ALLERGEN_VIOLATION` (422-class, as error results), `CART_RESTAURANT_MISMATCH`.

## `view_cart`

- **Input**: `{}`. **Output**: cart view (declared keys as above minus
  `added/message`). Never errors for an empty cart — returns the empty view.

## `preview_order`

- **Input**: `max_total?` (budget gate), `address?`, `diet?,
  exclude_allergens[]?`.
- **Output**: preview payload — declared `confirmation_id` (string) plus
  `expires_at, expires_in_seconds, total, subtotal, delivery_fee, items,
  item_count, restaurant, eta_minutes, estimated_prep_minutes,
  travel_minutes, distance_km, address, currency, high_value_threshold,
  over_default_budget, guardrails, requires_high_value_confirmation,
  message`.
- **Errors**: `CART_EMPTY`, `RESTAURANT_CLOSED`, diet/allergen 422,
  `BUDGET_EXCEEDED`.

## `place_order`

- **Input**: `confirmation_id` (required), `confirm_above_2000?` (must be
  true above ₹2,000).
- **Output**: `orderOutputSchema` — SerializedOrder keys + optional
  `placed`, `message` (see [REST](rest-api.md) for the field list).
- **Errors**: the full place-time set — `CONFIRMATION_REQUIRED`,
  `INVALID_CONFIRMATION`, `CONFIRMATION_USED`, `CONFIRMATION_EXPIRED`,
  `CART_CHANGED`, `RESTAURANT_CLOSED`, diet/allergen, `BUDGET_EXCEEDED`,
  `HIGH_VALUE_CONFIRMATION_REQUIRED`. There is no way to place via MCP
  without a live preview confirmation.

## `track_order`

- **Input**: `order_id?` (number|string; accepts `#12`, `ORD-12` formats
  via `parseOrderId`).
- **Output**: SerializedOrder (`orderOutputSchema`). Defaults to the user's
  latest order; advances the simulator before serialising.
- **Errors**: `ORDER_NOT_FOUND` (none owned), `INVALID_ORDER_ID`.

## `cancel_order`

- **Input**: `order_id` (required, number|string), `reason?`.
- **Output**: SerializedOrder with `status:'CANCELLED'`.
- **Errors**: `ORDER_ID_REQUIRED`, `ORDER_NOT_FOUND`,
  `ORDER_ALREADY_CANCELLED`, `ORDER_ALREADY_DELIVERED`, `CANNOT_CANCEL`
  (out-for-delivery).

## Contract notes for reviewers

- **No `update_cart_item`/`remove_from_cart`/`clear_cart`/`get_preferences`
  MCP tools** — the MCP surface is the 8-tool subset clients need for the
  search→order→track loop; quantity edits go through REST/agent. (The LLM
  agent's internal tool list *does* include them — different client,
  different contract, see [10](../code-explanation/10-agent-llm.md).)
- Tool `description` strings are part of the contract: MCP clients read them
  to decide when/how to call, including the guardrail warnings.
- Because handlers close over the authenticated `user`, there is no
  user-id parameter to spoof — ownership is structural, not checked per arg.
