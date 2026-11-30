// T-52 (UX-4, UX-7…UX-10): the platform console in a real browser — sign in
// with password + TOTP, open every menu at 390 and 1366 px with no console
// error and no horizontal overflow, add a support member, and see support
// refused the team screen. Local only: workerd, local D1.
import { spawnSync } from "node:child_process";
import { expect, test, type Page } from "@playwright/test";
import { hashAdminPassword } from "../../src/lib/admin-credentials.ts";
import { newTotpSecret, totpCode } from "../../src/platform/admin/totp.ts";
import { PLATFORM } from "./tenants.ts";

const OWNER = { email: "owner@console.local.test", password: "console-owner-password-1" };

async function createOwner(): Promise<string> {
  const secret = newTotpSecret();
  const hash = await hashAdminPassword(OWNER.password);
  const sql = `INSERT INTO platform_users (id, email, password_hash, totp_secret, role, created_at) VALUES ('pu_console_owner', '${OWNER.email}', '${hash}', '${secret}', 'platform_owner', '${new Date().toISOString()}') ON CONFLICT (email) DO UPDATE SET password_hash = excluded.password_hash, totp_secret = excluded.totp_secret, totp_last_step = NULL, disabled_at = NULL`;
  const result = spawnSync(
    "npx",
    ["--no-install", "wrangler", "d1", "execute", "PLATFORM_DB", "--local", "-c", "dist/server/wrangler.dev-local.json", "--persist-to", ".wrangler/browser-test-state", "--command", sql],
    { encoding: "utf8", timeout: 60_000, env: { ...process.env, CLOUDFLARE_API_TOKEN: "", CF_API_TOKEN: "" } },
  );
  if (result.status !== 0) throw new Error(`creating the platform owner failed: ${result.stderr}`);
  return secret;
}

/** A code from a step no earlier sign-in used (each step signs in once). */
async function freshCode(secret: string, used: Set<number>): Promise<string> {
  let step = Math.floor(Date.now() / 30_000);
  while (used.has(step)) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    step = Math.floor(Date.now() / 30_000);
  }
  used.add(step);
  return totpCode(secret, step);
}

async function signIn(page: Page, email: string, password: string, code: string) {
  await page.goto(`${PLATFORM}/platform/login`);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel(/Kode/).fill(code);
  await page.getByRole("button", { name: "Masuk" }).click();
  await page.waitForURL(`${PLATFORM}/platform`);
}

// `heading` is the page header (h2, AdminPageHeader); the topbar carries the h1, as in the seller admin.
const MENUS = [
  { name: "Ringkasan", path: "/platform", heading: "Ringkasan platform" },
  { name: "Toko", path: "/platform/tenants", heading: "Toko" },
  { name: "Domain", path: "/platform/domains", heading: "Domain sendiri" },
  { name: "Tagihan", path: "/platform/billing", heading: "Tagihan" },
  { name: "Kesehatan", path: "/platform/health", heading: "Kesehatan platform" },
  { name: "Aktivitas", path: "/platform/activity", heading: "Aktivitas" },
  { name: "Tim", path: "/platform/team", heading: "Tim platform" },
  { name: "Keamanan akun", path: "/platform/account", heading: "Keamanan akun" },
];

