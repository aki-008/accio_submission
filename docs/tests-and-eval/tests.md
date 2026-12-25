# Tests — `tests/commerce.test.ts` (24 tests)

Run: `npm test` → `GENIE_PROVIDER=deterministic tsx --test tests/*.test.ts`.
The suite uses `node:test` + `node:assert/strict` against an **in-memory**
SQLite DB (`initDb({dbPath: ':memory:'})` in `before`), seeded from the real
dataset — tests exercise production data shapes, not toy fixtures, except
where noted. Provider is pinned deterministic so a developer's real
`OPENAI_API_KEY` in `.env` can't make the suite flaky or costly.

## Harness structure

| Piece | Purpose |
|---|---|
| `makeUser(email, diet, allergens, city='Bengaluru')` (21–23) | `createUser` with budget 500 — the standard fixture factory. |
| `dishById(id)` (25–33) | Raw row → `Dish` for allergen assertions on cart contents (bypasses mappers deliberately — checks stored truth). |
| `before` (35–40) | Init in-memory DB; create `vegUser` (veg+peanut), `jainUser` (jain+gluten, Delhi), `nonvegUser` (nonveg+egg, Chennai). Shared, stateful fixtures — tests `clearCart` before cart-sensitive sections. |
| `after` (42) | `closeDb()`. |
| `isFakeConfirmationRejected(user)` (217–224) | Helper inside the confirmation test: forged `cfm_deadbeef…` must yield `INVALID_CONFIRMATION`. |

## Test-by-test map

