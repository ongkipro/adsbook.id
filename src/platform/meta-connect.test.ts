import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { bindCredentials, isSealedCredential, openCredential } from "../lib/credential-crypto.ts";
import { drainCapiOutbox, enqueueCapiEvent } from "../lib/capi-outbox.ts";
import { localsFor, mcpTenant } from "../lib/mcp/testing.ts";
import { trackingTools } from "../lib/mcp/tools/tracking.ts";
import { splitMigrationStatements } from "../lib/schema-version.ts";
import { isPlatformPublicPath, META_SIGNED_PATHS, platformGuard, prepareMetaCallbackRequest } from "./admin/guard.ts";
import { createMetaConnectTicket, disconnectMeta, META_CONNECT_CALLBACK, META_CONNECT_COOKIE, META_CONNECT_PAGE, metaConnectOffered } from "./meta-connect.ts";
import { metaConnectCallback, metaConnectGet, metaConnectPost, metaDataDeletion, metaDataDeletionStatus, metaDeauthorize } from "./meta-connect-page.ts";
import { TEST_CREDENTIAL_ENV } from "./testing/credentials.ts";
import { createSqliteD1 } from "./testing/sqlite-d1.ts";

const MIGRATIONS = new URL("./migrations/", import.meta.url);
const NOW = new Date("2026-12-16T03:00:00.000Z");
const SITE = "https://adsbook.id";
const TOKEN = "EAAB-business-token-from-meta";
const APP_SECRET = "app-secret-value";
const BUSINESS = "700000000000001";

type Call = { method: string; url: URL };

function setup() {
  const platformDb = createSqliteD1();
  for (const name of readdirSync(MIGRATIONS).filter((file) => file.endsWith(".sql")).sort()) {
    for (const statement of splitMigrationStatements(readFileSync(new URL(name, MIGRATIONS), "utf8"))) platformDb.sqlite.exec(statement);
  }
  const stores = new Map(["toko-a", "toko-b"].map((slug) => [`tenant-${slug}`, mcpTenant(slug)]));
  for (const slug of ["toko-a", "toko-b"]) {
    platformDb.sqlite.prepare("INSERT INTO tenants (id, slug, owner_email, status, created_at) VALUES (?, ?, ?, 'active', '2026-12-01T00:00:00.000Z')").run(`tenant-${slug}`, slug, `owner@${slug}.test`);
  }
  const env: Record<string, unknown> = {
    ...TEST_CREDENTIAL_ENV,
    PLATFORM_DB: platformDb,
    PLATFORM_META_APP_ID: "111111111111111",
    PLATFORM_META_LOGIN_CONFIG_ID: "222222222222222",
    PLATFORM_META_APP_SECRET: APP_SECRET,
    PLATFORM_META_CONNECT_TENANTS: "toko-a,toko-b",
  };
  const calls: Call[] = [];
  const graph: Record<string, unknown> = {
    "oauth/access_token": { access_token: TOKEN, token_type: "bearer" },
    me: { id: "333333333333333", client_business_id: BUSINESS },
    [`${BUSINESS}/owned_pixels`]: { data: [{ id: "444444444444441", name: "Pixel <b>Utama</b>" }] },
    [`${BUSINESS}/client_pixels`]: { data: [{ id: "444444444444441", name: "dup" }, { id: "444444444444442", name: "Pixel Agensi" }, { id: "bukan-angka", name: "x" }] },
    "333333333333333/permissions": { success: true },
  };
  const fetchImpl = (async (input: URL, init?: RequestInit) => {
    const url = new URL(input);
    calls.push({ method: init?.method ?? "GET", url });
    const body = graph[url.pathname.replace(/^\/v[\d.]+\//, "")];
    if (body instanceof Response) return body;
    return body ? Response.json(body) : Response.json({ error: { code: 100, message: `leak ${TOKEN}` } }, { status: 400 });
  }) as unknown as typeof fetch;
  const deps = { now: NOW, fetchImpl, openStore: async (tenantId: string) => stores.get(tenantId)! };
  return { platformDb, stores, env, calls, graph, deps, fetchImpl };
}

type Ctx = ReturnType<typeof setup>;
const req = (path: string, cookie = "", form?: Record<string, string>) =>
  new Request(`${SITE}${path}`, {
    method: form ? "POST" : "GET",
    headers: cookie ? { cookie: `${META_CONNECT_COOKIE}=${cookie}` } : {},
    ...(form ? { body: new URLSearchParams(form) } : {}),
  });
const ticketFor = (ctx: Ctx, slug = "toko-a", credential = { id: 101, updatedAt: "2026-12-01" }) =>
  createMetaConnectTicket(ctx.platformDb, { tenantId: `tenant-${slug}`, returnOrigin: `https://${slug}.adsbook.my.id`, credential }, NOW);
const cookieOf = (response: Response) => /__Host-adsbook_meta_connect=([0-9a-f]{64});/.exec(response.headers.get("set-cookie") ?? "")?.[1] ?? "";

/** The session id as the page shown to this browser carries it. */
const sessionOf = async (ctx: Ctx, cookie: string) => /name="session" value="([^"]+)"/.exec(await (await metaConnectGet(ctx.env, req(META_CONNECT_PAGE, cookie), ctx.deps)).text())?.[1] ?? "";
const post = async (ctx: Ctx, cookie: string, form: Record<string, string>) =>
  metaConnectPost(ctx.env, req(META_CONNECT_PAGE, cookie, { session: await sessionOf(ctx, cookie), ...form }), ctx.deps);

