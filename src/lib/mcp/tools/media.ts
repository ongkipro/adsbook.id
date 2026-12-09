/**
 * T-67 (PR-40): image upload for an `image` section. Same rules as the admin
 * upload (`/api/admin/upload-r2`, src/lib/image-rules.ts): a store image is a
 * WebP at most 480 px wide and 300 KB, checked from its bytes, stored under
 * the tenant's own R2 prefix and counted against the plan's media cap.
 * Base64 in the call only: there is no URL input, so no server-side fetch
 * (no SSRF path). An AI client converts and resizes before calling.
 */
import { z } from "zod/v4";
import { getRuntimeEnv } from "../../env.ts";
import { checkStoredVariant, IMAGE_VARIANTS, webpDimensions } from "../../image-rules.ts";
import { tenantR2 } from "../../../platform/keys.ts";
import { checkPlanCap, recordUsage } from "../../../platform/plans.ts";
import { defineTool, McpToolError } from "./define.ts";

const RULE = IMAGE_VARIANTS.display;
const REFUSED = `Gambar harus WebP, lebar maksimal ${RULE.maxWidth} px dan maksimal ${RULE.maxBytes / 1024} KB. Ubah dulu (misalnya cwebp -resize ${RULE.maxWidth} 0 -q 80), lalu kirim ulang.`;

export function decodeBase64Image(value: string): Uint8Array | null {
  const body = value.replace(/^data:image\/webp;base64,/, "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(body) || body.length === 0) return null;
  try {
    return Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

export const mediaTools = [
  defineTool({
    name: "media_upload_image",
    title: "Upload image",
    description: `Uploads one image for a landing page image section and returns its URL. WebP only, at most ${RULE.maxWidth} px wide and ${RULE.maxBytes / 1024} KB, sent as base64. No URL input.`,
    permission: "mcp:landing:write",
    input: z.object({
      image_base64: z.string().max(Math.ceil((RULE.maxBytes * 4) / 3) + 64).describe("The WebP file as base64 (a data:image/webp;base64, prefix is fine)"),
    }),
    async run(ctx, args) {
      const bytes = decodeBase64Image(args.image_base64);
      if (!bytes) throw new McpToolError("image_base64 bukan base64 yang valid.");
      const dimensions = webpDimensions(bytes);
      if (!dimensions || dimensions.width > RULE.maxWidth) throw new McpToolError(REFUSED);
      const check = checkStoredVariant("display", { type: "image/webp", size: bytes.byteLength });
      if (!check.ok) throw new McpToolError(REFUSED);

      const env = getRuntimeEnv(ctx.locals) as Record<string, unknown> | undefined;
      const tenantId = ctx.locals.tenantContext?.tenantId;
      const bucket = tenantId ? tenantR2(env as never, tenantId) : undefined;
      if (!bucket || !tenantId) throw new Error("asset storage unavailable");
      const platformDb = env?.PLATFORM_DB as D1Database | undefined;
      const spent = await checkPlanCap(platformDb, tenantId, "media", true);
      if (!spent.allowed) throw new McpToolError(spent.error);

      const fileName = `uploads/${new Date(ctx.nowMs).toISOString().slice(0, 10)}/${crypto.randomUUID()}.webp`;
      await bucket.put(fileName, bytes, {
        httpMetadata: { contentType: RULE.type, cacheControl: "public, max-age=31536000, immutable", contentDisposition: "inline" },
      });
      if (platformDb) {
        await recordUsage(platformDb, tenantId, { mediaBytes: bytes.byteLength }).catch((error) =>
          console.error("usage-record-failed", { tenant_id: tenantId, error: String(error) }),
        );
      }
      return {
        url: `/assets/${fileName}`,
        absolute_url: `${ctx.origin}/assets/${fileName}`,
        width: dimensions.width,
        height: dimensions.height,
        use_in: { type: "image", content_config: { src: `/assets/${fileName}`, alt: "describe the image" } },
      };
    },
  }),
];
