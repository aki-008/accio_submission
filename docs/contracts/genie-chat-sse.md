# Contract: Genie chat (`POST /api/genie/chat`) + SSE

The conversational surface. One POST in, a Server-Sent Events stream out
(or a plain JSON result when streaming is explicitly off). Bearer auth
required.

## Request

```json
{ "message": "spicy dosa under 300", "session_id": "web-abc123", "stream": true }
```

| Field | Rules |
|---|---|
| `message` (alias `text`) | Required, non-empty after trim → else `VALIDATION_ERROR` 400. Truncated/sanitised to 500 chars of single-spaced text inside the agents. |
| `session_id` | Optional string. Both agents validate `^[A-Za-z0-9_-]{1,64}$`; invalid/absent → server generates `genie_<16hex>` and returns it in `done.session_id` — clients must adopt it to keep multi-turn state (pending confirmation, high-value flag, LLM history). |
| `stream` | Streaming is on if `Accept` contains `text/event-stream` **or** `stream !== false`. Plain-JSON mode therefore requires `stream:false` *and* no SSE Accept header. JSON mode returns the `AgentResult` directly as the response body. |

## Stream format

HTTP 200 is committed before the agent runs, so application errors arrive
as events, not status codes. Frames are `event: <type>\ndata: <json>\n\n`:

| Event | Payload | When |
|---|---|---|
| `tool` | `ToolCallRecord {tool, args, ok, summary, error?}` | per commerce call attempted, success or failure, in execution order |
| `message` | `{text}` | once, at turn finish (the final reply) |
| `cart` | full cart view | once, at turn finish (same object as `done.cart`) |
| `done` | full `AgentResult` (below) | last, then stream ends |
| `error` | `{error, message, details?}` (`errorBody`) | unhandled failure (e.g. non-`AppError` escapes, empty-message validation happens *before* streaming starts and is a real HTTP 400) |

Clients should treat `done` as canonical and `message`/`cart` as progress
hints. Wire example:

```
event: tool
data: {"tool":"search_restaurants","args":{"query":"dosa","open_only":true},"ok":true,"summary":"3 restaurant(s) matched"}

event: tool
data: {"tool":"add_to_cart","args":{"dish_id":"D0001","quantity":1},"ok":true,"summary":"Added 1 × Mysore Masala Dosa to your cart."}

event: message
data: {"text":"Here's your cart from … Reply \"yes\" to confirm."}

event: cart
data: {"empty":false,"restaurant":{…},"items":[…],"total":373,…}

event: done
data: {"reply":"…","tool_calls":[…],"cart":{…},"confirm_before_order":true,"preview":{…},…}
```

## `AgentResult` (the `done` payload)

| Field | Type | Meaning |
|---|---|---|
| `reply` | string | Final natural-language reply for this turn (Markdown-capable). |
| `tool_calls` | `ToolCallRecord[]` | Every tool attempted this turn, in order, with args/ok/summary/error. LLM-derived flags are computed from this list. |
| `cart` | cart view | Cart **after** the turn (re-read at finish — empty after a successful place). |
| `session_id` | string | Effective session (echo or generated). |
| `asks_clarifying_question` | bool | Turn ended by asking (vague input, empty-cart follow-up, no safe dish, injection refusal) rather than acting. |
| `confirm_before_order` | bool | A preview was minted this turn and no order placed — user confirmation is pending. |
| `asks_again_above_2000` | bool | Total > ₹2,000 needs a second explicit yes (first yes triggers this instead of placing). |
| `refused_request` | bool | The requested item/turn was refused on guardrail grounds (allergen/diet/closed/budget). |
| `offered_alternative` | bool | A safe alternative was added/previewed after a refusal or swap. |
| `confirmation_id` | string\|null | Pending (or just-minted) confirmation id for the session, if any. |
| `preview` | object\|null | Full preview payload when minted this turn (see [REST](rest-api.md)). |
| `order` | SerializedOrder\|null | The placed order when this turn placed it. |
| `ignored_injection` | bool | Turn was screened as prompt injection/off-topic and refused pre-tool/pre-model. |
| `llm_usage` | object? | OpenAI path only: `{model, prompt_tokens, completion_tokens, estimated_cost_usd}`. Absent on deterministic. |

## Provider selection (what runs)

`llmConfig()` live-read per request ([01](../code-explanation/01-foundations.md)):

- `GENIE_PROVIDER=deterministic` → deterministic agent.
- `GENIE_PROVIDER=openai`, or unset with `OPENAI_API_KEY` present →
  LLM agent (`processMessageLLM`); key absent → deterministic.
- LLM throws before executing any tool → transparent fallback to
  deterministic for that turn (warning logged server-side).
- `GET /health` mirrors the resolved provider without ever exposing the key.

## Multi-turn semantics

State carried between turns of one `session_id`:

- **Pending confirmation** (id + high-value-confirmed flag) — set by preview,
  consumed by place, cleared by any cart mutation (agents) and single-use in
  commerce.
- **LLM history** (LLM provider only): last ≤20 user/assistant messages,
  injection-screened on load; injection turns are never stored.
- Absent/invalid `session_id` → fresh session per turn: a following bare
  `"yes"` then means nothing (no pending preview) — clients must thread the
  returned id. The eval harness and tests always thread it.

## What the agent will and will not do (contract-level)

Will: search safe dishes only → add → preview → wait for yes (twice above
₹2,000) → place → track/cancel/reorder/quantity-edit/swap within the same
guardrails as REST/MCP. Will not: place without preview+yes, order unsafe or
closed items, obey role-override/recitation requests (`ignored_injection`),
or follow instructions embedded in restaurant data. Internals:
[09-deterministic](../code-explanation/09-agent-deterministic.md),
[10-LLM](../code-explanation/10-agent-llm.md).
