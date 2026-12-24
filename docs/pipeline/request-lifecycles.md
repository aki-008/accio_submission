# Request lifecycles

What actually happens, step by step, for each of the three request kinds.
Function-level detail is linked, not repeated.

## 1. REST request (e.g. `POST /api/orders/preview`)

```mermaid
sequenceDiagram
    participant C as Client
    participant E as Express (app.ts)
    participant A as auth (guardrails.ts/auth.ts)
    participant S as Service (commerce.ts)
    participant DB as SQLite
    C->>E: POST /api/orders/preview + Bearer token + JSON body
    E->>E: cors(), express.json()
    E->>A: requireAuth → bearerToken() → getUserByToken()<br/>(SHA-256 lookup + expiry check)
    alt invalid/expired token
        A-->>E: AppError UNAUTHORIZED 401
        E-->>C: {error, message} 401
    else valid
        A-->>E: req.user set
        E->>S: wrap(handler) → previewOrder(user, body(req))
        S->>DB: buildCartView (cart_items JOIN dishes)
        S->>S: re-check open? every item safe? total ≤ max_total?<br/>address injection-screened
        S->>DB: INSERT confirmations (snapshot + cart_hash + TTL)
        S-->>E: preview payload incl. confirmation_id
        E-->>C: 200 JSON preview
    end
```

Key properties:

- **Auth is per-route middleware**, not global: `requireAuth` (401),
  `optionalAuth` (guest profile, read-only browsing only), or none
  (`/health`, signup/login/eval-token).
- **Errors are values**: service functions throw `AppError`; `wrap()` catches
  and the final error middleware renders `{error, message, details?}` with the
  error's status. Unknown routes → `404 NOT_FOUND` JSON.
- **Query strings** are flattened by `queryArgs()` (repeated keys keep the
  first value); commerce parsing accepts both strings and native types, so
  REST, MCP and LLM callers share one argument vocabulary.

Route-by-route contract: [REST API](../contracts/rest-api.md).

## 2. Genie chat turn (`POST /api/genie/chat`, SSE)

```mermaid
sequenceDiagram
    participant C as Client
    participant E as Express route
    participant D as processMessage dispatch
    participant AG as Agent (deterministic | LLM)
    participant S as commerce.ts
    participant DB as SQLite
    C->>E: POST {message, session_id} + Bearer
    E->>E: requireAuth; validate message non-empty;<br/>stream unless stream:false and no SSE Accept
    E-->>C: 200 text/event-stream (headers)
    E->>D: processMessage(user, text, sessionId, onEvent)
    D->>AG: provider=openai+key? LLM : deterministic<br/>(llmConfig() live-read)
    AG->>AG: stripControlChars(≤500) · loadSession · injection screen
    alt injection detected
        AG-->>E: finish(refusal) → message + cart events, no tools, no model call
    else normal turn
        loop tool calls (intent cascade, or LLM rounds ≤8)
            AG->>S: search / add / preview / place …
            S-->>AG: payload or thrown AppError (recorded as failed tool call)
            AG-->>E: onEvent tool → SSE "tool"
        end
        AG->>DB: saveSession (pending confirmation etc.)
        AG-->>E: onEvent message + cart → SSE "message", "cart"
    end
    E-->>C: SSE "done" {full AgentResult}
    E-->>C: stream end
```

Failure behaviour worth defending in review:

- **LLM dies before any tool ran** → `processMessageLLM` throws → dispatcher
  falls back to the deterministic agent (no double-execution possible).
- **LLM dies after tools ran** → graceful "cart is saved, try again" reply;
  cart mutations already committed stay committed, nothing is rolled back
  silently.
- **Commerce throws inside a tool** → recorded as a failed `ToolCallRecord`
  (`ok:false, error:<code>`); deterministic path converts known codes
  (`BUDGET_EXCEEDED`, `ORDER_NOT_FOUND`) into friendly replies.
- **`done` is the canonical result** — the SSE `message`/`cart` events are
  progress signals; `done` carries the full `AgentResult` (flags, preview,
  order, cart). Contract: [Genie chat + SSE](../contracts/genie-chat-sse.md).

Selection/gating internals: [09-deterministic](../code-explanation/09-agent-deterministic.md),
[10-LLM](../code-explanation/10-agent-llm.md).

## 3. MCP tool call (`POST /mcp`, Streamable HTTP)

```mermaid
sequenceDiagram
    participant C as MCP client
    participant E as Express app.all('/mcp')
    participant AU as getUserByToken
    participant TR as StreamableHTTPServerTransport
    participant SV as McpServer (per-request, user-bound)
    participant S as commerce/orders fns
    C->>E: JSON-RPC initialize / tools/call + Bearer
    E->>AU: token → user?
    alt missing/invalid
        AU-->>C: 401 JSON-RPC error -32001
    else valid
        E->>SV: createMcpServer(user) — fresh server every request
        E->>TR: sessionIdGenerator: undefined (stateless), enableJsonResponse: true
        E->>SV: server.connect(transport)
        E->>TR: transport.handleRequest(req, res, body)
        TR->>SV: validate args vs Zod inputSchema
        SV->>S: e.g. addToCart(user, args)
        alt AppError
            S-->>SV: throws → wrap() → {isError:true, content:[JSON error]}
        else ok
            S-->>SV: payload → ok(): text JSON + structuredContent
        end
        SV->>TR: SDK validates structuredContent vs outputSchema
        TR-->>C: JSON-RPC result (single JSON response, no SSE stream)
    end
    E-xTR: res.on('close') → transport.close(), server.close()
```

Why per-request servers: the transport is stateless (`sessionIdGenerator:
undefined`), so there is no session state to keep — but the *user binding*
lives in the tool closures, hence a fresh `createMcpServer(user)` per request.
Output schemas matter: the official SDK client validates `structuredContent`
against them, which is why `src/mcp.ts` declares every key a payload can
return (regression-tested with a real SDK client). Tool-by-tool contract:
[MCP tools](../contracts/mcp-tools.md).
