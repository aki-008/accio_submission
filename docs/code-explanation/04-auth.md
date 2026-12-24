# 04 · Auth — `src/auth.ts`

Passwords (scrypt), bearer tokens (hashed at rest), and user persistence.
HTTP-level auth (middleware, signup/login routes) is in
[08-transports](08-http-and-mcp-transports.md); this file is the storage-side
mechanics every transport shares.

## Passwords

| Function | Behaviour |
|---|---|
| `hashPassword(pw)` (10–14) | 16-byte random salt (hex) + `crypto.scryptSync(pw, salt, SCRYPT_KEYLEN=64)` → stored as `scrypt$<saltHex>$<hashHex>`. Self-describing format: verifier needs no side metadata. |
| `verifyPassword(pw, stored)` (16–25) | Falsy stored (eval/token-only users) → `false`. Splits on `$`, requires exactly `[scrypt, salt, hash]`; recomputes scrypt; length-checks then `crypto.timingSafeEqual` (constant-time — no early-exit leak). Any malformed stored value → `false`, never throws. |

Note: scrypt here uses Node defaults (N=16384, r=8, p=1) — fine for this
app's scale; the stored format leaves room to raise cost later since params
could be added as fields when needed (not currently versioned).

## Tokens

| Function | Behaviour |
|---|---|
| `hashToken(token)` (27–29) | SHA-256 hex. **Only this hash is ever stored** (`auth_tokens.token_hash` PK) — a DB leak yields no usable tokens. |
| `issueToken(userId)` (31–40) | 32 random bytes → `base64url` string (the credential given to the client); stores hash + `created_at` + `expires_at = now + CONFIG.tokenTtlDays`. Returns `{token, expires_at}`. Each call mints an additional token; old ones stay valid until expiry (no rotation/revocation-on-login). |
| `revokeToken(token)` (42–45) | Deletes the hash row. **Exported but currently has no caller** — there is no logout route; tokens live until expiry. Documented here so a reviewer doesn't hunt for its usage. |
| `getUserByToken(token)` (75–85) | Falsy → `null`. JOIN tokens⋈users on hash; **expiry compared at read** (`expires_at <= now → null`); returns `mapUser` or `null`. Expired rows are not garbage-collected (harmless: still rejected). |

Token resolution is one indexed lookup + one expiry comparison — this runs
on every authed request including every MCP call.

## Users

`mapUser(row)` (47–63): row → `User` (Number/String/Boolean coercion,
`allergens` JSON-parsed with `[]` fallback, missing row → `null`).
`password_hash` is not mapped onto `User` — the column is only read directly
by the login route for `verifyPassword`.

| Function | Behaviour & invariants |
|---|---|
| `getUserById(id)` (65–68) | PK lookup → `User\|null`. |
| `getUserByEmail(email)` (70–73) | Lowercases input, exact match (emails stored lowercased in `createUser`, uniqueness enforced by DB `UNIQUE` + route pre-check). |
| `createUser(input)` (101–124) | City normalised (`?? 'Bengaluru'`), coordinates default to that city's centre unless finite numbers supplied, diet normalised (`?? 'nonveg'`), allergens normalised, budget defaults 500 unless finite. Email lowercased; `is_eval` flag for eval accounts. Returns the re-read row (via `lastInsertRowid`) so defaults are reflected exactly. |
| `updateUserProfile(userId, patch)` (137–158) | Load-merge-write: starts from current row, applies patch; **city change recentres coordinates unless lat/lng explicitly patched** (prevents stale coords in a new city); diet/allergens re-normalised. Re-reads and returns the updated user; `null` if user vanished. |

`CreateUserInput` (87–99) / `ProfilePatch` (126–135): the two input shapes —
creation is all-defaulting, patch is all-optional partial.
`updateUserProfile` accepts an already-typed patch; the HTTP layer
(`updateProfile` in `app.ts`) is responsible for string→number/diet/city
validation before calling it.

## Who creates users with what

| Caller | Path |
|---|---|
| `POST /api/auth/signup` | `hashPassword` + `createUser` + `issueToken` |
| `POST /api/eval/token` | `createUser` (no password, `is_eval:true`) + `issueToken` — the grading contract |
| Login | `getUserByEmail` + login route reads `password_hash` column directly → `verifyPassword` → `issueToken` |

## Security properties, stated plainly

- Passwords: salted scrypt, constant-time verify. Tokens: 256-bit random,
  SHA-256 at rest, expiry enforced. Login failures are uniform
  (`INVALID_CREDENTIALS` for both unknown email and wrong password).
- Not present (documented gaps, see [review guide](../review-guide.md)):
  rate limiting, token revocation route, password-reset flow, MFA.
