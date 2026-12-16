/**
 * Meta Pixel / Conversions API actions shared by admin › Iklan & tracking
 * (`PUT /api/admin/ads`) and the MCP tracking tools (T-68, PR-41). Moved out of
 * the route unchanged so both paths validate and answer the same way. The CAPI
 * token is read here and passed to Meta; it is never returned.
 */
import { openCredential } from "./credential-crypto.ts";
import { drainCapiOutbox, requeueRecoverableEvents } from "./capi-outbox.ts";
import { sendMetaCapiEvent, verifyMetaPixelIdentity } from "./meta-capi.ts";

export const PIXEL_ID_PATTERN = /^\d{5,25}$/;
export const META_TEST_CODE_PATTERN = /^TEST\d{3,20}$/;

export type MetaRequestContext = { origin: string; clientIp: string; userAgent: string };

export function metaRequestContext(request: Request): MetaRequestContext {
  return {
    origin: new URL(request.url).origin,
    clientIp: request.headers.get("cf-connecting-ip") || "127.0.0.1",
    userAgent: request.headers.get("user-agent") || "adsbook.id-CAPI-Tester/1.0",
  };
}

/** The stored Pixel ID and the opened CAPI token (ADR-040). */
export async function readMetaCredentials(database: D1Database): Promise<{ pixelId: string; token: string } | null> {
  const row = await database
    .prepare("SELECT meta_pixel_id, meta_capi_token FROM stores ORDER BY id LIMIT 1")
    .first<{ meta_pixel_id: string | null; meta_capi_token: string | null }>();
  if (!row) return null;
  return {
    pixelId: row.meta_pixel_id ?? "",
    token: (await openCredential(database, "meta_capi_token", row.meta_capi_token)) ?? "",
  };
}

export const LOGIN_PIXEL_REFUSAL =
  "Pixel ini terhubung lewat login Meta. Pakai Hubungkan ulang untuk ganti Pixel, atau Putuskan untuk melepasnya, di admin › Iklan & tracking › Meta.";

/**
 * PR-49: Meta login saves the Pixel and its token as one pair, so changing only
 * the Pixel ID would leave a token that may not reach the new one. Null: allowed.
 */
export async function loginPixelChangeRefusal(database: D1Database, pixelId: string): Promise<string | null> {
  const row = await database
    .prepare("SELECT meta_pixel_id, meta_connection_source FROM stores ORDER BY id LIMIT 1")
    .first<{ meta_pixel_id: string | null; meta_connection_source: string | null }>();
  if (row?.meta_connection_source !== "login" || (row.meta_pixel_id ?? "") === pixelId) return null;
  return LOGIN_PIXEL_REFUSAL;
}

/** Saves the Pixel ID alone. No row changes when a login connection with another Pixel landed since the check. */
export function savePixelOnly(database: D1Database, pixelId: string) {
  return database
    .prepare(
      `UPDATE stores SET meta_pixel_id = ?1 WHERE id = (SELECT id FROM stores ORDER BY id LIMIT 1)
       AND (meta_connection_source IS NOT 'login' OR meta_pixel_id IS ?1)`,
    )
    .bind(pixelId || null)
    .run();
}

/**
 * Checks a Pixel ID before it is saved. A digit check cannot tell a pixel from
 * a Business Manager ID, and saving the wrong one kills the browser Pixel and
 * the Conversions API together, silently, until someone reads Graph API error
 * codes. Ask Meta what the ID actually is while the operator is still there.
 */
