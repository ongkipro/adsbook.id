// T-18: the tenant store engine, the D1 adapter and the Worker-side migration
// protocol (MULTI-TENANT-DESIGN.md §4.4, docs/spec/15 MIG-1/MIG-2), on the
// real inherited chain in node:sqlite.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import { deleteOrdersReleasingReservations, updateAdminOrderShippingStatuses } from "../lib/order-lifecycle.ts";
import { persistOrder, recordAbandonedOrder } from "../lib/order-persistence.ts";
import { splitMigrationStatements } from "../lib/schema-version.ts";
import { ensureControlPlane } from "./control-plane.ts";
import {
  applyMigrationFile,
  readLedger,
  TENANT_STORE_PROTOCOL,
  TenantStoreEngine,
  type MigrationFile,
  type SchemaState,
  type StoreKv,
} from "./store-core.ts";
import {
  createTenantDb,
  ensureTenantSchema,
  openTenantDb,
  restoreTenant,
  TenantUnavailableError,
  type TenantStoreStub,
} from "./tenant-db.ts";
import { createNodeStorage } from "./testing/node-storage.ts";
import { createSqliteD1, type SqliteD1 } from "./testing/sqlite-d1.ts";

const tenantDir = new URL("../db/migrations/", import.meta.url);
const CHAIN: MigrationFile[] = readdirSync(tenantDir)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => ({ name, sql: readFileSync(new URL(name, tenantDir), "utf8") }));
const platformDir = new URL("./migrations/", import.meta.url);
const PLATFORM_CHAIN: MigrationFile[] = readdirSync(platformDir)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => ({ name, sql: readFileSync(new URL(name, platformDir), "utf8") }));

const N = CHAIN.length - 1; // release N bundles 0000…0078; release N+1 adds 0079

const ref = (tenantId: string, cacheVersion = 1) => ({ tenantId, cacheVersion });

function memoryKv(): StoreKv & { values: Map<string, unknown> } {
  const values = new Map<string, unknown>();
  return { values, get: (key) => values.get(key), put: (key, value) => void values.set(key, value), delete: (key) => void values.delete(key) };
}

/** A store as one Durable Object: one engine, single-threaded, structured-clone at the boundary. */
function objectFor(storage = createNodeStorage(), kv = memoryKv(), chain: readonly MigrationFile[] = CHAIN) {
  const engine = new TenantStoreEngine(storage, kv, chain, splitMigrationStatements);
  const calls: string[] = [];
  const hop = async <T>(name: string, run: () => T): Promise<T> => {
    calls.push(name);
    await new Promise((resolve) => setImmediate(resolve)); // another request may interleave here
    return structuredClone(run());
  };
  const stub: TenantStoreStub = {
    query: (protocol, statement, raw) => hop("query", () => (engine.checkProtocol(protocol), engine.query(structuredClone(statement), raw))),
    batch: (protocol, statements) => hop("batch", () => (engine.checkProtocol(protocol), engine.batch(structuredClone(statements)))),
    schemaState: (protocol) => hop("schemaState", () => (engine.checkProtocol(protocol), engine.schemaState())),
    prepareMigration: (protocol) => hop("prepareMigration", () => (engine.checkProtocol(protocol), { bookmark: `bm-${readLedger(storage).length}`, state: engine.schemaState() })),
    applyMigrations: (protocol, target, bookmarkId) => hop("applyMigrations", () => (engine.checkProtocol(protocol), engine.applyMigrations(target, bookmarkId))),
  };
  return { storage, kv, engine, stub, calls };
}

/** A store already at `files` of the chain, as a previous release left it. */
function storeAt(files: number) {
  const storage = createNodeStorage();
  for (const file of CHAIN.slice(0, files)) applyMigrationFile(storage, file, splitMigrationStatements);
  return storage;
}

async function platform(...tenants: string[]): Promise<SqliteD1> {
  const db = createSqliteD1();
  await ensureControlPlane(db, PLATFORM_CHAIN);
  for (const id of tenants) {
    db.sqlite.prepare("INSERT INTO tenants (id, slug, owner_email, status, schema_version, created_at) VALUES (?, ?, ?, 'active', ?, '2026-11-16')").run(id, id, `${id}@example.test`, N);
  }
  return db;
}

const statusOf = (db: SqliteD1, id: string) => (db.sqlite.prepare("SELECT status, schema_version FROM tenants WHERE id = ?").get(id) as { status: string; schema_version: number });

test("two tenants migrate N → N+1 concurrently, each file applied once per tenant", async () => {
  const db = await platform("t-a", "t-b");
  const a = objectFor(storeAt(N));
  const b = objectFor(storeAt(N));
  // Three isolates per tenant (separate per-isolate maps) racing the same upgrade.
  const results = await Promise.all(
    [a, b].flatMap(({ stub }, index) =>
      [1, 2, 3].map(() => ensureTenantSchema(db, stub, ref(index === 0 ? "t-a" : "t-b"), CHAIN.length, { ready: new Map() })),
    ),
  );
  assert.ok(results.every((state) => state.applied === CHAIN.length));
  for (const store of [a, b]) {
    const ledger = readLedger(store.storage);
    assert.equal(ledger.length, CHAIN.length);
    assert.equal(new Set(ledger).size, ledger.length, "a file applied twice");
  }
  const bookmarks = db.sqlite.prepare("SELECT tenant_id, schema_version, COUNT(*) AS n FROM migration_bookmarks GROUP BY tenant_id, schema_version").all();
  assert.deepEqual(bookmarks.map((row) => ({ ...row })), [
    { tenant_id: "t-a", schema_version: N, n: 1 },
    { tenant_id: "t-b", schema_version: N, n: 1 },
  ]);
  assert.equal(statusOf(db, "t-a").schema_version, CHAIN.length);
  assert.equal(statusOf(db, "t-b").schema_version, CHAIN.length);
});