/** Ticket spent, confirmed, and Meta's dialog opened: the cookie and the state. */
async function toMeta(ctx: Ctx, slug = "toko-a", credential?: { id: number; updatedAt: string }) {
  const cookie = cookieOf(await metaConnectGet(ctx.env, req(`${META_CONNECT_PAGE}?ticket=${await ticketFor(ctx, slug, credential)}`), ctx.deps));
  const start = await post(ctx, cookie, { action: "start" });
  const dialog = new URL(start.headers.get("location")!);
  return { cookie, dialog, state: dialog.searchParams.get("state")! };
}
const back = (ctx: Ctx, cookie: string, query: string) => metaConnectCallback(ctx.env, req(`${META_CONNECT_CALLBACK}?${query}`, cookie), ctx.deps);
const storeRow = (ctx: Ctx, slug = "toko-a") => ({ ...ctx.stores.get(`tenant-${slug}`)!.sqlite.prepare("SELECT * FROM stores").get() }) as Record<string, string | null>;
const sessions = (ctx: Ctx) => ctx.platformDb.sqlite.prepare("SELECT * FROM meta_connect_sessions").all() as Array<Record<string, string | null>>;

test("PR-49: offered only with a full app configuration, to listed stores, never the demo store", () => {
  const { env } = setup();
  assert.equal(metaConnectOffered(env, { slug: "toko-a" }), true);
  assert.equal(metaConnectOffered(env, { slug: "toko-c" }), false);
  assert.equal(metaConnectOffered({ ...env, PLATFORM_META_CONNECT_TENANTS: "*" }, { slug: "toko-c" }), true);
  assert.equal(metaConnectOffered(env, { slug: "toko-a", isDemo: true }), false);
  for (const key of ["PLATFORM_META_APP_ID", "PLATFORM_META_LOGIN_CONFIG_ID", "PLATFORM_META_APP_SECRET", "PLATFORM_META_CONNECT_TENANTS"]) {
    assert.equal(metaConnectOffered({ ...env, [key]: "" }, { slug: "toko-a" }), false, key);
  }
  assert.equal(isPlatformPublicPath(META_CONNECT_PAGE), true);
  assert.equal(isPlatformPublicPath(META_CONNECT_CALLBACK), true);
});

