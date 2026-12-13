/**
 * The tenant data capability (TD-4, TEN-2): a `D1Database` whose every
 * statement runs in one tenant's `TenantStore`, and the Worker's half of the
 * migration protocol (`MULTI-TENANT-DESIGN.md` §4.4, MIG-1/MIG-2).
 *
 * Call sites keep their D1 shape (SPIKE-1 item 5): `prepare`/`bind` build
 * descriptors locally; `first`/`all`/`run`/`raw` are one RPC each and `batch`
 * is one RPC run in a single store transaction.
 */
import { bindCredentials } from "../lib/credential-crypto.ts";
import {
  TENANT_STORE_PROTOCOL,
  type Row,
  type SchemaState,
  type SqlValue,
  type StatementDescriptor,
  type StatementResult,
} from "./store-core.ts";

/** What the adapter needs from a `TenantStore` stub: two RPC methods. */
export interface TenantStoreRpc {
  query(protocol: number, statement: StatementDescriptor, raw: boolean): Promise<StatementResult>;
  batch(protocol: number, statements: StatementDescriptor[]): Promise<StatementResult[]>;
}

export class TenantDbUnsupportedError extends Error {
  constructor(method: string) {
    super(`TENANT_DB_UNSUPPORTED: ${method} is not available on a tenant store`);
    this.name = "TenantDbUnsupportedError";
  }
}

/** D1's binding rules: booleans become integers; `undefined` and objects are refused. */
function toSqlValue(value: unknown): SqlValue {
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "bigint") {
    if (!Number.isSafeInteger(Number(value))) throw new TypeError(`D1_TYPE_ERROR: bigint ${value} is outside the safe integer range`);
    return Number(value);
  }
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
  }
  throw new TypeError(`D1_TYPE_ERROR: Type '${value === undefined ? "undefined" : typeof value}' not supported for value '${String(value)}'`);
}

function d1Result<T>(result: StatementResult): D1Result<T> {
  return { success: true, results: result.results as T[], meta: { ...result.meta } };
}

class TenantPreparedStatement implements D1PreparedStatement {
  readonly #rpc: TenantStoreRpc;
  readonly descriptor: StatementDescriptor;

  constructor(rpc: TenantStoreRpc, sql: string, args: SqlValue[] = []) {
    this.#rpc = rpc;
    this.descriptor = Object.freeze({ sql, args });
  }

  belongsTo(rpc: TenantStoreRpc): boolean {
    return this.#rpc === rpc;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    return new TenantPreparedStatement(this.#rpc, this.descriptor.sql, values.map(toSqlValue));
  }

