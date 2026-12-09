// T-64 (PR-39): products and variants. Catalog fields only: no stock-gating, no buyer data.
import { z } from "zod/v4";
import { defineTool, McpToolError } from "./define.ts";

type ProductRow = {
  id: number;
  title: string;
  slug: string;
  category: string | null;
  is_active: number;
  image_url: string | null;
  product_type: string | null;
  description: string | null;
};

const toProduct = (row: ProductRow, origin: string) => ({
  id: String(row.id),
  title: row.title,
  slug: row.slug,
  category: row.category,
  active: row.is_active === 1,
  product_type: row.product_type ?? "physical",
  image_url: row.image_url ? new URL(row.image_url, origin).toString() : null,
  url: `${origin}/produk/${row.slug}`,
});

export const productTools = [
  defineTool({
    name: "products_list",
    title: "List products",
    description: "Products of this store (id, title, slug, price range). Use the id as product_id for a landing page.",
    permission: "mcp:read",
    readOnly: true,
    input: z.object({
      search: z.string().max(100).optional().describe("Part of the title"),
      include_inactive: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    async run(ctx, args) {
      const { results } = await ctx.db
        .prepare(
          `SELECT p.id, p.title, p.slug, p.category, p.is_active, p.image_url, p.product_type, NULL AS description,
                  MIN(v.price) AS min_price, MAX(v.price) AS max_price, COUNT(v.id) AS variants
           FROM products p LEFT JOIN product_variants v ON v.product_id = p.id
           WHERE (? = 1 OR p.is_active = 1) AND (? = '' OR p.title LIKE '%' || ? || '%')
           GROUP BY p.id ORDER BY p.id DESC LIMIT ?`,
        )
        .bind(args.include_inactive ? 1 : 0, args.search ?? "", args.search ?? "", args.limit ?? 50)
        .all<ProductRow & { min_price: number | null; max_price: number | null; variants: number }>();
      return {
        currency: "IDR",
        products: (results ?? []).map((row) => ({
          ...toProduct(row, ctx.origin),
          price_min: row.min_price,
          price_max: row.max_price,
          variants: Number(row.variants),
        })),
      };
    },
  }),
  defineTool({
    name: "products_get",
    title: "Get product",
    description: "One product with its variants (id, title, price, compare price, weight) and description.",
    permission: "mcp:read",
    readOnly: true,
    input: z.object({ product_id: z.string().regex(/^\d+$/).describe("From products_list") }),
    async run(ctx, args) {
      const row = await ctx.db
        .prepare("SELECT id, title, slug, category, is_active, image_url, product_type, description FROM products WHERE id = ?")
        .bind(Number(args.product_id))
        .first<ProductRow>();
      if (!row) throw new McpToolError(`Produk ${args.product_id} tidak ada di toko ini.`);
      const { results } = await ctx.db
        .prepare("SELECT id, title, price, compare_price, weight_grams FROM product_variants WHERE product_id = ? ORDER BY id")
        .bind(row.id)
        .all<{ id: number; title: string; price: number; compare_price: number | null; weight_grams: number }>();
      return {
        currency: "IDR",
        ...toProduct(row, ctx.origin),
        description: row.description,
        variants: (results ?? []).map((variant) => ({ ...variant, id: String(variant.id) })),
      };
    },
  }),
];
