import type { APIRoute } from "astro";
import { getRuntimeEnv } from "../../lib/env.ts";
import { metaDataDeletionStatus } from "../../platform/meta-connect-page.ts";

export const prerender = false;

/** Status of a Meta data deletion request (PR-52), opened with the code Meta shows the person. */
export const GET: APIRoute = ({ request, locals }) => metaDataDeletionStatus((getRuntimeEnv(locals) ?? {}) as Record<string, unknown>, request);