test("a request never waits on another request's schema check; once one answer is in, the isolate stops asking", async () => {
  const db = await platform("t-a");
  const a = objectFor(storeAt(CHAIN.length));
  const ready = new Map<string, SchemaState>();
  // Workers resumes an awaited promise in the request that settled it, so a
  // shared check in progress let one request continue inside another
  // ("Cannot perform I/O on behalf of a different request"). Hold the first
  // request inside its check: the second must finish on its own.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let asked = 0;
  const stub: TenantStoreStub = {
    ...a.stub,
    schemaState: async (protocol) => {
      asked += 1;
      if (asked === 1) await held;
      return a.stub.schemaState(protocol);
    },
  };
  const first = ensureTenantSchema(db, stub, ref("t-a"), CHAIN.length, { ready });
  const second = ensureTenantSchema(db, stub, ref("t-a"), CHAIN.length, { ready });
  const winner = await Promise.race([
    second.then(() => "second"),
    new Promise((resolve) => setTimeout(() => resolve("waited on the first request"), 1_000)),
  ]);
  assert.equal(winner, "second");
  assert.equal(ready.get(`t-a\u00001\u0000${CHAIN.length}`)?.applied, CHAIN.length, "the cache holds the state, not a promise");
  release();
  await first;
  assert.equal(asked, 2);
  // Once an answer is in, a later request is served from it.
  await Promise.all(Array.from({ length: 10 }, () => ensureTenantSchema(db, stub, ref("t-a"), CHAIN.length, { ready })));
  assert.equal(asked, 2, "no call after the first answer");
});
test("a failed bookmark write starts no migration; a delayed one starts it only after the write", async () => {
  const failing = await platform("t-a");
  failing.failWhen = /migration_bookmarks/;
  const a = objectFor(storeAt(N));
  await assert.rejects(
    ensureTenantSchema(failing, a.stub, ref("t-a"), CHAIN.length, { ready: new Map() }),
    (error: unknown) => error instanceof TenantUnavailableError && error.reason === "bookmark",
  );
  assert.equal(readLedger(a.storage).length, N, "migrated without a stored bookmark");
  assert.equal(a.calls.includes("applyMigrations"), false);

  const delayed = await platform("t-b");
  const b = objectFor(storeAt(N));
  const order: string[] = [];
  const original = delayed.prepare.bind(delayed);
  delayed.prepare = ((sql: string) => {
    const statement = original(sql);
    if (!/migration_bookmarks/.test(sql)) return statement;
    const bind = statement.bind.bind(statement);
    return Object.assign(statement, {
      bind: (...values: unknown[]) => {
        const bound = bind(...values);
        return Object.assign(bound, {
          run: async () => {
            await new Promise((resolve) => setTimeout(resolve, 30));
            order.push(`bookmark written (store at ${readLedger(b.storage).length})`);
            return original(sql).bind(...values).run();
          },
        });
      },
    });
  }) as typeof delayed.prepare;
  await ensureTenantSchema(delayed, b.stub, ref("t-b"), CHAIN.length, { ready: new Map() });
  assert.deepEqual(order, [`bookmark written (store at ${N})`]);
  assert.equal(readLedger(b.storage).length, CHAIN.length);
});

