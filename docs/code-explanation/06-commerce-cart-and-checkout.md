# 06 · Commerce: cart & checkout — `src/commerce.ts` (part 2)

State-changing half of the domain service: cart CRUD, the preview
confirmation ledger, and the transactional place. Lifecycle picture:
[pipeline/order-checkout](../pipeline/order-checkout-lifecycle.md).

## Cart storage helpers

### `getCartRow(userId, create=false)` (372–382)

Select `carts` by `user_id` (UNIQUE — one cart per user). If absent and
`create`, insert with `restaurant_id=NULL` and re-select. Read paths use
`create=false` and treat "no row" as an empty cart; only `addToCart`
creates. This laziness means browsing never writes.

### `cartHashFromItems(restaurantId, items)` (384–395)

Canonicalise `[{dish_id, quantity}]` (sorted by dish_id, quantities coerced
to Number) + restaurant id → JSON → SHA-256 hex. Deterministic regardless of
insertion order — this is the drift detector between preview and place.
Exported because tests/agents may reason about it; production use is
preview-mint vs place-compare.

### `buildCartView(user)` (411–470) / `viewCart` (472–474)

The single cart projection (every cart response in every transport):

1. No cart row → canonical empty view `{empty:true, restaurant:null,
   items:[], item_count:0, subtotal:0, delivery_fee:0, total:0,
   currency:'INR', high_value:false, over_default_budget:false}`.
2. JOIN `cart_items⋈dishes` ordered by `cart_items.id` (insertion order —
   stable display order). Line `price` uses the **stored `unit_price`**
   (frozen at add time), while descriptive fields (name, allergens…) come
   from the live dish row.
3. Each line re-annotated with current-profile safety
   (`safe_for_user`, `violations`) — so a profile change after adding is
   visible in the cart even before checkout re-checks.
4. Money: `line_total` rounded to 2dp per line; `subtotal` = Σ line totals
   (2dp); `delivery_fee = ₹30 iff items exist`; `total = subtotal + fee`.
   `item_count` = Σ quantities (units, not lines).
   `high_value = total > 2000`; `over_default_budget = total > user.budget`
   (advisory only — neither blocks add; budget enforcement is preview/place).

`viewCart` is a pure alias — kept as the named read operation for
REST/MCP/agent symmetry.

## Cart mutations

### `addToCart(user, args)` (476–560)

Validation order (each step throws before any write):

1. `dish_id` present (aliases `dishId`, `id`) → else `VALIDATION_ERROR`;
   `quantity` (alias `qty`, default 1) must be integer 1–99.
2. Dish exists → `DISH_NOT_FOUND` 404; its restaurant exists →
   `RESTAURANT_NOT_FOUND`; restaurant **open** → else `RESTAURANT_CLOSED` 409
   (with `open_hours` in details).
3. Safety: `checkDishForProfile(dish, user, {diet, exclude_allergens} from
   args)` — first violation becomes the thrown `AppError` (422) with full
   violations list in details.
4. Get-or-create cart. If `replace_cart` true and a restaurant is set:
   delete all items, null the restaurant (the sanctioned "start over"
   escape hatch agents use on mismatch).
