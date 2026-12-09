/**
 * Landing page tools (T-64 read, T-65 write; PR-39, PR-40). Every write goes
 * through `createLandingPage` / `updateLandingPage`, the same validation as
 * admin. MCP-specific rules on top:
 * - a page is created or duplicated as a draft (`is_active = 0`), always;
 * - a live page is changed, published or unpublished only with
 *   `mcp:landing:publish`;
 * - an `html` section is added or changed only by an owner or admin, the
 *   same rule as the admin routes (`changesHtmlSections`: raw HTML runs on the
 *   store's own origin);
 * - native (code) pages are read-only, and there is no delete tool.
 */
import { z } from "zod/v4";
import { getRuntimeEnv } from "../../env.ts";
import { bumpTenantCacheVersion } from "../../../platform/control-plane.ts";
import {
  buildLandingPageDuplicateInput,
  changesHtmlSections,
  createLandingPage,
  getLandingPageById,
  LandingPageValidationError,
  listLandingPages,
  NativeLandingReadOnlyError,
  RESERVED_LANDING_SLUGS,
  updateLandingPage,
  type LandingPage,
  type LandingSectionInput,
} from "../../landing-pages.ts";
import { defineTool, McpToolError, type McpToolContext } from "./define.ts";

const SECTION_TYPES = ["html", "form", "headline", "paragraph", "numbered_list", "bullet_list", "image"] as const;

const sectionSchema = z.object({
  type: z.enum(SECTION_TYPES),
  content_html: z.string().optional().describe("html sections only (owner/admin)"),
  content_config: z
    .object({
      text: z.string().optional(),
      align: z.enum(["left", "center", "right"]).optional(),
      size: z.enum(["small", "medium", "large"]).optional(),
      items: z.array(z.string()).optional(),
      src: z.string().optional(),
      alt: z.string().optional(),
    })
    .optional()
    .describe("headline/paragraph: text, align, size; numbered_list/bullet_list: items; image: src, alt"),
  form_config: z
    .object({
      mode: z.enum(["hybrid", "middle", "full"]).optional(),
      selected_variant_id: z.string().optional(),
      section_title: z.string().optional(),
      button_text: z.string().optional(),
    })
    .optional()
    .describe("form sections only"),
});

const pageFields = {
  title: z.string().max(200),
  product_id: z.string().regex(/^\d+$/).describe("From products_list"),
  meta_title: z.string().max(200).optional(),
  meta_description: z.string().max(500).optional(),
  sections: z.array(sectionSchema).max(60).optional(),
};

function toSections(sections: z.infer<typeof sectionSchema>[] | undefined): LandingSectionInput[] | undefined {
  return sections?.map((section) => ({
    type: section.type,
    content_html: section.type === "html" ? section.content_html ?? "" : null,
    content_config: section.content_config ? (section.content_config as LandingSectionInput["content_config"]) : null,
    form_config: section.type === "form" ? section.form_config ?? {} : null,
  }));
}

function urls(page: LandingPage, origin: string) {
  return {
    admin_edit_url: `${origin}/admin/landing-pages/${page.id}/edit`,
    preview_url: `${origin}/${page.slug}?preview=1`,
    live_url: page.is_active ? (page.is_product_page && page.product_slug ? `${origin}/produk/${page.product_slug}` : `${origin}/${page.slug}`) : null,
  };
}

function summary(page: LandingPage, origin: string) {
  return {
    id: page.id,
    slug: page.slug,
    title: page.title,
    status: page.is_active ? "live" : "draft",
    product_id: page.product_id ? String(page.product_id) : null,
    product_title: page.product_title ?? null,
    is_product_page: page.is_product_page === 1,
    editable: page.source !== "native" && !page.id.startsWith("static:"),
    updated_at: page.updated_at,
    ...urls(page, origin),
  };
}

const detail = (page: LandingPage, origin: string) => ({
  ...summary(page, origin),
  meta_title: page.meta_title,
  meta_description: page.meta_description,
  sections: page.sections.map((section) => ({
    type: section.type,
    content_html: section.content_html,
    content_config: section.content_config,
    form_config: section.form_config,
  })),
});

const canWriteHtml = (ctx: McpToolContext) => ctx.role === "owner" || ctx.role === "admin";
const HTML_REFUSED = "Hanya owner atau admin yang dapat menambah atau mengubah section HTML. Pakai section headline, paragraph, list, image atau form.";

