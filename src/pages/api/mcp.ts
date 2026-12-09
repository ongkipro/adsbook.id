// The seller MCP endpoint (ADR-044, T-63). Logic: src/lib/mcp/server.ts.
import type { APIRoute } from "astro";
import { handleMcpRequest } from "../../lib/mcp/server";
export const prerender = false;
export const ALL: APIRoute = async ({ locals, request }) => {
  const db = locals.tenantDb;
  if (!locals.tenantContext || !db) return new Response("Not Found", { status: 404 });
  return handleMcpRequest({ locals, db, request, nowMs: Date.now() });
};
