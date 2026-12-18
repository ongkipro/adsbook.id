// "Hubungkan dengan Meta" (PR-49…PR-53) in a real browser against the local
// Meta stand-in: form-action and SameSite rules only a browser applies, the
// Pixel saved in the confirmed store alone, then disconnect.
import { expect, test, type Page } from "@playwright/test";
import { createHmac } from "node:crypto";
import { origin, owner, PLATFORM, TENANTS } from "./tenants.ts";

/** The stand-in app secret of scripts/dev-local.ts and the account ID of scripts/dev-providers.ts. */
const LOCAL_META_APP_SECRET = "dev-meta-app-secret";
const LOCAL_META_USER = "100000000000004";

const [other, store] = TENANTS;

async function signIn(page: Page, slug: string) {
  const { username, password } = owner(slug);
  await page.goto(`${origin(slug)}/hello`);
  await page.getByLabel("Email atau username").fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Masuk" }).click();
  await page.waitForURL(/\/admin\//);
}
const pixelOf = (page: Page) => page.evaluate(async () => (await (await fetch("/api/admin/ads")).json()).data.meta_pixel_id as string);
const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

for (const width of [390, 1280]) {
  test(`connects, shows the Pixel and disconnects at ${width}px`, async ({ page, browser }, info) => {
    test.setTimeout(120_000);
    const shot = async (name: string) => info.attach(name, { body: await page.screenshot({ fullPage: true, path: process.env.SHOTS ? `${process.env.SHOTS}/${name}-${width}.png` : undefined }), contentType: "image/png" });
    await page.setViewportSize({ width, height: 844 });
    await signIn(page, store.slug);
    await page.goto(`${origin(store.slug)}/admin/ads/meta`);
    await expect(page.locator("#metaForm")).not.toHaveAttribute("inert", /.*/);
    await shot("admin-offer");
    await page.getByRole("button", { name: "Panduan setup" }).click();
    await expect(page.getByRole("region", { name: "Hubungkan lewat login Meta" }).getByRole("listitem")).toHaveCount(6);
    expect(await noSideways(page)).toBe(true);
    await shot("guide");
    await page.getByRole("button", { name: "Konfigurasi" }).click();

    const visited: string[] = [];
    page.on("request", (request) => { if (request.isNavigationRequest()) visited.push(request.url()); });
    await page.getByRole("button", { name: "Hubungkan dengan Meta" }).click();
    await expect(page.getByRole("heading", { name: "Hubungkan Meta ke toko ini?" })).toBeVisible();
    expect(new URL(page.url()).search).toBe("");
    await expect(page.getByText(new URL(origin(store.slug)).host)).toBeVisible();
    expect(await noSideways(page)).toBe(true);
    await shot("confirm");

    await page.getByRole("button", { name: "Lanjut ke Meta" }).click();
    await expect(page.getByRole("heading", { name: "Pilih Pixel untuk toko ini" })).toBeVisible();
    expect(await noSideways(page)).toBe(true);
    await shot("picker");
    await page.getByRole("button", { name: /Pixel dari Agensi/ }).click();
    await expect(page.getByRole("heading", { name: "Meta terhubung" })).toBeVisible();
    await shot("done");
    // The code and state never reached a seller host.
    expect(visited.filter((url) => url.includes("code=")).every((url) => new URL(url).hostname === "app.localhost")).toBe(true);

    await page.getByRole("link", { name: "Kembali ke admin toko" }).click();
    await expect(page.getByText(/Terhubung lewat login Meta.*Pixel dari Agensi/)).toBeVisible();
    await expect(page.locator("#metaForm")).not.toHaveAttribute("inert", /.*/);
    expect(await pixelOf(page)).toBe("100000000000013");
    await shot("admin-connected");

    const neighbour = await (await browser.newContext()).newPage();
    await signIn(neighbour, other.slug);
    expect(await pixelOf(neighbour)).not.toBe("100000000000013");
    await neighbour.context().close();

    await page.getByRole("button", { name: "Putuskan" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Putuskan" }).click();
    await expect(page.getByRole("button", { name: "Hubungkan dengan Meta" })).toBeVisible();
    expect(await pixelOf(page)).toBe("");
  });
}

test("Meta's signed callbacks reach the store through the Worker: reconnect notice, then deletion with a status page", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, store.slug);
  await page.goto(`${origin(store.slug)}/admin/ads/meta`);
  await page.getByRole("button", { name: "Hubungkan dengan Meta" }).click();
  await page.getByRole("button", { name: "Lanjut ke Meta" }).click();
  await page.getByRole("button", { name: /Pixel dari Agensi/ }).click();
  await expect(page.getByRole("heading", { name: "Meta terhubung" })).toBeVisible();

  // Node's fetch, as Meta's server would: a form with no Origin.
  const send = (name: string, secret = LOCAL_META_APP_SECRET) => {
    const body = Buffer.from(JSON.stringify({ algorithm: "HMAC-SHA256", issued_at: Math.floor(Date.now() / 1000), user_id: LOCAL_META_USER })).toString("base64url");
    const signature = createHmac("sha256", secret).update(body).digest("base64url");
    return fetch(`${PLATFORM}/api/platform/meta-connect/${name}`, { method: "POST", body: new URLSearchParams({ signed_request: `${signature}.${body}` }) });
  };
  expect((await send("deauthorize", "wrong")).status).toBe(400);
  expect((await send("deauthorize")).status).toBe(200);
  await page.goto(`${origin(store.slug)}/admin/ads/meta`);
  await expect(page.getByText(/Meta menolak token/)).toBeVisible();
  await expect(page.locator("#metaBadge")).toHaveText("Token ditolak Meta");
  await expect(page.getByRole("button", { name: "Hubungkan ulang" })).toBeEnabled();
  expect(await pixelOf(page)).toBe("100000000000013");
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/admin-lost-access-390.png`, fullPage: true });

  const deleted = await send("data-deletion");
  expect(deleted.status).toBe(200);
  const { url, confirmation_code: code } = (await deleted.json()) as { url: string; confirmation_code: string };
  expect(await pixelOf(page)).toBe("");
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${PLATFORM}${new URL(url).pathname}${new URL(url).search}`);
    await expect(page.getByRole("heading", { name: "Data dari login Meta sudah dihapus" })).toBeVisible();
    await expect(page.getByText(code)).toBeVisible();
    expect(await noSideways(page)).toBe(true);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/deletion-status-${width}.png` });
  }
});

test("two stores on one Pixel: each /thanks sends its own event ID, the same on the Pixel and the server request", async ({ browser }) => {
  test.setTimeout(240_000);
  const ids: string[] = [];
  for (const { slug } of TENANTS) {
    const context = await browser.newContext({ extraHTTPHeaders: { "x-user-province": "Jawa Barat" } });
    const page = await context.newPage();
    // Ordered before Meta is connected, and both outgoing legs stopped here: nothing reaches the real Meta.
    await context.route(/connect\.facebook\.net|facebook\.com\/tr/, (route) => route.abort());
    const posted: Array<{ event_name: string; event_id: string; order_number: string }> = [];
    await context.route("**/api/meta-event", (route) => {
      posted.push(route.request().postDataJSON());
      return route.fulfill({ status: 202, contentType: "application/json", body: '{"success":true}' });
    });
    await page.goto(`${origin(slug)}/`);
    await page.goto(`${origin(slug)}${await page.locator("#product-grid a[href^='/produk/']").first().getAttribute("href")}`);
    const form = page.locator("#form-pemesanan");
    await form.getByLabel(/Nama lengkap/).fill("Siti Pembeli");
    await form.getByLabel(/Nomor WhatsApp/).fill("081234567891");
    await form.getByLabel(/Alamat lengkap/).fill("Jl. Dago No. 14, Coblong, Bandung");
    await expect(form.locator("#submit-button")).toHaveAttribute("data-state", "ready");
    await form.locator("#submit-button").click();
    await page.waitForURL(/\/thanks/, { timeout: 30_000 });

    const admin = await context.newPage();
    await signIn(admin, slug);
    await admin.goto(`${origin(slug)}/admin/ads/meta`);
    await admin.getByRole("button", { name: "Hubungkan dengan Meta" }).click();
    await admin.getByRole("button", { name: "Lanjut ke Meta" }).click();
    await admin.getByRole("button", { name: /Pixel dari Agensi/ }).click();
    await expect(admin.getByRole("heading", { name: "Meta terhubung" })).toBeVisible();

    // The first visit, without a Pixel, already spent the once-per-order guard.
    await expect.poll(() => posted.length).toBeGreaterThan(0);
    await page.evaluate(() => localStorage.clear());
    posted.length = 0;
    await page.reload();
    await expect.poll(() => posted.filter((event) => event.event_name === "Purchase").length, { timeout: 15_000 }).toBe(1);
    const server = posted.find((event) => event.event_name === "Purchase")!;
    // The Pixel call is released a digest after the server request.
    const pixel = () => page.evaluate(() =>
      ((window as unknown as { fbq: { queue: ArrayLike<unknown>[] } }).fbq.queue ?? [])
        .map((call) => Array.from(call))
        .filter((call) => call[1] === "Purchase")
        .map((call) => (call[3] as { eventID: string }).eventID),
    );
    await expect.poll(pixel).toEqual([server.event_id]);
    expect(server.event_id).toMatch(new RegExp(`^${server.order_number}-[0-9a-f]{8}$`));
    ids.push(server.event_id);

    await admin.goto(`${origin(slug)}/admin/ads/meta`);
    await admin.getByRole("button", { name: "Putuskan" }).click();
    await admin.getByRole("dialog").getByRole("button", { name: "Putuskan" }).click();
    await expect(admin.getByRole("button", { name: "Hubungkan dengan Meta" })).toBeVisible();
    await context.close();
  }
  expect(new Set(ids).size).toBe(2);
  console.log("event ids:", ids.join(" | "));
});
