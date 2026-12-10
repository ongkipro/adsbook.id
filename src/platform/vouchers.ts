/**
 * Signup vouchers (BILL-8, PR-45, T-72): a code a `platform_owner` creates
 * that discounts one subscription invoice of a new store. This module owns
 * the code itself (create, disable, list) and the claim a signup makes; the
 * discount is applied in `billing.ts` (`openVoucher`, `voucherNetIdr`).
 *
 * The claim is decided twice on purpose. `claimableVoucherId` answers the
 * signup before anything is reserved (one message for every refusal); the
 * `voucher_redemptions_claimable` trigger (migration 0015) decides again
 * inside the reservation batch and throws `voucher_unavailable`, so the last
 * slot is won by exactly one batch and a loser rolls back whole.
 */
import { BILLING_CYCLES, isCycleCode, VOUCHER_NET_FLOOR_IDR, type CycleCode, type VoucherTerms } from "./billing.ts";
import type { PlatformUser } from "./admin/session.ts";
import { checkRateLimit } from "../lib/rate-limit.ts";

/** The one answer for every refused code (unknown, disabled, expired, full, malformed, lost race). */
export const VOUCHER_UNAVAILABLE_MESSAGE = "Kode voucher tidak bisa dipakai.";
/** The trigger's fixed abort message, matched by the signup catch. */
export const VOUCHER_UNAVAILABLE_ERROR = "voucher_unavailable";

const CODE = /^[A-Za-z0-9-]{4,32}$/;

/**
 * A signup's code: `undefined` when none was given (the signup is unchanged),
 * `null` when one was given but cannot be a code, else the stored form.
 */
export function normaliseVoucherCode(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return null;
  // The ASCII alphabet is checked before upper-casing: "ſ", "ı" and "ß" upper-case INTO ASCII.
  const code = value.trim();
  if (!code) return undefined;
  return CODE.test(code) ? code.toUpperCase() : null;
}

/** Live counts: a redemption holds a slot while its tenant row exists and is not purging/purged. */
const HELD = `(SELECT COUNT(*) FROM voucher_redemptions r JOIN tenants t ON t.id = r.tenant_id
  WHERE r.voucher_id = v.id AND t.status NOT IN ('purging', 'purged'))`;

/** The voucher id a signup may claim now, or null (same conditions as the trigger). */
export async function claimableVoucherId(platformDb: D1Database, code: string, now: Date): Promise<string | null> {
  const row = await platformDb
    .prepare(
      `SELECT v.id FROM signup_vouchers v
       WHERE v.code = ? AND v.disabled_at IS NULL AND (v.claim_until IS NULL OR v.claim_until > ?) AND ${HELD} < v.max_redemptions`,
    )
    .bind(code, now.toISOString())
    .first<{ id: string }>();
  return row?.id ?? null;
}

/**
 * The redemption insert for the reservation batch: placed **before** the
 * tenant insert, carrying the challenge claim's guard so a wrong code writes
 * nothing. The trigger throws when the voucher is no longer claimable.
 */
export function redemptionInsert(
  platformDb: D1Database,
  row: { voucherId: string; tenantId: string; at: string },
  guard: string,
  guardBinds: readonly unknown[],
): D1PreparedStatement {
  return platformDb
    .prepare(`INSERT INTO voucher_redemptions (id, voucher_id, tenant_id, claimed_at) SELECT ?, ?, ?, ? WHERE ${guard}`)
    .bind(`vr_${crypto.randomUUID().replace(/-/g, "")}`, row.voucherId, row.tenantId, row.at, ...guardBinds);
}

export type VoucherResult<T = undefined> = { ok: true; message: string; value?: T } | { ok: false; status: number; error: string };

const ownerOnly = (actor: PlatformUser | null | undefined): VoucherResult | null =>
  actor?.role === "platform_owner" ? null : { ok: false, status: 403, error: "Hanya owner platform yang boleh membuat atau menonaktifkan voucher." };

/** A WIB wall-clock `YYYY-MM-DDTHH:MM` (the form's datetime-local) as ISO UTC, or null. */
export function wibToIso(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const at = Date.parse(`${value}:00.000+07:00`);
  if (!Number.isFinite(at)) return null;
  // Round-trip the WIB wall clock: an impossible date (2026-02-30) must not roll over into March.
  const wib = new Date(at + 7 * 3_600_000).toISOString().slice(0, 16);
  return wib === value ? new Date(at).toISOString() : null;
}