5. Cross-restaurant rule: cart restaurant ≠ dish's **and cart has items** →
   `CART_RESTAURANT_MISMATCH` 409. (Empty-but-stamped cart rows don't block.)
6. `replace_dish_id` (swap support): delete that line first.
7. Merge or insert: existing line → quantity += qty (re-check ≤99 after
   merge), `unit_price` refreshed to current dish price; else insert with
   current price. Stamp cart restaurant + `updated_at`.
8. Return `buildCartView` + `{added:{dish_id,name,quantity},
   message:"Added …"}`.

Note what's *not* checked here: budget. Overspending is policed at preview
(`max_total`) and place, so carts can transiently exceed budgets while the
user/agent negotiates — `over_default_budget` is the warning surface.

### `updateCartItem` (562–578) · `removeFromCart` (580–592) · `clearCart` (594–602)

- `updateCartItem`: `dish_id` + integer quantity 1–99 required (400s);
  no cart row → `CART_EMPTY` 409; line absent → `CART_ITEM_NOT_FOUND` 404.
  Sets (not adds) quantity; bumps timestamps; returns fresh view.
  Quantity 0 is rejected — removal is `removeFromCart`'s job.
- `removeFromCart`: missing `dish_id` → 400; missing cart → returns empty
  view (idempotent). Deletes the line if present; if the cart hits zero
  items, restaurant is nulled (so the next add isn't "mismatched").
- `clearCart`: deletes all lines + nulls restaurant; no cart row → empty
  view. Idempotent.

All three invalidate any outstanding preview *implicitly* — the cart hash
at place time won't match. Agent layer additionally clears session state.

## `previewOrder(user, args)` (604–714)

Asserts (in order): cart non-empty with restaurant (`CART_EMPTY` 409) →
restaurant exists and open (`RESTAURANT_CLOSED`) → every line re-fetched
from `dishes` (missing → `DISH_NOT_FOUND` 409) and re-checked safe under
profile+overrides (first violation thrown, 422) → total ≤ `max_total`
(aliases `maxTotal`, `budget`) if supplied (`BUDGET_EXCEEDED` 422).

Then snapshot construction:

- **Address**: `args.address ?? args.delivery_address ?? user.address ??
  user.city`, control-stripped/≤240; if empty **or `detectInjection`
  fires**, falls back to profile address (then city). Injected addresses
  are silently defused, never honoured.
- **ETA**: `prep = max(line prep_minutes)`, `deliveryEta(prep, restaurant,
  user)`.
- **Snapshot**: restaurant meta, items (dish_id/name/qty/prices/veg/spice/
  allergens/prep), money, address, ETA trio. Plus `cart_hash` over live cart.

Mint: `confirmation_id = cfm_ + 16 random bytes hex`, expiry
`now + CONFIG.confirmationTtlMs`, `high_value` flag; one INSERT into
`confirmations` (money columns duplicated from snapshot). Response echoes
confirmation_id, expiry (+seconds), restaurant mini-object, snapshot items,
money, address, ETA fields, `requires_high_value_confirmation`,
`high_value_threshold`, `over_default_budget`, and a `guardrails` block
(effective diet, excluded allergens union, `all_items_safe:true` — true by
construction at this point, `budget_ok`, `max_total`), plus a plain-language
`message` that differs for high-value previews.

The cart is **not** consumed or locked by previewing.

## `placeOrder(user, args)` (716–819)

Pre-transaction checks, in order (all throw, zero writes):

1. `confirmation_id` present (alias `confirmationId`) → else
   `CONFIRMATION_REQUIRED` 400 — *no preview, no order*, the core anti-talk
   property.
2. Row exists **and `row.user_id === user.id`** → else
   `INVALID_CONFIRMATION` 400 (other users' ids are indistinguishable from
   fake ones).
3. `used_at` set → `CONFIRMATION_USED` 409 (single-use).
4. `expires_at ≤ now` → `CONFIRMATION_EXPIRED` 410.
5. Live cart non-empty, restaurant matches snapshot's, and
   `cartHashFromItems(live) === row.cart_hash` → else `CART_CHANGED` 409.
6. Restaurant currently exists+open (`RESTAURANT_CLOSED`).
7. Every **snapshot** item re-fetched and re-checked against the *current*
   profile (no overrides — place-time truth is the profile itself) →
   first violation thrown 422.
8. High-value: `row.high_value || total > 2000` and neither
   `confirm_above_2000` nor alias truthy → `HIGH_VALUE_CONFIRMATION_REQUIRED`
   409 with total/threshold/id in details.
9. `total ≤ row.max_total` if set → else `BUDGET_EXCEEDED` 422 (defence in
   depth; preview already enforced it, but the snapshot is the contract).

Transaction (`BEGIN IMMEDIATE` … `COMMIT`, rollback on any throw):

- INSERT `orders` from **snapshot columns** (`status='PLACED'`,
  `items_json` = snapshot items verbatim).
- INSERT `order_events` PLACED row referencing the confirmation id.
- `UPDATE confirmations SET used_at = now`.
- Clear cart: delete items, null restaurant.

Response: `serializeOrder(orderRow)` spread + `{order_id, placed:true,
message:"Order #… placed at … Total ₹… ETA … minutes."}`.

Review points to defend: prices come from the snapshot (hash-stable cart ⇒
quantities identical; catalogue price drift between preview and place is
absorbed by the preview contract), while safety/open/budget/ownership are
judged live at place time.
