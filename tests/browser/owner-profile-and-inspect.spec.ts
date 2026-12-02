// End-to-end browser proof for:
// 1. Owner-only personal profile on /admin/profile (edit, persist, hidden + 403 for staff),
// 2. Platform console visibility (city/contact for support, gender+TTL owner-only),
// 3. Audited platform_owner read-only store admin inspection (handoff, banner,
//    default-deny on writes & provider reads, clean exit, audit event in Riwayat).
import { spawnSync } from "node:child_process";
import { expect, test, type Page } from "@playwright/test";
import { hashAdminPassword } from "../../src/lib/admin-credentials.ts";
import { newTotpSecret, totpCode } from "../../src/platform/admin/totp.ts";
import { origin, owner, PLATFORM } from "./tenants.ts";

async function seedPlatformUser(id: string, email: string, password: string, role: "platform_owner" | "platform_support"): Promise<string> {
  const secret = newTotpSecret();
  const hash = await hashAdminPassword(password);
  const sql = `INSERT INTO platform_users (id, email, password_hash, totp_secret, role, created_at) VALUES ('${id}', '${email}', '${hash}', '${secret}', '${role}', '${new Date().toISOString()}') ON CONFLICT (email) DO UPDATE SET role = excluded.role, password_hash = excluded.password_hash, totp_secret = excluded.totp_secret, totp_last_step = NULL, disabled_at = NULL`;
  const result = spawnSync(
    "npx",
    ["--no-install", "wrangler", "d1", "execute", "PLATFORM_DB", "--local", "-c", "dist/server/wrangler.dev-local.json", "--persist-to", ".wrangler/browser-test-state", "--command", sql],
    { encoding: "utf8", timeout: 60_000, env: { ...process.env, CLOUDFLARE_API_TOKEN: "", CF_API_TOKEN: "" } },
  );
  if (result.status !== 0) throw new Error(`seeding platform user ${email} failed: ${result.stderr}`);
  return secret;
}

async function signInPlatform(page: Page, email: string, password: string, secret: string) {
  const code = await totpCode(secret, Math.floor(Date.now() / 30_000));
  await page.goto(`${PLATFORM}/platform/login`);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel(/Kode/).fill(code);
  await page.getByRole("button", { name: "Masuk" }).click();
  await page.waitForURL(`${PLATFORM}/platform`);
}

async function signInSellerHello(page: Page, storeOrigin: string, username: string, password: string) {
  await page.goto(`${storeOrigin}/hello`);
  await page.getByLabel(/Email atau Username/i).fill(username);
  await page.getByLabel(/^Password$/i).fill(password);
  await page.getByRole("button", { name: /Masuk/i }).click();
}

