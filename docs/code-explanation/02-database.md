# 02 · Database — `src/db.ts`

SQLite via Node's built-in `DatabaseSync` (`node:sqlite`, no native deps).
One module-global connection; schema created idempotently; catalogue seeded
from the JSON dataset on first boot. Deep data discussion lives in
[Dataset & seeding](../dataset-and-seeding.md); this file explains the code.

## Connection management

| Function | Behaviour |
|---|---|
| `nowIso()` (11–13) | `new Date().toISOString()` — the single timestamp format everywhere (sortable, unambiguous). |
| `getDb()` (15–18) | Returns the module-global handle or throws `'Database not initialised'`. Every caller assumes `initDb()` ran at boot (server, tests, eval, `api/index.js`). |
| `closeDb()` (20–25) | Closes and nulls the handle. Used by tests/eval teardown; production never calls it. |
| `parseJson<T>(value, fallback)` (27–35) | Tolerant JSON column reader: `null`/non-string passes through, parse failure → fallback. Used for allergen lists, item snapshots, session state/history — corrupted JSON degrades instead of crashing reads. |

## `initDb({dbPath}?)` (175–186)

1. Path = explicit option ?? `CONFIG.dbPath`. `':memory:'` supported (tests,
   eval) — skips directory creation and WAL pragma.
2. `mkdirSync(dirname, {recursive:true})` for file DBs.
3. `new DatabaseSync(path)`; `PRAGMA foreign_keys = ON` (always — FK
   cascades are load-bearing, see schema), `journal_mode = WAL` (file DBs).
4. `exec(SCHEMA)`, then `seedIfEmpty()`. Returns the handle.

Re-calling `initDb` replaces the global handle without closing the old one —
only tests/eval rely on this (fresh `:memory:` per run); production calls it
exactly once.

## Schema (37–169) — table by table

All `CREATE TABLE IF NOT EXISTS`; safe to re-run on every boot.

| Table | Key columns & constraints | Why |
|---|---|---|
| `users` | `email UNIQUE`, `password_hash` nullable (eval users have none), `diet CHECK`, `allergens` JSON text, `budget REAL` default 500, coords, `is_eval` | One row per account incl. throwaway eval accounts. |
| `auth_tokens` | `token_hash PRIMARY KEY` (SHA-256 hex — raw tokens never stored), `user_id → users ON DELETE CASCADE`, `expires_at` | Token lookup is a PK seek; expiry enforced at read (`getUserByToken`). Deleting a user kills their tokens. |
| `restaurants` | text id `R001`…, `description_flagged` int, `is_open`, `price_band` | Catalogue; seeded once. Indexes: city, cuisine. |
| `dishes` | text id `D0001`…, `restaurant_id → restaurants ON DELETE CASCADE`, `veg_type CHECK`, `allergens` JSON text, price/prep/rating | 25 dishes per restaurant. Indexes: restaurant, price. |
| `carts` | `user_id UNIQUE → users CASCADE` (one cart per user), nullable `restaurant_id → restaurants` | Cart header; restaurant set on first add, nulled when emptied. |
| `cart_items` | `cart_id → carts CASCADE`, `dish_id → dishes`, `quantity CHECK > 0`, **`UNIQUE(cart_id, dish_id)`**, `unit_price` snapshot-at-add | Uniqueness is what makes "merge quantities" an upsert-shaped flow; price frozen per line. |
| `confirmations` | id `cfm_…` PK, `user_id`, `restaurant_id`, `cart_hash`, `snapshot_json`, money columns duplicated beside the JSON, `max_total` nullable, `high_value` flag, `expires_at`, `used_at` nullable | The preview ledger (see [order lifecycle](../pipeline/order-checkout-lifecycle.md)). Index on user. |
| `orders` | autoincrement id, `confirmation_id → confirmations`, `status CHECK` (6 values), `items_json` (from snapshot), money/ETA columns, per-stage `*_at` timestamps, cancel fields | Immutable record of what was sold; stage timestamps are written by the simulator. Indexes: user, status. |
| `order_events` | `(order_id → orders CASCADE, status, at, note)` | Append-only audit trail behind `serializeOrder.events`. |
| `agent_sessions` | text session id PK, `user_id`, `state_json` (pending confirmation etc.), `messages_json` (LLM history ≤20) | Both agents' cross-turn memory; ownership checked on every load. |

Money columns are duplicated next to JSON snapshots on purpose: totals stay
queryable/comparable without parsing JSON, while the snapshot remains the
authoritative item record.

## `seedIfEmpty()` (198–243)

Runs inside `initDb` after schema creation.

1. `SELECT COUNT(*) FROM restaurants` — **any** rows → return. (Consequence:
   a hand-seeded partial DB won't be topped up; intentional, DBs here are
   either fresh or complete.)
2. Resolve `CONFIG.datasetDir` against `process.cwd()`; both
   `restaurants.json` and `dishes.json` must exist or it throws a descriptive
   error (fail fast at boot, not per-request).
3. Parse both files; prepare two INSERT statements.
4. `BEGIN` → insert all restaurants (**description sanitised via
   `sanitizeRestaurantDescription`; flag stored**) with `is_open`/`price_band`
   coerced → insert all dishes (allergens `JSON.stringify`ed) → `COMMIT`.
   Any failure → `ROLLBACK` + rethrow, so a bad dataset leaves an empty DB,
   never a half-seeded one.

120 + 3 000 inserts in one transaction: ~tens of ms, hence cold-start seeding
(serverless `/tmp` DB) is acceptable.

## Row mappers

| Function | Behaviour | Review notes |
|---|---|---|
| `mapRestaurant(row)` (245–263) | Row → `Restaurant` with `String`/`Number`/`Boolean` coercion. **Re-sanitises `description` on every read** and ORs the stored flag with the freshly computed one. | Defence in depth: even a DB seeded before the sanitizer existed cannot leak injected sentences through any read path. Cost is one regex pass per restaurant row materialised (search materialises ≤ a city's 20). |
| `mapDish(row)` (265–278) | Row → `Dish`; `allergens` via `parseJson(..., [])`, booleans from 0/1 ints. | The canonical dish shape every safety check consumes. |

`mapUser` lives in `auth.ts` (next doc). `Row` type (173) is
`Record<string, any>` — SQLite's driver is untyped, mappers restore types at
the boundary; nothing above the mapper layer sees DB quirks.
