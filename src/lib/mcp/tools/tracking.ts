// T-64 / T-68 (PR-39, PR-41): Meta tracking status and actions. The CAPI token
// is read only to call Meta and leaves as a yes/no flag (Q-12).
import { z } from "zod/v4";
import { countRecoverableEvents } from "../../capi-outbox.ts";
import {
  checkMetaPixelForSave,
  LOGIN_PIXEL_REFUSAL,
  loginPixelChangeRefusal,
  metaRequestContext,
  META_TEST_CODE_PATTERN,
  readMetaCredentials,
  requeueMetaCapi,
  savePixelOnly,
  sendMetaTestEvent,
} from "../../meta-ads-actions.ts";
import { defineTool, McpToolError } from "./define.ts";

async function credentials(db: D1Database) {
  const found = await readMetaCredentials(db);
  if (!found) throw new Error("store row missing");
  return found;
}

export const trackingTools = [
  defineTool({
    name: "tracking_get_status",
    title: "Meta tracking status",
    description: "Meta Pixel ID, whether a Conversions API token is set (yes/no only), failed events that can be resent, last delivered event time.",
    permission: "mcp:read",
    readOnly: true,
    input: z.object({}),
    async run(ctx) {
      const row = await ctx.db
        .prepare(
          `SELECT s.meta_pixel_id, s.meta_capi_token IS NOT NULL AND s.meta_capi_token <> '' AS token_set,
                  (SELECT MAX(updated_at) FROM capi_event_outbox WHERE status = 'sent') AS last_sent_at,
                  (SELECT COUNT(*) FROM capi_event_outbox WHERE status = 'pending') AS pending
           FROM stores s ORDER BY s.id LIMIT 1`,
        )
        .first<{ meta_pixel_id: string | null; token_set: number; last_sent_at: string | null; pending: number }>();
      if (!row) throw new Error("store row missing");
      return {
        meta_pixel_id: row.meta_pixel_id ?? null,
        capi_token_set: row.token_set === 1,
        capi_token_note: "The Conversions API token is set only in admin › Iklan & tracking, never through MCP.",
        capi_pending_events: Number(row.pending),
        capi_recoverable_events: await countRecoverableEvents(ctx.db).catch(() => 0),
        capi_last_delivered_at: row.last_sent_at,
        test_events_hint: "To test, take the Test Event Code from Meta Events Manager › Test Events and call tracking_send_test_event.",
      };
    },
  }),
  defineTool({
    name: "tracking_set_meta_pixel",
    title: "Set Meta Pixel ID",
    description: "Saves the store's Meta Pixel (Dataset) ID, checked the same way as admin › Iklan & tracking. Empty string removes it. Does not touch the Conversions API token.",
    permission: "mcp:tracking:write",
    input: z.object({ pixel_id: z.string().max(25).describe("Digits only, from Events Manager › Data Sources › Settings; empty to remove") }),
    async run(ctx, args) {
      const pixelId = args.pixel_id.trim();
      const refusal = await loginPixelChangeRefusal(ctx.db, pixelId);
      if (refusal) throw new McpToolError(refusal);
      const current = await credentials(ctx.db);
      const check = await checkMetaPixelForSave(pixelId, current.pixelId || null, current.token);
      if (!check.ok) throw new McpToolError(check.error);
      if (!(await savePixelOnly(ctx.db, pixelId)).meta.changes) throw new McpToolError(LOGIN_PIXEL_REFUSAL);
      return { saved: true, meta_pixel_id: pixelId || null, warning: check.warning ?? null };
    },
  }),
  defineTool({
    name: "tracking_send_test_event",
    title: "Send Meta test event",
    description: "Sends one PageView through the store's Conversions API with a Test Event Code, so it shows in Events Manager › Test Events and never counts as a conversion.",
    permission: "mcp:tracking:write",
    input: z.object({ test_event_code: z.string().max(24).describe("TEST followed by digits, from Events Manager › Test Events") }),
    async run(ctx, args) {
      const code = args.test_event_code.trim().toUpperCase();
      if (!META_TEST_CODE_PATTERN.test(code)) throw new McpToolError("Meta Test Event Code harus berformat TEST diikuti 3–20 digit.");
      const current = await credentials(ctx.db);
      const result = await sendMetaTestEvent({ pixelId: current.pixelId, token: current.token, testEventCode: code, context: metaRequestContext(ctx.request) });
      if (result.refused) throw new McpToolError(result.message);
      return { accepted: result.success, message: result.message };
    },
  }),
  defineTool({
    name: "tracking_requeue_capi",
    title: "Resend failed Meta events",
    description: "Resends Conversions API events that failed in the last days, after checking the saved token works.",
    permission: "mcp:tracking:write",
    input: z.object({}),
    async run(ctx) {
      const current = await credentials(ctx.db);
      const result = await requeueMetaCapi({ database: ctx.db, pixelId: current.pixelId, token: current.token, context: metaRequestContext(ctx.request) });
      if (!result.success) throw new McpToolError(result.message);
      return { message: result.message, ...result.data };
    },
  }),
];
