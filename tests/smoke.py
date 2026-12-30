"""Exercise two local replicas. Run after cargo build with a disposable DATABASE_URL.

Requires psql, Bun and a localhost PostgreSQL database. The test starts both
listeners on ephemeral ports, applies service migrations, seeds a test browser
session, and leaves its records in the disposable database for inspection.
No browser, external identity provider or live service is contacted.
"""

from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
import hashlib
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
from tempfile import TemporaryDirectory
import threading
import time
from urllib.parse import unquote, urlsplit
from uuid import UUID


ROOT = Path(__file__).resolve().parents[1]
BIN = Path(os.environ.get("SCHNIPS_BIN", ROOT / "target/debug/schnips")).resolve()
ENV = {"PATH": os.environ["PATH"]}
DB = os.environ.get("DATABASE_URL", "")
LOCAL = "127.0.0.1"
OK = (200, 201)
INVALID = (400, 403, 422)
GONE = (404, 410)
REDIRECT = (302, 303, 307)


def check_database():
    url = urlsplit(DB)
    if not (
        url.scheme in ("postgresql", "postgres")
        and url.hostname in ("localhost", LOCAL, "::1")
        and re.fullmatch(r"/[A-Za-z0-9_-]+", url.path)
        and not url.query and not url.fragment
    ):
        raise SystemExit("Set DATABASE_URL to a disposable local PostgreSQL database without URL options")
    return {
        **ENV,
        "PGHOST": url.hostname,
        "PGPORT": str(url.port or 5432),
        "PGDATABASE": url.path[1:],
        "PGUSER": unquote(url.username or os.environ["USER"]),
        "PGPASSWORD": unquote(url.password or ""),
    }


def sql(statement):
    subprocess.run(
        ["psql", "-X", "-w", "-q", "-v", "ON_ERROR_STOP=1"],
        env=check_database(), input=statement, text=True, timeout=10, check=True,
    )


def ports():
    with ExitStack() as stack:
        sockets = [stack.enter_context(socket.socket()) for _ in range(4)]
        for sock in sockets:
            sock.bind((LOCAL, 0))
        return [s.getsockname()[1] for s in sockets]


def origin(port):
    return f"http://{LOCAL}:{port}"


def request(port, path, *, method="GET", body=None, headers=None, expect=(200,)):
    """Never follow redirects. Keep request paths, headers and bodies out of errors."""
    headers = dict(headers or {})
    if body is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(body)
    connection = HTTPConnection(LOCAL, port, timeout=10)
    try:
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        data = response.read()
        if response.status not in expect:
            raise AssertionError(f"{method} returned {response.status}, expected {expect}")
        return response.status, response.headers, data
    finally:
        connection.close()


@contextmanager
def replica(admin, public, dashboard, short):
    environment = {
        **ENV, "DATABASE_URL": DB, "ADMIN_PORT": str(admin), "PUBLIC_PORT": str(public),
        "ORIGIN": dashboard, "SHORT_ORIGIN": short,
        "OAUTH_ISSUER": "https://id.example.org/oidc", "OAUTH_CLIENT_ID": "local-smoke", "OAUTH_CLIENT_SECRET": "local-mock",
    }
    process = subprocess.Popen([BIN], cwd=ROOT, env=environment)
    try:
        deadline = time.monotonic() + 20
        while process.poll() is None and time.monotonic() < deadline:
            try:
                status, _, _ = request(admin, "/health", expect=(200, 204, 503))
            except ConnectionRefusedError:
                status = 503
            if status != 503:
                yield
                return
            time.sleep(0.1)
        raise RuntimeError(f"Replica failed to become ready (exit {process.poll()})")
    finally:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def bearer(token):
    return {"Authorization": "Bearer " + token}


def api(port, path, auth, body=None, *, method=None, expect=None):
    if method is None:
        method = "POST" if body is not None else "GET"
    status, _, data = request(port, "/api/" + path, method=method, headers=auth,
                              body=body, expect=expect or OK)
    if data and 200 <= status < 300:
        return json.loads(data)


def cli(port, token, *args, stdin=""):
    result = subprocess.run(
        ["bun", "--no-env-file", "cli/schnips.ts", *args],
        cwd=ROOT, env={**ENV, "SCHNIPS_URL": origin(port), "SCHNIPS_TOKEN": token},
        input=stdin, text=True, capture_output=True, timeout=15, check=True,
    )
    return json.loads(result.stdout)