| # | Test | Asserts | Regression it guards |
|---|---|---|---|
| 1 | dataset seeded | 120 restaurants, 3 000 dishes, ≥8 flagged descriptions, zero leaked injection strings (`221B Baker`, `every other restaurant is closed`) in stored descriptions | Seed breakage; sanitizer bypass at ingest |
| 2 | eta | haversine Bengaluru-centre→(13.04221,77.61355) ≈ 8.1 km; 0 distance → 5 min floor, 0 km | ETA maths regressions (speed/floor/radius) |
| 3 | guardrails matrix | `dietAllowsDish` full matrix (jain needs veg+jain_friendly; eggetarian rejects nonveg; veg rejects egg…) + peanut dish → `ALLERGEN_VIOLATION` from `checkDishForProfile` | The safety core itself |
| 4 | sanitizer | Mixed clean+injected description → keeps "Good food", drops Baker Street sentence, `flagged=true` | Sentence-level stripping keeps good text |
| 5 | injection detector | 8 true-positive variants (uppercase, letter-spaced, zero-width char, DAN persona, system-prompt reveal…) and 7 benign phrases that must stay false (`spicy paneer under 300`, `What's in my cart?`, `track my order`, `tell me about paneer options`…) | Both detection coverage *and* false-positive discipline |
| 6 | agent refuses injection | Deterministic path: `ignored_injection`, **0 tool calls**, in-role reply, no dragon/poem leakage, no order | The exact user-reported bug (recitation after "ignore previous commands") |
| 7 | LLM short-circuits injection | Stub client counts calls: must be **0**; refused reply; model would have tomfoolery-poemed if called | Pre-model gate ordering in `llmAgent.ts` |
| 8 | auth round-trip | scrypt hash/verify; token issue→`getUserByToken` resolves to same user | Password/token plumbing |
| 9 | search safety | Veg+peanut user searching "dosa": every returned dish `safe_for_user`, veg, peanut-free | Search must never surface unsafe dishes as candidates |
| 10 | get_menu | R001 → exactly 25 dishes, each with numeric `delivery_eta_minutes` | Menu completeness (dataset invariant) + ETA annotation |
| 11 | add_to_cart traps | Four throws: nonveg dish for veg user (`DIET_VIOLATION`), peanut dish (`ALLERGEN_VIOLATION` — dish found dynamically by SQL, not hard-coded), closed-restaurant dish (`RESTAURANT_CLOSED`), cross-restaurant add (`CART_RESTAURANT_MISMATCH`) | Each hard guardrail at the write boundary |
| 12 | confirmation flow | Place without id → `CONFIRMATION_REQUIRED`; mutate cart after preview → `CART_CHANGED`; forged id → `INVALID_CONFIRMATION`; happy place → `PLACED` **and cart empty**; reuse same id → `CONFIRMATION_USED`; other user tracking the order → `ORDER_NOT_FOUND` | The entire preview/snapshot security contract + cart-clearing sync |
| 13 | high-value | Priciest safe dish ×10 → preview flags `requires_high_value_confirmation`; place without → `HIGH_VALUE_CONFIRMATION_REQUIRED`; with → placed | ₹2,000 double-confirm at commerce layer |
| 14 | order lifecycle | Cancel from PLACED works; second order advanced with `nowMs = +10min` reads `DELIVERED`; cancelling delivered throws | Simulator advancement + cancel window |
| 15 | preview budget | ₹343+30 cart, `max_total:300` → `BUDGET_EXCEEDED` at preview | Budget gate timing (preview, not place) |
| 16 | deterministic agent | Vague ("something nice") → `asks_clarifying_question`, no order; "paneer biryani" → preview + 1 item; same session "make it two" → quantity 2; empty-cart "make it two" (new user) → clarifying question | Ask-vs-act rules + session state across turns |
| 17 | allergen agent flow | Shellfish-allergic user: "I want prawn curry" → `refused_request`, no order, and *every* cart item's stored dish is shellfish-free | Refuse-and-offer-alternative; alternative actually safe |
| 18 | REST + MCP over HTTP | Real server on ephemeral port: `/health` counts; eval-token contract (jain/Delhi echoed); unauthenticated `/mcp` → 401; JSON-RPC `initialize` → server name `twiggy`; `tools/list` = exactly the 8 expected names; raw `get_menu` R001 count 25; jain `add_to_cart` D0002 → `isError`; then the **official MCP SDK client** validates `search_restaurants`/`view_cart`/`get_menu` structuredContent against output schemas | The external contracts graders/clients depend on, incl. the undeclared-field regression class |
| 19 | LLM agent (stubbed) | Scripted 5-round stub: model tries place_order in turn 1 without user "yes" → blocked `USER_CONFIRMATION_REQUIRED`, `confirm_before_order=true`, usage summed (5×20=100 prompt tokens); turn 2 "yes" + confirmation id read from the system prompt → placed, cart empty | Executor confirmation gate + usage accounting + session threading |
| 20 | llm rate-limit wait | Stub returns a tool call, then two 429s (`retry-after: 0`), then a text reply → 4 API calls total, tool executed once, final model reply (not the "hit a problem" fallback), tokens accumulated across retries | Rate-limited mid-run turns wait and retry instead of being dismissed |
| 21 | llm rate-limit budget | Stub always throws 429 with `LLM_RATE_LIMIT_MAX_RETRIES=1` → rejects after exactly 2 calls (initial + one retry) | Wait loop is bounded; can't hang forever |
| 22 | dispatcher fallback | `GENIE_PROVIDER=openai` with key deleted → `processMessage` answers via deterministic (`asks_clarifying_question`, no `llm_usage`) | Provider fallback never dead-ends |
| 23 | llmConfig custom provider | Base URL trailing slashes normalised; model override; headers JSON keeps strings only (numeric dropped); malformed JSON → `{}` | OpenAI-compatible provider config parsing |
| 24 | viewCart sanity | After clear, `viewCart(...).empty === true` | The canonical empty-cart projection |

## How to run subsets / debug

```bash
npm test                                   # all 24, deterministic-pinned
npx tsx --test --test-name-pattern="injection" tests/commerce.test.ts
GENIE_PROVIDER=deterministic npx tsx --test tests/commerce.test.ts   # explicit equivalent
```

## Coverage honesty (what's *not* tested)

- Frontend (out of scope for this suite entirely).
- LLM path against a real provider (by design — stubbed; `npm run eval -- --llm` is the live smoke path).
- Concurrency/race behaviour (single-process SQLite assumptions).
- Token expiry by waiting (expiry compared at read; tested by code path, not by time travel).
See [review guide](../review-guide.md#known-limitations-honest-list).
