import { useCallback, useEffect, useRef, useState } from "react";
import { Clock, CreditCard, Download } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { DataTableShell } from "./DataTableShell";
import {
  billingApiCall,
  billingChannelShort,
  billingIdr,
  billingShortDate,
  billingWhen,
  SubscriptionPaymentDialog,
  useBillingCountdown,
  type BillingCycle,
  type BillingData,
  type BillingInvoice,
  type PaymentModalStep,
} from "./SubscriptionPaymentDialog";

const CYCLE_NOTES: Record<BillingCycle["code"], string> = {
  "1m": "Fleksibel, perpanjang tiap bulan",
  "3m": "Hemat Rp48.000",
  "6m": "Hemat Rp135.000",
  "12m": "Bayar 10 bulan, gratis 2 bulan",
};


const STATUS_LABELS: Record<BillingInvoice["status"], string> = {
  pending: "Menunggu bayar",
  paid: "Lunas",
  expired: "Kedaluwarsa",
  cancelled: "Diganti",
};
/** BILL-8: a paid invoice that credited no days must not read as plain "Lunas". */
const HELD_LABEL = "Lunas, ditahan";

const billingDateGroup = (iso: string | null) =>
  iso
    ? new Intl.DateTimeFormat("id-ID", {
        day: "numeric",
        month: "long",
        year: "numeric",
        timeZone: "Asia/Jakarta",
      }).format(new Date(iso))
    : "Tanggal lain";

const billingTimeWib = (iso: string | null) =>
  iso
    ? `${new Intl.DateTimeFormat("id-ID", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
        timeZone: "Asia/Jakarta",
      }).format(new Date(iso))} WIB`
    : "";

function groupInvoicesByDate(invoices: BillingInvoice[]) {
  const groups: Array<{ dateLabel: string; items: BillingInvoice[] }> = [];
  for (const invoice of invoices) {
    const label = billingDateGroup(invoice.paidAt ?? invoice.createdAt);
    const last = groups.at(-1);
    if (last && last.dateLabel === label) last.items.push(invoice);
    else groups.push({ dateLabel: label, items: [invoice] });
  }
  return groups;
}

function stateSummary(billing: BillingData): {
  label: string;
  detail: string;
  variant: "default" | "secondary" | "outline" | "destructive";
} {
  switch (billing.state) {
    case "subscribed":
      return {
        label: "Aktif",
        detail: billing.subscriptionEndsAt
          ? `Aktif sampai ${billingWhen(billing.subscriptionEndsAt)}.`
          : billing.demo
            ? "Simulasi tampilan Paket Pro aktif pada toko contoh. Anda dapat mencoba pilihan paket, rincian PPN 11%, popup pembayaran, dan unduh contoh Invoice PDF."
            : "Langganan toko sedang aktif.",
        variant: "default",
      };
    case "grace":
      return {
        label: "Masa tenggang 48 jam",
        detail: `Jatuh tempo ${billingWhen(billing.subscriptionEndsAt)}. Toko tetap jalan sampai ${billingWhen(billing.graceEndsAt)}.`,
        variant: "destructive",
      };
    case "expired":
      return {
        label: "Berakhir",
        detail: `Berakhir ${billingWhen(billing.subscriptionEndsAt)}. Pesanan, iklan, dan AI dijeda; data toko tetap aman.`,
        variant: "destructive",
      };
    default:
      return {
        label: "Mode Preview",
        detail:
          "Siapkan toko sepuasnya. Pesanan pembeli, sinyal iklan, AI, dan domain sendiri aktif setelah langganan dibayar.",
        variant: "secondary",
      };
  }
}

/**
 * /admin/billing (T-50, UX-6, v1.2 Profile workspace):
 * Calm page showing active plan status, 4 selectable duration cycles,
 * shared payment popup modal (select -> QRIS/VA pay -> paid + PDF),
 * and invoice history table with PDF download for settled invoices.
 */
