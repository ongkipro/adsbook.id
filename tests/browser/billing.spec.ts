// T-50 (UX-6, ADR-041): the subscription journey in a real browser at 390 and
// 1280 px — a fresh store in Preview Mode, an Option A QRIS invoice paid at the
// AutoLaris stand-in and credited only by the Advice check, the store going
// live, then lapsing past its grace while the owner can still sign in and renew
// by Virtual Account. Local only: workerd, local D1, provider stand-ins.
import { spawnSync } from "node:child_process";
import { expect, test, type Page } from "@playwright/test";
import { PORT } from "../../playwright.config.ts";
import { origin, owner } from "./tenants.ts";

const PROVIDERS = `http://127.0.0.1:${PORT + 1}`;

function seedPreviewStore(slug: string) {
  const seed = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "scripts/dev-seed.ts", `--platform=http://app.localhost:${PORT}`, `--slug=${slug}`, "--store-name=Toko Langganan", "--preview"],
    { encoding: "utf8", timeout: 180_000 },
  );
  if (seed.status !== 0) throw new Error(`seeding ${slug} failed: ${seed.stderr || seed.stdout}`);
}

/** Moves the store past its grace on the local control plane (the clock is the only lever). */
function updateTenantSql(command: string) {
  const result = spawnSync(
    "npx",
    ["--no-install", "wrangler", "d1", "execute", "PLATFORM_DB", "--local", "-c", "dist/server/wrangler.dev-local.json", "--persist-to", ".wrangler/browser-test-state",
      "--command", command],
    { encoding: "utf8", timeout: 60_000, env: { ...process.env, CLOUDFLARE_API_TOKEN: "", CF_API_TOKEN: "" } },
  );
  if (result.status !== 0) throw new Error(`d1 execute failed: ${result.stderr}`);
}

function lapse(slug: string) {
  updateTenantSql(`UPDATE tenants SET subscription_ends_at = '2026-01-01T00:00:00.000Z', grace_ends_at = '2026-01-03T00:00:00.000Z', cache_version = cache_version + 1 WHERE slug = '${slug}'`);
}

function setDemo(slug: string, enabled: boolean) {
  updateTenantSql(`UPDATE tenants SET is_demo = ${enabled ? 1 : 0}, cache_version = cache_version + 1 WHERE slug = '${slug}'`);
}

/** Pays the newest unpaid instruction at the stand-in, as a buyer's bank would. */
async function payAtProvider(page: Page, total: number) {
  const held = (await (await page.request.get(`${PROVIDERS}/__dev/autolaris/payments`)).json()) as Array<{ transaction_id: string; paid: boolean; total: number }>;
  const match = held.filter((payment) => !payment.paid && payment.total === total).at(-1);
  expect(match, "the stand-in holds the instruction").toBeTruthy();
  await page.request.post(`${PROVIDERS}/__dev/autolaris/pay?transaction_id=${encodeURIComponent(match!.transaction_id)}`);
}

async function signIn(page: Page, base: string, slug: string) {
  const { username, password } = owner(slug);
  await page.goto(`${base}/hello`);
  await page.getByLabel("Email atau username").fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Masuk" }).click();
  await expect(page).toHaveURL(new RegExp(`^${base}/admin`));
}

const totalOf = async (page: Page) => Number((await page.locator("[data-invoice-total]").innerText()).replace(/\D/g, ""));

