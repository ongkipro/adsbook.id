/**
 * Seller owner's personal profile stored on `PLATFORM_DB.tenants` (single
 * source of truth; removed automatically with the tenant row on purge, PRIV-4).
 *
 * Editable ONLY by the store owner (`role === 'owner'`) on `/admin/profile`;
 * staff accounts (`admin`, `customer_service`, `advertiser`) never read or edit
 * it. Concatenates `first_name` + `last_name` back into `tenants.owner_name`
 * and syncs `admin_credentials.display_name` without altering `updated_at`
 * (so active sessions remain valid).
 */
import { isValidWa62, normalizePhone } from "../lib/validation.ts";

export type OwnerGender = "male" | "female";

export type OwnerProfile = {
  email: string;
  first_name: string;
  last_name: string;
  full_name: string;
  gender: OwnerGender | null;
  birth_place: string;
  birth_date: string;
  whatsapp: string;
  city: string;
};

export type OwnerProfileInput = {
  first_name?: unknown;
  last_name?: unknown;
  gender?: unknown;
  birth_place?: unknown;
  birth_date?: unknown;
  whatsapp?: unknown;
  city?: unknown;
};

export type ValidatedOwnerProfile = {
  firstName: string;
  lastName: string | null;
  fullName: string;
  gender: OwnerGender | null;
  birthPlace: string | null;
  birthDate: string | null;
  whatsapp: string | null;
  city: string | null;
};

export type OwnerProfileValidation =
  | { ok: true; value: ValidatedOwnerProfile }
  | { ok: false; error: string; field?: string };

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MIN_BIRTH_YEAR = 1920;
const MIN_OWNER_AGE_YEARS = 13;

function cleanSingleLine(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim();
}

export function formatFullOwnerName(firstName: string, lastName: string | null | undefined): string {
  return [firstName.trim(), (lastName ?? "").trim()].filter(Boolean).join(" ").slice(0, 80);
}

export function ownerGenderLabel(gender: unknown): string | null {
  if (gender === "male") return "Laki-laki";
  if (gender === "female") return "Perempuan";
  return null;
}

