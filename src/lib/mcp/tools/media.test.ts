// T-67 (PR-40): image upload — WebP within the store image rules, tenant prefix, no URL input.
import assert from "node:assert/strict";
import test from "node:test";

import { handleMcpRequest, MCP_TOOLS } from "../server.ts";
import { callTool, connect, hostOf, localsFor, mcpTenant, NOW, platformDbWithPlan } from "../testing.ts";

const A = hostOf("toko-a");

/** A minimal VP8X WebP header with the given canvas size, padded to `bytes`. */
function webp(width: number, height: number, bytes = 64): Uint8Array {
  const out = new Uint8Array(bytes);
  const ascii = (offset: number, text: string) => [...text].forEach((char, index) => (out[offset + index] = char.charCodeAt(0)));
  ascii(0, "RIFF");
  new DataView(out.buffer).setUint32(4, bytes - 8, true);
  ascii(8, "WEBP");
  ascii(12, "VP8X");
  new DataView(out.buffer).setUint32(16, 10, true);
  const w = width - 1;
  const h = height - 1;
  out.set([w & 255, (w >> 8) & 255, (w >> 16) & 255, h & 255, (h >> 8) & 255, (h >> 16) & 255], 24);
  return out;
}
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

function bucket() {
  const stored = new Map<string, { bytes: Uint8Array; type?: string }>();
  return {
    stored,
    async put(key: string, value: Uint8Array, options?: { httpMetadata?: { contentType?: string } }) {
      stored.set(key, { bytes: value, type: options?.httpMetadata?.contentType });
      return null;
    },
    async get() {
      return null;
    },
    async delete() {},
  };
}

test("a WebP within the rules lands under the tenant prefix and can be used in an image section", async () => {
  const db = mcpTenant("toko-a");
  const r2 = bucket();
  const { access } = await connect(db, "toko-a", "ads@toko-a.test", "advertiser", ["mcp:read", "mcp:landing:write"]);
  const handle = (request: Request) => handleMcpRequest({ locals: localsFor(db, "toko-a", { ASSET_BUCKET: r2, PLATFORM_DB: platformDbWithPlan("toko-a") }), db, request, nowMs: NOW });
  const uploaded = await callTool(handle, A, access, "media_upload_image", { image_base64: `data:image/webp;base64,${b64(webp(480, 300))}` });
  assert.equal(uploaded.isError, false, uploaded.text);
  const [key] = [...r2.stored.keys()];
  assert.match(key!, /^t\/tenant-toko-a\/uploads\/2026-12-09\/[0-9a-f-]+\.webp$/);
  assert.equal(r2.stored.get(key!)?.type, "image/webp");
  assert.equal(uploaded.json.url, `/${key!.replace(/^t\/tenant-toko-a\//, "assets/")}`);

  const page = await callTool(handle, A, access, "landing_pages_create_draft", {
    slug: "with-image",
    title: "x",
    product_id: "10001",
    sections: [{ type: "image", content_config: { src: uploaded.json.url, alt: "Madu" } }],
  });
  assert.equal(page.isError, false, page.text);
});

test("refused: SVG, PNG, a fake header, too wide, too big; no tool takes a URL", async () => {
  const db = mcpTenant("toko-a");
  const r2 = bucket();
  const { access } = await connect(db, "toko-a", "owner@toko-a.test", "owner", ["mcp:read", "mcp:landing:write"]);
  const handle = (request: Request) => handleMcpRequest({ locals: localsFor(db, "toko-a", { ASSET_BUCKET: r2, PLATFORM_DB: platformDbWithPlan("toko-a") }), db, request, nowMs: NOW });
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(40).fill(0)]);
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');
  const fake = new TextEncoder().encode("RIFF....WEBPnot really an image at all");
  for (const [label, bytes] of [["png", png], ["svg", svg], ["fake", fake], ["wide", webp(481, 100)], ["big", webp(400, 100, 300 * 1024 + 1)]] as const) {
    const result = await callTool(handle, A, access, "media_upload_image", { image_base64: b64(bytes) });
    assert.equal(result.isError, true, label);
  }
  assert.equal(r2.stored.size, 0);
  assert.equal((await callTool(handle, A, access, "media_upload_image", { image_base64: "not base64!!" })).isError, true);

  for (const tool of MCP_TOOLS) {
    const keys = Object.keys(tool.input.shape);
    assert.equal(keys.some((key) => /url|href|link/i.test(key)), false, `${tool.name} takes a URL-like input: ${keys}`);
  }
});