export function BillingManager() {
  const [billing, setBilling] = useState<BillingData | null>(null);
  const [loadError, setLoadError] = useState("");
  const [cycle, setCycle] = useState<BillingCycle["code"]>(() => {
    if (typeof window === "undefined") return "12m";
    const requested = new URLSearchParams(window.location.search).get("cycle");
    return requested === "1m" || requested === "3m" || requested === "6m" || requested === "12m" ? requested : "12m";
  });
  const [channel, setChannel] = useState("QRIS");
  const [busy, setBusy] = useState<"create" | "check" | null>(null);
  const [modalOpen, setModalOpen] = useState(() => {
    if (typeof window === "undefined") return false;
    const requested = new URLSearchParams(window.location.search).get("cycle");
    return requested === "1m" || requested === "3m" || requested === "6m" || requested === "12m";
  });
  const [modalStep, setModalStep] = useState<PaymentModalStep>("select");
  const [paidInvoice, setPaidInvoice] = useState<{ id: string; number: string } | null>(null);
  const [isDesktop, setIsDesktop] = useState(true);

  useEffect(() => {
    const media = window.matchMedia("(min-width: 768px)");
    const sync = () => setIsDesktop(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);

  const load = useCallback(async () => {
    try {
      const payload = await billingApiCall("/api/admin/billing");
      const next = payload.data as BillingData;
      setBilling(next);
      const list = next.channels ?? [];
      if (list.length > 0) {
        setChannel((current) => (list.some((entry) => entry.code === current) ? current : list[0].code));
      }
      setLoadError("");
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "Gagal memuat langganan.");
    }
  }, []);
  useEffect(() => void load(), [load]);

  const open =
    billing?.invoices.find((invoice) => invoice.status === "pending" && Date.parse(invoice.expiresAt) > Date.now()) ??
    null;
  const openId = open?.id ?? null;
  const isReadOnly = Boolean(billing?.readOnly || billing?.demo);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const countdown = useBillingCountdown(open?.expiresAt ?? null);

  // AutoLaris does not rely on payment webhooks (ADR-022): silently poll
  // Advice every 15s while an invoice is open and this tab is visible.
  useEffect(() => {
    if (!openId || isReadOnly) return;
    let cancelled = false;
    let inFlight = false;
    let ticks = 0;
    const MAX_TICKS = 40;
    const interval = window.setInterval(async () => {
      if (cancelled || inFlight || busyRef.current !== null || document.visibilityState !== "visible") return;
      if (ticks >= MAX_TICKS) {
        window.clearInterval(interval);
        return;
      }
      ticks += 1;
      inFlight = true;
      try {
        const payload = await billingApiCall(`/api/admin/billing/${encodeURIComponent(openId)}/check`, {
          method: "POST",
        });
        if (cancelled) return;
        setBilling((current) => ({
          ...current,
          ...payload.data,
          channels: current?.channels,
          channelError: current?.channelError,
        }));
        if (payload.data.outcome === "credited" || payload.data.outcome === "already-paid") {
          if (open) setPaidInvoice({ id: open.id, number: open.number });
          setModalStep("paid");
          toast.success(payload.message);
          window.clearInterval(interval);
        } else if (payload.data.outcome === "unproven") {
          window.clearInterval(interval);
        }
      } catch {
        // Silent background check: manual button and hourly cron remain available.
      } finally {
        inFlight = false;
      }
    }, 15_000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [openId, open, isReadOnly]);

  const openPaymentModal = (step: PaymentModalStep) => {
    setModalStep(step);
    setModalOpen(true);
  };

  const create = async () => {
    setBusy("create");
    try {
      const payload = await billingApiCall("/api/admin/billing", {
        method: "POST",
        body: JSON.stringify({ cycle, channel }),
      });
      setBilling((current) => ({
        ...current,
        ...payload.data,
        channels: current?.channels,
        channelError: current?.channelError,
      }));
      setModalStep("pay");
      toast.success(payload.message);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Tagihan belum bisa dibuat.");
    } finally {
      setBusy(null);
    }
  };

  const check = async (invoice: BillingInvoice) => {
    setBusy("check");
    try {
      const payload = await billingApiCall(`/api/admin/billing/${encodeURIComponent(invoice.id)}/check`, {
        method: "POST",
      });
      setBilling((current) => ({
        ...current,
        ...payload.data,
        channels: current?.channels,
        channelError: current?.channelError,
      }));
      if (payload.data.outcome === "credited" || payload.data.outcome === "already-paid") {
        setPaidInvoice({ id: invoice.id, number: invoice.number });
        setModalStep("paid");
        toast.success(payload.message);
      } else {
        toast.info(payload.message);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Status belum bisa dicek.");
    } finally {
      setBusy(null);
    }
  };

  if (loadError) {
    return (
      <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-900">
        {loadError}{" "}
        <Button variant="outline" onClick={() => void load()}>
          Muat ulang
        </Button>
      </div>
    );
  }
  if (!billing) {
    return (
      <Skeleton
        className="h-44 rounded-xl border border-slate-200"
        role="status"
        aria-busy="true"
        aria-label="Memuat langganan"
      />
    );
  }

  const summary = stateSummary(billing);
  const chosenCycle = billing.cycles.find((entry) => entry.code === cycle);
  const voucher = billing.voucher ?? null;

  return (
    <div className="space-y-5">
      {/* 1. Status Langganan + Open Pending Shortcut */}
      <section
        id={billing.demo ? "demoBilling" : undefined}
        aria-labelledby="billingStateTitle"
        className="rounded-xl border border-slate-200 bg-white p-5"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="billingStateTitle" className="text-base font-semibold text-slate-950">
                Status langganan
              </h2>
              <Badge variant={summary.variant}>{summary.label}</Badge>
              {billing.demo && <Badge variant="secondary">Toko contoh</Badge>}
            </div>
            <p className="text-sm leading-6 text-slate-700">{summary.detail}</p>
            <p className="text-xs text-slate-500">
              1 langganan = 1 toko &amp; 1 domain sendiri. Tanpa potongan per transaksi.
            </p>
          </div>
          {open && (
            <Button type="button" onClick={() => openPaymentModal("pay")} className="shrink-0">
              <Clock className="size-4" aria-hidden="true" />
              Selesaikan bayar ({countdown})
            </Button>
          )}
        </div>
      </section>

      {/* 2. Pilih Paket Langganan -> Trigger Payment Popup */}
      <section aria-labelledby="plansTitle" className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <h2 id="plansTitle" className="text-base font-semibold text-slate-950">
              {billing.state === "preview" ? "Aktifkan langganan" : "Perpanjang langganan"}
            </h2>
            <p className="mt-0.5 text-sm text-slate-600">
              Pilih durasi paket, lalu lanjutkan ke popup pembayaran. Sisa hari aktif tidak hilang.
            </p>
          </div>
        </div>

        {voucher && (
          <div id="voucherNotice" role="note" className="mt-4 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-950">
            <p className="font-medium">
              Voucher <span className="font-mono">{voucher.code}</span> ·{" "}
              {voucher.kind === "percent" ? `diskon ${voucher.value}%` : `potongan ${billingIdr(voucher.value)}`}
            </p>
            <p className="mt-0.5 text-xs text-blue-900">
              Berlaku untuk satu tagihan yang dibuat sebelum {billingWhen(voucher.openUntil)}. Perpanjangan berikutnya kembali ke harga normal.
            </p>
          </div>
        )}

        <fieldset className="mt-4">
          <legend className="sr-only">Pilih paket langganan</legend>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {billing.cycles.map((entry) => {
              const selected = entry.code === cycle;
              const best = entry.code === "12m";
              return (
                <label
                  key={entry.code}
                  className={`relative flex cursor-pointer flex-col gap-1 rounded-xl border p-4 text-sm transition-colors focus-within:ring-2 focus-within:ring-blue-600 ${
                    selected ? "border-blue-600 bg-blue-50/70" : "border-slate-200 bg-white hover:border-slate-300"
                  }`}
                >
                  <input
                    type="radio"
                    name="cycle"
                    value={entry.code}
                    checked={selected}
                    onChange={() => setCycle(entry.code)}
                    className="sr-only"
                  />
                  <span className="flex items-center justify-between gap-1.5">
                    <span className="whitespace-nowrap font-semibold text-slate-950">{entry.label}</span>
                    {best && <Badge className="shrink-0">Hemat</Badge>}
                  </span>
                  <span className="text-lg font-semibold tabular-nums text-slate-950">
                    {billingIdr(entry.amount)}
                    {entry.listAmount ? (
                      <s className="block text-xs font-normal text-slate-500">
                        <span className="sr-only">harga normal </span>
                        {billingIdr(entry.listAmount)}
                      </s>
                    ) : null}
                  </span>
                  <span className="text-xs text-slate-600">
                    {entry.days} hari{entry.listAmount ? "" : ` · ${CYCLE_NOTES[entry.code]}`}
                  </span>
                  <span className="text-xs tabular-nums text-slate-500">
                    + {billing.vatLabel} {billingIdr(entry.vat)}
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>

        {chosenCycle && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-4 border-t border-slate-100 pt-4">
            <div className="text-sm">
              <p className="font-medium text-slate-950">
                Paket {chosenCycle.label} ·{" "}
                <span className="tabular-nums font-semibold">{billingIdr(chosenCycle.total)}</span>{" "}
                <span className="text-xs font-normal text-slate-500">(termasuk {billing.vatLabel})</span>
              </p>
              <p className="mt-0.5 text-xs text-slate-500">
                Total sama di semua metode pembayaran, tanpa biaya admin tambahan.
              </p>
            </div>
            <Button type="button" onClick={() => openPaymentModal("select")}>
              <CreditCard className="size-4" aria-hidden="true" />
              Lanjutkan pembayaran
            </Button>
          </div>
        )}
      </section>

      {/* 3. Riwayat Transaksi Berlangganan (DataTableShell + shadcn Table + PDF Download) */}
      <DataTableShell
        meta={
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <h2 id="historyTitle" className="text-sm font-semibold text-slate-950">
              Riwayat transaksi berlangganan
            </h2>
            <span className="text-xs text-slate-500">{billing.invoices.length} transaksi</span>
          </div>
        }
      >
        {billing.invoices.length === 0 ? (
          <div className="px-4 py-8 text-center text-sm text-slate-500">
            Belum ada transaksi berlangganan. Pilih paket di atas untuk memulai.
          </div>
        ) : isDesktop ? (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Invoice</TableHead>
                  <TableHead>Paket &amp; metode</TableHead>
                  <TableHead className="text-right">Total</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Aksi</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {billing.invoices.map((invoice) => {
                  const isOpenPending = invoice.id === open?.id;
                  const cycleLabel = billing.cycles.find((entry) => entry.code === invoice.cycle)?.label ?? invoice.cycle;
                  return (
                    <TableRow key={invoice.id}>
                      <TableCell>
                        <span className="block font-mono text-xs font-medium text-slate-950">{invoice.number}</span>
                        <span className="block text-xs text-slate-500">
                          {billingShortDate(invoice.paidAt ?? invoice.createdAt)}
                        </span>
                      </TableCell>
                      <TableCell>
                        <span className="block font-medium text-slate-900">{cycleLabel}</span>
                        <span className="block text-xs text-slate-500">{billingChannelShort(invoice.channel)}</span>
                      </TableCell>
                      <TableCell className="text-right font-medium tabular-nums text-slate-950">
                        {billingIdr(invoice.total)}
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            invoice.held
                              ? "outline"
                              : invoice.status === "paid"
                                ? "default"
                                : invoice.status === "pending"
                                  ? "secondary"
                                  : "outline"
                          }
                        >
                          {invoice.held ? HELD_LABEL : STATUS_LABELS[invoice.status]}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right">
                        {invoice.status === "paid" ? (
                          <a
                            href={`/api/admin/billing/${encodeURIComponent(invoice.id)}/invoice.pdf`}
                            download
                            className={buttonVariants({ variant: "outline", size: "sm" })}
                            aria-label={`Unduh Invoice PDF ${invoice.number}`}
                          >
                            <Download className="size-3.5" aria-hidden="true" /> PDF
                          </a>
                        ) : isOpenPending ? (
                          <Button type="button" size="sm" variant="outline" onClick={() => openPaymentModal("pay")}>
                            Bayar
                          </Button>
                        ) : (
                          <span className="text-xs text-slate-400">—</span>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        ) : (
          <div data-mobile-billing-history className="divide-y divide-slate-100">
            {groupInvoicesByDate(billing.invoices).map((group) => (
              <div key={group.dateLabel}>
                <div className="border-b border-slate-100 bg-slate-50/80 px-4 py-1.5 text-xs font-semibold text-slate-500">
                  {group.dateLabel}
                </div>
                <ul className="divide-y divide-slate-100">
                  {group.items.map((invoice) => {
                    const isOpenPending = invoice.id === open?.id;
                    const cycleLabel = billing.cycles.find((entry) => entry.code === invoice.cycle)?.label ?? invoice.cycle;
                    const badgeVariant = invoice.held
                      ? "outline"
                      : invoice.status === "paid"
                        ? "default"
                        : invoice.status === "pending"
                          ? "secondary"
                          : "outline";
                    return (
                      <li key={invoice.id} className="space-y-2.5 px-4 py-3.5">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium text-slate-950">
                              Paket {cycleLabel} · {billingChannelShort(invoice.channel)}
                            </p>
                            <p className="mt-0.5 font-mono text-xs text-slate-500">
                              {invoice.number} · {billingTimeWib(invoice.paidAt ?? invoice.createdAt)}
                            </p>
                          </div>
                          <p className="shrink-0 text-right text-sm font-semibold tabular-nums text-slate-950">
                            {billingIdr(invoice.total)}
                          </p>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <Badge variant={badgeVariant}>{invoice.held ? HELD_LABEL : STATUS_LABELS[invoice.status]}</Badge>
                          {invoice.status === "paid" ? (
                            <a
                              href={`/api/admin/billing/${encodeURIComponent(invoice.id)}/invoice.pdf`}
                              download
                              className={buttonVariants({ variant: "outline", size: "sm" })}
                              aria-label={`Unduh Invoice PDF ${invoice.number}`}
                            >
                              <Download className="size-3.5" aria-hidden="true" /> Unduh PDF
                            </a>
                          ) : isOpenPending ? (
                            <Button type="button" size="sm" variant="outline" onClick={() => openPaymentModal("pay")}>
                              Lanjutkan bayar
                            </Button>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        )}
      </DataTableShell>

      <SubscriptionPaymentDialog
        open={modalOpen}
        onOpenChange={setModalOpen}
        step={modalStep}
        onStepChange={setModalStep}
        billing={billing}
        cycle={cycle}
        onCycleChange={setCycle}
        channel={channel}
        onChannelChange={setChannel}
        busy={busy}
        onCreate={() => void create()}
        onCheck={(inv) => void check(inv)}
        openInvoice={open}
        countdown={countdown}
        paidInvoice={paidInvoice}
        onVoucherApplied={(data) => {
          // The claim committed but the summary did not come back: read it again.
          if (!data.cycles) return void load();
          setBilling((current) => ({
            ...current!,
            ...data,
            channels: current?.channels,
            channelError: current?.channelError,
          }));
        }}
      />
    </div>
  );
}
