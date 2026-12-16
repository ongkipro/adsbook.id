import type { APIRoute } from "astro";
import { getRuntimeEnv } from "../../../../lib/env.ts";
import { ensureControlPlane } from "../../../../platform/control-plane.ts";
import { metaDeauthorize } from "../../../../platform/meta-connect-page.ts";

export const prerender = false;

/** Meta's notice that access was removed (PR-52): authenticated by its signature alone. */
export const POST: APIRoute = async ({ request, locals }) => {
  const env = (getRuntimeEnv(locals) ?? {}) as Record<string, unknown>;
  await ensureControlPlane(env.PLATFORM_DB as D1Database);
  return metaDeauthorize(env, request);
};
