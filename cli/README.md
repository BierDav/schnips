# Schnips CLI

Use the same [HTTP API](../API.md) and audit trail as the
[QuickMe dashboard](https://schnips.quickme.at). From the repository root,
run `nix run ./cli -- --help` or install the standalone executable.

```sh
nix profile install ./cli
schnips --version
schnips links create --help
```

Sign in with QuickMe and create an **agent** token in the dashboard. Store
the token as plain text in a private file outside any checkout. Only a
signed-in user can create or revoke agent tokens. Give each agent its own
credential so its changes can be traced and access can be revoked.

```sh
export SCHNIPS_TOKEN_FILE="$HOME/.config/schnips/agent"
schnips account show
schnips policies list
schnips tokens list
schnips links list
schnips audit list --offset 0
schnips analytics list --days 7
schnips analytics export --days 30 > events.csv
```

* Set exactly one of `SCHNIPS_TOKEN_FILE` or `SCHNIPS_TOKEN`. Use a secret
  manager for the latter. The CLI has no token argument.
* `SCHNIPS_URL` defaults to `https://schnips.quickme.at`. Only override it
  with a trusted origin, as it receives the bearer token. For local testing
  use a test token and an origin like `http://127.0.0.1:3000`.
* Output is JSON except for CSV export and help. Errors go to stderr.
  Exit 1 indicates a request or I/O failure and 2 a usage error. The CLI
  never retries mutations. If the connection drops, check the dashboard
  and audit history before retrying.
* List commands return up to 100 records. Pass `--offset 100` for the
  second page. Analytics instead accepts a time window of 1–90 days.
* Use `@path` for a file, `@-` for standard input, or `@@` for a leading
  literal `@`. Payloads and redemption codes require a file or stdin. The
  `--token-out` argument is always a literal path to a new file.

## Redirect example

The service checks both the exact host and the regular expression against
the canonical HTTPS URL. This example restricts links to a guide section.
Use the UUID returned in the policy's `id` field as `$policy`. All examples
that create, replace, revoke or redeem act immediately on the chosen server.

```sh
schnips policies create --name Guides --kind redirect --max-ttl 86400 \
  --host docs.example.org --pattern 'https://docs[.]example[.]org/guides/[a-z0-9-]+'
schnips links create --policy-id "$policy" --style human --ttl 3600 \
  --destination https://docs.example.org/guides/intro --alias intro
```

Omit `--alias` for a generated human code. Use `--style machine` without an
alias for a compact URL. `policies replace <id>` accepts the same flags as
create and invalidates outstanding links under that policy. `links revoke
<id>` and `tokens revoke <id>` take UUIDs. Revoking an issuer invalidates
its outstanding links.

## Single-use pairing example

Use an agreed schema and a registered app scheme. This minimal example
illustrates the flow with an opaque challenge. Keep all bearer tokens on
trusted servers. Give the issuing service and redemption service separate
credentials, each scoped to the same policy. Use the policy's returned
UUID as `$pairing` and an existing private directory as `$secrets`.

```sh
schnips policies create --name Pairing --kind payload --max-ttl 180 \
  --app-uri shopme://pair \
  --schema '{"type":"object","properties":{"challenge":{"type":"string"}},"required":["challenge"],"additionalProperties":false}'
schnips tokens create --name PairingIssuer --role issuer \
  --policy-id "$pairing" --token-out "$secrets/issuer"
schnips tokens create --name PairingRedeemer --role redeemer \
  --policy-id "$pairing" --token-out "$secrets/redeemer"
```

Only token metadata goes to stdout. The CLI writes each secret once in
a new file with mode 0600. It refuses to overwrite an existing file.

Pairing issuance returns a **sensitive URL** on stdout. Redemption
returns the **payload** on stdout. Route both to trusted consumers or
private files. Keep them out of terminal transcripts, CI logs and labels.
The example assumes `challenge.json` contains the JSON payload and
`code` contains only the code from the scanned URL. The scanner should
verify the expected HTTPS origin and path before extracting the code.

```sh
umask 077
SCHNIPS_TOKEN_FILE="$secrets/issuer" schnips links create \
  --policy-id "$pairing" --style machine --ttl 120 \
  --payload @- < "$secrets/challenge.json" > "$secrets/issued.json"
SCHNIPS_TOKEN_FILE="$secrets/redeemer" schnips links redeem \
  --code @- < "$secrets/code" > "$secrets/redeemed.json"
```

Opening a URL in a camera or a preview does not redeem it. Redemption is
a single POST. If it succeeds and the response is lost, issue a fresh code.

## Development

Run `bun test cli` and `nix build ./cli --no-link` from the repository root.
The Nix build compiles a standalone Bun executable with automatic loading
of project dotenv and Bun configuration disabled. Use this executable for
agents operating across different checkouts.
