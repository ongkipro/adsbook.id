/**
 * MCP grants and permissions (ADR-044, PR-38, T-62).
 *
 * A grant binds one registered client to one seller user with a list of
 * `mcp:*` permissions. A tool call is allowed only when all of these hold at
 * the time of the call: the store's MCP switch is on, the store still offers
 * the permission, the grant is live and holds it, the user still exists, and
 * the user's current role may hold it. Nothing about the user is cached on the
 * grant, so revoke, role downgrade and user removal end access on the next call.
 */
import { isAdminRole, type AdminRole } from "../auth.ts";

export const MCP_PERMISSIONS = [
  "mcp:read",
  "mcp:landing:write",
  "mcp:landing:publish",
  "mcp:tracking:write",
  // PR-46…PR-48 (2026-12-10): store setup. Off in a store's offered list until the owner turns them on.
  "mcp:catalog:write",
  "mcp:warehouse:write",
  "mcp:payment:write",
] as const;

export type McpPermission = (typeof MCP_PERMISSIONS)[number];

const PERMISSION_SET: ReadonlySet<string> = new Set(MCP_PERMISSIONS);

/**
 * Spec 07 matrix as PRD-MCP PR-38 states it: CS reads; owner and admin may use every tool. The setup
 * permissions follow the admin API matrix in src/lib/auth.ts (PR-46…PR-48): an advertiser holds
 * /api/admin/products but not warehouses or bank accounts.
 */
export const ROLE_MCP_PERMISSIONS: Record<AdminRole, readonly McpPermission[]> = {
  owner: MCP_PERMISSIONS,
  admin: MCP_PERMISSIONS,
  advertiser: ["mcp:read", "mcp:landing:write", "mcp:landing:publish", "mcp:tracking:write", "mcp:catalog:write"],
  customer_service: ["mcp:read"],
};

/** A stored or requested list. Any unknown entry makes the whole list invalid (empty). */
export function parseMcpPermissions(value: unknown): McpPermission[] {
  if (typeof value !== "string" && !Array.isArray(value)) return [];
  const items = (typeof value === "string" ? value.split(/[\s,]+/) : value)
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item !== "");
  if (items.length === 0 || items.some((item) => !PERMISSION_SET.has(item))) return [];
  return MCP_PERMISSIONS.filter((permission) => items.includes(permission));
}

export function roleAllows(role: AdminRole, permission: McpPermission): boolean {
  return ROLE_MCP_PERMISSIONS[role].includes(permission);
}

function randomId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return prefix + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export type McpGrantRow = {
  id: string;
  client_id: string;
  client_name: string;
  username: string;
  permissions: string;
  created_at: string;
  last_used_at: string | null;
};

/**
 * Consent approved: one live grant per (client, user). A second consent keeps
 * the grant id and replaces its permissions. Refuses a permission the user's
 * role or the store does not allow, so the consent page cannot widen either.
 */
export async function upsertGrant(
  db: D1Database,
  input: { clientId: string; username: string; permissions: readonly string[]; now: string },
): Promise<{ ok: true; grantId: string } | { ok: false; error: "invalid_permissions" | "unknown_user" | "not_offered" | "unknown_client" }> {
  const permissions = parseMcpPermissions([...input.permissions]);
  if (permissions.length === 0) return { ok: false, error: "invalid_permissions" };
  const context = await db
    .prepare(
      `SELECT
         (SELECT role FROM admin_credentials WHERE username = ?) AS role,
         (SELECT mcp_permissions FROM stores ORDER BY id LIMIT 1) AS offered,
         (SELECT 1 FROM mcp_clients WHERE id = ?) AS client`,
    )
    .bind(input.username, input.clientId)
    .first<{ role: string | null; offered: string | null; client: number | null }>();
  if (!context?.client) return { ok: false, error: "unknown_client" };
  if (!isAdminRole(context.role)) return { ok: false, error: "unknown_user" };
  const role = context.role;
  const offered = parseMcpPermissions(context.offered ?? "");
  if (permissions.some((permission) => !roleAllows(role, permission) || !offered.includes(permission))) {
    return { ok: false, error: "not_offered" };
  }
  const row = await db
    .prepare(
      `INSERT INTO mcp_grants (id, client_id, username, permissions, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (client_id, username) WHERE revoked_at IS NULL
       DO UPDATE SET permissions = excluded.permissions
       RETURNING id`,
    )
    .bind(randomId("mcpg_"), input.clientId, input.username, permissions.join(","), input.now)
    .first<{ id: string }>();
  if (!row) throw new Error("mcp grant upsert returned no row");
  return { ok: true, grantId: row.id };
}

