// Test-only helpers for the MCP suites: a migrated tenant store with users,
// and a fake request context. Never imported by the Worker.
import { readdirSync, readFileSync } from "node:fs";
import { createSqliteD1, type SqliteD1 } from "../../platform/testing/sqlite-d1.ts";
import { withTestCredentials } from "../../platform/testing/credentials.ts";
import { splitMigrationStatements } from "../schema-version.ts";
import { exchangeToken, registerClient } from "./oauth.ts";
import { handleAuthorize } from "./consent.ts";
import { readMcpSettings } from "./grants.ts";
import type { AdminRole } from "../auth.ts";

export const NOW = Date.parse("2026-12-09T03:00:00.000Z");
const DIR = new URL("../../db/migrations/", import.meta.url);
export const MIGRATIONS = readdirSync(DIR).filter((name) => name.endsWith(".sql")).sort();

export function migrate(db: SqliteD1, files = MIGRATIONS) {
  for (const name of files) {
    for (const statement of splitMigrationStatements(readFileSync(new URL(name, DIR), "utf8"))) db.sqlite.exec(statement);
  }
}

/** A store like the seeded `toko-uji`: MCP on, an owner, an advertiser, a CS user, one product. */
export function mcpTenant(slug: string, options: { publishOffered?: boolean } = {}): SqliteD1 {
  // Bound like a production tenant handle (ADR-040), so the stored CAPI token opens.
  const db = withTestCredentials(createSqliteD1(), `tenant-${slug}`);
  migrate(db);
  const offered = options.publishOffered
    ? "mcp:read,mcp:landing:write,mcp:landing:publish,mcp:tracking:write"
    : "mcp:read,mcp:landing:write,mcp:tracking:write";
  db.sqlite.exec(`
    INSERT INTO stores (id, name, slug, created_at, mcp_enabled, mcp_permissions, meta_pixel_id, meta_capi_token, autolaris_api_key, mengantar_api_key)
      VALUES (1, 'Toko ${slug}', '${slug}', '2026-12-01T00:00:00.000Z', 1, '${offered}', '1234567890', 'EAAB-secret-capi-token-${slug}', 'autolaris-secret-${slug}', 'mengantar-secret-${slug}');
    INSERT INTO admin_credentials (id, username, password_hash, must_change_password, updated_at, role) VALUES
      (101, 'owner@${slug}.test', 'x', 0, '2026-12-01', 'owner'),
      (102, 'ads@${slug}.test', 'x', 0, '2026-12-01', 'advertiser'),
      (103, 'cs@${slug}.test', 'x', 0, '2026-12-01', 'customer_service');
    INSERT INTO products (id, store_id, title, slug, created_at, is_active, image_url, description)
      VALUES (10001, 1, 'Madu Hutan', 'madu-hutan', '2026-12-01T00:00:00.000Z', 1, '/assets/uploads/madu.webp', 'Madu asli');
    INSERT INTO product_variants (id, product_id, sku, title, price, compare_price, weight_grams)
      VALUES (20001, 10001, 'MADU-250', '250 gr', 89000, 120000, 300);
    INSERT INTO orders (id, store_id, order_number, customer_name, customer_phone, address, province, city, district, total_amount, created_at)
      VALUES (1, 1, 'ORD-1', 'Budi Pembeli', '081299998888', 'Jl. Rahasia 1', 'Jawa Timur', 'Surabaya', 'Gubeng', 89000, '2026-12-01T00:00:00.000Z');
  `);
  return db;
}

export const hostOf = (slug: string) => `https://${slug}.adsbook.test`;

export function localsFor(db: SqliteD1, slug: string, env: Record<string, unknown> = {}): App.Locals {
  return {
    tenantDb: db,
    tenantContext: { tenantId: `tenant-${slug}`, slug, status: "active", cacheVersion: 1, host: `${slug}.adsbook.test`, hostKind: "subdomain", primaryHost: null },
    runtimeEnv: env,
  } as unknown as App.Locals;
}

function base64UrlSha256(value: string): Promise<string> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)).then((digest) =>
    btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
  );
}