test("PR-50: the whole journey saves one Pixel and one sealed token in the confirmed store only", async () => {
  const ctx = setup();
  const before = storeRow(ctx, "toko-b");
  const first = await metaConnectGet(ctx.env, req(`${META_CONNECT_PAGE}?ticket=${await ticketFor(ctx)}`), ctx.deps);
  assert.equal(first.status, 303);
  assert.equal(first.headers.get("location"), META_CONNECT_PAGE);
  assert.match(first.headers.get("set-cookie")!, /HttpOnly; Secure; SameSite=Lax/);
  const cookie = cookieOf(first);
  const confirm = await (await metaConnectGet(ctx.env, req(META_CONNECT_PAGE, cookie), ctx.deps)).text();
  assert.match(confirm, /Toko toko-a/);
  assert.match(confirm, /toko-a\.adsbook\.my\.id/);
  assert.doesNotMatch(confirm, /<script/);

  const dialog = new URL((await post(ctx, cookie, { action: "start" })).headers.get("location")!);
  assert.equal(`${dialog.origin}${dialog.pathname.replace(/v[\d.]+/, "v")}`, "https://www.facebook.com/v/dialog/oauth");
  assert.equal(dialog.searchParams.get("redirect_uri"), `${SITE}${META_CONNECT_CALLBACK}`);
  assert.equal(dialog.searchParams.get("config_id"), "222222222222222");
  assert.equal(dialog.searchParams.get("response_type"), "code");
  assert.doesNotMatch(dialog.toString(), new RegExp(APP_SECRET));

  const returned = await back(ctx, cookie, `code=the-code&state=${dialog.searchParams.get("state")}`);
  assert.equal(returned.headers.get("location"), META_CONNECT_PAGE);
  const exchange = ctx.calls[0].url;
  assert.equal(exchange.searchParams.get("redirect_uri"), dialog.searchParams.get("redirect_uri"));
  assert.equal(ctx.calls[1].url.searchParams.get("appsecret_proof"), createHmac("sha256", APP_SECRET).update(TOKEN).digest("hex"));

  const [held] = sessions(ctx);
  assert.equal(isSealedCredential(held.sealed_token), true);
  assert.doesNotMatch(JSON.stringify(held), new RegExp(`${TOKEN}|the-code`));
  const picker = await (await metaConnectGet(ctx.env, req(META_CONNECT_PAGE, cookie), ctx.deps)).text();
  assert.match(picker, /Pixel &lt;b&gt;Utama&lt;\/b&gt;/);
  assert.equal(picker.match(/name="dataset"/g)?.length, 2, "shared and owned once; a non-numeric id dropped");
  assert.match(picker, /sekarang memakai Pixel 1234567890/);
  assert.doesNotMatch(picker, new RegExp(TOKEN));

  const foreign = await post(ctx, cookie, { action: "choose", dataset: "999999999999999" });
  assert.equal(foreign.status, 400);
  assert.equal(storeRow(ctx).meta_pixel_id, "1234567890");

  const done = await post(ctx, cookie, { action: "choose", dataset: "444444444444442" });
  assert.equal(done.status, 200);
  assert.match(await done.text(), /href="https:\/\/toko-a\.adsbook\.my\.id\/admin\/ads\/meta"/);
  const row = storeRow(ctx);
  assert.equal(row.meta_pixel_id, "444444444444442");
  assert.equal(row.meta_connection_source, "login");
  assert.equal(row.meta_dataset_name, "Pixel Agensi");
  assert.equal(row.meta_token_expires_at, null);
  assert.equal(isSealedCredential(row.meta_capi_token), true);
  assert.equal(await openCredential(ctx.stores.get("tenant-toko-a")!, "meta_capi_token", row.meta_capi_token), TOKEN);
  assert.equal(sessions(ctx)[0].sealed_token, null);
  const versions = ctx.platformDb.sqlite.prepare("SELECT slug, cache_version FROM tenants ORDER BY slug").all().map((item) => ({ ...item }));
  assert.equal(Number(versions[0].cache_version), Number(versions[1].cache_version) + 1, "cached storefront pages with the old Pixel are dropped, for this store only");
  assert.deepEqual(storeRow(ctx, "toko-b"), before);

  const replay = await post(ctx, cookie, { action: "choose", dataset: "444444444444441" });
  assert.equal(replay.status, 400);
  assert.equal(storeRow(ctx).meta_pixel_id, "444444444444442");
});

test("PR-50: ticket, state and browser are single-use and bound together; nothing reaches Meta otherwise", async () => {
  const ctx = setup();
  const ticket = await ticketFor(ctx);
  const open = (now = NOW) => metaConnectGet(ctx.env, req(`${META_CONNECT_PAGE}?ticket=${ticket}`), { ...ctx.deps, now });
  assert.equal((await open(new Date(NOW.getTime() + 121_000))).status, 400, "expired after two minutes");
  assert.equal((await open()).status, 303);
  assert.equal((await open()).status, 400, "spent");

  const victim = await toMeta(ctx);
  const attacker = await toMeta(ctx, "toko-b");
  // A code arriving in another browser, with no cookie, or with a swapped or missing state.
  for (const [cookie, state] of [["", victim.state], [attacker.cookie, victim.state], [victim.cookie, attacker.state], [victim.cookie, ""]]) {
    assert.equal((await back(ctx, cookie, `code=stolen&state=${state}`)).status, 400);
  }
  assert.equal(ctx.calls.length, 0);
  assert.equal((await back(ctx, victim.cookie, `code=c&state=${victim.state}`)).status, 303);
  const used = ctx.calls.length;
  assert.equal((await back(ctx, victim.cookie, `code=c&state=${victim.state}`)).status, 400, "state spent");
  assert.equal(ctx.calls.length, used);
});

