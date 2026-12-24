# 07 · Orders — `src/orders.ts`

Order persistence *after* placement: the lifecycle simulator, serialisation,
track/cancel/list, and usual-order preferences. Placement itself is in
[06](06-commerce-cart-and-checkout.md).

## Constants & small helpers

| Symbol | Meaning |
|---|---|
| `ORDER_STATUSES` (7) | `['PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED']` — the happy-path ladder. |
| `OrderStatus` (8) | Ladder ∪ `'CANCELLED'`. |
| `CANCELABLE` (10) | Set `{PLACED, ACCEPTED, PREPARING}` — cancel window. |
| `statusField(status)` (12–20) | status → `orders` timestamp-column name (`accepted_at`…`delivered_at`); `PLACED`/unknown → `null` (placed uses `placed_at`, handled separately). Internal only. |
| `getOrderRow(id)` (22–24) | Raw `SELECT * FROM orders` → `Row\|undefined`. Unowned, unserialised — callers layer ownership checks. |

## The simulator: `advanceOrder(orderId, nowMs = Date.now())` (31–58)

Time-derived, not timer-derived:

```
placedMs    = parse(order.placed_at)
reachedIdx  = clamp(floor((nowMs - placedMs) / max(1, CONFIG.orderStageMs)), 0, 4)
currentIdx  = ORDER_STATUSES.indexOf(order.status)
if reachedIdx <= currentIdx → return order unchanged        (idempotent)
for each stage in (currentIdx, reachedIdx]:
    UPDATE orders SET status=stage, <stage>_at = placedMs + idx*stageMs, updated_at=now
    INSERT order_events(status=stage, at=same synthetic instant, note='status simulator')
return fresh row
```

Properties worth stating in review:

- **Backdated synthetic timestamps**: stage times are computed from
  `placed_at`, so jumping 10 minutes forward stamps ACCEPTED at +6s,
  PREPARING at +12s, … — the timeline always looks like a plausible
  step-through, and repeated calls converge to the same values.
- **Monotonic & idempotent**: never moves backwards, no-op when already at
  or ahead of the reached stage; terminal statuses return immediately.
- **Write-on-read is intentional**: `trackOrder`/`listOrders`/`cancelOrder`
  all advance first, so status is never stale regardless of the ticker.
- Missing order → `undefined` (callers decide the error).

`advanceAllActiveOrders(nowMs)` (60–65): selects ids where status ∉
(DELIVERED, CANCELLED), advances each. Called by the 1s ticker in
`server.ts` (wrapped in try/catch there — simulator failure must never crash
the process). On Vercel there is no ticker; lazy advancement on read carries
the same semantics.

## `serializeOrder(orderRow)` (99–162) → `SerializedOrder`

The one order DTO (REST, MCP, agent results all use it):

- **Identity/status**: `id` and `order_id` duplicated (both spellings exist
  in the wild; MCP schema declares both), `status`, `next_status` (next
  ladder rung or `null` at terminal), `can_cancel` (`CANCELABLE.has`).
- **`status_timeline`**: one entry per ladder status: `at` from
  `placed_at`/`*_at` columns, `reached = at present OR order is past this
  rung`. If cancelled, a sixth `{status:'CANCELLED', at:cancelled_at,
  reached:true}` entry is appended.
- **`events`**: raw `order_events` rows (`status, at, note`) in insert order.
- **Money/items**: `items` parsed from `items_json`; `item_count` = Σ
  quantities; subtotal/delivery/total/coerced numbers; `currency:'INR'`.
- **ETA fields**: `eta_minutes`, prep, travel, and
  `estimated_delivery_at = placed_at + eta_minutes` — note this is the
  *delivery estimate*, independent of simulator stage timing.
- **Timestamps**: all six stage timestamps + `cancel_reason`, nullable-safe.
- **Restaurant mini-object**: `{id,name,city,cuisine,is_open}` re-read live
  (or `null` if the row vanished — FK makes this defensive only).
- `confirmation_id`, `simulator_stage_ms` echoed for transparency/debugging.

## Ownership & id parsing

| Function | Behaviour |
|---|---|
| `parseOrderId(raw)` (164–171) | `undefined/null/''` → `null` (→ "latest order" semantics where allowed). Else trim, strip leading `#`, strip `ord[-_]` prefix (`#12`, `ORD-12`, `12` all parse); non-digits → `INVALID_ORDER_ID` 400. |
| `getOwnedOrderRow(user, id)` (175–181) | Row must exist **and belong to the user**, else `ORDER_NOT_FOUND` 404 — other users' orders are indistinguishable from nonexistent ones (no existence oracle). |

## `trackOrder(user, args)` (183–196)

Order selection: explicit id (ownership-checked) or, when id is `null`, the
user's latest order (`ORDER BY id DESC LIMIT 1`) — none → `ORDER_NOT_FOUND`.
Then `advanceOrder`, re-read *with ownership re-check*, serialise. The
double read guarantees the returned row reflects just-applied advancement.

## `cancelOrder(user, args)` (198–225)

1. Id required (`ORDER_ID_REQUIRED` 400 — unlike track, no "latest" default:
   cancelling the wrong order by default would be dangerous).
2. Ownership check → advance → re-check.
3. Terminal refusals: already `CANCELLED` → `ORDER_ALREADY_CANCELLED`;
   `DELIVERED` → `ORDER_ALREADY_DELIVERED`; any other non-cancelable status
   (`OUT_FOR_DELIVERY`) → `CANNOT_CANCEL` (409, current status in details).
4. Stamp `status='CANCELLED'`, `cancelled_at`, `cancel_reason`
   (`stripControlChars(reason, 200)` or `null`), append event
   (note = reason or `'cancelled by user'`). Return serialised fresh row.

Cancellation does **not** restore cart items (the cart was cleared in the
place transaction; the order snapshot is the record).

## `listOrders(user)` (227–235)

All user's orders newest-first: advance every non-terminal row, re-read,
serialise each. (Two queries + N advances; fine at this scale.)

## `getPreferences(user)` (237–297)

Returns `{total_orders, favorite_restaurant, favorite_dishes, usual_order,
message}` computed over non-cancelled orders:

- No orders → all-null fields + explanatory message.
- `favorite_restaurant`: `{restaurant_id, name, count}` with max order count
  (ties → first encountered in newest-first scan).
- `favorite_dishes`: top 5 by **total quantity**, entries
  `{dish_id, name, count(orders), quantity}`.
- `usual_order`: newest **DELIVERED** order if any, else newest order —
  `{order_id, restaurant{id,name,city}, items[{dish_id,name,quantity,
  unit_price,line_total}], total, placed_at, status}`. This is what the
  deterministic agent's "reorder my usual" re-adds line by line.
- `message` references the usual's restaurant name when resolvable.

Note: delivered-ness is read from stored status *without* advancing first in
this function — a just-deliverable order might be picked as "newest" rather
than "delivered" until something advances it (typically the 1s ticker or a
track call). Harmless for the reorder use-case.
