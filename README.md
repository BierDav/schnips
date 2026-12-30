# Schnips

Short links and single-use pairing codes.
Schnips is German for a snap. The goal is to keep both printed links and
camera-scannable URLs short while giving each issuing service a narrow scope.

* Human-readable links redirect to approved HTTPS destinations.
* Compact machine links can carry a registered JSON payload. A camera opens
  the app handoff page. Only an authorized, explicit redemption can consume
  the payload, so previews and link scanners are safe.
* The dashboard and the agent CLI share configuration and history.

The Rust service runs stateless replicas over PostgreSQL. ClickHouse holds
aggregate-friendly events without URLs, pairing payloads or credentials.
Keep issuing and redeeming tokens on trusted servers, never in mobile apps.

## Use Schnips

Sign in to your dashboard through Logto.
The Logto role `schnips` grants workspace administration. Create policies
there or give each automation an agent token under **Tokens**. Copy it once
into a private file. The [CLI](cli/README.md) uses the [same API](API.md).
**Changes** shows who created, edited, revoked or redeemed each resource.

```sh
export SCHNIPS_URL=https://schnips.example.org
export SCHNIPS_TOKEN_FILE="$HOME/.config/schnips/agent"
nix run ./cli -- policies list
nix run ./cli -- analytics export --days 30 > events.csv
```

Policies bind each issuer to either one canonical HTTPS host and full URL
pattern or one JSON Schema and app route. Editing a policy revokes its active
links. Revoking a token revokes links it issued. Use readable aliases for
public information only. Compact URLs have 128 random bits encoded as
22 Base64URL characters. Treat a pairing URL as sensitive even though
retrieving the payload also requires a server credential.

## Shopme integration

[The proposed v1 schema](examples/shopme.schema.json) contains a version
and a 32-byte random challenge encoded as unpadded Base64URL. A trusted
Shopme backend must associate the challenge with the intended device and
authorize the pairing. Do not send private keys, account tokens or list data.

1. Configure a payload policy with this schema, a 180-second ceiling and
   `shopme://pair`. Issue separate issuer and redeemer tokens for it.
2. The issuing server posts the payload to `/api/links`. Show the returned
   HTTPS URL as a QR code locally. The server stores only the code digest.
3. An in-app scanner accepts only an exact `https://<short-host>/<code>` with
   a 22-character Base64URL code. A camera opens a page with an explicit
   button to hand the code to `shopme://pair?code=<code>`. No payload or
   app credential goes to the page. App schemes can be claimed by other
   apps, so treat the code as untrusted input.
4. After confirming the intended device, the Shopme backend redeems
   with `POST /api/redeem`, checks the policy and challenge, and completes
   its pairing protocol. Only one caller can obtain the payload. On a
   lost response, start a new pairing.

Shopme still needs scanner and app-route handling and the trusted backend.
Verified links require app-side association and production signing identities.

## Development

Use stable Rust, Bun, PostgreSQL and Python 3. SQLx applies embedded migrations
on startup under a database lock. Run these checks with a disposable local
PostgreSQL database, with `psql` on PATH.

```sh
(cd web && bun install --frozen-lockfile && bun run check && bun test && bun run build)
bun test cli
cargo test --locked
cargo build --locked
DATABASE_URL=postgresql://localhost/schnips_test python3 tests/smoke.py
```

The smoke test starts two processes, creates a local browser-session fixture,
runs CLI commands and races the two replicas. It never contacts a live identity provider.
For the dashboard fixture test run `cd web && bun run test:browser`, setting
`CHROMIUM_PATH` to an installed Chromium binary if needed.

## Operations

Run from the repository root with `DATABASE_URL`, `OAUTH_CLIENT_ID`,
`OAUTH_CLIENT_SECRET`, `CLICKHOUSE_URL` and `CLICKHOUSE_PASSWORD`.
The dashboard listener (`ADMIN_PORT`, default 8080) owns the API and
`/health`. The short-link listener (`PUBLIC_PORT`, default 8081) serves only
links and public assets. Set `ORIGIN` and `SHORT_ORIGIN` to the dashboard and
short-link HTTPS origins. Set `OAUTH_ISSUER` to your Logto issuer URL, such as
`https://id.example.org/oidc`. Register `<ORIGIN>/auth/callback` for sign-in.
Disable proxy access logs and tracing on both routes.

PostgreSQL holds policy and link state, token and session digests and audit
metadata. Redemption and revocation clear the payload in the same transaction.
Expired payloads are cleared each minute. Backups have their own retention.
Each request records only the UTC day, event UUID, policy UUID and event kind
for analytics. GET counts include previews. HEAD requests do not count.
The exporter batches writes into replicated ClickHouse every four seconds.
The PostgreSQL outbox retains 90 days for replay after a restore. Reset
`sent` to false for affected days to replay with the same event UUIDs.
ClickHouse reports use FINAL to deduplicate. With ClickHouse unavailable,
links work and unsent events remain queued within this window.

## Automatic releases

[GitHub Actions](https://github.com/BierDav/schnips/actions/workflows/service.yml)
tests pull requests and pushes to main. It builds the standalone Nix CLI,
checks the dashboard in Chromium and races two replicas against PostgreSQL
on amd64 and arm64. Only a passing main build publishes those artifacts as
`ghcr.io/bierdav/schnips-server:sha-<commit>`. The current tip also advances
`:main`. Rerunning an old build cannot roll the service back.

Renovate checks the tag every ten minutes and merges the new image digest
in the platform repository. Argo CD rolls it out one replica at a time.
Budget six PostgreSQL connections per pod including the rollout surge.
