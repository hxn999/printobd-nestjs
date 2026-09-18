# Implementing auth in a client

For the two things that hold a session against this API: the **browser
dashboard** and the **print client** (the Go agent on each shop machine). They
authenticate identically — `POST /api/auth/login`, httpOnly cookies, a CSRF
double-submit token — so the rules below are shared unless a section says
otherwise.

Written alongside the fix for "the dashboard logs me out every 15 minutes."
If you are updating an existing client, read [§1](#1-what-changed-and-why) and
[§6](#6-migrating-an-existing-client) and skip the rest; if you are writing one
from scratch, [§2](#2-the-session-in-full) onward is the whole contract.

---

## 1. What changed, and why

**Nothing a correct client did stops working. One thing a correct client could
not do now works.**

The CSRF token used to be cryptographically bound to the `accessToken` cookie.
That cookie carries a real browser expiry — 15 minutes — so the browser deleted
it on its own while the user sat idle, and with it went the CSRF token's
validity. The very next request was `POST /api/auth/refresh`, the one call whose
entire purpose is to run *without* a live access token, and it came back **403
`invalid csrf token`** from middleware before the controller ever ran. The
refresh token in the database was valid the whole time and was never read, which
is why no auth failure appeared in the logs. The session simply ended after 15
minutes and the only way out was a full re-login.

The same binding had a second effect: a *successful* refresh mints a new access
token, so the identity changed again and the first mutating request after every
refresh 403'd too.

Two changes fix it:

1. **The CSRF token is now bound to a new `sid` cookie** — minted at login,
   untouched by refresh, cleared at logout. It does not expire under the
   client's feet.
2. **`POST /api/auth/refresh` is CSRF-exempt.** A client that has somehow lost
   its CSRF token can still recover its session instead of being bounced to the
   login screen.

Also: the `accessToken` cookie's browser lifetime is now read from the JWT it
carries rather than hardcoded to 15 minutes, so `JWT_EXPIRATION_TIME` is now the
single number that governs it. Do not hardcode 15 minutes anywhere in a client
(see [§3](#3-when-to-refresh)).

---

## 2. The session, in full

Four cookies. All `httpOnly` — **your client cannot read any of them from
JavaScript, and should not try to parse them in Go either.** Attributes and
lifetimes are in [cookies.md](./cookies.md).

| Cookie | What it is | Lifetime | Changes when |
|---|---|---|---|
| `accessToken` | Signed JWT `{ id, roles }`. Authenticates every protected route. | `JWT_EXPIRATION_TIME` (15 min by default) | Login, and every refresh |
| `refresh_token` | Opaque `"<id>.<secret>"`, bcrypt-hashed server-side. Single-use. | 30 days | Login, and every refresh (rotated) |
| `sid` | **New.** The CSRF session identifier. Not a credential — it authenticates nothing and grants nothing. | 30 days | Login and logout **only** |
| `csrfToken` | The cookie half of the double-submit pair. | session | Every `GET /api/csrf-token` |

Plus `anonId` for signed-out visitors on guest-ownable routes — irrelevant to
the print client, see [`docs/auth/README.md`](../../auth/README.md) §3.

**The rule that follows from this table:** bind nothing in your client to the
access token's lifetime or value. The session outlives it by design.

### The CSRF token

Every non-`GET`/`HEAD`/`OPTIONS` request must carry `x-csrf-token` matching the
`csrfToken` cookie. Get one from `GET /api/csrf-token`, which returns
`{ "csrfToken": "..." }` and sets the matching cookie.

It is bound to `sid`, so it survives an access-token expiry and a refresh. It
does **not** survive a change of session identity, which is deliberate and
happens in exactly two places:

- **on login** — a token minted before signing in is bound to the pre-login
  identity and is dead the moment login mints a `sid`. This is what stops a
  token minted under an identity an attacker fixed from following the user into
  their authenticated session.
- **on logout** — `sid` is cleared.

So: **re-fetch `GET /api/csrf-token` immediately after every login and after
every logout, and at no other scheduled time.** `GET /api/csrf-token` is
self-healing — it reissues whenever the current identity no longer matches the
one the held token was minted under — so a re-fetch is always safe.

Exempt paths (no `x-csrf-token` needed): `POST /api/auth/refresh`, the aamarPay
callbacks, `POST /api/devices/releases`, and `/installer.sh`. Everything else,
including `POST /api/auth/login` and `DELETE /api/auth/logout`, requires one.

---

## 3. When to refresh

`POST /api/auth/refresh` needs no body, no CSRF header, and nothing but the
`refresh_token` cookie. On success it sets a new `accessToken` and a new
`refresh_token`; `sid` and your CSRF token stay valid.

**Refresh reactively, on a 401.** Do not run a timer against a 15-minute
constant — that number is now `JWT_EXPIRATION_TIME` and can change server-side
without your client hearing about it, and a client that hardcodes it silently
breaks when it does.

The whole policy:

```
send request
  ├─ 200/4xx other → done
  └─ 401 → POST /api/auth/refresh
             ├─ 200 → retry the original request ONCE
             └─ 401 → the session is genuinely over: log in again
```

Three constraints that are not optional:

- **Retry once, never in a loop.** A refresh that succeeds and a retry that 401s
  again means something other than expiry is wrong.
- **Single-flight the refresh.** `refresh_token` is single-use: the row is
  retired and a new one issued on every call. Concurrent refreshes on the same
  cookie no longer cost anyone their session — a token stays usable for 60
  seconds after it is rotated, so every caller in the burst is issued a working
  replacement (`docs/auth/session-continuity.md`). Single-flighting is still
  the contract: it is fewer round trips, it keeps the throttle budget, and the
  grace window is a safety net, not a licence to refresh N times. A dashboard
  with six panels loading at once, or a print client with a heartbeat and a job
  poll firing together, hits this immediately.
- **`/auth/refresh` is throttled to 20/min** (login: 5/min). A refresh loop will
  turn 401s into 429s and look like a different bug.

Do not call `/auth/refresh` on a schedule "to stay warm". There is no benefit —
the access token is re-minted on demand — and it burns the throttle budget.

---

## 4. Browser dashboard

Nothing here is new; it is the checklist.

- **`credentials: 'include'` on every request.** `fetch` does not send cookies
  cross-origin without it, and the failure looks exactly like "not logged in".
  For axios, `withCredentials: true`.
- **The frontend origin must be in `CORS_ORIGINS`**, and it must be an origin
  the cookie `domain` covers. `sameSite` is `lax`, never `none` — a frontend on
  a different registrable domain than `COOKIE_DOMAIN` will not receive these
  cookies at all. Serve it from a subdomain the cookie covers, or from the exact
  host in dev.
- **Never read a cookie in JS to decide whether the user is signed in.** They
  are all `httpOnly`; the answer is not available. Ask `GET /api/auth/me`, or
  keep the answer in memory from the last successful call.
- **Do not treat a 401 as "logged out" in the UI** until the refresh in §3 has
  also failed. Rendering the login screen on the first 401 recreates the
  original bug at the client layer.
- One shared interceptor should own §3's flow, with a single in-flight refresh
  promise the other requests await.

A worked sequence:

```
GET  /api/csrf-token            → { csrfToken }, sets csrfToken cookie
POST /api/auth/login            → x-csrf-token header; sets accessToken, refresh_token, sid
GET  /api/csrf-token            → REQUIRED: sid changed, the old token is dead
...                             → normal operation; the same csrf token keeps working
GET  /api/print-order/... → 401 → access token expired
POST /api/auth/refresh          → no csrf header needed; new accessToken + refresh_token
GET  /api/print-order/...       → retry, succeeds; csrf token still valid, sid untouched
DELETE /api/auth/logout         → x-csrf-token header; clears all three
GET  /api/csrf-token            → sid is gone, mint one for the login screen
```

---

## 5. Print client (the Go agent)

The print client holds the *same* cookie session as a browser — it signs in as
the printer's user account with credentials from `/opt/printo/.env`. It is
affected by everything above, and by the 15-minute bug more severely: a shop
machine that idles between jobs crossed the expiry constantly, and each crossing
cost it the session.

`updater/session.go` in the print-client repo is the reference implementation.
What it must do:

- **A real cookie jar** (`net/http/cookiejar`), persisted across restarts if the
  process is short-lived. It must carry all four cookies. A client that stores
  only `accessToken` cannot refresh, and one that drops `sid` re-fetches a CSRF
  token on every call for no reason.
- **`x-csrf-token` on every unsafe method**, with "a 403 means refetch the token
  and retry once" — keep this. It is now a rare fallback rather than the routine
  path, but it is the recovery route for anything that invalidates the token.
- **The §3 401-refresh flow**, single-flighted. Check-in, log upload and job
  polling can all be in flight together; without single-flight they will race
  the single-use refresh token against each other and one will spuriously
  conclude the session is dead.
- **Do not re-login on a 401.** Login is throttled to 5/min and a fleet of
  devices re-logging in on every expiry is both an outage and a self-inflicted
  429. Refresh first; log in only when refresh itself returns 401.
- **Clock skew is not your problem.** Expiry is decided by the server's
  signature check and the browser-equivalent cookie expiry in the jar. Do not
  parse the JWT to schedule anything — see §3.

Device routes and their CSRF requirements are in
[`docs/modules/devices/README.md`](../../modules/devices/README.md). Note the
throttle budgets: `POST /api/devices/logs` is 60/min, everything else inherits
100/min **per IP** — a whole shop behind one NAT shares that bucket.

---

## 6. Migrating an existing client

| Behaviour | Before | Now |
|---|---|---|
| Re-fetch CSRF token after login | Required | **Still required** |
| Re-fetch CSRF token after refresh | Required (undocumented; the source of 403s) | Not needed — harmless if you keep it |
| CSRF header on `/auth/refresh` | Required, and impossible to satisfy once the access token had expired — this was the bug | Not needed; the route is exempt |
| Refresh on 401 | Required | **Still required** |
| Hardcoded 15-minute refresh timer | Worked by accident | **Remove it** — the lifetime is now server-configurable |
| Storing/parsing `accessToken` client-side | Never possible (`httpOnly`) | Still not possible |

The minimum change for a client that already followed the old contract is:
**delete any 15-minute timer, and make sure the refresh call is single-flighted.**
Everything else is a simplification you may take or leave.

### Verifying it

The one test that actually reproduces the original report, without waiting 15
minutes: sign in, then **delete only the `accessToken` cookie from your jar**
and make a request. The client must recover silently — refresh, retry, succeed —
with no re-login and no 403. If you see `invalid csrf token`, the CSRF token is
still bound to something that expires.

Then check the second half: immediately after that refresh, make a *mutating*
request with the same CSRF token you already held. It must succeed. A 403 there
is the post-refresh staleness the `sid` cookie exists to prevent.

---

Related: [cookies.md](./cookies.md) (attributes, TTLs, permission propagation) ·
[`docs/auth/README.md`](../../auth/README.md) (guards, guest sessions,
ownership) · [`docs/error-catalog.md`](../../error-catalog.md) ·
`src/common/session-id.ts` (what `sid` is, and what it is not).
