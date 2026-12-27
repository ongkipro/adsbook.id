// T-61 (PR-37): the store host's own OAuth server for MCP clients.
import assert from "node:assert/strict";
import test from "node:test";

import { handleAuthorize } from "./consent.ts";
import { readMcpSettings } from "./grants.ts";
import { authorizationServerMetadata, exchangeToken, protectedResourceMetadata, registerClient, revokeToken, verifyAccessToken } from "./oauth.ts";
import { handleMcpRequest } from "./server.ts";
import { connect, hostOf, localsFor, mcpTenant, NOW, REDIRECT, VERIFIER } from "./testing.ts";

const A = hostOf("toko-a");

test("metadata names this host as issuer and resource, PKCE S256 and public clients only", () => {
  const resource = protectedResourceMetadata(A);
  assert.equal(resource.resource, `${A}/api/mcp`);
  assert.deepEqual(resource.authorization_servers, [A]);
  assert.deepEqual(resource.bearer_methods_supported, ["header"]);
  const server = authorizationServerMetadata(A);
  assert.equal(server.issuer, A);
  assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(server.token_endpoint_auth_methods_supported, ["none"]);
});

test("unauthenticated /api/mcp answers 401 pointing at the resource metadata", async () => {
  const db = mcpTenant("toko-a");
  const response = await handleMcpRequest({ locals: localsFor(db, "toko-a"), db, request: new Request(`${A}/api/mcp`, { method: "POST", body: "{}" }), nowMs: NOW });
  assert.equal(response.status, 401);
  assert.match(response.headers.get("www-authenticate") ?? "", /^Bearer resource_metadata="https:\/\/toko-a\.adsbook\.test\/\.well-known\/oauth-protected-resource\/api\/mcp"$/);
});

