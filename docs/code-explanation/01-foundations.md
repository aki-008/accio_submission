# 01 · Foundations — `config.ts`, `types.ts`, `errors.ts`, `eta.ts`

The four leaf modules. Nothing here touches the DB or HTTP; everything else
imports from them. Read in this order: types → config → errors → eta.

## `src/types.ts` (55 lines) — the domain vocabulary

Types only, zero runtime code.

| Export | Definition | Notes |
|---|---|---|
| `Diet` | `'veg' \| 'jain' \| 'eggetarian' \| 'nonveg'` | User-profile restriction axis, ordered loose→strict by `DIET_RANK`. |
| `VegType` | `'veg' \| 'egg' \| 'nonveg'` | Dish-level fact. DB `CHECK`s match both unions exactly. |
| `User` | id, email, name\|null, address, city, lat/lng, diet, allergens[], budget, is_eval, created_at | Mirrors `users` columns 1:1. `password_hash` is deliberately **not** on this type — see `publicUser` in `app.ts`. |
| `Restaurant` | id (`R001`…), name, city, cuisine, description, description_flagged, lat/lng, rating, open_hours, is_open, price_band | Mirrors `restaurants`; produced by `mapRestaurant`. |
| `Dish` | id (`D0001`…), restaurant_id, name, veg_type, jain_friendly, spice_level, allergens[], price, prep_minutes, rating | Mirrors `dishes`; produced by `mapDish`. |
| `Args` | `Record<string, unknown>` | The universal input bag. REST bodies, query params, MCP arguments and LLM tool-call arguments all arrive as `Args`; each service function normalises what it needs (`numberOrNull`, `isTrue`, alias keys like `dishId`/`dish_id`). This is why one commerce function serves four transports unchanged. |
| `Violation` | `{type:'diet'\|'allergen', code, message, details}` | Output atom of the safety checker (`guardrails.ts`). |