test("platform console: every menu at 390 and 1366 px, team add, support refused", async ({ browser }) => {
  test.setTimeout(120_000);
  const secret = await createOwner();
  // One owner sign-in: a TOTP step signs in once, so a second sign-in would wait up to 30 s.
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  page.on("pageerror", (error) => errors.push(error.message));
  await signIn(page, OWNER.email, OWNER.password, await freshCode(secret, new Set()));
  for (const width of [1366, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const menu of MENUS) {
      await page.goto(`${PLATFORM}${menu.path}`);
      await expect(page.getByRole("heading", { level: 1, name: menu.heading, exact: true })).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `${menu.path} at ${width}px overflows`).toBeLessThanOrEqual(0);
      await page.screenshot({ path: `test-results/console-${width}-${menu.path.replace(/\//g, "_") || "root"}.png`, fullPage: true });
    }
    // The seller-only scroll pad never reaches the platform sidebar: a sidebar click here leaves it unset.
    if (width === 1366) {
      await page.locator('[data-sidebar="content"] a[href="/platform/activity"]').click();
      await page.waitForURL(`${PLATFORM}/platform/activity`);
      expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--sidebar-restore-pad").trim())).toBe("");
      // The footer is in flow (REVIEW-2026-11-28 F-4): the menu needs no room under a floating card.
      await expect(page.locator('[data-sidebar="content"]')).toHaveCSS("padding-bottom", "12px");
      await expect(page.locator('[data-sidebar="footer"]')).not.toHaveCSS("position", "absolute");
    }
    // The current page is marked in the navigation (sidebar on desktop, bottom bar on a phone).
    await page.goto(`${PLATFORM}/platform/billing`);
    await expect(page.locator('a[aria-current="page"]:visible').first()).toContainText("Tagihan");
    // Health page exposes launch-readiness items and owner-only alert webhook test button.
    await page.goto(`${PLATFORM}/platform/health`);
    await expect(page.locator("#platformConfig")).toContainText("Kontak publik (/kontak)");
    await expect(page.locator("#platformConfig")).toContainText("Email akun seller");
    await expect(page.getByRole("button", { name: "Kirim uji notifikasi" })).toBeVisible();
    // A seeded store opens from the list and shows registrant profile card.
    await page.goto(`${PLATFORM}/platform/tenants?q=toko-alfa`);
    await page.locator('a[href^="/platform/tenants/"]:visible', { hasText: "toko-alfa" }).first().click();
    await expect(page.getByRole("heading", { level: 1, name: "toko-alfa", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Profil pendaftar & pemilik toko" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Tagihan langganan" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Beri langganan" })).toBeVisible();
  }
  expect(errors, "console errors").toEqual([]);

  // Account dropdown menu opens and navigates to /platform/account.
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.getByRole("button", { name: /Menu akun/ }).click();
  await page.getByRole("menuitem", { name: "Ganti password" }).click();
  await page.waitForURL(`${PLATFORM}/platform/account`);
  await expect(page.getByRole("heading", { level: 1, name: "Keamanan akun", exact: true })).toBeVisible();
  // ⌘K jumps to a menu.
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog").getByPlaceholder(/Ketik menu/).fill("aktivitas");
  await page.keyboard.press("Enter");
  await page.waitForURL(`${PLATFORM}/platform/activity`);

  await page.goto(`${PLATFORM}/platform/team`);
  const supportEmail = `cs-${Date.now()}@console.local.test`;
  // The role dropdown inside the dialog opens and picks (it did not, under a Base UI Select).
  const ownerEmail = `owner-${Date.now()}@console.local.test`;
  await page.getByRole("button", { name: "Tambah anggota" }).click();
  const add = page.getByRole("dialog");
  await add.getByLabel("Email", { exact: true }).fill(ownerEmail);
  await page.locator("#memberRole").click();
  await page.getByRole("menuitemradio", { name: /^Owner/ }).click();
  await expect(page.locator("#memberRole")).toContainText("Owner");
  await add.getByLabel(/Password awal/).fill("second-owner-password");
  await add.getByRole("button", { name: "Tambah", exact: true }).click();
  await expect(page.locator("#enrolment")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Selesai" }).click();
  await page.waitForLoadState("load");
  await expect(page.locator("#teamTable tbody tr", { hasText: ownerEmail })).toContainText("Owner");

  // Change that owner to Support from the row menu, then add a support member.
  await page.locator("#teamTable tbody tr", { hasText: ownerEmail }).getByRole("button", { name: /Aksi untuk/ }).click();
  await page.getByRole("menuitem", { name: "Ubah peran" }).click();
  await page.locator("#memberRoleEdit").click();
  await page.getByRole("menuitemradio", { name: /^Support/ }).click();
  await expect(page.getByRole("menu"), "a pick closes the role list").toHaveCount(0);
  await page.getByRole("dialog").getByRole("button", { name: "Simpan peran" }).click();
  await expect(page.locator("#teamTable tbody tr", { hasText: ownerEmail })).toContainText("Support");

  await page.getByRole("button", { name: "Tambah anggota" }).click();
  await add.getByLabel("Email", { exact: true }).fill(supportEmail);
  await add.getByLabel(/Password awal/).fill("support-password-123");
  await add.getByRole("button", { name: "Tambah", exact: true }).click();
  await expect(page.locator("#enrolment")).toBeVisible();
  const supportSecret = (await page.locator("#enrolSecret").textContent())!.trim();
  await context.close();

  const supportContext = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const supportPage = await supportContext.newPage();
  await signIn(supportPage, supportEmail, "support-password-123", await freshCode(supportSecret, new Set()));
  await expect(supportPage.locator('a[href="/platform/team"]')).toHaveCount(0);
  const response = await supportPage.goto(`${PLATFORM}/platform/team`);
  expect(response?.status()).toBe(403);
  await expect(supportPage.getByRole("alert").filter({ hasText: "hanya untuk owner platform" })).toBeVisible();
  expect((await supportPage.request.get(`${PLATFORM}/api/platform/team`)).status()).toBe(403);
  expect((await supportPage.request.post(`${PLATFORM}/api/platform/health/test-alert`, { headers: { origin: PLATFORM } })).status()).toBe(403);

  // Support can open /platform/account and submit the hydrated password change form.
  await supportPage.goto(`${PLATFORM}/platform/account`);
  await expect(supportPage.getByRole("heading", { level: 1, name: "Keamanan akun", exact: true })).toBeVisible();
  await supportPage.getByLabel("Password sekarang").fill("wrong-current-password");
  await supportPage.getByLabel(/Password baru/).fill("brand-new-support-pass-1");
  await supportPage.getByLabel("Ulangi password baru").fill("brand-new-support-pass-1");
  await supportPage.getByLabel(/Kode autentikator/).fill("000000");
  await supportPage.getByRole("button", { name: "Ganti password" }).click();
  await expect(supportPage.getByRole("alert").filter({ hasText: /salah/i })).toBeVisible();
  await supportContext.close();

  // Public forgotten-password door reachable from /platform/login at 1366 & 390 px with zero overflow.
  const anonContext = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const anonPage = await anonContext.newPage();
  const anonErrors: string[] = [];
  anonPage.on("console", (message) => message.type() === "error" && anonErrors.push(message.text()));
  anonPage.on("pageerror", (error) => anonErrors.push(error.message));
  await anonPage.goto(`${PLATFORM}/platform/login`);
  await anonPage.getByRole("link", { name: "Lupa password?" }).click();
  await anonPage.waitForURL(`${PLATFORM}/platform/reset-password`);
  await expect(anonPage.getByLabel("Email akun platform")).toBeVisible();
  for (const width of [1366, 390]) {
    await anonPage.setViewportSize({ width, height: 900 });
    const overflow = await anonPage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `/platform/reset-password at ${width}px overflows`).toBeLessThanOrEqual(0);
  }
  expect(anonErrors, "reset-password console errors").toEqual([]);
  // Privacy policy v0.2 is live by default while v0.1 stays served verbatim via ?v=0.1.
  await anonPage.goto(`${PLATFORM}/privasi`);
  await expect(anonPage.locator("article.legal")).toContainText("AutoLaris (tagihan langganan adsbook.id)");
  await expect(anonPage.locator("article.legal")).toContainText("TikTok");
  await anonPage.goto(`${PLATFORM}/privasi?v=0.1`);
  await expect(anonPage.locator("article.legal")).toContainText("DRAFT v0.1");
  await anonContext.close();
});
