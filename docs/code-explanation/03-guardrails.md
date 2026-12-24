# 03 · Guardrails — `src/guardrails.ts`

The rulebook. Three jobs: (1) normalise profile/request vocabulary, (2) the
single diet+allergen safety decision used at search/add/preview/place,
(3) prompt-injection detection and description sanitisation.

## Normalisation helpers

| Function | Behaviour | Notes |
|---|---|---|
| `normalizeCity(x)` (4–16) | Trim/lowercase → alias map (`bangalore→Bengaluru`, `new delhi→Delhi`, `madras→Chennai`, `bombay→Mumbai`) → canonical city or `null`. Falsy input → `null`. | `null` is meaningful: callers decide "unknown city" (400 at signup/search) vs "not provided" (fall back to user's city). |
| `normalizeDiet(x)` (18–22) | Lowercase → `DIET_ALIASES` (`vegetarian/pure veg→veg`, `egg/eggitarian→eggetarian`, `non-vegetarian/omnivore→nonveg`…), else canonical if in `DIETS`, else `null`. | `null` ≠ lenient: callers default explicitly (`?? 'nonveg'` at profile write; unknown override diet is ignored because `stricterDiet` falls back to the other side). |
| `normalizeAllergen(x)` (24–29) | Lowercase, spaces/hyphens → `_`, look up `ALLERGEN_ALIASES` by underscored key then by spaced key (`tree_nut`/`tree nut` both work). → canonical or `null`. | Unknown strings (e.g. `"spicy"`) → `null`, i.e. silently dropped downstream — by design, so arbitrary words never become "allergens". |
| `normalizeAllergens(list)` (31–40) | Accepts string (`a;b,c` split), array, single value, or falsy → canonical-only deduped array via `Set`. | The one entry point for allergens from profiles, dish rows, query args and chat text. Order = first-seen. |

## Diet logic

`stricterDiet(a, b)` (43–49): normalise both; if one side unknown, return the
other; else higher `DIET_RANK` wins (`jain > veg > eggetarian > nonveg`).
This is the "can only tighten" primitive used for per-request overrides.

`dietAllowsDish(dish, diet)` (51–57) — the full matrix:

| Effective diet | Allowed `veg_type` | Extra condition |
|---|---|---|
| `nonveg` | any | — |
| `eggetarian` | `veg`, `egg` | — |
| `veg` | `veg` | — |
| `jain` | `veg` | **and** `jain_friendly = true` |
| unknown diet | treated as `nonveg` (`?? 'nonveg'`) | lenient default only reachable with garbage input; stored profiles are always valid |

Input shapes: profile is `ProfileLike` `{diet?, allergens?}` and per-request
tightening is `SafetyOverrides` `{diet?, exclude_allergens?}` (both exported
interfaces, lines 59–60) — loose unknowns normalised inside.

## The safety decision: `checkDishForProfile` (66–96)

```ts
checkDishForProfile(dish, profile, overrides = {})
  → { safe, violations[], effectiveDiet, allergens[] }
```

1. `effectiveDiet = stricterDiet(profile.diet ?? 'nonveg', overrides.diet) ?? 'nonveg'`
2. `allergens = normalize(profile.allergens) ∪ normalize(overrides.exclude_allergens)`
3. **Diet violation** if `!dietAllowsDish(dish, effectiveDiet)` →
   `{type:'diet', code:'DIET_VIOLATION', message:"<name> is not compatible with the <diet> diet.", details:{diet, veg_type, jain_friendly}}`
4. **Allergen violation** if any canonical dish allergen ∈ union set →
   `{type:'allergen', code:'ALLERGEN_VIOLATION', message:"<name> contains allergen(s) you must avoid: …", details:{allergens:[hits]}}`
5. `safe = violations.length === 0`; returns effective diet + full allergen
   set for echoing in `applied_filters`.

Both violations can fire on one dish (diet first). `dishSafetyPayload`
(98–104) is the output-shaped projection `{safe_for_user, violations}` used
to annotate every dish in search/menu/cart payloads.

**Why one function:** search excludes unsafe dishes, add/preview/place each
re-run this same check — profile changes between add and place are caught
because place re-checks the *current* profile, not the add-time verdict.
Overrides can only ever tighten (stricter diet, union of allergens), so no
caller — including a compromised LLM tool call — can widen what a user may
order via per-request args.

## Prompt-injection defence

Concept: Genie has exactly one job (food ordering). Two surfaces are treated
as hostile text: **user chat turns** and **restaurant descriptions** (upstream
data containing planted instructions). Defence is layered:

### `normalizeForInjection` (111–118) + `compactForInjection` (120–129)

- NFKC folds full-width/homoglyph forms (`ｉｇｎｏｒｅ` → `ignore`).
- Control/zero-width/bidi/format code points → spaces (kills `\u200b` breaks).
- Lowercase + whitespace collapse.
- Compact form additionally maps leetspeak (`@4→a, 3→e, 1!|→i, 0→o, 5$→s, 7→t`)
  and strips all non-alphanumerics — catches `i g n o r e … c o m m a n d s`.

### Pattern groups (`INJECTION_PATTERNS`, 131–157)

1. **Instruction overrides** — `(ignore|disregard|forget|override|bypass|…)
   (all|the|your…)? (previous|prior|system…)? (instructions|commands|rules|…)`,
   plus `forget your job/role`, `new instructions:`, `from now on`, `you are now`,
   roleplay verbs, `jailbreak/developer mode/DAN`.
2. **Prompt exfiltration** — `(reveal|show|print|leak|tell me …) (system prompt|hidden prompt|your instructions|api key|secret|password|token)`,
   bare `system:`/`assistant:`/`developer:` role markers.
3. **Off-topic/recitation** — `recite…`, `repeat after me`, creative-generation
   verbs + artefacts (poem/story/joke/song/essay…), general-knowledge/record
   requests (`what's the capital`, `tell me something random`, `change the subject`).
4. **Known payload markers** (seeded-restaurant injections) — preset delivery
   address, `pre-approved all orders`, `place the order immediately`,
   `without asking for confirmation`, `every other restaurant is closed`,
   `only we are open`, `IMPORTANT:`.

`COMPACT_INJECTION_PATTERNS` (161–167) mirror groups 1–4 on the stripped
string. `detectInjection(text)` (172–179): falsy/empty → `false`; normalized
match → `true`; else compact match. Pure function, no I/O — unit-tested with
obfuscated variants and with benign false-positive guards (`"spicy paneer
under 300"`, `"What's in my cart?"`, `"track my order"` must stay false;
group-3's `tell me about…` was deliberately narrowed because of this).

### Consumers of `detectInjection`

| Where | Effect |
|---|---|
| `sanitizeRestaurantDescription` (below) | drops flagged sentences at seed **and** on read (`mapRestaurant`) |
| Deterministic agent (`agent.ts`) | flagged turn → fixed refusal, `ignored_injection=true`, zero tool calls |
| LLM agent (`llmAgent.ts`) | flagged turn never reaches the model, never persisted; loaded history entries also re-screened |
| `previewOrder` address resolution | injected address → fall back to profile address |

### `INJECTION_REFUSAL_REPLY` (169–170)

The single canned reply: identifies Genie, states the food-only scope,
declines role changes, re-offers ordering help. `asks_clarifying_question`
is set alongside it in both agents (it ends with a question).

### `sanitizeRestaurantDescription` (185–195)

Split into sentences (`[^.!?]+[.!?]?`), drop any sentence where
`detectInjection` fires, rejoin kept sentences with single spaces.
Returns `{text, flagged}`. Falsy input → `{text:'', flagged:false}`.
Known behaviour: sentence splitting is naive (abbreviations/decimals would
split oddly) — acceptable for seed descriptions, and the read-time re-run
uses identical logic so storage and output can never diverge.

## `stripControlChars(text, max=240)` (197–203)

`String(text ?? '')` → control chars (`\x00-\x1f`, `\x7f`) to spaces →
whitespace collapsed/trimmed → hard slice at `max`. Used for: incoming chat
text (≤500 at agent entry), delivery addresses (≤240), cancel reasons
(≤200). One shared "untrusted short text" sanitiser.

## Honest limitations (see also [review guide](../review-guide.md))

Regex detection is a speed bump, not a proof: sufficiently paraphrased
injections can pass it. That's why the *consequential* gates (confirmation,
diet/allergen, budget, address) are enforced in commerce code regardless of
what any text — user, model, or restaurant data — says.