async function editablePage(ctx: McpToolContext, id: string): Promise<LandingPage> {
  if (id.startsWith("static:")) throw new McpToolError("Halaman ini bawaan tema dan tidak bisa diubah.");
  const page = await getLandingPageById(ctx.locals, id);
  if (!page) throw new McpToolError(`Landing page ${id} tidak ada di toko ini.`);
  if (page.source === "native") throw new McpToolError("Halaman ini dibuat dari kode dan hanya bisa dibaca.");
  return page;
}

/** Validation errors are the AI's to fix; everything else is a server failure. */
async function landingWrite<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof LandingPageValidationError) throw new McpToolError(error.message);
    if (error instanceof NativeLandingReadOnlyError) throw new McpToolError("Halaman ini dibuat dari kode dan hanya bisa dibaca.");
    throw error;
  }
}

/** A change buyers see must reach them on the next request (edge cache, ADR-029). */
async function bumpStorefront(ctx: McpToolContext) {
  await bumpTenantCacheVersion(getRuntimeEnv(ctx.locals), ctx.locals.tenantContext?.tenantId);
}

export const landingTools = [
  defineTool({
    name: "landing_pages_list",
    title: "List landing pages",
    description: "Landing pages of this store with status (draft/live), product, admin edit URL, preview URL and live URL.",
    permission: "mcp:read",
    readOnly: true,
    input: z.object({ status: z.enum(["all", "draft", "live"]).optional() }),
    async run(ctx, args) {
      const pages = (await listLandingPages(ctx.locals)).filter((page) => !page.id.startsWith("static:"));
      const wanted = args.status ?? "all";
      return {
        landing_pages: pages
          .filter((page) => wanted === "all" || (wanted === "live") === Boolean(page.is_active))
          .map((page) => summary(page, ctx.origin)),
      };
    },
  }),
  defineTool({
    name: "landing_pages_get",
    title: "Get landing page",
    description: "One landing page with its sections, meta and URLs.",
    permission: "mcp:read",
    readOnly: true,
    input: z.object({ id: z.string().max(100) }),
    async run(ctx, args) {
      const page = await getLandingPageById(ctx.locals, args.id);
      if (!page) throw new McpToolError(`Landing page ${args.id} tidak ada di toko ini.`);
      return detail(page, ctx.origin);
    },
  }),
  defineTool({
    name: "landing_pages_section_guide",
    title: "Landing page section guide",
    description: "How to write landing page sections: the allowed types and their fields, form modes, limits and reserved slugs. Read this before creating or updating a page.",
    permission: "mcp:read",
    readOnly: true,
    input: z.object({}),
    async run(ctx) {
      return {
        slug: "lowercase letters, digits and hyphens; must not be a reserved slug or one already used",
        reserved_slugs: [...RESERVED_LANDING_SLUGS].sort(),
        limits: { title: 200, meta_title: 200, meta_description: 500, sections: 60, text: 2000, list_items: 50, html: 100000 },
        section_types: {
          headline: { content_config: { text: "required", align: "left|center|right", size: "small|medium|large" } },
          paragraph: { content_config: { text: "required, plain text", align: "left|center|right" } },
          numbered_list: { content_config: { items: ["plain text"] } },
          bullet_list: { content_config: { items: ["plain text"] } },
          image: { content_config: { src: "an /assets/... URL from media_upload_image", alt: "required" } },
          form: {
            form_config: { mode: "hybrid|middle|full", selected_variant_id: "optional, from products_get", section_title: "optional", button_text: "optional" },
            note: "The order form for the page's product. One form section per page is usual, placed after the offer.",
          },
          html: {
            content_html: "raw HTML",
            note: canWriteHtml(ctx) ? "Allowed for your role. Prefer the typed sections." : "Not allowed for your role (owner/admin only).",
          },
        },
        drafts: "New and duplicated pages are drafts. Publishing needs mcp:landing:publish; otherwise a person publishes in admin.",
      };
    },
  }),
  defineTool({
    name: "landing_pages_create_draft",
    title: "Create landing page draft",
    description: "Creates a new landing page as a draft (not public) for one product. Returns the preview and admin edit URLs.",
    permission: "mcp:landing:write",
    input: z.object({ slug: z.string().max(100), ...pageFields }),
    async run(ctx, args) {
      const sections = toSections(args.sections);
      if (!canWriteHtml(ctx) && changesHtmlSections(sections)) throw new McpToolError(HTML_REFUSED);
      const page = await landingWrite(() =>
        createLandingPage(ctx.locals, {
          slug: args.slug.trim(),
          title: args.title,
          product_id: args.product_id,
          is_active: 0,
          meta_title: args.meta_title ?? null,
          meta_description: args.meta_description ?? null,
          sections,
        }),
      );
      return { created: true, ...detail(page, ctx.origin) };
    },
  }),
  defineTool({
    name: "landing_pages_update",
    title: "Update landing page",
    description: "Changes a landing page. Fields left out stay as they are; `sections`, when given, replaces all sections. A live page needs mcp:landing:publish; otherwise duplicate it and edit the draft.",
    permission: "mcp:landing:write",
    input: z.object({
      id: z.string().max(100),
      slug: z.string().max(100).optional(),
      title: pageFields.title.optional(),
      product_id: pageFields.product_id.optional(),
      meta_title: pageFields.meta_title,
      meta_description: pageFields.meta_description,
      sections: pageFields.sections,
    }),
    async run(ctx, args) {
      const page = await editablePage(ctx, args.id);
      if (page.is_active && !ctx.permissions.includes("mcp:landing:publish")) {
        throw new McpToolError("Halaman ini sedang tayang. Mengubahnya butuh izin mcp:landing:publish. Pakai landing_pages_duplicate lalu ubah draft-nya.");
      }
      const sections = toSections(args.sections);
      if (!canWriteHtml(ctx) && changesHtmlSections(sections, page.sections)) throw new McpToolError(HTML_REFUSED);
      const updated = await landingWrite(() =>
        updateLandingPage(ctx.locals, page.id, {
          slug: args.slug?.trim(),
          title: args.title,
          product_id: args.product_id,
          meta_title: args.meta_title,
          meta_description: args.meta_description,
          sections,
        }),
      );
      if (!updated) throw new McpToolError(`Landing page ${args.id} tidak ada di toko ini.`);
      if (page.is_active) await bumpStorefront(ctx);
      return { updated: true, ...detail(updated, ctx.origin) };
    },
  }),
  defineTool({
    name: "landing_pages_duplicate",
    title: "Duplicate landing page",
    description: "Copies a landing page into a new draft, for a new ad angle or to edit a live page safely.",
    permission: "mcp:landing:write",
    input: z.object({ id: z.string().max(100), slug: z.string().max(100).optional(), title: pageFields.title.optional() }),
    async run(ctx, args) {
      const source = await getLandingPageById(ctx.locals, args.id);
      if (!source || source.id.startsWith("static:")) throw new McpToolError(`Landing page ${args.id} tidak ada di toko ini.`);
      const input = buildLandingPageDuplicateInput(source);
      if (!canWriteHtml(ctx) && changesHtmlSections(input.sections)) throw new McpToolError(HTML_REFUSED);
      const page = await landingWrite(() =>
        createLandingPage(ctx.locals, { ...input, slug: args.slug?.trim() || input.slug, title: args.title ?? input.title, is_active: 0 }),
      );
      return { created: true, ...detail(page, ctx.origin) };
    },
  }),
  defineTool({
    name: "landing_pages_publish",
    title: "Publish landing page",
    description: "Makes a draft landing page public at its URL. Ad traffic and Pixel events start reaching it.",
    permission: "mcp:landing:publish",
    input: z.object({ id: z.string().max(100) }),
    async run(ctx, args) {
      const page = await editablePage(ctx, args.id);
      const updated = await landingWrite(() => updateLandingPage(ctx.locals, page.id, { is_active: 1 }));
      await bumpStorefront(ctx);
      return { published: true, ...summary(updated!, ctx.origin) };
    },
  }),
  defineTool({
    name: "landing_pages_unpublish",
    title: "Unpublish landing page",
    description: "Takes a live landing page back to draft; its URL stops serving buyers.",
    permission: "mcp:landing:publish",
    input: z.object({ id: z.string().max(100) }),
    async run(ctx, args) {
      const page = await editablePage(ctx, args.id);
      const updated = await landingWrite(() => updateLandingPage(ctx.locals, page.id, { is_active: 0 }));
      await bumpStorefront(ctx);
      return { unpublished: true, ...summary(updated!, ctx.origin) };
    },
  }),
];
