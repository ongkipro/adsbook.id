/**
 * "Hubungkan dengan Meta" (PR-49…PR-53): Facebook Login for Business with the
 * Conversions API partner configuration, ending in one Pixel ID and one token
 * saved in one store.
 *
 * Meta accepts only exact redirect URIs, and a seller controls the scripts on
 * their own storefront origin, so everything after the admin's click runs on
 * the platform host: the store is confirmed by name, the code exchanged, the
 * Pixel chosen and the result written into the tenant store here. No code or
 * token is ever sent to a seller host.
 *
 * Each step moves the session one stage with a conditional UPDATE, so a
 * replayed ticket, state or choice finds nothing to move.
 */
import { getAdminCredentialById } from "../lib/admin-credentials.ts";
import { canAccessAdminRoute } from "../lib/auth.ts";
import { bindCredentials, credentialsAvailable, openCredential, sealCredential } from "../lib/credential-crypto.ts";
import { META_CAPI_TIMEOUT_MS, META_GRAPH_API_VERSION } from "../lib/meta-capi.ts";
import { PIXEL_ID_PATTERN } from "../lib/meta-ads-actions.ts";
import { CMS_VERSION } from "../lib/version.ts";
import { bumpTenantCacheVersion } from "./control-plane.ts";
import { openTenantDb, type TenantDbEnv } from "./tenant-db.ts";
import { constantTimeEqual } from "./webhook-secrets.ts";

type Env = Record<string, unknown>;

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** Meta's hosts; the overrides are local development stand-ins only. */
const base = (value: unknown, fallback: string) => (text(value) || fallback).replace(/\/+$/, "");
const graphBase = (env: Env) => base(env.PLATFORM_META_GRAPH_BASE, "https://graph.facebook.com");
export const metaDialogBase = (env: Env | null | undefined) => base(env?.PLATFORM_META_DIALOG_BASE, "https://www.facebook.com");

export const META_CONNECT_PAGE = "/platform/hubungkan-meta";
export const META_CONNECT_CALLBACK = "/api/platform/meta-connect/callback";
export const META_DATA_DELETION_PAGE = "/platform/hapus-data-meta";
export const META_CONNECT_COOKIE = "__Host-adsbook_meta_connect";

const TICKET_MS = 2 * 60 * 1000;
export const META_CONNECT_SESSION_MS = 15 * 60 * 1000;
const SEALED_COLUMN = "meta_connect_session";
const SECRET = /^[0-9a-f]{64}$/;
const MAX_PAGES = 5;

export type MetaConnectConfig = { appId: string; configId: string; appSecret: string };

/** Null unless the app is fully configured: then no button, and no route answers. */
export function metaConnectConfig(env: Env | null | undefined): MetaConnectConfig | null {
  const appId = text(env?.PLATFORM_META_APP_ID);
  const configId = text(env?.PLATFORM_META_LOGIN_CONFIG_ID);
  const appSecret = text(env?.PLATFORM_META_APP_SECRET);
  return /^\d+$/.test(appId) && /^\d+$/.test(configId) && appSecret ? { appId, configId, appSecret } : null;
}

/** `PLATFORM_META_CONNECT_TENANTS`: pilot slugs, comma separated; `*` opens it to every store. */
export function metaConnectOffered(env: Env | null | undefined, tenant: { slug: string; isDemo?: boolean } | null | undefined): boolean {
  if (!tenant || tenant.isDemo || !metaConnectConfig(env)) return false;
  const slugs = text(env?.PLATFORM_META_CONNECT_TENANTS).split(",").map((slug) => slug.trim());
  return slugs.includes("*") || slugs.includes(tenant.slug);
}

export type MetaConnectError = "expired" | "cancelled" | "no_pixel" | "no_permission" | "meta_failed" | "not_allowed" | "save_failed" | "unavailable";
type Result<T> = ({ ok: true } & T) | { ok: false; error: MetaConnectError };
const fail = (error: MetaConnectError) => ({ ok: false, error }) as const;