for (const width of [390, 1280]) {
  test(`T-50 at ${width}px: preview → pay QRIS → live → lapse → owner renews by VA`, async ({ page, browser }) => {
    const slug = `langganan-${width}`;
    seedPreviewStore(slug);
    const base = origin(slug);
    await page.setViewportSize({ width, height: 900 });

    // Preview: the storefront says so, is not indexed, and takes no order.
    const storefront = await page.goto(`${base}/`);
    expect(storefront?.headers()["x-robots-tag"]).toBe("noindex, nofollow");
    // One quiet bar with a link for the owner, not a popup.
    await expect(page.locator("#storePreviewBar")).toContainText("Mode Preview — toko belum menerima pesanan.");
    await expect(page.locator("#storePreviewBar").getByRole("link", { name: "Pemilik toko: aktifkan langganan" })).toHaveAttribute("href", "/admin/billing");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const order = await page.request.post(`${base}/api/submit-order`, { headers: { origin: base }, data: {} });
    expect(order.status()).toBe(402);
    const refusal = await order.json();
    expect(refusal.code).toBe("SUBSCRIPTION_REQUIRED");
    expect(refusal.buyer_message).toBe("Toko ini belum menerima pesanan. Silakan hubungi penjual atau coba lagi nanti.");

    // The owner sees the banner on every admin page and the clickable header plan badge.
    await signIn(page, base, slug);
    // The plan rides on the account button; its menu's Langganan names it and opens the billing page.
    await expect(page.getByRole("button", { name: /^Menu akun/ })).toHaveAttribute("aria-label", /Mode Preview/);
    await expect(page.locator("[data-account-plan='preview'], [data-account-plan-chip='preview']").first()).toBeAttached();
    await expect(page.locator("#billingNotice")).toContainText("Mode Preview.");

    // Dashboard Quick-Select Plan bar (shown while the store must pay): select 3 Bln and open the Payment Popup in place.
    await page.goto(`${base}/admin/dashboard`);
    const quickBar = page.locator("#dashboardBillingQuickSelect");
    await expect(quickBar).toBeVisible();
    await page.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
    await quickBar.getByRole("radio", { name: "3 Bln" }).click();
    await expect(quickBar).toContainText("Rp442.890");
    await quickBar.getByRole("button", { name: /Perpanjang|Bayar paket/ }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page.getByRole("dialog").locator("#billingSummary")).toContainText("Rp442.890");
    await page.screenshot({ path: `test-results/dashboard-billing-popup-${width}.png`, fullPage: true });
    await page.getByRole("dialog").getByRole("button", { name: "Batal" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await page.getByRole("button", { name: /^Menu akun/ }).click();
    await expect(page.getByRole("menuitem", { name: /Langganan/ })).toContainText("Preview");
    await page.getByRole("menuitem", { name: /Langganan/ }).click();
    await expect(page).toHaveURL(`${base}/admin/billing`);
    await expect(page.getByText("Mode Preview", { exact: true })).toBeVisible();
    for (const price of ["Rp149.000", "Rp399.000", "Rp759.000", "Rp1.490.000"]) await expect(page.getByText(price, { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Bayar 10 bulan, gratis 2 bulan")).toBeVisible();
    await page.screenshot({ path: `test-results/billing-${width}-preview.png`, fullPage: true });

    // ADR-043: open the payment popup modal; price, PPN 11%, and total stay equal across payment methods.
    await page.getByRole("button", { name: "Lanjutkan pembayaran" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    if (width === 390) {
      const box = await dialog.boundingBox();
      expect(box, "mobile bottom-sheet bounding box").toBeTruthy();
      expect(box!.y + box!.height, "mobile payment dialog docks flush to the bottom edge").toBeGreaterThanOrEqual(896);
    }
    const summary = dialog.locator("#billingSummary");
    await expect(summary).toContainText("Rp1.490.000");
    await expect(summary).toContainText("PPN 11%");
    await expect(summary).toContainText("Rp163.900");
    await expect(summary).toContainText("Rp1.653.900");
    await dialog.getByLabel(/Virtual Account BCA/).check();
    await expect(dialog.getByRole("button", { name: "Bayar Rp1.653.900" })).toBeVisible();

    // An annual QRIS invoice inside the popup modal; the QR and the countdown render.
    await dialog.getByLabel(/QRIS/).check();
    await dialog.getByRole("button", { name: "Bayar Rp1.653.900" }).click();
    await expect(dialog.getByRole("heading", { name: "Selesaikan pembayaran" })).toBeVisible();
    await expect(dialog.getByRole("img", { name: "Kode QRIS untuk pembayaran langganan" })).toBeVisible();
    // The invoice bills price + PPN and no payment fee: the gateway's is the platform's.
    await expect(dialog).toContainText("Rp163.900");
    await expect(dialog.getByText("Biaya layanan pembayaran")).toHaveCount(0);
    const qrisTotal = await totalOf(page);
    expect(qrisTotal, "price + PPN, at most Rp2 under by the gateway's rounding").toBeLessThanOrEqual(1_653_900);
    expect(qrisTotal).toBeGreaterThanOrEqual(1_653_898);
    await page.screenshot({ path: `test-results/billing-${width}-qris.png`, fullPage: true });
    // Asked before paying: still pending, nothing credited.
    await dialog.getByRole("button", { name: "Cek Status Pembayaran" }).click();
    await expect(page.getByText("Pembayaran belum masuk.")).toBeVisible();
    await payAtProvider(page, await totalOf(page));
    await dialog.getByRole("button", { name: "Cek Status Pembayaran" }).click();
    await expect(page.getByText("Pembayaran diterima. Langganan toko aktif.")).toBeVisible();
    await expect(dialog.getByRole("heading", { name: "Pembayaran diterima" })).toBeVisible();
    const pdfHref = await dialog.getByRole("link", { name: /Unduh Invoice PDF/ }).getAttribute("href");
    expect(pdfHref).toMatch(/^\/api\/admin\/billing\/[^/]+\/invoice\.pdf$/);
    const pdfRes = await page.request.get(`${base}${pdfHref}`);
    expect(pdfRes.status()).toBe(200);
    expect(pdfRes.headers()["content-type"]).toContain("application/pdf");
    const pdfBytes = await pdfRes.body();
    expect(pdfBytes.subarray(0, 8).toString("latin1")).toBe("%PDF-1.4");
    await dialog.getByRole("button", { name: "Selesai" }).click();
    await expect(page.getByText("Aktif", { exact: true }).first()).toBeVisible();
    await page.reload();
    await expect(page.locator("#billingNotice")).toHaveCount(0);
    await expect(page.locator("[data-account-plan='pro'], [data-account-plan-chip='pro']").first()).toBeAttached();
    await expect(page.getByRole("link", { name: /Unduh Invoice PDF/ }).first()).toBeVisible();
    if (width === 390) {
      await expect(page.locator("[data-mobile-billing-history]")).toBeVisible();
    } else {
      await expect(page.locator("[data-mobile-billing-history]")).toHaveCount(0);
    }

    // A year paid: the Dashboard no longer offers renewal (only the last 14 days do); the header pill still opens Langganan.
    await page.goto(`${base}/admin/dashboard`);
    await expect(page.getByRole("heading", { name: "Ringkasan bisnis" })).toBeVisible();
    await expect(page.locator("#dashboardBillingQuickSelect")).toHaveCount(0);
    await page.getByRole("button", { name: /^Menu akun/ }).click();
    await expect(page.getByRole("menuitem", { name: /Langganan/ })).toHaveAttribute("href", "/admin/billing");
    await page.keyboard.press("Escape");

    // Live: the storefront banner is gone and it may be indexed again.
    const live = await page.goto(`${base}/`);
    expect(live?.headers()["x-robots-tag"]).toBeUndefined();
    await expect(page.locator("#storePreviewBar")).toHaveCount(0);

    // Past the grace: orders pause, the owner still signs in and renews by VA via popup modal.
    lapse(slug);
    const lapsed = await page.request.post(`${base}/api/submit-order`, { headers: { origin: base }, data: {} });
    expect((await lapsed.json()).code).toBe("SUBSCRIPTION_EXPIRED");
    const fresh = await browser.newContext({ viewport: { width, height: 900 } });
    const ownerPage = await fresh.newPage();
    await signIn(ownerPage, base, slug);
    await expect(ownerPage.locator("[data-account-plan='expired'], [data-account-plan-chip='expired']").first()).toBeAttached();
    await expect(ownerPage.locator("#billingNotice")).toContainText("Langganan berakhir.");
    await ownerPage.goto(`${base}/admin/billing`);
    await expect(ownerPage.locator("section[aria-labelledby='billingStateTitle']").getByText("Berakhir", { exact: true })).toBeVisible();
    await ownerPage.getByText("1 Bulan", { exact: true }).click();
    await ownerPage.getByRole("button", { name: "Lanjutkan pembayaran" }).click();
    const vaDialog = ownerPage.getByRole("dialog");
    await expect(vaDialog).toBeVisible();
    await vaDialog.getByLabel(/Virtual Account BCA/).check();
    await vaDialog.getByRole("button", { name: "Bayar Rp165.390" }).click();
    await expect(vaDialog.getByText("Nomor Virtual Account")).toBeVisible();
    expect(await totalOf(ownerPage), "a fixed gateway fee lands exactly on price + PPN").toBe(165_390);
    await expect(vaDialog.getByRole("button", { name: /Salin nomor VA/ })).toBeVisible();
    await ownerPage.screenshot({ path: `test-results/billing-${width}-va.png`, fullPage: true });
    await payAtProvider(ownerPage, await totalOf(ownerPage));
    await vaDialog.getByRole("button", { name: "Cek Status Pembayaran" }).click();
    await expect(ownerPage.getByText("Pembayaran diterima. Langganan toko aktif.")).toBeVisible();
    await vaDialog.getByRole("button", { name: "Selesai" }).click();
    await ownerPage.reload();
    await expect(ownerPage.getByText("Aktif", { exact: true }).first()).toBeVisible();
    await expect(ownerPage.getByText("Lunas").first()).toBeVisible();
    if (width === 390) {
      await ownerPage.locator("[data-mobile-billing-history]").scrollIntoViewIfNeeded();
    }
    await ownerPage.screenshot({ path: `test-results/billing-${width}-renewed.png`, fullPage: true });

    // Demo store parity (1:1 like live PRO): shows PRO header pill, Profile Langganan card,
    // and full interactive Langganan screen + payment popup modal, while mutations stay locked (403 DEMO_STORE).
    if (width === 1280) {
      setDemo(slug, true);
      try {
        await ownerPage.goto(`${base}/admin/profile`);
        await expect(ownerPage.locator("#demoNotice")).toBeVisible();
        await expect(ownerPage.locator("#billingNotice")).toHaveCount(0);
        await expect(ownerPage.locator("[data-account-plan='pro'], [data-account-plan-chip='pro']").first()).toBeAttached();
        await expect(ownerPage.locator("#langganan-toko")).toBeVisible();
        await expect(ownerPage.locator("#langganan-toko")).toContainText("Paket Pro · Aktif");

        await ownerPage.getByRole("button", { name: /^Menu akun/ }).click();
        await expect(ownerPage.getByRole("menuitem", { name: /Langganan/ })).toContainText("PRO");
        await ownerPage.getByRole("menuitem", { name: /Langganan/ }).click();
        await expect(ownerPage).toHaveURL(new RegExp(`^${base}/admin/billing`));
        await expect(ownerPage.locator("#demoBilling")).toBeVisible();
        await expect(ownerPage.locator("#demoBilling")).toContainText("Aktif");
        await expect(ownerPage.locator("#demoBilling")).toContainText("Toko contoh");
        await ownerPage.locator("section[aria-labelledby='plansTitle']").getByText("1 Bulan", { exact: true }).click();
        await ownerPage.getByRole("button", { name: "Lanjutkan pembayaran" }).click();
        const demoDialog = ownerPage.getByRole("dialog");
        await expect(demoDialog).toBeVisible();
        await expect(demoDialog.locator("#billingSummary")).toContainText("Rp165.390");
        await expect(demoDialog.getByRole("button", { name: "Bayar Rp165.390" })).toBeDisabled();
        const blocked = await ownerPage.request.post(`${base}/api/admin/billing`, { headers: { origin: base }, data: { cycle: "1m", channel: "QRIS" } });
        expect(blocked.status()).toBe(403);
        expect((await blocked.json()).code).toBe("DEMO_STORE");
        await ownerPage.screenshot({ path: "test-results/demo-billing-1280.png", fullPage: true });
      } finally {
        setDemo(slug, false);
      }
    }
    await fresh.close();
  });
}