Review note: `Args` being loose is a deliberate seam, not laziness — the
*boundaries* (MCP Zod schemas, REST validation, LLM tool schemas) validate
shape, and commerce validates semantics. The cost is documented in
[review guide](../review-guide.md#known-limitations-honest-list).

## `src/config.ts` (115 lines) — constants & environment

### Module-load behaviour (lines 3–8)

```ts
try { process.loadEnvFile(); } catch { /* .env optional */ }
```

Loads `.env` once at import, before any `CONFIG`/`llmConfig()` reads. Real
environment variables win because `loadEnvFile` does not overwrite existing
vars. Missing `.env` is fine (Vercel/hosts inject env directly).

### Constants (10–51)

| Export | Value | Used by |
|---|---|---|
| `CITY_CENTERS` | lat/lng for the 6 dataset cities | `createUser` coordinate defaults, guest profile |
| `CITY_LIST` | `Object.keys(CITY_CENTERS)` | exported catalogue of cities (no current internal caller) |
| `DIETS`, `DIET_RANK` | `nonveg:0 < eggetarian:1 < veg:2 < jain:3` | `stricterDiet` comparisons |
| `DIET_ALIASES` | `vegetarian→veg`, `egg→eggetarian`, `non-vegetarian→nonveg`, … | `normalizeDiet` |
| `ALLERGENS` | the 7 canonical allergens | re-exported as `SUPPORTED_ALLERGENS` from commerce |
| `ALLERGEN_ALIASES` | `peanuts→peanut`, `prawn/shrimp/crab→shellfish`, `wheat→gluten`, nuts→`tree_nut`, … | `normalizeAllergen` (tried with `_`, then spaced form) |
| `DELIVERY_FEE` | `30` (₹) | every cart/preview/order total |
| `HIGH_VALUE_THRESHOLD` | `2000` | double-confirmation rules in commerce + both agents |
| `AVG_SPEED_KMH` / `MIN_TRAVEL_MINUTES` | `20` / `5` | ETA travel leg |
| `MAX_CART_LINE_QTY` | `99` | quantity validation everywhere |

### `envNumber(name, fallback)` (53–58)

Parses an env var to a finite number; `undefined`/empty/non-finite →
fallback. Used for all numeric config so a typo'd env value degrades to the
default instead of producing `NaN` timings/TTLs.

### `CONFIG` (60–69) — frozen at import

| Field | Env | Default |
|---|---|---|
| `port` | `PORT` | 3000 |
| `dbPath` | `DB_PATH` | `./data/twiggy.db`, or `/tmp/twiggy.db` when `VERCEL` is set (serverless FS is read-only except `/tmp`) |
| `confirmationTtlMs` | `CONFIRMATION_TTL_MS` | 600 000 (10 min) |
| `orderStageMs` | `ORDER_STAGE_MS` | 6 000 |
| `tokenTtlDays` | `TOKEN_TTL_DAYS` | 30 |
| `datasetDir` | `DATASET_DIR` | `./twiggy_genie_v1` |

Because this object is built **once at import**, tests that need a different
DB pass `dbPath` explicitly to `initDb()` instead of mutating env.

### `llmConfig()` (79–115) — live-read on every call

Contrasts with `CONFIG`: reads `process.env` *per call*, returning
`{apiKey, model, baseUrl, headers, provider, forced}`, where `provider` is
the exported `GenieProvider` type (`'openai' | 'deterministic'`, line 71).

- `apiKey`: trimmed `OPENAI_API_KEY` or `null`.
- `provider`: `GENIE_PROVIDER=deterministic` forces deterministic;
  `=openai` or any other value ("auto") resolves to `openai` **iff** a key
  exists, else `deterministic`. `forced` records whether it was explicit.
- `baseUrl`: `OPENAI_BASE_URL` with trailing slashes stripped; `undefined`
  means the SDK default (`api.openai.com`).
- `headers`: parses `OPENAI_DEFAULT_HEADERS` as a JSON object, keeping only
  string values; malformed JSON → `{}` (never throws — a bad header env must
  not take the agent down).
- `model`: `OPENAI_MODEL` or `gpt-4o-mini`.

Why live-read: the eval script and tests toggle providers by setting
`process.env.GENIE_PROVIDER` between calls in the same process
(`scripts/eval.ts:106`, tests). Freezing at import would break that.

## `src/errors.ts` (23 lines) — one error type

### `AppError extends Error` (1–12)

Carries `code` (stable machine string clients branch on), `status` (HTTP,
default 400) and optional `details` (structured context echoed to the
client). `name` is pinned to `'AppError'` for reliable `instanceof`/logging.

### `errorBody(err)` (14–23)

The *only* error serializer in the system (REST middleware, MCP `fail()`,
agent tool records all use it):

- `AppError` → `{error: code, message, ...(details?{details}:{})}` —
  `details` key omitted entirely when undefined (keeps bodies clean and
  avoids leaking `undefined`).
- anything else → `{error:'INTERNAL_ERROR', message:'Something went wrong.'}`
  — internal messages/stack details are **never** surfaced to clients.

## `src/eta.ts` (42 lines) — delivery-time maths (pure)

| Function | Behaviour | Edge cases |
|---|---|---|
| `haversineKm(lat1,lng1,lat2,lng2)` (8–16) | Great-circle distance with module constants `EARTH_RADIUS_KM=6371` and `toRad` (degrees→radians). Any non-finite coordinate → `0` (defensive: bad user coordinates degrade to "same place", not NaN everywhere). | Antimeridian/`a>1` clamping is not applied; inputs are Indian city coordinates from trusted seed/profile data. |
| `travelMinutes(from,to)` (19–26) | `ceil(distance/20kmh·60)`, floored at `MIN_TRAVEL_MINUTES` (5); distance rounded to 2dp in the result. | Zero distance → 5 min (the floor is what the test asserts). |
| `deliveryEta(prep, restaurant, user)` (29–42) | `prep` normalised (`max(0, round(Number‖0))`) + travel from user→restaurant. Returns `{distance_km, travel_minutes, prep_minutes, delivery_eta_minutes}`. | Note argument order: travel is computed **user → restaurant**. |

Review point: ETA is *estimated* twice in the system with different prep
aggregates — search uses min-prep across safe candidates, preview uses
max-prep across cart items. Both derive from this module; the difference is
the caller's aggregate choice, documented in [05](05-commerce-search-and-menu.md)/[06](06-commerce-cart-and-checkout.md).