/**
 * BILL-8 create, `platform_owner` only. Refuses a percent outside 1–90, a
 * fixed amount that is not a positive multiple of Rp100, any eligible cycle
 * whose discounted price would fall under Rp10.000, and a code that exists in
 * any case (codes are stored upper-case and unique).
 */
export async function createVoucher(
  platformDb: D1Database,
  actor: PlatformUser | null | undefined,
  input: Record<string, unknown>,
  now = new Date(),
): Promise<VoucherResult<{ id: string; code: string }>> {
  const denied = ownerOnly(actor);
  if (denied) return denied;
  const code = normaliseVoucherCode(input.code);
  if (!code) return { ok: false, status: 422, error: "Kode 4–32 karakter: huruf A–Z, angka, atau tanda hubung." };
  const kind = input.kind === "percent" || input.kind === "fixed_idr" ? input.kind : null;
  if (!kind) return { ok: false, status: 422, error: "Pilih jenis diskon." };
  const value = Number(input.value);
  if (kind === "percent" && (!Number.isInteger(value) || value < 1 || value > 90)) {
    return { ok: false, status: 422, error: "Diskon persen 1–90." };
  }
  if (kind === "fixed_idr" && (!Number.isInteger(value) || value < 100 || value % 100 !== 0)) {
    return { ok: false, status: 422, error: "Potongan rupiah harus kelipatan Rp100." };
  }
  let cycles: CycleCode[] = [];
  if (input.cycles !== undefined && input.cycles !== null && input.cycles !== "") {
    const list = Array.isArray(input.cycles) ? input.cycles : String(input.cycles).split(",");
    if (!list.length || !list.every((entry) => isCycleCode(entry))) return { ok: false, status: 422, error: "Pilih paket yang berlaku." };
    cycles = [...new Set(list as CycleCode[])];
  }
  const eligible = cycles.length ? cycles : (Object.keys(BILLING_CYCLES) as CycleCode[]);
  for (const cycle of eligible) {
    // Before the floor: a configuration the floor would have to rescue is refused.
    const price = BILLING_CYCLES[cycle].amountIdr;
    if ((kind === "percent" ? (price * (100 - value)) / 100 : price - value) < VOUCHER_NET_FLOOR_IDR) {
      return { ok: false, status: 422, error: `Harga paket ${BILLING_CYCLES[cycle].label} setelah diskon di bawah Rp10.000.` };
    }
  }
  const max = Number(input.maxRedemptions);
  if (!Number.isInteger(max) || max < 1 || max > 100_000) return { ok: false, status: 422, error: "Kuota pemakaian minimal 1." };
  let claimUntil: string | null = null;
  const rawUntil = typeof input.claimUntil === "string" ? input.claimUntil.trim() : "";
  if (rawUntil) {
    claimUntil = wibToIso(rawUntil);
    if (!claimUntil) return { ok: false, status: 422, error: "Batas klaim tidak valid." };
    if (claimUntil <= now.toISOString()) return { ok: false, status: 422, error: "Batas klaim harus di masa depan." };
  }
  const note = typeof input.note === "string" ? input.note.trim().slice(0, 200) || null : null;
  const id = `vch_${crypto.randomUUID().replace(/-/g, "")}`;
  const inserted = await platformDb
    .prepare(
      `INSERT INTO signup_vouchers (id, code, kind, value, cycles, max_redemptions, claim_until, note, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (code) DO NOTHING`,
    )
    .bind(id, code, kind, value, cycles.length ? cycles.join(",") : null, max, claimUntil, note, actor!.email, now.toISOString())
    .run();
  if (Number(inserted.meta?.changes ?? 0) !== 1) return { ok: false, status: 409, error: "Kode voucher sudah ada." };
  return { ok: true, message: `Voucher ${code} dibuat.`, value: { id, code } };
}

/** BILL-8 disable, `platform_owner` only. Redemptions already claimed stay open. */
export async function disableVoucher(
  platformDb: D1Database,
  actor: PlatformUser | null | undefined,
  id: string,
  now = new Date(),
): Promise<VoucherResult> {
  const denied = ownerOnly(actor);
  if (denied) return denied;
  const result = await platformDb
    .prepare("UPDATE signup_vouchers SET disabled_at = ?, disabled_by = ? WHERE id = ? AND disabled_at IS NULL")
    .bind(now.toISOString(), actor!.email, id)
    .run();
  if (Number(result.meta?.changes ?? 0) !== 1) return { ok: false, status: 404, error: "Voucher tidak ditemukan atau sudah nonaktif." };
  return { ok: true, message: "Voucher dinonaktifkan. Toko yang sudah memakainya tetap mendapat diskon." };
}

