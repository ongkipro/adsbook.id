import { useCallback, useEffect, useRef, useState } from "react";
import { CreditCard, Crown } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { RadioGroup, RadioGroupOption, RADIO_SEGMENT_TRACK } from "@/components/ui/radio-group";
import {
  billingApiCall,
  billingIdr,
  CYCLE_SHORT,
  SubscriptionPaymentDialog,
  useBillingCountdown,
  type BillingCycle,
  type BillingData,
  type BillingInvoice,
  type BillingState,
  type PaymentModalStep,
} from "./SubscriptionPaymentDialog";

export function DashboardBillingQuickSelect({
  initialState,
  subscriptionEndsAt,
  isDemo = false,
  cycles,
  vatLabel,
}: {
  initialState: BillingState;
  subscriptionEndsAt: string | null;
  isDemo?: boolean;
  cycles: BillingCycle[];
  vatLabel: string;
}) {
  const [cycle, setCycle] = useState<BillingCycle["code"]>("12m");
  const [channel, setChannel] = useState("QRIS");
  const [billing, setBilling] = useState<BillingData | null>(null);
  const [loadingBilling, setLoadingBilling] = useState(false);
  const [busy, setBusy] = useState<"create" | "check" | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalStep, setModalStep] = useState<PaymentModalStep>("select");
  const [paidInvoice, setPaidInvoice] = useState<{ id: string; number: string } | null>(null);

  const loadBilling = useCallback(async () => {
    setLoadingBilling(true);
    try {
      const payload = await billingApiCall("/api/admin/billing");
      const next = payload.data as BillingData;
      setBilling(next);
      const list = next.channels ?? [];
      if (list.length > 0) {
        setChannel((current) => (list.some((entry) => entry.code === current) ? current : list[0].code));
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Gagal memuat metode pembayaran.");
    } finally {
      setLoadingBilling(false);
    }
  }, []);

  const openModal = () => {
    setModalStep("select");
    setModalOpen(true);
    if (!billing) void loadBilling();
  };

  const openInvoice =
    billing?.invoices.find((invoice) => invoice.status === "pending" && Date.parse(invoice.expiresAt) > Date.now()) ??
    null;
  const openId = openInvoice?.id ?? null;
  const isReadOnly = Boolean(billing?.readOnly || billing?.demo || isDemo);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const countdown = useBillingCountdown(openInvoice?.expiresAt ?? null);

  useEffect(() => {
    if (!modalOpen || modalStep !== "pay" || !openId || isReadOnly) return;
    let cancelled = false;
    let inFlight = false;
    let ticks = 0;
    const interval = window.setInterval(async () => {
      if (cancelled || inFlight || busyRef.current !== null || document.visibilityState !== "visible") return;
      if (ticks >= 40) {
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
          if (openInvoice) setPaidInvoice({ id: openInvoice.id, number: openInvoice.number });
          setModalStep("paid");
          toast.success(payload.message);
          window.clearInterval(interval);
        } else if (payload.data.outcome === "unproven") {
          window.clearInterval(interval);
        }
      } catch {
        // Silent background check; manual button remains available.
      } finally {
        inFlight = false;
      }
    }, 15_000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [modalOpen, modalStep, openId, openInvoice, isReadOnly]);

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

  const effectiveState = billing?.state ?? (isDemo ? "subscribed" : initialState);
  const chosenCycle = (billing?.cycles ?? cycles).find((entry) => entry.code === cycle) ?? cycles[0];
  const needsAction = effectiveState !== "subscribed";

  const statusLabel =
    effectiveState === "subscribed"
      ? "Pro Aktif"
      : effectiveState === "grace"
        ? "Masa tenggang"
        : effectiveState === "expired"
          ? "Berakhir"
          : "Mode Preview";

  const shortEnd = subscriptionEndsAt
    ? new Intl.DateTimeFormat("id-ID", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Jakarta" }).format(
        new Date(subscriptionEndsAt),
      )
    : null;

  return (
    <>
      <section
        id="dashboardBillingQuickSelect"
        aria-label="Pilih paket langganan cepat"
        className={`flex flex-col gap-3 rounded-xl border px-4 py-3 lg:flex-row lg:items-center lg:justify-between ${
          needsAction ? "border-blue-200 bg-blue-50/40" : "border-slate-200 bg-white"
        }`}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className={`grid size-8 shrink-0 place-items-center rounded-lg ${
              needsAction ? "bg-blue-600/10 text-blue-700" : "bg-slate-100 text-slate-600"
            }`}
            aria-hidden="true"
          >
            <Crown className="size-4" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-sm font-semibold text-slate-950">Langganan</span>
              <Badge variant={effectiveState === "subscribed" ? "default" : effectiveState === "preview" ? "secondary" : "destructive"}>
                {statusLabel}
              </Badge>
            </div>
            <p className="truncate text-xs text-slate-600">
              {effectiveState === "subscribed"
                ? shortEnd
                  ? `Aktif s.d. ${shortEnd} · pilih durasi untuk perpanjang`
                  : "Pilih durasi paket untuk perpanjang lewat popup"
                : "Pilih durasi paket lalu bayar QRIS / VA langsung via popup"}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="w-full sm:w-auto sm:min-w-[248px]">
            <RadioGroup
              value={cycle}
              onValueChange={(value) => setCycle(value as BillingCycle["code"])}
              aria-label="Durasi langganan"
              className={RADIO_SEGMENT_TRACK}
            >
              {cycles.map((entry) => (
                <RadioGroupOption key={entry.code} value={entry.code} variant="segment">
                  {CYCLE_SHORT[entry.code]}
                </RadioGroupOption>
              ))}
            </RadioGroup>
          </div>

          <div className="flex flex-1 items-center justify-between gap-3 sm:flex-none">
            {chosenCycle && (
              <div className="text-left sm:text-right">
                <p className="text-sm font-semibold tabular-nums text-slate-950">{billingIdr(chosenCycle.total)}</p>
                <p className="text-xs text-slate-500">termasuk {vatLabel}</p>
              </div>
            )}
            <Button type="button" onClick={openModal} className="shrink-0">
              <CreditCard className="size-4" aria-hidden="true" />
              {needsAction ? "Bayar paket" : "Perpanjang"}
            </Button>
            <a
              href="/admin/billing"
              className="hidden text-xs font-medium text-slate-500 underline-offset-4 hover:text-slate-900 hover:underline sm:inline"
            >
              Riwayat
            </a>
          </div>
        </div>
      </section>

      <SubscriptionPaymentDialog
        open={modalOpen}
        onOpenChange={setModalOpen}
        step={modalStep}
        onStepChange={setModalStep}
        billing={billing}
        loading={loadingBilling}
        cycle={cycle}
        onCycleChange={setCycle}
        channel={channel}
        onChannelChange={setChannel}
        busy={busy}
        onCreate={() => void create()}
        onCheck={(inv) => void check(inv)}
        openInvoice={openInvoice}
        countdown={countdown}
        paidInvoice={paidInvoice}
      />
    </>
  );
}
