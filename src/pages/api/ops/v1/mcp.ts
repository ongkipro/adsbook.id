import type { APIRoute } from "astro";
import { handleOpsMcpRequest, opsMcpMethodNotAllowed } from "../../../../lib/ops-mcp";

export const prerender = false;

/** A0: read-only MCP over the operations API (`src/lib/ops-mcp.ts`). */
export const POST: APIRoute = ({ request, locals }) => handleOpsMcpRequest(request, locals);
export const GET: APIRoute = () => opsMcpMethodNotAllowed();
export const DELETE: APIRoute = () => opsMcpMethodNotAllowed();
