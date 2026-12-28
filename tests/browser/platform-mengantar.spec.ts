// ADR-045 in a real browser, local only: a physical store with no Mengantar key
// of its own opens on adsbook.id's key (locally the provider stand-in), quotes
// at checkout, and says so to nobody; saving the store's own key registers its
// warehouse's pickup address in that account and the optional step goes away.
import { spawnSync } from "node:child_process";
import { expect, test, type Page } from "@playwright/test";
import { PORT } from "../../playwright.config.ts";
import { LOCAL_WRANGLER_ENV, origin } from "./tenants.ts";

const SLUG = "toko-ongkir-bawaan";
const STORE = origin(SLUG);
const OWNER = { username: `owner@${SLUG}.local.test`, password: "dev-local-password-123" };

/** Signup, sign-in and products only: no Mengantar key, no warehouse (scripts/dev-seed.ts). */
function seedWithoutKeys() {
  const seed = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "scripts/dev-seed.ts", `--platform=http://app.localhost:${PORT}`, `--slug=${SLUG}`, "--store-name=Toko Ongkir Bawaan", "--catalogue-only", "--client-ip=198.51.100.95"],
    { encoding: "utf8", timeout: 180_000 },
  );
  if (seed.status !== 0) throw new Error(`seeding failed: ${seed.stderr || seed.stdout}`);
}

/** A paid store (ADR-041): the clock on the local control plane is the lever. */
function subscribe() {
  const result = spawnSync(
    "npx",
    ["--no-install", "wrangler", "d1", "execute", "PLATFORM_DB", "--local", "-c", "dist/server/wrangler.dev-local.json", "--persist-to", ".wrangler/browser-test-state",
      "--command", `UPDATE tenants SET subscription_ends_at = '2099-01-01T00:00:00.000Z', grace_ends_at = '2099-01-03T00:00:00.000Z', cache_version = cache_version + 1 WHERE slug = '${SLUG}'`],
    { encoding: "utf8", timeout: 60_000, env: LOCAL_WRANGLER_ENV },
  );
  if (result.status !== 0) throw new Error(`subscribe failed: ${result.stderr}`);
}

