/**
 * MCP call limits (PR-43, T-69): 60 tool calls per minute per grant, 5,000
 * per calendar month (WIB) per store, on every plan (Q-11). Counted in the
 * tenant store, never KV (ADR-021). A refused call writes nothing.
 */
import { checkRateLimit } from "../rate-limit.ts";

export const MCP_CALLS_PER_MINUTE = 60;
export const MCP_CALLS_PER_MONTH = 5_000;
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

/** Start of the WIB calendar month containing `nowMs`, and of the next one, as UTC epoch ms. */
export function wibMonthBounds(nowMs: number): { start: number; next: number } {
  const wib = new Date(nowMs + WIB_OFFSET_MS);
  const start = Date.UTC(wib.getUTCFullYear(), wib.getUTCMonth(), 1) - WIB_OFFSET_MS;
  const next = Date.UTC(wib.getUTCFullYear(), wib.getUTCMonth() + 1, 1) - WIB_OFFSET_MS;
  return { start, next };
}

/** Calls this WIB month: the audit rows themselves, so the meter and the limit read the same number. */
export async function monthlyMcpCalls(db: D1Database, nowMs: number): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM mcp_audit WHERE at >= ?")
    .bind(new Date(wibMonthBounds(nowMs).start).toISOString())
    .first<{ n: number }>();
  return Number(row?.n) || 0;
}

export type McpLimitVerdict = { ok: true } | { ok: false; reason: "rate_limited" | "quota_exceeded"; resetAt: string };

export async function checkMcpLimits(db: D1Database, grantId: string, nowMs: number): Promise<McpLimitVerdict> {
  if ((await monthlyMcpCalls(db, nowMs)) >= MCP_CALLS_PER_MONTH) {
    return { ok: false, reason: "quota_exceeded", resetAt: new Date(wibMonthBounds(nowMs).next).toISOString() };
  }
  // Fails open on a store error like every other spam brake; the monthly
  // count above is the hard limit.
  const minute = await checkRateLimit(db, `mcp-call:${grantId}`, MCP_CALLS_PER_MINUTE, 60_000);
  if (!minute.allowed) return { ok: false, reason: "rate_limited", resetAt: new Date(minute.resetAt).toISOString() };
  return { ok: true };
}