export const VERIFIER = "v".repeat(20) + "-verifier-0123456789abcdefghij";
export const REDIRECT = "http://127.0.0.1:33418/callback";

/** Registers a client, approves consent as `username`, exchanges the code. */
export async function connect(
  db: SqliteD1,
  slug: string,
  username: string,
  role: AdminRole,
  permissions: string[],
  demo = false,
): Promise<{ clientId: string; access: string; refresh: string }> {
  const origin = hostOf(slug);
  const registered = await registerClient(db, { client_name: "Claude Code", redirect_uris: [REDIRECT] }, NOW);
  const { client_id: clientId } = (await registered.json()) as { client_id: string };
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: "st4te",
    code_challenge: await base64UrlSha256(VERIFIER),
    code_challenge_method: "S256",
  });
  const form = new URLSearchParams(params);
  form.set("decision", "approve");
  for (const permission of permissions) form.append("permission", permission);
  const consent = await handleAuthorize({
    db,
    request: new Request(`${origin}/oauth/authorize`, {
      method: "POST",
      headers: { origin, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" },
      body: form,
    }),
    session: { username, role, mustChangePassword: false },
    settings: await readMcpSettings(db, demo),
    storeName: slug,
    nowMs: NOW,
  });
  if (!(consent instanceof Response)) throw new Error("a consent POST answered the form view");
  const html = await consent.text();
  const target = /http-equiv="refresh" content="0;url=([^"]+)"/.exec(html)?.[1]?.replace(/&amp;/g, "&");
  if (!target) throw new Error(`no redirect in consent answer: ${html.slice(0, 300)}`);
  const code = new URL(target).searchParams.get("code");
  if (!code) throw new Error(`consent did not return a code: ${target}`);
  const token = await exchangeToken(
    db,
    new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: VERIFIER }),
    origin,
    NOW,
  );
  const body = (await token.json()) as { access_token: string; refresh_token: string };
  if (!body.access_token) throw new Error(`token exchange failed: ${JSON.stringify(body)}`);
  return { clientId, access: body.access_token, refresh: body.refresh_token };
}

/** One MCP JSON-RPC call over the 2025-06-18 revision; returns the parsed JSON-RPC message. */
export async function rpc(
  handle: (request: Request) => Promise<Response>,
  origin: string,
  access: string | null,
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; message: any; response: Response }> {
  const response = await handle(
    new Request(`${origin}/api/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(method === "initialize" ? {} : { "mcp-protocol-version": "2025-06-18" }),
        ...(access ? { authorization: `Bearer ${access}` } : {}),
        ...extraHeaders,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  const text = await response.clone().text();
  const data = /^data: (.*)$/m.exec(text)?.[1] ?? (text.startsWith("{") ? text : "null");
  return { status: response.status, message: JSON.parse(data), response };
}

/** A tool call; returns the decoded text payload and the error flag. */
export async function callTool(
  handle: (request: Request) => Promise<Response>,
  origin: string,
  access: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; text: string; json: any }> {
  const { message } = await rpc(handle, origin, access, "tools/call", { name, arguments: args });
  if (message?.error) return { isError: true, text: JSON.stringify(message.error), json: null };
  const text: string = message.result.content[0].text;
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { isError: message.result.isError === true, text, json };
}

/** A platform database with just enough for the media plan cap (T-37). */
export function platformDbWithPlan(slug: string, uploadsPerHour = 30): SqliteD1 {
  const db = createSqliteD1();
  db.sqlite.exec(`
    CREATE TABLE plans (id TEXT PRIMARY KEY, max_custom_domains INTEGER, media_uploads_per_hour INTEGER, ai_generations_per_hour INTEGER);
    CREATE TABLE tenants (id TEXT PRIMARY KEY, plan_id TEXT);
    CREATE TABLE rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, reset_at INTEGER NOT NULL);
    INSERT INTO plans VALUES ('pro', 1, ${uploadsPerHour}, 10);
    INSERT INTO tenants VALUES ('tenant-${slug}', 'pro');
  `);
  return db;
}
