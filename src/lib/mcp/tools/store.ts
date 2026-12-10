// T-64 (PR-39): store overview. Names, hosts, plan state and a setup checklist; no secret, no buyer data.
import { z } from "zod/v4";
import { billingState } from "../../../platform/billing.ts";
import { buildSetupChecklist, readSetupFacts } from "../../setup-checklist.ts";
import { defineTool } from "./define.ts";

export const storeTools = [
  defineTool({
    name: "store_get_overview",
    title: "Store overview",
    description: "The store's name, hosts, catalog mode, subscription state, counts and setup checklist.",
    permission: "mcp:read",
    readOnly: true,
    input: z.object({}),
    async run(ctx) {
      const tenant = ctx.locals.tenantContext;
      const row = await ctx.db
        .prepare(
          `SELECT s.name, s.slug, s.catalog_mode, s.support_whatsapp IS NOT NULL AND s.support_whatsapp <> '' AS has_whatsapp,
                  s.meta_pixel_id IS NOT NULL AND s.meta_pixel_id <> '' AS has_pixel,
                  s.meta_capi_token IS NOT NULL AND s.meta_capi_token <> '' AS has_capi,
                  (SELECT COUNT(*) FROM products WHERE is_active = 1) AS active_products,
                  (SELECT COUNT(*) FROM landing_pages WHERE source IS NOT 'native') AS landing_pages,
                  (SELECT COUNT(*) FROM landing_pages WHERE source IS NOT 'native' AND is_active = 1) AS live_landing_pages
           FROM stores s ORDER BY s.id LIMIT 1`,
        )
        .first<Record<string, string | number | null>>();
      if (!row) throw new Error("store row missing");
      // PR-46: the same steps as admin › Status & setup; `required` ones are the ready predicate (PR-23).
      const facts = await readSetupFacts(ctx.db, ctx.locals);
      const steps = facts ? buildSetupChecklist(facts) : [];
      const plan = tenant?.isDemo ? "demo" : billingState(tenant ?? {}, new Date(ctx.nowMs));
      return {
        name: row.name,
        slug: row.slug,
        host: ctx.origin,
        primary_host: tenant?.primaryHost ?? null,
        catalog_mode: row.catalog_mode ?? "hybrid",
        plan_state: plan,
        plan_note:
          plan === "preview" || plan === "expired"
            ? "Store is not live: it takes no orders and sends no ad signal until the owner activates a subscription in admin › Langganan."
            : null,
        counts: {
          active_products: Number(row.active_products),
          landing_pages: Number(row.landing_pages),
          live_landing_pages: Number(row.live_landing_pages),
        },
        setup: {
          has_active_product: Number(row.active_products) > 0,
          has_whatsapp_number: row.has_whatsapp === 1,
          has_meta_pixel: row.has_pixel === 1,
          has_meta_capi_token: row.has_capi === 1,
          ready_for_buyers: steps.length > 0 && steps.every((step) => !step.required || step.done),
          open_steps: steps
            .filter((step) => !step.done)
            .map((step) => ({ id: step.id, label: step.label, required: step.required, admin_path: step.href })),
        },
        you: { username: ctx.username, role: ctx.role, permissions: ctx.permissions },
      };
    },
  }),
];
