import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { LEAD_RETENTION_DAYS } from "../../lib/lead-follow-up";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/card";
import { Button } from "../ui/button";
import { RadioGroup, RadioGroupOption, RADIO_SEGMENT_TRACK } from "../ui/radio-group";
import { Skeleton } from "../ui/skeleton";
import { AlertCircle, ChartNoAxesCombined, ChevronRight, CircleCheck, CreditCard, GitCompareArrows, Info, Megaphone, Package, PackageCheck, RefreshCw, Share2, ShoppingBag, Truck } from "lucide-react";
import { FilterSelect } from "./filter-bar";
import { ADMIN_DEFAULT_DATE_FILTER, resolveAdminDateSelection, type AdminDateFilter } from "../../lib/admin-date-filter";
import {
  buildDashboardUrlSearch,
  DASHBOARD_HIDDEN_PRESETS,
  DASHBOARD_MAX_RANGE_DAYS,
  dashboardOutgoingPeriodQuery,
  type DashboardAnalyticsData,
  type DashboardCompareChoice,
  type DashboardPaymentBucket,
  type DashboardRankingRow,
  type DashboardRankings,
  type DashboardTrendPoint,
} from "../../lib/dashboard-analytics";
import { AdminDateRangeFilter, type AdminDateSelection } from "./AdminDateRangeFilter";

/**
 * The dashboard (layout by Paduka, 2026-11-01): the period and its comparison
 * sit in one toolbar; six KPI cards; the revenue chart with the comparison
 * drawn inside it beside the payment mix; then Action needed, the funnel, and
 * top products & landing pages.
 */
const loadChartModule = () => import("./DashboardRevenueChart");
const DashboardRevenueChart = lazy(loadChartModule);
// Keep Base UI Popover out of Dashboard's first-paint JS bundle (admin-topbar.spec.ts).
const MetricInfoPopoverPanel = lazy(() =>
  import("./MetricInfoPopoverPanel").then((module) => ({ default: module.MetricInfoPopoverPanel })),
);
const METRIC_INFO_BTN_CLASS =
  "inline-flex size-6 shrink-0 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600";

function MetricInfoButton({
  label,
  description,
  align = "end",
}: {
  label: string;
  description: string;
  align?: "start" | "end";
}) {
  const [loaded, setLoaded] = useState(false);
  const trigger = (onClick?: () => void) => (
    <button
      type="button"
      data-inline-info=""
      aria-haspopup="dialog"
      aria-expanded={false}
      aria-label={`Penjelasan ${label}`}
      className={METRIC_INFO_BTN_CLASS}
      onClick={onClick}
    >
      <Info className="size-3.5" aria-hidden="true" />
    </button>
  );
  if (!loaded) return trigger(() => setLoaded(true));
  return (
    <Suspense fallback={trigger()}>
      <MetricInfoPopoverPanel label={label} description={description} align={align} />
    </Suspense>
  );
}
const ATTENTION_REFRESH_MS = 60_000;

const COMPARE_LABELS: Record<DashboardCompareChoice, string> = {
  auto: "Bandingkan: otomatis",
  week: "vs hari sama minggu lalu",
  month: "vs tanggal sama bulan lalu",
  previous: "vs periode sebelumnya",
};

/** The counts read from a bounded row set; the other two are whole-table sums. */
const CAPPED_KEYS = new Set(["confirm", "ready_push", "push_problem", "needs_waybill", "needs_pickup", "needs_drop_off"]);
type AttentionItem = { key: string; label: string; hint: string; count: number; stale?: number; href: string; tone: "info" | "warn" | "bad" };
export type DashboardAttentionState = { items: AttentionItem[]; capped: boolean; at: number };

const currency = new Intl.NumberFormat("id-ID", { style: "currency", currency: "IDR", maximumFractionDigits: 0 }).format;
/** Axis ticks: "Rp1,2jt", "Rp450rb", "Rp0" — never five identical labels. */
const compactRupiah = (value: number) => {
  if (value >= 1_000_000) {
    const m = value / 1_000_000;
    return `Rp${m.toLocaleString("id-ID", { maximumFractionDigits: m < 10 ? 1 : 0 })}jt`;
  }
  if (value >= 1_000) return `Rp${Math.round(value / 1_000)}rb`;
  return `Rp${Math.round(value)}`;
};
/** Phone size for a KPI value by length: keeps figures readable without clipping in 2-up mobile cards. */
const kpiValueSize = (value: string) => (value.length <= 10 ? "text-lg" : value.length <= 13 ? "text-base" : "text-sm");
const percentage = (value: number) => `${value.toLocaleString("id-ID", { maximumFractionDigits: 1 })}%`;
const dmy = (value: string) => value.split("-").reverse().join("/");
const num = (value: unknown) => Number(value) || 0;