const birthDateFormatter = new Intl.DateTimeFormat("id-ID", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

export function formatOwnerBirthDate(isoDate: unknown): string | null {
  if (typeof isoDate !== "string" || !ISO_DATE.test(isoDate)) return null;
  const parsed = Date.parse(`${isoDate}T00:00:00.000Z`);
  if (!Number.isFinite(parsed)) return null;
  return birthDateFormatter.format(new Date(parsed));
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function isAtLeastAge(year: number, month: number, day: number, now: Date, minYears: number): boolean {
  const cutoffYear = now.getUTCFullYear() - minYears;
  const cutoffMonth = now.getUTCMonth() + 1;
  const cutoffDay = now.getUTCDate();
  if (year < cutoffYear) return true;
  if (year > cutoffYear) return false;
  if (month < cutoffMonth) return true;
  if (month > cutoffMonth) return false;
  return day <= cutoffDay;
}

export function validateOwnerProfile(input: OwnerProfileInput, now = new Date()): OwnerProfileValidation {
  const firstName = cleanSingleLine(input.first_name);
  if (firstName.length < 2 || firstName.length > 60 || CONTROL_CHARS.test(firstName)) {
    return { ok: false, field: "first_name", error: "Nama depan wajib diisi (2–60 karakter)." };
  }

  const rawLastName = cleanSingleLine(input.last_name);
  if (rawLastName.length > 60 || CONTROL_CHARS.test(rawLastName)) {
    return { ok: false, field: "last_name", error: "Nama belakang maksimal 60 karakter." };
  }
  const lastName = rawLastName || null;

  const rawGender = typeof input.gender === "string" ? input.gender.trim().toLowerCase() : "";
  if (rawGender && rawGender !== "male" && rawGender !== "female") {
    return { ok: false, field: "gender", error: "Pilih jenis kelamin yang valid." };
  }
  const gender: OwnerGender | null = rawGender === "male" || rawGender === "female" ? rawGender : null;

  const rawBirthPlace = cleanSingleLine(input.birth_place);
  if (rawBirthPlace.length > 80 || CONTROL_CHARS.test(rawBirthPlace)) {
    return { ok: false, field: "birth_place", error: "Tempat lahir maksimal 80 karakter." };
  }
  const birthPlace = rawBirthPlace || null;

  const rawBirthDate = typeof input.birth_date === "string" ? input.birth_date.trim() : "";
  let birthDate: string | null = null;
  if (rawBirthDate) {
    const match = ISO_DATE.exec(rawBirthDate);
    if (!match) {
      return { ok: false, field: "birth_date", error: "Format tanggal lahir harus YYYY-MM-DD." };
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (!isValidCalendarDate(year, month, day)) {
      return { ok: false, field: "birth_date", error: "Tanggal lahir tidak valid." };
    }
    if (year < MIN_BIRTH_YEAR) {
      return { ok: false, field: "birth_date", error: `Tahun lahir tidak boleh sebelum ${MIN_BIRTH_YEAR}.` };
    }
    if (!isAtLeastAge(year, month, day, now, MIN_OWNER_AGE_YEARS)) {
      return { ok: false, field: "birth_date", error: `Usia pemilik minimal ${MIN_OWNER_AGE_YEARS} tahun.` };
    }
    birthDate = rawBirthDate;
  }

  const rawWhatsapp = typeof input.whatsapp === "string" ? input.whatsapp.trim() : "";
  let whatsapp: string | null = null;
  if (rawWhatsapp) {
    const normalized = normalizePhone(rawWhatsapp);
    if (!isValidWa62(normalized)) {
      return {
        ok: false,
        field: "whatsapp",
        error: "Nomor WhatsApp pemilik harus nomor seluler Indonesia aktif (contoh: 081234567890).",
      };
    }
    whatsapp = normalized;
  }

  const rawCity = cleanSingleLine(input.city);
  if (rawCity.length > 80 || CONTROL_CHARS.test(rawCity)) {
    return { ok: false, field: "city", error: "Domisili (Kota/Kabupaten) maksimal 80 karakter." };
  }
  const city = rawCity || null;

  return {
    ok: true,
    value: {
      firstName,
      lastName,
      fullName: formatFullOwnerName(firstName, lastName),
      gender,
      birthPlace,
      birthDate,
      whatsapp,
      city,
    },
  };
}

type TenantOwnerProfileRow = {
  owner_email: string;
  owner_name: string | null;
  owner_first_name: string | null;
  owner_last_name: string | null;
  owner_gender: string | null;
  owner_birth_place: string | null;
  owner_birth_date: string | null;
  owner_whatsapp: string | null;
  owner_city: string | null;
};

/** Splits a legacy `owner_name` into first/last suggestions when `owner_first_name` has not been filled yet. */
function splitLegacyOwnerName(ownerName: string | null): { first: string; last: string } {
  const clean = cleanSingleLine(ownerName);
  if (!clean) return { first: "", last: "" };
  const idx = clean.indexOf(" ");
  if (idx === -1) return { first: clean.slice(0, 60), last: "" };
  return {
    first: clean.slice(0, idx).trim().slice(0, 60),
    last: clean.slice(idx + 1).trim().slice(0, 60),
  };
}

export async function readOwnerProfile(
  platformDb: D1Database | undefined,
  tenantId: string | undefined,
): Promise<OwnerProfile | null> {
  if (!platformDb?.prepare || !tenantId) return null;
  const row = await platformDb
    .prepare(
      `SELECT owner_email, owner_name, owner_first_name, owner_last_name,
              owner_gender, owner_birth_place, owner_birth_date, owner_whatsapp, owner_city
         FROM tenants WHERE id = ? LIMIT 1`,
    )
    .bind(tenantId)
    .first<TenantOwnerProfileRow>();
  if (!row) return null;

  const hasStructuredName = Boolean(row.owner_first_name?.trim());
  const legacy = hasStructuredName ? null : splitLegacyOwnerName(row.owner_name);
  const firstName = hasStructuredName ? (row.owner_first_name ?? "").trim() : (legacy?.first ?? "");
  const lastName = hasStructuredName ? (row.owner_last_name ?? "").trim() : (legacy?.last ?? "");
  const fullName = formatFullOwnerName(firstName, lastName) || (row.owner_name ?? "").trim();
  const gender: OwnerGender | null =
    row.owner_gender === "male" || row.owner_gender === "female" ? row.owner_gender : null;

  return {
    email: row.owner_email,
    first_name: firstName,
    last_name: lastName,
    full_name: fullName,
    gender,
    birth_place: (row.owner_birth_place ?? "").trim(),
    birth_date: (row.owner_birth_date ?? "").trim(),
    whatsapp: (row.owner_whatsapp ?? "").trim(),
    city: (row.owner_city ?? "").trim(),
  };
}

export type SaveOwnerProfileResult =
  | { ok: true; profile: OwnerProfile }
  | { ok: false; status: 400 | 404 | 503; error: string; field?: string };

export async function saveOwnerProfile(
  platformDb: D1Database | undefined,
  tenantDb: D1Database | undefined,
  tenantId: string | undefined,
  input: OwnerProfileInput,
  now = new Date(),
): Promise<SaveOwnerProfileResult> {
  if (!platformDb?.prepare || !tenantId) {
    return { ok: false, status: 503, error: "Penyimpanan profil pemilik belum tersedia." };
  }
  const checked = validateOwnerProfile(input, now);
  if (!checked.ok) {
    return { ok: false, status: 400, error: checked.error, field: checked.field };
  }
  const v = checked.value;
  const updated = await platformDb
    .prepare(
      `UPDATE tenants
          SET owner_first_name = ?,
              owner_last_name = ?,
              owner_name = ?,
              owner_gender = ?,
              owner_birth_place = ?,
              owner_birth_date = ?,
              owner_whatsapp = ?,
              owner_city = ?
        WHERE id = ? AND status = 'active'`,
    )
    .bind(
      v.firstName,
      v.lastName,
      v.fullName,
      v.gender,
      v.birthPlace,
      v.birthDate,
      v.whatsapp,
      v.city,
      tenantId,
    )
    .run();

  if (Number(updated.meta?.changes ?? 0) !== 1) {
    return { ok: false, status: 404, error: "Data toko tidak ditemukan atau tidak aktif." };
  }

  // Best-effort sync to owner's display_name in the tenant DO without touching
  // `updated_at`, so active owner sessions stay signed in.
  if (tenantDb?.prepare) {
    await tenantDb
      .prepare("UPDATE admin_credentials SET display_name = ? WHERE role = 'owner'")
      .bind(v.fullName)
      .run()
      .catch((error) => console.error("owner-profile-display-name-sync", error));
  }

  const profile = await readOwnerProfile(platformDb, tenantId);
  if (!profile) {
    return { ok: false, status: 404, error: "Profil pemilik tidak ditemukan." };
  }
  return { ok: true, profile };
}
