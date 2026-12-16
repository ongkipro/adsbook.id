/**
 * The platform-host screens of "Hubungkan dengan Meta" (PR-49, PR-50): the
 * store is named before Meta opens, the Pixel is chosen after. Plain HTML and
 * forms, no script: no marketing Pixel or tag may see the ticket or the code
 * in these URLs. Framing is refused by the platform policy.
 */
import { BRAND_MARK, BRAND_WORDMARK } from "../lib/brand-assets.ts";
import {
  beginMetaLogin,
  cancelMetaConnect,
  claimMetaConnectTicket,
  createDeletionCode,
  handleMetaCallback,
  handleMetaDataDeletion,
  handleMetaDeauthorize,
  META_CONNECT_CALLBACK,
  META_CONNECT_COOKIE,
  META_CONNECT_PAGE,
  META_CONNECT_SESSION_MS,
  META_DATA_DELETION_PAGE,
  metaConnectConfig,
  metaConnectOrigin,
  readDeletionCode,
  readMetaConnectView,
  saveMetaChoice,
  type MetaConnectDeps,
  type MetaConnectError,
  type MetaConnectView,
} from "./meta-connect.ts";

type Env = Record<string, unknown>;

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

/** The platform's own public origin; Meta's redirect URI must match it exactly. */
export function platformSiteUrl(env: Env | null | undefined): string {
  const value = env?.PLATFORM_SITE_URL;
  return typeof value === "string" && value.trim() ? value.trim().replace(/\/+$/, "") : "https://adsbook.id";
}