test("a failing migration puts that tenant in recovery and leaves the other serving", async () => {
  const db = await platform("t-a", "t-b");
  const bad: MigrationFile = { name: `${String(CHAIN.length).padStart(4, "0")}_bad.sql`, sql: "CREATE TABLE half_done (id INTEGER);\nINSERT INTO nowhere VALUES (1);" };
  const a = objectFor(storeAt(CHAIN.length), memoryKv(), [...CHAIN, bad]);
  const b = objectFor(storeAt(CHAIN.length), memoryKv(), [...CHAIN, { name: bad.name, sql: "CREATE TABLE fine (id INTEGER);" }]);
  await assert.rejects(
    ensureTenantSchema(db, a.stub, ref("t-a"), CHAIN.length + 1, { ready: new Map() }),
    (error: unknown) => error instanceof TenantUnavailableError && error.reason === "migration",
  );
  await ensureTenantSchema(db, b.stub, ref("t-b"), CHAIN.length + 1, { ready: new Map() });
  assert.equal(statusOf(db, "t-a").status, "recovery");
  assert.equal(statusOf(db, "t-b").status, "active");
  const event = db.sqlite.prepare("SELECT kind, actor, detail_json FROM tenant_events WHERE tenant_id = 't-a'").get() as { kind: string; actor: string; detail_json: string };
  assert.equal(event.kind, "migration_failed");
  assert.match(event.detail_json, /nowhere/);
  // The failed file left nothing behind, and the other tenant still answers queries.
  assert.equal(readLedger(a.storage).length, CHAIN.length);
  assert.equal(a.storage.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'half_done'").get()?.n, 0);
  assert.equal(await createTenantDb(b.stub).prepare("SELECT COUNT(*) AS n FROM fine").first("n"), 0);
  // No automatic retry while in recovery.
  await assert.rejects(
    ensureTenantSchema(db, a.stub, ref("t-a"), CHAIN.length + 1, { ready: new Map() }),
    (error: unknown) => error instanceof TenantUnavailableError && error.reason === "recovery",
  );
});

test("a restore is recorded in PLATFORM_DB first; the restarted store is not migrated again", async () => {
  const db = await platform("t-a");
  const store = objectFor(storeAt(N));
  const calls: string[] = [];
  const stub = {
    ...store.stub,
    prepareRestore: async (_protocol: number, bookmark: string) => (calls.push(`prepareRestore ${bookmark}`), { undo: "bm-undo" }),
    restart: async () => {
      calls.push("restart");
      throw new Error("aborted"); // what ctx.abort() looks like to the caller
    },
  };
  const { undo, state } = await restoreTenant(db, () => stub, "t-a", "bm-before", "owner@example.test", new Date("2026-11-16T06:00:00.000Z"));
  assert.equal(undo, "bm-undo");
  assert.equal(state.applied, N, "a fresh read after the restart");
  assert.deepEqual(calls, ["prepareRestore bm-before", "restart"]);
  const tenant = db.sqlite.prepare("SELECT status, cache_version FROM tenants WHERE id = 't-a'").get() as { status: string; cache_version: number };
  assert.deepEqual({ ...tenant }, { status: "recovery", cache_version: 2 });
  const events = db.sqlite.prepare("SELECT kind, actor, detail_json FROM tenant_events WHERE tenant_id = 't-a' ORDER BY id").all() as Array<{ kind: string; actor: string; detail_json: string }>;
  assert.deepEqual(
    events.map((event) => ({ kind: event.kind, actor: event.actor, detail: JSON.parse(event.detail_json) })),
    [
      { kind: "restore_requested", actor: "owner@example.test", detail: { bookmark: "bm-before" } },
      { kind: "restore_armed", actor: "owner@example.test", detail: { bookmark: "bm-before", undo: "bm-undo" } },
      {
        kind: "restore_readback",
        actor: "owner@example.test",
        detail: {
          bookmark: "bm-before",
          undo: "bm-undo",
          applied: N,
          bundled: CHAIN.length,
          history_unknown: false,
          recovery: false,
          reader_floor: state.readerFloor,
          protocol: TENANT_STORE_PROTOCOL,
        },
      },
      {
        kind: "restore_sessions_revoked",
        actor: "owner@example.test",
        // Counts for the sign-in tables this store (migrated to N) has; the challenge table arrives with T-57.
        detail: { handoffs: 0, admin_sessions: 0, ...(CHAIN.slice(0, N).some((file) => /admin_login_challenges/.test(file.sql)) ? { admin_login_challenges: 0 } : {}) },
      },
    ],
  );
  // While PLATFORM_DB says recovery the gate answers 503 before any store call;
  // the platform cron opens active tenants only. Neither path migrates it.
  const active = db.sqlite.prepare("SELECT id FROM tenants WHERE status = 'active'").all();
  assert.deepEqual(active, []);
  assert.equal(readLedger(store.storage).length, N);
});

test("a restore arms nothing when the control-plane fence cannot be written, and reports a store that does not come back", async () => {
  const db = await platform("t-a");
  const store = objectFor(storeAt(N));
  const armed: string[] = [];
  const stub = {
    ...store.stub,
    prepareRestore: async (_protocol: number, bookmark: string) => (armed.push(bookmark), { undo: "bm-undo" }),
    restart: async () => undefined,
  };
  db.failWhen = /UPDATE tenants SET status = 'recovery'/;
  await assert.rejects(restoreTenant(db, () => stub, "t-a", "bm-before", "owner@example.test"));
  assert.deepEqual(armed, [], "armed before the tenant was fenced");
  db.failWhen = null;
  const silent = { ...stub, schemaState: async () => { throw new Error("object gone"); } };
  await assert.rejects(
    restoreTenant(db, () => silent, "t-a", "bm-before", "owner@example.test"),
    (error: unknown) => error instanceof TenantUnavailableError && error.reason === "protocol",
  );
});

test("after the restart the state is read on a fresh stub; a fresh stub that cannot answer keeps the tenant fenced", async () => {
  const store = objectFor(storeAt(N));
  const ABORT = "Application called abort() to reset Durable Object.";
  // The stub that carried the restart is broken afterwards, as workerd leaves it
  // (reproduced by the scratch rehearsal harness): every later call fails.
  const restarted = () => {
    let aborted = false;
    const calls: string[] = [];
    const stub: TenantStoreStub = {
      ...store.stub,
      schemaState: async (protocol) => (calls.push("schemaState"), aborted ? Promise.reject(new Error(ABORT)) : store.stub.schemaState(protocol)),
      prepareRestore: async () => (calls.push("prepareRestore"), { undo: "bm-undo" }),
      restart: async () => {
        calls.push("restart");
        aborted = true;
        throw new Error(ABORT);
      },
    };
    return { stub, calls };
  };
  const fenced = (db: SqliteD1) => ({
    tenant: { ...(db.sqlite.prepare("SELECT status, cache_version FROM tenants WHERE id = 't-a'").get() as object) },
    events: (db.sqlite.prepare("SELECT kind FROM tenant_events WHERE tenant_id = 't-a' ORDER BY id").all() as Array<{ kind: string }>).map((e) => e.kind),
  });
  const expectedFence = { tenant: { status: "recovery", cache_version: 2 }, events: ["restore_requested", "restore_armed"] };

  // The object came back: a fresh stub answers, so the restore is reported done.
  const db = await platform("t-a");
  const first = restarted();
  const opened: TenantStoreStub[] = [];
  const open = () => {
    const stub = opened.length === 0 ? first.stub : store.stub;
    opened.push(stub);
    return stub;
  };
  const { undo, state } = await restoreTenant(db, open, "t-a", "bm-before", "owner@example.test");
  assert.equal(undo, "bm-undo");
  assert.equal(state.applied, N, "the state came from the fresh stub");
  assert.equal(opened.length, 3, "one stub for the restore, new ones for the read and the revocation after it");
  assert.equal(opened[1], store.stub);
  assert.equal(opened[2], store.stub);
  assert.deepEqual(first.calls, ["prepareRestore", "restart"], "the restarted stub is never read again");
  assert.deepEqual(
    fenced(db),
    { ...expectedFence, events: [...expectedFence.events, "restore_readback", "restore_sessions_revoked"] },
    "ordering and fence unchanged; the readback is audited; nothing reopens the tenant",
  );

  // The object did not come back: the fresh read fails, the protocol error stands, the fence stays.
  const db2 = await platform("t-a");
  const second = restarted();
  const gone: TenantStoreStub = { ...store.stub, schemaState: async () => { throw new Error("object gone"); } };
  let opens = 0;
  await assert.rejects(
    restoreTenant(db2, () => (opens++ === 0 ? second.stub : gone), "t-a", "bm-before", "owner@example.test"),
    (error: unknown) => error instanceof TenantUnavailableError && error.reason === "protocol" && /store did not answer after restart: object gone/.test(error.message),
  );
  assert.equal(opens, 2);
  assert.deepEqual(second.calls, ["prepareRestore", "restart"]);
  assert.deepEqual(fenced(db2), expectedFence, "an unreachable store leaves no readback row");
});

test("a readback that cannot be audited fails the restore call: the tenant stays fenced, nothing is armed or restarted again", async (t) => {
  const db = await platform("t-a");
  const store = objectFor(storeAt(N));
  const calls: string[] = [];
  const stub: TenantStoreStub = {
    ...store.stub,
    prepareRestore: async () => (calls.push("prepareRestore"), { undo: "bm-undo" }),
    restart: async () => {
      calls.push("restart");
      throw new Error("Application called abort() to reset Durable Object.");
    },
  };
  let opens = 0;
  const open = () => {
    // The fresh stub is opened after restore_armed is written and before the
    // readback: from here every tenant_events insert fails.
    if (opens++ === 1) db.failWhen = /INSERT INTO tenant_events/;
    return stub;
  };
  const logged = t.mock.method(console, "error", () => undefined);
  await assert.rejects(restoreTenant(db, open, "t-a", "bm-before", "owner@example.test"), /injected failure/);
  db.failWhen = null;
  assert.equal(opens, 2);
  assert.deepEqual(calls, ["prepareRestore", "restart"], "no second arm and no second restart");
  const tenant = { ...(db.sqlite.prepare("SELECT status, cache_version FROM tenants WHERE id = 't-a'").get() as object) };
  assert.deepEqual(tenant, { status: "recovery", cache_version: 2 }, "still fenced; never reopened");
  const kinds = (db.sqlite.prepare("SELECT kind FROM tenant_events WHERE tenant_id = 't-a' ORDER BY id").all() as Array<{ kind: string }>).map((e) => e.kind);
  assert.deepEqual(kinds, ["restore_requested", "restore_armed"]);
  const lines = logged.mock.calls.map((call) => call.arguments);
  assert.equal(lines.length, 1);
  assert.equal(lines[0][0], "tenant-restore-readback-unrecorded");
  assert.deepEqual(
    { ...(lines[0][1] as Record<string, unknown>), message: "…" },
    {
      tenant_id: "t-a",
      bookmark: "bm-before",
      undo: "bm-undo",
      applied: N,
      bundled: CHAIN.length,
      history_unknown: false,
      recovery: false,
      reader_floor: 0,
      protocol: TENANT_STORE_PROTOCOL,
      message: "…",
    },
    "the observation survives in the error log line",
  );
});

test("T-57: a restore revokes every sign-in it could bring back — this tenant's sessions, challenges and handoffs only", async (t) => {
  const db = await platform("t-a", "t-b");
  const store = objectFor(storeAt(CHAIN.length));
  const at = "2026-11-23T00:00:00.000Z";
  // What the restore point brings back: two sessions and a pending two-step challenge.
  // The challenge table comes with T-57's migration; on a chain without it the test creates it as 0085 does.
  await store.stub.batch(TENANT_STORE_PROTOCOL, [
    { sql: "CREATE TABLE IF NOT EXISTS admin_login_challenges (token_hash TEXT PRIMARY KEY NOT NULL, credential_id INTEGER NOT NULL, credential_updated_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, expires_at TEXT NOT NULL, created_at TEXT NOT NULL)", args: [] },
    { sql: "INSERT INTO admin_sessions (jti, username, role, credential_updated_at, expires_at, created_at) VALUES ('s1', 'owner@t-a.test', 'owner', ?, '2099-01-01', ?), ('s2', 'cs', 'customer_service', ?, '2099-01-01', ?)", args: [at, at, at, at] },
    { sql: "INSERT INTO admin_login_challenges (token_hash, credential_id, credential_updated_at, attempts, expires_at, created_at) VALUES ('c1', 1, ?, 0, '2099-01-01', ?)", args: [at, at] },
  ]);
  const handoff = (hash: string, tenant: string, used: string | null) =>
    db.sqlite.prepare("INSERT INTO handoff_tokens (token_hash, tenant_id, purpose, host, expires_at, used_at) VALUES (?, ?, 'login', 'x', '2099-01-01', ?)").run(hash, tenant, used);
  handoff("h-open", "t-a", null);
  handoff("h-spent", "t-a", "2026-11-01T00:00:00.000Z");
  handoff("h-other", "t-b", null);
  const stub: TenantStoreStub = { ...store.stub, prepareRestore: async () => ({ undo: "bm-undo" }), restart: async () => { throw new Error("aborted"); } };

  const now = new Date("2026-11-23T01:00:00.000Z");
  await restoreTenant(db, () => stub, "t-a", "bm-before", "owner@example.test", now);

  const count = async (table: string) => Number((await store.stub.query(TENANT_STORE_PROTOCOL, { sql: `SELECT COUNT(*) AS n FROM ${table}`, args: [] }, false)).results[0].n);
  assert.equal(await count("admin_sessions"), 0);
  assert.equal(await count("admin_login_challenges"), 0);
  const handoffs = db.sqlite.prepare("SELECT token_hash, used_at FROM handoff_tokens ORDER BY token_hash").all().map((row) => ({ ...(row as object) }));
  assert.deepEqual(handoffs, [
    { token_hash: "h-open", used_at: now.toISOString() },
    { token_hash: "h-other", used_at: null },
    { token_hash: "h-spent", used_at: "2026-11-01T00:00:00.000Z" },
  ], "this tenant's unspent handoff is spent; a spent one keeps its time; another tenant's is untouched");
  const last = db.sqlite.prepare("SELECT kind, detail_json FROM tenant_events WHERE tenant_id = 't-a' ORDER BY id DESC LIMIT 1").get() as { kind: string; detail_json: string };
  assert.equal(last.kind, "restore_sessions_revoked");
  assert.deepEqual(JSON.parse(last.detail_json), { handoffs: 1, admin_sessions: 2, admin_login_challenges: 1 }, "counts only");
  assert.deepEqual({ ...(db.sqlite.prepare("SELECT status FROM tenants WHERE id = 't-a'").get() as object) }, { status: "recovery" }, "still fenced");

  // A restore point that predates the challenge table: it is skipped, not an error.
  const older = objectFor(storeAt(N));
  await older.stub.query(TENANT_STORE_PROTOCOL, { sql: "DROP TABLE IF EXISTS admin_login_challenges", args: [] }, false);
  const db2 = await platform("t-a");
  const olderStub: TenantStoreStub = { ...older.stub, prepareRestore: async () => ({ undo: "u" }), restart: async () => { throw new Error("aborted"); } };
  await restoreTenant(db2, () => olderStub, "t-a", "bm", "owner@example.test", now);
  const revoked = db2.sqlite.prepare("SELECT detail_json FROM tenant_events WHERE kind = 'restore_sessions_revoked'").get() as { detail_json: string };
  assert.deepEqual(JSON.parse(revoked.detail_json), { handoffs: 0, admin_sessions: 0 });

  // A revocation that cannot finish fails the call and the tenant stays fenced.
  const db3 = await platform("t-a");
  const failing: TenantStoreStub = { ...stub, batch: async () => { throw new Error("store write failed"); } };
  const logged = t.mock.method(console, "error", () => undefined);
  await assert.rejects(restoreTenant(db3, () => failing, "t-a", "bm-before", "owner@example.test", now), /store write failed/);
  assert.equal(logged.mock.calls[0].arguments[0], "tenant-restore-revoke-failed");
  assert.deepEqual({ ...(db3.sqlite.prepare("SELECT status FROM tenants WHERE id = 't-a'").get() as object) }, { status: "recovery" });
  const kinds = (db3.sqlite.prepare("SELECT kind FROM tenant_events WHERE tenant_id = 't-a' ORDER BY id").all() as Array<{ kind: string }>).map((e) => e.kind);
  assert.deepEqual(kinds, ["restore_requested", "restore_armed", "restore_readback"], "no revocation is recorded that did not happen");
});

test("a state another release changed between calls is checked again before it is accepted", async () => {
  const db = await platform("t-a");
  const store = objectFor(storeAt(N));
  // The first read says "behind"; by the prepare, a newer release has applied a contraction.
  const stub: TenantStoreStub = {
    ...store.stub,
    prepareMigration: async (protocol) => {
      const prepared = await store.stub.prepareMigration(protocol);
      return { ...prepared, state: { ...prepared.state, applied: CHAIN.length + 1, readerFloor: CHAIN.length + 1 } };
    },
  };
  await assert.rejects(
    ensureTenantSchema(db, stub, ref("t-a"), CHAIN.length, { ready: new Map() }),
    (error: unknown) => error instanceof TenantUnavailableError && error.reason === "history",
  );
});

test("no module-level value holds a promise across requests (a request must not await another request's work)", () => {
  // Workers resumes an awaited promise in the request that settled it (workerd #8228): a module-level
  // promise, or a Map/WeakMap/Record of them, shared across requests is how "Cannot perform I/O on
  // behalf of a different request" reached CI. Cache finished values instead.
  // lazy: a text scan of each top-level `const`/`let` statement (multi-line included), not a type
  // check; class fields and closures are not seen. Upgrade path: a TypeScript checker pass.
  // Allowed, each with the evidence that keeps it safe (the evidence must match at least twice):
  // keyed on the request's own `locals`; filled only in the browser (a React effect and a typed search).
  const PER_REQUEST = new Map([
    ["src/lib/catalog.ts:catalogByRequest", /catalogByRequest\.(get|set)\(locals[,)]/g],
    ["src/components/admin/ProductForm.tsx:taxonomyRows", /useEffect\(\(\) => \{\n\s+loadTaxonomy\(\)|searchTaxonomy\(await loadTaxonomy\(\)/g],
  ]);
  const files = (readdirSync("src", { recursive: true }) as string[])
    .map((file) => `src/${file.replaceAll("\\", "/")}`)
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && !/(?:^|\/)testing(?:\/|\.tsx?$)/.test(file));
  const offenders: string[] = [];
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const head = /^(?:export )?(?:const|let|var) (\w+)/.exec(lines[index]);
      if (!head) continue;
      // The statement runs until the next line that starts a new top-level statement.
      let end = index + 1;
      while (end < lines.length && (lines[end] === "" || /^[\s})\]>.]/.test(lines[end]))) end += 1;
      const statement = lines.slice(index, end).join("\n");
      const initializer = statement.slice(statement.indexOf("=") + 1).trimStart();
      // A function is not a stored promise, whatever it returns; an async function called on the spot is.
      const invokedAsync = /\basync\b/.test(initializer) && /\)\s*\([^)]*\)\s*;?\s*$/.test(statement.trim());
      if (!invokedAsync && /^(async\s+)?(function\b|\([^)]*\)\s*(:[^=]+)?=>|\w+\s*=>)/.test(initializer)) continue;
      if (!invokedAsync && !/\bPromise\b/.test(statement)) continue;
      const name = `${file}:${head[1]}`;
      const perRequest = PER_REQUEST.get(name);
      const source = readFileSync(file, "utf8");
      if (perRequest && (source.match(perRequest) ?? []).length >= 2) {
        // ProductForm: the evidence also means no other caller can reach the cache.
        if (head[1] !== "taxonomyRows" || (source.match(/loadTaxonomy\(\)/g) ?? []).length === 2) continue;
      }
      offenders.push(name);
    }
  }
  assert.deepEqual(offenders, []);
  assert.ok(files.includes("src/platform/tenant-db.ts") && files.includes("src/lib/catalog.ts"), "the scan reached the sources");
});
test("an isolate checks a tenant again when its generation moves (restore, re-activation)", async () => {
  const db = await platform("t-a");
  const store = objectFor(storeAt(CHAIN.length));
  const ready = new Map<string, SchemaState>();
  await ensureTenantSchema(db, store.stub, ref("t-a", 1), CHAIN.length, { ready });
  await ensureTenantSchema(db, store.stub, ref("t-a", 1), CHAIN.length, { ready });
  assert.deepEqual(store.calls, ["schemaState"]);
  await ensureTenantSchema(db, store.stub, ref("t-a", 2), CHAIN.length, { ready });
  assert.deepEqual(store.calls, ["schemaState", "schemaState"]);
});

