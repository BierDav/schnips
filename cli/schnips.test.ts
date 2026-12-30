import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./schnips";

const id = "13ed3900-dd3a-40c1-bc1a-21904cee0ab2";
const agent = { SCHNIPS_URL: "https://schnips.example.org", SCHNIPS_TOKEN: "test-token" };

async function run(
  args: string[],
  response: Response | Error = Response.json([]),
  env: Record<string, string | undefined> = agent,
  stdin = "",
) {
  let out = "", err = "";
  const requests: Request[] = [];
  const status = await main(args, {
    env,
    stdin: async () => stdin,
    fetch: async (url, init) => {
      requests.push(new Request(url, init));
      if (response instanceof Error) throw response;
      return response;
    },
    out: text => { out += text; },
    err: text => { err += text; },
  });
  return { status, out, err, requests, request: requests[0]! };
}

test("help is available offline and describes sensitive inputs", async () => {
  const result = await run(["links", "redeem", "--help"], undefined, {});
  expect(result.status).toBe(0);
  expect(result.out).toContain("@-");
  expect(result.requests).toHaveLength(0);
});

test("GETs select the dashboard host, use bearer auth and never follow redirects", async () => {
  for (const [command, path] of [["account show", "me"], ["tokens list", "tokens"],
    ["links list", "links"], ["policies list", "policies"], ["audit list --offset 100", "audit?offset=100"],
    ["analytics list --days=90", "analytics?days=90"]] as const) {
    const { request, status } = await run(command.split(" "));
    expect(status).toBe(0);
    expect(request.url).toBe("https://schnips.example.org/api/" + path);
    expect(request.headers.get("authorization")).toBe("Bearer test-token");
    expect(request.method).toBe("GET");
    expect(request.redirect).toBe("error");
  }
});

test("credential and origin checks run before making requests", async () => {
  for (const env of [{}, { SCHNIPS_TOKEN: "test-token" }, { ...agent, SCHNIPS_TOKEN_FILE: "also-set" },
    { ...agent, SCHNIPS_TOKEN: "line\nbreak" }, ...["invalid", "http://example.org", "https://user@example.org", "https://example.org/api"]
      .map(SCHNIPS_URL => ({ ...agent, SCHNIPS_URL }))]) {
    const result = await run(["account", "show"], undefined, env);
    expect(result.status).toBe(2);
    expect(result.requests).toHaveLength(0);
  }
  const { request } = await run(["account", "show"], undefined, { ...agent, SCHNIPS_URL: "http://localhost:3000" });
  expect(request.url).toBe("http://localhost:3000/api/me");
});

test("create and replace send typed policy fields", async () => {
  const pattern = "^https://docs[.]example[.]org/.*$";
  const created = await run(["policies", "create", "--kind", "redirect", "--name", "Docs",
    "--host", "docs.example.org", "--pattern", pattern, "--max-ttl", "3600"]);
  expect(created.request.method).toBe("POST");
  expect(await created.request.json()).toEqual({
    kind: "redirect", name: "Docs", host: "docs.example.org", pattern, max_ttl: 3600, single_use: false,
  });
  const changed = await run(["policies", "replace", id, "--kind", "payload", "--name", "Pairing",
    "--app-uri", "shopme://pair", "--schema", "@-", "--max-ttl=180"], undefined, agent, '{"type":"object"}');
  expect(changed.request.method).toBe("PUT");
  expect(changed.request.url).toEndWith("/api/policies/" + id);
  expect(await changed.request.json()).toEqual({
    kind: "payload", name: "Pairing", app_uri: "shopme://pair", schema: { type: "object" }, max_ttl: 180, single_use: true,
  });
});

test("token secret goes exclusively to a new private file, reused for subsequent requests", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schnips-"));
  const file = join(dir, "token");
  const args = ["tokens", "create", "--name", "Service", "--role", "issuer", "--policy-id", id, "--token-out", file];
  try {
    const failure = await run(args, new Response("denied", { status: 403 }));
    expect(failure.status).toBe(1);
    const created = await run(args, Response.json({ id, secret: "issued-token" }));
    expect(created.status).toBe(0);
    expect(await created.request.json()).toEqual({ name: "Service", role: "issuer", policy_id: id });
    expect(JSON.parse(created.out)).toEqual({ id });
    expect(created.err).toBe("");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const duplicate = await run(args);
    expect(duplicate.status).toBe(2);
    expect(duplicate.requests).toHaveLength(0);
    expect(await readFile(file, "utf8")).toBe("issued-token\n");
    const { request } = await run(["account", "show"], undefined, { SCHNIPS_URL: agent.SCHNIPS_URL, SCHNIPS_TOKEN_FILE: file });
    expect(request.headers.get("authorization")).toBe("Bearer issued-token");
  } finally { await rm(dir, { recursive: true }); }
});

const issue = ["links", "create", "--policy-id", id, "--ttl", "120", "--style"];
test("issue human and machine links and explicitly redeem with stdin", async () => {
  const human = await run([...issue, "human", "--alias", "docs", "--destination", "https://example.org"]);
  expect(await human.request.json()).toEqual({ policy_id: id, ttl: 120, style: "human", alias: "docs", destination: "https://example.org" });
  const machine = await run([...issue, "machine", "--payload", "@-"], undefined, agent, '{"example":42}');
  expect(await machine.request.json()).toEqual({ policy_id: id, ttl: 120, style: "machine", payload: { example: 42 } });
  const redeem = await run(["links", "redeem", "--code", "@-"], undefined, agent, "abc123\n");
  expect(redeem.request.method).toBe("POST");
  expect(redeem.request.url).toEndWith("/api/redeem");
  expect(await redeem.request.json()).toEqual({ code: "abc123" });
});

test("invalid inputs do not reach the service or leak to stderr", async () => {
  for (const args of [
    [...issue, "machine", "--payload", "private"],
    [...issue, "human", "--payload", "@-"],
    ["links", "redeem", "--code", "private"],
    ["analytics", "list", "--days", "1.5"],
    ["tokens", "revoke", "../../private"],
    ["links", "list", "--offset", "0", "--offset", "1"],
    ["links", "list", "--private"],
  ]) {
    const result = await run(args, undefined, agent, "{}");
    expect(result.status).toBe(2);
    expect(result.requests).toHaveLength(0);
    expect(result.err).not.toContain("private");
  }
});

test("error logs never include credentials, transport details or response bodies", async () => {
  for (const response of [new Error("test-token"), Response.json({ error: "test-token" }, { status: 401 })]) {
    const result = await run(["tokens", "list"], response);
    expect(result.status).toBe(1);
    expect(result.err).not.toContain("test-token");
    expect(result.out).toBe("");
    expect(result.requests).toHaveLength(1);
  }
});

test("revocations handle empty responses", async () => {
  for (const noun of ["tokens", "links"]) {
    const result = await run([noun, "revoke", id], new Response(null, { status: 204 }));
    expect(result.request.method).toBe("DELETE");
    expect(result.request.url).toEndWith("/api/" + noun + "/" + id);
    expect(JSON.parse(result.out)).toEqual({ ok: true });
  }
});

test("CSV export preserves the original rows", async () => {
  const csv = "day,event,count\r\n2026-01-02,opened,1\r\n";
  const result = await run(["analytics", "export", "--days", "7"], new Response(csv));
  expect(result.request.url).toEndWith("/api/analytics.csv?days=7");
  expect(result.out).toBe(csv);
});
