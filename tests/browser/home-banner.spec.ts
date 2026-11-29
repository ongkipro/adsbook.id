// R1b: the old draft/publish home banner (/admin/content/tampilan), end to end on
// a seeded store. Owner and admin are sent to Tema › Atur beranda (REVIEW-2026-11-28
// F-5); the advertiser, who has no Tema menu, keeps this page, so it is driven
// as an advertiser here.
//   1. A banner saved to the draft is invisible to buyers; the signed-in preview
//      shows it (private, no-store, noindex) and the publish stores exactly the
//      slides the preview rendered.
//   2. The same preview URL, anonymous or from another store's session, is the
//      public page: no bar, no draft image, never served from the edge cache.
//   3. A store's banner image does not exist on another store's host.
//   4. Removing the banner returns the hero to the catalogue rotation.
import { expect, test, type Page } from "@playwright/test";
import { origin, owner, PLATFORM, TENANTS } from "./tenants.ts";

const [store, other] = TENANTS;

async function signIn(page: Page, slug: string) {
  const creds = owner(slug);
  await page.goto(`${origin(slug)}/hello`);
  await page.getByLabel("Email atau username").fill(creds.username);
  await page.getByLabel("Password", { exact: true }).fill(creds.password);
  await page.getByRole("button", { name: "Masuk" }).click();
  await page.waitForURL(/\/admin\//);
}

/**
 * The store's advertiser in a context of its own (two sessions never share a
 * cookie jar): created by the owner on `ownerPage` once (a second run reuses
 * it), temporary password replaced.
 */
async function advertiserPage(ownerPage: Page, slug: string) {
  // One sign-in door (adsbook.id/masuk) finds a store by username: unique per store.
  const username = `iklan_${slug.replace(/[^a-z0-9]/g, "")}`;
  const call = (page: Page, path: string, method: string, body: unknown) =>
    page.evaluate(async ([path, method, body]) => {
      const response = await fetch(path as string, { method: method as string, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, text: await response.text() };
    }, [path, method, body] as const);
  const created = await call(ownerPage, "/api/admin/access", "POST", { username, display_name: "Iklan Banner", role: "advertiser", password: "sementara-banner-1" });
  expect([201, 409], created.text).toContain(created.status);
  const page = await (await ownerPage.context().browser()!.newContext({ viewport: { width: 1366, height: 900 } })).newPage();
  const masuk = async (password: string) => {
    await page.goto(`${PLATFORM}/masuk`);
    await page.getByLabel("Email atau username").fill(username);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Masuk ke Dashboard →" }).click();
    await page.waitForURL((url) => url.href.startsWith(`${origin(slug)}/admin/`), { timeout: 30_000 });
  };
  if (created.status === 201) {
    await masuk("sementara-banner-1");
    const changed = await call(page, "/api/admin/profile", "PUT", { username, current_password: "sementara-banner-1", new_password: "banner-fixture-123", confirm_password: "banner-fixture-123" });
    expect(changed.status, changed.text).toBe(200);
  }
  await masuk("banner-fixture-123");
  return page;
}

/** A 600x600 PNG drawn in the page, so the upload runs the real admin image pipeline. */
async function bannerFile(page: Page, colour: string) {
  const base64 = await page.evaluate((colour) => {
    const canvas = document.createElement("canvas");
    canvas.width = 600;
    canvas.height = 600;
    const context = canvas.getContext("2d")!;
    context.fillStyle = colour;
    context.fillRect(0, 0, 600, 600);
    return canvas.toDataURL("image/png").split(",")[1];
  }, colour);
  return { name: "banner-uji.png", mimeType: "image/png", buffer: Buffer.from(base64, "base64") };
}

const heroImages = (html: string) => [...html.matchAll(/aria-roledescription="slide"[\s\S]*?<img[^>]*?src="([^"]+)"/g)].map((match) => match[1]);

test("a banner goes draft → exact private preview → publish, and is removed back to the catalogue", async ({ page: ownerPage, request }) => {
  test.setTimeout(120_000);
  // Owner and admin are sent to the one homepage editor.
  await signIn(ownerPage, store.slug);
  await ownerPage.goto(`${origin(store.slug)}/admin/content/tampilan`);
  await ownerPage.waitForURL(/\/admin\/settings\/theme\/beranda$/);
  const page = await advertiserPage(ownerPage, store.slug);
  // The banner leads the hero only while its source is Otomatis: the page says so when it is not.
  const theme = await ownerPage.evaluate(async () => (await (await fetch("/api/admin/settings/theme")).json()).data);
  const saveTheme = (settings: unknown) => ownerPage.evaluate(async ([settings, accent]) => (await fetch("/api/admin/settings/theme", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "save", accent, settings }) })).status, [settings, theme.accent] as const);
  const original = theme.settings;
  if (original?.sections?.hero) {
    // The hero switched off: a banner published here would not show.
    expect(await saveTheme({ ...original, sections: { ...original.sections, hero: { ...original.sections.hero, enabled: false } } })).toBe(200);
    await page.goto(`${origin(store.slug)}/admin/content/tampilan`);
    await expect(page.locator("[data-banner-hidden-note]")).toBeVisible();
    expect(await saveTheme(original)).toBe(200);
    await page.goto(`${origin(store.slug)}/admin/content/tampilan`);
    await expect(page.locator("[data-banner-hidden-note]")).toHaveCount(original.sections.hero.enabled && original.sections.hero.source === "auto" ? 0 : 1);
  } else {
    throw new Error(`theme settings shape: ${JSON.stringify(theme).slice(0, 200)}`);
  }
  // Start with no draft banner. The steps below remove only the published
  // banner, so the draft a previous run saved is left behind; the editor then
  // prefills it, the upload label shows that old image, and the check against
  // the preview compares the wrong file. Only the draft is cleared: a published
  // banner (none in a seeded store) stays as it is.
  await page.goto(`${origin(store.slug)}/admin/content/tampilan`);
  await page.evaluate(async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const record = (await (await fetch("/api/admin/content?key=home")).json()).data;
      if (!record?.draft?.heroSlides?.length) return;
      const response = await fetch("/api/admin/content", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "banner", key: "home", target: "draft", op: "remove-first", expectedVersion: record.version }),
      });
      if (!response.ok) throw new Error(`draft banner reset refused: ${response.status}`);
    }
    throw new Error("draft banner reset did not converge");
  });
  await page.reload();
  await expect(page.getByText(/Versi \d+\./)).toBeVisible();
  await expect(page.getByText(/^Gambar: /), "no draft banner left from an earlier run").toHaveCount(0);

  // 1. Draft: upload through the media pipeline, alt text, save.
  await page.getByLabel("Pilih gambar banner").setInputFiles(await bannerFile(page, "#1d4ed8"));
  await page.getByRole("button", { name: "Unggah gambar" }).click();
  await expect(page.getByText(/^Gambar: \/media\/content\//)).toBeVisible();
  const image = (await page.getByText(/^Gambar: \/media\/content\//).textContent())!.replace("Gambar: ", "").trim();
  await page.getByLabel("Teks alternatif (wajib)").fill("Banner uji biru");
  await page.getByRole("button", { name: /banner draft$/ }).first().click();
  await expect(page.locator("figure", { hasText: "Banner di draft" }).locator("img")).toHaveAttribute("src", image);

  const publicBefore = await request.get(`${origin(store.slug)}/`);
  expect(heroImages(await publicBefore.text()), "a draft is not public").not.toContain(image);

  // 2. Preview: the signed-in operator sees the projection, privately.
  // A fresh store has nothing published: the offer is "Terbitkan banner draft" (insert-first).
  const row = page.locator('[data-publish-op="insert-first"]');
  await expect(row).toContainText("Terbitkan banner draft");
  const previewHref = (await row.getByRole("link", { name: "Pratinjau" }).getAttribute("href"))!;
  const preview = await page.context().request.get(`${origin(store.slug)}${previewHref}`);
  const previewHtml = await preview.text();
  expect(preview.headers()["cache-control"]).toContain("no-store");
  expect(preview.headers()["cache-control"]).toContain("private");
  expect(preview.headers()["x-robots-tag"]).toContain("noindex");
  expect(previewHtml).toMatch(/<meta[^>]+name="robots"[^>]+noindex/);
  expect(previewHtml).toContain("data-banner-preview");
  const previewed = heroImages(previewHtml);
  expect(previewed[0]).toBe(image);
  // The LCP preload names the same first slide the preview renders.
  expect(previewHtml).toContain(`<link rel="preload" as="image" href="${image}"`);

  // The same URL for anyone else: the public page, nothing of the draft, never a cached copy.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const anonymous = await request.get(`${origin(store.slug)}${previewHref}`);
    const html = await anonymous.text();
    expect(html).not.toContain("data-banner-preview");
    expect(heroImages(html)).not.toContain(image);
    expect(anonymous.headers()["x-edge-cache"] ?? "", "a preview URL is never served from the edge cache").not.toBe("HIT");
  }

  // 3. Another store's host: the image does not exist there; this session previews nothing there.
  expect((await request.get(`${origin(other.slug)}${image}`)).status()).toBe(404);
  const elsewhere = await page.context().request.get(`${origin(other.slug)}${previewHref}`);
  expect(await elsewhere.text()).not.toContain("data-banner-preview");

  // Publish with the previewed op and version: the stored slides are the previewed ones.
  await row.getByRole("button", { name: "Terbitkan" }).click();
  await expect(page.locator("figure", { hasText: "Banner terbit" }).locator("img")).toHaveAttribute("src", image);
  const published = await page.evaluate(async () => (await (await fetch("/api/admin/content?key=home")).json()).data.published.heroSlides);
  expect(published.map((slide: { image: string }) => slide.image)).toEqual(previewed);
  const live = await request.get(`${origin(store.slug)}/`);
  const liveHtml = await live.text();
  expect(heroImages(liveHtml)[0]).toBe(image);
  expect(liveHtml, "the public page preloads the published banner").toContain(`<link rel="preload" as="image" href="${image}"`);

  // 4. Remove the published banner: the hero falls back to the catalogue rotation.
  const removal = page.locator('[data-publish-op="remove-first"]');
  await expect(removal).toContainText("Hapus banner terbit");
  await removal.getByRole("button", { name: "Terbitkan" }).click();
  await expect(page.locator("figure", { hasText: "Banner terbit" })).toContainText("Tidak ada banner");
  const fallback = heroImages(await (await request.get(`${origin(store.slug)}/`)).text());
  expect(fallback.length).toBeGreaterThan(0);
  expect(fallback).not.toContain(image);
});

// Review (R1b): the banner preview is a seller tool, not buyer traffic. With
// test tag ids on a subscribed store, the public home carries every buyer tag
// and fires them; the authorized preview — current or stale — carries none and
// fires nothing. Every provider host and the store's own event relays are
// answered here, so no request ever leaves the machine.
const TAGS = { meta: "123456789012345", gtm: "GTM-TESTR1B", googleAds: "AW-1234567890", googleLabel: "r1bTestLabel", tiktok: "C4TESTRIBPREVIEW" };
const PROVIDER_HOSTS = /^https:\/\/([^/]+\.)?(facebook\.net|facebook\.com|googletagmanager\.com|google-analytics\.com|googleadservices\.com|doubleclick\.net|google\.com|tiktok\.com|tiktokw\.us)\//;

test("buyer ad tags load on the public home of a subscribed store and never on the banner preview", async ({ browser, page }) => {
  test.setTimeout(150_000);
  const base = origin(other.slug);
  await signIn(page, other.slug);
  const admin = (body: Record<string, unknown>) =>
    page.evaluate(async (body) => {
      const response = await fetch("/api/admin/ads", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return response.status;
    }, body);

  try {
    // Opted-in local fixture: test ids only, no CAPI or Events API token.
    expect(await admin({ action: "save-meta", meta_pixel_id: TAGS.meta })).toBe(200);
    expect(await admin({ action: "save-google", google_tag_manager_id: TAGS.gtm, google_ads_conversion_id: TAGS.googleAds, google_ads_conversion_label: TAGS.googleLabel })).toBe(200);
    expect(await admin({ action: "save-tiktok", tiktok_pixel_id: TAGS.tiktok })).toBe(200);

    // A draft banner to preview, made by the advertiser (owner and admin are sent to Atur beranda).
    const ads = await advertiserPage(page, other.slug);
    await ads.goto(`${base}/admin/content/tampilan`);
    await ads.getByLabel("Pilih gambar banner").setInputFiles(await bannerFile(ads, "#047857"));
    await ads.getByRole("button", { name: "Unggah gambar" }).click();
    await expect(ads.getByText(/^Gambar: \/media\/content\//)).toBeVisible();
    await ads.getByLabel("Teks alternatif (wajib)").fill("Banner uji pelacakan");
    await ads.getByRole("button", { name: /banner draft$/ }).first().click();
    await expect(ads.locator('[data-publish-op="insert-first"]')).toBeVisible();
    const previewHref = (await ads.locator('[data-publish-op="insert-first"]').getByRole("link", { name: "Pratinjau" }).getAttribute("href"))!;

    /** Loads `url` in `context`, answering every provider and relay request locally; returns html and what was attempted. */
    const visit = async (context: import("@playwright/test").BrowserContext, url: string) => {
      const attempted: string[] = [];
      await context.route(PROVIDER_HOSTS, (route) => {
        attempted.push(route.request().url());
        return route.fulfill({ status: 200, contentType: "application/javascript", body: "" });
      });
      await context.route(/\/api\/(meta-event|tiktok-event)$/, (route) => {
        attempted.push(route.request().url());
        return route.fulfill({ status: 200, json: { success: true } });
      });
      const tab = await context.newPage();
      const response = await tab.goto(url, { waitUntil: "load" });
      // The tag libraries load on the first interaction or after 2.5 s, and the
      // Meta init can wait 4 s: interact, then outlast every timer, on both pages.
      await tab.keyboard.press("Tab");
      await tab.mouse.wheel(0, 200);
      await tab.waitForTimeout(4_500);
      const html = await tab.content();
      await tab.close();
      await context.unrouteAll({ behavior: "ignoreErrors" });
      return { html, attempted, headers: response!.headers() };
    };

    // Public home, anonymous buyer: every tag present and fired.
    const buyer = await browser.newContext();
    const publicHome = await visit(buyer, `${base}/`);
    for (const id of Object.values(TAGS).filter((id) => id !== TAGS.googleLabel)) expect(publicHome.html, `public home carries ${id}`).toContain(id);
    expect(publicHome.html).toContain('href="https://connect.facebook.net"');
    expect(publicHome.html).toContain('href="https://www.googletagmanager.com"');
    expect(publicHome.html).toContain(`googletagmanager.com/ns.html?id=${TAGS.gtm}`);
    expect(publicHome.attempted.some((url) => url.includes("facebook.net")), "Meta library requested").toBe(true);
    expect(publicHome.attempted.some((url) => url.includes("googletagmanager.com")), "Google tag requested").toBe(true);
    expect(publicHome.attempted.some((url) => url.includes("tiktok")), "TikTok library requested").toBe(true);
    expect(publicHome.attempted.some((url) => url.endsWith("/api/meta-event")), "PageView relayed").toBe(true);
    await buyer.close();

    // Authorized preview, current and stale: the bar, and no buyer tag of any kind.
    for (const href of [previewHref, previewHref.replace(/v=\d+/, "v=999")]) {
      const preview = await visit(page.context(), `${base}${href}`);
      expect(preview.html).toContain("data-banner-preview");
      expect(preview.headers["cache-control"]).toContain("no-store");
      for (const id of Object.values(TAGS)) expect(preview.html, `preview carries no ${id}`).not.toContain(id);
      for (const host of ["connect.facebook.net", "googletagmanager.com", "googleadservices.com", "analytics.tiktok.com", "/api/meta-event", "/api/tiktok-event"]) {
        expect(preview.html, `preview names no ${host}`).not.toContain(host);
      }
      expect(preview.attempted, `${href}: nothing sent to a provider or a relay`).toEqual([]);
    }
  } finally {
    await admin({ action: "save-meta", meta_pixel_id: "" });
    await admin({ action: "save-google", google_tag_manager_id: "", google_ads_conversion_id: "", google_ads_conversion_label: "" });
    await admin({ action: "save-tiktok", tiktok_clear: true });
  }
});
