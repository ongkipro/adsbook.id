import * as React from "react";
import { toast } from "sonner";
import { Power, TicketPercent } from "lucide-react";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { RadioGroup, RadioGroupOption, RADIO_SEGMENT_TRACK } from "../ui/radio-group";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { useConfirm } from "../admin/useConfirm";

export type VoucherListItem = {
  id: string;
  code: string;
  kind: "percent" | "fixed_idr";
  value: number;
  cycles: string | null;
  max_redemptions: number;
  claim_until: string | null;
  note: string | null;
  created_by: string;
  disabled_at: string | null;
  held: number;
  used: number;
  slugs: string[];
};

const CYCLES = [
  { code: "1m", label: "1 Bulan" },
  { code: "3m", label: "3 Bulan" },
  { code: "6m", label: "6 Bulan" },
  { code: "12m", label: "1 Tahun" },
] as const;

const idr = (value: number) => `Rp${new Intl.NumberFormat("id-ID").format(value)}`;
const wib = (iso: string | null) =>
  iso ? `${new Intl.DateTimeFormat("id-ID", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Jakarta" }).format(new Date(iso))} WIB` : "Tanpa batas";
const cycleNames = (cycles: string | null) =>
  cycles ? cycles.split(",").map((code) => CYCLES.find((cycle) => cycle.code === code)?.label ?? code).join(", ") : "Semua paket";

async function post(url: string, body: unknown) {
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  const payload = (await response?.json().catch(() => ({}))) as { success?: boolean; message?: string; error?: string } | undefined;
  return payload ?? { success: false, error: "Koneksi terputus. Coba lagi." };
}

/**
 * BILL-8 (T-72): signup vouchers on the platform Tagihan screen. Everyone in
 * the console sees the list with usage and the stores that claimed each code;
 * only a platform_owner gets the create form and the disable action (the API
 * refuses anyone else with 403).
 */