export type VoucherRow = {
  id: string;
  code: string;
  kind: VoucherTerms["kind"];
  value: number;
  cycles: string | null;
  max_redemptions: number;
  claim_until: string | null;
  note: string | null;
  created_by: string;
  disabled_at: string | null;
  /** Redemptions holding a slot (tenant exists, not purging/purged). */
  held: number;
  /** Redemptions whose discounted invoice was paid. */
  used: number;
  /** Store slugs that claimed the code, newest first (bounded). */
  slugs: string[];
};

/** The voucher list with usage, for `platform_owner` and `platform_support` (read-only). */
export async function listVouchers(platformDb: D1Database, limit = 200): Promise<VoucherRow[]> {
  const rows = (
    await platformDb
      .prepare(
        `SELECT v.id, v.code, v.kind, v.value, v.cycles, v.max_redemptions, v.claim_until, v.note, v.created_by, v.disabled_at,
           ${HELD} AS held,
           (SELECT COUNT(*) FROM voucher_redemptions r WHERE r.voucher_id = v.id AND r.invoice_id IS NOT NULL) AS used,
           (SELECT group_concat(slug, ',') FROM (SELECT t.slug FROM voucher_redemptions r JOIN tenants t ON t.id = r.tenant_id
              WHERE r.voucher_id = v.id ORDER BY r.claimed_at DESC LIMIT 50)) AS slugs
         FROM signup_vouchers v ORDER BY v.created_at DESC, v.id DESC LIMIT ?`,
      )
      .bind(limit)
      .all<Omit<VoucherRow, "slugs"> & { slugs: string | null }>()
  ).results;
  return rows.map((row) => ({
    ...row,
    value: Number(row.value),
    max_redemptions: Number(row.max_redemptions),
    held: Number(row.held),
    used: Number(row.used),
    slugs: row.slugs ? row.slugs.split(",") : [],
  }));
}

/** BILL-8 claim at payment: one voucher per store for its lifetime, whatever state that redemption is in. */
export const ALREADY_HAS_VOUCHER_MESSAGE = "Toko ini sudah pernah memakai voucher.";
export const VOUCHER_CLAIMS_PER_HOUR = 10;

export type PaymentClaimOutcome = "applied" | "refused" | "already-has-voucher" | "rate-limited";

/**
 * BILL-8 "Claim at payment": a store's owner or admin claims a code from the
 * payment dialog. The caller has already settled role and store (the tenant
 * comes from the request host, never the body). Order of checks: rate limit
 * (per store and per IP, every attempt counted, closed on a store error) →
 * any redemption this store ever held → code format and voucher state →
 * insert. The insert and the `voucher_applied` event share one batch; the
 * claimable trigger and UNIQUE(tenant_id) decide the races.
 */
export async function claimVoucherAtPayment(
  platformDb: D1Database,
  input: { tenantId: string; code: unknown; actor: string; ip: string },
  now = new Date(),
): Promise<PaymentClaimOutcome> {
  const hour = 60 * 60 * 1000;
  const limits = await Promise.all([
    checkRateLimit(platformDb, `voucher-claim-store:${input.tenantId}`, VOUCHER_CLAIMS_PER_HOUR, hour, true, "closed"),
    checkRateLimit(platformDb, `voucher-claim-ip:${input.ip}`, VOUCHER_CLAIMS_PER_HOUR, hour, true, "closed"),
  ]);
  if (limits.some((limit) => !limit.allowed)) return "rate-limited";
  const held = await platformDb.prepare("SELECT 1 AS held FROM voucher_redemptions WHERE tenant_id = ?").bind(input.tenantId).first();
  if (held) return "already-has-voucher";
  const code = normaliseVoucherCode(input.code);
  const voucherId = code ? await claimableVoucherId(platformDb, code, now) : null;
  if (!code || !voucherId) return "refused";
  const at = now.toISOString();
  try {
    await platformDb.batch([
      redemptionInsert(platformDb, { voucherId, tenantId: input.tenantId, at }, "1", []),
      platformDb
        .prepare("INSERT INTO tenant_events (tenant_id, kind, actor, at, detail_json) VALUES (?, 'voucher_applied', ?, ?, json_object('code', ?))")
        .bind(input.tenantId, input.actor, at, code),
    ]);
  } catch (error) {
    const message = String(error);
    if (message.includes(VOUCHER_UNAVAILABLE_ERROR)) return "refused";
    // Two tabs of one store at once: the second insert loses on UNIQUE(tenant_id).
    if (/UNIQUE/i.test(message) && message.includes("tenant_id")) return "already-has-voucher";
    throw error;
  }
  return "applied";
}
