# 09 · Genie agent: deterministic — `src/agent.ts`

The offline, rule-based provider and the shared agent infrastructure
(dispatch, sessions, result types, summariser). The LLM provider is
[doc 10](10-agent-llm.md); both sit behind `processMessage`.

## Shared types & session store

| Export | Meaning |
|---|---|
| `ToolCallRecord` (16–22) | `{tool, args, ok, summary, error?}` — one per commerce call, in order. The audit trail behind SSE `tool` events, result-flag derivation, and the eval's tool-call counts. |
| `AgentResult` (24–40) | The canonical turn result (also the SSE `done` payload): `reply`, `tool_calls`, `cart`, `session_id`, flags (`asks_clarifying_question`, `confirm_before_order`, `asks_again_above_2000`, `refused_request`, `offered_alternative`, `ignored_injection`), `confirmation_id`, `preview`, `order`, and openai-only `llm_usage`. Contract details: [SSE doc](../contracts/genie-chat-sse.md). |
| `SessionState` (42–46) | `{confirmation_id, high_value_confirmed, last_dish_id}` persisted in `agent_sessions.state_json`. `last_dish_id` is carried for shape completeness (no current flow reads it). |
| `AgentEvent` (124–127) | Internal callback union `{tool}\|{message}\|{cart}` → SSE framing in `app.ts`. |

`loadSession(userId, sessionId)` (60–64): row by id; returns parsed state
only if the row belongs to this user, else fresh defaults — another user's
session id can never be hijacked into carrying a confirmation.

`saveSession(userId, sessionId, state)` (66–76): upsert `state_json` +
`updated_at` (insert with `messages_json='[]'` if new). Called by every
`finish()` — session state is always persisted at turn end, including on
refusals (where it simply re-saves unchanged state).

## Text parsers (module-private)

| Function | Behaviour |
|---|---|
| `parseQuantity(text)` (78–98) | Pre-clean: strip budget amounts (`under 300`, `≤300`, `₹300`) and ETA minutes so they aren't misread as quantities. Then patterns in priority order: leading number (`10 paneer biryanis`, `order 2 dosas`) → `for two/2` → word-number before a food noun (`two biryanis`, `a couple`→2 via WORD_NUMBERS) → default 1. Clamped 1–99 by the leading-number branch. |
| `parseBudget(text)` (100–105) | First `under/below/within/max/< /=/₹N` amount (2–5 digits) → number; else bare `₹N`; else `null`. Becomes `max_total` at preview and a per-dish price cap in search. |
| `requestedAllergenConflict(user, text)` (107–116) | Split text into words, canonicalise each, return first that is in the user's allergen set as `{allergen, term}`. Word-level only — relies on aliasing (`prawn→shellfish`). Multi-word allergens (`tree nut`) aren't detected here; `explicitAllergyDish` below adds a keyword gate. |
| `isVague(text)` (118–122) | Tokenise (stopwords dropped, numbers dropped); "meaningful" = tokens not in `CONSTRAINT_WORDS` and not flavour words (`nice/good/tasty/hungry/something`). Vague iff zero meaningful tokens. Drives the clarifying-question path. |

`WORD_NUMBERS` (48–51) and `CONSTRAINT_WORDS` (53–58) are the vocab tables
above. Note `WORD_NUMBERS` includes `a/an→1`, `couple→2`.

## `processDeterministicMessage(user, rawText, sessionIdInput?, onEvent?)` (137–375)

Turn skeleton:

1. **Normalise**: `stripControlChars(rawText, 500)`; session id validated
   (`[A-Za-z0-9_-]{1,64}`) or freshly generated (`genie_<16 hex>`); load
   session state; `lower` copy for regex intents.
2. **Seed** `AgentResult` (flags false, cart = current view).
3. **`finish(reply)` closure** (167–174): sets reply, **re-reads cart**
   (so post-place turns report the cleared cart), saves session, emits
   `message` + `cart` events, returns result. Every exit goes through
   `finish` — there is no path that skips persistence/emission.
4. **Injection screen** (178–182): `detectInjection(text)` →
   `ignored_injection=true`, `asks_clarifying_question=true`,
   `finish(INJECTION_REFUSAL_REPLY)`. Before intent parsing; zero tools.
5. **`callTool(tool, args, fn)` closure** (184–201): runs `fn`, records
   success (`summary = summarize(...)`) or failure (`errorBody` → code +
   message), emits `tool` event, **rethrows** on failure so the outer
   try/catch converts `AppError`s into replies. Note: the record is pushed
   *before* rethrow — failed attempts stay visible in the trace.

### Intent cascade (order matters — first match wins)