test("a store whose own recovery guard is up puts the tenant in recovery in PLATFORM_DB too", async () => {
  const db = await platform("t-a");
  const kv = memoryKv();
  kv.put("recovery", true); // the migration failed, but the D1 write after it was lost
  const store = objectFor(storeAt(CHAIN.length), kv);
  await assert.rejects(
    ensureTenantSchema(db, store.stub, ref("t-a"), CHAIN.length, { ready: new Map() }),
    (error: unknown) => error instanceof TenantUnavailableError && error.reason === "recovery",
  );
  assert.equal(statusOf(db, "t-a").status, "recovery");
  const event = db.sqlite.prepare("SELECT detail_json FROM tenant_events WHERE tenant_id = 't-a'").get() as { detail_json: string };
  assert.equal(JSON.parse(event.detail_json).reconciled, true);
});

test("a retried upgrade stores the latest attempt's bookmark, not an older one", async () => {
  const db = await platform("t-a");
  db.sqlite.exec(`INSERT INTO migration_bookmarks (tenant_id, schema_version, bookmark, at) VALUES ('t-a', ${N}, 'bm-days-old', '2026-11-01T00:00:00.000Z')`);
  const store = objectFor(storeAt(N));
  await ensureTenantSchema(db, store.stub, ref("t-a"), CHAIN.length, { ready: new Map() });
  const row = db.sqlite.prepare("SELECT bookmark FROM migration_bookmarks WHERE tenant_id = 't-a'").get() as { bookmark: string };
  assert.equal(row.bookmark, `bm-${N}`);
});

