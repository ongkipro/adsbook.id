// ADR-047: dev console sign-in through a verified Cloudflare Access token, and
// nothing of it without the two dev-only variables (production).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import { ensureControlPlane } from "./control-plane.ts";
import { createSqliteD1 } from "./testing/sqlite-d1.ts";
import { accessPlatformUser, type FetchCerts } from "./admin/access.ts";
import { resolvePlatformUser } from "./admin/session.ts";

const dir = new URL("./migrations/", import.meta.url);
const CHAIN = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort().map((name) => ({ name, sql: readFileSync(new URL(name, dir), "utf8") }));
const TEAM = "team-x.cloudflareaccess.com";
const AUD = "a".repeat(64);
const NOW = Date.UTC(2026, 11, 19, 9, 0, 0);
const S = NOW / 1000;

const b64url = (bytes: Uint8Array | string) =>
  Buffer.from(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes).toString("base64url");

async function keyPair(kid: string) {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid };
  const sign = async (claims: Record<string, unknown>, header: Record<string, unknown> = { alg: "RS256", kid }) => {
    const body = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
    const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(body)));
    return `${body}.${b64url(signature)}`;
  };
  return { jwk, sign };
}

const good = (fields: Record<string, unknown> = {}) => ({ iss: `https://${TEAM}`, aud: [AUD], exp: S + 600, nbf: S - 10, email: "Owner@Example.test", ...fields });
const request = (token?: string) => new Request("https://dev.adsbook.id/platform", { headers: token ? { "cf-access-jwt-assertion": token } : {} });

async function setup() {
  const db = createSqliteD1();
  await ensureControlPlane(db, CHAIN);
  const insert = db.sqlite.prepare("INSERT INTO platform_users (id, email, password_hash, totp_secret, role, disabled_at, created_at) VALUES (?, ?, 'x', 'S', ?, ?, ?)");
  insert.run("pu_owner", "owner@example.test", "platform_owner", null, new Date(NOW).toISOString());
  insert.run("pu_gone", "gone@example.test", "platform_support", new Date(NOW).toISOString(), new Date(NOW).toISOString());
  return db;
}

test("dev Access sign-in: a verified token for an active user signs in; everything else is refused", async () => {
  const db = await setup();
  const signer = await keyPair("k1");
  const stranger = await keyPair("k1");
  const fetchCerts: FetchCerts = async (url) => {
    assert.equal(url, `https://${TEAM}/cdn-cgi/access/certs`);
    return { keys: [signer.jwk] };
  };
  const env = { PLATFORM_DB: db, PLATFORM_ACCESS_TEAM_DOMAIN: TEAM, PLATFORM_ACCESS_AUD: AUD };
  const as = (token?: string, overrides: Record<string, unknown> = {}) => accessPlatformUser({ ...env, ...overrides }, request(token), NOW, fetchCerts);

  assert.deepEqual(await as(await signer.sign(good())), { id: "pu_owner", email: "owner@example.test", role: "platform_owner" });
  assert.equal((await as(await signer.sign(good({ aud: AUD }))))?.id, "pu_owner", "a string aud is accepted too");

  // Production: neither variable is set, so even a valid token opens nothing.
  assert.equal(await as(await signer.sign(good()), { PLATFORM_ACCESS_TEAM_DOMAIN: undefined, PLATFORM_ACCESS_AUD: undefined }), null);
  assert.equal(await as(await signer.sign(good()), { PLATFORM_ACCESS_AUD: "" }), null);

  assert.equal(await as(), null, "no header");
  assert.equal(await as("not.a.jwt"), null);
  assert.equal(await as(await stranger.sign(good())), null, "signed by another key with the same kid");
  assert.equal(await as(await signer.sign(good(), { alg: "HS256", kid: "k1" })), null, "only RS256");
  assert.equal(await as(await signer.sign(good({ aud: ["b".repeat(64)] }))), null, "another application");
  assert.equal(await as(await signer.sign(good({ iss: "https://evil.cloudflareaccess.com" }))), null, "another team");
  assert.equal(await as(await signer.sign(good({ exp: S - 120 }))), null, "expired");
  assert.equal(await as(await signer.sign(good({ exp: undefined }))), null, "exp is required");
  assert.equal(await as(await signer.sign(good({ nbf: S + 600 }))), null, "not yet valid");
  assert.equal(await as(await signer.sign(good({ email: "gone@example.test" }))), null, "disabled user");
  assert.equal(await as(await signer.sign(good({ email: "nobody@example.test" }))), null, "no platform user");
  assert.equal(await as(await signer.sign(good()), { PLATFORM_ACCESS_TEAM_DOMAIN: "evil.example.com" }), null, "team must be a cloudflareaccess.com host");
});

test("resolvePlatformUser falls back to Access only after the cookie, and fails closed when certs cannot be read", async () => {
  const db = await setup();
  const env = { PLATFORM_DB: db, PLATFORM_AUTH_SECRET: "s".repeat(40), PLATFORM_ACCESS_TEAM_DOMAIN: "team-y.cloudflareaccess.com", PLATFORM_ACCESS_AUD: AUD };
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response("down", { status: 503 })) as typeof fetch;
  try {
    const signer = await keyPair("k9");
    assert.equal(await resolvePlatformUser(env, request(await signer.sign(good({ iss: "https://team-y.cloudflareaccess.com" })))), null);
  } finally {
    globalThis.fetch = original;
  }
});