/** Pengaturan › Gudang › Tambah gudang at a phone and a desktop width, screenshots kept with the run. */
async function openNewWarehouse(page: Page, name: string) {
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${STORE}/admin/settings/warehouse`);
    await page.getByRole("button", { name: "Tambah gudang" }).click();
    await expect(page.getByRole("heading", { name: "Gudang baru" })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`${name}-${width}.png`), fullPage: true });
  }
}

async function adminFetch(page: Page, path: string, method = "GET", body?: unknown) {
  return page.evaluate(async ([path, method, body]) => {
    const response = await fetch(path as string, { method: method as string, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, json: await response.json().catch(() => null) };
  }, [path, method, body] as const);
}

test("ADR-045: a store with no Mengantar key opens and quotes on adsbook.id's key, silently; its own key takes over and registers the pickup", async ({ page }) => {
  test.setTimeout(240_000);
  seedWithoutKeys();
  subscribe();
  await page.setViewportSize({ width: 1366, height: 900 });

  await page.goto(`${STORE}/hello`);
  await page.getByLabel("Email atau username").fill(OWNER.username);
  await page.getByLabel("Password", { exact: true }).fill(OWNER.password);
  await page.getByRole("button", { name: "Masuk" }).click();
  await page.waitForURL(/\/admin\//);

  // The kecamatan picker answers on the platform key: real Mengantar area ids, not the built-in list.
  const search = await adminFetch(page, "/api/admin/ongkir?action=search-address&keyword=Menteng");
  expect(search.status, JSON.stringify(search.json)).toBe(200);
  const area = search.json.data[0];
  expect(area?._id, "a Mengantar area id").toBeTruthy();

  // A warehouse with its origin only (no account to register a pickup address in), and a bank account.
  const saved = await adminFetch(page, "/api/admin/settings", "PUT", {
    action: "save-warehouse",
    warehouse: { name: "Gudang Bawaan", contact_name: "Operator", contact_phone: "6281234500019", origin_area_id: area._id, origin_label: "Menteng, Jakarta Pusat", address: "Jl. Cikini Raya No. 2", city: area.CITY_NAME ?? "Jakarta Pusat", province: area.PROVINCE_NAME ?? "DKI Jakarta" },
  });
  expect(saved.status, JSON.stringify(saved.json)).toBeLessThan(300);
  const bank = await adminFetch(page, "/api/admin/seller-bank-accounts", "POST", { bank_code: "BCA", account_holder: "Toko Ongkir Bawaan", account_number: "1234567891", is_active: true });
  expect(bank.status, JSON.stringify(bank.json)).toBeLessThan(300);

  // The checklist: rates work, the own account is optional, and nothing names adsbook.id's key.
  await page.goto(`${STORE}/admin/setup`);
  await expect(page.locator("li", { hasText: "Ongkir aktif" }).first()).toContainText("selesai");
  await expect(page.locator("li", { hasText: "Hubungkan akun Mengantar Anda" }).first()).toBeVisible();
  await expect(page.locator("main")).not.toContainText(/tarif standar|kunci adsbook|API adsbook/i);

  // Profil › Mengantar: "Opsional", a neutral note, still no mention of whose key.
  await page.goto(`${STORE}/admin/profile?tab=mengantar`);
  await expect(page.locator("#mengantarSource")).toHaveText("Opsional");
  await expect(page.locator("#mengantarPlatformNote")).toContainText("Cek ongkir di toko Anda sudah berjalan");
  await expect(page.locator("#integrasi-mengantar")).not.toContainText(/tarif standar|adsbook\.id/i);

  // Pengaturan › Gudang without the store's own key: the kecamatan picker answers, and the
  // form asks for no Mengantar account (no pickup address, no key, no hint of whose key quotes).
  await page.goto(`${STORE}/admin/settings/warehouse`);
  const list = page.locator("section[aria-labelledby='warehouse-list-title']");
  await expect(list).toContainText("Gudang Bawaan");
  await expect(list).not.toContainText(/pickup|Mengantar|adsbook|API key/i);
  // The primary quotes from its origin alone, so it reads ready (readiness.ts `primaryWarehouse`).
  const primaryRow = list.locator("li", { hasText: "Gudang Bawaan" });
  await expect(primaryRow).toContainText("Siap");
  await expect(primaryRow).not.toContainText("Belum lengkap");
  await openNewWarehouse(page, "warehouse-new-keyless");
  const editor = page.locator("form[aria-labelledby='warehouse-editor-title']");
  await expect(editor).toContainText("Kecamatan gudang");
  await expect(editor).not.toContainText(/pickup|Mengantar|adsbook|API key/i);
  await page.locator("#originSearch").fill("Menteng");
  await expect(page.getByRole("option").first()).toBeVisible();
  await expect(page.getByText(/API key Mengantar/i)).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("warehouse-picker-keyless-1280.png"), fullPage: true });
  // Saving needs no key either; the extra warehouse waits for the store's own account, said plainly.
  await page.getByRole("option").first().click();
  await editor.getByLabel("Nama gudang").fill("Gudang Kedua");
  await editor.getByLabel("Nama PIC").fill("Operator Dua");
  await editor.getByLabel("Nomor HP PIC").fill("081234500020");
  await editor.getByLabel("Alamat jalan").fill("Jl. Menteng Raya No. 3");
  await editor.getByRole("button", { name: "Simpan gudang" }).click();
  await expect(list).toContainText("Gudang ditambahkan.");
  await expect(list).toContainText("Gudang tambahan dipakai untuk ongkir setelah toko menghubungkan akun Mengantar sendiri di Profil.");
  await expect(list.locator("li", { hasText: "Gudang Bawaan" })).toContainText("Siap");
  await expect(list.locator("li", { hasText: "Gudang Kedua" })).toContainText("Belum lengkap");
  await page.screenshot({ path: test.info().outputPath("warehouse-list-keyless-1280.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 900 });
  await page.screenshot({ path: test.info().outputPath("warehouse-list-keyless-390.png"), fullPage: true });
  const listed = await adminFetch(page, "/api/admin/warehouses");
  expect(listed.json.mengantar_own_key).toBe(false);
  const second = listed.json.data.find((row: { name: string }) => row.name === "Gudang Kedua");
  expect((await adminFetch(page, "/api/admin/warehouses", "DELETE", { id: second.id })).status).toBe(200);
  await page.setViewportSize({ width: 1366, height: 900 });

  // The storefront is open, and a buyer is quoted.
  const home = await page.request.get(`${STORE}/`);
  expect(home.status(), "the storefront opens on the platform's rates").toBe(200);
  const destination = (await adminFetch(page, "/api/admin/ongkir?action=search-address&keyword=Kebayoran Baru")).json.data[0]._id;
  const rates = await page.request.get(`${STORE}/api/shipping-rates?destination_id=${destination}&payment_method=cod&weight=1`);
  expect(rates.status(), await rates.text()).toBe(200);
  const quoted = await rates.json();
  expect((quoted.data ?? quoted.rates ?? []).length, "at least one courier rate").toBeGreaterThan(0);

  // The seller saves their own key (against the local stand-in, never Mengantar itself):
  // the warehouse's pickup address is registered in that account.
  const own = await adminFetch(page, "/api/admin/settings", "PUT", { action: "save-integrations", integrations: { mengantar_api_key: "dev-own-mengantar-key", mengantar_base_url: `http://127.0.0.1:${PORT + 1}` } });
  expect(own.status, JSON.stringify(own.json)).toBe(200);
  expect(own.json.data.pickups).toEqual({ registered: 1, failed: 0 });
  await page.goto(`${STORE}/admin/setup`);
  await expect(page.locator("li", { hasText: "Hubungkan akun Mengantar Anda" })).toHaveCount(0);
  await expect(page.locator("li", { hasText: "Simpan API key Mengantar" }).first()).toContainText("selesai");
  await expect(page.locator("li", { hasText: "Lengkapi alamat pickup / gudang utama" }).first()).toContainText("selesai");

  // With its own key the store registers pickup addresses, so the editor says so and offers the id.
  expect((await adminFetch(page, "/api/admin/warehouses")).json.mengantar_own_key).toBe(true);
  await openNewWarehouse(page, "warehouse-new-own-key");
  const ownEditor = page.locator("form[aria-labelledby='warehouse-editor-title']");
  await expect(ownEditor).toContainText("Alamat pickup didaftarkan ke Mengantar saat disimpan.");
  await expect(ownEditor.getByText("Pickup Address ID")).toBeVisible();
  await expect(ownEditor).not.toContainText(/adsbook/i);
});
