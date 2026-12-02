// Admin dashboard SSR, single-fetch rankings, URL filter persistence, CLS,
// and responsive layout checks across desktop (1366) and phone (390).
import { expect, test, type Page } from "@playwright/test";
import { origin, owner } from "./tenants.ts";

const STORE = origin("toko-alfa");

async function signIn(page: Page) {
  const { username, password } = owner("toko-alfa");
  await page.goto(`${STORE}/hello`);
  await page.getByLabel("Email atau username").fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Masuk" }).click();
  await page.waitForURL(/\/admin\//);
}

test("dashboard SSR renders KPIs with low CLS, single-fetch rankings, and URL-persistent filters", async ({ browser }) => {
  const desktop = await browser.newContext({ viewport: { width: 1366, height: 860 } });
  await desktop.addInitScript(() => {
    (window as unknown as { __cls: number }).__cls = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as unknown as Array<{ value: number; hadRecentInput: boolean }>) {
        if (!entry.hadRecentInput) (window as unknown as { __cls: number }).__cls += entry.value;
      }
    }).observe({ type: "layout-shift", buffered: true });
  });

  const page = await desktop.newPage();
  const errors: string[] = [];
  const apiHits: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("request", (request) => {
    const url = request.url();
    if (url.includes("/api/admin/analytics") || url.includes("/api/admin/insights")) {
      apiHits.push(url);
    }
  });

  await signIn(page);

  // Verify raw SSR HTML already ships KPI cards without waiting for client fetch.
  const response = await page.goto(`${STORE}/admin/dashboard`);
  expect(response?.status()).toBe(200);
  const ssrHtml = await response!.text();
  expect(ssrHtml).toContain("Revenue");
  expect(ssrHtml).toContain("Sales funnel");
  expect(ssrHtml).toContain("WIB");
  expect(ssrHtml).toContain("56.832");

  await page.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(300);

  // Initial load hydrates from SSR props without firing redundant analytics/insights fetches.
  expect(apiHits, "SSR dashboard does not refetch analytics or insights on first load").toEqual([]);

  const cls = await page.evaluate(() => (window as unknown as { __cls: number }).__cls);
  expect(cls, "dashboard cumulative layout shift").toBeLessThanOrEqual(0.01);

  // Funnel steps are deep links to their operational queues.
  await expect(page.getByRole("link", { name: /Leads/ })).toHaveAttribute("href", /\/admin\/orders\/abandoned/);
  await expect(page.getByRole("link", { name: /Orders/ })).toHaveAttribute("href", /\/admin\/orders\?/);
  await expect(page.getByRole("link", { name: /Shipped/ })).toHaveAttribute("href", /\/admin\/shipping/);

  // Zero horizontal overflow on desktop.
  const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(desktopOverflow, "no horizontal overflow at 1366px").toBeLessThanOrEqual(0);

  if (process.env.DASHBOARD_SHOT_DIR) {
    await page.screenshot({ path: `${process.env.DASHBOARD_SHOT_DIR}/admin-dashboard-1366.png`, fullPage: true });
    await page.getByRole("heading", { name: "Sales funnel" }).scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${process.env.DASHBOARD_SHOT_DIR}/admin-dashboard-1366-lower.png`, fullPage: true });
  }

  // Switching quick range pill (Pluang pattern) updates URL query in one click.
  await page.locator('[aria-label="Rentang waktu cepat"]').getByRole("radio", { name: "7H" }).click();
  await page.waitForFunction(() => new URL(window.location.href).searchParams.get("preset") === "7d");
  await page.waitForLoadState("networkidle");

  // Switching preset & compare updates URL query and uses the single combined endpoint.
  await page.locator("section[aria-label='Date range dan pembanding'] button").first().click();
  await page.locator('[data-slot="popover-content"]').getByRole("button", { name: "Kemarin", exact: true }).click();
  await page.waitForFunction(() => new URL(window.location.href).searchParams.get("preset") === "yesterday");
  await page.waitForLoadState("networkidle");

  expect(apiHits.some((u) => u.includes("/api/admin/analytics") && u.includes("include=rankings"))).toBe(true);
  expect(apiHits.some((u) => u.includes("/api/admin/insights")), "no legacy split /api/admin/insights calls").toBe(false);

  // Reloading preserves the selected filter from the URL.
  await page.reload();
  await page.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
  await expect(page.locator("section[aria-label='Date range dan pembanding'] button").first()).toContainText("Kemarin");

  expect(errors, "no console or page errors on desktop").toEqual([]);
  await desktop.close();

  // Phone viewport (390px): zero overflow, zero errors, readable layout + 4 quick actions above fold.
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mPage = await mobile.newPage();
  const mobileErrors: string[] = [];
  mPage.on("pageerror", (error) => mobileErrors.push(String(error)));
  mPage.on("console", (message) => {
    if (message.type() === "error") mobileErrors.push(message.text());
  });
  await signIn(mPage);
  await mPage.goto(`${STORE}/admin/dashboard`);
  await mPage.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
  await mPage.waitForLoadState("networkidle");
  await mPage.waitForTimeout(300);

  if (process.env.DASHBOARD_SHOT_DIR) {
    await mPage.screenshot({ path: `${process.env.DASHBOARD_SHOT_DIR}/admin-dashboard-390-top.png` });
  }

  await expect(mPage.locator("[data-mobile-quick-actions] > *")).toHaveCount(4);
  await expect(mPage.locator('[data-mobile-quick-actions] a[href="/admin/check/ongkir"]')).toBeVisible();
  await expect(mPage.locator("[data-mobile-quick-actions]").getByRole("button", { name: "Bagikan link toko" })).toBeVisible();
  // Tap-friendly (i) Popover on KPI metric opens and closes cleanly on phone.
  await mPage.getByRole("button", { name: "Penjelasan RTS rate" }).click();
  await expect(mPage.locator('[data-slot="popover-content"]')).toContainText("Retur dibagi kiriman yang sudah selesai");
  if (process.env.DASHBOARD_SHOT_DIR) {
    await mPage.screenshot({ path: `${process.env.DASHBOARD_SHOT_DIR}/admin-dashboard-390-popover.png` });
  }
  await mPage.keyboard.press("Escape");
  await expect(mPage.locator('[data-slot="popover-content"]')).toHaveCount(0);
  const mobileOverflow = await mPage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(mobileOverflow, "no horizontal overflow at 390px").toBeLessThanOrEqual(0);

  if (process.env.DASHBOARD_SHOT_DIR) {
    await mPage.screenshot({ path: `${process.env.DASHBOARD_SHOT_DIR}/admin-dashboard-390.png`, fullPage: true });
    await mPage.getByRole("heading", { name: "Sales funnel" }).scrollIntoViewIfNeeded();
    await mPage.waitForTimeout(150);
    await mPage.screenshot({ path: `${process.env.DASHBOARD_SHOT_DIR}/admin-dashboard-390-lower.png`, fullPage: true });
  }

  expect(mobileErrors, "no console or page errors on mobile").toEqual([]);
  await mobile.close();
});

test("section rails, split pages, resi tracking, and sidebar tree menus work across desktop and phone", async ({ browser }) => {
  const desktop = await browser.newContext({ viewport: { width: 1366, height: 860 } });
  const page = await desktop.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await signIn(page);

  // Rail-backed workspaces keep the desktop sidebar flat (zero menu-sub), while
  // Ekspedisi & Kebijakan COD live under Pengiriman's desktop tree (1 menu-sub).
  const railChecks = [
    { path: "/admin/expeditions", rail: "expeditions", ssrToken: "Daftar ekspedisi", shot: "v2-expeditions-1366.png", expectedSubMenus: 1 },
    { path: "/admin/expeditions/cod-policy", rail: "expeditions", ssrToken: "Kebijakan COD per provinsi", shot: "v2-expeditions-cod-1366.png", expectedSubMenus: 1 },
    { path: "/admin/check", rail: "check", ssrToken: "Riwayat penerima (RTS)", shot: "v2-check-wa-1366.png", expectedSubMenus: 1 },
    { path: "/admin/check/ongkir", rail: "check", ssrToken: "Cek ongkir", shot: "v2-check-ongkir-1366.png", expectedSubMenus: 1 },
    { path: "/admin/check/resi", rail: "check", ssrToken: "Lacak pengiriman", shot: "v2-check-resi-1366.png", expectedSubMenus: 1 },
    { path: "/admin/payments", rail: "payments", ssrToken: "Konfigurasi checkout AutoLaris", shot: "v2-payments-methods-1366.png", expectedSubMenus: 0 },
    { path: "/admin/payments/channels", rail: "payments", ssrToken: "Channel AutoLaris", shot: "v2-payments-channels-1366.png", expectedSubMenus: 0 },
    { path: "/admin/payments/fees", rail: "payments", ssrToken: "Kebijakan biaya transaksi", shot: "v2-payments-fees-1366.png", expectedSubMenus: 0 },
    { path: "/admin/payments/banks", rail: "payments", ssrToken: "Rekening transfer manual", shot: "v2-payments-banks-1366.png", expectedSubMenus: 0 },
    { path: "/admin/balance", rail: "payments", ssrToken: "Verifikasi pembayaran AutoLaris", shot: "", expectedSubMenus: 0 },
    { path: "/admin/analytics", rail: "analytics", ssrToken: "Periode terpilih", shot: "", expectedSubMenus: 0 },
    { path: "/admin/ads", rail: "ads", ssrToken: 'data-ssr-ready="1"', shot: "", expectedSubMenus: 0 },
  ];

  for (const item of railChecks) {
    const response = await page.goto(`${STORE}${item.path}`);
    expect(response?.status(), `${item.path} status`).toBe(200);
    const html = await response!.text();
    expect(html, `${item.path} SSR content`).toContain(item.ssrToken);
    await page.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
    await page.waitForLoadState("networkidle");

    expect(await page.locator('[data-sidebar="menu-sub"]').count(), `${item.path}: expected sidebar submenu count`).toBe(item.expectedSubMenus);
    await expect(page.locator(`[data-section-rail="${item.rail}"]`)).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${item.path} no overflow at 1366px`).toBeLessThanOrEqual(0);
    if (process.env.DASHBOARD_SHOT_DIR && item.shot) {
      await page.screenshot({ path: `${process.env.DASHBOARD_SHOT_DIR}/${item.shot}`, fullPage: true });
    }
  }

  // Cek resi: tracking the seeded dispatched order INV-10001 returns live Mengantar history + local order link.
  await page.goto(`${STORE}/admin/check/resi`);
  await page.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
  await page.locator("#check-resi-input").fill("INV-10001");
  await page.getByRole("button", { name: "Lacak resi" }).click();
  await expect(page.getByText(/Pesanan INV-10001/)).toBeVisible();
  await expect(page.getByRole("link", { name: /Buka detail order/ })).toHaveAttribute("href", "/admin/orders/INV-10001");
  if (process.env.DASHBOARD_SHOT_DIR) {
    await page.screenshot({ path: `${process.env.DASHBOARD_SHOT_DIR}/v2-check-resi-result-1366.png`, fullPage: true });
  }

  // Pesanan and Katalog use desktop sidebar tree sub-menus (not in-page tabs).
  for (const tree of [
    { path: "/admin/orders", childHref: "/admin/orders/abandoned" },
    { path: "/admin/products", childHref: "/admin/landing-pages" },
  ]) {
    await page.goto(`${STORE}${tree.path}`);
    await page.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
    await expect(page.locator(`[data-sidebar="menu-sub"] a[href="${tree.childHref}"]`)).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${tree.path} no overflow at 1366px`).toBeLessThanOrEqual(0);
  }

  // Profile: SSR pre-fills username & integration status without client flicker, zero overflow.
  const profileResponse = await page.goto(`${STORE}/admin/profile`);
  expect(profileResponse?.status()).toBe(200);
  const profileHtml = await profileResponse!.text();
  expect(profileHtml).toContain('data-ssr-ready="1"');
  expect(profileHtml).toContain(owner("toko-alfa").username);
  await page.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
  await page.waitForLoadState("networkidle");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  if (process.env.DASHBOARD_SHOT_DIR) {
    await page.screenshot({ path: `${process.env.DASHBOARD_SHOT_DIR}/profile-1366.png`, fullPage: true });
    await page.goto(`${STORE}/admin/profile?tab=mengantar`);
    await page.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
    await page.screenshot({ path: `${process.env.DASHBOARD_SHOT_DIR}/profile-1366-lower.png`, fullPage: true });
  }

  expect(errors, "no console or page errors on desktop panels").toEqual([]);
  await desktop.close();

  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mPage = await mobile.newPage();
  const mobileErrors: string[] = [];
  mPage.on("pageerror", (error) => mobileErrors.push(String(error)));
  mPage.on("console", (message) => {
    if (message.type() === "error") mobileErrors.push(message.text());
  });
  await signIn(mPage);
  for (const path of ["/admin/expeditions", "/admin/expeditions/cod-policy", "/admin/payments", "/admin/payments/banks", "/admin/check", "/admin/check/resi", "/admin/profile"]) {
    await mPage.goto(`${STORE}${path}`);
    await mPage.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
    await mPage.waitForLoadState("networkidle");
    const overflow = await mPage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${path} no overflow at 390px`).toBeLessThanOrEqual(0);
    if (process.env.DASHBOARD_SHOT_DIR && (path === "/admin/profile")) {
      await mPage.screenshot({ path: `${process.env.DASHBOARD_SHOT_DIR}/profile-390.png`, fullPage: true });
    }
  }
  expect(mobileErrors, "no console or page errors on mobile panels").toEqual([]);
  await mobile.close();
});
