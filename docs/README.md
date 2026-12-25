# Twiggy backend documentation

Complete, no-skip documentation of the **backend** (`src/`, tests, eval
harness, dataset) — written so you can (1) learn the system step by step and
(2) review/defend every design decision. The frontend (`app/`, `components/`,
`lib/`) is intentionally out of scope: it appears in the
[file index](file-index.md) by name only.

## How to read this documentation

| Goal | Read in this order |
|---|---|
| **Learn the system** | [Pipeline overview](pipeline/overview.md) → [request lifecycles](pipeline/request-lifecycles.md) → code explanation `01`–`10` in order → [end-to-end traces](end-to-end-traces.md) |
| **Review / defend the code** | [Review guide](review-guide.md) → relevant code-explanation file → [contracts](contracts/rest-api.md) |
| **Look something up** | [File index](file-index.md) (which file owns what) → [Glossary](glossary.md) (what a term/code means) |
| **Change something safely** | [Pipeline](pipeline/order-checkout-lifecycle.md) for the flow you touch, then the matching code-explanation file and its tests in [tests](tests-and-eval/tests.md) |

Every code-explanation file follows the same pattern per function:
**signature → what it does → step-by-step behaviour → inputs/outputs →
side effects (DB writes, events) → errors → invariants & why it is built
that way**. Line numbers (`src/commerce.ts:476`) point at the current source.

## Contents

### Orientation

- [File index](file-index.md) — every file in the repo, what it contains, and which doc explains it.
- [Glossary](glossary.md) — domain terms, agent terms, platform terms, and the full error-code table.

### Complete pipeline

- [Pipeline overview](pipeline/overview.md) — architecture, layering, dependency graph, boot sequence.
- [Request lifecycles](pipeline/request-lifecycles.md) — what happens, step by step, for a REST call, a Genie chat turn (SSE), and an MCP tool call.
- [Order & checkout lifecycle](pipeline/order-checkout-lifecycle.md) — search → cart → preview → confirm → place → simulated delivery, as state diagrams.

### Code explanation (every backend function, no skips)

- [01 · Foundations](code-explanation/01-foundations.md) — `config.ts`, `types.ts`, `errors.ts`, `eta.ts`
- [02 · Database](code-explanation/02-database.md) — `db.ts` (schema, mappers, seeding entry point)
- [03 · Guardrails](code-explanation/03-guardrails.md) — `guardrails.ts` (diet/allergen rules, injection defence)
- [04 · Auth](code-explanation/04-auth.md) — `auth.ts` (passwords, tokens, users)
- [05 · Commerce: search & menu](code-explanation/05-commerce-search-and-menu.md) — tokenising, `searchRestaurants`, `getMenu`, `getRestaurant`
- [06 · Commerce: cart & checkout](code-explanation/06-commerce-cart-and-checkout.md) — cart CRUD, `previewOrder`, `placeOrder`
- [07 · Orders](code-explanation/07-orders.md) — `orders.ts` (lifecycle simulator, tracking, preferences)
- [08 · HTTP & MCP transports](code-explanation/08-http-and-mcp-transports.md) — `server.ts`, `app.ts`, `mcp.ts`
- [09 · Genie agent: deterministic](code-explanation/09-agent-deterministic.md) — `agent.ts`
- [10 · Genie agent: LLM](code-explanation/10-agent-llm.md) — `llmAgent.ts`

### Contracts (what clients can rely on)

- [REST API](contracts/rest-api.md) — every route, auth, request/response, errors, aliases.
- [Genie chat + SSE](contracts/genie-chat-sse.md) — `POST /api/genie/chat`, the `tool/message/cart/done/error` stream, `AgentResult` fields, sessions.
- [MCP tools](contracts/mcp-tools.md) — the 8 tools, inputs, outputs, error mapping.

### Data, tests, traces

- [Dataset & seeding](dataset-and-seeding.md) — `twiggy_genie_v1/` files, SQLite schema mapping, seed transaction, intents file.
- [Tests](tests-and-eval/tests.md) — all 24 tests: what each asserts and what regression it guards.
- [Eval harness](tests-and-eval/eval-harness.md) — `scripts/eval.ts`, the 8 expectation kinds, summary metrics.
- [End-to-end traces](end-to-end-traces.md) — six worked scenarios from user input to DB/event/response.
- [Review guide](review-guide.md) — design decisions, trade-offs, known limitations, and likely reviewer questions with pointers to the defending code/tests.

> Related pre-existing docs: [`README.md`](../README.md) (run instructions,
> API summary) and [`ARCHITECTURE.md`](../ARCHITECTURE.md) (short architecture
> notes). This `docs/` tree supersedes them in depth; they remain handy
> quick references.
