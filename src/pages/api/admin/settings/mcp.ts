// Admin › Pengaturan › Developer API › MCP (T-66, PR-42; T-70 personal token).
import type { APIRoute } from "astro";
import { jsonError, jsonOk } from "../../../../lib/api";
import { listMcpAudit } from "../../../../lib/mcp/audit";
import { listLiveGrants, MCP_PERMISSIONS, parseMcpPermissions, readMcpSettings, revokeGrant, upsertGrant } from "../../../../lib/mcp/grants";
import { MCP_CALLS_PER_MONTH, monthlyMcpCalls, wibMonthBounds } from "../../../../lib/mcp/limits";
import { issuePersonalToken, MCP_ROUTE, randomToken } from "../../../../lib/mcp/oauth";
import { tenantDatabase } from "../../../../lib/tenant-database";

export const prerender = false;

export const GET: APIRoute = async ({ locals, url }) => {
  const db = tenantDatabase(locals);
  if (!locals.admin || !db) return jsonError("Unauthorized", 401);
  const now = Date.now();
  const [settings, grants, audit, used] = await Promise.all([readMcpSettings(db, locals.tenantContext?.isDemo === true), listLiveGrants(db), listMcpAudit(db, 50), monthlyMcpCalls(db, now)]);
  const roles = new Map(
    ((await db.prepare("SELECT username, role FROM admin_credentials").all<{ username: string; role: string }>()).results ?? []).map((row) => [row.username, row.role]),
  );
  return jsonOk({
    data: {
      enabled: settings.enabled,
      offered: settings.offered,
      permissions: MCP_PERMISSIONS,
      server_url: `${url.origin}${MCP_ROUTE}`,
      can_manage: locals.admin.role === "owner" && !locals.admin.readOnly && locals.tenantContext?.isDemo !== true,
      usage: { used, limit: MCP_CALLS_PER_MONTH, resets_at: new Date(wibMonthBounds(now).next).toISOString() },
      grants: grants.map((grant) => ({
        id: grant.id,
        client_name: grant.client_name,
        username: grant.username,
        role: roles.get(grant.username) ?? null,
        permissions: parseMcpPermissions(grant.permissions),
        created_at: grant.created_at,
        last_used_at: grant.last_used_at,
        personal: grant.client_name.startsWith("Token: "),
      })),
      audit,
    },
  });
};

export const PUT: APIRoute = async ({ locals, request, url }) => {
  const db = tenantDatabase(locals);
  if (!locals.admin || !db) return jsonError("Unauthorized", 401);
  if (locals.admin.readOnly) return jsonError("Mode pantau hanya bisa membaca.", 403);
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return jsonError("Payload tidak valid.", 400);
  const isOwner = locals.admin.role === "owner";
  const now = new Date();

  if (body.action === "revoke") {
    // Owner revokes any client; an admin only their own.
    const grantId = String(body.grant_id ?? "");
    const owner = await db.prepare("SELECT username FROM mcp_grants WHERE id = ? AND revoked_at IS NULL").bind(grantId).first<{ username: string }>();
    if (!owner) return jsonError("Klien tidak ditemukan.", 404);
    if (!isOwner && owner.username !== locals.admin.username) return jsonError("Hanya owner yang dapat mencabut klien pengguna lain.", 403);
    await revokeGrant(db, grantId, locals.admin.username, now.toISOString());
    return jsonOk({ message: "Akses klien dicabut. Panggilan berikutnya ditolak." });
  }

  if (!isOwner) return jsonError("Hanya owner yang dapat mengubah pengaturan MCP.", 403);

  if (body.action === "set-enabled") {
    if (typeof body.enabled !== "boolean") return jsonError("Nilai tidak valid.", 400);
    await db.prepare("UPDATE stores SET mcp_enabled = ? WHERE id = (SELECT id FROM stores ORDER BY id LIMIT 1)").bind(body.enabled ? 1 : 0).run();
    return jsonOk({ message: body.enabled ? "MCP aktif." : "MCP dimatikan. Semua panggilan ditolak." });
  }

  if (body.action === "set-permissions") {
    // mcp:read is always offered (PR-38).
    const permissions = parseMcpPermissions(["mcp:read", ...(Array.isArray(body.permissions) ? body.permissions : [])]);
    if (permissions.length === 0) return jsonError("Izin tidak valid.", 400);
    await db.prepare("UPDATE stores SET mcp_permissions = ? WHERE id = (SELECT id FROM stores ORDER BY id LIMIT 1)").bind(permissions.join(",")).run();
    return jsonOk({ message: "Izin yang boleh diminta klien tersimpan.", data: { offered: permissions } });
  }

  if (body.action === "create-token") {
    const name = String(body.name ?? "").trim().slice(0, 60);
    if (!name) return jsonError("Beri nama token, misalnya \"CI landing page\".", 400);
    const clientId = randomToken("mcpc_");
    await db
      .prepare("INSERT INTO mcp_clients (id, name, redirect_uris, created_at) VALUES (?, ?, '[]', ?)")
      .bind(clientId, `Token: ${name}`, now.toISOString())
      .run();
    const grant = await upsertGrant(db, {
      clientId,
      username: locals.admin.username,
      permissions: ["mcp:read", ...(Array.isArray(body.permissions) ? body.permissions.map(String) : [])],
      now: now.toISOString(),
    });
    if (!grant.ok) {
      await db.prepare("DELETE FROM mcp_clients WHERE id = ?").bind(clientId).run();
      return jsonError("Izin token tidak valid atau tidak ditawarkan toko.", 400);
    }
    const issued = await issuePersonalToken(db, { name, grantId: grant.grantId, origin: url.origin, nowMs: now.getTime() });
    return jsonOk({ message: "Token dibuat. Salin sekarang, token tidak ditampilkan lagi.", data: { token: issued.token, expires_at: issued.expiresAt } }, 201);
  }

  return jsonError("Aksi tidak dikenal.", 400);
};
