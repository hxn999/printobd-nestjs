# `PRINTO_RELEASE_TOKEN` — CI's credential for `POST /api/devices/releases`

This name only exists on the *client* side. On this backend the same secret is
the environment variable `RELEASE_REGISTRY_TOKEN`. They must hold the
identical string — CI sends it as a bearer token, this API compares it against
its own copy. The two names refer to one credential handed to two repos.

| Repo | Name | Role |
|---|---|---|
| `print-client` | `PRINTO_RELEASE_TOKEN` | GitHub Actions secret, read by `.github/scripts/register_release.py` and sent as `Authorization: Bearer <token>`. |
| `printobd-nestjs` (this repo) | `RELEASE_REGISTRY_TOKEN` | App env var, read by `ReleaseRegistryTokenGuard` and compared against the presented bearer token. |

## What it authenticates

`ReleaseRegistryTokenGuard` (`src/devices/release-registry-token.guard.ts`)
guards exactly one route: `POST /api/devices/releases` (`ReleaseController.register`,
`src/devices/release.controller.ts`). That route registers a build CI just
produced — version, git SHA, per-arch artifact digests/sizes, and an optional
ed25519 signature — into `channel: "none"`, invisible to every device until a
human promotes it.

It is deliberately **not** the same credential as promotion:

| Route | Guard | Credential |
|---|---|---|
| `POST /api/devices/releases` (register) | `ReleaseRegistryTokenGuard` | This token — CI's, every build |
| `PATCH /api/devices/releases/:version` (promote) | `AuthGuard` + `RequirePermissionGuard('RELEASE_WRITE')` | A logged-in operator's session |

Splitting them is the whole point: this token can add a release that no
device will ever see, but it cannot ship anything to the fleet. Anyone who can
trigger a CI build does not thereby gain the ability to push code to every
shop's machine — that still requires a human with `RELEASE_WRITE` calling
`promote`.

Both routes are CSRF-exempt (`src/common/csrf.ts`) because neither carries an
ambient browser credential — this route authenticates with a bearer token, not
a cookie.

## How the check works

```ts
// src/devices/release-registry-token.guard.ts
const header = request.headers.authorization ?? '';
const presented = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
const expected = process.env.RELEASE_REGISTRY_TOKEN?.trim() ?? '';

if (!expected) {
  // env.validation.ts requires this key at boot, so an empty value here
  // means someone edited the environment of a running container.
  throw new UnauthorizedException('Invalid release registry token');
}
if (!timingSafeEqual(Buffer.from(presented), Buffer.from(expected))) {
  throw new UnauthorizedException('Invalid release registry token');
}
```

- Constant-time comparison (`crypto.timingSafeEqual`), length-checked first
  since `timingSafeEqual` throws on mismatched buffer sizes and a token's
  length is not the secret.
- An empty `expected` value **refuses**, it does not fall open. That state
  should be unreachable — `env.validation.ts` requires the key at boot — so
  seeing it in logs means the running container's environment was edited
  after start.
- The presented value is never logged.

## Required at boot, minimum length enforced

`src/config/env.validation.ts`:

```
'RELEASE_REGISTRY_TOKEN'   // in REQUIRED — app refuses to start without it
```

```ts
const MIN_SIGNING_SECRET_LENGTH = 32;
const releaseToken = String(config.RELEASE_REGISTRY_TOKEN ?? '').trim();
if (releaseToken && releaseToken.length < MIN_SIGNING_SECRET_LENGTH) {
  errors.push(`RELEASE_REGISTRY_TOKEN must be at least 32 characters, got ${releaseToken.length}`);
}
```

So there is no state where the app is running with this route unguarded or
guarded by a short, guessable secret.

## Where the value lives

- **This backend**: `RELEASE_REGISTRY_TOKEN` in the deployed environment
  (`.env.prod.example:57`, `scripts/seed-parameters.ps1`). Treat it like a
  deploy key — production secret store only, not committed, not shared
  outside CI.
- **`print-client`**: `PRINTO_RELEASE_TOKEN` as a GitHub Actions repository
  secret (`secrets.PRINTO_RELEASE_TOKEN`), injected into the `release` job in
  `.github/workflows/build.yml` and read by `register_release.py`.

There is no keygen for this value — unlike the ed25519 release signing key,
it's not derived from anything. It is a plain random secret. Generate it once
and put the *same* string in both places:

```bash
openssl rand -hex 32
```

Put the output in:
1. This backend's `RELEASE_REGISTRY_TOKEN` (env var / secret store), and
2. `print-client`'s GitHub Actions secret `PRINTO_RELEASE_TOKEN`.

## Rotating it

Rotation is a value change plus a restart on this side, and a secret update
in the `print-client` GitHub repo on the other side. Do both before the next
tag runs, or `register_release.py` fails registration with a 401 (the build
and GitHub Release still succeed — see
`print-client/docs/env.md#minimum-viable-configurations` — only the backend
registration step is skipped/fails).

## What it does *not* buy

It only authenticates the *register* call. It cannot:
- Promote a release to a channel or rollout percentage (`RELEASE_WRITE` only).
- Verify the release signature — this backend has no ed25519 public key and
  must not have the private one (`print-client/docs/env.md`,
  `PRINTO_RELEASE_PRIVKEY`). The signature is stored verbatim, unverified.
- Grant any device-facing access — it is checked on no other route.
  `src/access-control.spec.ts` classifies `ReleaseController.register` under
  credential type `'registry'`, distinct from `install-key` and session auth,
  and pins that neither of those other credentials can call this route.

## Failure modes

| Symptom | Cause |
|---|---|
| App won't boot | `RELEASE_REGISTRY_TOKEN` unset, or under 32 characters. Intentional — see `env.validation.ts`. |
| CI logs `PRINTO_API or PRINTO_RELEASE_TOKEN unset — skipping registration` | The client-side secret isn't set in GitHub Actions. Registration is silently skipped; the tag still ships as a GitHub Release / R2 upload. |
| `register_release.py` gets `401 Invalid release registry token` | The two sides hold different strings — a rotation that only happened on one side. |
| `register_release.py` gets `409` | Not a token problem — the version is already registered with different artifact digests (`ReleaseService.register`, immutability check). |

## See also

- [`README.md`](./README.md) — the devices module this route belongs to.
- `src/devices/release-registry-token.guard.ts` — the guard itself.
- `src/devices/release.controller.ts` — the two routes and why they use different credentials.
- `src/devices/release.service.ts` — registration semantics (immutable once created, always lands in `channel: "none"`).
- `print-client/.github/scripts/register_release.py` — the CI caller.
- `print-client/docs/env.md` — the client-side view of this and the other release env vars.
- `docs/modules/installer/README.md` — the sibling `PRINTO_INSTALL_KEY`, a different credential for a different route (`GET /installer.sh`); don't confuse the two.