test("PR-50: cancel, no Pixel and a Meta failure leave the store as it was and drop the attempt", async () => {
  for (const [label, prepare, query, expected] of [
    ["cancelled", () => {}, "error=access_denied&error_reason=user_denied", /membatalkan izin/],
    ["no pixel", (ctx: Ctx) => { ctx.graph[`${BUSINESS}/owned_pixels`] = { data: [] }; ctx.graph[`${BUSINESS}/client_pixels`] = { data: [] }; }, "code=c", /belum punya Pixel/],
    ["meta refuses", (ctx: Ctx) => { delete ctx.graph.me; }, "code=c", /Koneksi ke Meta gagal/],
    // The answer the real Graph API gave on 2026-12-17 to a token without business_management.
    ["permission missing", (ctx: Ctx) => { ctx.graph[`${BUSINESS}/owned_pixels`] = Response.json({ error: { code: 200, message: `leak ${TOKEN}` } }, { status: 403 }); }, "code=c", /Izin Meta belum lengkap/],
  ] as Array<[string, (ctx: Ctx) => void, string, RegExp]>) {
    const ctx = setup();
    prepare(ctx);
    const before = storeRow(ctx);
    const { cookie, state } = await toMeta(ctx);
    const html = await (await back(ctx, cookie, `${query}&state=${state}`)).text();
    assert.match(html, expected, label);
    assert.doesNotMatch(html, new RegExp(TOKEN), label);
    assert.equal(sessions(ctx).length, 0, label);
    assert.deepEqual(storeRow(ctx), before, label);
  }
});

test("PR-49: the person who started must still hold the same credential with an ads role", async () => {
  const change: Record<string, string> = {
    "password changed": "UPDATE admin_credentials SET updated_at = '2026-12-16' WHERE id = 102",
    "now customer service": "UPDATE admin_credentials SET role = 'customer_service' WHERE id = 102",
    removed: "DELETE FROM admin_credentials WHERE id = 102",
  };
  for (const [label, sql] of Object.entries(change)) {
    const ctx = setup();
    const { cookie, state } = await toMeta(ctx, "toko-a", { id: 102, updatedAt: "2026-12-01" });
    await back(ctx, cookie, `code=c&state=${state}`);
    ctx.stores.get("tenant-toko-a")!.sqlite.exec(sql);
    assert.equal((await post(ctx, cookie, { action: "choose", dataset: "444444444444441" })).status, 400, label);
    assert.equal(storeRow(ctx).meta_pixel_id, "1234567890", label);
  }
});

test("PR-53: disconnect forgets the token and revokes at Meta only for the business's last store", async () => {
  const ctx = setup();
  for (const slug of ["toko-a", "toko-b"]) {
    const { cookie, state } = await toMeta(ctx, slug);
    await back(ctx, cookie, `code=c&state=${state}`);
    await post(ctx, cookie, { action: "choose", dataset: "444444444444441" });
  }
  const drop = (slug: string) => disconnectMeta(ctx.env, `tenant-${slug}`, ctx.stores.get(`tenant-${slug}`)!, ctx.fetchImpl);
  const deletes = () => ctx.calls.filter((call) => call.method === "DELETE").length;
  assert.deepEqual(await drop("toko-a"), { disconnected: true, revoked: false });
  assert.equal(deletes(), 0);
  assert.equal(storeRow(ctx).meta_capi_token, null);
  assert.equal(storeRow(ctx).meta_pixel_id, null);
  assert.equal(storeRow(ctx, "toko-b").meta_connection_source, "login");
  assert.deepEqual(await drop("toko-b"), { disconnected: true, revoked: true });
  assert.equal(deletes(), 1);
  assert.deepEqual(await drop("toko-b"), { disconnected: false, revoked: false });
  const manual = setup();
  assert.equal((await disconnectMeta(manual.env, "tenant-toko-a", manual.stores.get("tenant-toko-a")!, manual.fetchImpl)).disconnected, false, "a manual token is never dropped here");
});

