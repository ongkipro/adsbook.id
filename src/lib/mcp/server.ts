/**
 * `POST /api/mcp` on a seller host (ADR-044, PR-36, T-63).
 *
 * Stateless: every request builds a fresh MCP server for the grant behind its
 * bearer token. The MCP SDK's own `createMcpHandler` (with the stateless
 * legacy fallback, so clients on 2025-06-18 and older still work) handles the
 * protocol; this file owns what is ours: host, Origin, the store switch, the
 * bearer token, and the per-call rule that a tool runs only when the grant,
 * the user's current role and the limits all allow it, with one audit row.
 */
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { AdminRole } from "../auth.ts";
import { writeMcpAudit, type McpAuditOutcome } from "./audit.ts";
import { authorizeMcpCall, readMcpSettings } from "./grants.ts";
import { checkMcpLimits } from "./limits.ts";
import { jsonResponse, unauthorizedResponse, verifyAccessToken } from "./oauth.ts";
import { McpToolError, type McpTool, type McpToolContext } from "./tools/define.ts";
import { bankTools } from "./tools/bank.ts";
import { catalogTools } from "./tools/catalog.ts";
import { landingTools } from "./tools/landing.ts";
import { mediaTools } from "./tools/media.ts";
import { productTools } from "./tools/products.ts";
import { storeTools } from "./tools/store.ts";
import { trackingTools } from "./tools/tracking.ts";
import { warehouseTools } from "./tools/warehouse.ts";

export const MCP_TOOLS: readonly McpTool[] = [
  ...storeTools,
  ...productTools,
  ...catalogTools,
  ...warehouseTools,
  ...bankTools,
  ...landingTools,
  ...mediaTools,
  ...trackingTools,
];

const PERMISSION_MESSAGES: Record<string, string> = {
  permission_missing: "Izin {permission} belum diberikan ke aplikasi ini. Minta pemilik toko menambahkannya: hubungkan ulang dan centang izin itu.",
  role_forbids: "Peran Anda di toko ini tidak boleh memakai {permission}.",
  mcp_disabled: "MCP sedang dimatikan untuk toko ini.",
  unauthorized: "Akses aplikasi ini sudah dicabut. Hubungkan ulang.",
};

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

const textResult = (value: unknown, isError = false): ToolResult => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

const isDemo = (locals: App.Locals) => locals.tenantContext?.isDemo === true;

/** One tool call: limits → authorization → run → one audit row. A limit refusal writes nothing. */
export async function runTool(tool: McpTool, ctx: McpToolContext & { grantId: string }, args: unknown): Promise<ToolResult> {
  const limit = await checkMcpLimits(ctx.db, ctx.grantId, ctx.nowMs);
  if (!limit.ok) {
    return textResult(
      limit.reason === "rate_limited"
        ? `Terlalu banyak panggilan (maks 60 per menit). Coba lagi setelah ${limit.resetAt}.`
        : `Kuota bulan ini (5.000 panggilan) sudah habis. Terbuka lagi ${limit.resetAt}.`,
      true,
    );
  }
  const audit = (outcome: McpAuditOutcome) =>
    writeMcpAudit(ctx.db, { grantId: ctx.grantId, username: ctx.username, tool: tool.name, outcome, nowMs: ctx.nowMs });
  const auth = await authorizeMcpCall(ctx.db, ctx.grantId, tool.permission, isDemo(ctx.locals));
  if (!auth.ok) {
    await audit("denied");
    return textResult(PERMISSION_MESSAGES[auth.reason]!.replace("{permission}", tool.permission), true);
  }
  try {
    const result = await tool.run({ ...ctx, role: auth.role, permissions: auth.permissions }, args as never);
    await audit("ok");
    return textResult(result);
  } catch (error) {
    await audit("error");
    if (error instanceof McpToolError) return textResult(error.message, true);
    console.error("mcp-tool-failed", { tool: tool.name, error: error instanceof Error ? error.message : String(error) });
    return textResult("Terjadi kesalahan di server. Coba lagi sebentar lagi.", true);
  }
}

function buildServer(ctx: McpToolContext & { grantId: string }) {
  const server = new McpServer(
    { name: "adsbook.id", version: "1.0.0" },
    {
      instructions:
        "Tools for one adsbook.id store. Landing pages are created as drafts; a person publishes them unless the grant holds mcp:landing:publish. Call landing_pages_section_guide before writing sections. To set up a new store, read store_get_overview setup.open_steps and work through them (products, warehouse, bank account); the Mengantar API key and payment keys are set only in admin. No tool returns buyer data or secrets.",
    },
  );
  for (const tool of MCP_TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: `${tool.description} (izin: ${tool.permission})`,
        inputSchema: tool.input,
        annotations: { readOnlyHint: tool.readOnly === true, destructiveHint: false, openWorldHint: false },
      },
      (args: unknown) => runTool(tool, ctx, args),
    );
  }
  return server;
}

/**
 * Transport rules first, then the token. `Origin` is optional (CLI clients send
 * none) but when present must be this host: a browser page elsewhere must not
 * drive a seller's tools (DNS rebinding, MCP transport spec).
 */
export async function handleMcpRequest(input: {
  locals: App.Locals;
  db: D1Database;
  request: Request;
  nowMs: number;
}): Promise<Response> {
  const { request, db } = input;
  const url = new URL(request.url);
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== url.origin) return jsonResponse({ error: "forbidden_origin" }, 403);
  if (!(await readMcpSettings(db, isDemo(input.locals))).enabled) return jsonResponse({ error: "mcp_disabled", error_description: "MCP is turned off for this store." }, 403);
  const grantId = await verifyAccessToken(db, request, url.origin, input.nowMs);
  if (!grantId) return unauthorizedResponse(url.origin, request.headers.has("authorization") ? "invalid_token" : undefined);
  // The grant may be revoked or the user removed since the token was issued: 401 so the client signs in again.
  const auth = await authorizeMcpCall(db, grantId, "mcp:read", isDemo(input.locals));
  if (!auth.ok && auth.reason === "unauthorized") return unauthorizedResponse(url.origin, "invalid_token");

  const ctx = {
    locals: input.locals,
    db,
    request,
    origin: url.origin,
    grantId,
    username: auth.ok ? auth.username : "",
    role: auth.ok ? auth.role : ("customer_service" as AdminRole),
    permissions: auth.ok ? auth.permissions : [],
    nowMs: input.nowMs,
  };
  if (!auth.ok) {
    // No mcp:read, yet a live grant (e.g. a write-only grant): resolve the user for the audit rows.
    const row = await db.prepare("SELECT username FROM mcp_grants WHERE id = ?").bind(grantId).first<{ username: string }>();
    ctx.username = row?.username ?? "";
  }
  const handler = createMcpHandler(() => buildServer(ctx), { legacy: "stateless" });
  const response = await handler.fetch(request);
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
