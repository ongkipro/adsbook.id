// RFC 7591 dynamic client registration (T-61). Anonymous by design, so it is
// refused while the store's MCP switch is off and limited per address.
import type { APIRoute } from "astro";
import { readMcpSettings } from "../../lib/mcp/grants";
import { oauthError, registerClient } from "../../lib/mcp/oauth";
import { checkRateLimit, getClientIp } from "../../lib/rate-limit";
export const prerender = false;
export const POST: APIRoute = async ({ locals, request }) => {
  const db = locals.tenantDb;
  if (!locals.tenantContext || !db) return new Response("Not Found", { status: 404 });
  if (!(await readMcpSettings(db, locals.tenantContext.isDemo === true)).enabled) return oauthError("access_denied", "MCP is turned off for this store.", 403);
  const limit = await checkRateLimit(db, `mcp-register:${getClientIp(request.headers)}`, 20, 60 * 60 * 1000);
  if (!limit.allowed) return oauthError("slow_down", "Too many registrations from this address.", 429);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return oauthError("invalid_client_metadata", "JSON body required.");
  }
  return registerClient(db, body, Date.now());
};
