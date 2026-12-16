import type { APIRoute } from "astro";
import { getRuntimeEnv } from "../../../../lib/env.ts";
import { metaConnectCallback } from "../../../../platform/meta-connect-page.ts";

export const prerender = false;

/** The one redirect URI registered with Meta (PR-50): authenticated by the cookie and the single-use state. */
export const GET: APIRoute = ({ request, locals }) => metaConnectCallback((getRuntimeEnv(locals) ?? {}) as Record<string, unknown>, request);
