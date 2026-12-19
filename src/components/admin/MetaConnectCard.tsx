import * as React from "react";
import { CircleCheck, Plug, TriangleAlert } from "lucide-react";

import type { MetaConnection } from "../../platform/meta-connect.ts";
import { Button } from "../ui/button";
import { useConfirm } from "./useConfirm";

const FAILED = "Permintaan gagal. Coba lagi.";

async function call(method: "POST" | "DELETE") {
  const response = await fetch("/api/admin/ads/meta-connect", { method, headers: { "Content-Type": "application/json" }, body: "{}" });
  const payload = (await response.json().catch(() => ({}))) as { success?: boolean; error?: string; data?: { url?: string } };
  if (!response.ok || !payload.success) throw new Error(payload.error || FAILED);
  return payload;
}

function describe(connection: MetaConnection | null, failedEvents: number) {
  if (connection?.authFailedAt) {
    const next = connection.source === "login" ? "Hubungkan ulang" : "Ganti token";
    return `Meta menolak token toko ini, jadi event server berhenti terkirim. ${next}, lalu kirim ulang ${failedEvents ? `${failedEvents} ` : ""}event gagal di bawah.`;
  }
  if (connection?.source !== "login") return "Masuk dengan akun Meta, lalu pilih Pixel. Token diisi otomatis.";
  const since = connection.connectedAt
    ? ` sejak ${new Date(connection.connectedAt).toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Jakarta" })}`
    : "";
  return `Terhubung lewat login Meta${since}.${connection.datasetName ? ` Nama Pixel: ${connection.datasetName}.` : ""}`;
}

/** PR-49, PR-52, PR-53: connect Meta by login, see a refused token, connect again or disconnect. */
export default function MetaConnectCard({ offered, initial, failedEvents }: { offered: boolean; initial: MetaConnection | null; failedEvents: number }) {
  const { confirm, dialog } = useConfirm();
  // Busy until hydrated: a click on the server-rendered button would be lost.
  const [busy, setBusy] = React.useState(true);
  const [error, setError] = React.useState("");
  const connected = initial?.source === "login";
  const broken = Boolean(initial?.authFailedAt);

  // Back from the platform page through the browser's cache: the buttons work again.
  React.useEffect(() => {
    const reset = () => setBusy(false);
    reset();
    window.addEventListener("pageshow", reset);
    return () => window.removeEventListener("pageshow", reset);
  }, []);

  if (!offered && !connected && !broken) return null;

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : FAILED);
      setBusy(false);
    }
  };
  const connect = () => run(async () => location.assign((await call("POST")).data!.url!));
  const disconnect = async () => {
    if (!(await confirm({ title: "Putuskan Meta dari toko ini?", description: "Pixel dan token dihapus dari toko ini, dan event berhenti terkirim ke Meta.", confirmLabel: "Putuskan" }))) return;
    await run(async () => { await call("DELETE"); location.reload(); });
  };

  // The store's connection to Meta is the first thing to see on this page: tint, icon and pill follow its state.
  const tone = broken
    ? { card: "border-rose-200 bg-rose-50", icon: "bg-rose-100 text-rose-700", pill: "bg-rose-100 text-rose-800", label: "Token ditolak", Icon: TriangleAlert }
    : connected
      ? { card: "border-emerald-200 bg-emerald-50/60", icon: "bg-emerald-100 text-emerald-700", pill: "bg-emerald-100 text-emerald-800", label: "Terhubung", Icon: CircleCheck }
      : { card: "border-sky-200 bg-sky-50/60", icon: "bg-sky-100 text-sky-700", pill: "bg-white text-slate-700 ring-1 ring-slate-200", label: "Belum terhubung", Icon: Plug };

  return (
    <section aria-labelledby="metaConnectTitle" className={`rounded-xl border p-5 text-slate-950 shadow-sm md:p-6 ${tone.card}`}>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-start gap-4">
          <span className={`grid size-11 shrink-0 place-items-center rounded-full ${tone.icon}`} aria-hidden="true">
            <tone.Icon className="size-5" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="metaConnectTitle" className="text-base font-semibold text-slate-900">Akun Meta</h2>
              <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${tone.pill}`}>{tone.label}</span>
            </div>
            <p className={`mt-1 break-words text-sm ${broken ? "text-rose-800" : "text-slate-700"}`}>{describe(initial, failedEvents)}</p>
          </div>
        </div>
        <div className="flex shrink-0 flex-col gap-2 sm:flex-row">
          {offered && <Button type="button" variant={connected && !broken ? "outline" : "default"} disabled={busy} onClick={connect}>{connected ? "Hubungkan ulang" : "Hubungkan dengan Meta"}</Button>}
          {connected && <Button type="button" variant="outline" disabled={busy} onClick={disconnect}>Putuskan</Button>}
        </div>
      </div>
      <p className="mt-3 text-sm text-rose-700 empty:hidden" role="status" aria-live="polite">{error}</p>
      {dialog}
    </section>
  );
}