def smoke(admin, public, other, other_public):
    suffix = secrets.token_hex(5)
    session = secrets.token_urlsafe(32)
    digest = hashlib.sha256(session.encode()).hexdigest()
    sql(f"""INSERT INTO auth_sessions (session_hash, display_name, expires_at)
        VALUES (decode('{digest}', 'hex'), 'Smoke test', now() + interval '10 minutes')""")
    cookie = {"Cookie": "__Host-schnips=" + session}
    browser = {**cookie, "Origin": origin(admin)}
    api(admin, "me", {}, expect=(401,))
    assert api(other, "me", browser)["role"] == "admin"
    agent_request = {"name": "Smoke " + suffix, "role": "agent"}
    api(admin, "tokens", cookie, agent_request, expect=(403,))
    agent = api(admin, "tokens", browser, agent_request)
    key = agent["secret"]
    manager = bearer(key)
    assert cli(other, key, "account", "show")["role"] == "agent"
    api(other, "tokens", manager, agent_request, expect=(403,))
    print("SSO session, browser origin checks and agent authentication passed")

    host = "docs.example.org"
    destination = "https://docs.example.org/guide/" + suffix
    pattern = r"https://docs[.]example[.]org/guide/[a-z0-9]+"
    policy = cli(admin, key, "policies", "create", "--kind", "redirect", "--name", "Docs " + suffix,
                 "--host", host, "--pattern", pattern, "--max-ttl", "600")
    pid = policy["id"]
    assert any(p["id"] == pid for p in api(other, "policies", browser))
    with TemporaryDirectory() as directory:
        path = Path(directory) / "issuer"
        issued = cli(other, key, "tokens", "create", "--policy-id", pid, "--name", "Docs " + suffix,
                     "--role", "issuer", "--token-out", str(path))
        assert "secret" not in issued
        issuer = bearer(path.read_text().strip())
    api(admin, "policies", issuer, expect=(403,))
    human = {"policy_id": pid, "ttl": 120, "style": "human", "destination": destination}
    for invalid in (
        {"ttl": 601}, {"ttl": 0}, {"destination": "https://docs.example.org/private"},
        {"destination": destination + "?not-in-pattern=1"},
        {"destination": "https://other.example.org/guide/abc"},
        {"destination": "http://docs.example.org/guide/abc"},
    ):
        api(admin, "links", issuer, {**human, **invalid}, expect=INVALID)
    alias = "docs-" + suffix
    link = api(admin, "links", issuer, {**human, "alias": alias})
    assert link["url"] == origin(public) + "/" + alias
    for listener in (public, other_public):
        _, headers, _ = request(listener, "/" + alias, expect=REDIRECT)
        assert headers["Location"] == destination
    generated = api(other, "links", issuer, human)
    generated_path = urlsplit(generated["url"]).path
    assert generated_path != "/" + alias
    request(public, generated_path, expect=REDIRECT)
    api(admin, "links/" + generated["id"], browser, method="DELETE", expect=(204,))
    request(other_public, generated_path, expect=GONE)
    expired = api(admin, "links", issuer, {**human, "style": "machine"})
    sql(f"""UPDATE links SET created_at = now() - interval '121 seconds',
            expires_at = now() - interval '1 second' WHERE id = '{UUID(expired['id'])}'""")
    request(other_public, urlsplit(expired["url"]).path, expect=GONE)
    cli(other, key, "tokens", "revoke", issued["id"])
    api(admin, "links", issuer, human, expect=(401, 403))
    request(public, "/" + alias, expect=GONE)
    print("CLI configuration, redirect scope, TTL, expiry and link and issuer revocation passed")

    schema = json.loads((ROOT / "examples/shopme.schema.json").read_text())
    pairing = {"name": "Pairing " + suffix, "kind": "payload", "schema": schema,
               "app_uri": "shopme://pair", "max_ttl": 180, "single_use": True}
    pair_id = api(admin, "policies", manager, pairing)["id"]

    def scoped(role):
        credential = api(other, "tokens", manager, {
            "policy_id": pair_id, "name": role + " " + suffix, "role": role,
        })
        return credential["secret"]

    issue_key = scoped("issuer")
    redeem_key = scoped("redeemer")
    payload = {"version": 1, "challenge": secrets.token_urlsafe(32)}
    machine = {"policy_id": pair_id, "ttl": 120, "style": "machine", "payload": payload}
    api(admin, "links", bearer(issue_key), human, expect=INVALID)
    api(admin, "links", bearer(redeem_key), machine, expect=(403,))
    for invalid in (
        {"style": "human"}, {"ttl": 181}, {"payload": {}},
        {"payload": {**payload, "challenge": "short"}},
        {"payload": {**payload, "challenge": 42}},
        {"payload": {**payload, "version": 2}},
        {"payload": {**payload, "invitation": "unexpected"}},
    ):
        api(admin, "links", bearer(issue_key), {**machine, **invalid}, expect=INVALID)
    pair = cli(admin, issue_key, "links", "create", "--policy-id", pair_id, "--ttl", "120",
               "--style", "machine", "--payload", "@-", stdin=json.dumps(payload))
    code = urlsplit(pair["url"]).path[1:]
    assert re.fullmatch(r"[a-zA-Z0-9_-]{22}", code)
    assert pair["url"] == origin(public) + "/" + code
    request(public, "/" + code, method="HEAD")
    for listener in (other_public, public):
        _, headers, page = request(listener, "/" + code)
        assert "no-store" in headers.get("Cache-Control", "")
        assert payload["challenge"].encode() not in page
        assert ("shopme://pair?code=" + code).encode() in page
    listed = next(row for row in api(other, "links", browser) if row["id"] == pair["id"])
    assert listed["url"] is None and listed["destination"] is None and listed["redeemed_at"] is None
    assert code not in json.dumps(listed) and payload["challenge"] not in json.dumps(listed)
    for wrong in (manager, bearer(issue_key)):
        api(admin, "redeem", wrong, {"code": code}, expect=(403,))
    print("Payload schema, scoped credentials, camera handoff and non-consuming GET/HEAD passed")

    race = threading.Barrier(2, timeout=5)

    def redeem(listener):
        race.wait()
        return request(listener, "/api/redeem", method="POST", body={"code": code},
                       headers=bearer(redeem_key), expect=(200, 404, 409, 410))

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(redeem, (admin, other)))
    winners = [json.loads(data) for status, _, data in results if status == 200]
    assert winners == [{"policy_id": pair_id, "payload": payload}]
    api(admin, "redeem", bearer(redeem_key), {"code": code}, expect=(404, 409, 410))
    request(other_public, "/" + code, expect=GONE)
    again = api(other, "links", bearer(issue_key), machine)
    second_code = urlsplit(again["url"]).path[1:]
    assert cli(admin, redeem_key, "links", "redeem", "--code", "@-", stdin=second_code)["payload"] == payload
    cancelled = api(admin, "links", bearer(issue_key), machine)
    cancelled_path = urlsplit(cancelled["url"]).path
    cli(other, key, "links", "revoke", cancelled["id"])
    request(public, cancelled_path, expect=GONE)
    api(admin, "redeem", bearer(redeem_key), {"code": cancelled_path[1:]}, expect=GONE)
    print("Cancelled Shopme pairing is unavailable on both listeners")
    outstanding = api(other, "links", bearer(issue_key), machine)
    api(admin, "policies/" + pair_id, manager, {**pairing, "max_ttl": 120}, method="PUT")
    request(other_public, urlsplit(outstanding["url"]).path, expect=GONE)
    print("Exactly one of two replicas redeemed the code. CLI redemption and policy invalidation passed")

    history = cli(other, key, "audit", "list")
    assert history and all({"actor", "action", "target", "created_at"} <= row.keys() for row in history)
    assert len({row["actor"] for row in history}) > 1
    serialized = json.dumps(history)
    for sensitive in (key, issue_key, redeem_key, code, payload["challenge"], destination):
        assert sensitive not in serialized
    api(admin, "tokens/" + agent["id"], browser, method="DELETE", expect=(204,))
    api(other, "me", manager, expect=(401, 403))
    request(admin, "/auth/logout", method="POST", headers=browser, expect=(204,))
    api(other, "me", browser, expect=(401,))
    print("Audit metadata, agent revocation and shared logout passed")


def main():
    if not __debug__:
        raise SystemExit("Run without -O so assertions are enabled")
    check_database()
    admin, public, other, other_public = ports()
    shared = (origin(admin), origin(public))
    with replica(admin, public, *shared), replica(other, other_public, *shared):
        smoke(admin, public, other, other_public)


if __name__ == "__main__":
    main()
