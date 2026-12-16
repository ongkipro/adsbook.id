import type { APIRoute } from "astro";
import { getRuntimeEnv } from "../../../../lib/env.ts";
import { ensureControlPlane } from "../../../../platform/control-plane.ts";
import { metaDataDeletion } from "../../../../platform/meta-connect-page.ts";

export const prerender = false;

/** Meta's data deletion request (PR-52): authenticated by its signature alone. */
export const POST: APIRoute = async ({ request, locals }) => {
  const env = (getRuntimeEnv(locals) ?? {}) as Record<string, unknown>;
  await ensureControlPlane(env.PLATFORM_DB as D1Database);
  return metaDataDeletion(env, request);
};
