import { open, readFile, unlink } from "node:fs/promises";

declare const SCHNIPS_VERSION: string | undefined;
class UsageError extends Error {}
class RequestError extends Error {}

type Flag = {
  help: string;
  type?: "number" | "json" | "file" | "secret" | "output";
  required?: boolean;
};
type Command = {
  help: string;
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  flags?: Record<string, Flag>;
};
const page = { offset: { help: "Skip this many records", type: "number" } } as const;
const windowFlags = { days: { help: "Days of history, 1–90 (default 30)", type: "number" } } as const;
const policy = {
  name: { help: "Policy name", required: true },
  kind: { help: "redirect or payload", required: true },
  max_ttl: { help: "Maximum lifetime in seconds (60–31536000)", type: "number", required: true },
  host: { help: "Exact DNS host for redirects" },
  pattern: { help: "Full URL regex for redirects" },
  schema: { help: "JSON Schema for payloads", type: "json" },
  app_uri: { help: "App handoff URI for payloads, e.g. shopme://pair" },
} as const;
const commands: Record<string, Command> = {
  "account show": { help: "Show the current identity and role", method: "GET", path: "me" },
  "policies list": { help: "List destination and pairing policies", method: "GET", path: "policies", flags: page },
  "policies create": { help: "Register a redirect or payload policy", method: "POST", path: "policies", flags: policy },
  "policies replace": {
    help: "Replace a policy and invalidate all its outstanding links",
    method: "PUT", path: "policies/:id", flags: policy,
  },
  "tokens list": { help: "List token metadata", method: "GET", path: "tokens", flags: page },
  "tokens create": {
    help: "Create a scoped token and save its secret in a new private file",
    method: "POST", path: "tokens",
    flags: {
      name: { help: "Token name", required: true },
      role: { help: "issuer or redeemer (agent credentials require SSO)", required: true },
      policy_id: { help: "Policy UUID", required: true },
      token_out: { help: "New file for the bearer token (mode 0600)", type: "output", required: true },
    },
  },
  "tokens revoke": { help: "Revoke a scoped token and its issued links", method: "DELETE", path: "tokens/:id" },
  "links list": { help: "List recent links without pairing codes", method: "GET", path: "links", flags: page },
  "links create": {
    help: "Issue a link. Pairing URLs are sensitive. Pipe stdout to a trusted consumer.",
    method: "POST", path: "links",
    flags: {
      policy_id: { help: "Policy UUID", required: true },
      style: { help: "human or machine", required: true },
      ttl: { help: "Lifetime in seconds", type: "number", required: true },
      destination: { help: "Approved HTTPS destination" },
      payload: { help: "JSON from @file or @- (machine only)", type: "file" },
      alias: { help: "Custom human code" },
      label: { help: "Non-sensitive label (up to 80 characters)" },
    },
  },
  "links revoke": { help: "Invalidate a link by UUID", method: "DELETE", path: "links/:id" },
  "links redeem": {
    help: "Consume a pairing code once with a redeemer token. Output contains the payload.",
    method: "POST", path: "redeem",
    flags: { code: { help: "Bare code from @file or @-", type: "secret", required: true } },
  },
  "audit list": { help: "See who changed what and when", method: "GET", path: "audit", flags: page },
  "analytics list": { help: "Daily event counts by policy", method: "GET", path: "analytics", flags: windowFlags },
  "analytics export": { help: "Export daily event counts as CSV", method: "GET", path: "analytics.csv", flags: windowFlags },
};

const flagName = (key: string) => "--" + key.replaceAll("_", "-");
function usage(name: string, cmd: Command): string {
  const id = cmd.path.endsWith("/:id") ? " <id>" : "";
  const args = Object.entries(cmd.flags ?? {}).map(([key, spec]) => {
    const field = flagName(key) + " <value>";
    return spec.required ? field : "[" + field + "]";
  });
  return ["schnips " + name + id, ...args].join(" ");
}

function help(noun?: string, name?: string): string {
  if (name) {
    const cmd = commands[name]!;
    return [
      cmd.help, "", usage(name, cmd), "",
      ...Object.entries(cmd.flags ?? {}).map(([key, spec]) =>
        "  " + flagName(key).padEnd(16) + spec.help + (spec.required ? " (required)" : "")),
    ].join("\n");
  }
  const lines = Object.entries(commands)
    .filter(([key]) => !noun || key.startsWith(noun + " "))
    .map(([key, spec]) => "  " + key.padEnd(20) + spec.help);
  if (!lines.length) throw new UsageError("Unknown command. Run schnips --help.");
  return [`schnips <noun> <verb> [arguments] [--flags]

Use --help after a command to see its flags. Read a value from @file or @-
for standard input. @@ escapes a leading @. Results are JSON on stdout,
except analytics export (CSV). Errors go to stderr (1 failure, 2 usage).

SCHNIPS_URL          HTTPS origin (default https://schnips.quickme.at)
SCHNIPS_TOKEN_FILE   Private file containing the token, or set SCHNIPS_TOKEN
`, ...lines].join("\n");
}