test("owner personal profile + superadmin read-only store inspection end to end", async ({ browser }) => {
  test.setTimeout(150_000);
  const slug = "toko-beta";
  const store = origin(slug);
  const creds = owner(slug);

  // 1. Seller Owner edits personal profile on /admin/profile (1366 & 390 px, 0 overflow, 0 errors).
  const sellerCtx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const sellerPage = await sellerCtx.newPage();
  const sellerErrors: string[] = [];
  sellerPage.on("console", (msg) => msg.type() === "error" && sellerErrors.push(msg.text()));
  sellerPage.on("pageerror", (err) => sellerErrors.push(err.message));

  await signInSellerHello(sellerPage, store, creds.username, creds.password);
  await sellerPage.waitForURL(`${store}/admin/dashboard`, { timeout: 30_000 });
  await sellerPage.goto(`${store}/admin/profile`);
  await expect(sellerPage.getByRole("heading", { name: "Profil pemilik", exact: true })).toBeVisible();

  await sellerPage.locator("#ownerFirstName").fill("Ongki");
  await sellerPage.locator("#ownerLastName").fill("Ardiansyah");
  await sellerPage.locator("#ownerGender").selectOption("male");
  await sellerPage.locator("#ownerCity").fill("Surabaya");
  await sellerPage.locator("#ownerBirthPlace").fill("Malang");
  await sellerPage.locator("#ownerBirthDate").fill("1994-05-12");
  await sellerPage.locator("#ownerWhatsapp").fill("081234567890");
  await sellerPage.locator("#saveOwnerProfile").click();

  await expect(sellerPage.locator("#ownerProfileStatus")).toHaveText("Profil pemilik tersimpan.");
  await expect(sellerPage.locator("#ownerWhatsapp")).toHaveValue("6281234567890");
  await expect(sellerPage.locator("#railOwnerDisplayName")).toHaveText("Ongki Ardiansyah");

  // Reload to verify persistence + check both desktop and mobile viewports.
  await sellerPage.reload();
  await expect(sellerPage.locator("#ownerFirstName")).toHaveValue("Ongki");
  await expect(sellerPage.locator("#ownerLastName")).toHaveValue("Ardiansyah");
  await expect(sellerPage.locator("#ownerGender")).toHaveValue("male");
  await expect(sellerPage.locator("#ownerCity")).toHaveValue("Surabaya");
  await expect(sellerPage.locator("#ownerBirthPlace")).toHaveValue("Malang");
  await expect(sellerPage.locator("#ownerBirthDate")).toHaveValue("1994-05-12");
  await expect(sellerPage.locator("#ownerWhatsapp")).toHaveValue("6281234567890");
  await expect(sellerPage.locator("[data-account-plan], [data-account-plan-chip]").first()).toBeAttached();
  await expect(sellerPage.locator("#langganan-toko")).toBeVisible();
  await expect(sellerPage.locator("#langganan-toko a[href='/admin/billing']")).toBeVisible();

  for (const width of [1366, 390]) {
    await sellerPage.setViewportSize({ width, height: 900 });
    const overflow = await sellerPage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `/admin/profile at ${width}px overflows`).toBeLessThanOrEqual(0);
    await sellerPage.screenshot({ path: `test-results/owner-profile-${width}.png`, fullPage: true });
  }
  expect(sellerErrors, "owner /admin/profile console errors").toEqual([]);

  // Add a staff admin and verify staff never sees Profil Pemilik and gets 403 on the API.
  const staffUsername = `staf_prof_${Date.now().toString(36)}`;
  const staffTemp = "staf-temp-password-1";
  const staffPass = "staf-new-password-123";
  const createdStaff = await sellerPage.evaluate(
    async ({ username, password }) => {
      const res = await fetch("/api/admin/access", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ display_name: "Staf Admin", username, role: "admin", password }),
      });
      return res.status;
    },
    { username: staffUsername, password: staffTemp },
  );
  expect(createdStaff).toBe(201);
  await sellerCtx.close();

  const staffCtx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const staffPage = await staffCtx.newPage();
  await signInSellerHello(staffPage, store, staffUsername, staffTemp);
  await staffPage.waitForURL(`${store}/admin/profile`, { timeout: 30_000 });
  await staffPage.locator("#currentPassword").fill(staffTemp);
  await staffPage.locator("#newPassword").fill(staffPass);
  await staffPage.locator("#confirmPassword").fill(staffPass);
  await staffPage.getByRole("button", { name: "Simpan Profil" }).click();
  await staffPage.waitForURL(`${store}/hello`, { timeout: 15_000 });

  await signInSellerHello(staffPage, store, staffUsername, staffPass);
  await staffPage.waitForURL(`${store}/admin/dashboard`, { timeout: 30_000 });
  await staffPage.goto(`${store}/admin/profile`);
  await expect(staffPage.locator("#ownerProfileForm")).toHaveCount(0);
  const staffApiStatuses = await staffPage.evaluate(async () => {
    const g = await fetch("/api/admin/owner-profile", { headers: { Accept: "application/json" } });
    const p = await fetch("/api/admin/owner-profile", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ first_name: "Hacked" }),
    });
    return { get: g.status, put: p.status };
  });
  expect(staffApiStatuses).toEqual({ get: 403, put: 403 });
  await staffCtx.close();

  // 2. Platform Support sees city/contact, NEVER gender/birth or the inspect action.
  const supportEmail = "inspect-support@console.local.test";
  const supportPass = "support-inspect-pass-1";
  const supportSecret = await seedPlatformUser("pu_inspect_support", supportEmail, supportPass, "platform_support");

  const supportCtx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const supportPage = await supportCtx.newPage();
  await signInPlatform(supportPage, supportEmail, supportPass, supportSecret);
  await supportPage.goto(`${PLATFORM}/platform/tenants?q=surabaya`);
  await supportPage.locator('a[href^="/platform/tenants/"]:visible', { hasText: slug }).first().click();
  await expect(supportPage.getByRole("heading", { level: 1, name: slug, exact: true })).toBeVisible();
  await expect(supportPage.getByText("Ongki Ardiansyah")).toBeVisible();
  await expect(supportPage.getByText("Surabaya")).toBeVisible();
  await expect(supportPage.getByText("Laki-laki")).toHaveCount(0);
  await expect(supportPage.getByText("Malang, 12 Mei 1994")).toHaveCount(0);
  await expect(supportPage.getByRole("button", { name: /Pantau admin toko/ })).toHaveCount(0);

  const tenantId = supportPage.url().split("/platform/tenants/")[1].split(/[?#]/)[0];
  const supportInspectStatus = await supportPage.evaluate(async (id) => {
    const res = await fetch(`/api/platform/tenants/${encodeURIComponent(id)}/inspect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "Coba bypass support" }),
    });
    return res.status;
  }, tenantId);
  expect(supportInspectStatus).toBe(403);
  await supportCtx.close();

  // 3. Platform Owner sees full personal profile and launches Read-Only Inspection!
  const ownerEmail = "inspect-owner@console.local.test";
  const ownerPass = "owner-inspect-pass-1";
  const ownerSecret = await seedPlatformUser("pu_inspect_owner", ownerEmail, ownerPass, "platform_owner");

  const platCtx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const platPage = await platCtx.newPage();
  const platErrors: string[] = [];
  platPage.on("console", (msg) => msg.type() === "error" && platErrors.push(msg.text()));
  platPage.on("pageerror", (err) => platErrors.push(err.message));

  await signInPlatform(platPage, ownerEmail, ownerPass, ownerSecret);
  await platPage.goto(`${PLATFORM}/platform/tenants/${tenantId}`);
  await platPage.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
  await expect(platPage.getByText("Ongki Ardiansyah")).toBeVisible();
  await expect(platPage.getByText("Laki-laki")).toBeVisible();
  await expect(platPage.getByText("Malang, 12 Mei 1994")).toBeVisible();
  await platPage.screenshot({ path: "test-results/platform-tenant-detail-owner-1366.png", fullPage: true });

  await platPage.getByRole("button", { name: "Pantau admin toko (read-only)" }).click();
  const dialog = platPage.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const auditReason = "Cek kepatuhan produk dan pastikan tidak menjual barang berbahaya";
  await dialog.locator("#inspectReason").fill(auditReason);

  const [inspectPage] = await Promise.all([
    platCtx.waitForEvent("page"),
    dialog.getByRole("button", { name: "Buka mode pantau" }).click(),
  ]);
  const inspectErrors: string[] = [];
  inspectPage.on("console", (msg) => msg.type() === "error" && inspectErrors.push(msg.text()));
  inspectPage.on("pageerror", (err) => inspectErrors.push(err.message));

  await inspectPage.waitForURL(`${store}/admin/products`, { timeout: 30_000 });
  await expect(inspectPage.locator("#inspectNotice")).toBeVisible();
  await expect(inspectPage.locator("#inspectNotice")).toContainText("Mode pantau platform (read-only)");
  await expect(inspectPage.locator("#inspectNotice")).toContainText(ownerEmail);
  await expect(inspectPage.getByRole("button", { name: "Menu akun (Mode Pantau)" })).toBeVisible();

  for (const width of [1366, 390]) {
    await inspectPage.setViewportSize({ width, height: 900 });
    const overflow = await inspectPage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `inspected /admin/products at ${width}px overflows`).toBeLessThanOrEqual(0);
    await inspectPage.screenshot({ path: `test-results/inspect-seller-products-${width}.png`, fullPage: true });
  }

  // Visit /admin/orders, /admin/payments (reconciliation read), and /admin/profile: all load with 0 console errors.
  await inspectPage.setViewportSize({ width: 1366, height: 900 });
  await inspectPage.goto(`${store}/admin/orders`);
  await expect(inspectPage.locator("#inspectNotice")).toBeVisible();
  await inspectPage.goto(`${store}/admin/payments`);
  await expect(inspectPage.locator("#inspectNotice")).toBeVisible();
  const paymentsReadStatus = await inspectPage.evaluate(async () => {
    const [reconcile, billing, domainsList, twoStep] = await Promise.all([
      fetch("/api/admin/payment-reconciliation?status=pending", { headers: { Accept: "application/json" } }),
      fetch("/api/admin/billing", { headers: { Accept: "application/json" } }),
      fetch("/api/admin/domains", { headers: { Accept: "application/json" } }),
      fetch("/api/admin/profile/two-step", { headers: { Accept: "application/json" } }),
    ]);
    return {
      reconcile: reconcile.status,
      billing: billing.status,
      domainsList: domainsList.status,
      twoStep: twoStep.status,
    };
  });
  expect(paymentsReadStatus).toEqual({ reconcile: 200, billing: 200, domainsList: 200, twoStep: 200 });

  await inspectPage.goto(`${store}/admin/profile`);
  await expect(inspectPage.locator("#inspectNotice")).toBeVisible();
  await expect(inspectPage.locator("#ownerFirstName")).toHaveValue("Ongki");
  await expect(inspectPage.locator("#saveOwnerProfile")).toBeDisabled();
  await expect(inspectPage.locator("#profileForm")).toHaveCount(0);
  await inspectPage.screenshot({ path: "test-results/inspect-seller-profile-1366.png", fullPage: true });
  expect(inspectErrors, "inspected seller admin console errors").toEqual([]);

  // Server refuses every write, provider-spending GET, domain refresh GET, and bulk PII CSV export in read-only inspect mode!
  const refusals = await inspectPage.evaluate(async () => {
    const call = async (url: string, init?: RequestInit) => {
      const res = await fetch(url, init);
      const json = (await res.json().catch(() => ({}))) as { code?: string };
      return { status: res.status, code: json.code };
    };
    return {
      putOwner: await call("/api/admin/owner-profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ first_name: "Ubah" }),
      }),
      postProduct: await call("/api/admin/products", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Ilegal" }),
      }),
      getLocations: await call("/api/locations?q=surabaya"),
      getDomainRefresh: await call("/api/admin/domains/toko.example.com"),
      getOrdersExport: await call("/api/admin/orders/export?kind=orders"),
    };
  });
  expect(refusals.putOwner).toEqual({ status: 403, code: "READ_ONLY_INSPECT" });
  expect(refusals.postProduct).toEqual({ status: 403, code: "READ_ONLY_INSPECT" });
  expect(refusals.getLocations).toEqual({ status: 403, code: "READ_ONLY_INSPECT" });
  expect(refusals.getDomainRefresh).toEqual({ status: 403, code: "READ_ONLY_INSPECT" });
  expect(refusals.getOrdersExport).toEqual({ status: 403, code: "READ_ONLY_INSPECT" });

  // Exit read-only inspect mode cleanly via the banner button.
  await inspectPage.locator("#inspectNotice").getByRole("button", { name: "Keluar mode pantau" }).click();
  await inspectPage.waitForURL(`${store}/hello`, { timeout: 15_000 });
  await inspectPage.goto(`${store}/admin/products`);
  await expect(inspectPage, "inspect cookie cleared after exit").toHaveURL(/\/hello/);
  await inspectPage.close();

  // Back in platform console: Riwayat records the audited inspection event.
  await platPage.goto(`${PLATFORM}/platform/tenants/${tenantId}`);
  await expect(platPage.getByText("Mode pantau admin toko (read-only) dibuka")).toBeVisible();
  await expect(platPage.getByText(auditReason)).toBeVisible();
  expect(platErrors, "platform console errors").toEqual([]);
  await platCtx.close();
});
