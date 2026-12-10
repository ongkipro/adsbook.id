import { readinessTrack, readReadiness, type ReadinessFacts } from "../platform/readiness.ts";
import { platformMengantarAvailable } from "../platform/platform-mengantar.ts";
import { getRuntimeEnv } from "./env.ts";

/**
 * The seller's setup checklist (UX-2, T-38): ordered steps, each done or not
 * from the store's own data on every render — nothing about the checklist is
 * stored. The `required` ("wajib") steps are exactly the PR-23 ready predicate
 * (`src/platform/readiness.ts`), so the checklist says ready exactly when the
 * storefront opens to buyers.
 */
export type SetupFacts = ReadinessFacts & { customDomain: boolean; businessAddress: boolean };

export type SetupStep = {
  id: "store" | "product" | "warehouse" | "mengantar" | "mengantar-own" | "couriers" | "payment" | "address" | "domain" | "signals";
  label: string;
  hint: string;
  href: string;
  done: boolean;
  required: boolean;
};

const PAYMENT_STEP_LABEL = "Tambahkan rekening bank (atau AutoLaris QRIS/VA)";

/** ADR-045: quotes run on adsbook.id's account until the store saves its own key. */
const onPlatformRates = (facts: SetupFacts) => facts.mengantar && !facts.mengantarOwnKey;

/** The required Mengantar step, worded for what it is on this store. */
function mengantarStep(facts: SetupFacts, required: boolean, physicalHint: string): SetupStep {
  return onPlatformRates(facts)
    ? {
        id: "mengantar",
        label: "Ongkir aktif dengan tarif standar adsbook.id",
        hint: "Pembeli sudah bisa cek ongkir. Kirim pesanan seperti biasa (input di Mengantar atau pengiriman luar) sampai Anda menyimpan API key Mengantar sendiri.",
        href: "/admin/profile?tab=mengantar",
        done: true,
        required,
      }
    : { id: "mengantar", label: "Simpan API key Mengantar", hint: physicalHint, href: "/admin/profile?tab=mengantar", done: facts.mengantar, required };
}

/** Optional while on the platform's rates: the store's own key brings its own rates, order push, pickup and resi. */
function ownMengantarStep(facts: SetupFacts): SetupStep[] {
  return onPlatformRates(facts)
    ? [{
        id: "mengantar-own",
        label: "Simpan API key Mengantar sendiri",
        hint: "Opsional. Ongkir memakai tarif akun Anda, dan push resi serta pickup otomatis aktif.",
        href: "/admin/profile?tab=mengantar",
        done: false,
        required: false,
      }]
    : [];
}

/** The warehouse step's hint: a pickup address is registered only in the store's own Mengantar account. */
const warehouseHint = (facts: SetupFacts) =>
  facts.mengantarOwnKey
    ? "Area origin dan alamat pickup Mengantar di gudang utama. Gudang lain tidak menggantikannya."
    : "Pilih kecamatan asal gudang utama. Alamat pickup Mengantar terdaftar otomatis saat Anda menyimpan API key Mengantar sendiri.";

