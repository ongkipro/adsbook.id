// Admin › Pengaturan › Developer API › MCP (T-66, PR-42; T-70 personal token).
// Visual contract: adsbook.id-docs docs/design/mcp/settings-mcp.html.
import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useConfirm } from "./useConfirm";

type Permission =
  | "mcp:read"
  | "mcp:landing:write"
  | "mcp:landing:publish"
  | "mcp:tracking:write"
  | "mcp:catalog:write"
  | "mcp:warehouse:write"
  | "mcp:payment:write";
type Grant = {
  id: string;
  client_name: string;
  username: string;
  role: string | null;
  permissions: Permission[];
  created_at: string;
  last_used_at: string | null;
  personal: boolean;
};
type AuditRow = { at: string; username: string; client_name: string | null; tool: string; outcome: string };
type McpData = {
  enabled: boolean;
  offered: Permission[];
  server_url: string;
  can_manage: boolean;
  usage: { used: number; limit: number; resets_at: string };
  grants: Grant[];
  audit: AuditRow[];
};

const PERMISSIONS: Array<{ value: Permission; label: string; hint: string; tag: string }> = [
  { value: "mcp:read", label: "Baca toko, produk, landing page, status tracking", hint: "Tidak pernah menampilkan token, kunci pembayaran, atau data pembeli.", tag: "Selalu" },
  { value: "mcp:landing:write", label: "Buat & ubah draf landing page", hint: "Draf tidak tampil ke publik sampai diterbitkan. Termasuk upload gambar WebP.", tag: "Ubah" },
  { value: "mcp:landing:publish", label: "Terbitkan & nonaktifkan landing page", hint: "Halaman yang terbit langsung menerima traffic iklan. Disarankan tetap terbitkan sendiri dari admin.", tag: "Berisiko" },
  { value: "mcp:tracking:write", label: "Atur Meta Pixel & kirim test event", hint: "Pixel ID dan test event saja. Token Conversions API hanya bisa diisi di Iklan & tracking.", tag: "Ubah" },
  { value: "mcp:catalog:write", label: "Tambah produk & atur aktif", hint: "Produk baru, harga, berat, stok per varian. Tidak bisa menghapus produk.", tag: "Ubah" },
  { value: "mcp:warehouse:write", label: "Tambah & ubah gudang", hint: "Alamat pickup didaftarkan ke Mengantar. API key Mengantar hanya bisa diisi di Pengiriman.", tag: "Ubah" },
  { value: "mcp:payment:write", label: "Tambah rekening bank", hint: "Rekening tujuan transfer pembeli. Mengubah atau menghapus rekening tetap hanya di admin.", tag: "Berisiko" },
];
const SHORT: Record<Permission, string> = {
  "mcp:read": "Baca",
  "mcp:landing:write": "Draf landing",
  "mcp:landing:publish": "Terbitkan",
  "mcp:tracking:write": "Meta Pixel",
  "mcp:catalog:write": "Produk",
  "mcp:warehouse:write": "Gudang",
  "mcp:payment:write": "Rekening",
};
const ROLE: Record<string, string> = { owner: "Owner", admin: "Admin", advertiser: "Advertiser", customer_service: "CS" };
const dateTime = new Intl.DateTimeFormat("id-ID", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Jakarta" });
const dateOnly = new Intl.DateTimeFormat("id-ID", { day: "numeric", month: "short", timeZone: "Asia/Jakarta" });
const number = new Intl.NumberFormat("id-ID");

function CopyButton({ value, label = "Salin" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={async () => {
        await navigator.clipboard.writeText(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      {copied ? "Tersalin" : label}
    </Button>
  );
}

function CodeLine({ value }: { value: string }) {
  return (
    <div className="mt-2 flex min-w-0 items-center gap-2 rounded-lg bg-slate-950 px-3 py-2">
      <code className="min-w-0 flex-1 overflow-x-auto whitespace-pre text-xs text-slate-100">{value}</code>
      <CopyButton value={value} />
    </div>
  );
}

const CLIENT_TABS = ["Claude Code", "Codex", "Claude", "Lainnya"] as const;

function ClientSteps({ url }: { url: string }) {
  const [tab, setTab] = useState<(typeof CLIENT_TABS)[number]>("Claude Code");
  return (
    <section className="settings-card" aria-labelledby="mcp-connect-title">
      <div className="settings-card-head">
        <h3 id="mcp-connect-title" className="settings-card-title">Hubungkan aplikasi</h3>
        <p className="settings-card-hint">Pilih aplikasi AI Anda, lalu ikuti langkahnya.</p>
      </div>
      <div className="settings-card-body min-w-0">
        <div role="tablist" aria-label="Aplikasi AI" className="flex gap-4 overflow-x-auto overflow-y-hidden border-b border-slate-200">
          {CLIENT_TABS.map((name) => (
            <button
              key={name}
              type="button"
              role="tab"
              aria-selected={tab === name}
              onClick={() => setTab(name)}
              className={`-mb-px whitespace-nowrap border-b-2 px-0.5 pb-2 text-sm font-semibold ${tab === name ? "border-blue-600 text-slate-950" : "border-transparent text-slate-500 hover:text-slate-800"}`}
            >
              {name}
            </button>
          ))}
        </div>
        <ol role="tabpanel" className="mt-4 list-decimal space-y-4 pl-5 text-sm text-slate-700">
          {tab === "Claude Code" && (
            <>
              <li className="min-w-0">Tambahkan server di terminal<CodeLine value={`claude mcp add --transport http adsbook ${url}`} /><p className="mt-1 text-xs text-slate-500">Tambah <code>--scope project</code> agar tim memakai konfigurasi yang sama lewat <code>.mcp.json</code>.</p></li>
              <li className="min-w-0">Masuk: jalankan <code>/mcp</code> di Claude Code dan pilih <b>adsbook</b>, atau dari terminal<CodeLine value="claude mcp login adsbook" /></li>
              <li>Browser membuka halaman izin toko. Masuk dengan akun admin, cek izinnya, lalu klik <b>Izinkan</b>.</li>
            </>
          )}
          {tab === "Codex" && (
            <>
              <li className="min-w-0">Tambahkan server di terminal<CodeLine value={`codex mcp add adsbook --url ${url}`} /></li>
              <li className="min-w-0">Masuk<CodeLine value="codex mcp login adsbook" /><p className="mt-1 text-xs text-slate-500">Di server tanpa browser, tambah <code>--no-browser</code>.</p></li>
              <li>Klik <b>Izinkan</b> di halaman izin toko, lalu mulai sesi Codex baru agar tools muncul.</li>
            </>
          )}
          {tab === "Claude" && (
            <>
              <li>Di pengaturan Claude, tambahkan <b>custom connector</b> (konektor MCP jarak jauh).</li>
              <li className="min-w-0">Tempel Server URL toko<CodeLine value={url} /></li>
              <li>Hubungkan, masuk dengan akun admin toko, lalu klik <b>Izinkan</b>.</li>
            </>
          )}
          {tab === "Lainnya" && (
            <>
              <li>Aplikasi harus mendukung MCP lewat <b>Streamable HTTP</b> dan login OAuth.</li>
              <li className="min-w-0">Server URL<CodeLine value={url} /></li>
              <li>Tanpa OAuth (skrip, CI): buat token personal di bawah dan kirim sebagai header <code>Authorization: Bearer …</code>.</li>
            </>
          )}
        </ol>
      </div>
    </section>
  );
}

export function McpSettings() {
  const { confirm, dialog } = useConfirm();
  const [data, setData] = useState<McpData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tokenName, setTokenName] = useState("");
  const [tokenPermissions, setTokenPermissions] = useState<Permission[]>(["mcp:read"]);
  const [newToken, setNewToken] = useState<string | null>(null);

  const load = async () => {
    try {
      const response = await fetch("/api/admin/settings/mcp", { headers: { Accept: "application/json" } });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.success) throw new Error(payload.error || "Gagal memuat pengaturan MCP.");
      setData(payload.data);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Gagal memuat pengaturan MCP.");
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const send = async (body: Record<string, unknown>) => {
    setBusy(true);
    try {
      const response = await fetch("/api/admin/settings/mcp", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.success) throw new Error(payload.error || "Gagal menyimpan.");
      if (payload.message) toast.success(payload.message);
      await load();
      return payload.data;
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Gagal menyimpan.");
      return null;
    } finally {
      setBusy(false);
    }
  };

  if (error) return <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm font-semibold text-rose-800" role="alert">{error}</div>;
  if (!data) {
    return (
      <div className="space-y-4" role="status" aria-label="Memuat pengaturan MCP">
        <Skeleton className="h-28 w-full" />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  }

  const manage = data.can_manage && !busy;
  const percent = Math.min(100, Math.round((data.usage.used / data.usage.limit) * 100));
  const nearLimit = percent >= 80;

  return (
    <div className="space-y-5" data-testid="mcp-settings">
      {dialog}
      <section className="settings-card">
        <div className="settings-card-body flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h3 id="mcp-enabled-label" className="settings-card-title">MCP aktif</h3>
            <p className="settings-card-hint">
              Asisten AI yang Anda izinkan bisa membaca katalog, membuat draf landing page, dan mengecek Pixel. Hanya pemilik toko yang bisa mengubah ini.
            </p>
          </div>
          <Switch aria-labelledby="mcp-enabled-label" checked={data.enabled} disabled={!manage} onCheckedChange={(checked) => void send({ action: "set-enabled", enabled: checked })} />
        </div>
      </section>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] [&>*]:min-w-0">
        <section className="settings-card">
          <div className="settings-card-head">
            <h3 className="settings-card-title">Server URL</h3>
            <p className="settings-card-hint">Tempel alamat ini di aplikasi AI yang mendukung MCP.</p>
          </div>
          <div className="settings-card-body min-w-0">
            <div className="flex min-w-0 items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
              <code className="min-w-0 flex-1 break-all text-sm text-slate-900">{data.server_url}</code>
              <CopyButton value={data.server_url} />
            </div>
            <p className="mt-2 text-xs text-slate-500">Masuk dengan akun admin toko, tanpa API key. Berlaku untuk alamat toko ini saja; di domain lain, hubungkan ulang.</p>
            {!data.enabled && <p className="mt-2 text-xs font-semibold text-amber-700">MCP sedang mati: semua panggilan ditolak dan halaman izin tidak terbuka.</p>}
          </div>
        </section>
        <section className="settings-card" aria-labelledby="mcp-usage-title">
          <div className="settings-card-head flex items-baseline justify-between gap-2">
            <h3 id="mcp-usage-title" className="settings-card-title">Bulan ini</h3>
            <span className="whitespace-nowrap text-xs text-slate-500">Reset {dateOnly.format(new Date(data.usage.resets_at))}</span>
          </div>
          <div className="settings-card-body">
            <p className="text-sm text-slate-900"><b className="text-lg">{number.format(data.usage.used)}</b> / {number.format(data.usage.limit)} panggilan tool</p>
            <div className="mt-2 h-2 overflow-hidden rounded-full bg-slate-100" role="progressbar" aria-label="Pemakaian bulan ini" aria-valuemin={0} aria-valuemax={data.usage.limit} aria-valuenow={data.usage.used}>
              <div className={`h-full rounded-full ${nearLimit ? "bg-amber-500" : "bg-blue-600"}`} style={{ width: `${percent}%` }} />
            </div>
            <p className={`mt-2 text-xs ${nearLimit ? "font-semibold text-amber-800" : "text-slate-500"}`}>
              {number.format(Math.max(0, data.usage.limit - data.usage.used))} tersisa · maks. 60 panggilan/menit per aplikasi
            </p>
          </div>
        </section>
      </div>

      <section className="settings-card">
        <div className="settings-card-head">
          <h3 className="settings-card-title">Izin yang boleh diminta</h3>
          <p className="settings-card-hint">Aplikasi AI hanya mendapat izin yang dicentang di sini dan yang disetujui saat login. Peran pengguna tetap berlaku: CS hanya bisa membaca.</p>
        </div>
        <ul className="settings-card-body divide-y divide-slate-100">
          {PERMISSIONS.map((permission) => {
            const on = data.offered.includes(permission.value);
            const locked = permission.value === "mcp:read";
            const id = `mcp-perm-${permission.value.replace(/:/g, "-")}`;
            return (
              <li key={permission.value} className="flex items-start justify-between gap-4 py-3 first:pt-0 last:pb-0">
                <div className="min-w-0">
                  <p id={id} className="text-sm font-semibold text-slate-900">
                    {permission.label}{" "}
                    <span className={`ml-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-semibold ${permission.tag === "Berisiko" ? "bg-amber-100 text-amber-900" : "bg-slate-100 text-slate-700"}`}>{permission.tag}</span>
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500">{permission.hint}</p>
                </div>
                <Switch
                  aria-labelledby={id}
                  checked={on}
                  disabled={!manage || locked}
                  onCheckedChange={(checked) =>
                    void send({ action: "set-permissions", permissions: checked ? [...data.offered, permission.value] : data.offered.filter((item) => item !== permission.value) })
                  }
                />
              </li>
            );
          })}
        </ul>
      </section>

      <section className="settings-card" aria-labelledby="mcp-clients-title">
        <div className="settings-card-head flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 id="mcp-clients-title" className="settings-card-title">Aplikasi terhubung</h3>
            <p className="settings-card-hint">Setiap aplikasi punya akses sendiri. Cabut kapan saja, berlaku di permintaan berikutnya.</p>
          </div>
          <span className="whitespace-nowrap rounded-full bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-700">{data.grants.length} aktif</span>
        </div>
        <div className="settings-card-body">
          {data.grants.length === 0 ? (
            <p className="text-sm text-slate-500">Belum ada aplikasi yang terhubung. Ikuti langkah di bawah untuk menghubungkan Claude Code atau Codex.</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {data.grants.map((grant) => (
                <li key={grant.id} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-slate-900">{grant.client_name}</p>
                    <p className="mt-0.5 break-words text-xs text-slate-500">
                      {ROLE[grant.role ?? ""] ?? "Pengguna dihapus"} · {grant.username} · Terhubung {dateOnly.format(new Date(grant.created_at))}
                      {grant.last_used_at ? ` · Terakhir dipakai ${dateTime.format(new Date(grant.last_used_at))}` : " · Belum dipakai"}
                    </p>
                    <p className="mt-1 flex flex-wrap gap-1">
                      {grant.permissions.map((permission) => (
                        <span key={permission} className="rounded-full bg-blue-50 px-2 py-0.5 text-xs font-semibold text-blue-800">{SHORT[permission]}</span>
                      ))}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={async () => {
                      if (!(await confirm({ title: `Cabut ${grant.client_name}?`, description: `Akses ${grant.client_name} milik ${grant.username} langsung berhenti. Aplikasi harus login ulang untuk terhubung lagi.`, confirmLabel: "Cabut akses" }))) return;
                      await send({ action: "revoke", grant_id: grant.id });
                    }}
                  >
                    Cabut
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <ClientSteps url={data.server_url} />

      {data.can_manage && (
        <section className="settings-card" aria-labelledby="mcp-token-title">
          <div className="settings-card-head">
            <h3 id="mcp-token-title" className="settings-card-title">Token personal (skrip & CI)</h3>
            <p className="settings-card-hint">Untuk aplikasi tanpa login OAuth. Hanya berlaku di /api/mcp toko ini, 90 hari, ditampilkan sekali.</p>
          </div>
          <form
            className="settings-card-body space-y-3"
            onSubmit={async (event) => {
              event.preventDefault();
              const created = await send({ action: "create-token", name: tokenName, permissions: tokenPermissions });
              if (created?.token) {
                setNewToken(created.token);
                setTokenName("");
              }
            }}
          >
            <label className="block" htmlFor="mcp-token-name">
              <span className="mb-1.5 block text-xs font-semibold text-slate-700">Nama token</span>
              <Input id="mcp-token-name" value={tokenName} maxLength={60} placeholder="CI landing page" onChange={(event) => setTokenName(event.target.value)} />
            </label>
            <fieldset className="flex flex-wrap gap-x-5 gap-y-2">
              <legend className="mb-1.5 text-xs font-semibold text-slate-700">Izin</legend>
              {PERMISSIONS.filter((permission) => data.offered.includes(permission.value)).map((permission) => (
                <label key={permission.value} className="flex items-center gap-2 text-sm text-slate-700">
                  <Checkbox
                    checked={tokenPermissions.includes(permission.value)}
                    disabled={permission.value === "mcp:read"}
                    onCheckedChange={(checked) =>
                      setTokenPermissions((current) => (checked ? [...current, permission.value] : current.filter((item) => item !== permission.value)))
                    }
                  />
                  {SHORT[permission.value]}
                </label>
              ))}
            </fieldset>
            <Button type="submit" disabled={busy || !tokenName.trim() || !data.enabled}>Buat token</Button>
            {newToken && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3" role="status">
                <p className="text-sm font-semibold text-amber-900">Salin sekarang. Token ini tidak akan ditampilkan lagi.</p>
                <CodeLine value={newToken} />
                <p className="mt-2 text-xs text-amber-900">Claude Code: <code>claude mcp add --transport http adsbook {data.server_url} --header "Authorization: Bearer $ADSBOOK_MCP_TOKEN"</code>. Codex: <code>bearer_token_env_var = "ADSBOOK_MCP_TOKEN"</code> di <code>~/.codex/config.toml</code>.</p>
              </div>
            )}
          </form>
        </section>
      )}

      <section className="settings-card" aria-labelledby="mcp-activity-title">
        <div className="settings-card-head">
          <h3 id="mcp-activity-title" className="settings-card-title">Aktivitas terakhir</h3>
          <p className="settings-card-hint">50 panggilan tool terakhir. Disimpan 90 hari.</p>
        </div>
        <div className="settings-card-body overflow-x-auto overflow-y-hidden">
          {data.audit.length === 0 ? (
            <p className="text-sm text-slate-500">Belum ada panggilan.</p>
          ) : (
            <Table className="min-w-[560px]">
              <TableHeader>
                <TableRow><TableHead>Waktu</TableHead><TableHead>Aplikasi</TableHead><TableHead>Pengguna</TableHead><TableHead>Tool</TableHead><TableHead>Hasil</TableHead></TableRow>
              </TableHeader>
              <TableBody>
                {data.audit.map((row, index) => (
                  <TableRow key={`${row.at}-${index}`}>
                    <TableCell className="whitespace-nowrap text-slate-600">{dateTime.format(new Date(row.at))}</TableCell>
                    <TableCell>{row.client_name ?? "—"}</TableCell>
                    <TableCell className="text-slate-600">{row.username}</TableCell>
                    <TableCell><code className="text-xs">{row.tool}</code></TableCell>
                    <TableCell>{row.outcome === "ok" ? "Berhasil" : row.outcome === "denied" ? "Ditolak (izin)" : "Gagal"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </div>
      </section>
    </div>
  );
}