test("an object on an older bundle never reports a lower version as done", async () => {
  const db = await platform("t-a");
  const store = objectFor(storeAt(N), memoryKv(), CHAIN.slice(0, N));
  await assert.rejects(
    ensureTenantSchema(db, store.stub, ref("t-a"), CHAIN.length, { ready: new Map() }),
    (error: unknown) => error instanceof TenantUnavailableError && error.reason === "protocol",
  );
  assert.equal(statusOf(db, "t-a").status, "active", "an old object is not a failed migration");
  assert.equal(readLedger(store.storage).length, N);
});

test("after a contraction, an older release is refused for that tenant; an expansion-only store is served", async () => {
  const db = await platform("t-a");
  const contraction: MigrationFile = {
    name: `${String(CHAIN.length).padStart(4, "0")}_drop_old_column.sql`,
    sql: "-- adsbook:contract\nCREATE TABLE contracted (id INTEGER);",
  };
  const store = objectFor(storeAt(CHAIN.length), memoryKv(), [...CHAIN, contraction]);
  await ensureTenantSchema(db, store.stub, ref("t-a"), CHAIN.length + 1, { ready: new Map() });
  assert.equal(store.engine.schemaState().readerFloor, CHAIN.length + 1);
  // Rolled back to the release before the contraction: refused, not served on a shape it cannot read.
  await assert.rejects(
    ensureTenantSchema(db, store.stub, ref("t-a", 2), CHAIN.length, { ready: new Map() }),
    (error: unknown) => error instanceof TenantUnavailableError && error.reason === "history",
  );
});

