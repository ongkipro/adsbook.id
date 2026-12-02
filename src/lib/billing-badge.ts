import type { BillingState } from "../platform/billing.ts";

export type BillingPlanTone = "pro" | "preview" | "grace" | "expired";

export type BillingPlanMeta = {
  state: BillingState;
  tone: BillingPlanTone;
  /** Desktop topbar pill label (e.g. "PRO", "Preview", "PRO · Tenggang", "Berakhir"). */
  label: string;
  /** Compact mobile & AccountMenu label (e.g. "PRO", "Preview", "Tenggang", "Berakhir"). */
  compactLabel: string;
  /** Longer human status label for the `/admin/profile` summary card. */
  statusLabel: string;
  /** Short hint for the `/admin/profile` left rail. */
  railHint: string;
  /** Concise detail sentence for `/admin/profile` summary card. */
  detail: string;
  /** Action label on the `/admin/profile` card button. */
  ctaLabel: string;
  /** One sentence with the end date, for a tooltip or a link's name. */
  title: string;
};

function formatWibDate(iso?: string | null): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return `${new Intl.DateTimeFormat("id-ID", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Jakarta",
  }).format(new Date(parsed))} WIB`;
}

/**
 * Single presentation mapping for a store's subscription state across the
 * seller admin topbar pill, account dropdown, and `/admin/profile` summary card.
 * Never claims "free forever" (ADR-041 / T-51): unpaid stores are "Preview",
 * active paid stores are "PRO".
 */
export function billingPlanMeta(
  state: BillingState | null | undefined,
  subscriptionEndsAt?: string | null,
  graceEndsAt?: string | null,
): BillingPlanMeta | null {
  if (!state) return null;
  const ends = formatWibDate(subscriptionEndsAt);
  const grace = formatWibDate(graceEndsAt);
  switch (state) {
    case "subscribed":
      return {
        state,
        tone: "pro",
        label: "PRO",
        compactLabel: "PRO",
        statusLabel: "Paket Pro · Aktif",
        railHint: ends ? `Aktif s.d. ${ends}` : "Paket Pro aktif",
        detail: ends
          ? `Langganan aktif sampai ${ends}. Perpanjangan menambah hari dari tanggal berakhir tanpa memotong sisa masa aktif.`
          : "Langganan toko sedang aktif. Perpanjangan menambah hari dari tanggal berakhir tanpa memotong sisa masa aktif.",
        ctaLabel: "Kelola langganan",
        title: ends ? `Paket Pro aktif sampai ${ends} · Kelola langganan` : "Paket Pro aktif · Kelola langganan",
      };
    case "grace":
      return {
        state,
        tone: "grace",
        label: "PRO · Tenggang",
        compactLabel: "Tenggang",
        statusLabel: "Masa tenggang 48 jam",
        railHint: "Perlu diperpanjang",
        detail: grace
          ? `Langganan melewati jatuh tempo. Toko masih menerima pesanan dan iklan tetap jalan sampai ${grace}.`
          : "Langganan melewati jatuh tempo. Perpanjang dalam masa tenggang 48 jam agar toko tidak terhenti.",
        ctaLabel: "Perpanjang sekarang",
        title: grace ? `Masa tenggang sampai ${grace} · Perpanjang langganan` : "Masa tenggang 48 jam · Perpanjang langganan",
      };
    case "expired":
      return {
        state,
        tone: "expired",
        label: "Berakhir",
        compactLabel: "Berakhir",
        statusLabel: "Langganan berakhir",
        railHint: "Dijeda · perpanjang",
        detail: ends
          ? `Berakhir sejak ${ends}. Pesanan pembeli, sinyal iklan, dan AI dijeda sementara; semua data toko tetap aman.`
          : "Pesanan pembeli, sinyal iklan, dan AI dijeda sementara; semua data toko tetap aman.",
        ctaLabel: "Perpanjang langganan",
        title: "Langganan berakhir · Perpanjang untuk membuka kembali pesanan",
      };
    case "preview":
      return {
        state,
        tone: "preview",
        label: "Preview",
        compactLabel: "Preview",
        statusLabel: "Mode Preview",
        railHint: "Belum berlangganan",
        detail: "Siapkan katalog, landing page, dan integrasi sepuasnya. Aktifkan paket Pro agar toko dapat menerima pesanan dan beriklan.",
        ctaLabel: "Aktifkan langganan",
        title: "Mode Preview · Klik untuk aktifkan paket Pro",
      };
    default:
      return null;
  }
}

/** Days before the end of a paid period from which the Dashboard offers renewal again. */
export const DASHBOARD_RENEWAL_WINDOW_DAYS = 14;

/**
 * Whether the Dashboard shows the renewal card. A store that must pay (Preview,
 * grace, expired) always sees it; a paid store only in its last
 * DASHBOARD_RENEWAL_WINDOW_DAYS days. Outside that window the account menu's
 * Langganan keeps /admin/billing close, and the card would only push the day's
 * figures below the fold on a phone. An unreadable end date shows it, so
 * renewal is never hidden by bad data.
 */
export function showDashboardRenewal(
  state: BillingState | null | undefined,
  subscriptionEndsAt: string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!state) return false;
  if (state !== "subscribed") return true;
  const ends = subscriptionEndsAt ? Date.parse(subscriptionEndsAt) : NaN;
  if (!Number.isFinite(ends)) return true;
  return ends - now <= DASHBOARD_RENEWAL_WINDOW_DAYS * 86_400_000;
}
