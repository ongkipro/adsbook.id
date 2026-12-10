// AUTOLARIS_INTEGRATION_SPEC §2–§4 (2026-11-17): a seller who enters only the
// AutoLaris API key is offered QRIS/VA at checkout, and the payment-only
// `/submit` goes out with courir 1 and the default area pair. Local only: the
// AutoLaris stand-in refuses a /submit without an area pair, as the live one does.
import { expect, test } from "@playwright/test";
import { PORT } from "../../playwright.config.ts";
import { origin, owner } from "./tenants.ts";

const PROVIDERS = `http://127.0.0.1:${PORT + 1}`;
// The global setup's store (dev-seed: key only since 2026-11-17, plus QRIS orders). A new
// signup here would trip the 5-per-hour signup limit the suite already spends.
const SLUG = "toko-alfa";
const STORE = origin(SLUG);

test("an API key alone opens QRIS/VA; the Lanjutan fields stay closed and empty", async ({ page }) => {
  const { username, password } = owner(SLUG);
  await page.goto(`${STORE}/hello`);
  await page.getByLabel("Email atau username").fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Masuk" }).click();
  await page.waitForURL(/\/admin\//);

  await page.goto(`${STORE}/admin/profile?tab=autolaris`);
  await expect(page.locator("#autolarisKey")).toBeVisible();
  await expect(page.locator("#autolarisAdvanced")).not.toHaveAttribute("open", "");
  await expect(page.locator("#autolarisOrigin")).toBeHidden();
  await expect(page.locator("#issueWebhook")).toBeHidden();
  await page.locator("#integrasi-autolaris").scrollIntoViewIfNeeded();
  await page.screenshot({ path: "test-results/profile-autolaris-1366.png" });
  await page.locator("#autolarisAdvanced summary").click();
  await expect(page.locator("#autolarisOrigin")).toHaveValue("", { timeout: 10_000 });
  await expect(page.locator("#issueWebhook")).toBeVisible();

  const methods = await (await page.request.get(`${STORE}/api/payment-methods`)).json();
  const qris = (methods.data as Array<{ code: string; is_active: boolean }>).find((row) => row.code === "QRIS");
  expect(qris?.is_active, "QRIS offered with the key alone").toBe(true);

  // A buyer pays by QRIS through the public checkout, exactly as the order form posts it.
  const headers = { origin: STORE, "sec-fetch-site": "same-origin" };
  const products = await (await page.request.get(`${STORE}/api/admin/products`)).json();
  const rows = (products.data?.products ?? products.data ?? []) as Array<{ is_active: number | boolean; variants: Array<{ id: number }> }>;
  const variantId = String(rows.find((row) => row.is_active === 1 || row.is_active === true)!.variants[0].id);
  const area = (await (await page.request.get(`${STORE}/api/locations?search=${encodeURIComponent("Coblong Bandung")}`)).json()).items[0];
  const quote = await (await page.request.get(`${STORE}/api/shipping-options?${new URLSearchParams({ location_id: area.id, variant_unique_id: variantId, payment_method: "qris", city: area.city })}`)).json();
  const rateIndex = (quote.rates as Array<{ unsupported?: boolean }>).findIndex((rate) => !rate.unsupported);
  const rate = quote.rates[rateIndex];
  const placed = await page.request.post(`${STORE}/api/submit-order`, {
    headers,
    data: {
      submit_token: `key-only-${Date.now()}`, website: "", customer_name: "Pembeli QRIS", customer_phone: "081234599901",
      address: "Jl. Dago No. 1", district: area.district, city: area.city, province: area.province, location_id: area.id,
      payment_method: "qris", payment_channel: "QRIS", variant_id: variantId, quantity: 1,
      courier_service_id: rateIndex + 1, shipment_provider_code: rate.courier_code, shipping_cost: rate.price,
    },
  });
  const order = await placed.json();
  expect(order.success, JSON.stringify(order).slice(0, 300)).toBe(true);
  expect(order.order.payment_method).toBe("qris");
  expect(order.payment?.error, "the QRIS instruction was created").toBeFalsy();
  // That /submit reached the provider with courir 1 and the default area pair.
  const submit = await (await page.request.get(`${PROVIDERS}/__dev/autolaris/last-submit`)).json();
  expect(submit.courir_id).toBe(1);
  expect(submit.origin).toBe(3517100);
  expect(submit.destination).toBe(3518010);
  expect(String(submit.cod_value)).toBe("0");

  // Buyer pays QRIS WITHOUT any webhook: clicking "Cek status pembayaran" on
  // /payment checks AutoLaris Advice on demand and redirects straight to /thanks.
  const orderPk = String(order.order.id);
  const statusToken = String(order.order.status_token);
  const buyerPage = await page.context().newPage();
  await buyerPage.goto(`${STORE}/payment#o=${encodeURIComponent(orderPk)}&t=${encodeURIComponent(statusToken)}`);
  await expect(buyerPage.locator("#check-status-btn")).toBeVisible({ timeout: 10_000 });
  // Before paying: each click shows the feedback for the outcome the server
  // actually returned. The per-order cooldown is a fixed 5-second window
  // (rate-limit.ts), so two quick clicks can fall in two windows and a slow
  // runner can outlast one; the server half of the cooldown is pinned in
  // order-status-api.test.ts. Here: the page says what the server said.
  const feedbackFor: Record<string, string> = { pending: "Pembayaran belum masuk", throttled: "Baru saja dicek" };
  const outcomes: string[] = [];
  for (let click = 0; click < 2; click += 1) {
    const [answer] = await Promise.all([
      buyerPage.waitForResponse((response) => response.url().endsWith("/api/order-status") && response.request().method() === "POST" && (response.request().postData() ?? "").includes("check_payment")),
      buyerPage.locator("#check-status-btn").click(),
    ]);
    const outcome = String((await answer.json()).advice_outcome);
    expect(Object.keys(feedbackFor), `click ${click + 1}: an unpaid order is pending or throttled`).toContain(outcome);
    await expect(buyerPage.locator("#check-status-feedback")).toContainText(feedbackFor[outcome]);
    outcomes.push(outcome);
  }
  console.log(`payment check outcomes: ${outcomes.join(", ")}`);
  await buyerPage.screenshot({ path: "test-results/buyer-payment-qris-advice.png" });
  await buyerPage.close();

  // Place a fresh QRIS order, settle at AutoLaris stand-in with ZERO webhook,
  // and verify one click on "Cek status pembayaran" settles via Advice and opens /thanks.
  const secondPlaced = await page.request.post(`${STORE}/api/submit-order`, {
    headers,
    data: {
      submit_token: `key-only-advice-${Date.now()}`, website: "", customer_name: "Pembeli QRIS Advice", customer_phone: "081234599902",
      address: "Jl. Dago No. 2", district: area.district, city: area.city, province: area.province, location_id: area.id,
      payment_method: "qris", payment_channel: "QRIS", variant_id: variantId, quantity: 1,
      courier_service_id: rateIndex + 1, shipment_provider_code: rate.courier_code, shipping_cost: rate.price,
    },
  });
  const secondOrder = await secondPlaced.json();
  expect(secondOrder.success, JSON.stringify(secondOrder).slice(0, 300)).toBe(true);
  const held = (await (await page.request.get(`${PROVIDERS}/__dev/autolaris/payments`)).json()) as Array<{ transaction_id: string; paid: boolean; receiver?: string }>;
  const secondTx = held.filter((row) => !row.paid && row.receiver === "Pembeli QRIS Advice").at(-1);
  expect(secondTx, "stand-in holds the second QRIS instruction").toBeTruthy();
  await page.request.post(`${PROVIDERS}/__dev/autolaris/pay?transaction_id=${encodeURIComponent(secondTx!.transaction_id)}`);

  const buyerPage2 = await page.context().newPage();
  await buyerPage2.goto(`${STORE}/payment#o=${encodeURIComponent(String(secondOrder.order.id))}&t=${encodeURIComponent(String(secondOrder.order.status_token))}`);
  await expect(buyerPage2.locator("#check-status-btn")).toBeVisible({ timeout: 10_000 });
  await buyerPage2.locator("#check-status-btn").click();
  await buyerPage2.waitForURL(/\/thanks/, { timeout: 15_000 });
  await buyerPage2.close();
});

test("a Select inside a dialog opens and picks (product Embed mode) — it used to be unclickable", async ({ page }) => {
  const { username, password } = owner(SLUG);
  await page.goto(`${STORE}/hello`);
  await page.getByLabel("Email atau username").fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Masuk" }).click();
  await page.waitForURL(/\/admin\//);
  await page.goto(`${STORE}/admin/products`);
  await page.waitForLoadState("networkidle");
  await page.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
  // The first active product (a draft's Embed item is disabled).
  // Only active products have an Embed item; filter to them and open the first
  // row's menu, rather than opening each row's menu in turn.
  await page.getByRole("button", { name: /^Aktif/ }).click();
  await page.locator('button[aria-label^="Aksi produk"]:visible').first().click();
  await page.getByRole("menuitem", { name: "Embed checkout form" }).click();
  // The form choice is a segmented control; the variant is the Select inside the dialog.
  await page.getByRole("dialog").getByRole("radio", { name: "Full" }).click();
  await expect(page.getByRole("dialog").getByRole("radio", { name: "Full" })).toHaveAttribute("aria-checked", "true");
  const variant = page.getByRole("combobox", { name: "Varian awal" });
  await expect(variant).toBeVisible({ timeout: 10_000 });
  await variant.click();
  await expect(variant).toHaveAttribute("aria-expanded", "true");
  const last = page.getByRole("option").last();
  const label = (await last.textContent())!.trim();
  await last.click();
  await expect(variant).toContainText(label);
  await expect(page.getByRole("dialog")).toBeVisible();
});