test("a rollback to release N keeps tenants already on N+1 serving", async () => {
  const db = await platform("t-a", "t-b");
  const a = objectFor(storeAt(CHAIN.length), memoryKv(), CHAIN.slice(0, N));
  const b = objectFor(storeAt(N), memoryKv(), CHAIN.slice(0, N));
  for (const [id, store] of [["t-a", a], ["t-b", b]] as const) {
    const state = await ensureTenantSchema(db, store.stub, ref(id), N, { ready: new Map() });
    assert.ok(state.applied >= N);
    assert.equal(store.calls.includes("applyMigrations"), false, `${id} migrated on rollback`);
    assert.equal(await createTenantDb(store.stub).prepare("SELECT COUNT(*) AS n FROM orders").first("n"), 0);
  }
  // An unknown history is refused for that tenant only.
  const odd = objectFor(storeAt(3), memoryKv(), [CHAIN[0], CHAIN[1], { name: "0002_other.sql", sql: "SELECT 1;" }]);
  await assert.rejects(
    ensureTenantSchema(db, odd.stub, ref("t-b"), 3, { ready: new Map() }),
    (error: unknown) => error instanceof TenantUnavailableError && error.reason === "history",
  );
});

test("a store on another protocol version is a 503 for its tenant, not a crash", async () => {
  const db = await platform("t-a");
  const stub: TenantStoreStub = {
    ...objectFor(storeAt(CHAIN.length)).stub,
    schemaState: async () => {
      throw new Error(`TENANT_STORE_PROTOCOL_MISMATCH: worker ${TENANT_STORE_PROTOCOL}, store ${TENANT_STORE_PROTOCOL + 1}`);
    },
  };
  await assert.rejects(
    ensureTenantSchema(db, stub, ref("t-a"), CHAIN.length, { ready: new Map() }),
    (error: unknown) => error instanceof TenantUnavailableError && error.reason === "protocol",
  );
});