type Io = {
  env: Record<string, string | undefined>;
  fetch: (url: URL, init: RequestInit) => Promise<Response>;
  stdin: () => Promise<string>;
  out: (text: string) => void;
  err: (text: string) => void;
};

async function readValue(raw: string, flag: Flag, name: string, io: Io): Promise<unknown> {
  const fromFile = raw.startsWith("@") && !raw.startsWith("@@");
  if ((flag.type === "file" || flag.type === "secret") && !fromFile) {
    throw new UsageError(name + " requires @file or @- to keep secrets out of process arguments");
  }
  let text = raw;
  if (fromFile) {
    try {
      text = (raw === "@-" ? await io.stdin() : await readFile(raw.slice(1), "utf8")).replace(/\r?\n$/, "");
    } catch { throw new UsageError("Cannot read input for " + name); }
  } else if (raw.startsWith("@@")) text = raw.slice(1);
  if (!text) throw new UsageError("Empty value for " + name);
  if (flag.type === "number") {
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
      throw new UsageError(name + " requires a non-negative integer");
    }
    return Number(text);
  }
  if (flag.type === "json" || flag.type === "file") {
    try { return JSON.parse(text); } catch { throw new UsageError(name + " requires valid JSON"); }
  }
  return text;
}

async function parse(cmd: Command, args: string[], io: Io) {
  let path = cmd.path;
  if (path.endsWith("/:id")) {
    const id = args.shift();
    if (!id || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) {
      throw new UsageError("Expected a UUID");
    }
    path = path.replace(":id", id);
  }
  const flags = new Map(Object.entries(cmd.flags ?? {}).map(([key, spec]) => [flagName(key), { key, spec }]));
  const input: Record<string, unknown> = {};
  let tokenOut: string | undefined;
  let stdinUsed = false;
  while (args.length) {
    const arg = args.shift()!;
    const split = arg.indexOf("=");
    const name = split === -1 ? arg : arg.slice(0, split);
    const field = flags.get(name);
    if (!field) throw new UsageError("Unknown or duplicate argument");
    flags.delete(name);
    const raw = split === -1 ? args.shift() : arg.slice(split + 1);
    if (!raw || (split === -1 && raw.startsWith("--"))) throw new UsageError(name + " requires a value");
    if (field.spec.type === "output") {
      if (raw === "-") throw new UsageError("--token-out requires a new file path");
      tokenOut = raw;
      continue;
    }
    if (raw === "@-" && stdinUsed) throw new UsageError("Standard input can only be used once");
    stdinUsed ||= raw === "@-";
    input[field.key] = await readValue(raw, field.spec, name, io);
  }
  for (const [name, field] of flags) {
    if (field.spec.required) throw new UsageError("Missing " + name);
  }
  if (cmd.flags === policy) {
    if (input.kind !== "redirect" && input.kind !== "payload") throw new UsageError("Invalid policy kind");
    input.single_use = input.kind === "payload";
    const [required, forbidden] = input.single_use ? [["schema", "app_uri"], ["host", "pattern"]] : [["host", "pattern"], ["schema", "app_uri"]];
    for (const key of required!) if (!input[key]) throw new UsageError("Missing " + flagName(key));
    for (const key of forbidden!) if (key in input) throw new UsageError("Unexpected " + flagName(key));
  }
  if (tokenOut && input.role !== "issuer" && input.role !== "redeemer") {
    throw new UsageError("Use issuer or redeemer. Agent tokens require SSO in the dashboard.");
  }
  if (cmd.path === "links" && cmd.method === "POST") {
    if (("destination" in input) === ("payload" in input)) throw new UsageError("Supply exactly one of --destination and --payload");
    if ("payload" in input && input.style !== "machine") throw new UsageError("Payload links require --style machine");
    if ("alias" in input && input.style !== "human") throw new UsageError("Aliases require --style human");
  }
  return { path, input, tokenOut };
}