export function VoucherManager({ vouchers, canManage }: { vouchers: VoucherListItem[]; canManage: boolean }) {
  const [kind, setKind] = React.useState<"percent" | "fixed_idr">("percent");
  const [cycles, setCycles] = React.useState<string[]>([]);
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState("");
  const { confirm, dialog } = useConfirm();

  const create = async (event: React.SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const values = Object.fromEntries(new FormData(form));
    setPending(true);
    setError("");
    const payload = await post("/api/platform/vouchers", {
      code: values.code,
      kind,
      value: Number(values.value),
      cycles: cycles.length ? cycles : null,
      maxRedemptions: Number(values.maxRedemptions),
      claimUntil: values.claimUntil || null,
      note: values.note,
    });
    setPending(false);
    if (!payload.success) return void setError(payload.error ?? "Voucher belum bisa dibuat.");
    toast.success(payload.message ?? "Voucher dibuat.");
    window.setTimeout(() => window.location.reload(), 600);
  };

  const disable = async (voucher: VoucherListItem) => {
    if (!(await confirm({ title: `Nonaktifkan ${voucher.code}?`, description: "Kode tidak bisa dipakai untuk pendaftaran baru. Toko yang sudah memakainya tetap mendapat diskon sampai 30 hari setelah daftar.", confirmLabel: "Nonaktifkan" }))) return;
    const payload = await post(`/api/platform/vouchers/${encodeURIComponent(voucher.id)}`, { op: "disable" });
    if (!payload.success) return void toast.error(payload.error ?? "Gagal menonaktifkan.");
    toast.success(payload.message ?? "Voucher dinonaktifkan.");
    window.setTimeout(() => window.location.reload(), 600);
  };

  return (
    <div className="space-y-3">
      {canManage && (
        <form id="voucherCreate" onSubmit={create} className="grid gap-4 rounded-xl border border-slate-200 bg-white p-4 md:grid-cols-2 xl:grid-cols-4">
          <div className="grid gap-1.5">
            <label htmlFor="voucherCode" className="text-xs font-medium text-slate-600">Kode</label>
            <Input id="voucherCode" name="code" required minLength={4} maxLength={32} pattern="[A-Za-z0-9\-]{4,32}" autoComplete="off" spellCheck={false} placeholder="LAUNCH50" className="font-mono uppercase" />
          </div>
          <div className="grid gap-1.5">
            <span id="voucherKindLabel" className="text-xs font-medium text-slate-600">Jenis diskon</span>
            <RadioGroup aria-labelledby="voucherKindLabel" value={kind} onValueChange={(next) => setKind(next as "percent" | "fixed_idr")} className={RADIO_SEGMENT_TRACK}>
              <RadioGroupOption value="percent" variant="segment">Persen</RadioGroupOption>
              <RadioGroupOption value="fixed_idr" variant="segment">Rupiah</RadioGroupOption>
            </RadioGroup>
          </div>
          <div className="grid gap-1.5">
            <label htmlFor="voucherValue" className="text-xs font-medium text-slate-600">{kind === "percent" ? "Diskon (1–90%)" : "Potongan (kelipatan Rp100)"}</label>
            <Input
              id="voucherValue"
              name="value"
              type="number"
              inputMode="numeric"
              required
              min={kind === "percent" ? 1 : 100}
              max={kind === "percent" ? 90 : undefined}
              step={kind === "percent" ? 1 : 100}
              key={kind}
            />
          </div>
          <div className="grid gap-1.5">
            <label htmlFor="voucherMax" className="text-xs font-medium text-slate-600">Kuota toko</label>
            <Input id="voucherMax" name="maxRedemptions" type="number" inputMode="numeric" required min={1} step={1} defaultValue={10} />
          </div>
          <fieldset className="grid gap-1.5 md:col-span-2">
            <legend className="mb-1.5 text-xs font-medium text-slate-600">Paket yang berlaku (kosong = semua)</legend>
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {CYCLES.map((cycle) => (
                <label key={cycle.code} className="inline-flex items-center gap-2 text-sm text-slate-800">
                  <Checkbox
                    checked={cycles.includes(cycle.code)}
                    onCheckedChange={(checked) => setCycles((current) => (checked ? [...current, cycle.code] : current.filter((code) => code !== cycle.code)))}
                  />
                  {cycle.label}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="grid gap-1.5">
            <label htmlFor="voucherUntil" className="text-xs font-medium text-slate-600">Batas klaim (WIB, opsional)</label>
            <Input id="voucherUntil" name="claimUntil" type="datetime-local" />
          </div>
          <div className="grid gap-1.5">
            <label htmlFor="voucherNote" className="text-xs font-medium text-slate-600">Catatan (opsional)</label>
            <Input id="voucherNote" name="note" maxLength={200} autoComplete="off" />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 md:col-span-2 xl:col-span-4">
            <p className="text-xs leading-5 text-slate-500">Diskon berlaku untuk satu tagihan langganan yang dibuat dalam 30 hari setelah toko daftar. Harga setelah diskon minimal Rp10.000. Diskon tidak bisa diubah: nonaktifkan lalu buat kode baru.</p>
            <Button type="submit" disabled={pending}>
              <TicketPercent aria-hidden="true" /> {pending ? "Membuat…" : "Buat voucher"}
            </Button>
          </div>
          {error && <p role="alert" className="text-sm text-rose-700 md:col-span-2 xl:col-span-4">{error}</p>}
        </form>
      )}
      {vouchers.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-600 shadow-sm">Belum ada voucher.</div>
      ) : (
        <div className="overflow-x-auto overflow-y-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
          <Table id="voucherTable">
            <TableHeader className="bg-slate-50">
              <TableRow>
                <TableHead className="px-4 text-xs text-slate-500">Kode</TableHead>
                <TableHead className="px-4 text-xs text-slate-500">Diskon</TableHead>
                <TableHead className="px-4 text-xs text-slate-500">Paket</TableHead>
                <TableHead className="px-4 text-right text-xs text-slate-500">Dipakai / kuota</TableHead>
                <TableHead className="px-4 text-xs text-slate-500">Batas klaim</TableHead>
                <TableHead className="px-4 text-xs text-slate-500">Toko</TableHead>
                <TableHead className="px-4 text-xs text-slate-500">Status</TableHead>
                {canManage && <TableHead className="px-4"><span className="sr-only">Aksi</span></TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {vouchers.map((voucher) => (
                <TableRow key={voucher.id}>
                  <TableCell className="px-4 font-mono text-xs font-medium text-slate-900">
                    {voucher.code}
                    {voucher.note && <span className="block font-sans text-xs font-normal text-slate-500">{voucher.note}</span>}
                  </TableCell>
                  <TableCell className="px-4 tabular-nums">{voucher.kind === "percent" ? `${voucher.value}%` : idr(voucher.value)}</TableCell>
                  <TableCell className="px-4">{cycleNames(voucher.cycles)}</TableCell>
                  <TableCell className="px-4 text-right tabular-nums">
                    {voucher.held} / {voucher.max_redemptions}
                    <span className="block text-xs text-slate-500">{voucher.used} lunas</span>
                  </TableCell>
                  <TableCell className="px-4 text-slate-700">{wib(voucher.claim_until)}</TableCell>
                  <TableCell className="max-w-64 px-4 text-xs text-slate-700">{voucher.slugs.length ? voucher.slugs.join(", ") : "—"}</TableCell>
                  <TableCell className="px-4">{voucher.disabled_at ? <Badge variant="outline">Nonaktif</Badge> : <Badge variant="secondary">Aktif</Badge>}</TableCell>
                  {canManage && (
                    <TableCell className="px-4 text-right">
                      {!voucher.disabled_at && (
                        <Button type="button" variant="outline" size="icon" onClick={() => void disable(voucher)} aria-label={`Nonaktifkan ${voucher.code}`} title="Nonaktifkan">
                          <Power aria-hidden="true" />
                        </Button>
                      )}
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {dialog}
    </div>
  );
}