export type MetaDataset = { id: string; name: string };
type Session = {
  id: string;
  tenant_id: string;
  return_origin: string;
  credential_id: number;
  credential_updated_at: string;
  stage: "ticket" | "confirm" | "meta" | "exchange" | "choose" | "done";
  sealed_token: string | null;
  token_expires_at: string | null;
  client_business_id: string | null;
  app_scoped_id: string | null;
  datasets_json: string | null;
  created_at: string;
  slug: string;
  cache_version: number;
};

export type MetaConnectDeps = {
  now?: Date;
  fetchImpl?: typeof fetch;
  /** Tests: the tenant store without a Durable Object namespace. */
  openStore?: (tenantId: string, cacheVersion: number) => Promise<D1Database>;
};

const randomSecret = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("");
const hex = (buffer: ArrayBuffer) => Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
const sha256 = async (value: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
const sealer = (env: Env, tenantId: string) => bindCredentials({}, tenantId, env);

function openStore(env: Env, session: Pick<Session, "tenant_id" | "cache_version">, deps: MetaConnectDeps) {
  return deps.openStore
    ? deps.openStore(session.tenant_id, Number(session.cache_version))
    : openTenantDb(env as TenantDbEnv, { tenantId: session.tenant_id, cacheVersion: Number(session.cache_version) }, CMS_VERSION.schemaVersion);
}

/** The admin's click, on the store host with its session already checked. Returns the one-time ticket. */
export async function createMetaConnectTicket(
  platformDb: D1Database,
  input: { tenantId: string; returnOrigin: string; credential: { id: number; updatedAt: string } },
  now = new Date(),
): Promise<string> {
  const ticket = randomSecret();
  await platformDb.batch([
    platformDb.prepare("DELETE FROM meta_connect_sessions WHERE expires_at <= ?").bind(now.toISOString()),
    platformDb
      .prepare(
        `INSERT INTO meta_connect_sessions (id, tenant_id, return_origin, credential_id, credential_updated_at, ticket_hash, stage, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'ticket', ?, ?)`,
      )
      .bind(
        crypto.randomUUID(), input.tenantId, input.returnOrigin, input.credential.id, input.credential.updatedAt,
        await sha256(ticket), now.toISOString(), new Date(now.getTime() + TICKET_MS).toISOString(),
      ),
  ]);
  return ticket;
}

/** Spends the ticket and binds the attempt to this browser: the returned value goes in the cookie. */
export async function claimMetaConnectTicket(platformDb: D1Database, ticket: unknown, now = new Date()): Promise<string | null> {
  if (typeof ticket !== "string" || !SECRET.test(ticket)) return null;
  const browser = randomSecret();
  const row = await platformDb
    .prepare(
      `UPDATE meta_connect_sessions SET stage = 'confirm', browser_hash = ?, expires_at = ?
       WHERE ticket_hash = ? AND stage = 'ticket' AND expires_at > ? RETURNING id`,
    )
    .bind(await sha256(browser), new Date(now.getTime() + META_CONNECT_SESSION_MS).toISOString(), await sha256(ticket), now.toISOString())
    .first<{ id: string }>();
  return row ? browser : null;
}

/** This browser's live attempt, on a store that is still active. */
async function readSession(platformDb: D1Database, browser: unknown, now: Date): Promise<Session | null> {
  if (typeof browser !== "string" || !SECRET.test(browser)) return null;
  return platformDb
    .prepare(
      `SELECT s.*, t.slug, t.cache_version FROM meta_connect_sessions s JOIN tenants t ON t.id = s.tenant_id
       WHERE s.browser_hash = ? AND s.expires_at > ? AND t.status = 'active'`,
    )
    .bind(await sha256(browser), now.toISOString())
    .first<Session>();
}

/** Where an expired or finished attempt of this browser came from, for the way back. */
export async function metaConnectOrigin(env: Env, browser: unknown): Promise<string | null> {
  if (typeof browser !== "string" || !SECRET.test(browser)) return null;
  const row = await (env.PLATFORM_DB as D1Database).prepare("SELECT return_origin FROM meta_connect_sessions WHERE browser_hash = ?").bind(await sha256(browser)).first<{ return_origin: string }>();
  return row?.return_origin ?? null;
}

/** The person who started must still hold the same credential and role. */
async function stillAllowed(store: D1Database, session: Session): Promise<boolean> {
  const credential = await getAdminCredentialById(store, session.credential_id);
  return Boolean(credential && credential.updatedAt === session.credential_updated_at && canAccessAdminRoute(credential.role, "/api/admin/ads"));
}

export type MetaConnectView = {
  /** Carried by every form, so a page rendered for one store never acts on the session of another tab. */
  sessionId: string;
  stage: "confirm" | "choose";
  storeName: string;
  slug: string;
  returnOrigin: string;
  currentPixelId: string | null;
  datasets: MetaDataset[];
};

/** What the confirmation page or the Pixel picker shows; null when there is nothing to show. */
export async function readMetaConnectView(env: Env, browser: unknown, deps: MetaConnectDeps = {}): Promise<MetaConnectView | null> {
  const platformDb = env.PLATFORM_DB as D1Database;
  const session = await readSession(platformDb, browser, deps.now ?? new Date());
  if (!session || (session.stage !== "confirm" && session.stage !== "choose")) return null;
  const store = await openStore(env, session, deps);
  const row = await store.prepare("SELECT name, meta_pixel_id FROM stores ORDER BY id LIMIT 1").first<{ name: string | null; meta_pixel_id: string | null }>();
  return {
    sessionId: session.id,
    stage: session.stage,
    storeName: row?.name?.trim() || session.slug,
    slug: session.slug,
    returnOrigin: session.return_origin,
    currentPixelId: row?.meta_pixel_id?.trim() || null,
    datasets: session.stage === "choose" ? (JSON.parse(session.datasets_json ?? "[]") as MetaDataset[]) : [],
  };
}

/** "Lanjut ke Meta": the Login dialog's URL with a fresh single-use state. */
export async function beginMetaLogin(env: Env, browser: unknown, sessionId: unknown, callbackUrl: string, now = new Date()): Promise<string | null> {
  const platformDb = env.PLATFORM_DB as D1Database;
  const config = metaConnectConfig(env);
  const session = config && (await readSession(platformDb, browser, now));
  if (!config || !session || session.id !== sessionId || !metaConnectOffered(env, { slug: session.slug })) return null;
  const state = randomSecret();
  // From 'meta' too: the browser's Back button and a second try are ordinary; the older state dies.
  const moved = await platformDb
    .prepare("UPDATE meta_connect_sessions SET stage = 'meta', state_hash = ? WHERE id = ? AND stage IN ('confirm', 'meta') RETURNING id")
    .bind(await sha256(state), session.id)
    .first();
  if (!moved) return null;
  const url = new URL(`${metaDialogBase(env)}/${META_GRAPH_API_VERSION}/dialog/oauth`);
  url.searchParams.set("client_id", config.appId);
  url.searchParams.set("redirect_uri", callbackUrl);
  url.searchParams.set("config_id", config.configId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("override_default_response_type", "true");
  url.searchParams.set("state", state);
  return url.toString();
}

/** One Graph read. Throws a fixed word only: Meta's message or the URL could carry a credential. */
async function graph(env: Env, fetchImpl: typeof fetch, path: string, params: Record<string, string>, method = "GET"): Promise<Record<string, unknown>> {
  const url = new URL(`${graphBase(env)}/${META_GRAPH_API_VERSION}/${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = await fetchImpl(url, { method, signal: AbortSignal.timeout(META_CAPI_TIMEOUT_MS) }).catch(() => null);
  const body = (await response?.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response?.ok || !body) {
    const error = body?.error as { code?: unknown; error_subcode?: unknown } | undefined;
    console.warn("meta-connect-graph", { step: path.replace(/\d{5,}/g, ":id"), status: response?.status ?? 0, code: Number(error?.code) || null, subcode: Number(error?.error_subcode) || null });
    // 10 and 200-299: the token lacks a permission. Waiting does not help; another business or a new consent does.
    const code = Number(error?.code);
    throw new Error(code === 10 || (code >= 200 && code <= 299) ? "no_permission" : "meta_failed");
  }
  return body;
}

async function appSecretProof(token: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)));
}

/** Pixels the business owns, then those shared with it, each once. */
async function listDatasets(env: Env, fetchImpl: typeof fetch, businessId: string, auth: Record<string, string>): Promise<MetaDataset[]> {
  const found = new Map<string, MetaDataset>();
  for (const edge of ["owned_pixels", "client_pixels"]) {
    let after = "";
    // lazy: 500 Pixels per edge; a business with more needs a search field.
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const body = await graph(env, fetchImpl, `${businessId}/${edge}`, { ...auth, fields: "id,name", limit: "100", ...(after ? { after } : {}) });
      for (const item of Array.isArray(body.data) ? (body.data as Array<Record<string, unknown>>) : []) {
        const id = text(item.id);
        if (PIXEL_ID_PATTERN.test(id) && !found.has(id)) found.set(id, { id, name: text(item.name).slice(0, 120) || id });
      }
      const paging = body.paging as { next?: unknown; cursors?: { after?: unknown } } | undefined;
      after = paging?.next ? text(paging.cursors?.after) : "";
      if (!after) break;
    }
  }
  return [...found.values()];
}

/** Meta's redirect back: state checked and spent first, then the code exchanged and the Pixels listed. */
export async function handleMetaCallback(
  env: Env,
  browser: unknown,
  query: URLSearchParams,
  callbackUrl: string,
  deps: MetaConnectDeps = {},
): Promise<Result<object> & { returnOrigin?: string }> {
  const platformDb = env.PLATFORM_DB as D1Database;
  const now = deps.now ?? new Date();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const config = metaConnectConfig(env);
  if (!config) return fail("unavailable");
  const session = await readSession(platformDb, browser, now);
  const state = query.get("state") ?? "";
  if (!session || !SECRET.test(state)) return fail("expired");
  const spent = await platformDb
    .prepare("UPDATE meta_connect_sessions SET stage = 'exchange', state_hash = NULL WHERE id = ? AND stage = 'meta' AND state_hash = ? RETURNING id")
    .bind(session.id, await sha256(state))
    .first();
  if (!spent) return { ...fail("expired"), returnOrigin: session.return_origin };
  const end = async (error: MetaConnectError) => {
    await platformDb.prepare("DELETE FROM meta_connect_sessions WHERE id = ?").bind(session.id).run();
    return { ...fail(error), returnOrigin: session.return_origin };
  };
  const code = query.get("code") ?? "";
  if (!code) return end(query.get("error") === "access_denied" ? "cancelled" : "meta_failed");
  if (!credentialsAvailable(sealer(env, session.tenant_id))) return end("unavailable");
  try {
    const exchanged = await graph(env, fetchImpl, "oauth/access_token", { client_id: config.appId, client_secret: config.appSecret, redirect_uri: callbackUrl, code });
    const token = text(exchanged.access_token);
    if (!token) return await end("meta_failed");
    const auth = { access_token: token, appsecret_proof: await appSecretProof(token, config.appSecret) };
    const me = await graph(env, fetchImpl, "me", { ...auth, fields: "client_business_id" });
    const businessId = text(me.client_business_id);
    const appScopedId = text(me.id);
    if (!/^\d+$/.test(businessId) || !/^\d+$/.test(appScopedId)) return await end("meta_failed");
    const datasets = await listDatasets(env, fetchImpl, businessId, auth);
    if (!datasets.length) return await end("no_pixel");
    const seconds = Number(exchanged.expires_in);
    await platformDb
      .prepare(
        `UPDATE meta_connect_sessions SET stage = 'choose', sealed_token = ?, token_expires_at = ?, client_business_id = ?, app_scoped_id = ?, datasets_json = ?
         WHERE id = ? AND stage = 'exchange'`,
      )
      .bind(
        await sealCredential(sealer(env, session.tenant_id), SEALED_COLUMN, token),
        Number.isFinite(seconds) && seconds > 0 ? new Date(now.getTime() + seconds * 1000).toISOString() : null,
        businessId, appScopedId, JSON.stringify(datasets), session.id,
      )
      .run();
    return { ok: true, returnOrigin: session.return_origin };
  } catch (error) {
    return end(error instanceof Error && error.message === "no_permission" ? "no_permission" : "meta_failed");
  }
}

/**
 * The second of two quick clicks on "Pakai": the first one is saving or has
 * saved this Pixel, and the browser shows only this answer. Waits briefly for
 * the store to hold it, so the seller is not told that nothing changed.
 */
async function savedByFirstClick(store: D1Database, session: Session, datasetId: unknown): Promise<MetaDataset | null> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 250));
    const row = await store
      .prepare("SELECT meta_pixel_id AS id, meta_dataset_name AS name FROM stores WHERE meta_connection_source = 'login' AND meta_pixel_id = ? AND meta_connected_at >= ? ORDER BY id LIMIT 1")
      .bind(String(datasetId), session.created_at)
      .first<MetaDataset>();
    if (row) return row;
  }
  return null;
}

/** The seller's choice: Pixel ID and token saved together, in the store that was confirmed. */
export async function saveMetaChoice(env: Env, browser: unknown, sessionId: unknown, datasetId: unknown, deps: MetaConnectDeps = {}): Promise<{ ok: true; dataset: MetaDataset; returnOrigin: string } | { ok: false; error: MetaConnectError; returnOrigin?: string }> {
  const platformDb = env.PLATFORM_DB as D1Database;
  const now = deps.now ?? new Date();
  const session = await readSession(platformDb, browser, now);
  if (!session || session.id !== sessionId || (session.stage !== "choose" && session.stage !== "done")) return fail("expired");
  const returnOrigin = session.return_origin;
  const repeated = async (opened: D1Database) => {
    const saved = await savedByFirstClick(opened, session, datasetId);
    return saved ? ({ ok: true, dataset: saved, returnOrigin } as const) : { ...fail("expired"), returnOrigin };
  };
  if (session.stage === "done") return repeated(await openStore(env, session, deps));
  const dataset = (JSON.parse(session.datasets_json ?? "[]") as MetaDataset[]).find((item) => item.id === datasetId);
  if (!dataset) return { ...fail("not_allowed"), returnOrigin };
  const token = await openCredential(sealer(env, session.tenant_id), SEALED_COLUMN, session.sealed_token);
  const store = await openStore(env, session, deps);
  if (!token) return { ...fail("unavailable"), returnOrigin };
  if (!(await stillAllowed(store, session))) return { ...fail("not_allowed"), returnOrigin };
  const sealed = await sealCredential(store, "meta_capi_token", token);
  const previous = await platformDb.prepare("SELECT * FROM meta_connections WHERE tenant_id = ?").bind(session.tenant_id).first<Record<string, string>>();
  // Spends the session and records the business in one batch. The record comes before the
  // store write: an extra record only spares a revoke, a missing one could cut another store off.
  // Only for a session that is still open: one cancelled meanwhile must not replace the record.
  const [, spent] = await platformDb.batch([
    platformDb
      .prepare(
        `INSERT INTO meta_connections (tenant_id, client_business_id, app_scoped_id, dataset_id, connected_at)
         SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM meta_connect_sessions WHERE id = ? AND stage = 'choose')
         ON CONFLICT (tenant_id) DO UPDATE SET client_business_id = excluded.client_business_id, app_scoped_id = excluded.app_scoped_id,
           dataset_id = excluded.dataset_id, connected_at = excluded.connected_at`,
      )
      .bind(session.tenant_id, session.client_business_id, session.app_scoped_id, dataset.id, now.toISOString(), session.id),
    platformDb.prepare("UPDATE meta_connect_sessions SET stage = 'done', sealed_token = NULL, datasets_json = NULL WHERE id = ? AND stage = 'choose'").bind(session.id),
  ]);
  if (!spent.meta?.changes) return repeated(store);
  try {
    await store
      .prepare(
        `UPDATE stores SET meta_pixel_id = ?, meta_capi_token = ?, meta_connection_source = 'login', meta_dataset_name = ?,
           meta_connected_at = ?, meta_token_expires_at = ?, meta_auth_failed_at = NULL
         WHERE id = (SELECT id FROM stores ORDER BY id LIMIT 1)`,
      )
      .bind(dataset.id, sealed, dataset.name, now.toISOString(), session.token_expires_at)
      .run();
  } catch (error) {
    console.error("meta-connect-store-write-failed", { tenant_id: session.tenant_id, message: (error as Error).message });
    // The write may still have landed: the store decides. If it keeps its old token, the old business
    // record comes back, or another store's disconnect could revoke the access this one still uses.
    const saved = await store.prepare("SELECT meta_capi_token FROM stores ORDER BY id LIMIT 1").first<{ meta_capi_token: string | null }>().catch(() => null);
    if (saved?.meta_capi_token !== sealed) {
      await platformDb
        .prepare(previous
          ? "UPDATE meta_connections SET client_business_id = ?2, app_scoped_id = ?3, dataset_id = ?4, connected_at = ?5 WHERE tenant_id = ?1"
          : "DELETE FROM meta_connections WHERE tenant_id = ?1")
        .bind(...(previous ? [session.tenant_id, previous.client_business_id, previous.app_scoped_id, previous.dataset_id, previous.connected_at] : [session.tenant_id]))
        .run();
      return { ...fail("save_failed"), returnOrigin };
    }
  }
  // The storefront's cached pages carry the old Pixel ID; the seller-host middleware does not see this write.
  await bumpTenantCacheVersion(env, session.tenant_id);
  return { ok: true, dataset, returnOrigin };
}

/** "Batal": the attempt and its token are gone; the store keeps what it had. */
export async function cancelMetaConnect(env: Env, browser: unknown, sessionId: unknown): Promise<string | null> {
  if (typeof browser !== "string" || !SECRET.test(browser)) return null;
  const row = await (env.PLATFORM_DB as D1Database)
    .prepare("DELETE FROM meta_connect_sessions WHERE browser_hash = ? AND id = ? RETURNING return_origin")
    .bind(await sha256(browser), typeof sessionId === "string" ? sessionId : "")
    .first<{ return_origin: string }>();
  return row?.return_origin ?? null;
}

export type MetaConnection = { source: "manual" | "login" | null; datasetName: string | null; connectedAt: string | null; authFailedAt: string | null };

/** How the store's Meta token got there and whether Meta still takes it, for admin › Meta Pixel & CAPI. */
export async function readMetaConnection(store: D1Database | null | undefined): Promise<MetaConnection | null> {
  return (
    (await store
      ?.prepare(
        `SELECT meta_connection_source AS source, meta_dataset_name AS datasetName, meta_connected_at AS connectedAt, meta_auth_failed_at AS authFailedAt
         FROM stores ORDER BY id LIMIT 1`,
      )
      .first<MetaConnection>()) ?? null
  );
}

/**
 * "Putuskan": the store forgets the Pixel and the token. Access is revoked at
 * Meta only when no other store here uses, or is right now connecting, the same business, because Meta
 * revokes per business. The local disconnect stands even if Meta does not answer.
 * The business record goes first and comes back if the store write fails, so a
 * disconnect that stopped halfway can be tried again with the token still there.
 */
export async function disconnectMeta(env: Env, tenantId: string, store: D1Database, fetchImpl: typeof fetch = fetch): Promise<{ disconnected: boolean; revoked: boolean }> {
  const platformDb = env.PLATFORM_DB as D1Database;
  const row = await store
    .prepare("SELECT meta_capi_token, meta_connection_source FROM stores ORDER BY id LIMIT 1")
    .first<{ meta_capi_token: string | null; meta_connection_source: string | null }>();
  if (row?.meta_connection_source !== "login") return { disconnected: false, revoked: false };
  const token = await openCredential(store, "meta_capi_token", row.meta_capi_token);
  const connection = await platformDb
    .prepare("DELETE FROM meta_connections WHERE tenant_id = ? RETURNING client_business_id, app_scoped_id, dataset_id, connected_at")
    .bind(tenantId)
    .first<{ client_business_id: string; app_scoped_id: string; dataset_id: string; connected_at: string }>();
  try {
    await store
      .prepare(
        `UPDATE stores SET meta_pixel_id = NULL, meta_capi_token = NULL, meta_connection_source = NULL, meta_dataset_name = NULL,
           meta_connected_at = NULL, meta_token_expires_at = NULL, meta_auth_failed_at = NULL
         WHERE id = (SELECT id FROM stores ORDER BY id LIMIT 1)`,
      )
      .run();
  } catch (error) {
    if (connection) {
      await platformDb
        .prepare("INSERT OR IGNORE INTO meta_connections (tenant_id, client_business_id, app_scoped_id, dataset_id, connected_at) VALUES (?, ?, ?, ?, ?)")
        .bind(tenantId, connection.client_business_id, connection.app_scoped_id, connection.dataset_id, connection.connected_at)
        .run();
    }
    throw error;
  }
  const config = metaConnectConfig(env);
  if (!connection || !token || !config) return { disconnected: true, revoked: false };
  // A session in 'exchange' may already hold a token, and its business is not known yet: it counts as shared.
  const shared = await platformDb
    .prepare(
      `SELECT 1 AS yes FROM meta_connections WHERE client_business_id = ?1
       UNION ALL SELECT 1 FROM meta_connect_sessions WHERE ((client_business_id = ?1 AND stage = 'choose') OR stage = 'exchange') AND expires_at > ?2 LIMIT 1`,
    )
    .bind(connection.client_business_id, new Date().toISOString())
    .first();
  if (shared) return { disconnected: true, revoked: false };
  const revoked = await graph(env, fetchImpl, `${connection.app_scoped_id}/permissions`, { access_token: token, appsecret_proof: await appSecretProof(token, config.appSecret) }, "DELETE").then(() => true, () => false);
  return { disconnected: true, revoked };
}

/**
 * Meta's `signed_request`: `<signature>.<payload>`, both base64url; the
 * signature is HMAC-SHA256 of the still encoded payload under the app secret.
 * https://developers.facebook.com/docs/development/create-an-app/app-dashboard/data-deletion-callback (read 2026-12-17)
 * Null for anything that is not Meta's.
 */
async function readSignedRequest(env: Env, value: unknown): Promise<{ userId: string; issuedAt: number | null } | null> {
  const config = metaConnectConfig(env);
  const parts = typeof value === "string" ? value.split(".") : [];
  if (!config || parts.length !== 2) return null;
  const bytes = (part: string) => Uint8Array.from(atob(part.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
  try {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(config.appSecret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    if (!(await crypto.subtle.verify("HMAC", key, bytes(parts[0]), new TextEncoder().encode(parts[1])))) return null;
    const payload = JSON.parse(new TextDecoder().decode(bytes(parts[1]))) as { algorithm?: unknown; user_id?: unknown; issued_at?: unknown };
    const userId = String(payload.user_id ?? "");
    if (String(payload.algorithm).toUpperCase() !== "HMAC-SHA256" || !/^\d+$/.test(userId)) return null;
    return { userId, issuedAt: typeof payload.issued_at === "number" ? payload.issued_at * 1000 : null };
  } catch {
    return null;
  }
}

type SignedCallback = { accepted: false } | { accepted: true; complete: boolean; userId: string };

/**
 * Runs `act` for each store connected under the app-scoped ID Meta names. A
 * request older than the connection (a replay, or one that arrived after the
 * seller connected again) does not touch it. One store's failure does not
 * stop the others; `complete` is false then.
 */
async function forSignedUser(env: Env, signedRequest: unknown, deps: MetaConnectDeps, act: (tenantId: string, store: D1Database) => Promise<void>): Promise<SignedCallback> {
  const signed = await readSignedRequest(env, signedRequest);
  if (!signed) return { accepted: false };
  // `issued_at` is in whole seconds.
  const issuedAt = new Date(signed.issuedAt === null ? (deps.now ?? new Date()).getTime() : signed.issuedAt + 999).toISOString();
  const { results } = await (env.PLATFORM_DB as D1Database)
    .prepare(
      `SELECT c.tenant_id, t.cache_version FROM meta_connections c JOIN tenants t ON t.id = c.tenant_id
       WHERE c.app_scoped_id = ? AND c.connected_at <= ? AND t.status NOT IN ('purging', 'purged')`,
    )
    .bind(signed.userId, issuedAt)
    .all<{ tenant_id: string; cache_version: number }>();
  let complete = true;
  for (const row of results) {
    try {
      await act(row.tenant_id, await openStore(env, row, deps));
    } catch (error) {
      complete = false;
      console.error("meta-connect-signed-callback-failed", { tenant_id: row.tenant_id, message: (error as Error).message });
    }
  }
  return { accepted: true, complete, userId: signed.userId };
}

/** Access was removed at Meta: the admin asks the seller to connect again, as after error 190. */
export function handleMetaDeauthorize(env: Env, signedRequest: unknown, deps: MetaConnectDeps = {}): Promise<SignedCallback> {
  return forSignedUser(env, signedRequest, deps, async (_tenantId, store) => {
    await store
      .prepare("UPDATE stores SET meta_auth_failed_at = ? WHERE meta_connection_source = 'login' AND meta_auth_failed_at IS NULL")
      .bind((deps.now ?? new Date()).toISOString())
      .run();
  });
}

/** Everything kept from the login goes: token, Pixel, names and the business record. A token typed by hand stays. */
export async function handleMetaDataDeletion(env: Env, signedRequest: unknown, deps: MetaConnectDeps = {}): Promise<SignedCallback> {
  const platformDb = env.PLATFORM_DB as D1Database;
  const result = await forSignedUser(env, signedRequest, deps, async (tenantId, store) => {
    await disconnectMeta(env, tenantId, store, deps.fetchImpl);
    await platformDb.prepare("DELETE FROM meta_connections WHERE tenant_id = ?").bind(tenantId).run();
    await bumpTenantCacheVersion(env, tenantId);
  });
  if (result.accepted) await platformDb.prepare("DELETE FROM meta_connect_sessions WHERE app_scoped_id = ?").bind(result.userId).run();
  return result;
}

const deletionSignature = async (stamp: string, secret: string) => (await appSecretProof(`meta-data-deletion:${stamp}`, secret)).slice(0, 24);

/** Deletion is finished before we answer, so the code only has to prove when: no record of the person is kept for it. */
export async function createDeletionCode(env: Env, now = new Date()): Promise<string> {
  const stamp = now.getTime().toString(36);
  return `${stamp}${await deletionSignature(stamp, metaConnectConfig(env)?.appSecret ?? "")}`;
}

/** When the request behind this code was finished; null for a code we never issued. */
export async function readDeletionCode(env: Env, code: unknown): Promise<Date | null> {
  const config = metaConnectConfig(env);
  const match = /^([0-9a-z]{8})([0-9a-f]{24})$/.exec(typeof code === "string" ? code : "");
  if (!config || !match || !constantTimeEqual(await deletionSignature(match[1], config.appSecret), match[2])) return null;
  return new Date(parseInt(match[1], 36));
}
