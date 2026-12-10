/**
 * `/oauth/authorize`: the consent page an MCP client opens in the seller's
 * browser (T-61, PR-37). Uses the seller's normal session; nothing is granted
 * without a same-origin POST from this page (IAM-5).
 *
 * After Approve or Deny the page does not answer with a 302 to the client:
 * the storefront CSP has `form-action 'self'`, and Chrome applies form-action
 * to the redirect that follows a form POST, so a 302 to the client's loopback
 * callback would be blocked. A small page with a meta refresh and a link does
 * the navigation instead.
 */
import type { ActiveAdminSession } from "../admin-session.ts";
import { unsafeRequestVerdict } from "../auth.ts";
import { MCP_PERMISSIONS, upsertGrant, type McpPermission, type McpStoreSettings } from "./grants.ts";
import { checkAuthorizeRequest, errorRedirect, issueAuthorizationCode, offerablePermissions, type AuthorizeRequest } from "./oauth.ts";

export const PERMISSION_LABELS: Record<McpPermission, string> = {
  "mcp:read": "Melihat ringkasan toko, produk, landing page dan status tracking",
  "mcp:landing:write": "Membuat dan mengubah draft landing page",
  "mcp:landing:publish": "Menayangkan dan menurunkan landing page (dilihat pembeli)",
  "mcp:tracking:write": "Mengatur Meta Pixel dan Test Event Code, mengirim test event",
  "mcp:catalog:write": "Menambah produk dan mengaktifkan atau menonaktifkannya",
  "mcp:warehouse:write": "Menambah dan mengubah gudang (alamat pickup Mengantar)",
  "mcp:payment:write": "Menambah rekening bank tujuan transfer pembeli (berisiko)",
};

/** Unchecked on the consent page: the person ticks these on purpose. */
const RISKY: ReadonlySet<McpPermission> = new Set(["mcp:landing:publish", "mcp:payment:write"]);

const OAUTH_FIELDS = ["response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "scope", "resource"];

const escape = (value: string) =>
  value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

export const CONSENT_STYLE = `
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#0f172a;background:#f8fafc}
main{max-width:30rem;margin:0 auto;padding:2.5rem 1rem}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:1.5rem}
h1{font-size:1.25rem;line-height:1.3;margin:0 0 .25rem}p{margin:.5rem 0}.muted{color:#475569;font-size:.875rem}
.who{display:flex;flex-wrap:wrap;gap:.25rem .5rem;padding:.75rem;background:#f1f5f9;border-radius:8px;margin:1rem 0;font-size:.875rem;overflow-wrap:anywhere}
fieldset{border:0;padding:0;margin:1rem 0}legend{font-weight:600;margin-bottom:.5rem}
label{display:flex;gap:.625rem;align-items:flex-start;padding:.625rem 0;border-top:1px solid #f1f5f9;cursor:pointer}
input[type=checkbox]{width:1.125rem;height:1.125rem;margin-top:.15rem;flex:none;accent-color:#2563eb}
code{font-size:.8125rem;color:#475569}
.actions{display:flex;flex-wrap:wrap;gap:.5rem;margin-top:1.25rem}
button,.btn{flex:1 1 10rem;min-height:44px;border-radius:8px;font:inherit;font-weight:600;cursor:pointer;border:1px solid #cbd5e1;background:#fff;color:#0f172a;text-align:center;text-decoration:none;padding:.625rem 1rem}
button.primary,.btn.primary{background:#2563eb;border-color:#2563eb;color:#fff}
button:focus-visible,.btn:focus-visible,input:focus-visible{outline:2px solid #2563eb;outline-offset:2px}
.redirect{font-size:.8125rem;color:#475569;overflow-wrap:anywhere}
`;

export function page(title: string, body: string, status = 200, refreshTo?: string): Response {
  const refresh = refreshTo ? `<meta http-equiv="refresh" content="0;url=${escape(refreshTo)}">` : "";
  const html = `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="same-origin">${refresh}<title>${escape(title)}</title><style>${CONSENT_STYLE}</style></head><body><main><div class="card">${body}</div></main></body></html>`;
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "same-origin" },
  });
}

function continuePage(target: string, approved: boolean): Response {
  return page(
    approved ? "Terhubung" : "Dibatalkan",
    `<h1>${approved ? "Izin diberikan" : "Permintaan ditolak"}</h1>
<p>Kembali ke aplikasi AI Anda. Jika tidak terbuka otomatis, tekan tombol di bawah.</p>
<div class="actions"><a class="btn primary" href="${escape(target)}">Kembali ke aplikasi</a></div>`,
    200,
    target,
  );
}