test("PR-50: a token sealed for one store does not open for another", async () => {
  const ctx = setup();
  const { cookie, state } = await toMeta(ctx);
  await back(ctx, cookie, `code=c&state=${state}`);
  const sealed = sessions(ctx)[0].sealed_token;
  assert.equal(await openCredential(bindCredentials({}, "tenant-toko-a", ctx.env), "meta_connect_session", sealed), TOKEN);
  assert.notEqual(await openCredential(bindCredentials({}, "tenant-toko-b", ctx.env), "meta_connect_session", sealed).catch(() => null), TOKEN);
});

test("PR-52, PR-53: Meta's error 190 marks the store once; a token typed by hand ends the login connection", async () => {
  const ctx = setup();
  const { cookie, state } = await toMeta(ctx);
  await back(ctx, cookie, `code=c&state=${state}`);
  await post(ctx, cookie, { action: "choose", dataset: "444444444444441" });
  const store = ctx.stores.get("tenant-toko-a")!;
  await enqueueCapiEvent(store, { eventName: "PageView", eventId: "e-1", eventSourceUrl: "https://toko-a.test/", userData: {}, customData: {}, eventTime: 1 } as unknown as Parameters<typeof enqueueCapiEvent>[1]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ error: { code: 190, message: "expired" } }, { status: 400 })) as typeof fetch;
  try {
    await drainCapiOutbox(store, "444444444444441", TOKEN);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.ok(storeRow(ctx).meta_auth_failed_at);
  assert.equal(storeRow(ctx).meta_connection_source, "login");

  const { PUT } = await import("../pages/api/admin/ads.ts");
  const save = (body: Record<string, string>) =>
    PUT({ request: new Request("https://toko-a.adsbook.test/api/admin/ads", { method: "PUT", body: JSON.stringify({ action: "save-meta", meta_pixel_id: "444444444444441", ...body }) }), locals: localsFor(store, "toko-a") } as never) as Promise<Response>;
  assert.equal((await save({})).status, 200);
  assert.equal(storeRow(ctx).meta_connection_source, "login", "no new token: still the login connection");
  const pixelOnly = await save({ meta_pixel_id: "555555555555555" });
  assert.equal(pixelOnly.status, 409);
  assert.match(((await pixelOnly.json()) as { error: string }).error, /Hubungkan ulang/);
  assert.equal(storeRow(ctx).meta_pixel_id, "444444444444441");
  const setPixel = trackingTools.find((tool) => tool.name === "tracking_set_meta_pixel")!;
  await assert.rejects(async () => setPixel.run({ db: store } as never, { pixel_id: "" } as never), /Putuskan/);
  assert.equal((await save({ meta_capi_token: "EAAB-typed" })).status, 200);
  const row = storeRow(ctx);
  assert.deepEqual([row.meta_connection_source, row.meta_dataset_name, row.meta_auth_failed_at], ["manual", null, null]);
});

test("PR-50: a page left open for one store never acts on another store's session", async () => {
  const ctx = setup();
  const a = await toMeta(ctx, "toko-a");
  await back(ctx, a.cookie, `code=c&state=${a.state}`);
  const staleForm = await sessionOf(ctx, a.cookie);
  const b = await toMeta(ctx, "toko-b");
  await back(ctx, b.cookie, `code=c&state=${b.state}`);
  // One cookie jar: it now holds toko-b's session, while tab A still shows toko-a's picker.
  for (const form of [{ action: "choose", dataset: "444444444444441" }, { action: "cancel" }, { action: "start" }] as Array<Record<string, string>>) {
    const answer = await post(ctx, b.cookie, { ...form, session: staleForm });
    assert.equal(answer.status, 400, form.action);
    assert.equal(answer.headers.get("set-cookie"), null, "tab B keeps its session");
  }
  assert.equal(storeRow(ctx, "toko-a").meta_pixel_id, "1234567890");
  assert.equal(storeRow(ctx, "toko-b").meta_pixel_id, "1234567890");
  const done = await post(ctx, b.cookie, { action: "choose", dataset: "444444444444441" });
  assert.match(await done.text(), /toko-b\.adsbook\.my\.id/);
});

