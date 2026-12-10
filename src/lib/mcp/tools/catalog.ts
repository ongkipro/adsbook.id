// PR-46 (T-74): product setup. The admin's own parser, create path and publication check; no delete,
// no edit of an existing product's variants or prices (that stays in admin › Katalog). Physical
// products only: a digital product's buyer access link is a URL, and no MCP tool takes a URL input
// (media.test.ts), so digital products stay in admin.
import { z } from "zod/v4";
import { getPublicProductValidationError } from "../../catalog-data.ts";
import { createProduct, parseProductMutationPayload, updateProductActiveStatus } from "../../product-mutation.ts";
import { defineTool, McpToolError } from "./define.ts";

const variant = z.object({
  sku: z.string().min(1).max(64).describe("Unique across the store"),
  title: z.string().min(1).max(120).describe("e.g. 250 gr, Merah / L"),
  price: z.number().int().positive().describe("IDR, whole rupiah"),
  compare_price: z.number().int().positive().nullable().optional().describe("Strike-through price, above price"),
  weight_grams: z.number().int().positive().max(50_000).optional().describe("Required for a physical product"),
  stock: z.number().int().min(0).optional(),
});

export const catalogTools = [
  defineTool({
    name: "products_create",
    title: "Create product",
    description:
      "Adds a physical product with its variants, validated exactly like admin › Katalog. Saved inactive unless is_active is true and it has a title, slug, image and a priced variant. Upload the image first with media_upload_image and pass its /assets/uploads/… path as image_path. Digital products are added in admin.",
    permission: "mcp:catalog:write",
    input: z.object({
      title: z.string().min(1).max(200),
      slug: z.string().min(1).max(120).describe("URL part: lowercase letters, digits and hyphens"),
      category: z.string().min(1).max(80),
      description: z.string().max(20_000).optional(),
      brand: z.string().max(80).optional(),
      image_path: z
        .string()
        .regex(/^\/assets\/uploads\/(?!.*\.\.)[\w./-]+\.webp$/)
        .optional()
        .describe("The url media_upload_image returned, e.g. /assets/uploads/2026-12-10/….webp"),
      is_active: z.boolean().optional().describe("Default false (draft)"),
      variants: z.array(variant).min(1).max(50),
    }),
    async run(ctx, args) {
      const { image_path, ...rest } = args;
      const parsed = parseProductMutationPayload(
        { ...rest, image_url: image_path, product_type: "physical", is_active: args.is_active ?? false },
        false,
      );
      if ("error" in parsed) throw new McpToolError(parsed.error);
      const created = await createProduct(ctx.db, parsed.value);
      if (!created.ok) throw new McpToolError(created.error);
      return {
        product_id: String(created.id),
        active: parsed.value.is_active,
        url: `${ctx.origin}/produk/${parsed.value.slug}`,
        admin_url: `${ctx.origin}/admin/products`,
      };
    },
  }),
  defineTool({
    name: "products_set_active",
    title: "Activate or deactivate product",
    description: "Shows (true) or hides (false) a product to buyers. Activation needs a title, slug, image and a priced variant.",
    permission: "mcp:catalog:write",
    input: z.object({
      product_id: z.string().regex(/^\d+$/).describe("From products_list"),
      is_active: z.boolean(),
    }),
    async run(ctx, args) {
      const id = Number(args.product_id);
      const product = await ctx.db
        .prepare("SELECT id, title, slug, image_url FROM products WHERE id = ?")
        .bind(id)
        .first<{ id: number; title: string; slug: string; image_url: string | null }>();
      if (!product) throw new McpToolError(`Produk ${args.product_id} tidak ada di toko ini.`);
      if (args.is_active) {
        const { results } = await ctx.db
          .prepare("SELECT title, price FROM product_variants WHERE product_id = ?")
          .bind(id)
          .all<{ title: string; price: number }>();
        const refusal = getPublicProductValidationError(product, results ?? []);
        if (refusal) throw new McpToolError(refusal);
      }
      await updateProductActiveStatus(ctx.db, { id, is_active: args.is_active });
      return { product_id: args.product_id, active: args.is_active };
    },
  }),
];