test("openTenantDb reaches the tenant's store by its id with the APAC hint, and refuses without bindings", async () => {
  const db = await platform("t-a");
  const store = objectFor(storeAt(CHAIN.length));
  const asked: unknown[] = [];
  const tenantDb = await openTenantDb(
    { PLATFORM_DB: db, TENANT_STORE: { getByName: (name: string, options: unknown) => (asked.push([name, options]), store.stub) } },
    ref("t-a"),
    CHAIN.length,
    { ready: new Map() },
  );
  assert.deepEqual(asked, [["t-a", { locationHint: "apac-se" }]]);
  assert.equal(await tenantDb.prepare("SELECT COUNT(*) AS n FROM stores").first("n"), 0);
  await assert.rejects(openTenantDb({ PLATFORM_DB: db }, ref("t-a"), CHAIN.length), TenantUnavailableError);
});

test("a store being reset (a deploy) is retried once on a fresh stub; an overloaded or protocol failure is not", async () => {
  const db = await platform("t-a");
  const good = objectFor(storeAt(CHAIN.length)).stub;
  const failing = (error: Error): TenantStoreStub => ({ ...good, schemaState: async () => { throw error; } });
  const reset = Object.assign(new Error("Durable Object reset because its code was updated."), { retryable: true });
  const overloaded = Object.assign(new Error("Durable Object is overloaded."), { retryable: true, overloaded: true });
  const mismatch = new Error(`TENANT_STORE_PROTOCOL_MISMATCH: worker ${TENANT_STORE_PROTOCOL}, store ${TENANT_STORE_PROTOCOL + 1}`);
  const namespace = (first: TenantStoreStub) => {
    let calls = 0;
    return { calls: () => calls, getByName: () => (calls++ === 0 ? first : good) };
  };

  const afterReset = namespace(failing(reset));
  const tenantDb = await openTenantDb({ PLATFORM_DB: db, TENANT_STORE: afterReset }, ref("t-a"), CHAIN.length, { ready: new Map() });
  assert.equal(afterReset.calls(), 2, "a fresh stub for the second try");
  assert.equal(await tenantDb.prepare("SELECT COUNT(*) AS n FROM stores").first("n"), 0);

  for (const error of [overloaded, mismatch]) {
    const ns = namespace(failing(error));
    await assert.rejects(openTenantDb({ PLATFORM_DB: db, TENANT_STORE: ns }, ref("t-a"), CHAIN.length, { ready: new Map() }), TenantUnavailableError);
    assert.equal(ns.calls(), 1, `${error.message} is not retried`);
  }
});

