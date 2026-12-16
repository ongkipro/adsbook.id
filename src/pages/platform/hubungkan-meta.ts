import type { APIRoute } from "astro";
import { getRuntimeEnv } from "../../lib/env.ts";
import { metaConnectGet, metaConnectPost } from "../../platform/meta-connect-page.ts";

export const prerender = false;

const env = (locals: App.Locals) => (getRuntimeEnv(locals) ?? {}) as Record<string, unknown>;

/** Connect Meta (PR-49): confirm the store, then choose the Pixel. */
export const GET: APIRoute = ({ request, locals }) => metaConnectGet(env(locals), request);
export const POST: APIRoute = ({ request, locals }) => metaConnectPost(env(locals), request);
