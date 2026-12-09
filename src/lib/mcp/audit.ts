/**
 * MCP activity log (PR-43, T-69): one row per tool call, names and outcomes
 * only, kept 90 days. The hourly tenant run also drops expired tokens and
 * registered clients that never got a grant.
 */
export const MCP_AUDIT_RETENTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

export type McpAuditOutcome = "ok" | "error" | "denied";

export async function writeMcpAudit(
  db: D1Database,
  row: { grantId: string; username: string; tool: string; outcome: McpAuditOutcome; nowMs: number },
): Promise<void> {
  const at = new Date(row.nowMs).toISOString();
  await db.batch([
    db.prepare("INSERT INTO mcp_audit (at, grant_id, username, tool, outcome) VALUES (?, ?, ?, ?, ?)").bind(at, row.grantId, row.username, row.tool, row.outcome),
    // "Terakhir dipakai" in the admin list.
    db.prepare("UPDATE mcp_grants SET last_used_at = ? WHERE id = ?").bind(at, row.grantId),
  ]);
}

export type McpAuditEntry = { at: string; username: string; client_name: string | null; tool: string; outcome: string };

export async function listMcpAudit(db: D1Database, limit = 50): Promise<McpAuditEntry[]> {
  const { results } = await db
    .prepare(
      `SELECT a.at, a.username, c.name AS client_name, a.tool, a.outcome
       FROM mcp_audit a LEFT JOIN mcp_grants g ON g.id = a.grant_id LEFT JOIN mcp_clients c ON c.id = g.client_id
       ORDER BY a.id DESC LIMIT ?`,
    )
    .bind(limit)
    .all<McpAuditEntry>();
  return results ?? [];
}

/** Hourly: audit rows past retention, expired or spent tokens, and day-old clients with no grant. */
export async function purgeMcpRecords(db: D1Database, now: Date): Promise<number> {
  const nowMs = now.getTime();
  const results = await db.batch([
    db.prepare("DELETE FROM mcp_audit WHERE at < ?").bind(new Date(nowMs - MCP_AUDIT_RETENTION_DAYS * DAY_MS).toISOString()),
    // A spent refresh token is kept until it expires: presenting it again is
    // how reuse is detected (oauth.ts `spend`).
    db.prepare("DELETE FROM mcp_tokens WHERE expires_at < ?").bind(now.toISOString()),
    db
      .prepare("DELETE FROM mcp_clients WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM mcp_grants g WHERE g.client_id = mcp_clients.id)")
      .bind(new Date(nowMs - DAY_MS).toISOString()),
  ]);
  return results.reduce((total, result) => total + (result.meta?.changes ?? 0), 0);
}