/** Revoke: the grant and every token issued under it stop working at once. */
export async function revokeGrant(db: D1Database, grantId: string, by: string, now: string): Promise<boolean> {
  const results = await db.batch([
    db
      .prepare("UPDATE mcp_grants SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL")
      .bind(now, by, grantId),
    db.prepare("DELETE FROM mcp_tokens WHERE grant_id = ?").bind(grantId),
  ]);
  return (results[0]?.meta?.changes ?? 0) > 0;
}

/** Live grants for the admin MCP tab, with the client name. */
export async function listLiveGrants(db: D1Database): Promise<McpGrantRow[]> {
  const { results } = await db
    .prepare(
      `SELECT g.id, g.client_id, c.name AS client_name, g.username, g.permissions, g.created_at, g.last_used_at
       FROM mcp_grants g JOIN mcp_clients c ON c.id = g.client_id
       WHERE g.revoked_at IS NULL
       ORDER BY g.created_at DESC`,
    )
    .all<McpGrantRow>();
  return results ?? [];
}

export type McpAuthorization =
  | { ok: true; grantId: string; username: string; role: AdminRole; permissions: McpPermission[] }
  | {
      ok: false;
      /** `unauthorized` → 401 (the client must sign in again); the others → a permission error. */
      reason: "mcp_disabled" | "unauthorized" | "role_forbids" | "permission_missing";
    };

/**
 * The per-call check. One read: the grant, the user's current role and the
 * store's switch and offered permissions. An unknown or revoked grant and a
 * removed user are all `unauthorized`, so the client re-runs sign-in.
 */
export async function authorizeMcpCall(
  db: D1Database,
  grantId: string,
  permission: McpPermission,
  demo = false,
): Promise<McpAuthorization> {
  const row = await db
    .prepare(
      `SELECT g.id, g.username, g.permissions, a.role, s.mcp_enabled, s.mcp_permissions
       FROM (SELECT mcp_enabled, mcp_permissions FROM stores ORDER BY id LIMIT 1) s
       LEFT JOIN mcp_grants g ON g.id = ? AND g.revoked_at IS NULL
       LEFT JOIN admin_credentials a ON a.username = g.username`,
    )
    .bind(grantId)
    .first<{
      id: string | null;
      username: string | null;
      permissions: string | null;
      role: string | null;
      mcp_enabled: number | null;
      mcp_permissions: string | null;
    }>();
  if (!row || (!demo && row.mcp_enabled !== 1)) return { ok: false, reason: "mcp_disabled" };
  if (!row.id || !row.username || !isAdminRole(row.role)) return { ok: false, reason: "unauthorized" };
  const role = row.role;
  if (!roleAllows(role, permission)) return { ok: false, reason: "role_forbids" };
  const offered = demo ? DEMO_MCP_SETTINGS.offered : parseMcpPermissions(row.mcp_permissions ?? "");
  const granted = parseMcpPermissions(row.permissions).filter(
    (item) => offered.includes(item) && roleAllows(role, item),
  );
  if (!granted.includes(permission)) return { ok: false, reason: "permission_missing" };
  return { ok: true, grantId: row.id, username: row.username, role, permissions: granted };
}

export type McpStoreSettings = { enabled: boolean; offered: McpPermission[] };

/** The owner's switch and the permissions the store offers. */
/**
 * The demo store (PR-26, display-only) serves MCP read-only whatever its row says:
 * on, offering mcp:read alone, so nothing an AI client does can change it.
 * Paduka 2026-12-09 ("B"). Its stores row cannot be switched (every admin PUT is refused there).
 */
export const DEMO_MCP_SETTINGS: McpStoreSettings = Object.freeze({ enabled: true, offered: ["mcp:read"] as McpPermission[] });

export async function readMcpSettings(db: D1Database, demo = false): Promise<McpStoreSettings> {
  if (demo) return DEMO_MCP_SETTINGS;
  const row = await db
    .prepare("SELECT mcp_enabled, mcp_permissions FROM stores ORDER BY id LIMIT 1")
    .first<{ mcp_enabled: number; mcp_permissions: string }>();
  return { enabled: row?.mcp_enabled === 1, offered: parseMcpPermissions(row?.mcp_permissions ?? "") };
}
