import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, CheckCircle2, Copy, CreditCard, Download, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupOption, RADIO_SEGMENT_TRACK } from "@/components/ui/radio-group";
import { Skeleton } from "@/components/ui/skeleton";

export type BillingState = "preview" | "subscribed" | "grace" | "expired";
export type BillingCycle = {
  code: "1m" | "3m" | "6m" | "12m";
  days: number;
  amount: number;
  vat: number;
  total: number;
  label: string;
  /** BILL-8: the list price when an open voucher discounts this cycle. */
  listAmount?: number | null;
};
export type BillingChannel = { code: string; name: string; fee: number; feeType: string };
export type BillingInvoice = {
  id: string;
  number: string;
  cycle: BillingCycle["code"];
  days: number;
  amount: number;
  vat: number;
  adminFee: number;
  total: number;
  channel: string;
  qr: string | null;
  virtualAccount: string | null;
  paymentUrl: string | null;
  status: "pending" | "paid" | "expired" | "cancelled";
  /** BILL-8: paid, but its voucher went to another invoice, so no days were added. */
  held?: boolean;
  /** BILL-8: the cycle price and the voucher discount; null on an undiscounted invoice. */
  listAmount?: number | null;
  discount?: number | null;
  expiresAt: string;
  paidAt: string | null;
  createdAt: string;
};
export type BillingData = {
  state: BillingState;
  subscriptionEndsAt: string | null;
  graceEndsAt: string | null;
  configured: boolean;
  cycles: BillingCycle[];
  vatLabel: string;
  invoices: BillingInvoice[];
  /** BILL-8: the store's open voucher (claimed at signup or in this dialog). */
  voucher?: { code: string; kind: "percent" | "fixed_idr"; value: number; openUntil: string } | null;
  channels?: BillingChannel[];
  channelError?: string | null;
  demo?: boolean;
  readOnly?: boolean;
};

export type PaymentModalStep = "select" | "pay" | "paid";

export const billingIdr = (value: number) => `Rp${new Intl.NumberFormat("id-ID").format(value)}`;
export const billingWhen = (iso: string | null) =>
  iso
    ? `${new Intl.DateTimeFormat("id-ID", {
        dateStyle: "long",
        timeStyle: "short",
        timeZone: "Asia/Jakarta",
      }).format(new Date(iso))} WIB`
    : "";
export const billingShortDate = (iso: string | null) =>
  iso
    ? new Intl.DateTimeFormat("id-ID", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "Asia/Jakarta",
      }).format(new Date(iso))
    : "";

export const CHANNEL_NAMES: Record<string, string> = {
  QRIS: "QRIS (semua e-wallet & m-banking)",
  VABCA: "Virtual Account BCA",
  VAMANDIRI: "Virtual Account Mandiri",
  VABNI: "Virtual Account BNI",
  VABRI: "Virtual Account BRI",
  VAPERMATA: "Virtual Account Permata",
};
export const billingChannelName = (channel: { code: string; name?: string }) =>
  CHANNEL_NAMES[channel.code] || channel.name || channel.code;

const CHANNEL_SHORT: Record<string, string> = {
  QRIS: "QRIS",
  VABCA: "VA BCA",
  VAMANDIRI: "VA Mandiri",
  VABNI: "VA BNI",
  VABRI: "VA BRI",
  VAPERMATA: "VA Permata",
};
export const billingChannelShort = (code: string) => CHANNEL_SHORT[code] || code;

export const CYCLE_SHORT: Record<BillingCycle["code"], string> = {
  "1m": "1 Bln",
  "3m": "3 Bln",
  "6m": "6 Bln",
  "12m": "1 Thn",
};

export async function billingApiCall(url: string, init?: RequestInit) {
  const response = await fetch(url, {
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    ...init,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.success) throw new Error(payload.error || "Permintaan gagal.");
  return payload;
}

export function useBillingCountdown(until: string | null) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!until) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [until]);
  if (!until) return "";
  const left = Math.max(0, Date.parse(until) - now);
  const hours = Math.floor(left / 3_600_000);
  const minutes = Math.floor((left % 3_600_000) / 60_000);
  const seconds = Math.floor((left % 60_000) / 1000);
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function QrImage({ payload }: { payload: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let live = true;
    void import("qrcode").then(({ default: QRCode }) => {
      if (live && canvas.current) void QRCode.toCanvas(canvas.current, payload, { width: 220, margin: 1 });
    });
    return () => {
      live = false;
    };
  }, [payload]);
  return (
    <canvas
      ref={canvas}
      aria-label="Kode QRIS untuk pembayaran langganan"
      role="img"
      className="mx-auto rounded-lg border border-slate-200 bg-white p-1"
    />
  );
}