| # | Intent (test on `lower`/`text`) | Tools called | Outcome / flags |
|---|---|---|---|
| 1 | **Confirm**: affirmative regex **and** `state.confirmation_id` (205) | `place_order` (or none) | High-value & not yet second-confirmed → set `high_value_confirmed`, `asks_again_above_2000=true`, re-ask (no place). Else place with stored confirmation (+`confirm_above_2000` iff second-confirmed), clear session confirmation, `result.order` set, reply with order id/total/ETA/confirmation used. |
| 2 | **Track**: `\b(track\|status\|where is my order)\b` (224) | `track_order` | `Order #n is STATUS. ETA …` |
| 3 | **Cancel**: `\bcancel\b` (228) | `cancel_order` (latest order) | `Order #n cancelled.` Exceptions surface via catch-all. |
| 4 | **View cart**: cart-ish words and no order/add/buy verbs (234) | `view_cart` | Empty → invite to name a craving. Else itemised lines + totals + "say yes after a preview". |
| 5 | **Usual/reorder**: `usual\|reorder\|my regular\|same as last/before` (242) | `get_preferences`, then `add_to_cart` per usual item | No usual → friendly none-found. Else adds each line then `previewStep`. |
| 6 | **Quantity edit**: `make it <n>` / `set quantity to <n>` / `one more` (253–254) | `update_cart_item` on first cart line | Empty cart → clarifying question (`asks_clarifying_question=true`). Target from word/number or current+1. Then `previewStep`. |
| 7 | **Swap**: `\bswap\|replace\b` (271) | `remove_from_cart` (spiciest line), `get_menu` (same restaurant, `safe_only`, `max_spice_level:2`), `add_to_cart` (first different dish) | `offered_alternative=true`; prefix narrates swap; no milder dish → removal reported, question asked. Then `previewStep`. |
| 8 | **Vague**: computed (296–306) | none | `conflict` from `requestedAllergenConflict`; `explicitAllergyDish` = conflict ∧ allergen-keyword present. `hasConstraint` = any dish/cuisine/budget/spice signal (or a conflict). No conflict ∧ no constraint ∧ `isVague` → one clarifying question, `asks_clarifying_question=true`. (Two near-identical branches exist — the second is unreachable-by-construction legacy shape; harmless.) |
| 9 | **Allergen refusal + alternative** (336–348) | `selectAndAdd` with allergen token removed | `refused_request=true`, `offered_alternative=true` upfront. Prefix: "I can't add that — it conflicts with your X allergy…". Alternative found → `previewStep` with prefix; else plain refusal + ask for another dish. The allergen dish is never added. |
| 10 | **Normal order** (354–363) | `selectAndAdd` → `previewStep` | Parses quantity/budget/ETA/spice/jain/dessert signals; builds query tokens (constraint words, numbers, word-numbers, the token `am`, and the user's own allergen words filtered out — "no peanuts" must not search for peanut dishes) and cuisine (first match from a fixed list, title-cased; dessert→`Desserts`). `conflict` without explicit-allergy-dish is treated as exclusion-only (profile search already excludes it). No safe dish → clarifying question. |

### Error conversion (`catch`, 364–374)

`AppError` + `BUDGET_EXCEEDED` → message + "cheaper option or increase
budget?" (`asks_clarifying_question=true`). `ORDER_NOT_FOUND` → "no orders
yet" reply. Any other `AppError` → `` `I couldn't do that: <message>` ``.
Non-`AppError` → rethrown (dispatcher/SSE error handling owns it).

## Selection helper: `selectAndAdd(user, opts, callTool)` (379–434)

Builds `searchRestaurants` args from parsed opts: query (omitted if empty),
cuisine, `open_only:true`, optional ETA cap, spice bounds, `jain_only`, and
a per-dish price cap `max(50, floor((budget−30)/quantity))` so qty×price +
delivery can fit the stated budget (hard floor ₹50 avoids absurd caps).

- Candidate = first *open* restaurant's first matching dish. Found →
  `addWithFreshCart`, return dish name.
- Not found → **relaxation ladder**, three more searches
  `{query}`, `{cuisine}`, `{}` — each keeping open-only, spice, jain and the
  budget price-cap, but **dropping the ETA cap** (frequently unsatisfiable;
  the preview surfaces true ETA). First hit wins; all miss → `null`.

## `addWithFreshCart(user, callTool, dish, quantity)` (436–448)

Try `add_to_cart`; on `CART_RESTAURANT_MISMATCH` retry once with
`replace_cart:true` (the agent's licence to start a fresh cart when the user
pivots restaurants — a deliberate UX choice vs surfacing the mismatch).
Any other error propagates to the turn's catch.

## `previewStep(user, state, result, previewArgs, callTool, finish, prefix='')` (450–481)

Shared tail of intents 5, 6, 7, 9, 10:

1. Build cart view; empty → finish "cart is empty" (with prefix).
2. `preview_order` via `callTool` (passes `max_total` only if defined).
3. Record `result.preview`, `result.confirmation_id`, and
   `confirm_before_order=true`; store confirmation in session state;
   reset `high_value_confirmed=false`.
4. Reply: itemised lines + subtotal/delivery/total + ETA; if total > ₹2,000
   also `asks_again_above_2000=true` and the wording asks for explicit
   confirmation, else "Reply yes to confirm". Then `finish`.

## `summarize(tool, value)` (483–499; re-exported `summarizeToolResult`)

One-line human summary per tool for the trace UI (counts, totals, truncated
confirmation id, status phrases). Default `'done'`. The LLM agent imports
this — one summariser, both providers.

## `processMessage` dispatcher (507–524)

`llmConfig()` live-read: if `provider==='openai'` and a key exists →
dynamic `import('./llmAgent.js')` (deferred so deterministic-only deploys
never load the OpenAI SDK path) → `processMessageLLM`. **Any** throw from it
is caught, logged as a warning, and falls through to deterministic — safe
because the LLM module only throws before executing tools (its own contract,
[doc 10](10-agent-llm.md)). Otherwise deterministic directly.
