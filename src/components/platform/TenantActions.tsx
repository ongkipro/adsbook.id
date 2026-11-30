import * as React from "react";
import { toast } from "sonner";
import { CalendarPlus, ExternalLink, Eye, KeyRound, PauseCircle, PlayCircle, Trash2 } from "lucide-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { useConfirm } from "../admin/useConfirm";

type Action = "inspect" | "grant-subscription" | "suspend" | "resume" | "recover" | "purge-request";
type AnyAction = Action | "plan";
type InspectFallback = { handoff_url: string; handoff_token: string; next: string };

const INSPECT_DESTINATIONS = [
  { value: "/admin/dashboard", label: "Dashboard toko (/admin/dashboard)" },
  { value: "/admin/products", label: "Daftar produk (/admin/products)" },
  { value: "/admin/landing-pages", label: "Landing page (/admin/landing-pages)" },
  { value: "/admin/orders", label: "Pesanan (/admin/orders)" },
  { value: "/admin/profile", label: "Profil pemilik (/admin/profile)" },
] as const;

/**
 * UX-4 tenant actions (T-52) in the seller admin's idiom: one card of buttons,
 * each opening a shadcn Dialog with its own fields; destructive ones confirm
 * through useConfirm, and the result is a toast. The server decides what is
 * allowed (ACTION_ROLES); `allowed` only hides what the role can never do.
 */