/** Lax: Meta's redirect back is a cross-site top-level GET and must carry it. */
const cookieHeader = (value: string, maxAge: number) => `${META_CONNECT_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
const readCookie = (request: Request) =>
  (request.headers.get("cookie") ?? "").split(";").map((part) => part.trim()).find((part) => part.startsWith(`${META_CONNECT_COOKIE}=`))?.slice(META_CONNECT_COOKIE.length + 1) ?? null;

function redirect(location: string, cookie?: string): Response {
  const headers = new Headers({ location, "cache-control": "no-store" });
  if (cookie) headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
}

const STYLE = `*{box-sizing:border-box}body{margin:0;background:#f8fafc;color:#0f172a;font:16px/1.55 ui-sans-serif,system-ui,sans-serif;padding:clamp(1rem,8vh,5rem) 1rem}
main{max-width:30rem;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:1.75rem}
h1{font-size:1.3rem;line-height:1.3;margin:1.1rem 0 .5rem}p{margin:.5rem 0;color:#475569}strong{color:#0f172a}
.store{margin:1rem 0;padding:.85rem 1rem;border:1px solid #e2e8f0;border-radius:10px;overflow-wrap:anywhere}.store span{display:block;color:#475569;font-size:.875rem}
.note{font-size:.875rem;background:#fffbeb;border:1px solid #fde68a;color:#78350f;border-radius:10px;padding:.7rem .9rem}
ul{list-style:none;padding:0;margin:1rem 0;display:grid;gap:.5rem}
li{display:flex;gap:.75rem;align-items:center;justify-content:space-between;padding:.6rem .6rem .6rem .9rem;border:1px solid #cbd5e1;border-radius:10px}li span{min-width:0;overflow-wrap:anywhere;font-weight:600}small{display:block;color:#475569;font-weight:400}
.row{display:flex;flex-wrap:wrap;gap:.6rem;margin-top:1.25rem}button,.btn{font:inherit;font-weight:600;min-height:44px;padding:.6rem 1.2rem;border-radius:8px;border:1px solid #cbd5e1;background:#fff;color:#0f172a;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center}
.primary{background:#2563eb;border-color:#2563eb;color:#fff}:focus-visible{outline:3px solid #93c5fd;outline-offset:2px}`;

function page(title: string, body: string, status = 200, cookie?: string): Response {
  const headers = new Headers({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  if (cookie) headers.append("set-cookie", cookie);
  return new Response(
    `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><link rel="icon" type="image/svg+xml" href="${BRAND_MARK}"><title>${escapeHtml(title)} - adsbook.id</title><style>${STYLE}</style></head>
<body><main><img src="${BRAND_WORDMARK}" alt="adsbook.id" width="126" height="20" style="display:block"><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`,
    { status, headers },
  );
}

const storeBox = (view: MetaConnectView) => `<div class="store"><strong>${escapeHtml(view.storeName)}</strong><span>${escapeHtml(new URL(view.returnOrigin).host)}</span></div>`;
const formStart = (view: MetaConnectView, action: string) =>
  `<form method="post" action="${META_CONNECT_PAGE}"><input type="hidden" name="action" value="${action}"><input type="hidden" name="session" value="${escapeHtml(view.sessionId)}">`;
const cancelForm = (view: MetaConnectView) => `${formStart(view, "cancel")}<button type="submit">Batal</button></form>`;

function confirmPage(view: MetaConnectView): Response {
  return page(
    "Hubungkan Meta ke toko ini?",
    `${storeBox(view)}<p>Anda akan masuk di Meta, lalu memilih Pixel. Data pembelian dari toko ini dikirim ke Pixel yang Anda pilih.</p>
<p class="note">Lanjutkan hanya jika ini toko Anda. Kalau tautan ini dikirim orang lain, pilih Batal.</p>
<div class="row">${formStart(view, "start")}<button class="primary" type="submit">Lanjut ke Meta</button></form>${cancelForm(view)}</div>`,
  );
}

/** One button per Pixel: nothing is preselected, so a wrong Pixel is never one careless "next" away. */
function choosePage(view: MetaConnectView): Response {
  const replaces = view.currentPixelId && view.datasets.some((item) => item.id !== view.currentPixelId);
  const items = view.datasets
    .map(
      (item) => `<li><span>${escapeHtml(item.name)}<small>ID ${escapeHtml(item.id)}${item.id === view.currentPixelId ? ", dipakai sekarang" : ""}</small></span>
<button type="submit" name="dataset" value="${escapeHtml(item.id)}" aria-label="Pakai Pixel ${escapeHtml(item.name)}, ID ${escapeHtml(item.id)}">Pakai</button></li>`,
    )
    .join("");
  return page(
    "Pilih Pixel untuk toko ini",
    `${storeBox(view)}${replaces ? `<p class="note">Toko ini sekarang memakai Pixel ${escapeHtml(view.currentPixelId!)}. Pixel yang Anda pilih akan menggantikannya.</p>` : ""}
${formStart(view, "choose")}<ul>${items}</ul></form>
<div class="row">${cancelForm(view)}</div>`,
  );
}

const ERRORS: Record<MetaConnectError, [title: string, message: string]> = {
  expired: ["Sesi sudah berakhir", "Buka lagi admin toko, lalu klik Hubungkan dengan Meta. Pengaturan lama tidak berubah."],
  cancelled: ["Belum terhubung", "Anda membatalkan izin di Meta. Pengaturan lama tidak berubah."],
  no_pixel: ["Belum ada Pixel", "Bisnis yang Anda pilih belum punya Pixel, atau Pixel-nya belum diizinkan. Buat Pixel di <a href=\"https://eventsmanager.facebook.com\" rel=\"noopener\">Meta Events Manager</a>, lalu coba lagi."],
  no_permission: ["Izin Meta belum lengkap", "Meta tidak memberi akses ke daftar Pixel bisnis yang Anda pilih. Pengaturan lama tidak berubah. Hubungkan lagi dengan akun yang punya kontrol penuh atas bisnis itu."],
  meta_failed: ["Meta belum merespons", "Koneksi ke Meta gagal di tengah jalan. Pengaturan lama tidak berubah. Coba lagi beberapa saat lagi."],
  not_allowed: ["Tidak bisa disimpan", "Pixel atau akses akun Anda tidak cocok lagi dengan permintaan ini. Pengaturan lama tidak berubah."],
  save_failed: ["Belum tersimpan", "Pixel belum tersimpan di toko Anda. Pengaturan lama tidak berubah. Buka admin toko, lalu hubungkan sekali lagi."],
  unavailable: ["Belum tersedia", "Hubungkan dengan Meta sedang tidak tersedia. Anda masih bisa mengisi token manual di admin."],
};

const backLink = (origin?: string | null) => (origin ? `<div class="row"><a class="btn primary" href="${escapeHtml(origin)}/admin/ads/meta">Kembali ke admin toko</a></div>` : "");
/** `endSession: false` for a form: a stale tab must not drop the cookie another tab is using. */
const errorPage = (error: MetaConnectError, origin?: string | null, endSession = true) => {
  const [title, message] = ERRORS[error];
  return page(title, `<p>${message}</p>${backLink(origin)}`, error === "unavailable" ? 503 : 400, endSession ? cookieHeader("", 0) : undefined);
};

/** GET: spend a ticket, or show the step this browser is on. */
export async function metaConnectGet(env: Env, request: Request, deps: MetaConnectDeps = {}): Promise<Response> {
  if (!metaConnectConfig(env)) return errorPage("unavailable");
  const ticket = new URL(request.url).searchParams.get("ticket");
  if (ticket !== null) {
    const browser = await claimMetaConnectTicket(env.PLATFORM_DB as D1Database, ticket, deps.now);
    // Straight to the clean URL, so the spent ticket stays out of the page's address.
    return browser ? redirect(META_CONNECT_PAGE, cookieHeader(browser, META_CONNECT_SESSION_MS / 1000)) : errorPage("expired");
  }
  const view = await readMetaConnectView(env, readCookie(request), deps);
  if (!view) return errorPage("expired", await metaConnectOrigin(env, readCookie(request)));
  return view.stage === "confirm" ? confirmPage(view) : choosePage(view);
}

/** POST (same-origin, checked by the platform guard): start, choose or cancel. */
export async function metaConnectPost(env: Env, request: Request, deps: MetaConnectDeps = {}): Promise<Response> {
  if (!metaConnectConfig(env)) return errorPage("unavailable");
  const browser = readCookie(request);
  const form = await request.formData().catch(() => null);
  const action = form?.get("action");
  const sessionId = form?.get("session");
  if (action === "start") {
    const location = await beginMetaLogin(env, browser, sessionId, `${platformSiteUrl(env)}${META_CONNECT_CALLBACK}`, deps.now);
    return location ? redirect(location) : errorPage("expired", null, false);
  }
  if (action === "choose") {
    const result = await saveMetaChoice(env, browser, sessionId, form?.get("dataset"), deps);
    if (!result.ok) return errorPage(result.error, result.returnOrigin, false);
    return page(
      "Meta terhubung",
      `<p><strong>${escapeHtml(result.dataset.name)}</strong> (ID ${escapeHtml(result.dataset.id)}) sekarang menjadi Pixel toko <strong>${escapeHtml(new URL(result.returnOrigin).host)}</strong>. Kirim test event dari admin untuk memastikan.</p>${backLink(result.returnOrigin)}`,
      200,
      cookieHeader("", 0),
    );
  }
  const origin = await cancelMetaConnect(env, browser, sessionId);
  return origin ? errorPage("cancelled", origin) : errorPage("expired", null, false);
}

/** Meta's redirect back. Answers with a redirect or an error page: the code never stays in a rendered page's URL on success. */
export async function metaConnectCallback(env: Env, request: Request, deps: MetaConnectDeps = {}): Promise<Response> {
  const result = await handleMetaCallback(env, readCookie(request), new URL(request.url).searchParams, `${platformSiteUrl(env)}${META_CONNECT_CALLBACK}`, deps);
  return result.ok ? redirect(META_CONNECT_PAGE) : errorPage(result.error, result.returnOrigin);
}

const answer = (status: number, body: Record<string, unknown>) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** The `signed_request` field of Meta's form POST; larger than any real one is refused unread. */
async function signedRequestField(request: Request): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? 0) > 16_384) return null;
  const body = await request.text().catch(() => "");
  return body.length > 16_384 ? null : new URLSearchParams(body).get("signed_request");
}

/** Meta names this callback but documents neither request nor answer; assumed to be signed like the deletion one. */
export async function metaDeauthorize(env: Env, request: Request, deps: MetaConnectDeps = {}): Promise<Response> {
  if (!metaConnectConfig(env)) return answer(404, { success: false });
  const result = await handleMetaDeauthorize(env, await signedRequestField(request), deps);
  return result.accepted ? answer(result.complete ? 200 : 500, { success: result.complete }) : answer(400, { success: false });
}

/** Meta requires `{ url, confirmation_code }`; sent only when everything is really gone. */
export async function metaDataDeletion(env: Env, request: Request, deps: MetaConnectDeps = {}): Promise<Response> {
  if (!metaConnectConfig(env)) return answer(404, { success: false });
  const result = await handleMetaDataDeletion(env, await signedRequestField(request), deps);
  if (!result.accepted) return answer(400, { success: false });
  if (!result.complete) return answer(500, { success: false });
  const code = await createDeletionCode(env, deps.now);
  return answer(200, { url: `${platformSiteUrl(env)}${META_DATA_DELETION_PAGE}?code=${code}`, confirmation_code: code });
}

/** The page behind that URL: what happened to the request, in words. */
export async function metaDataDeletionStatus(env: Env, request: Request): Promise<Response> {
  const code = new URL(request.url).searchParams.get("code");
  const at = await readDeletionCode(env, code);
  if (!at) return page("Kode tidak dikenal", "<p>Periksa lagi tautan atau kode konfirmasi dari Meta.</p>", 404);
  const date = new Intl.DateTimeFormat("id-ID", { dateStyle: "long", timeStyle: "short", timeZone: "Asia/Jakarta" }).format(at);
  return page(
    "Data dari login Meta sudah dihapus",
    `<p>Permintaan Anda selesai pada <strong>${escapeHtml(date)} WIB</strong>.</p>
<p>Token akses, pilihan Pixel, dan ID bisnis dari login Meta tersebut tidak lagi tersimpan di toko. Salinan di cadangan sistem terhapus otomatis dalam 30 hari.</p>
<div class="store"><strong>Kode konfirmasi</strong><span>${escapeHtml(code!)}</span></div>`,
  );
}