test("PR-51: a failed store write keeps the old setup and the old business record", async () => {
  const ctx = setup();
  const connectTo = async () => {
    const { cookie, state } = await toMeta(ctx);
    await back(ctx, cookie, `code=c&state=${state}`);
    return post(ctx, cookie, { action: "choose", dataset: "444444444444441" });
  };
  const store = ctx.stores.get("tenant-toko-a")!;
  const record = () => ctx.platformDb.sqlite.prepare("SELECT client_business_id FROM meta_connections").all().map((row) => row.client_business_id);
  store.failWhen = /UPDATE stores SET meta_pixel_id/;
  const failed = await connectTo();
  assert.equal(failed.status, 400);
  assert.match(await failed.text(), /Belum tersimpan/);
  assert.deepEqual(record(), []);
  store.failWhen = null;
  assert.equal((await connectTo()).status, 200);
  const before = storeRow(ctx);
  ctx.graph.me = { id: "333333333333334", client_business_id: "700000000000002" };
  ctx.graph["700000000000002/owned_pixels"] = { data: [{ id: "444444444444441", name: "Lain" }] };
  ctx.graph["700000000000002/client_pixels"] = { data: [] };
  store.failWhen = /UPDATE stores SET meta_pixel_id/;
  assert.equal((await connectTo()).status, 400);
  store.failWhen = null;
  assert.deepEqual(record(), [BUSINESS]);
  assert.deepEqual(storeRow(ctx), before);
});

test("PR-52: no revoke while another store is choosing a Pixel of the same business; a late 190 for an old token marks nothing", async () => {
  const ctx = setup();
  const live = { ...ctx, deps: { ...ctx.deps, now: new Date() } };
  const a = await toMeta(ctx);
  await back(ctx, a.cookie, `code=c&state=${a.state}`);
  await post(ctx, a.cookie, { action: "choose", dataset: "444444444444441" });
  const store = ctx.stores.get("tenant-toko-a")!;
  await enqueueCapiEvent(store, { eventName: "PageView", eventId: "e-2", eventSourceUrl: "https://toko-a.test/", userData: {}, customData: {}, eventTime: 1 } as unknown as Parameters<typeof enqueueCapiEvent>[1]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ error: { code: 190, message: "expired" } }, { status: 400 })) as typeof fetch;
  try {
    await drainCapiOutbox(store, "444444444444441", "EAAB-token-before-the-reconnect");
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(storeRow(ctx).meta_auth_failed_at, null);

  const ticket = await createMetaConnectTicket(ctx.platformDb, { tenantId: "tenant-toko-b", returnOrigin: "https://toko-b.adsbook.my.id", credential: { id: 101, updatedAt: "2026-12-01" } });
  const cookie = cookieOf(await metaConnectGet(ctx.env, req(`${META_CONNECT_PAGE}?ticket=${ticket}`), live.deps));
  const dialog = new URL((await post(live, cookie, { action: "start" })).headers.get("location")!);
  await back(live, cookie, `code=c&state=${dialog.searchParams.get("state")}`);
  assert.deepEqual(await disconnectMeta(ctx.env, "tenant-toko-a", store, ctx.fetchImpl), { disconnected: true, revoked: false });
});

const SYSTEM_USER = "333333333333333";
const seconds = (date: Date) => Math.floor(date.getTime() / 1000);
const signed = (payload: Record<string, unknown>, secret = APP_SECRET) => {
  const body = Buffer.from(JSON.stringify({ algorithm: "HMAC-SHA256", issued_at: seconds(NOW), user_id: SYSTEM_USER, ...payload })).toString("base64url");
  return `${createHmac("sha256", secret).update(body).digest("base64url")}.${body}`;
};
const fromMeta = (value: string) => new Request(`${SITE}/api/platform/meta-connect/x`, { method: "POST", body: new URLSearchParams({ signed_request: value }) });
async function connected(...slugs: string[]) {
  const ctx = setup();
  for (const slug of slugs) {
    const { cookie, state } = await toMeta(ctx, slug);
    await back(ctx, cookie, `code=c&state=${state}`);
    await post(ctx, cookie, { action: "choose", dataset: "444444444444441" });
  }
  return ctx;
}
const connections = (ctx: Ctx) => ctx.platformDb.sqlite.prepare("SELECT tenant_id FROM meta_connections ORDER BY tenant_id").all().map((row) => (row as { tenant_id: string }).tenant_id);