  first<T = unknown>(colName: string): Promise<T | null>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  async first<T>(colName?: string): Promise<T | null> {
    const { results } = await this.#rpc.query(TENANT_STORE_PROTOCOL, this.descriptor, false);
    const row: Row | undefined = results[0];
    if (!row) return null;
    if (colName === undefined) return row as T;
    if (!Object.hasOwn(row, colName)) throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${colName})`);
    return row[colName] as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return d1Result<T>(await this.#rpc.query(TENANT_STORE_PROTOCOL, this.descriptor, false));
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return d1Result<T>(await this.#rpc.query(TENANT_STORE_PROTOCOL, this.descriptor, false));
  }

  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T>(options?: { columnNames?: boolean }): Promise<[string[], ...T[]] | T[]> {
    const result = await this.#rpc.query(TENANT_STORE_PROTOCOL, this.descriptor, true);
    const rows = (result.raw ?? []) as T[];
    return options?.columnNames ? [result.columns, ...rows] : rows;
  }
}

/**
 * A `D1Database` whose every statement runs in one tenant's `TenantStore`.
 * `prepare`/`bind` build descriptors locally; `first`/`all`/`run`/`raw` are one
 * RPC each and `batch` is one RPC run in a single store transaction.
 */
export function createTenantDb(rpc: TenantStoreRpc): D1Database {
  const prepare = (query: string): D1PreparedStatement => new TenantPreparedStatement(rpc, query);
  const batch = async <T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> => {
    const descriptors = statements.map((statement) => {
      if (!(statement instanceof TenantPreparedStatement) || !statement.belongsTo(rpc)) {
        throw new Error("TENANT_DB_FOREIGN_STATEMENT: a batch may only hold statements prepared on the same tenant store");
      }
      return statement.descriptor;
    });
    if (descriptors.length === 0) return [];
    return (await rpc.batch(TENANT_STORE_PROTOCOL, descriptors)).map((result) => d1Result<T>(result));
  };
  return {
    prepare,
    batch,
    exec: async () => {
      throw new TenantDbUnsupportedError("exec");
    },
    dump: async () => {
      throw new TenantDbUnsupportedError("dump");
    },
    // One primary per store: a session is the store itself, and its bookmark is constant.
    withSession: () => ({ prepare, batch, getBookmark: () => null }),
  };
}

// ── The Worker's half of the migration protocol ─────────────────────────────

/** The `TenantStore` stub, as this module uses it. */
export interface TenantStoreStub extends TenantStoreRpc {
  schemaState(protocol: number): Promise<SchemaState>;
  prepareMigration(protocol: number): Promise<{ bookmark: string; state: SchemaState }>;
  applyMigrations(protocol: number, target: number, bookmarkId: string): Promise<SchemaState>;
  prepareRestore?(protocol: number, bookmark: string): Promise<{ undo: string }>;
  restart?(protocol: number): Promise<void>;
}

/** The tenant cannot be served right now; the caller answers 503 for this tenant only. */
export class TenantUnavailableError extends Error {
  readonly reason: "recovery" | "bookmark" | "migration" | "history" | "protocol";

  constructor(reason: TenantUnavailableError["reason"], detail: string, cause?: unknown) {
    super(`TENANT_UNAVAILABLE (${reason}): ${detail}`, cause === undefined ? undefined : { cause });
    this.name = "TenantUnavailableError";
    this.reason = reason;
  }
}

/** Which tenant, and which generation of it: `tenants.cache_version`. */
export type TenantRef = { tenantId: string; cacheVersion: number };

/**
 * Per isolate: a tenant checked at a target is not checked again by this
 * isolate — until its `cache_version` moves. Every operator action that can
 * move a store's schema backwards (a restore, re-activation after recovery)
 * bumps it, so every isolate checks again.
 *
 * It holds a finished state, never a check in progress. Workers runs a
 * promise's continuations in the request that settles it, so a request that
 * awaited another request's check resumed in that request and its next store
 * call failed with "Cannot perform I/O on behalf of a different request"
 * (seen in CI right after a cache-version bump with two admin requests in
 * flight; workerd #8228). Requests that arrive before the first check ends
 * each ask the store themselves: `migrateTenant` is safe to race.
 */
const readyTenants = new Map<string, SchemaState>();

export type EnsureSchemaOptions = {
  now?: () => Date;
  /** A fresh map in tests; the module-level map in production. */
  ready?: Map<string, SchemaState>;
};

/**
 * Brings one tenant's store to `target` files, at most once per isolate and
 * tenant generation:
 *
 * 1. Ask the store its state. A store whose own recovery guard is up is put in
 *    `recovery` in `PLATFORM_DB` too (idempotent, so a lost write is repaired
 *    on the next request) and refused. An unknown history, or a store whose
 *    contraction floor is above this release, is refused for that tenant only.
 *    Ahead of `target` otherwise is served: releases only add (MIG-2).
 * 2. Behind: take the store's PITR bookmark and **store it in `PLATFORM_DB`
 *    first** (the latest attempt's bookmark replaces an older one). If that
 *    write fails, nothing migrates and the request is a 503.
 * 3. Apply, and accept only a result that reached `target`. A failing file
 *    leaves the store in `recovery`; `PLATFORM_DB` is set to `recovery` too,
 *    with an audit row.
 */
export async function ensureTenantSchema(
  platformDb: D1Database,
  stub: TenantStoreStub,
  tenant: TenantRef,
  target: number,
  options: EnsureSchemaOptions = {},
): Promise<SchemaState> {
  const ready = options.ready ?? readyTenants;
  const key = `${tenant.tenantId}\u0000${tenant.cacheVersion}\u0000${target}`;
  const settled = ready.get(key);
  if (settled) return settled;
  // A failure is not kept: the next request tries again.
  const state = await migrateTenant(platformDb, stub, tenant.tenantId, target, options.now ?? (() => new Date()));
  // Bounded like the credential key cache: an old `cache_version` entry is never read again.
  if (!ready.has(key) && ready.size >= 512) ready.clear();
  ready.set(key, state);
  return state;
}

async function markRecovery(platformDb: D1Database, tenantId: string, at: Date, detail: Record<string, unknown>) {
  await platformDb.batch([
    platformDb.prepare("UPDATE tenants SET status = 'recovery', cache_version = cache_version + 1 WHERE id = ? AND status = 'active'").bind(tenantId),
    platformDb
      .prepare("INSERT INTO tenant_events (tenant_id, kind, actor, at, detail_json) VALUES (?, 'migration_failed', 'platform', ?, ?)")
      .bind(tenantId, at.toISOString(), JSON.stringify(detail)),
  ]);
}

/**
 * Every store state this release accepts passes here — the first read and the
 * state returned by each later call, since another release may have moved the
 * store in between (T-18 review). Refuses a store in recovery (repairing the
 * authoritative copy first), an unknown history, and a contraction this
 * release cannot read.
 */
async function acceptState(
  platformDb: D1Database,
  tenantId: string,
  state: SchemaState,
  target: number,
  now: () => Date,
): Promise<SchemaState> {
  if (state.recovery) {
    await markRecovery(platformDb, tenantId, now(), { reconciled: true, applied: state.applied });
    throw new TenantUnavailableError("recovery", "migration paused");
  }
  if (state.historyUnknown) throw new TenantUnavailableError("history", `${state.applied} files applied`);
  if (state.readerFloor > target) {
    throw new TenantUnavailableError("history", `store contracted at ${state.readerFloor}, this release reads ${target}`);
  }
  return state;
}

async function migrateTenant(
  platformDb: D1Database,
  stub: TenantStoreStub,
  tenantId: string,
  target: number,
  now: () => Date,
): Promise<SchemaState> {
  let first: SchemaState;
  try {
    first = await stub.schemaState(TENANT_STORE_PROTOCOL);
  } catch (error) {
    // Most often an object still on the previous release's protocol (§4.1 item 8),
    // or an object being reset (a deploy): `openTenantDb` retries the latter once.
    throw new TenantUnavailableError("protocol", (error as Error).message, error);
  }
  const state = await acceptState(platformDb, tenantId, first, target, now);
  if (state.applied >= target) return state;

  const prepared = await stub.prepareMigration(TENANT_STORE_PROTOCOL);
  await acceptState(platformDb, tenantId, prepared.state, target, now);
  // Another request migrated the store between the two calls: nothing to do,
  // and this bookmark is not a pre-migration one, so it is not stored.
  if (prepared.state.applied >= target) return prepared.state;
  const bookmarkId = `${tenantId}:${prepared.state.applied}`;
  try {
    // A prepare that saw `applied < target` always precedes any migration from
    // that version (the store is single-threaded), so the latest attempt's
    // bookmark is the one a restore needs.
    await platformDb
      .prepare(
        `INSERT INTO migration_bookmarks (tenant_id, schema_version, bookmark, at) VALUES (?, ?, ?, ?)
         ON CONFLICT (tenant_id, schema_version) DO UPDATE SET bookmark = excluded.bookmark, at = excluded.at`,
      )
      .bind(tenantId, prepared.state.applied, prepared.bookmark, now().toISOString())
      .run();
  } catch (error) {
    throw new TenantUnavailableError("bookmark", (error as Error).message);
  }

  let migrated: SchemaState;
  try {
    migrated = await stub.applyMigrations(TENANT_STORE_PROTOCOL, target, bookmarkId);
  } catch (error) {
    const message = (error as Error).message.slice(0, 500);
    if (/TENANT_TARGET_UNAVAILABLE|TENANT_STORE_PROTOCOL_MISMATCH/.test(message)) {
      throw new TenantUnavailableError("protocol", message);
    }
    await markRecovery(platformDb, tenantId, now(), { from: prepared.state.applied, target, bookmarkId, error: message });
    throw new TenantUnavailableError(/TENANT_IN_RECOVERY/.test(message) ? "recovery" : "migration", message);
  }
  await acceptState(platformDb, tenantId, migrated, target, now);
  if (migrated.applied < target) {
    throw new TenantUnavailableError("protocol", `store reached ${migrated.applied}, release needs ${target}`);
  }
  await platformDb
    .prepare("UPDATE tenants SET schema_version = ? WHERE id = ? AND schema_version < ?")
    .bind(migrated.applied, tenantId, migrated.applied)
    .run();
  return migrated;
}

/**
 * Only the first, read-only `schemaState` call is retried: it carries the
 * runtime's error as its cause. `.retryable` is the runtime's own mark for a
 * transient failure; `.overloaded` must never be retried (it adds load).
 * https://developers.cloudflare.com/durable-objects/best-practices/error-handling/
 */
export function transientStoreFailure(error: unknown): boolean {
  if (!(error instanceof TenantUnavailableError) || error.reason !== "protocol") return false;
  const cause = error.cause as { retryable?: unknown; overloaded?: unknown; message?: unknown } | undefined;
  if (!cause || cause.overloaded === true) return false;
  return cause.retryable === true || /reset because its code was updated|Network connection lost|storage caused object to be reset/i.test(String(cause.message ?? ""));
}

/**
 * Operator recovery (§4.5), in an order where every failure leaves the tenant
 * fenced:
 *
 * 1. `PLATFORM_DB` first: the tenant in `recovery` with a new `cache_version`
 *    (every isolate re-checks; the gate answers 503) and a `restore_requested`
 *    audit row. Nothing has been armed yet if this fails.
 * 2. Arm the restore in the store; it returns the undo bookmark.
 * 3. Record the undo bookmark (`restore_armed`). If this write fails the
 *    restore stays armed and the tenant stays fenced; the bookmark is in the
 *    error log line, and `getBookmarkForTime` can recover it.
 * 4. Restart the store, then confirm with a state read on a **fresh** stub
 *    (`open()` again) that a new object answers. A store that does not answer
 *    is reported, not hidden.
 * 5. Record what that read observed (`restore_readback`: the store's schema
 *    metadata only). It says a restarted object answered with this ledger; it
 *    is not proof that the intended rows came back, and not a reason to
 *    reopen. If this write fails the call fails and the tenant stays fenced.
 *
 * 6. Revoke sign-in state the restore may have brought back (T-57 decision,
 *    2026-11-23): every `admin_sessions` and `admin_login_challenges` row in
 *    the restored store, and every unspent handoff for the tenant in
 *    `PLATFORM_DB`, then `restore_sessions_revoked` with counts only. A
 *    restored store holds rows revoked after the restore point; nobody keeps
 *    a sign-in across a restore. Tables the restored schema lacks are skipped.
 *    A failure here fails the call and the tenant stays fenced.
 *
 * `open` returns a new stub for the tenant's store on every call, as in
 * `openTenantDb`: the stub that made the restart call is left broken by
 * `ctx.abort()`, so a read through it fails even when the object came back.
 *
 * Automatic migration stays off while the tenant is in `recovery`.
 */
export async function restoreTenant(
  platformDb: D1Database,
  open: () => TenantStoreStub,
  tenantId: string,
  bookmark: string,
  actor: string,
  now = new Date(),
): Promise<{ undo: string; state: SchemaState }> {
  const stub = open();
  if (!stub.prepareRestore || !stub.restart) throw new TenantUnavailableError("protocol", "store cannot restore");
  const event = (kind: string, detail: Record<string, unknown>) =>
    platformDb
      .prepare("INSERT INTO tenant_events (tenant_id, kind, actor, at, detail_json) VALUES (?, ?, ?, ?, ?)")
      .bind(tenantId, kind, actor, now.toISOString(), JSON.stringify(detail));
  await platformDb.batch([
    platformDb.prepare("UPDATE tenants SET status = 'recovery', cache_version = cache_version + 1 WHERE id = ?").bind(tenantId),
    event("restore_requested", { bookmark }),
  ]);
  const { undo } = await stub.prepareRestore(TENANT_STORE_PROTOCOL, bookmark);
  try {
    await event("restore_armed", { bookmark, undo }).run();
  } catch (error) {
    console.error("tenant-restore-undo-unrecorded", { tenant_id: tenantId, bookmark, undo, message: (error as Error).message });
    throw error;
  }
  // `ctx.abort()` ends the call with an error; whether the object came back is
  // what a call on a fresh stub says.
  await stub.restart(TENANT_STORE_PROTOCOL).catch(() => undefined);
  let state: SchemaState;
  try {
    state = await open().schemaState(TENANT_STORE_PROTOCOL);
  } catch (error) {
    throw new TenantUnavailableError("protocol", `store did not answer after restart: ${(error as Error).message}`);
  }
  const observed = {
    bookmark,
    undo,
    applied: state.applied,
    bundled: state.bundled,
    history_unknown: state.historyUnknown,
    recovery: state.recovery,
    reader_floor: state.readerFloor,
    protocol: state.protocol,
  };
  try {
    await event("restore_readback", observed).run();
  } catch (error) {
    console.error("tenant-restore-readback-unrecorded", { tenant_id: tenantId, ...observed, message: (error as Error).message });
    throw error;
  }
  try {
    // The raw store RPC (no sealed column is touched), on the stub that just answered.
    const store = open();
    const { results } = await store.query(
      TENANT_STORE_PROTOCOL,
      { sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('admin_sessions', 'admin_login_challenges')", args: [] },
      false,
    );
    const present = new Set((results ?? []).map((row) => String(row.name)));
    const tables = RESTORE_REVOKED_TABLES.filter((table) => present.has(table));
    const deleted = tables.length ? await store.batch(TENANT_STORE_PROTOCOL, tables.map((table) => ({ sql: `DELETE FROM ${table}`, args: [] }))) : [];
    const handoffs = await platformDb
      .prepare("UPDATE handoff_tokens SET used_at = ? WHERE tenant_id = ? AND used_at IS NULL")
      .bind(now.toISOString(), tenantId)
      .run();
    const counts: Record<string, number> = { handoffs: Number(handoffs.meta?.changes ?? 0) };
    tables.forEach((table, index) => (counts[table] = Number(deleted[index]?.meta?.changes ?? 0)));
    await event("restore_sessions_revoked", counts).run();
  } catch (error) {
    console.error("tenant-restore-revoke-failed", { tenant_id: tenantId, bookmark, message: (error as Error).message });
    throw error;
  }
  return { undo, state };
}

/** Sign-in state a restore can bring back; deleted from the restored store before it can reopen. */
const RESTORE_REVOKED_TABLES = ["admin_sessions", "admin_login_challenges"] as const;

/** What `openTenantDb` reads from the runtime environment. Only `src/platform/` reads it. */
export type TenantDbEnv = {
  PLATFORM_DB?: unknown;
  TENANT_STORE?: unknown;
};

type StoreNamespace = {
  getByName(name: string, options?: { locationHint?: string }): unknown;
};

/**
 * The one way to a tenant's data (TEN-2): the gate's tenant, a store reached
 * by its id with the APAC hint (DATA-1), its schema brought to `target`, and
 * the D1-shaped capability over it.
 */
/**
 * T-24: make sure the tenant's hourly alarm is pending (idempotent). The cron
 * calls it for every active tenant; the store remembers its tenant id.
 */
export async function armTenantAlarm(env: TenantDbEnv | null | undefined, tenantId: string): Promise<boolean> {
  const namespace = env?.TENANT_STORE as StoreNamespace | undefined;
  if (typeof namespace?.getByName !== "function") {
    throw new TenantUnavailableError("protocol", "TENANT_STORE is not bound");
  }
  const stub = namespace.getByName(tenantId, { locationHint: "apac-se" }) as unknown as {
    armAlarm(protocol: number, tenantId: string): Promise<{ armed: boolean }>;
  };
  return (await stub.armAlarm(TENANT_STORE_PROTOCOL, tenantId)).armed;
}

/** T-26: delete everything in the tenant's store (and its alarm). Idempotent. */
export async function purgeTenantStore(env: TenantDbEnv | null | undefined, tenantId: string): Promise<void> {
  const namespace = env?.TENANT_STORE as StoreNamespace | undefined;
  if (typeof namespace?.getByName !== "function") {
    throw new TenantUnavailableError("protocol", "TENANT_STORE is not bound");
  }
  const stub = namespace.getByName(tenantId, { locationHint: "apac-se" }) as unknown as {
    purge(protocol: number, tenantId: string): Promise<void>;
  };
  await stub.purge(TENANT_STORE_PROTOCOL, tenantId).catch((error: unknown) => {
    // `ctx.abort` ends the call that made it; the purge itself has completed.
    if (!/purged/.test(String(error))) throw error;
  });
}

export async function openTenantDb(
  env: TenantDbEnv | null | undefined,
  tenant: TenantRef,
  target: number,
  options: EnsureSchemaOptions = {},
): Promise<D1Database> {
  const platformDb = env?.PLATFORM_DB as D1Database | undefined;
  const namespace = env?.TENANT_STORE as StoreNamespace | undefined;
  if (!platformDb?.prepare || typeof namespace?.getByName !== "function") {
    throw new TenantUnavailableError("protocol", "PLATFORM_DB or TENANT_STORE is not bound");
  }
  // The stub's RPC methods return the structured clone of the store's results.
  const open = () => namespace.getByName(tenant.tenantId, { locationHint: "apac-se" }) as TenantStoreStub;
  let stub = open();
  try {
    await ensureTenantSchema(platformDb, stub, tenant, target, options);
  } catch (error) {
    // A store being reset (a deploy restarts every object) fails its first,
    // read-only call; the runtime does not retry a call that already reached
    // the object. One more try on a fresh stub — a failed call can leave the
    // old one broken — instead of a "Layanan sedang tidak tersedia" page.
    if (!transientStoreFailure(error)) throw error;
    stub = open();
    await ensureTenantSchema(platformDb, stub, tenant, target, options);
  }
  // ADR-040: the handle carries this tenant's credential cipher.
  return bindCredentials(createTenantDb(stub), tenant.tenantId, env as Record<string, unknown>);
}