test("registration takes https or loopback redirect URIs only, public clients only", async () => {
  const db = mcpTenant("toko-a");
  for (const redirect_uris of [["http://evil.example/cb"], ["javascript:alert(1)"], [], ["https://ok.example/cb#frag"]]) {
    const response = await registerClient(db, { client_name: "x", redirect_uris }, NOW);
    assert.equal(response.status, 400, JSON.stringify(redirect_uris));
  }
  assert.equal((await registerClient(db, { redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_basic" }, NOW)).status, 400);
  const ok = await registerClient(db, { client_name: "Codex", redirect_uris: [REDIRECT, "https://app.example/cb"] }, NOW);
  assert.equal(ok.status, 201);
  const body = (await ok.json()) as Record<string, unknown>;
  assert.match(String(body.client_id), /^mcpc_/);
  assert.equal(body.token_endpoint_auth_method, "none");
});

async function authorize(db: ReturnType<typeof mcpTenant>, query: Record<string, string>, init: { method?: string; session?: boolean; headers?: Record<string, string>; body?: URLSearchParams } = {}): Promise<any> {
  const url = new URL(`${A}/oauth/authorize`);
  if (!init.body) for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return handleAuthorize({
    db,
    request: new Request(url, { method: init.method ?? "GET", headers: init.headers, body: init.body }),
    session: init.session === false ? null : { username: "owner@toko-a.test", role: "owner", mustChangePassword: false },
    settings: await readMcpSettings(db),
    storeName: "Toko A",
    nowMs: NOW,
  });
}

test("authorize: PKCE S256 required, redirect URI must match, consent needs a session", async () => {
  const db = mcpTenant("toko-a");
  const { client_id } = (await (await registerClient(db, { client_name: "Claude Code", redirect_uris: [REDIRECT] }, NOW)).json()) as { client_id: string };
  const base = { response_type: "code", client_id, redirect_uri: REDIRECT, state: "s", code_challenge: "a".repeat(43), code_challenge_method: "S256" };

  const noPkce = await authorize(db, { ...base, code_challenge_method: "plain" });
  assert.equal(noPkce.status, 302);
  assert.match(noPkce.headers.get("location") ?? "", /error=invalid_request/);
  noPkce.headers.set("x-content-type-options", "nosniff"); // the middleware adds headers: must not throw

  const badScope = await authorize(db, { ...base, scope: "mcp:read mcp:nope" });
  assert.equal(badScope.status, 302);
  assert.match(badScope.headers.get("location") ?? "", /error=invalid_scope/);

  const wrongRedirect = await authorize(db, { ...base, redirect_uri: "http://127.0.0.1:1/other" });
  assert.equal(wrongRedirect.status, 400, "an unregistered redirect is shown, never followed");

  const anonymous = await authorize(db, base, { session: false });
  assert.equal(anonymous.status, 401);
  assert.match(await anonymous.text(), /Masuk ke toko dulu/);

  const view = await authorize(db, base);
  assert.ok(!(view instanceof Response));
  assert.equal(view.clientName, "Claude Code");
  assert.deepEqual(view.options.map((option: { permission: string }) => option.permission), ["mcp:read", "mcp:landing:write", "mcp:tracking:write"], "publish is not offered while the store does not offer it");
  assert.equal(view.options[0]!.locked, true, "mcp:read is always granted");
});

test("authorize: a loopback redirect may come back on another port (RFC 8252 §7.3)", async () => {
  const db = mcpTenant("toko-a");
  for (const host of ["127.0.0.1", "[::1]", "localhost"]) {
    const { client_id } = (await (await registerClient(db, { client_name: "c", redirect_uris: [`http://${host}:5001/callback`] }, NOW)).json()) as { client_id: string };
    const view = await authorize(db, { response_type: "code", client_id, redirect_uri: `http://${host}:5002/callback`, code_challenge: "a".repeat(43), code_challenge_method: "S256" });
    assert.ok(!(view instanceof Response), `${host}: the consent view, not the 400 page`);
    assert.equal(view.redirectHost, `${host}:5002`);
  }
});

test("authorize: only the port of a loopback redirect may differ", async () => {
  const db = mcpTenant("toko-a");
  const redirect_uris = ["http://127.0.0.1:5001/callback?app=1", "https://app.example:5001/callback", "https://127.0.0.1:5001/secure"];
  const { client_id } = (await (await registerClient(db, { client_name: "c", redirect_uris }, NOW)).json()) as { client_id: string };
  for (const redirect_uri of [
    "http://127.0.0.1:5002/other?app=1",
    "http://127.0.0.1:5002/callback?app=2",
    "http://127.0.0.1:5002/callback",
    "http://localhost:5002/callback?app=1",
    "http://127.0.0.1.example.com:5002/callback?app=1",
    "http://user:pass@127.0.0.1:5002/callback?app=1",
    "http://@127.0.0.1:5002/callback?app=1",
    "http://127.0.0.1:5002/callback?app=1#frag",
    "http://127.0.0.1:5002/callback?app=1#",
    "https://app.example:5002/callback",
    "https://127.0.0.1:5002/callback?app=1",
    "http://127.0.0.1:5002/secure",
    "http://127.0.0.1:65536/callback?app=1",
  ]) {
    const refused = await authorize(db, { response_type: "code", client_id, redirect_uri, code_challenge: "a".repeat(43), code_challenge_method: "S256" });
    assert.equal(refused.status, 400, redirect_uri);
    assert.equal(refused.headers.get("location"), null, redirect_uri);
    assert.doesNotMatch(await refused.text(), /http-equiv="refresh"/, redirect_uri);
  }
  const query = { response_type: "code", client_id, code_challenge: "a".repeat(43), code_challenge_method: "S256" };
  assert.ok(!((await authorize(db, { ...query, redirect_uri: redirect_uris[1]! })) instanceof Response), "an exact https match still passes");
  for (const stored of ["null", "{}", '"http://127.0.0.1:5001/callback"', "[null, 5]"]) {
    db.sqlite.prepare("UPDATE mcp_clients SET redirect_uris = ? WHERE id = ?").run(stored, client_id);
    assert.equal((await authorize(db, { ...query, redirect_uri: "http://127.0.0.1:5002/callback" })).status, 400, `corrupt row ${stored}`);
  }
});

test("a code for a changed loopback port is redeemed only with that port", async () => {
  const db = mcpTenant("toko-a");
  const { client_id } = (await (await registerClient(db, { client_name: "c", redirect_uris: ["http://127.0.0.1:5001/callback"] }, NOW)).json()) as { client_id: string };
  const challenge = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER))))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const redirect_uri = "http://127.0.0.1:5002/callback";
  const redeem = async (tokenRedirect: string) => {
    const body = new URLSearchParams({ response_type: "code", client_id, redirect_uri, code_challenge: challenge, code_challenge_method: "S256", decision: "approve", permission: "mcp:read" });
    const consent = await authorize(db, {}, { method: "POST", body, headers: { origin: A, "sec-fetch-site": "same-origin" } });
    const target = new URL(/url=([^"]+)"/.exec(await consent.text())![1]!.replace(/&amp;/g, "&"));
    assert.equal(target.origin + target.pathname, redirect_uri);
    return exchangeToken(db, new URLSearchParams({ grant_type: "authorization_code", code: target.searchParams.get("code")!, redirect_uri: tokenRedirect, client_id, code_verifier: VERIFIER }), A, NOW);
  };
  assert.equal((await redeem("http://127.0.0.1:5001/callback")).status, 400, "the registered port is not the authorized one");
  assert.equal((await redeem(redirect_uri)).status, 200);
});

test("authorize: the consent POST must come from this origin (IAM-5)", async () => {
  const db = mcpTenant("toko-a");
  const { client_id } = (await (await registerClient(db, { client_name: "c", redirect_uris: [REDIRECT] }, NOW)).json()) as { client_id: string };
  const body = new URLSearchParams({ response_type: "code", client_id, redirect_uri: REDIRECT, code_challenge: "a".repeat(43), code_challenge_method: "S256", decision: "approve" });
  const forged = await authorize(db, {}, { method: "POST", body, headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" } });
  assert.equal(forged.status, 403);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM mcp_grants").get()?.n, 0);
});

test("MCP switch off: no consent page and no registration", async () => {
  const db = mcpTenant("toko-a");
  db.sqlite.exec("UPDATE stores SET mcp_enabled = 0");
  assert.equal((await authorize(db, {})).status, 403);
});

test("a code is redeemed once, with the right verifier, client and redirect", async () => {
  const db = mcpTenant("toko-a");
  // connect() redeems one code; replay it by hand.
  const registered = (await (await registerClient(db, { client_name: "c", redirect_uris: [REDIRECT] }, NOW)).json()) as { client_id: string };
  const challenge = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER))))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const body = new URLSearchParams({ response_type: "code", client_id: registered.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", decision: "approve", permission: "mcp:read" });
  const consent = await authorize(db, {}, { method: "POST", body, headers: { origin: A, "sec-fetch-site": "same-origin" } });
  const target = /url=([^"]+)"/.exec(await consent.text())![1]!.replace(/&amp;/g, "&");
  const code = new URL(target).searchParams.get("code")!;
  assert.equal(new URL(target).searchParams.get("iss"), A);
  const exchange = (verifier: string, clientId = registered.client_id) =>
    exchangeToken(db, new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier }), A, NOW);

  // Concurrent redemption: exactly one wins (T-60 found the library let two through).
  const [first, second] = await Promise.all([exchange(VERIFIER), exchange(VERIFIER)]);
  assert.deepEqual([first.status, second.status].sort(), [200, 400]);
  assert.equal((await exchange(VERIFIER)).status, 400);

  // A wrong verifier burns the code too: start again with a fresh one.
  const again = await authorize(db, {}, { method: "POST", body, headers: { origin: A, "sec-fetch-site": "same-origin" } });
  const code2 = new URL(/url=([^"]+)"/.exec(await again.text())![1]!.replace(/&amp;/g, "&")).searchParams.get("code")!;
  const wrong = await exchangeToken(db, new URLSearchParams({ grant_type: "authorization_code", code: code2, redirect_uri: REDIRECT, client_id: registered.client_id, code_verifier: "w".repeat(43) }), A, NOW);
  assert.equal(wrong.status, 400);
});

test("tokens: header only, bound to the host, expire, refresh rotates, reuse ends the session", async () => {
  const db = mcpTenant("toko-a");
  const { access, refresh, clientId } = await connect(db, "toko-a", "owner@toko-a.test", "owner", ["mcp:read"]);
  const req = (headers: Record<string, string>, url = `${A}/api/mcp`) => new Request(url, { method: "POST", headers });

  assert.ok(await verifyAccessToken(db, req({ authorization: `Bearer ${access}` }), A, NOW));
  assert.equal(await verifyAccessToken(db, req({}, `${A}/api/mcp?access_token=${access}`), A, NOW), null, "query token refused");
  assert.equal(await verifyAccessToken(db, req({ authorization: `Bearer ${access}` }, `${A}/api/mcp?access_token=x`), A, NOW), null);
  assert.equal(await verifyAccessToken(db, req({ authorization: `Bearer ${access}` }), "https://toko-a.example.com", NOW), null, "the store's other host is another resource");
  assert.equal(await verifyAccessToken(db, req({ authorization: `Bearer ${access}` }), A, NOW + 61 * 60 * 1000), null, "expired after an hour");

  const refreshOnce = () => exchangeToken(db, new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId }), A, NOW + 1000);
  const rotated = await refreshOnce();
  assert.equal(rotated.status, 200);
  const next = (await rotated.json()) as { access_token: string; refresh_token: string };
  assert.notEqual(next.refresh_token, refresh);
  assert.ok(await verifyAccessToken(db, req({ authorization: `Bearer ${next.access_token}` }), A, NOW + 2000));

  // The old refresh token again: someone has a copy, so every token of the grant dies.
  assert.equal((await refreshOnce()).status, 400);
  assert.equal(await verifyAccessToken(db, req({ authorization: `Bearer ${next.access_token}` }), A, NOW + 3000), null);
});

test("a token from store A is unknown on store B", async () => {
  const a = mcpTenant("toko-a");
  const b = mcpTenant("toko-b");
  const { access } = await connect(a, "toko-a", "owner@toko-a.test", "owner", ["mcp:read"]);
  const request = new Request(`${hostOf("toko-b")}/api/mcp`, { method: "POST", headers: { authorization: `Bearer ${access}` } });
  assert.equal(await verifyAccessToken(b, request, hostOf("toko-b"), NOW), null);
  const response = await handleMcpRequest({ locals: localsFor(b, "toko-b"), db: b, request, nowMs: NOW });
  assert.equal(response.status, 401);
});

test("revocation endpoint: a refresh token ends the client's session", async () => {
  const db = mcpTenant("toko-a");
  const { access, refresh } = await connect(db, "toko-a", "owner@toko-a.test", "owner", ["mcp:read"]);
  assert.equal((await revokeToken(db, new URLSearchParams({ token: refresh }))).status, 200);
  const request = new Request(`${A}/api/mcp`, { method: "POST", headers: { authorization: `Bearer ${access}` } });
  assert.equal(await verifyAccessToken(db, request, A, NOW), null);
  assert.equal((await revokeToken(db, new URLSearchParams({ token: "unknown" }))).status, 200);
});

test("consent pages never send no-referrer: Chrome then posts Origin: null and IAM-5 refuses the click", async () => {
  const { readFileSync } = await import("node:fs");
  for (const file of ["../../pages/oauth/authorize.astro", "./consent.ts"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.equal(source.includes("no-referrer"), false, file);
  }
  const db = mcpTenant("toko-a");
  db.sqlite.exec("UPDATE stores SET mcp_enabled = 0");
  assert.equal((await authorize(db, {})).headers.get("referrer-policy"), "same-origin");
});