test("PR-52: a callback Meta did not sign changes nothing", async () => {
  const ctx = await connected("toko-a");
  const before = storeRow(ctx);
  const good = signed({});
  const [signature, body] = good.split(".");
  const forged = [
    "", "x", signature, `.${body}`, `${good}.x`, signed({}, "another-secret"),
    `${signature}.${Buffer.from(JSON.stringify({ algorithm: "HMAC-SHA256", user_id: SYSTEM_USER })).toString("base64url")}`,
    signed({ algorithm: "none" }), signed({ user_id: "" }), signed({ user_id: "1 OR 1=1" }),
  ];
  for (const value of forged) {
    assert.equal((await metaDeauthorize(ctx.env, fromMeta(value), ctx.deps)).status, 400, value);
    assert.equal((await metaDataDeletion(ctx.env, fromMeta(value), ctx.deps)).status, 400, value);
  }
  assert.equal((await metaDataDeletion(ctx.env, fromMeta("a".repeat(20_000)), ctx.deps)).status, 400);
  const off = { ...ctx.env, PLATFORM_META_APP_SECRET: "" };
  assert.equal((await metaDataDeletion(off, fromMeta(signed({}, "")), ctx.deps)).status, 404, "no app secret, no endpoint");
  assert.deepEqual(storeRow(ctx), before);
  assert.deepEqual(connections(ctx), ["tenant-toko-a"]);
});

test("PR-52: access removed at Meta asks the seller to reconnect; another account or an older notice does not", async () => {
  const ctx = await connected("toko-a");
  const send = (payload: Record<string, unknown>) => metaDeauthorize(ctx.env, fromMeta(signed(payload)), ctx.deps);
  assert.equal((await send({ user_id: "999999999999999" })).status, 200);
  assert.equal((await send({ issued_at: seconds(NOW) - 60 })).status, 200);
  assert.equal(storeRow(ctx).meta_auth_failed_at, null);
  assert.equal((await send({})).status, 200);
  const row = storeRow(ctx);
  assert.equal(row.meta_auth_failed_at, NOW.toISOString());
  assert.equal(row.meta_pixel_id, "444444444444441", "the setup stays until the seller decides");
});

test("PR-52: a deletion request removes the login's data from every store of that account and answers with a readable status", async () => {
  const ctx = await connected("toko-a", "toko-b");
  const stale = await metaDataDeletion(ctx.env, fromMeta(signed({ user_id: "999999999999999" })), ctx.deps);
  assert.equal(stale.status, 200, "nothing stored for this account is also a finished request");
  assert.deepEqual(connections(ctx), ["tenant-toko-a", "tenant-toko-b"]);

  const response = await metaDataDeletion(ctx.env, fromMeta(signed({})), ctx.deps);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { url: string; confirmation_code: string };
  assert.match(body.confirmation_code, /^[0-9a-z]+$/);
  assert.equal(body.url, `${SITE}/platform/hapus-data-meta?code=${body.confirmation_code}`);
  for (const slug of ["toko-a", "toko-b"]) {
    const row = storeRow(ctx, slug);
    assert.deepEqual([row.meta_pixel_id, row.meta_capi_token, row.meta_dataset_name, row.meta_connection_source], [null, null, null, null], slug);
  }
  assert.deepEqual(connections(ctx), []);
  assert.equal(sessions(ctx).length, 0);

  const status = await metaDataDeletionStatus(ctx.env, new Request(body.url));
  const html = await status.text();
  assert.equal(status.status, 200);
  assert.match(html, /16 Desember 2026/);
  assert.ok(!html.includes(SYSTEM_USER));
  const wrong = `${body.confirmation_code.slice(0, -1)}${body.confirmation_code.endsWith("0") ? "1" : "0"}`;
  for (const code of [wrong, "", "<script>"]) {
    assert.equal((await metaDataDeletionStatus(ctx.env, new Request(`${SITE}/platform/hapus-data-meta?code=${encodeURIComponent(code)}`))).status, 404);
  }
});

test("PR-52: a deletion that could not finish is not confirmed, and the other store is still cleaned", async () => {
  const ctx = await connected("toko-a", "toko-b");
  const deps = { ...ctx.deps, openStore: async (id: string) => { if (id === "tenant-toko-a") throw new Error("store down"); return ctx.stores.get(id)!; } };
  assert.equal((await metaDataDeletion(ctx.env, fromMeta(signed({})), deps)).status, 500);
  assert.deepEqual(connections(ctx), ["tenant-toko-a"]);
  assert.equal(storeRow(ctx, "toko-b").meta_capi_token, null);
  assert.equal((await metaDataDeletion(ctx.env, fromMeta(signed({})), ctx.deps)).status, 200, "the retry finishes");
  assert.deepEqual(connections(ctx), []);
});