// ── The adapter against the real code (SPIKE-1 items 2 and 5, kept as tests) ──

test("the full chain replays to the schema the D1 test doubles build", () => {
  const storage = storeAt(CHAIN.length);
  const reference = createNodeStorage();
  for (const file of CHAIN) for (const statement of splitMigrationStatements(file.sql)) reference.db.exec(statement);
  const schema = (database: typeof storage.db) =>
    database
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name <> 'd1_migrations' ORDER BY type, name")
      .all()
      .map((row) => ({ ...row, sql: String((row as { sql: string | null }).sql ?? "").replace(/\s+/g, " ") }));
  assert.deepEqual(schema(storage.db), schema(reference.db));
});

test("meta.changes counts trigger writes; a batch is all or nothing; D1 binding rules hold", async () => {
  const store = objectFor(storeAt(CHAIN.length));
  const db = createTenantDb(store.stub);
  store.storage.db.exec(`
    INSERT INTO stores (id, name, slug, created_at) VALUES (1, 'T', 't', '2026-11-01');
    INSERT INTO orders (order_number, store_id, customer_name, customer_phone, address, province, city, district, total_amount, created_at)
    VALUES ('INV-1', 1, 'A', '62812', 'x', 'p', 'c', 'd', 1, '2026-11-01'), ('INV-2', 1, 'A', '62812', 'x', 'p', 'c', 'd', 1, '2026-11-01');
  `);
  const result = await db.prepare("UPDATE orders SET shipping_status = 'processing'").run();
  assert.equal(result.meta.changes, 4, "two rows, each bumped again by the 0075 trigger");
  await assert.rejects(
    db.batch([db.prepare("UPDATE stores SET name = 'changed' WHERE id = 1"), db.prepare("INSERT INTO stores (id, name, slug, created_at) VALUES (1, 'x', 'x', 'x')")]),
    /UNIQUE constraint failed/,
  );
  assert.equal(await db.prepare("SELECT name FROM stores WHERE id = 1").first("name"), "T");
  assert.deepEqual(await db.prepare("SELECT ? AS t, ? AS f").bind(true, false).first(), { t: 1, f: 0 });
  assert.throws(() => db.prepare("SELECT ?").bind(undefined), /D1_TYPE_ERROR/);
  await assert.rejects(db.prepare("SELECT 7 AS n").first("missing"), /D1_COLUMN_NOTFOUND/);
  await assert.rejects(db.prepare("SELECT 7 AS n").first("toString"), /D1_COLUMN_NOTFOUND/);
  assert.deepEqual(await db.prepare("SELECT ? AS id").bind(42n).first(), { id: 42 });
  assert.throws(() => db.prepare("SELECT ?").bind(9007199254740993n), /D1_TYPE_ERROR/);
  assert.deepEqual(await db.prepare("SELECT 1 AS a, 'x' AS b").raw({ columnNames: true }), [["a", "b"], [1, "x"]]);
  await assert.rejects(db.exec("SELECT 1"), /TENANT_DB_UNSUPPORTED/);
  const other = createTenantDb(objectFor(createNodeStorage()).stub);
  await assert.rejects(db.batch([other.prepare("SELECT 1")]), /TENANT_DB_FOREIGN_STATEMENT/);
});

test("real checkout, lead and lifecycle code runs unchanged through the adapter", async () => {
  const store = objectFor(storeAt(CHAIN.length));
  const db = createTenantDb(store.stub);
  store.storage.db.exec(`
    INSERT INTO stores (id, name, slug, created_at) VALUES (1, 'Toko', 'toko', '2026-11-01');
    INSERT INTO products (id, store_id, title, slug, created_at) VALUES (11111, 1, 'Pupuk', 'pupuk', '2026-11-01');
    INSERT INTO product_variants (id, product_id, sku, title, price) VALUES (101, 11111, 'P-1', '1 kg', 50000), (102, 11111, 'P-2', '2 kg', 90000);
  `);
  const lead = await recordAbandonedOrder(db, { customerName: "Siti Rahayu", customerPhone: "081234567890", variantId: 102 });
  const order = await persistOrder(db, {
    submitToken: "sb_tenant_store_conformance",
    customerName: "Siti Rahayu",
    customerPhone: "6281234567890",
    address: "Jl. Melati 10, Bogor",
    province: "Jawa Barat",
    city: "Bogor",
    district: "Bogor Tengah",
    variantKey: "101",
    quantity: 2,
    shippingCost: 10000,
    paymentMethod: "cod",
  });
  assert.equal(order.created, true);
  assert.equal(order.id, lead.id, "checkout promotes the lead");
  assert.deepEqual(await updateAdminOrderShippingStatuses(db, [order.id], "cancelled"), { updatedIds: [order.id], conflictIds: [] });
  assert.deepEqual((await deleteOrdersReleasingReservations(db, [order.id])).map((row) => row.id), [order.id]);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM orders").first("n"), 0);
});