/**
 * Shared 3-step subscription payment popup modal (select -> QRIS/VA pay -> paid + PDF download).
 * Used on both /admin/billing and the Dashboard quick-select bar.
 */
export function SubscriptionPaymentDialog({
  open,
  onOpenChange,
  step,
  onStepChange,
  billing,
  loading,
  cycle,
  onCycleChange,
  channel,
  onChannelChange,
  busy,
  onCreate,
  onCheck,
  openInvoice,
  countdown,
  paidInvoice,
  onVoucherApplied,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  step: PaymentModalStep;
  onStepChange: (step: PaymentModalStep) => void;
  billing: BillingData | null;
  loading?: boolean;
  cycle: BillingCycle["code"];
  onCycleChange: (cycle: BillingCycle["code"]) => void;
  channel: string;
  onChannelChange: (channel: string) => void;
  busy: "create" | "check" | null;
  onCreate: () => void;
  onCheck: (invoice: BillingInvoice) => void;
  openInvoice: BillingInvoice | null;
  countdown: string;
  paidInvoice: { id: string; number: string } | null;
  /** BILL-8 claim at payment: shows the `Kode voucher` field; receives the refreshed billing data. */
  onVoucherApplied?: (data: Partial<BillingData>) => void;
}) {
  const [voucherCode, setVoucherCode] = useState("");
  const [voucherError, setVoucherError] = useState("");
  const [applying, setApplying] = useState(false);
  const appliedBanner = useRef<HTMLDivElement>(null);
  const focusApplied = useRef(false);
  useEffect(() => {
    if (open) return;
    setVoucherCode("");
    setVoucherError("");
  }, [open]);
  const applyVoucher = async (event: FormEvent) => {
    event.preventDefault();
    if (!onVoucherApplied || applying || !voucherCode.trim()) return;
    setApplying(true);
    setVoucherError("");
    try {
      const payload = await billingApiCall("/api/admin/billing/voucher", {
        method: "POST",
        body: JSON.stringify({ code: voucherCode }),
      });
      focusApplied.current = true;
      onVoucherApplied(payload.data);
      setVoucherCode("");
      toast.success(payload.message);
    } catch (error) {
      setVoucherError(error instanceof Error ? error.message : "Kode voucher tidak bisa dipakai.");
    } finally {
      setApplying(false);
    }
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`Nomor VA disalin: ${text}`);
    } catch {
      toast.error("Tidak bisa menyalin otomatis. Salin manual dari teks di atas.");
    }
  };

  const channels = billing?.channels ?? [];
  const chosenCycle = billing?.cycles.find((entry) => entry.code === cycle) ?? null;
  const activeStep: PaymentModalStep = step === "pay" && !openInvoice ? "select" : step;
  const voucher = billing?.voucher ?? null;
  const renewal = billing?.state === "subscribed" || billing?.state === "grace";
  // The form that held focus unmounts on apply: hand focus to the banner that replaces it.
  useEffect(() => {
    if (!voucher || !focusApplied.current) return;
    focusApplied.current = false;
    appliedBanner.current?.focus();
  }, [voucher]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="inset-x-0 top-auto bottom-0 mx-0 my-0 max-h-[90dvh] max-w-none rounded-t-2xl rounded-b-none sm:inset-0 sm:m-auto sm:max-h-[calc(100dvh-2rem)] sm:max-w-lg sm:rounded-xl">
        <div
          className="mx-auto -mt-1 mb-0.5 h-1 w-10 rounded-full bg-slate-200 sm:hidden"
          aria-hidden="true"
        />
        {loading || !billing ? (
          <div className="space-y-3 py-2" role="status" aria-busy="true" aria-label="Memuat metode pembayaran">
            <Skeleton className="h-6 w-48" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-28 w-full" />
          </div>
        ) : (
          <>
            {activeStep === "select" && (
              <>
                <DialogHeader>
                  <DialogTitle>Pembayaran langganan</DialogTitle>
                  <DialogDescription>
                    Pilih durasi paket dan metode pembayaran. Tagihan langsung aktif begitu pembayaran terkonfirmasi.
                  </DialogDescription>
                </DialogHeader>

                <RadioGroup
                  value={cycle}
                  onValueChange={(value) => onCycleChange(value as BillingCycle["code"])}
                  aria-label="Durasi paket"
                  className={RADIO_SEGMENT_TRACK}
                >
                  {billing.cycles.map((entry) => (
                    <RadioGroupOption key={entry.code} value={entry.code} variant="segment">
                      {CYCLE_SHORT[entry.code]}
                    </RadioGroupOption>
                  ))}
                </RadioGroup>

                <fieldset className="space-y-2">
                  <legend className="text-xs font-semibold uppercase tracking-[0.04em] text-slate-500">
                    Metode pembayaran
                  </legend>
                  {billing.readOnly ? (
                    <p className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-600">
                      Mode pantau (read-only): metode pembayaran langsung dan pembuatan tagihan dinonaktifkan.
                    </p>
                  ) : !billing.configured && !billing.demo ? (
                    <p className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-600">
                      Pembayaran langganan belum tersedia. Hubungi admin adsbook.id untuk aktivasi.
                    </p>
                  ) : billing.channelError ? (
                    <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
                      {billing.channelError}
                    </p>
                  ) : (
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 sm:gap-2">
                      {channels.map((entry) => (
                        <label
                          key={entry.code}
                          className={`flex min-h-10 cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-1.5 text-sm transition-colors focus-within:ring-2 focus-within:ring-blue-600 sm:min-h-11 sm:py-2 ${
                            entry.code === channel
                              ? "border-blue-600 bg-blue-50/70"
                              : "border-slate-200 hover:border-slate-300"
                          }`}
                        >
                          <input
                            type="radio"
                            name="modal_channel"
                            value={entry.code}
                            checked={entry.code === channel}
                            onChange={() => onChannelChange(entry.code)}
                            className="size-4 accent-blue-600"
                          />
                          <span className="leading-snug text-slate-950">{billingChannelName(entry)}</span>
                        </label>
                      ))}
                    </div>
                  )}
                </fieldset>

                {voucher ? (
                  <div
                    id="voucherApplied"
                    ref={appliedBanner}
                    tabIndex={-1}
                    role="status"
                    className="rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-sm text-emerald-950 outline-none focus:ring-2 focus:ring-emerald-600"
                  >
                    <p className="font-medium">
                      Voucher <span className="font-mono">{voucher.code}</span> dipakai ·{" "}
                      {voucher.kind === "percent" ? `diskon ${voucher.value}%` : `potongan ${billingIdr(voucher.value)}`}
                    </p>
                    <p className="mt-0.5 text-xs text-emerald-900">
                      Berlaku untuk {renewal ? "tagihan perpanjangan" : "tagihan"} berikutnya yang dibuat sebelum{" "}
                      {billingWhen(voucher.openUntil)}.
                    </p>
                  </div>
                ) : onVoucherApplied && !billing.readOnly && !billing.demo ? (
                  <form className="space-y-1.5" onSubmit={(event) => void applyVoucher(event)} noValidate>
                    <label htmlFor="voucherCode" className="text-xs font-semibold uppercase tracking-[0.04em] text-slate-500">
                      Kode voucher
                    </label>
                    <div className="flex gap-2">
                      <Input
                        id="voucherCode"
                        name="voucherCode"
                        value={voucherCode}
                        onChange={(event) => {
                          setVoucherCode(event.target.value);
                          setVoucherError("");
                        }}
                        maxLength={32}
                        autoComplete="off"
                        autoCapitalize="characters"
                        spellCheck={false}
                        placeholder="Contoh: LAUNCH50"
                        aria-invalid={voucherError ? true : undefined}
                        aria-describedby={voucherError ? "voucherCodeError" : undefined}
                      />
                      <Button type="submit" variant="outline" disabled={applying || !voucherCode.trim()}>
                        {applying ? "Memeriksa…" : "Pakai"}
                      </Button>
                    </div>
                    {voucherError && (
                      <p id="voucherCodeError" role="alert" className="text-xs text-rose-700">
                        {voucherError}
                      </p>
                    )}
                  </form>
                ) : null}

                {chosenCycle && (
                  <dl
                    id="billingSummary"
                    className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1.5 rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 text-sm"
                  >
                    {chosenCycle.listAmount && voucher ? (
                      <>
                        <dt className="text-slate-600">
                          Harga paket {chosenCycle.label} ({chosenCycle.days} hari)
                        </dt>
                        <dd className="text-right tabular-nums text-slate-950">{billingIdr(chosenCycle.listAmount)}</dd>
                        <dt className="text-slate-600">Diskon voucher ({voucher.code})</dt>
                        <dd className="text-right tabular-nums text-emerald-700">
                          −{billingIdr(chosenCycle.listAmount - chosenCycle.amount)}
                        </dd>
                      </>
                    ) : (
                      <>
                        <dt className="text-slate-600">
                          Paket {chosenCycle.label} ({chosenCycle.days} hari)
                        </dt>
                        <dd className="text-right tabular-nums text-slate-950">{billingIdr(chosenCycle.amount)}</dd>
                      </>
                    )}
                    <dt className="text-slate-600">{billing.vatLabel}</dt>
                    <dd className="text-right tabular-nums text-slate-950">{billingIdr(chosenCycle.vat)}</dd>
                    <dt className="text-slate-600">Biaya layanan pembayaran</dt>
                    <dd className="text-right tabular-nums text-emerald-700">Rp0 (ditanggung adsbook.id)</dd>
                    <dt className="border-t border-slate-200 pt-2 font-semibold text-slate-950">Total dibayar</dt>
                    <dd className="border-t border-slate-200 pt-2 text-right font-semibold tabular-nums text-slate-950">
                      {billingIdr(chosenCycle.total)}
                    </dd>
                  </dl>
                )}

                {chosenCycle && voucher && !chosenCycle.listAmount && (
                  <p className="text-xs text-slate-600">
                    Voucher {voucher.code} tidak berlaku untuk paket {chosenCycle.label}; paket ini dibayar dengan harga
                    normal.
                  </p>
                )}
                {billing.demo && (
                  <p className="text-xs text-slate-500">
                    Toko contoh: pembuatan tagihan dan pembayaran tidak aktif di mode demo.
                  </p>
                )}
                {openInvoice && !billing.demo && (
                  <p className="text-xs text-slate-500">
                    Membuat tagihan baru menggantikan tagihan {openInvoice.number} yang sedang menunggu.
                  </p>
                )}

                <DialogFooter className="rounded-b-none pb-[calc(1rem+env(safe-area-inset-bottom))] sm:rounded-b-xl sm:pb-4">
                  <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                    Batal
                  </Button>
                  <Button
                    type="button"
                    onClick={onCreate}
                    disabled={
                      busy !== null ||
                      Boolean(billing.demo) ||
                      Boolean(billing.readOnly) ||
                      !billing.configured ||
                      !channels.some((entry) => entry.code === channel)
                    }
                  >
                    <CreditCard className="size-4" aria-hidden="true" />
                    {busy === "create"
                      ? "Membuat tagihan…"
                      : `Bayar ${chosenCycle ? billingIdr(chosenCycle.total) : ""}`}
                  </Button>
                </DialogFooter>
              </>
            )}

            {activeStep === "pay" && openInvoice && (
              <>
                <DialogHeader>
                  <DialogTitle id="openInvoiceTitle">Selesaikan pembayaran</DialogTitle>
                  <DialogDescription>
                    {openInvoice.number} ·{" "}
                    {billing.cycles.find((entry) => entry.code === openInvoice.cycle)?.label} ·{" "}
                    {billingChannelName({ code: openInvoice.channel })}
                  </DialogDescription>
                </DialogHeader>

                <div className="space-y-4">
                  {openInvoice.qr && (
                    <div className="flex flex-col items-center gap-2 rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                      <QrImage payload={openInvoice.qr} />
                      <p className="text-xs text-slate-600">Scan QRIS menggunakan m-banking atau e-wallet Anda.</p>
                    </div>
                  )}

                  {openInvoice.virtualAccount && (
                    <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                      <p className="text-xs font-medium text-slate-600">Nomor Virtual Account</p>
                      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                        <p className="font-mono text-lg font-semibold tracking-wide text-slate-950">
                          {openInvoice.virtualAccount}
                        </p>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => void copy(openInvoice.virtualAccount!)}
                          aria-label={`Salin nomor VA ${openInvoice.virtualAccount}`}
                        >
                          <Copy className="size-3.5" aria-hidden="true" /> Salin VA
                        </Button>
                      </div>
                    </div>
                  )}

                  {openInvoice.paymentUrl && !openInvoice.qr && !openInvoice.virtualAccount && (
                    <a
                      className={buttonVariants({ className: "w-full" })}
                      href={openInvoice.paymentUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Buka halaman pembayaran
                    </a>
                  )}

                  <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 rounded-lg border border-slate-200 p-3 text-sm">
                    {openInvoice.listAmount ? (
                      <>
                        <dt className="text-slate-600">Harga paket</dt>
                        <dd className="text-right font-medium tabular-nums text-slate-950">
                          {billingIdr(openInvoice.listAmount)}
                        </dd>
                        <dt className="text-slate-600">Diskon voucher{voucher ? ` (${voucher.code})` : ""}</dt>
                        <dd className="text-right font-medium tabular-nums text-emerald-700">
                          −{billingIdr(openInvoice.discount ?? openInvoice.listAmount - openInvoice.amount)}
                        </dd>
                      </>
                    ) : (
                      <>
                        <dt className="text-slate-600">Paket</dt>
                        <dd className="text-right font-medium tabular-nums text-slate-950">
                          {billingIdr(openInvoice.amount)}
                        </dd>
                      </>
                    )}
                    {openInvoice.vat > 0 && (
                      <>
                        <dt className="text-slate-600">{billing.vatLabel}</dt>
                        <dd className="text-right font-medium tabular-nums text-slate-950">
                          {billingIdr(openInvoice.vat)}
                        </dd>
                      </>
                    )}
                    {openInvoice.adminFee > 0 && (
                      <>
                        <dt className="text-slate-600">Biaya layanan pembayaran</dt>
                        <dd className="text-right font-medium tabular-nums text-slate-950">
                          {billingIdr(openInvoice.adminFee)}
                        </dd>
                      </>
                    )}
                    {openInvoice.total < openInvoice.amount + openInvoice.vat && (
                      <>
                        <dt className="text-slate-600">Pembulatan</dt>
                        <dd className="text-right font-medium tabular-nums text-slate-950">
                          −{billingIdr(openInvoice.amount + openInvoice.vat - openInvoice.total)}
                        </dd>
                      </>
                    )}
                    <dt className="border-t border-slate-100 pt-1.5 font-semibold text-slate-950">Total dibayar</dt>
                    <dd
                      className="border-t border-slate-100 pt-1.5 text-right font-semibold tabular-nums text-slate-950"
                      data-invoice-total
                    >
                      {billingIdr(openInvoice.total)}
                    </dd>
                  </dl>

                  <p className="text-xs text-slate-600" aria-live="polite">
                    Bayar sebelum <span className="font-medium text-slate-950">{billingWhen(openInvoice.expiresAt)}</span>{" "}
                    · sisa waktu <span className="font-mono font-medium text-slate-950">{countdown}</span>
                  </p>
                  <p className="text-xs text-slate-500">
                    Status dicek otomatis setiap 15 detik selama popup ini terbuka. Langganan aktif begitu pembayaran
                    terkonfirmasi.
                  </p>
                </div>

                <DialogFooter className="rounded-b-none pb-[calc(1rem+env(safe-area-inset-bottom))] sm:justify-between sm:rounded-b-xl sm:pb-4">
                  <Button type="button" variant="ghost" onClick={() => onStepChange("select")}>
                    <ArrowLeft className="size-3.5" aria-hidden="true" /> Ganti metode
                  </Button>
                  <Button
                    type="button"
                    onClick={() => onCheck(openInvoice)}
                    disabled={busy !== null || Boolean(billing.readOnly)}
                  >
                    <RefreshCw className={`size-3.5 ${busy === "check" ? "animate-spin" : ""}`} aria-hidden="true" />
                    {busy === "check" ? "Mengecek…" : "Cek Status Pembayaran"}
                  </Button>
                </DialogFooter>
              </>
            )}

            {activeStep === "paid" && (
              <>
                <div className="flex flex-col items-center gap-3 py-4 text-center">
                  <span className="grid size-12 place-items-center rounded-full bg-emerald-100 text-emerald-700">
                    <CheckCircle2 className="size-6" aria-hidden="true" />
                  </span>
                  <DialogHeader className="items-center text-center">
                    <DialogTitle>Pembayaran diterima</DialogTitle>
                    <DialogDescription>
                      Langganan Pro aktif
                      {billing.subscriptionEndsAt ? ` sampai ${billingWhen(billing.subscriptionEndsAt)}` : ""}.
                      {paidInvoice ? ` Nomor invoice: ${paidInvoice.number}.` : ""}
                    </DialogDescription>
                  </DialogHeader>
                </div>
                <DialogFooter className="rounded-b-none pb-[calc(1rem+env(safe-area-inset-bottom))] sm:rounded-b-xl sm:pb-4">
                  {paidInvoice && (
                    <a
                      href={`/api/admin/billing/${encodeURIComponent(paidInvoice.id)}/invoice.pdf`}
                      download
                      className={buttonVariants({ variant: "outline" })}
                    >
                      <Download className="size-4" aria-hidden="true" /> Unduh Invoice PDF
                    </a>
                  )}
                  <Button type="button" onClick={() => onOpenChange(false)}>
                    Selesai
                  </Button>
                </DialogFooter>
              </>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