export function TenantActions({
  tenantId,
  slug,
  status,
  allowed,
  purgeScheduled,
}: {
  tenantId: string;
  slug: string;
  status: string;
  allowed: AnyAction[];
  purgeScheduled: boolean;
}) {
  const [open, setOpen] = React.useState<Action | null>(null);
  const [pending, setPending] = React.useState(false);
  const [recoveryToken, setRecoveryToken] = React.useState<string | null>(null);
  const [inspectFallback, setInspectFallback] = React.useState<InspectFallback | null>(null);
  const [typedSlug, setTypedSlug] = React.useState("");
  const { confirm, dialog } = useConfirm();
  const can = (action: Action) => (allowed as string[]).includes(action);
  // A recovery code or fallback inspect link was already audited; closing reloads so Riwayat shows it.
  const closeDialog = () => {
    const issued = recoveryToken !== null || inspectFallback !== null;
    setOpen(null);
    setRecoveryToken(null);
    setInspectFallback(null);
    if (issued) window.location.reload();
  };

  const postInspectHandoff = (data: InspectFallback, targetName: string) => {
    const form = document.createElement("form");
    form.method = "POST";
    form.action = data.handoff_url;
    form.target = targetName;
    form.style.display = "none";
    const addField = (name: string, value: string) => {
      const input = document.createElement("input");
      input.type = "hidden";
      input.name = name;
      input.value = value;
      form.appendChild(input);
    };
    addField("token", data.handoff_token);
    addField("next", data.next);
    document.body.appendChild(form);
    form.submit();
    form.remove();
  };

  const run = async (action: Action, body: Record<string, unknown>, inspectTab?: { tab: Window | null; name: string }) => {
    setPending(true);
    try {
      const response = await fetch(`/api/platform/tenants/${encodeURIComponent(tenantId)}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        success?: boolean;
        message?: string;
        error?: string;
        data?: { recovery_token?: string; handoff_url?: string; handoff_token?: string; next?: string };
      };
      if (!payload.success) {
        inspectTab?.tab?.close();
        toast.error(payload.error ?? "Aksi gagal.");
        return;
      }
      if (action === "inspect" && payload.data?.handoff_url && payload.data?.handoff_token) {
        const handoff: InspectFallback = {
          handoff_url: payload.data.handoff_url,
          handoff_token: payload.data.handoff_token,
          next: payload.data.next ?? "/admin/dashboard",
        };
        if (inspectTab?.tab && !inspectTab.tab.closed) {
          postInspectHandoff(handoff, inspectTab.name);
          toast.success("Tab mode pantau (read-only) dibuka.");
          setOpen(null);
          window.setTimeout(() => window.location.reload(), 700);
          return;
        }
        // Popup blocker prevented synchronous tab open: let the operator click once to redeem the single-use POST handoff.
        setInspectFallback(handoff);
        toast.success(payload.message ?? "Sesi pantau siap dibuka.");
        return;
      }
      toast.success(payload.message ?? "Tersimpan.");
      if (payload.data?.recovery_token) {
        setRecoveryToken(payload.data.recovery_token);
        return;
      }
      setOpen(null);
      window.setTimeout(() => window.location.reload(), 700);
    } catch {
      inspectTab?.tab?.close();
      toast.error("Koneksi terputus. Coba lagi.");
    } finally {
      setPending(false);
    }
  };

  const submit = (action: Action) => async (event: React.SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const values = Object.fromEntries(new FormData(form));
    if (action === "suspend" && !(await confirm({ title: `Tangguhkan ${slug}?`, description: "Toko, login admin, dan checkout langsung menjawab 403 sampai diaktifkan kembali.", confirmLabel: "Tangguhkan" }))) return;
    if (action === "purge-request" && !(await confirm({ title: `Jadwalkan penghapusan ${slug}?`, description: "Semua data toko dihapus permanen 30 hari lagi. Selama 30 hari itu penghapusan masih bisa dibatalkan lewat tim teknis.", confirmLabel: "Jadwalkan penghapusan" }))) return;
    if (action === "inspect") {
      // Open a named blank tab synchronously during user gesture so browsers never block the post-fetch handoff form.
      const name = `adsbook_inspect_${Date.now()}`;
      const tab = window.open("about:blank", name);
      await run(action, values, { tab, name });
      return;
    }
    await run(action, values);
  };

  const buttons: { action: Action; label: string; icon: typeof CalendarPlus; show: boolean; variant: "default" | "outline" | "destructive" }[] = [
    { action: "inspect", label: "Pantau admin toko (read-only)", icon: Eye, show: can("inspect") && status === "active", variant: "outline" },
    { action: "grant-subscription", label: "Beri langganan", icon: CalendarPlus, show: can("grant-subscription") && status === "active", variant: "default" },
    { action: "suspend", label: "Tangguhkan", icon: PauseCircle, show: can("suspend") && status === "active", variant: "outline" },
    { action: "resume", label: "Aktifkan kembali", icon: PlayCircle, show: can("resume") && status === "suspended", variant: "default" },
    { action: "recover", label: "Kode pemulihan owner", icon: KeyRound, show: can("recover") && status === "active", variant: "outline" },
    { action: "purge-request", label: "Jadwalkan penghapusan", icon: Trash2, show: can("purge-request") && !purgeScheduled && status !== "purged", variant: "destructive" },
  ];
  const visible = buttons.filter((button) => button.show);

  return (
    <Card>
      <CardHeader className="border-b">
        <CardTitle as="h2" className="font-semibold">Aksi</CardTitle>
        <CardDescription>Setiap aksi tercatat di riwayat dengan nama Anda.</CardDescription>
      </CardHeader>
      <CardContent>
        {visible.length ? (
          <div className="flex flex-wrap gap-2">
            {visible.map((button) => (
              <Button key={button.action} type="button" variant={button.variant} onClick={() => { setRecoveryToken(null); setInspectFallback(null); setTypedSlug(""); setOpen(button.action); }}>
                <button.icon aria-hidden="true" />
                {button.label}
              </Button>
            ))}
          </div>
        ) : (
          <p className="text-sm text-slate-500">Tidak ada aksi untuk status toko ini atau peran Anda.</p>
        )}
      </CardContent>

      <Dialog open={open !== null} onOpenChange={(next) => { if (!next && !pending) closeDialog(); }}>
        <DialogContent className="sm:max-w-md">
          {open === "inspect" && (
            inspectFallback ? (
              <div className="grid gap-4">
                <DialogHeader>
                  <DialogTitle>Buka tab mode pantau (read-only)</DialogTitle>
                  <DialogDescription>Browser memblokir popup otomatis. Klik tombol di bawah untuk langsung masuk ke admin {slug} dalam mode hanya-baca (30 menit).</DialogDescription>
                </DialogHeader>
                <form
                  method="POST"
                  action={inspectFallback.handoff_url}
                  target="_blank"
                  onSubmit={() => { window.setTimeout(() => closeDialog(), 400); }}
                  className="grid gap-3"
                >
                  <input type="hidden" name="token" value={inspectFallback.handoff_token} />
                  <input type="hidden" name="next" value={inspectFallback.next} />
                  <DialogFooter>
                    <Button type="button" variant="outline" onClick={closeDialog}>Tutup</Button>
                    <Button type="submit">
                      <ExternalLink aria-hidden="true" />
                      Buka admin toko (read-only)
                    </Button>
                  </DialogFooter>
                </form>
              </div>
            ) : (
              <form onSubmit={submit("inspect")} className="grid gap-4">
                <DialogHeader>
                  <DialogTitle>Pantau admin toko (read-only)</DialogTitle>
                  <DialogDescription>
                    Masuk langsung ke admin <strong className="font-mono text-slate-900">{slug}</strong> dalam mode hanya-baca selama 30 menit untuk memeriksa produk, landing page, atau kepatuhan. Semua perubahan dinonaktifkan dan tercatat di riwayat.
                  </DialogDescription>
                </DialogHeader>
                <div className="grid gap-1.5">
                  <label htmlFor="inspectNext" className="text-xs font-medium text-slate-600">Halaman awal</label>
                  <select
                    id="inspectNext"
                    name="next"
                    defaultValue="/admin/products"
                    className="h-9 w-full rounded-md border border-slate-200 bg-white px-3 text-sm text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600/40"
                  >
                    {INSPECT_DESTINATIONS.map((item) => (
                      <option key={item.value} value={item.value}>{item.label}</option>
                    ))}
                  </select>
                </div>
                <div className="grid gap-1.5">
                  <label htmlFor="inspectReason" className="text-xs font-medium text-slate-600">Alasan pemantauan</label>
                  <Textarea
                    id="inspectReason"
                    name="reason"
                    required
                    minLength={5}
                    maxLength={500}
                    rows={3}
                    placeholder="Contoh: Cek kepatuhan produk & pastikan tidak menjual barang terlarang/berbahaya"
                  />
                </div>
                <DialogFooter>
                  <Button type="button" variant="outline" onClick={() => setOpen(null)} disabled={pending}>Batal</Button>
                  <Button type="submit" disabled={pending}>{pending ? "Membuka…" : "Buka mode pantau"}</Button>
                </DialogFooter>
              </form>
            )
          )}
          {open === "grant-subscription" && (
            <form onSubmit={submit("grant-subscription")} className="grid gap-4">
              <DialogHeader>
                <DialogTitle>Beri hari langganan</DialogTitle>
                <DialogDescription>Menambah hari dari tanggal berakhir yang sedang berjalan. Hanya owner platform; tercatat dengan alasannya.</DialogDescription>
              </DialogHeader>
              <div className="grid gap-1.5">
                <label htmlFor="grantDays" className="text-xs font-medium text-slate-600">Jumlah hari</label>
                <Input id="grantDays" name="days" type="number" inputMode="numeric" required min={1} max={730} defaultValue={30} />
              </div>
              <div className="grid gap-1.5">
                <label htmlFor="grantReason" className="text-xs font-medium text-slate-600">Alasan</label>
                <Input id="grantReason" name="reason" required minLength={5} maxLength={300} placeholder="Contoh: pilot Saraku" />
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setOpen(null)} disabled={pending}>Batal</Button>
                <Button type="submit" disabled={pending}>{pending ? "Menyimpan…" : "Beri langganan"}</Button>
              </DialogFooter>
            </form>
          )}
          {(open === "suspend" || open === "resume") && (
            <form onSubmit={submit(open)} className="grid gap-4">
              <DialogHeader>
                <DialogTitle>{open === "suspend" ? `Tangguhkan ${slug}` : `Aktifkan kembali ${slug}`}</DialogTitle>
                <DialogDescription>{open === "suspend" ? "Untuk penyalahgunaan atau permintaan resmi. Data toko tetap utuh." : "Toko, login, dan checkout kembali berjalan."}</DialogDescription>
              </DialogHeader>
              <div className="grid gap-1.5">
                <label htmlFor="actionReason" className="text-xs font-medium text-slate-600">Alasan</label>
                <Input id="actionReason" name="reason" required minLength={3} maxLength={500} />
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setOpen(null)} disabled={pending}>Batal</Button>
                <Button type="submit" variant={open === "suspend" ? "destructive" : "default"} disabled={pending}>{open === "suspend" ? "Tangguhkan" : "Aktifkan kembali"}</Button>
              </DialogFooter>
            </form>
          )}
          {open === "recover" && (
            <form onSubmit={submit("recover")} className="grid gap-4">
              <DialogHeader>
                <DialogTitle>Kode pemulihan owner</DialogTitle>
                <DialogDescription>Hanya setelah owner diverifikasi di luar sistem. Kode berlaku 24 jam, sekali pakai, dan dibuka owner di /pemulihan pada subdomain tokonya.</DialogDescription>
              </DialogHeader>
              {recoveryToken ? (
                <div className="grid gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950" role="status">
                  <p className="font-medium">Salin sekarang — hanya tampil sekali.</p>
                  <code className="break-all font-mono text-xs">{recoveryToken}</code>
                  <Button type="button" variant="outline" onClick={() => void navigator.clipboard?.writeText(recoveryToken).then(() => toast.success("Kode disalin."))}>Salin kode</Button>
                </div>
              ) : (
                <div className="grid gap-1.5">
                  <label htmlFor="recoverEvidence" className="text-xs font-medium text-slate-600">Ringkasan verifikasi (tanpa salinan dokumen)</label>
                  <Textarea id="recoverEvidence" name="evidence" required minLength={10} maxLength={500} rows={3} />
                </div>
              )}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={closeDialog} disabled={pending}>{recoveryToken ? "Selesai" : "Batal"}</Button>
                {!recoveryToken && <Button type="submit" disabled={pending}>{pending ? "Membuat…" : "Buat kode"}</Button>}
              </DialogFooter>
            </form>
          )}
          {open === "purge-request" && (
            <form onSubmit={submit("purge-request")} className="grid gap-4">
              <DialogHeader>
                <DialogTitle>Jadwalkan penghapusan permanen</DialogTitle>
                <DialogDescription>Ketik <strong className="font-mono text-slate-900">{slug}</strong> untuk mengonfirmasi. Data dihapus 30 hari lagi.</DialogDescription>
              </DialogHeader>
              <div className="grid gap-1.5">
                <label htmlFor="purgeSlug" className="text-xs font-medium text-slate-600">Alamat toko</label>
                <Input id="purgeSlug" name="slug" required autoComplete="off" spellCheck={false} value={typedSlug} onChange={(event) => setTypedSlug(event.target.value)} aria-describedby="purgeHint" />
                <p id="purgeHint" className="text-xs text-slate-500">{typedSlug && typedSlug.trim() !== slug ? "Belum sama dengan alamat toko." : "Huruf kecil, persis seperti di atas."}</p>
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setOpen(null)} disabled={pending}>Batal</Button>
                <Button type="submit" variant="destructive" disabled={pending || typedSlug.trim() !== slug}>Jadwalkan penghapusan</Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
      {dialog}
    </Card>
  );
}
