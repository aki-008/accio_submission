# Order & checkout lifecycle

The money path: how a craving becomes a delivered order, and which code owns
each transition. Read this alongside [06-cart-and-checkout](../code-explanation/06-commerce-cart-and-checkout.md).

## The checkout state machine

```mermaid
stateDiagram-v2
    [*] --> Browsing: searchRestaurants / getMenu
    Browsing --> CartFilled: addToCart (safe + open + single-restaurant)
    CartFilled --> CartFilled: updateCartItem / removeFromCart / clearCart
    CartFilled --> Previewed: previewOrder → confirmation_id minted (snapshot + cart_hash, TTL 10m)
    Previewed --> CartFilled: any cart mutation<br/>(hash mismatch at place → CART_CHANGED;<br/>agents also drop session confirmation)
    Previewed --> Placed: placeOrder checks pass<br/>(exists · owned · unused · unexpired ·<br/>hash match · open · all safe · budget · >2000 consent)
    Placed --> Accepted: t ≥ placed + 1 stage
    Accepted --> Preparing: t ≥ placed + 2 stages
    Preparing --> OutForDelivery: t ≥ placed + 3 stages
    OutForDelivery --> Delivered: t ≥ placed + 4 stages
    Placed --> Cancelled: cancelOrder (PLACED/ACCEPTED/PREPARING only)
    Accepted --> Cancelled: cancelOrder
    Preparing --> Cancelled: cancelOrder
    Delivered --> [*]
    Cancelled --> [*]
    Placed --> CartFilled: placeOrder transaction<br/>clears cart_items in same TX
```

Stage = `ORDER_STAGE_MS` (default 6 000 ms). Advancement is *derived from
elapsed time*, not a timer per order — see below.

## Step by step, with owners

### 1. Discover — `searchRestaurants` / `getMenu` (`commerce.ts`)

- Catalogue filtered to the user's city (or requested city), then **only
  dishes passing `checkDishForProfile`** survive as candidates; unsafe ones
  are counted in `blocked_by_guardrails` (never returned as orderable).
- Each returned dish carries `safe_for_user`, `violations`, per-dish ETA
  (`prep + travel`). Restaurant-level ETA uses the *minimum* prep among safe
  candidates — this is also the value the `max_eta_minutes` filter tests.
- Read-only: no DB writes.

### 2. Fill the cart — `addToCart` (`commerce.ts:476`)

Re-checks, in order: dish exists → restaurant exists → restaurant open →
**diet/allergen safety** (with any per-request tightening overrides) →
single-restaurant rule (existing items from another restaurant →
`CART_RESTAURANT_MISMATCH`, unless `replace_cart=true` clears first).
Merges quantities per dish (cap 99/line), stamps `unit_price` from the dish
row, sets cart's restaurant. Returns the full cart view + `added`/`message`.

`updateCartItem` (set quantity 1–99), `removeFromCart` (deletes line; resets
cart restaurant when the last item goes), `clearCart` (empties items +
restaurant). All return a fresh `buildCartView`.

### 3. Preview — `previewOrder` (`commerce.ts:604`)

The commitment point. In order:

1. Cart non-empty; restaurant still open.
2. **Every** cart line re-read from `dishes` and re-checked safe — the profile
   may have changed since add time.
3. `total ≤ max_total` if the caller supplied a budget → else
   `BUDGET_EXCEEDED` (422) *before* anything is minted.
4. Address resolved: caller-supplied only if injection-screened, else the
   user's profile address/city.
5. Snapshot (items+prices, totals, address, ETA with `prep = max(prep)`)
   serialised; `cart_hash` computed; row inserted into `confirmations` with
   `cfm_…` random id, expiry `now + CONFIRMATION_TTL_MS`, `high_value` flag.
6. Returns the preview payload (incl. `requires_high_value_confirmation`).

Preview does **not** clear or lock the cart — it freezes a copy. Editing the
cart afterwards is allowed but invalidates the confirmation via the hash.