test("PR-52: a token typed by hand survives a deletion request for the old login", async () => {
  const ctx = await connected("toko-a");
  ctx.stores.get("tenant-toko-a")!.sqlite.exec("UPDATE stores SET meta_connection_source = 'manual', meta_capi_token = 'typed'");
  assert.equal((await metaDataDeletion(ctx.env, fromMeta(signed({})), ctx.deps)).status, 200);
  assert.equal(storeRow(ctx).meta_capi_token, "typed");
  assert.deepEqual(connections(ctx), []);
});

test("PR-52: only Meta's two callback paths pass the origin checks without an Origin", async () => {
  const guard = async (path: string, method = "POST") => {
    const request = prepareMetaCallbackRequest(new Request(`${SITE}${path}`, { method, headers: { "content-type": "application/x-www-form-urlencoded" } }));
    return { origin: request.headers.get("origin"), kind: (await platformGuard(request, new URL(request.url), {})).kind };
  };
  for (const path of META_SIGNED_PATHS) {
    assert.deepEqual(await guard(path), { origin: SITE, kind: "pass" });
    assert.deepEqual(await guard(path, "GET"), { origin: null, kind: "deny" });
  }
  assert.deepEqual(await guard(META_CONNECT_PAGE), { origin: null, kind: "deny" });
  assert.deepEqual(await guard("/api/platform/tenants"), { origin: null, kind: "deny" });
});

test("PR-50: a double click on Pakai answers success twice; a session cancelled meanwhile changes no record", async () => {
  const ctx = setup();
  const { cookie, state } = await toMeta(ctx);
  await back(ctx, cookie, `code=c&state=${state}`);
  const session = await sessionOf(ctx, cookie);
  const click = (dataset = "444444444444442") => metaConnectPost(ctx.env, req(META_CONNECT_PAGE, cookie, { session, action: "choose", dataset }), ctx.deps);
  const answers = await Promise.all([click(), click()]);
  assert.deepEqual(answers.map((response) => response.status), [200, 200]);
  for (const response of answers) assert.match(await response.text(), /Pixel Agensi/);
  assert.equal((await click()).status, 200, "a later repeat too");
  assert.equal((await click("444444444444441")).status, 400, "another Pixel is not what was saved");
  assert.equal(storeRow(ctx).meta_pixel_id, "444444444444442");

  // Reconnect to another business; the session disappears after it was read and before it is spent.
  ctx.graph.me = { id: "333333333333334", client_business_id: "700000000000002" };
  ctx.graph["700000000000002/owned_pixels"] = { data: [{ id: "444444444444443", name: "Lain" }] };
  ctx.graph["700000000000002/client_pixels"] = { data: [] };
  const again = await toMeta(ctx);
  await back(ctx, again.cookie, `code=c&state=${again.state}`);
  const form = { session: await sessionOf(ctx, again.cookie), action: "choose", dataset: "444444444444443" };
  const openStore = async (tenantId: string) => {
    ctx.platformDb.sqlite.exec("DELETE FROM meta_connect_sessions");
    return ctx.stores.get(tenantId)!;
  };
  assert.equal((await metaConnectPost(ctx.env, req(META_CONNECT_PAGE, again.cookie, form), { ...ctx.deps, openStore })).status, 400);
  assert.deepEqual(ctx.platformDb.sqlite.prepare("SELECT client_business_id FROM meta_connections").all().map((row) => row.client_business_id), [BUSINESS]);
});

test("PR-53: a disconnect that stops halfway can be tried again; no revoke while another store is exchanging its code", async () => {
  const ctx = await connected("toko-a");
  const store = ctx.stores.get("tenant-toko-a")!;
  store.failWhen = /UPDATE stores SET meta_pixel_id = NULL/;
  await assert.rejects(disconnectMeta(ctx.env, "tenant-toko-a", store, ctx.fetchImpl));
  store.failWhen = null;
  assert.deepEqual(connections(ctx), ["tenant-toko-a"]);
  assert.equal(storeRow(ctx).meta_connection_source, "login");
  await toMeta(ctx, "toko-b");
  ctx.platformDb.sqlite.prepare("UPDATE meta_connect_sessions SET stage = 'exchange', expires_at = '2999-01-01' WHERE tenant_id = 'tenant-toko-b'").run();
  assert.deepEqual(await disconnectMeta(ctx.env, "tenant-toko-a", store, ctx.fetchImpl), { disconnected: true, revoked: false });
  assert.deepEqual(connections(ctx), []);
});