function serviceOrigin(env: Io["env"]): URL {
  const hint = "SCHNIPS_URL must be an HTTPS origin (HTTP allowed for localhost)";
  let base: URL;
  try { base = new URL(env.SCHNIPS_URL ?? "https://schnips.quickme.at"); }
  catch { throw new UsageError(hint); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if ((base.protocol !== "https:" && !(base.protocol === "http:" && local))
    || base.username || base.password || base.pathname !== "/" || base.search || base.hash) {
    throw new UsageError(hint);
  }
  return base;
}

async function credential(env: Io["env"]): Promise<string> {
  const path = env.SCHNIPS_TOKEN_FILE;
  let value = env.SCHNIPS_TOKEN;
  if (value && path) throw new UsageError("Set only one of SCHNIPS_TOKEN and SCHNIPS_TOKEN_FILE");
  if (path) {
    try { value = await readFile(path, "utf8"); }
    catch { throw new UsageError("Cannot read SCHNIPS_TOKEN_FILE"); }
  }
  if (!value?.trim()) throw new UsageError("Set SCHNIPS_TOKEN_FILE or SCHNIPS_TOKEN");
  const token = value.trim();
  if (!/^[!-~]+$/.test(token)) throw new UsageError("Invalid token format");
  return token;
}

// Never echo response bodies, network exceptions, URLs or request headers on failure.
const hints: Record<number, string> = {
  400: "Check request fields and policy limits",
  401: "Check the token, which may have expired or been revoked",
  403: "Check token role and policy",
  404: "Record or code unavailable",
  409: "Record conflict",
  410: "Code expired, revoked or already redeemed",
  422: "Check the schema, request fields and policy limits",
  429: "Too many requests",
  503: "Service unavailable",
};

async function execute(cmd: Command, args: string[], io: Io) {
  const { path, input, tokenOut } = await parse(cmd, args, io);
  const url = new URL("/api/" + path, serviceOrigin(io.env));
  const headers: Record<string, string> = { Authorization: "Bearer " + await credential(io.env) };
  const method = cmd.method;
  let body: string | undefined;
  if (method === "GET") {
    for (const [key, value] of Object.entries(input)) url.searchParams.set(key, String(value));
  } else if (method !== "DELETE") {
    body = JSON.stringify(input);
    headers["Content-Type"] = "application/json";
  }
  // Reserve the destination before minting the credential. Never overwrite another token.
  const file = tokenOut ? await open(tokenOut, "wx", 0o600).catch(() => {
    throw new UsageError("--token-out must name a new file in a writable directory");
  }) : undefined;
  let saved = false;
  try {
    const response = await io.fetch(url, { method, headers, body, redirect: "error", signal: AbortSignal.timeout(30000) });
    if (!response.ok) {
      throw new RequestError("HTTP " + response.status + " — " + (hints[response.status] ?? "Request failed"));
    }
    if (path === "analytics.csv") {
      io.out(await response.text());
      return;
    }
    const result = response.status === 204 ? { ok: true } : await response.json() as Record<string, unknown>;
    if (file) {
      if (typeof result.secret !== "string" || !result.secret) {
        throw new RequestError("Missing new token secret. Check tokens list and revoke the unused token.");
      }
      try {
        await file.writeFile(result.secret + "\n");
        await file.sync();
      } catch {
        throw new RequestError("Token created but could not be saved. Revoke it using tokens list and tokens revoke.");
      }
      saved = true;
      delete result.secret;
    }
    io.out(JSON.stringify(result, null, 2) + "\n");
  } finally {
    await file?.close();
    if (tokenOut && !saved) await unlink(tokenOut).catch(() => {});
  }
}

export async function main(args: string[], io: Io): Promise<number> {
  try {
    const [noun, verb, ...rest] = args.filter(arg => arg !== "--help" && arg !== "-h");
    if (noun === "--version") {
      io.out((typeof SCHNIPS_VERSION === "string" ? SCHNIPS_VERSION : "dev") + "\n");
    } else if (!noun || noun === "help" || !verb) {
      io.out(help(noun === "help" ? undefined : noun) + "\n");
    } else {
      const name = noun + " " + verb;
      const cmd = commands[name];
      if (!cmd) throw new UsageError("Unknown command. Run schnips --help.");
      if (args.includes("--help") || args.includes("-h")) io.out(help(noun, name) + "\n");
      else await execute(cmd, rest, io);
    }
    return 0;
  } catch (error) {
    const message = error instanceof UsageError || error instanceof RequestError
      ? error.message : "Request failed. Check connectivity and the dashboard before retrying any changes.";
    io.err("schnips: " + message + "\n");
    return error instanceof UsageError ? 2 : 1;
  }
}

if (import.meta.main) {
  void main(process.argv.slice(2), {
    env: process.env, fetch,
    stdin: () => Bun.stdin.text(),
    out: text => process.stdout.write(text),
    err: text => process.stderr.write(text),
  }).then(code => { process.exitCode = code; });
}
