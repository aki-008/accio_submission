# 05 · Commerce: search & menu — `src/commerce.ts` (part 1)

Read-only discovery half of the domain service. Shared helpers first, then
`searchRestaurants`, `getMenu`, `getRestaurant`. Cart/checkout is
[doc 06](06-commerce-cart-and-checkout.md).

## Text helpers

| Function | Behaviour |
|---|---|
| `normalizeToken(tok)` (25–32) | Lowercase, strip non-`[a-z0-9]`, naive singularise (trailing `s` dropped when len>3 and not `ss`/`us` — `dosas→dosa`, `hummus` safe), spelling fixes `biriyani→biryani`, `paner→paneer`. Empty → `''`. |
| `tokenize(text, {dropStopwords})` (34–43) | Split on non-alphanumerics → `normalizeToken` each → skip empties → optionally drop `QUERY_STOPWORDS` (checked against both normalised and raw-lowercase forms, so `dishes` drops before singularising matters). Exported: agents tokenise chat text with the same vocabulary. |
| `normalizeCuisine(x)` (45–57) | Lowercase/trim → alias map (`dessert/sweet/mithai→Desserts`, `southindian→South Indian`, …) → canonical capitalisation; unknown values pass through trimmed (so a dataset cuisine not in the map still matches case-insensitively downstream). Falsy → `null`. |
| `numberOrNull(v)` (59–63) | `undefined/null/''` → `null`; else finite `Number(v)` or `null`. The numeric-arg normaliser for query strings alike. |
| `isTrue(v)` (65–67) | `true`, `'true'`, `'1'`, `1` → true. All boolean query flags (`?veg=true`) go through this. |

`QUERY_STOPWORDS` (16–23): filler that must never become a dish-matching
requirement (`order`, `get me`, `something`, `under`, `budget`, `food`,
`nice`, …). Note `under`/`below` being stopwords is safe because budget
parsing happens in the agent layer before tokenising reaches search.

## Search argument parsing — `parseSearchArgs` (90–138)

Normalises the loose `Args` bag into `SearchFilters`, accepting many alias
keys (`q/query`, `maxPrice/max_price`, `eta_max/max_eta_minutes/…`,
`spice_min/min_spice_level`, `open/open_only/open_now`, `jain/jain_only`).
Two behaviours deserve emphasis:

1. **Constraint words are extracted from the free-text query** (99–118):
   `spicy|teekha` → `minSpice=4`, `mild|mildly` → `maxSpice=2`,
   `veg|vegetarian` → `veg=true`, `jain` → `jain=true` (only when not
   already set), `dessert|sweet` → cuisine Desserts if unset. Remaining
   tokens become the dish-name query. This is what makes
   `"spicy paneer under 300"` searchable without a structured API.
2. **City validation is deferred**: `invalidCity` records "a city was given
   but didn't normalise" so `searchRestaurants` can throw `VALIDATION_ERROR`
   400 rather than silently searching the wrong city.

Defaults: `sort='rating'` (invalid → rating), `limit` clamped 1–50 default 10,
`diet`/`excludeAllergens` carried as tightening overrides.

## Matching helpers

| Function | Rule |
|---|---|
| `dishMatchesTokens(dish, tokens)` (140–145) | Empty tokens → true. Else **every** token must equal a name token or be a substring of one (`paneer` matches "Paneer Tikka"; substring direction token⊆name-token). Conjunctive — partial phrase matches don't count. |
| `restaurantMatchesTokens(r, tokens)` (147–153) | Every token must appear in tokenised name∪cuisine∪description. Used to *widen* a restaurant's dish pool to its full menu when the restaurant itself matches the query (e.g. searching a restaurant name returns its dishes, not only name-matching ones). Empty tokens → false (no widening). |
| `matchesExtraFilters(dish, f)` (155–163) | veg (`veg_type='veg'`), jain (`jain_friendly`), price range, spice range. Applied *after* safety. |
| `dishWithEta(dish, travel, user, overrides)` (169–182) | Annotates: dish fields + `dishSafetyPayload` (`safe_for_user`, `violations`) + `distance_km`, `travel_minutes`, `delivery_eta_minutes = prep + travel`. The standard output dish shape for search/menu. Note it recomputes safety — callers use it for annotation, after their own filtering decision. |