### 4. Place — `placeOrder` (`commerce.ts:716`)

Pure re-validation against stored state, then one transaction:

Checks (each throws before any write): id present → exists **and owned by
this user** → unused → unexpired → cart non-empty, same restaurant, and
`cartHash == snapshot hash` → restaurant still open → every snapshot dish
still exists and is safe under the *current* profile → if total > ₹2,000,
`confirm_above_2000=true` required → total ≤ snapshot `max_total` if set.

Then `BEGIN IMMEDIATE`: insert `orders` row (`status='PLACED'`, items/totals/
address/ETA copied **from the snapshot**), insert `order_events` PLACED row,
stamp confirmation `used_at`, delete cart items + reset cart restaurant.
`COMMIT` (or full `ROLLBACK` on error). Response = `serializeOrder(...)` +
`order_id`, `placed:true`, message. Returning a freshly built cart view
anywhere upstream therefore correctly shows an empty cart after ordering.

Note the deliberate asymmetry: the user pays the *previewed* prices even if
the catalogue changed meanwhile, but safety/open/budget are re-judged live.

### 5. Simulate & deliver — `orders.ts`

- `advanceOrder(id, nowMs)` computes `reachedIndex = floor((now − placed_at)
  / stageMs)` clamped to the status list; for each newly reached stage it
  updates the corresponding `*_at` column (synthetic timestamps
  `placed + i·stageMs`) and appends an `order_events` row. Idempotent and
  monotonic: `reachedIndex ≤ currentIndex` is a no-op; terminal states
  (`DELIVERED`/`CANCELLED`) short-circuit.
- Triggered lazily on every read (`trackOrder`, `listOrders`, `cancelOrder`)
  **and** by the 1s ticker in `server.ts` (`advanceAllActiveOrders`), so
  SSE/track views stay fresh without either mechanism alone being load-bearing.
- `cancelOrder`: advance first (so a just-expired stage counts), then refuse
  already-cancelled/delivered (409s) and non-cancelable `OUT_FOR_DELIVERY`;
  otherwise stamp `CANCELLED` + reason (control-char-stripped, ≤200 chars) +
  event row. Cancelling never restores the cart.
- `serializeOrder` renders the API shape: `status_timeline` (5 stages +
  optional CANCELLED), `events`, `next_status`, `can_cancel`, restaurant
  mini-object, money fields, all stage timestamps, `estimated_delivery_at =
  placed_at + eta_minutes` (note: ETA-based, *not* simulator-stage-based).

### Agent layer over this lifecycle

Both Genie providers are constrained to this same path:
search/select → add → **preview and stop** → user "yes" (×2 if > ₹2,000,
enforced in agent/session state *and* again in `placeOrder`) → place.
See traces 1, 2 and 4 in [end-to-end traces](../end-to-end-traces.md).

```mermaid
sequenceDiagram
    participant U as User
    participant A as Agent / REST / MCP caller
    participant C as commerce.ts
    participant DB as SQLite
    participant O as orders.ts simulator
    U->>A: "spicy dosa under 300"
    A->>C: searchRestaurants (safe only)
    C-->>A: candidates + ETAs
    A->>C: addToCart(dish)
    C->>DB: cart_items insert
    A->>C: previewOrder(max_total=300)
    C->>DB: confirmations insert (snapshot, hash, TTL)
    C-->>U: preview shown — reply "yes" to place it
    U->>A: yes
    A->>C: placeOrder(confirmation_id)
    C->>C: re-validate hash / open / safe / budget / high-value
    C->>DB: TX: orders + events + used_at + cart cleared
    C-->>U: Order #n placed, ETA …
    loop every read or 1s tick
        O->>DB: advanceOrder by elapsed stages
    end
    U->>A: "track my order"
    A->>O: trackOrder → serializeOrder (fresh status)
    O-->>U: PLACED→…→DELIVERED timeline
```