/** Isolated 1-minute ticker so updating "1 mnt lalu" never re-renders the whole dashboard or chart. */
function RelativeTime({ at }: { at: number }) {
  const [minutesAgo, setMinutesAgo] = useState(0);
  useEffect(() => {
    const update = () => setMinutesAgo(Math.max(0, Math.floor((Date.now() - at) / 60_000)));
    update();
    const timer = window.setInterval(update, ATTENTION_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [at]);
  return (
    <span className="text-xs text-slate-500" title="Diperbarui otomatis tiap menit">
      {minutesAgo < 1 ? "baru saja" : `${minutesAgo} mnt lalu`}
    </span>
  );
}

/**
 * The change against the comparison. Money and counts move in percent; a
 * rate already is one, so it moves in points.
 */
function Delta({ current, previous, kind, invert = false }: { current: number; previous: number | undefined; kind: "percent" | "points"; invert?: boolean }) {
  if (previous === undefined || (kind === "percent" && previous <= 0)) {
    if (kind === "percent" && previous !== undefined && current > 0) {
      return (
        <span className="inline-flex items-center gap-0.5 rounded-full bg-emerald-50 px-1.5 py-0.5 text-xs font-semibold text-emerald-700" title="Pembanding kosong; periode ini sudah ada isinya">
          <span aria-hidden="true">▲</span>baru
        </span>
      );
    }
    return (
      <span className="inline-flex items-center rounded-full bg-slate-100 px-1.5 py-0.5 text-xs font-semibold text-slate-500" title="Belum ada data pembanding">
        —<span className="sr-only">Belum ada data pembanding</span>
      </span>
    );
  }
  const change = kind === "percent" ? ((current - previous) / previous) * 100 : current - previous;
  const rounded = Math.round(change * 10) / 10;
  if (!Number.isFinite(rounded)) return null;
  const good = invert ? rounded < 0 : rounded > 0;
  const tone = rounded === 0 ? "text-slate-500 bg-slate-100" : good ? "text-emerald-700 bg-emerald-50" : "text-rose-700 bg-rose-50";
  const sign = rounded > 0 ? "▲" : rounded < 0 ? "▼" : "•";
  const value = `${Math.abs(rounded).toLocaleString("id-ID", { maximumFractionDigits: 1 })}${kind === "percent" ? "%" : " pt"}`;
  return (
    <span className={`inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-xs font-semibold tabular-nums ${tone}`}>
      <span aria-hidden="true">{sign}</span>
      {value}
      <span className="sr-only">{rounded > 0 ? "naik" : rounded < 0 ? "turun" : "tetap"} dibanding pembanding</span>
    </span>
  );
}

const QUICK_RANGE_PILLS: Array<{ value: AdminDateFilter; label: string }> = [
  { value: "7d", label: "7H" },
  { value: "30d", label: "30H" },
  { value: "this_month", label: "Bulan ini" },
  { value: "90d", label: "90H" },
];

function LoadingState() {
  return (
    <div className="space-y-4" aria-label="Memuat dashboard" role="status" aria-busy="true">
      <Skeleton className="h-11 rounded-xl" />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
        {Array.from({ length: 5 }).map((_, index) => <Skeleton key={index} className="h-24 rounded-xl" />)}
      </div>
      <Skeleton className="h-72 rounded-xl" />
    </div>
  );
}

export function AnalyticsDashboard({
  showPaymentsLink = false,
  showAttention = false,
  showInsights = false,
  isDigital = false,
  storeUrl,
  initialData = null,
  initialAttention = null,
  initialSelection,
  initialCompare = "auto",
  initialNowIso,
}: {
  showPaymentsLink?: boolean;
  /** Roles that work the order list see "Action needed" (its endpoint is theirs). */
  showAttention?: boolean;
  /** Roles that may read the Analitik menu see its top products and pages. */
  showInsights?: boolean;
  /** DIGITAL-PRODUCTS-SPEC §4.1: a digital store ships nothing, so never link to /admin/shipping. */
  isDigital?: boolean;
  /** Public storefront URL used by the mobile "Bagikan toko" quick action. */
  storeUrl?: string;
  initialData?: DashboardAnalyticsData | null;
  initialAttention?: DashboardAttentionState | null;
  initialSelection?: AdminDateSelection;
  initialCompare?: DashboardCompareChoice;
  initialNowIso?: string;
}) {
  const defaultSelection: AdminDateSelection = initialSelection ?? {
    filter: ADMIN_DEFAULT_DATE_FILTER,
    start: "",
    end: "",
  };
  const [data, setData] = useState<DashboardAnalyticsData | null>(initialData);
  const [loading, setLoading] = useState(!initialData);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [dateSelection, setDateSelection] = useState<AdminDateSelection>(defaultSelection);
  const [compare, setCompare] = useState<DashboardCompareChoice>(initialCompare);
  const [attention, setAttention] = useState<DashboardAttentionState | null>(initialAttention);
  const [attentionError, setAttentionError] = useState("");
  const [rankings, setRankings] = useState<DashboardRankings | null>(initialData?.rankings ?? null);
  const [rankingsLoading, setRankingsLoading] = useState(Boolean(showInsights && !initialData));
  const [rankingsError, setRankingsError] = useState(false);
  const [mounted, setMounted] = useState(false);
  const requestSequence = useRef(0);
  const analyticsAbort = useRef<AbortController | null>(null);
  const hydratedFromInitial = useRef(Boolean(initialData));

  // Prefetch the lazy Recharts chunk on client mount so it downloads in
  // parallel with any refresh rather than waiting behind data paint.
  useEffect(() => {
    setMounted(true);
    void loadChartModule();
    return () => {
      analyticsAbort.current?.abort();
    };
  }, []);

  const loadAnalytics = useCallback(
    async (selection: AdminDateSelection, compareChoice: DashboardCompareChoice, showLoading = false) => {
      const sequence = ++requestSequence.current;
      analyticsAbort.current?.abort();
      const controller = new AbortController();
      analyticsAbort.current = controller;

      if (showLoading) setLoading(true);
      else setRefreshing(true);
      setError("");

      const resolved = resolveAdminDateSelection(selection.filter, {
        customRange: { start: selection.start, end: selection.end },
        maxCustomRangeDays: DASHBOARD_MAX_RANGE_DAYS,
      });
      if (!resolved.ok) {
        setError(resolved.reason);
        if (showLoading) setLoading(false);
        else setRefreshing(false);
        return;
      }
      const { start, end, interval } = resolved;
      const query = new URLSearchParams({ preset: selection.filter });
      if (start && end) {
        query.set("startDate", start);
        query.set("endDate", end);
        query.set("interval", interval);
      }
      if (compareChoice !== "auto") query.set("compare", compareChoice);
      const wantsRankings = Boolean(showInsights && start && end);
      if (wantsRankings) {
        query.set("include", "rankings");
        setRankingsLoading(true);
        setRankingsError(false);
      } else {
        setRankings(null);
        setRankingsLoading(false);
        setRankingsError(false);
      }

      try {
        const response = await fetch(`/api/admin/analytics?${query}`, {
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || !payload.success) throw new Error(payload.error || "Dashboard gagal dimuat.");
        if (sequence !== requestSequence.current) return;
        const source = payload.data ?? {};
        const payments = source.payment_methods ?? {};
        const bucket = (value: unknown): DashboardPaymentBucket => {
          const item = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
          return { count: num(item.count), percentage: num(item.percentage) };
        };
        const trends = (value: unknown): DashboardTrendPoint[] =>
          Array.isArray(value) ? value.map((row: Record<string, unknown>) => ({ date: String(row.date), revenue: num(row.revenue), orders: num(row.orders) })) : [];
        const before = source.previous && typeof source.previous === "object" ? source.previous : null;
        const nextRankings: DashboardRankings | null =
          wantsRankings && source.rankings && typeof source.rankings === "object"
            ? {
                products: Array.isArray(source.rankings.products) ? source.rankings.products : [],
                pages: Array.isArray(source.rankings.pages) ? source.rankings.pages : [],
              }
            : null;
        setData({
          total_revenue: num(source.total_revenue),
          collected_revenue: num(source.collected_revenue),
          delivered_cod_revenue: num(source.delivered_cod_revenue),
          cod_revenue: num(source.cod_revenue),
          prepaid_revenue: num(source.prepaid_revenue),
          total_orders: num(source.total_orders),
          live_orders: num(source.live_orders),
          online_orders: num(source.online_orders),
          average_order_value: num(source.average_order_value),
          lead_conversion_rate: num(source.lead_conversion_rate),
          lead_base: num(source.lead_base),
          conversion_rate: num(source.conversion_rate),
          rts_rate: num(source.rts_rate),
          rts_base: num(source.rts_base),
          cod_percentage: num(source.cod_percentage),
          transfer_percentage: num(source.transfer_percentage),
          qris_percentage: num(source.qris_percentage),
          payment_methods: {
            total: num(payments.total),
            cod: bucket(payments.cod),
            manual_transfer: bucket(payments.manual_transfer),
            virtual_account: bucket(payments.virtual_account),
            qris: bucket(payments.qris),
            unknown_count: num(payments.unknown_count),
          },
          period: {
            start_date: typeof source.period?.start_date === "string" ? source.period.start_date : null,
            end_date: typeof source.period?.end_date === "string" ? source.period.end_date : null,
            timezone: "Asia/Jakarta",
            basis: "order_created_at",
            interval: source.period?.interval === "hour" ? "hour" : "day",
          },
          trends: trends(source.trends),
          funnel: {
            leads: num(source.funnel?.leads),
            orders: num(source.funnel?.orders),
            handed_over: num(source.funnel?.handed_over),
            delivered: num(source.funnel?.delivered),
            returned: num(source.funnel?.returned),
          },
          previous: before
            ? {
                mode: before.mode === "week" || before.mode === "month" ? before.mode : "previous",
                start_date: String(before.start_date || ""),
                end_date: String(before.end_date || ""),
                partial: Boolean(before.partial),
                total_revenue: num(before.total_revenue),
                live_orders: num(before.live_orders),
                average_order_value: num(before.average_order_value),
                lead_conversion_rate: num(before.lead_conversion_rate),
                lead_base: num(before.lead_base),
                conversion_rate: num(before.conversion_rate),
                online_orders: num(before.online_orders),
                rts_rate: num(before.rts_rate),
                rts_base: num(before.rts_base),
                trends: trends(before.trends),
              }
            : null,
        });
        if (wantsRankings) {
          setRankings(nextRankings);
          setRankingsError(nextRankings === null);
          setRankingsLoading(false);
        }
      } catch (reason) {
        if (controller.signal.aborted || sequence !== requestSequence.current) return;
        setError(reason instanceof Error ? reason.message : "Dashboard gagal dimuat.");
        if (wantsRankings) {
          setRankingsLoading(false);
          setRankingsError(true);
        }
      } finally {
        if (sequence === requestSequence.current && !controller.signal.aborted) {
          if (showLoading) setLoading(false);
          else setRefreshing(false);
        }
      }
    },
    [showInsights],
  );

  // Open work is not tied to the period; it refreshes on its own every minute
  // while the tab is visible, and with the refresh button.
  const loadAttention = useCallback(async () => {
    if (!showAttention) return;
    setAttentionError("");
    try {
      const response = await fetch("/api/admin/orders/attention", { headers: { Accept: "application/json" } });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !body.success) throw new Error(body.error || "Daftar tindakan gagal dimuat.");
      setAttention({ items: Array.isArray(body.data?.items) ? body.data.items : [], capped: Boolean(body.data?.capped), at: Date.now() });
    } catch (reason) {
      setAttentionError(reason instanceof Error ? reason.message : "Daftar tindakan gagal dimuat.");
    }
  }, [showAttention]);

  // Skip the first client fetch when SSR already supplied data for the initial
  // filter; subsequent filter changes sync to URL and fetch cleanly.
  useEffect(() => {
    if (hydratedFromInitial.current) {
      hydratedFromInitial.current = false;
      return;
    }
    const nextSearch = buildDashboardUrlSearch(dateSelection, compare);
    if (typeof window !== "undefined" && window.location.search !== nextSearch) {
      window.history.replaceState(null, "", `${window.location.pathname}${nextSearch}${window.location.hash}`);
    }
    void loadAnalytics(dateSelection, compare, !data);
  }, [loadAnalytics, dateSelection, compare]);

  useEffect(() => {
    if (!showAttention) return;
    if (!initialAttention) void loadAttention();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void loadAttention();
    }, ATTENTION_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [loadAttention, showAttention, initialAttention]);

  if (loading && !data) return <LoadingState />;
  if (error && !data) {
    return (
      <section className="rounded-xl border border-rose-200 bg-rose-50/50 p-8 text-center" role="alert">
        <h2 className="text-base font-semibold text-rose-950">Dashboard tidak dapat dimuat</h2>
        <p className="mt-1.5 text-xs text-rose-700">{error}</p>
        <Button onClick={() => void loadAnalytics(dateSelection, compare, true)} size="lg" className="mt-4">Coba lagi</Button>
      </section>
    );
  }
  if (!data) return null;

  const prev = data.previous;
  const compareCaption = prev
    ? `vs ${prev.start_date === prev.end_date ? dmy(prev.start_date) : `${dmy(prev.start_date)}–${dmy(prev.end_date)}`}${prev.partial ? " (sampai jam yang sama)" : ""} · tanggal masuk pertama · WIB`
    : data.period.start_date
      ? "Zona waktu WIB · tanggal masuk pertama"
      : "";

  const deliveredCodRevenue = num(data.delivered_cod_revenue);
  const revenueHero = {
    value: currency(data.total_revenue),
    note: `COD ${compactRupiah(data.cod_revenue)} · Non-COD ${compactRupiah(data.prepaid_revenue)}`,
    title: `Nilai ${data.live_orders} order aktif. Pembayaran online lunas ${currency(data.collected_revenue)} · COD terkirim ${currency(deliveredCodRevenue)} (nilai produk di luar ongkir & biaya COD; pencairan aktual mengikuti rekening/wallet kurir).`,
    delta: <Delta current={data.total_revenue} previous={prev?.total_revenue} kind="percent" />,
  };
  const metrics = [
    {
      label: "Orders",
      value: data.live_orders.toLocaleString("id-ID"),
      note: data.total_orders === data.live_orders ? "Order aktif" : `${data.total_orders - data.live_orders} batal/gagal/retur`,
      title: `${data.total_orders} order masuk pada periode ini (dikelompokkan menurut tanggal masuk pertama / dibuat, WIB).`,
      delta: <Delta current={data.live_orders} previous={prev?.live_orders} kind="percent" />,
      tone: "text-slate-950",
    },
    {
      label: "AOV",
      value: data.live_orders > 0 ? currency(data.average_order_value) : "–",
      note: "Average order value",
      title: "Revenue dibagi order aktif.",
      delta: <Delta current={data.average_order_value} previous={prev?.average_order_value} kind="percent" />,
      tone: "text-slate-950",
    },
    {
      label: "Lead conversion",
      value: data.lead_base > 0 ? percentage(data.lead_conversion_rate) : "–",
      note: `Dari ${data.lead_base} lead + order · lead maks. ${LEAD_RETENTION_DAYS} hari`,
      title: `Order dibagi (lead belum checkout + order) menurut tanggal masuk pertama agar cocok dengan atribusi iklan. Lead tertinggal dihapus otomatis setelah ${LEAD_RETENTION_DAYS} hari, sehingga periode lebih panjang dapat membuat rasio tampak lebih tinggi.`,
      delta: <Delta current={data.lead_conversion_rate} previous={prev && prev.lead_base > 0 && data.lead_base > 0 ? prev.lead_conversion_rate : undefined} kind="points" />,
      tone: "text-slate-950",
    },
    {
      label: "Online payment rate",
      value: data.online_orders > 0 ? percentage(data.conversion_rate) : "–",
      note: data.online_orders > 0 ? `Lunas dari ${data.online_orders} non-COD` : "Belum ada order online",
      title: "Order online (QRIS/VA/transfer) yang sudah dibayar. COD tidak dihitung.",
      delta: <Delta current={data.conversion_rate} previous={prev && prev.online_orders > 0 && data.online_orders > 0 ? prev.conversion_rate : undefined} kind="points" />,
      tone: "text-slate-950",
    },
    {
      label: "RTS rate",
      value: data.rts_base > 0 ? percentage(data.rts_rate) : "–",
      note: data.rts_base > 0 ? `Dari ${data.rts_base} kiriman selesai` : "Belum ada kiriman selesai",
      title: "Retur dibagi kiriman yang sudah selesai (diterima + retur).",
      delta: <Delta current={data.rts_rate} previous={prev && prev.rts_base > 0 && data.rts_base > 0 ? prev.rts_rate : undefined} kind="points" invert />,
      tone: data.rts_rate > 10 ? "text-rose-700" : "text-slate-950",
    },
  ];

  type QuickAction =
    | { key: string; kind: "link"; href: string; label: string; icon: typeof ShoppingBag }
    | { key: string; kind: "share"; label: string; icon: typeof Share2 };

  const shareStore = async () => {
    const url = storeUrl || (typeof window !== "undefined" ? `${window.location.origin}/` : "");
    if (!url) return;
    try {
      if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
        await navigator.share({ title: "Link toko", url });
        return;
      }
      await navigator.clipboard.writeText(url);
      toast.success(`Link toko disalin: ${url}`);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      try {
        await navigator.clipboard.writeText(url);
        toast.success(`Link toko disalin: ${url}`);
      } catch {
        toast.error("Gagal menyalin link toko.");
      }
    }
  };

  const quickActionPool: QuickAction[] = [
    ...(showAttention ? [{ key: "orders", kind: "link" as const, href: "/admin/orders", label: "Pesanan", icon: ShoppingBag }] : []),
    ...(!isDigital && showAttention ? [{ key: "ongkir", kind: "link" as const, href: "/admin/check/ongkir", label: "Cek Ongkir", icon: Truck }] : []),
    ...(showInsights ? [{ key: "products", kind: "link" as const, href: "/admin/products", label: "Produk", icon: Package }] : []),
    ...(showInsights && !showAttention ? [{ key: "analytics", kind: "link" as const, href: "/admin/analytics", label: "Analitik", icon: ChartNoAxesCombined }] : []),
    ...(showInsights && !showAttention ? [{ key: "ads", kind: "link" as const, href: "/admin/ads", label: "Iklan", icon: Megaphone }] : []),
    ...(!isDigital && showAttention && !showInsights ? [{ key: "shipping", kind: "link" as const, href: "/admin/shipping", label: "Kirim", icon: Truck }] : []),
    ...(isDigital && showPaymentsLink ? [{ key: "payments", kind: "link" as const, href: "/admin/payments", label: "Bayar", icon: CreditCard }] : []),
  ];
  const mobileQuickActions: QuickAction[] = [
    ...quickActionPool.slice(0, 3),
    { key: "share", kind: "share" as const, label: "Bagikan", icon: Share2 },
  ].slice(0, 4);

  const activeQuickRange = QUICK_RANGE_PILLS.some((pill) => pill.value === dateSelection.filter) ? dateSelection.filter : "";

  const hourly = data.period.interval === "hour";
  const nowDate = initialNowIso ? new Date(initialNowIso) : new Date();
  const currentHour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jakarta", hour: "2-digit", hour12: false }).format(nowDate));
  const isToday = data.period.end_date === new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(nowDate);
  let runCurrent = 0;
  let runPrevious = 0;
  const chartData = data.trends.map((point, index) => {
    const before = prev?.trends[index];
    if (!hourly) return { date: point.date, revenue: point.revenue, compare: before ? before.revenue : null };
    runCurrent += point.revenue;
    runPrevious += before?.revenue ?? 0;
    const future = isToday && index > currentHour;
    return { date: point.date, revenue: future ? null : runCurrent, compare: before ? runPrevious : null };
  });

  const payments = [
    { name: "COD", ...data.payment_methods.cod, bar: "bg-blue-600", detail: "Bayar saat barang diterima" },
    { name: "Transfer manual", ...data.payment_methods.manual_transfer, bar: "bg-emerald-600", detail: "Ke rekening seller" },
    { name: "Virtual Account", ...data.payment_methods.virtual_account, bar: "bg-violet-600", detail: "AutoLaris" },
    { name: "QRIS", ...data.payment_methods.qris, bar: "bg-slate-500", detail: "AutoLaris" },
  ];

  const funnel = data.funnel;
  const funnelMax = Math.max(1, funnel.leads + funnel.orders, funnel.orders);
  const share = (value: number, base: number) => (base > 0 ? percentage((value / base) * 100) : "–");
  const periodQuery = dashboardOutgoingPeriodQuery(dateSelection, data.period);
  const periodSuffix = periodQuery ? `?${periodQuery}` : "";
  const funnelSteps: Array<{ label: string; value: number; note: string; ratio: number; href?: string }> = [
    {
      label: "Leads",
      value: funnel.leads,
      note: `Belum checkout · simpan ${LEAD_RETENTION_DAYS} hari`,
      ratio: funnel.leads / funnelMax,
      href: showAttention ? `/admin/orders/abandoned${periodSuffix}` : undefined,
    },
    {
      label: "Orders",
      value: funnel.orders,
      note: `${share(funnel.orders, funnel.leads + funnel.orders)} conversion`,
      ratio: funnel.orders / funnelMax,
      href: showAttention ? `/admin/orders${periodSuffix}` : undefined,
    },
    {
      label: "Shipped",
      value: funnel.handed_over,
      note: `${share(funnel.handed_over, funnel.orders)} dari orders`,
      ratio: funnel.orders > 0 ? funnel.handed_over / funnel.orders : 0,
      href: showAttention && !isDigital ? `/admin/shipping${periodSuffix}` : undefined,
    },
    {
      label: "Delivered",
      value: funnel.delivered,
      note: funnel.delivered + funnel.returned > 0 ? `${share(funnel.returned, funnel.delivered + funnel.returned)} RTS` : "Belum ada",
      ratio: funnel.orders > 0 ? funnel.delivered / funnel.orders : 0,
    },
  ];

  const toneClass: Record<AttentionItem["tone"], string> = { info: "text-blue-700", warn: "text-amber-700", bad: "text-rose-700" };
  const openItems = attention?.items.filter((item) => item.count > 0) ?? [];
  const staleTotal = openItems.reduce((sum, item) => sum + (item.stale ?? 0), 0);
  const doneCount = (attention?.items.length ?? 0) - openItems.length;

  const attentionCard = showAttention && (
    <Card id="action-needed" aria-labelledby="attention-heading" className="order-first min-w-0 scroll-mt-20 gap-0 border-slate-200 py-0 shadow-none xl:order-none">
      <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <CardTitle as="h3" id="attention-heading" className="text-sm font-semibold text-slate-950 md:text-base">Action needed</CardTitle>
          {/* The overdue total belongs to the queues it counts, not to the period toolbar. */}
          {staleTotal > 0 && (
            <span data-attention-stale role="status" className="inline-flex shrink-0 items-center gap-1 rounded-full bg-rose-50 px-2 py-0.5 text-xs font-medium tabular-nums text-rose-700">
              <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
              <span aria-hidden="true">{staleTotal} &gt;24 jam</span>
              <span className="sr-only">{staleTotal} menunggu lebih dari 24 jam</span>
            </span>
          )}
        </div>
        {attention && <RelativeTime at={attention.at} />}
      </CardHeader>
      <CardContent className="p-2">
        {attentionError ? (
          <div role="alert" className="flex flex-wrap items-center gap-2 p-2 text-xs text-rose-700">
            {attentionError}
            <Button variant="outline" size="sm" onClick={() => void loadAttention()}>Coba lagi</Button>
          </div>
        ) : !attention ? (
          <div className="space-y-1 p-1" role="status" aria-busy="true" aria-label="Memuat daftar tindakan">
            {Array.from({ length: 4 }).map((_, index) => <Skeleton key={index} className="h-9 rounded-md" />)}
          </div>
        ) : openItems.length === 0 ? (
          <p className="flex items-center gap-2 p-3 text-sm text-emerald-800">
            <CircleCheck className="size-4 shrink-0" aria-hidden="true" /> Semua beres.
          </p>
        ) : (
          <ul>
            {openItems.map((item) => (
              <li key={item.key}>
                <a
                  href={item.href}
                  title={item.hint}
                  className="group flex min-h-11 items-center gap-2 rounded-md px-2.5 py-1.5 text-sm transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-300 md:min-h-10"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-slate-800">{item.label}</span>
                    {(item.stale ?? 0) > 0 && (
                      <span className="block text-xs tabular-nums text-rose-700">
                        <span aria-hidden="true">{item.stale} menunggu &gt;24 jam</span>
                        <span className="sr-only">, {item.stale} menunggu lebih dari 24 jam</span>
                      </span>
                    )}
                  </span>
                  <span className={`w-10 shrink-0 text-right text-base font-semibold tabular-nums ${toneClass[item.tone]}`}>
                    {item.count.toLocaleString("id-ID")}{attention.capped && CAPPED_KEYS.has(item.key) ? "+" : ""}
                  </span>
                  <ChevronRight className="size-4 shrink-0 text-slate-400 group-hover:text-slate-600" aria-hidden="true" />
                </a>
              </li>
            ))}
          </ul>
        )}
        {attention && openItems.length > 0 && doneCount > 0 && (
          <p className="px-2.5 pb-1.5 pt-2 text-xs text-slate-500">
            <CircleCheck className="mr-1 inline size-3.5 text-emerald-600" aria-hidden="true" />
            {doneCount} antrean lain beres
          </p>
        )}
      </CardContent>
    </Card>
  );

  const paymentMixCard = (
    <Card aria-labelledby="payment-mix-heading" className="min-w-0 gap-0 border-slate-200 py-0 shadow-none">
      <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
        <CardTitle as="h3" id="payment-mix-heading" className="text-sm font-semibold text-slate-950 md:text-base">Payment mix</CardTitle>
        {showPaymentsLink && (
          <a href="/admin/payments" className="shrink-0 text-xs font-medium text-blue-700 hover:underline">Kelola payment</a>
        )}
      </CardHeader>
      <CardContent className="space-y-3 p-4">
        {data.payment_methods.total === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50 p-5 text-center">
            <CreditCard className="mx-auto size-5 text-slate-500" aria-hidden="true" />
            <p className="mt-2 text-xs font-semibold text-slate-800">Belum ada order pada periode ini.</p>
          </div>
        ) : (
          payments.map((item) => (
            <div key={item.name} title={item.detail}>
              <div className="flex items-baseline justify-between gap-3 text-xs">
                <span className="truncate font-medium text-slate-800">{item.name}</span>
                <span className="shrink-0 font-semibold tabular-nums text-slate-950">{item.count} · {percentage(item.percentage)}</span>
              </div>
              <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-slate-100">
                <div className={`h-full rounded-full ${item.bar}`} style={{ width: `${Math.max(0, Math.min(100, item.percentage))}%` }} aria-hidden="true" />
              </div>
            </div>
          ))
        )}
        {data.payment_methods.unknown_count > 0 && (
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900" role="status">
            {data.payment_methods.unknown_count} order memakai metode legacy yang belum dipetakan.
          </p>
        )}
      </CardContent>
    </Card>
  );

  const showRankingsCard = showInsights && Boolean(data.period.start_date && data.period.end_date);

  return (
    <div className="space-y-4">
      {/* One toolbar: the period, what it is compared with, and refresh; the caption reads under it. */}
      <section className="space-y-1.5" aria-label="Date range dan pembanding">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <AdminDateRangeFilter
            value={dateSelection}
            onChange={setDateSelection}
            disabled={loading || refreshing}
            hiddenPresets={DASHBOARD_HIDDEN_PRESETS}
            maxCustomRangeDays={DASHBOARD_MAX_RANGE_DAYS}
            className="w-full sm:w-56"
          />
          <div className="flex gap-2">
            <div className="min-w-0 flex-1 sm:w-64 sm:flex-none">
              <FilterSelect
                id="dashboard-compare"
                icon={GitCompareArrows}
                ariaLabel="Pembanding"
                value={compare}
                onValueChange={setCompare}
                disabled={loading || refreshing}
                options={(Object.keys(COMPARE_LABELS) as DashboardCompareChoice[]).map((value) => ({ value, label: COMPARE_LABELS[value] }))}
              />
            </div>
            <Button
              variant="outline"
              onClick={() => {
                void loadAnalytics(dateSelection, compare);
                void loadAttention();
              }}
              disabled={refreshing}
              aria-label="Perbarui dashboard"
              aria-busy={refreshing}
              className="shrink-0"
            >
              <RefreshCw className={refreshing ? "animate-spin" : ""} aria-hidden="true" />
            </Button>
          </div>
        </div>
        {compareCaption && <p className="text-xs text-slate-500">{compareCaption}</p>}
      </section>

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-800" role="alert">
          {error} Data terakhir yang berhasil dimuat tetap ditampilkan.
        </div>
      )}

      {mobileQuickActions.length > 0 && (
        <nav aria-label="Aksi cepat" data-mobile-quick-actions className="grid grid-cols-4 gap-2 md:hidden">
          {mobileQuickActions.map((action) => {
            const Icon = action.icon;
            const tileClass =
              "flex min-h-14 flex-col items-center justify-center gap-1 rounded-xl border border-slate-200 bg-white px-1.5 py-2 text-xs font-medium text-slate-800 transition-colors active:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600";
            if (action.kind === "share") {
              return (
                <button
                  key={action.key}
                  type="button"
                  aria-label="Bagikan link toko"
                  onClick={() => void shareStore()}
                  className={tileClass}
                >
                  <Icon className="size-4 text-blue-600" aria-hidden="true" />
                  <span className="max-w-full truncate">{action.label}</span>
                </button>
              );
            }
            return (
              <a
                key={action.key}
                href={action.href}
                className={tileClass}
              >
                <Icon className="size-4 text-blue-600" aria-hidden="true" />
                <span className="max-w-full truncate">{action.label}</span>
              </a>
            );
          })}
        </nav>
      )}

      {/* The period's figures first, read at a glance (as before PR #134); the trend and the work queue follow. */}
      <section className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-3 xl:grid-cols-5" aria-label="KPI">
        {metrics.map((metric, index) => (
          // Five cards in two phone columns: the odd one out spans the row instead of standing alone.
          <Card key={metric.label} className={`gap-0 overflow-hidden border-slate-200 py-0 shadow-none ${index === metrics.length - 1 && metrics.length % 2 === 1 ? "max-sm:col-span-2" : ""}`} title={metric.title}>
            <CardContent className="p-3 sm:p-3.5">
              <div className="flex items-center justify-between gap-1">
                <p className="truncate text-xs font-medium text-slate-500">{metric.label}</p>
                <MetricInfoButton label={metric.label} description={metric.title} align="end" />
              </div>
              <p className={`mt-1 whitespace-nowrap font-semibold tabular-nums tracking-tight sm:text-xl ${kpiValueSize(metric.value)} ${metric.tone}`}>{metric.value}</p>
              <div className="mt-1.5 flex min-h-5 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                {/* An empty figure ("–") already says there is nothing to compare; its "—" pill would repeat it. */}
                {metric.value !== "–" && metric.delta}
                <span className="line-clamp-2 text-xs leading-4 text-slate-500">{metric.note}</span>
              </div>
            </CardContent>
          </Card>
        ))}
      </section>

      {/* Primary Hero Revenue + Chart + Action Needed under the KPI row. */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(300px,1fr)]">
        <Card aria-labelledby="trend-heading" className="min-w-0 gap-0 border-slate-200 py-0 shadow-none">
          <CardHeader className="flex flex-col gap-3 border-b border-slate-100 px-4 py-3.5 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0" title={revenueHero.title}>
              <div className="flex items-center gap-1">
                <CardTitle as="h3" id="trend-heading" className="text-xs font-medium text-slate-500">
                  Revenue {hourly ? "(kumulatif per jam · WIB)" : "per hari"}
                </CardTitle>
                <MetricInfoButton label="Revenue" description={revenueHero.title} align="start" />
              </div>
              <div className="mt-1 flex flex-wrap items-baseline gap-2">
                <p className="text-2xl font-semibold tabular-nums tracking-tight text-slate-950">{revenueHero.value}</p>
                {revenueHero.delta}
              </div>
              <p className="mt-0.5 text-xs text-slate-500">{revenueHero.note}</p>
            </div>
            <div className="flex flex-col items-start gap-2 sm:items-end">
              <RadioGroup
                value={activeQuickRange}
                onValueChange={(value) => setDateSelection({ filter: value as AdminDateFilter, start: "", end: "" })}
                aria-label="Rentang waktu cepat"
                className={`${RADIO_SEGMENT_TRACK} w-full sm:w-auto`}
              >
                {QUICK_RANGE_PILLS.map((pill) => (
                  <RadioGroupOption key={pill.value} value={pill.value} variant="segment" className="px-2.5 py-1 text-xs">
                    {pill.label}
                  </RadioGroupOption>
                ))}
              </RadioGroup>
              {prev && (
                <CardDescription className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
                  <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-[var(--admin-accent)]" aria-hidden="true" />Periode ini</span>
                  <span className="inline-flex items-center gap-1.5"><span className="w-4 border-t-2 border-dashed border-slate-400" aria-hidden="true" />{COMPARE_LABELS[prev.mode].replace(/^vs /, "")}</span>
                </CardDescription>
              )}
            </div>
          </CardHeader>
          <CardContent className="px-2 pb-3 pt-4 sm:px-4">
            {chartData.length === 0 ? (
              <div className="grid h-[240px] place-items-center rounded-xl bg-slate-50 text-center">
                <div>
                  <PackageCheck className="mx-auto size-6 text-slate-400" aria-hidden="true" />
                  <p className="mt-2 text-sm font-medium text-slate-700">Belum ada data periode ini</p>
                </div>
              </div>
            ) : (
              <div className="h-[240px] w-full sm:h-[250px]">
                {mounted ? (
                  <Suspense fallback={<Skeleton className="h-full w-full rounded-xl" />}>
                    <DashboardRevenueChart
                      data={chartData}
                      hourly={hourly}
                      compareLabel={prev ? COMPARE_LABELS[prev.mode].replace(/^vs /, "") : undefined}
                      formatValue={compactRupiah}
                    />
                  </Suspense>
                ) : (
                  <Skeleton className="h-full w-full rounded-xl" />
                )}
              </div>
            )}
          </CardContent>
        </Card>

        {attentionCard ?? paymentMixCard}
      </div>


      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
        {showAttention && paymentMixCard}
        <Card aria-labelledby="funnel-heading" className="min-w-0 gap-0 border-slate-200 py-0 shadow-none">
          <CardHeader className="border-b border-slate-100 px-4 py-3">
            <CardTitle as="h3" id="funnel-heading" className="text-sm font-semibold text-slate-950 md:text-base">Sales funnel</CardTitle>
          </CardHeader>
          <CardContent className="p-3">
            <ol className="grid grid-cols-2 gap-2">
              {funnelSteps.map((step) => {
                const widthPct = Math.max(0, Math.min(100, Math.round(step.ratio * 100)));
                const body = (
                  <>
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-xs font-medium text-slate-500">{step.label}</span>
                      {step.href && <ChevronRight className="size-3.5 shrink-0 text-slate-400 group-hover:text-slate-600" aria-hidden="true" />}
                    </div>
                    <span className="mt-0.5 text-lg font-semibold tabular-nums text-slate-950">{step.value.toLocaleString("id-ID")}</span>
                    <div className="my-1.5 h-1 overflow-hidden rounded-full bg-slate-100" aria-hidden="true">
                      <div className="h-full rounded-full bg-[var(--admin-accent)]" style={{ width: `${step.value > 0 ? Math.max(6, widthPct) : 0}%` }} />
                    </div>
                    <span className="text-xs text-slate-500">{step.note}</span>
                  </>
                );
                const frame = "group flex h-full flex-col rounded-lg border border-slate-200 px-3 py-2";
                return (
                  <li key={step.label}>
                    {step.href ? (
                      <a href={step.href} className={`${frame} transition-colors hover:border-slate-300 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-300`}>{body}</a>
                    ) : (
                      <div className={frame}>{body}</div>
                    )}
                  </li>
                );
              })}
            </ol>
          </CardContent>
        </Card>

        {showRankingsCard && (
          <Card aria-labelledby="top-heading" className="min-w-0 gap-0 border-slate-200 py-0 shadow-none">
            <CardHeader className="border-b border-slate-100 px-4 py-3">
              <CardTitle as="h3" id="top-heading" className="text-sm font-semibold text-slate-950 md:text-base">Top products & landing pages</CardTitle>
            </CardHeader>
            <CardContent className="grid grid-cols-1 gap-4 p-4 lg:grid-cols-2 xl:grid-cols-1">
              {rankingsLoading ? (
                <div className="space-y-2" role="status" aria-busy="true" aria-label="Memuat ranking">
                  {Array.from({ length: 5 }).map((_, index) => <Skeleton key={index} className="h-6 rounded-md" />)}
                </div>
              ) : rankingsError || !rankings ? (
                <div className="flex flex-col items-start gap-2 text-xs text-slate-500">
                  <p>Ranking belum dapat dimuat.</p>
                  <Button variant="outline" size="sm" onClick={() => void loadAnalytics(dateSelection, compare)}>Coba lagi</Button>
                </div>
              ) : (
                [
                  { title: "Products", rows: rankings.products, href: `/admin/analytics/products${periodSuffix}`, unit: (row: DashboardRankingRow) => `${row.units ?? 0} unit` },
                  { title: "Landing pages", rows: rankings.pages, href: `/admin/analytics/landing${periodSuffix}`, unit: (row: DashboardRankingRow) => `${row.orders ?? 0} order` },
                ].map((list) => (
                  <div key={list.title} className="min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-xs font-semibold text-slate-600">{list.title}</p>
                      <a href={list.href} className="inline-flex min-h-8 items-center text-xs font-medium text-blue-700 underline-offset-4 hover:underline">Semua</a>
                    </div>
                    {list.rows.length === 0 ? (
                      <p className="mt-1.5 text-xs text-slate-500">Belum ada data.</p>
                    ) : (
                      <ol className="mt-1.5 space-y-1">
                        {list.rows.map((row, index) => (
                          <li key={`${row.label}-${index}`} className="flex items-baseline justify-between gap-3 text-sm" title={`${row.label} · ${list.unit(row)}`}>
                            <span className="min-w-0 truncate text-slate-800">
                              <span className="mr-1.5 tabular-nums text-slate-500">{index + 1}</span>{row.label}
                            </span>
                            <span className="shrink-0 font-semibold tabular-nums text-slate-950">{compactRupiah(row.revenue)}</span>
                          </li>
                        ))}
                      </ol>
                    )}
                  </div>
                ))
              )}
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
