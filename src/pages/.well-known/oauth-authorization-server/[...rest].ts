// RFC 8414 metadata: the store host is its own authorization server (ADR-044, T-61).
import type { APIRoute } from "astro";
import { authorizationServerMetadata, jsonResponse } from "../../../lib/mcp/oauth";
export const prerender = false;
export const GET: APIRoute = ({ locals, url, params }) => {
  if (!locals.tenantContext || !locals.tenantDb) return new Response("Not Found", { status: 404 });
  if (params.rest && params.rest !== "api/mcp") return new Response("Not Found", { status: 404 });
  return jsonResponse(authorizationServerMetadata(url.origin));
};