export function buildSetupChecklist(facts: SetupFacts): SetupStep[] {
  const optional: SetupStep[] = [
    {
      // ONBOARDING-BANK-WAREHOUSE-SPEC §3.3: the public address, not the courier's pickup point.
      id: "address",
      label: "Isi alamat usaha (tampil publik)",
      hint: "Opsional. Tampil di halaman Kontak & Kebijakan Privasi agar pembeli dari iklan lebih percaya. Berbeda dari alamat pickup kurir di menu Gudang.",
      href: "/admin/settings/store#businessAddress",
      done: facts.businessAddress,
      required: false,
    },
    {
      id: "domain",
      label: "Pasang domain sendiri",
      hint: "Opsional. Toko tetap bisa jualan di alamat adsbook.my.id.",
      href: "/admin/settings/domains",
      done: facts.customDomain,
      required: false,
    },
    {
      id: "signals",
      label: "Pasang Meta Pixel atau Google Ads",
      hint: "Opsional. Agar iklan belajar dari pesanan.",
      href: "/admin/ads",
      done: facts.signals,
      required: false,
    },
  ];
  // DIGITAL-PRODUCTS-SPEC §3: the digital track owes three steps, nothing that ships.
  if (readinessTrack(facts) === "digital") {
    return [
      {
        id: "store",
        label: "Isi identitas toko",
        hint: "Nama toko yang dilihat pembeli.",
        href: "/admin/settings/store",
        done: facts.storeName,
        required: true,
      },
      {
        id: "product",
        label: "Tambah produk digital pertama + link akses",
        hint: "Produk digital aktif dengan harga dan link akses https:// yang dibuka setelah lunas.",
        href: "/admin/products",
        done: facts.digitalProduct,
        required: true,
      },
      {
        id: "payment",
        label: PAYMENT_STEP_LABEL,
        hint: "Pilih salah satu: rekening bank transfer manual untuk mulai cepat hari ini, atau sambungkan AutoLaris untuk QRIS & VA otomatis.",
        href: "/admin/payments",
        done: facts.prepaid,
        required: true,
      },
      // A hybrid store selling digital with physical products waiting: what those still owe.
      ...(facts.catalogMode === "hybrid" && facts.physicalCatalog
        ? ([
            { id: "warehouse", label: "Lengkapi alamat pickup / gudang utama", hint: "Wajib untuk menjual produk fisik. Produk digital tetap jualan tanpa gudang.", href: "/admin/settings/warehouse", done: facts.primaryWarehouse, required: false },
            mengantarStep(facts, false, "Wajib untuk ongkir dan resi produk fisik."),
            { id: "couriers", label: "Aktifkan minimal satu kurir", hint: "Wajib untuk mengirim produk fisik.", href: "/admin/expeditions", done: facts.enabledCouriers > 0, required: false },
          ] satisfies SetupStep[])
        : []),
      ...optional,
    ];
  }
  return [
    {
      id: "store",
      label: "Isi identitas toko",
      hint: "Nama toko yang dilihat pembeli.",
      href: "/admin/settings/store",
      done: facts.storeName,
      required: true,
    },
    {
      id: "product",
      label: "Tambah produk fisik pertama",
      hint: "Produk aktif dengan harga dan berat: dipakai checkout dan hitung ongkir.",
      href: "/admin/products",
      done: facts.product,
      required: true,
    },
    {
      id: "warehouse",
      label: "Lengkapi alamat pickup / gudang utama",
      hint: warehouseHint(facts),
      href: "/admin/settings/warehouse",
      done: facts.primaryWarehouse,
      required: true,
    },
    mengantarStep(facts, true, "Untuk ongkir, COD, dan resi. Disimpan di database toko Anda."),
    {
      // Install seeds the default couriers, so this is open only when every one
      // was switched off: checkout then quotes nothing.
      id: "couriers",
      label: "Aktifkan minimal satu kurir",
      hint: "Tanpa kurir aktif, ongkir tidak bisa dihitung.",
      href: "/admin/expeditions",
      done: facts.enabledCouriers > 0,
      required: true,
    },
    {
      id: "payment",
      label: PAYMENT_STEP_LABEL,
      // ONBOARDING-BANK-WAREHOUSE-SPEC §2.2: done by COD alone only when it serves all 38 provinces.
      hint: "Wajib agar pembeli dari provinsi non-COD tetap bisa membayar via transfer bank. AutoLaris (QRIS & VA otomatis) bersifat opsional.",
      href: "/admin/payments",
      done: facts.payment,
      required: true,
    },
    ...ownMengantarStep(facts),
    ...optional,
  ];
}

/** Null when the facts cannot be read: no panel beats a wrong one. */
export async function readSetupFacts(
  database: D1Database | undefined,
  locals: App.Locals,
): Promise<SetupFacts | null> {
  if (!database) return null;
  try {
    const tenantId = locals.tenantContext?.tenantId;
    const platformDb = (getRuntimeEnv(locals) as Record<string, unknown> | undefined)?.PLATFORM_DB as D1Database | undefined;
    const [facts, custom, contact] = await Promise.all([
      readReadiness(database, { platformMengantar: platformMengantarAvailable(getRuntimeEnv(locals)) }),
      platformDb && tenantId
        ? platformDb
            .prepare("SELECT 1 AS yes FROM tenant_hosts WHERE tenant_id = ? AND kind = 'custom' AND status = 'active' LIMIT 1")
            .bind(tenantId)
            .first()
        : null,
      database.prepare("SELECT business_address FROM stores ORDER BY id LIMIT 1").first<{ business_address: string | null }>(),
    ]);
    return { ...facts, customDomain: Boolean(custom), businessAddress: Boolean(contact?.business_address?.trim()) };
  } catch (error) {
    console.error("setup-checklist-unreadable", error);
    return null;
  }
}

/**
 * ONBOARDING-BANK-WAREHOUSE-SPEC §3.1: what a seller adding a physical product
 * still owes before a buyer can be quoted and pay — shown above the form, never
 * blocking the save. Null when nothing is owed (or the facts are unreadable).
 */
export function physicalProductGuide(
  facts: SetupFacts | null,
): { warehouse: boolean; mengantar: boolean; couriers: boolean; payment: boolean } | null {
  if (!facts) return null;
  const owed = { warehouse: !facts.primaryWarehouse, mengantar: !facts.mengantar, couriers: facts.enabledCouriers === 0, payment: !facts.payment };
  return Object.values(owed).some(Boolean) ? owed : null;
}