export async function checkMetaPixelForSave(
  submittedPixelId: string,
  currentPixelId: string | null,
  token: string,
): Promise<{ ok: false; error: string } | { ok: true; warning?: string }> {
  if (submittedPixelId && !PIXEL_ID_PATTERN.test(submittedPixelId)) {
    return { ok: false, error: "Meta Pixel ID hanya boleh berisi 5–25 digit." };
  }
  if (!submittedPixelId || submittedPixelId === currentPixelId || !token) return { ok: true };
  const identity = await verifyMetaPixelIdentity(submittedPixelId, token);
  if (identity.state === "not-a-pixel") {
    return {
      ok: false,
      error:
        `ID ${submittedPixelId} ada di Meta${identity.name ? ` dengan nama "${identity.name}"` : ""}, ` +
        "tetapi bukan Pixel/Dataset — kemungkinan ID Business Manager, Page, atau Ad Account. " +
        "Ambil Dataset ID dari Events Manager → Data Sources → Settings.",
    };
  }
  if (identity.state === "unknown") {
    // Never block on an inconclusive answer: a permission gap or a network
    // blip must not stop an operator saving a correct ID.
    return {
      ok: true,
      warning:
        `ID tersimpan, tetapi belum dapat dipastikan sebagai Pixel/Dataset (${identity.reason}). ` +
        'Jalankan "Kirim test event" untuk memastikan.',
    };
  }
  return { ok: true };
}

/** `refused`: the input was refused before anything reached Meta. */
export type MetaActionResult = { success: boolean; message: string; refused?: true; data?: Record<string, number> };

/** One PageView carrying the seller's Test Event Code: lands in Test Events, never counts. */
export async function sendMetaTestEvent(input: {
  pixelId: string;
  token: string;
  testEventCode: string;
  context: MetaRequestContext;
}): Promise<MetaActionResult> {
  if (!PIXEL_ID_PATTERN.test(input.pixelId)) return { success: false, refused: true, message: "Meta Pixel ID hanya boleh berisi 5–25 digit." };
  if (!input.token) return { success: false, refused: true, message: "Meta CAPI Access Token belum dikonfigurasi." };
  if (!META_TEST_CODE_PATTERN.test(input.testEventCode)) {
    return { success: false, refused: true, message: "Meta Test Event Code harus berformat TEST diikuti 3–20 digit." };
  }
  const result = await sendMetaCapiEvent(
    "PageView",
    `settings_test_${Date.now()}`,
    input.context.origin,
    { clientIp: input.context.clientIp, userAgent: input.context.userAgent },
    { contentName: "adsbook.id Meta CAPI connection test" },
    input.pixelId,
    input.token,
    input.testEventCode,
  ).catch(() => ({ success: false, reason: "Koneksi ke Meta CAPI gagal." }));
  return {
    success: result.success,
    message: result.success ? "Test event diterima Meta Conversions API." : result.reason || "Test event ditolak Meta Conversions API.",
  };
}

/**
 * Sends failed events again, after proving the token works: requeueing
 * against a token that is still dead would re-terminate every row and spend
 * the operator's one recovery on nothing.
 */
export async function requeueMetaCapi(input: {
  database: D1Database;
  pixelId: string;
  token: string;
  context: MetaRequestContext;
}): Promise<MetaActionResult> {
  if (!PIXEL_ID_PATTERN.test(input.pixelId) || !input.token) {
    return { success: false, refused: true, message: "Simpan Pixel ID dan Access Token yang valid sebelum mengirim ulang." };
  }
  const probe = await sendMetaCapiEvent(
    "PageView",
    `requeue_probe_${Date.now()}`,
    input.context.origin,
    { clientIp: input.context.clientIp, userAgent: input.context.userAgent },
    {},
    input.pixelId,
    input.token,
  ).catch(() => ({ success: false, reason: "Koneksi ke Meta CAPI gagal." }));
  if (!probe.success) {
    return { success: false, message: probe.reason || "Meta menolak token saat ini; tidak ada event yang dikirim ulang." };
  }
  const requeued = await requeueRecoverableEvents(input.database);
  const delivered = requeued ? await drainCapiOutbox(input.database, input.pixelId, input.token) : 0;
  return {
    success: true,
    message: requeued
      ? `${requeued} event dikirim ulang, ${delivered} sudah diterima Meta. Sisanya menunggu antrean.`
      : "Tidak ada event gagal yang bisa dikirim ulang.",
    data: { requeued, delivered },
  };
}