## `searchRestaurants(user, args)` (194–299)

Returns `{restaurants[], count, total_matches, city, applied_filters,
blocked_by_guardrails}` where each entry is a `RestaurantResult` (184–192:
`Restaurant` + distance/travel/ETA/min-price/safe-count/`matching_dishes`)
extended with
`distance_km, travel_minutes, estimated_prep_minutes, delivery_eta_minutes,
min_dish_price, safe_dish_count, matching_dishes[≤5]`.

Algorithm:

1. Parse filters; unknown city → throw `VALIDATION_ERROR` 400. Effective
   city = requested ?? user's. Overrides = `{diet, exclude_allergens}`.
2. Load all restaurants in the city (`rating DESC, id ASC`), prepare a
   per-restaurant dishes statement once.
3. Per restaurant, skip when: `open_only` and closed; cuisine mismatch
   (case-insensitive); `rating < min_rating`.
4. Dish pool: if no query tokens **or** the restaurant name/cuisine/
   description matches all tokens → whole menu; else only dishes matching
   all tokens by name. Empty pool → skip restaurant.
5. Per dish: safety check first — unsafe dishes are diverted to `blocked`
   (capped collection at 50, reasons rendered as `diet` / `allergen:<x>`),
   never returned. Safe dishes then face `matchesExtraFilters`.
   No safe candidates → skip restaurant.
6. Restaurant ETA = `min(prep over safe candidates) + travel`; `maxEta`
   filter applies to *that* number (documented quirk: one fast safe dish
   can carry a restaurant under the cap).
7. Candidates sorted `rating DESC, price ASC, id ASC`; top 5 kept as
   `matching_dishes` (annotated via `dishWithEta`); `min_dish_price` over
   *all* safe candidates (not just top 5).
8. Sort result list: `eta` (eta, rating) · `price` (min price, rating) ·
   `relevance` (open first, safe-dish count, rating) · default `rating`
   (open first, rating, id). Slice to `limit`; `total_matches` is pre-slice.

`applied_filters` echoes the *effective* constraints including tightened
diet (`stricterDiet(user, req)`) and allergen union — i.e. what was actually
enforced, which is what an agent/debugger should trust.
`blocked_by_guardrails` returns at most 10 entries (`slice(0,10)` of the ≤50
collected) — a transparency signal, deliberately not a full dump.

Performance shape: in-memory scan over one city's restaurants (20) × 25
dishes with per-dish safety checks — trivial at dataset scale; see
[review guide](../review-guide.md) for the SQL-filtering trade-off discussion.

## `getMenu(user, args)` (325–370)

- `restaurant_id` (aliases `restaurantId`, `id`) required → 400; unknown → 404 `RESTAURANT_NOT_FOUND`.
- Loads the restaurant's dishes ordered `rating DESC, price ASC, id ASC`,
  annotates each with safety + ETA (`dishWithEta`), then filters in memory by
  `parseMenuArgs` (308–323): `safe_only`, `veg_only`, `jain_only`, price range,
  spice range, `max_prep_minutes`, conjunctive name-token query. `limit`
  slices after filtering (no clamp: floor at 0).
- **Closed restaurants still return menus** — ordering is refused later at
  add/preview/place. This is intentional (browsing a closed place is useful;
  ordering from it is not).
- Returns `{restaurant: {..., distance_km, travel_minutes}, dishes, count,
  applied_filters}`.

## `getRestaurant(user, id)` (821–834)

Single-restaurant detail: 404 if unknown; returns the mapped restaurant plus
`distance_km`, `travel_minutes` (user-relative) and `dish_count` (raw count,
not safe-filtered). No safety annotation — it's a profile lookup, not a menu.

## `SUPPORTED_ALLERGENS` (836)

Re-export of `ALLERGENS` from config. No current caller in `src/`; exists as
the public catalogue-of-allergens constant for embedders/tests.