function errorPage(description: string, status = 400): Response {
  return page("Tidak bisa menghubungkan", `<h1>Tidak bisa menghubungkan aplikasi</h1><p>${escape(description)}</p>`, status);
}

export type ConsentView = {
  clientName: string;
  storeName: string;
  host: string;
  username: string;
  role: string;
  redirectHost: string;
  hidden: Array<[string, string]>;
  options: Array<{ permission: McpPermission; label: string; checked: boolean; locked: boolean }>;
};

function consentView(input: {
  request: AuthorizeRequest;
  params: URLSearchParams;
  session: ActiveAdminSession;
  host: string;
  storeName: string;
  offer: McpPermission[];
}): ConsentView {
  return {
    clientName: input.request.clientName,
    storeName: input.storeName,
    host: input.host,
    username: input.session.username,
    role: input.session.role,
    redirectHost: new URL(input.request.redirectUri).host,
    hidden: OAUTH_FIELDS.filter((name) => input.params.has(name)).map((name) => [name, input.params.get(name) ?? ""]),
    // PR-38: mcp:read always comes with a grant; publish starts unticked (Q-10).
    options: input.offer.map((permission) => ({
      permission,
      label: PERMISSION_LABELS[permission],
      checked: !RISKY.has(permission),
      locked: permission === "mcp:read",
    })),
  };
}

/** GET answers the consent view (rendered by `src/pages/oauth/authorize.astro`); POST records the decision. */
export async function handleAuthorize(input: {
  db: D1Database;
  request: Request;
  session: ActiveAdminSession | null;
  settings: McpStoreSettings;
  storeName: string;
  nowMs: number;
}): Promise<Response | ConsentView> {
  const { db, request, session, settings } = input;
  const url = new URL(request.url);
  if (request.method !== "GET" && request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
  if (!settings.enabled) return errorPage("MCP belum diaktifkan untuk toko ini. Pemilik toko bisa menyalakannya di Pengaturan › Developer API › MCP.", 403);

  if (request.method === "POST" && unsafeRequestVerdict(request, url) !== "allowed") return errorPage("Permintaan ditolak karena asalnya tidak dikenal.", 403);
  const form = request.method === "POST" ? await request.formData() : null;
  const params = form
    ? new URLSearchParams(OAUTH_FIELDS.filter((name) => form.has(name)).map((name) => [name, String(form.get(name))]))
    : url.searchParams;

  const check = await checkAuthorizeRequest(db, params, url.origin);
  // Never Response.redirect(): its headers are immutable, the middleware's security headers then throw
  // and the error redirect became a 500 rendered as 404 (found on demo prod, 2026-12-09).
  if (!check.ok) {
    if (check.redirect) return request.method === "POST" ? continuePage(check.redirect, false) : new Response(null, { status: 302, headers: { location: check.redirect } });
    return errorPage(check.description);
  }
  const authRequest = check.request;

  if (!session) {
    // lazy: no return-to after sign-in (/hello has no `next`); the seller signs in and reloads this tab.
    return page(
      "Masuk dulu",
      `<h1>Masuk ke toko dulu</h1><p>Untuk menghubungkan ${escape(authRequest.clientName)}, masuk ke admin toko di tab baru, lalu muat ulang halaman ini.</p>
<div class="actions"><a class="btn primary" href="/hello" target="_blank" rel="noopener">Masuk ke admin</a></div>`,
      401,
    );
  }
  if (session.mustChangePassword) return errorPage("Ganti password default di admin dulu, lalu ulangi.", 403);

  const offer = offerablePermissions(authRequest.requested, session.role, settings.offered);
  if (offer.length === 0) {
    return errorPage("Peran Anda di toko ini tidak bisa memberi izin yang diminta aplikasi.", 403);
  }

  if (!form) return consentView({ request: authRequest, params, session, host: url.host, storeName: input.storeName, offer });

  const deny = () => continuePage(errorRedirect(authRequest.redirectUri, url.origin, "access_denied", authRequest.state), false);
  if (form.get("decision") !== "approve") return deny();
  const chosen = form.getAll("permission").map(String);
  // PR-38: mcp:read always comes with a grant, when the role and store allow it.
  const permissions = MCP_PERMISSIONS.filter((permission) => (permission === "mcp:read" || chosen.includes(permission)) && offer.includes(permission));
  if (permissions.length === 0) return deny();
  const grant = await upsertGrant(db, { clientId: authRequest.clientId, username: session.username, permissions, now: new Date(input.nowMs).toISOString() });
  if (!grant.ok) return errorPage("Izin tidak bisa disimpan. Muat ulang halaman ini dan coba lagi.", 409);
  const target = await issueAuthorizationCode(db, { grantId: grant.grantId, request: authRequest, origin: url.origin, nowMs: input.nowMs });
  return continuePage(target, true);
}
