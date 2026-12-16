// T-40 (PR-25): the marketing site's metadata, structured data and the
// platform's own CompleteRegistration pair.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { platformSitePath, PLATFORM_SITE_ROUTES } from "./host.ts";
import { cookieValue, platformPixelId, registrationEventId, sendCompleteRegistration, siteJsonLd, SITE_PAGES } from "./site/site.ts";

test("every public path maps to a /platform page, with one trailing slash tolerated", () => {
  for (const [path, target] of Object.entries(PLATFORM_SITE_ROUTES)) {
    assert.ok(target.startsWith("/platform/") || target === "/platform/site", path);
    assert.equal(platformSitePath(path), target);
    if (path !== "/") assert.equal(platformSitePath(`${path}/`), target);
  }
  for (const path of ["/admin", "/produk/x", "/fitur/x", "//fitur", "/__proto__", "/constructor"]) assert.equal(platformSitePath(path), null, path);
  for (const page of Object.values(SITE_PAGES)) assert.ok(platformSitePath(page.path), `${page.path} has a route`);
});

test("titles and descriptions pass the copy QA gate and are unique", () => {
  const titles = new Set<string>();
  const descriptions = new Set<string>();
  for (const [key, page] of Object.entries(SITE_PAGES)) {
    assert.ok(page.title.length <= 70, `${key} title is ${page.title.length} characters`);
    assert.match(page.title, / - adsbook\.id$/, `${key} title suffix`);
    assert.ok(page.description.length >= 120 && page.description.length <= 155, `${key} description is ${page.description.length} characters`);
    assert.match(page.description, /\.$/, `${key} description ends with a full stop`);
    assert.doesNotMatch(page.title + page.description, /[|—]/, `${key}: separators`);
    titles.add(page.title);
    descriptions.add(page.description);
  }
  assert.equal(titles.size, Object.keys(SITE_PAGES).length);
  assert.equal(descriptions.size, Object.keys(SITE_PAGES).length);
});

test("JSON-LD names the organization and the application, claims no rating, and cannot close its script", async () => {
  const raw = siteJsonLd({ PLATFORM_SITE_URL: "https://adsbook.id" });
  assert.doesNotMatch(raw, /</);
  const data = JSON.parse(raw) as { "@graph": Array<Record<string, unknown>> };
  // PLATFORM-SEO §3: the site name on the home only; a 192 px logo (Google's minimum is 112 px).
  assert.deepEqual(data["@graph"].map((node) => node["@type"]), ["WebSite", "Organization", "SoftwareApplication"]);
  assert.deepEqual([data["@graph"][0].name, data["@graph"][0].url], ["adsbook.id", "https://adsbook.id/"]);
  assert.equal(data["@graph"][1].logo, "https://adsbook.id/favicon-192.png");
  assert.doesNotMatch(raw, /aggregateRating|review|ratingValue/);
  // ADR-041 Option A, per store, in IDR — the same numbers billing charges.
  const offers = data["@graph"][2].offers as Array<{ name: string; price: string; priceCurrency: string }>;
  assert.deepEqual(offers.map((offer) => [offer.name, offer.price, offer.priceCurrency]), [
    ["1 Bulan", "149000", "IDR"], ["3 Bulan", "399000", "IDR"], ["6 Bulan", "759000", "IDR"], ["1 Tahun", "1490000", "IDR"],
  ]);
  const { BILLING_CYCLES, vatIdr } = await import("./billing.ts");
  assert.deepEqual(offers.map((offer) => Number(offer.price)), Object.values(BILLING_CYCLES).map((cycle) => cycle.amountIdr));
  // ADR-043: every published price is before PPN, and says so wherever it is quoted.
  for (const offer of offers as Array<{ priceSpecification?: { valueAddedTaxIncluded?: boolean; price?: string } }>) {
    assert.equal(offer.priceSpecification?.valueAddedTaxIncluded, false);
  }
  assert.equal(vatIdr(BILLING_CYCLES["1m"].amountIdr), 16_390, "the 11% the copy names");
  const { PLAN_TAX_NOTE, PREVIEW, FAQ_SHORT, FAQ_MORE } = await import("./site/content.ts");
  assert.match(PLAN_TAX_NOTE, /belum termasuk PPN 11%/);
  assert.match(PREVIEW.payment, /PPN 11%[^.]*tanpa biaya admin/);
  assert.match(SITE_PAGES.harga.description, /belum termasuk PPN 11%/);
  for (const faq of [...FAQ_SHORT, ...FAQ_MORE]) {
    if (/Rp149\.000/.test(faq.a)) assert.match(faq.a, /belum termasuk PPN/, `"${faq.q}" quotes the price without its tax note`);
  }
  // Wherever seller-facing source quotes the plan price in a sentence, the same
  // sentence says it is before PPN. The plan table itself is covered by PLAN_TAX_NOTE.
  const quoting = [
    "src/platform/site/site.ts", "src/platform/site/SiteHeader.astro", "src/layouts/AdminLayout.astro",
    "src/components/admin/ChangelogModal.tsx", "scripts/generate-platform-visuals.mjs",
  ];
  for (const file of quoting) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      // A JSON-LD offer carries the flag instead of a sentence.
      if (!/Rp149\.000/.test(line)) continue;
      assert.match(line, /PPN/, `${file} quotes Rp149.000 without naming PPN: ${line.trim().slice(0, 90)}`);
    }
  }
});

test("the platform Pixel id is read only when Pixel-shaped", () => {
  assert.equal(platformPixelId({}), null);
  assert.equal(platformPixelId({ PLATFORM_META_PIXEL_ID: "12345" }), null);
  assert.equal(platformPixelId({ PLATFORM_META_PIXEL_ID: "100000000000001" }), "100000000000001");
  assert.equal(platformPixelId({ PLATFORM_META_PIXEL_ID: "1000000000000x1" }), null);
});

test("CompleteRegistration from the server shares the browser's event id and hashes the email", async () => {
  const calls: Array<{ url: string; body: { data: Array<Record<string, unknown>>; test_event_code?: string } }> = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const env = { PLATFORM_META_PIXEL_ID: "100000000000001", PLATFORM_META_CAPI_TOKEN: "tok en", PLATFORM_META_TEST_EVENT_CODE: "TEST123" };
  const eventId = registrationEventId("2f0c8a8e-1f5b-4c9e-9a51-3c1f2b7d9e10");
  assert.equal(eventId, "2f0c8a8e-1f5b-4c9e-9a51-3c1f2b7d9e10");
  const result = await sendCompleteRegistration(env, { eventId, email: " Owner@Toko.Example ", phone: "6281234567890", sourceUrl: "https://adsbook.id/daftar", ip: "203.0.113.5", userAgent: "UA", fbp: "fb.1.1.2" }, fetcher);
  assert.equal(result, "sent");
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/graph\.facebook\.com\/v\d+\.\d+\/100000000000001\/events$/, "no token in the URL");
  assert.equal((calls[0].body as { access_token?: string }).access_token, "tok en");
  const event = calls[0].body.data[0];
  assert.equal(event.event_name, "CompleteRegistration");
  assert.equal(event.event_id, eventId);
  assert.equal(event.action_source, "website");
  assert.deepEqual((event.user_data as { em: string[] }).em, [createHash("sha256").update("owner@toko.example").digest("hex")]);
  assert.deepEqual((event.user_data as { ph: string[] }).ph, [createHash("sha256").update("6281234567890").digest("hex")]);
  assert.equal(calls[0].body.test_event_code, "TEST123");
  assert.doesNotMatch(JSON.stringify(calls[0].body), /Owner@Toko|owner@toko/, "no plain email leaves");
});

test("unset credentials send nothing; a failing Graph never throws into the signup", async () => {
  let called = false;
  const fetcher = (async () => ((called = true), new Response("{}", { status: 500 }))) as unknown as typeof fetch;
  const signal = { eventId: "abcdefgh", email: "a@b.co", sourceUrl: "https://adsbook.id/daftar", ip: null, userAgent: null };
  assert.equal(await sendCompleteRegistration({}, signal, fetcher), "skipped");
  assert.equal(await sendCompleteRegistration({ PLATFORM_META_PIXEL_ID: "100000000000001" }, signal, fetcher), "skipped");
  assert.equal(called, false);
  const original = console.error;
  console.error = () => undefined;
  try {
    assert.equal(await sendCompleteRegistration({ PLATFORM_META_PIXEL_ID: "100000000000001", PLATFORM_META_CAPI_TOKEN: "t" }, signal, fetcher), "failed");
    const throwing = (async () => { throw new Error("network"); }) as unknown as typeof fetch;
    assert.equal(await sendCompleteRegistration({ PLATFORM_META_PIXEL_ID: "100000000000001", PLATFORM_META_CAPI_TOKEN: "t" }, signal, throwing), "failed");
  } finally {
    console.error = original;
  }
  // A preparation error (here: a throwing signal) is contained too.
  const brokenSignal = () => { throw new URIError("malformed"); };
  console.error = () => undefined;
  try {
    assert.equal(await sendCompleteRegistration({ PLATFORM_META_PIXEL_ID: "100000000000001", PLATFORM_META_CAPI_TOKEN: "t" }, brokenSignal, fetcher), "failed");
  } finally {
    console.error = original;
  }
  assert.equal(cookieValue(new Request("https://adsbook.id/", { headers: { cookie: "_fbp=%E0%A4%A; _fbc=fb.1.2.abc" } }), "_fbp"), null, "a malformed cookie is no cookie");
  assert.equal(cookieValue(new Request("https://adsbook.id/", { headers: { cookie: "_fbp=%E0%A4%A; _fbc=fb.1.2.abc" } }), "_fbc"), "fb.1.2.abc");
  // A browser-supplied id that is not id-shaped is replaced, not forwarded.
  assert.notEqual(registrationEventId("<script>"), "<script>");
  assert.match(registrationEventId(undefined), /^[0-9a-f-]{36}$/);
});

test("no platform tag on seller hosts: platform tracking is referenced only from platform-host code", () => {
  const root = new URL("../", import.meta.url).pathname;
  // The console's health section names the platform Meta keys only to say whether they are set (T-52); it renders on the platform host alone.
  // Connect Meta (PR-49) reads the Login app's keys on the server and renders no tag.
  const allowed = [/^platform\/site\//, /^pages\/platform\//, /^pages\/api\/platform\/signup\.ts$/, /^components\/platform\/sections\/Health\.astro$/, /^platform\/meta-connect\.ts$/, /\.test\.ts$/, /^env\.d\.ts$/];
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx|astro)$/.test(name)) {
        const relative = full.slice(root.length);
        const source = readFileSync(full, "utf8");
        if (/PLATFORM_META_|PlatformPixel|platformPixelId|sendCompleteRegistration/.test(source) && !allowed.some((rule) => rule.test(relative))) offenders.push(relative);
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
});

test("T-51: no page claims the platform is free forever, and the pricing states one store per own domain", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const pages = readdirSync("src/pages/platform/site").filter((name) => name.endsWith(".astro")).map((name) => readFileSync(`src/pages/platform/site/${name}`, "utf8"));
  const site = [...pages, readFileSync("src/platform/site/content.ts", "utf8"), readFileSync("src/platform/site/site.ts", "utf8"), readFileSync("src/platform/site/Pricing.astro", "utf8")].join("\n");
  assert.doesNotMatch(site, /Rp0\b|gratis selamanya|Paket Pilot|price: "0"/i);
  assert.match(readFileSync("src/platform/site/Pricing.astro", "utf8"), /1 langganan = 1 toko dan 1 domain sendiri/);
  assert.match(site, /Bayar 10 bulan, gratis 2 bulan/);
});

test("brand: the site uses the blue wordmark files and blue tokens; the animated logo respects reduced motion", async () => {
  const { existsSync } = await import("node:fs");
  const layout = readFileSync("src/platform/site/SiteLayout.astro", "utf8");
  for (const file of ["adsbook-id-wordmark.svg", "adsbook-id-wordmark-on-dark.svg", "adsbook-id-wordmark-animated.svg", "adsbook-id-mark-on-accent.svg"]) {
    assert.ok(existsSync(`public/platform/brand/${file}`), file);
  }
  assert.match(layout, /\/platform\/brand\/adsbook-id-wordmark\.svg/, "header logo");
  // The footer is light porcelain since the borderless gallery (2026-11-18): the ink wordmark, not the on-dark one.
  assert.equal((layout.match(/\/platform\/brand\/adsbook-id-wordmark\.svg/g) ?? []).length >= 1, true, "footer logo");
  assert.doesNotMatch(layout, /adsbook-id-wordmark-on-dark\.svg/, "no on-dark logo on a light footer");
  assert.match(layout, /\.site-footer \{[^}]*background: var\(--tile\)/, "a light porcelain footer");
  assert.match(layout, /--accent: #2563eb;/i, "blue accent");
  assert.doesNotMatch(layout + readFileSync("src/pages/platform/signup.astro", "utf8"), /#c2410c|#9a3412|#fed7aa|#faf7f2/i, "no orange brand left");
  const animated = readFileSync("public/platform/brand/adsbook-id-wordmark-animated.svg", "utf8");
  assert.match(animated, /prefers-reduced-motion: reduce/);
  for (const name of ["rise l0", "rise l6", "rise id", "streak browser", "streak server", "dot", "lock"]) assert.ok(animated.includes(`class="${name}"`), name);
  // The precision rule: the dot is one 150-unit module, 60 units from k and from i.
  const wordmark = readFileSync("public/platform/brand/adsbook-id-wordmark.svg", "utf8");
  assert.match(wordmark, /fill="#2563EB"/i);
  const band = readFileSync("src/platform/site/SignalBand.astro", "utf8");
  assert.match(band, /prefers-reduced-motion: reduce/, "the brand band plays the logo only when motion is allowed");
});

test("one site: every marketing page uses the shared frame, ends its title on the brand dot, and links to signup", async () => {
  const { PILLARS, CAPABILITIES, FAQ_GROUPS, FAQ_SHORT, FAQ_MORE } = await import("./site/content.ts");
  const pages = ["index", "fitur", "cara-kerja", "harga", "faq", "kontak"];
  for (const name of pages) {
    const source = readFileSync(`src/pages/platform/site/${name}.astro`, "utf8");
    assert.match(source, /<SiteLayout page=\{SITE_PAGES\./, `${name}: the shared frame`);
    assert.match(source, /class="dot-end"|<PageHead /, `${name}: the h1 ends on the dot`);
    assert.match(source, /<ClosingCta|SIGNUP_PATH|<Pricing/, `${name}: a way to sign up`);
  }
  // The home shows the same pillars that /fitur details; every pillar has a screen or numbers.
  assert.equal(PILLARS.length, 6);
  assert.equal(new Set(PILLARS.map((pillar) => pillar.id)).size, 6);
  for (const pillar of PILLARS) assert.ok(pillar.shot || pillar.specs?.length, pillar.id);
  assert.ok(CAPABILITIES.length >= 6);
  // All ad channels, not one network (Paduka, 2026-11-17): the signal pillar names them, and the
  // channels it names are the ones Analitik reports (AD_CHANNEL_LABELS).
  const { AD_CHANNEL_LABELS } = await import("../lib/ad-channel.ts");
  const signal = PILLARS.find((pillar) => pillar.id === "sinyal")!;
  for (const channel of [AD_CHANNEL_LABELS.meta, AD_CHANNEL_LABELS.google, AD_CHANNEL_LABELS.tiktok]) {
    assert.ok(signal.points.join(" ").includes(channel), `the signal pillar names ${channel}`);
  }
  const home = readFileSync("src/pages/platform/site/index.astro", "utf8");
  assert.match(home, /pemilik toko yang menjalankan iklan/i, "the home identifies its audience");
  assert.doesNotMatch(home, /semua platform iklan|semua ad platform/i, "the home does not promise universal ad integrations");
  // Every FAQ answer appears exactly once in the grouped FAQ.
  const grouped = FAQ_GROUPS.flatMap((group) => group.items);
  assert.equal(grouped.length, FAQ_SHORT.length + FAQ_MORE.length);
  assert.equal(new Set(grouped).size, grouped.length);
  // Product language: no infrastructure vendor named in the marketing copy (Paduka, 2026-11-17).
  // Rendered copy only: string literals in content.ts and the markup text of each page.
  const strings = [...readFileSync("src/platform/site/content.ts", "utf8").matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
  const markup = pages.map((name) => readFileSync(`src/pages/platform/site/${name}.astro`, "utf8").split("---").slice(2).join("---").replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>|\{[^}]*\}|<[^>]+>/g, " "));
  assert.doesNotMatch([...strings, ...markup].join("\n"), /Cloudflare|\bAstro\b|Durable Object/);
});


test("home 3D hero (Paduka, 2026-11-18): three loads on the home alone, from our own bundle, with real links and calm motion", () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.(ts|tsx|astro|mjs|js)$/.test(name) && !name.endsWith(".test.ts") ? [path] : [];
  });
  const sources = [...files("src"), ...files("scripts")].map((path) => ({ path, text: readFileSync(path, "utf8") }));
  const using = (pattern: RegExp) => sources.filter((file) => pattern.test(file.text)).map((file) => file.path).sort();
  // Seller storefronts, the admin and the inner pages never fetch a byte of it.
  assert.deepEqual(using(/from ["']three["']|import\(["']three["']\)/), ["src/platform/site/kinetic-stage.ts"]);
  assert.deepEqual(using(/import\(?\s*["']\.\/kinetic-stage/), ["src/platform/site/KineticHero3D.astro"]);
  assert.deepEqual(using(/import KineticHero3D|<KineticHero3D/), ["src/pages/platform/site/index.astro"]);

  const hero = readFileSync("src/platform/site/KineticHero3D.astro", "utf8");
  const stage = readFileSync("src/platform/site/kinetic-stage.ts", "utf8");
  assert.doesNotMatch(hero + stage, /https?:\/\//, "no CDN, font service or remote asset");
  assert.match(hero, /href=\{SIGNUP_PATH\}/, "the CTA is a real /daftar link");
  // The account button and its dialog live in the shared header, which the hero renders too.
  const header = readFileSync("src/platform/site/SiteHeader.astro", "utf8");
  assert.match(hero, /<SiteHeader variant="hero"/, "the hero uses the shared header");
  assert.doesNotMatch(header, /https?:\/\//, "the header loads nothing remote");
  assert.match(header, /id="btn-user-auth"[^>]*href="\/masuk"|href="\/masuk"[^>]*id="btn-user-auth"/, "the account button is a real /masuk link");
  assert.match(hero, /touch-action: pan-y/, "a swipe on the stage still scrolls the page");
  assert.match(stage, /prefers-reduced-motion: reduce/);
  assert.match(stage, /IntersectionObserver/, "no frame is drawn while the hero is off screen");
  assert.match(stage, /visibilityState/);

  const home = readFileSync("src/pages/platform/site/index.astro", "utf8");
  assert.match(home, /<SiteLayout page=\{SITE_PAGES\.home\} heroHeader>/);
  assert.equal(home.match(/<h1\b/g)?.length, 1, "one h1, the hero's");
  assert.match(home, /<h2 id="bukti-produk-title">/, "the former hero is the second section");
  assert.match(home, /<ShotFrame shot=\{SHOTS\.form\} caption \/>/, "below the fold the screenshot loads lazily");
  // The email the hero dialog hands to /daftar never rides in a URL (the platform Pixel reports page URLs).
  assert.doesNotMatch(hero, /name="email"/);
});

test("tracking proof (pagecopy v3): simulations are captioned illustrations of mechanisms the code has, and calm in motion", async () => {
  const band = readFileSync("src/platform/site/SignalBand.astro", "utf8");
  const strip = readFileSync("src/platform/site/SignalPipelineStrip.astro", "utf8");
  const geo = readFileSync("src/platform/site/HybridGeoSim.astro", "utf8");
  const bento = readFileSync("src/platform/site/HomeBentoGrid.astro", "utf8");
  const compare = readFileSync("src/platform/site/CompetitorCompare.astro", "utf8");
  const campaigns = readFileSync("src/platform/site/TopCampaignsShowcase.astro", "utf8");
  for (const [name, source] of [["SignalBand", band], ["SignalPipelineStrip", strip], ["HybridGeoSim", geo], ["HomeBentoGrid", bento], ["TopCampaignsShowcase", campaigns]] as const) {
    assert.match(source, /@media \(prefers-reduced-motion: reduce\)/, `${name}: CSS holds still under reduced motion`);
    assert.match(source, /matchMedia\('\(prefers-reduced-motion: reduce\)'\)/, `${name}: the script never starts the loop under reduced motion`);
    assert.match(source, /IntersectionObserver/, `${name}: plays only on screen`);
    assert.doesNotMatch(source, /https?:\/\//, `${name}: no remote asset`);
  }
  assert.doesNotMatch(compare, /https?:\/\//, "CompetitorCompare: no remote asset");
  assert.equal((band.match(/class="sim-caption">Ilustrasi /g) ?? []).length, 2, "both simulations say they are illustrations");
  assert.match(geo, /class="geo-caption">Ilustrasi /, "HybridGeoSim says it is an illustration");
  // The product reports orders and revenue per campaign, never ad spend: no invented ROAS or spend figure.
  assert.match(campaigns, /class="camp-caption">Ilustrasi /, "TopCampaignsShowcase says it is an illustration");
  const campaignCopy = campaigns.replace(/\/\*\*[\s\S]*?\*\//g, "").replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, "");
  assert.doesNotMatch(campaignCopy, /\bROAS\s*\d|\b\d+(?:[.,]\d+)?x\b|\bad spend\b/i, "no ROAS or spend figure the product cannot report");
  // White gallery: no wireframe connector lines left in the homepage diagrams.
  assert.doesNotMatch(geo + bento + band, /fork-line|map-stem|hub-rails|class="rail/, "layered UI cards, not boxes joined by lines");
  assert.ok(band.includes('class="signal-logo"'), "the animated logo stays");

  // The 8 keys the simulation shows are exactly the keys the store hashes and sends.
  const shown = JSON.parse((band.match(/const MATCH_KEYS = (\[[^\]]*\])/)?.[1] ?? "[]").replaceAll("'", '"')) as string[];
  const { buildMetaAdvancedMatching } = await import("../lib/meta-identity.ts");
  const sent = await buildMetaAdvancedMatching({ customer_name: "Rina Lestari", customer_phone: "081234567890", city: "Bandung", province: "Jawa Barat", postal_code: "40135", country: "id", external_id: "v1" });
  assert.deepEqual(shown.sort(), Object.keys(sent).filter((key) => key !== "client_user_agent").sort());
  assert.equal(shown.length, 8);

  // Rendered copy across the site: no stiff "pratinjau", no sloppy "angkanya dobel", no promise of a
  // ROAS number, no competitor/tracker/infra brand, no server signal claimed for TikTok.
  const pages = readdirSync("src/pages/platform/site").filter((name) => name.endsWith(".astro")).map((name) => `src/pages/platform/site/${name}`);
  const components = readdirSync("src/platform/site").filter((name) => name.endsWith(".astro")).map((name) => `src/platform/site/${name}`);
  const markupOf = (path: string) => readFileSync(path, "utf8").split("---").slice(2).join("---").replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, " ");
  const strings = [...readFileSync("src/platform/site/content.ts", "utf8").matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
  const bandData = [band, strip, geo, bento, compare, campaigns].flatMap((source) => [...source.matchAll(/'([^'\n]*)'/g)].map((m) => m[1]));
  const copy = [...strings, ...bandData, ...[...pages, ...components].map(markupOf), readFileSync("src/platform/state-pages.ts", "utf8")].join("\n");
  assert.doesNotMatch(copy, /pratinjau/i);
  // Professional practitioner Indonesian (writer skill): no slang, no Malay that models leak in.
  assert.doesNotMatch(copy, /\b(suapi|disuapi|nyelonong|boncos|ngebut|gantung|ngoding|rakit|percuma|kerana|tetapan|laman|senarai|ianya)\b/i, "no slang or Malayisms");
  assert.doesNotMatch(copy, /angkanya dobel/i, "accurate ad terminology: konversi ganda, never angkanya dobel");
  assert.doesNotMatch(copy, /\b(scalev|orderonline|berdu|wetracked)\b/i, "head-to-head compares capabilities without naming rival brands");
  assert.doesNotMatch(copy, /\bROAS (naik|meningkat|dijamin)\s*\d|\bdijamin\b|\d+\s*%\s*lebih (untung|tinggi)/i, "no promised result");
  assert.doesNotMatch(copy, /Cloudflare|\bAstro\b|Durable Object|AdsBookCMS/);
  assert.doesNotMatch(copy, /\b[a-z0-9-]+\.(io|co)\b/i, "no other product's domain");
  // TikTok Pixel + Events API is real code since tracking chapter 11 Phase 1
  // (src/lib/tiktok-events.ts, tiktok-outbox.ts): the copy now states all
  // three server legs, each by the API that actually carries it.
  assert.match(copy, /Conversions API/, "Meta's server leg is named");
  assert.match(copy, /offline conversion|konversi offline/i, "Google's server leg is named");
  assert.match(copy, /TikTok[^.]{0,80}Events API|Events API[^.]{0,80}TikTok/, "TikTok's server leg is named");
  assert.doesNotMatch(copy, /TikTok[^.]{0,40}(Conversions API|konversi offline|offline conversion)/, "each platform keeps its own API name");
  assert.doesNotMatch(copy, /TikTok[^.]{0,30}(hanya|cuma) (lewat )?UTM/i, "no stale UTM-only claim for TikTok");
  assert.match(readFileSync("src/layouts/BaseLayout.astro", "utf8"), /Mode Review Pemilik/);
});

test("one clean header everywhere: the inner pages carry the home's header, no extra action, no rule under it", () => {
  const header = readFileSync("src/platform/site/SiteHeader.astro", "utf8");
  assert.doesNotMatch(header, /sh-try|SIGNUP_LABEL_SHORT/, "no second signup action in the header");
  const css = header.slice(header.indexOf("<style>"));
  assert.doesNotMatch(css, /\.sh-page\s*\{[^}]*border-bottom/, "no rule under the inner-page header");
  assert.match(css, /\.sh-hero, \.sh-page \{/, "both variants share one padding");
  const head = readFileSync("src/platform/site/PageHead.astro", "utf8");
  assert.match(head, /eyebrow\?: string/);
  assert.match(head, /mask-image/, "the dot grid fades out instead of ending on a line");
});

test("borderless gallery (HOMEPAGE-DESIGN-SYSTEM v2): no phone bezel, no eyebrow pills or detail links below the hero, one pricing showcase", () => {
  const site = (name: string) => readFileSync(`src/platform/site/${name}`, "utf8");
  const page = (name: string) => readFileSync(`src/pages/platform/site/${name}.astro`, "utf8");
  // The 8px black phone bezel is retired everywhere; screenshots stand on the ShotFrame pedestal.
  const all = readdirSync("src/platform/site").filter((name) => name.endsWith(".astro")).map(site).join("\n")
    + ["index", "fitur", "cara-kerja", "harga", "faq", "kontak"].map(page).join("\n");
  assert.doesNotMatch(all, /border:\s*8px solid/, "no heavy bezel");
  assert.match(site("ShotFrame.astro"), /class="shot-stage"/);
  // Sections below the hero open on their H2: no eyebrow pills, no per-section detail links.
  for (const name of ["TopCampaignsShowcase.astro", "SignalBand.astro", "HybridGeoSim.astro", "HomeBentoGrid.astro"]) {
    assert.doesNotMatch(site(name), /pill-eyebrow|sec-kicker|signal-more|>Detail</, name);
  }
  assert.doesNotMatch(page("index"), /sec-kicker/, "the home has no kicker labels");
  assert.match(page("index"), /<ClosingCta withShot=\{false\} \/>/, "the home ends on the band, not a second screenshot");
  // One showcase: every plan stays real markup with its own signup link; 1 Tahun is chosen first.
  const pricing = site("Pricing.astro");
  assert.match(pricing, /type="radio" name="pricing-plan" value=\{plan\.code\} checked=\{plan\.code === best\}/);
  assert.match(pricing, /href=\{`\$\{SIGNUP_PATH\}\?paket=\$\{plan\.code\}`\}/);
  assert.match(pricing, /Server tracking 1:1 untuk Meta, Google, dan TikTok/, "the three server legs, as built");
  // The comparison is an open table: no outer card, no dark header.
  assert.doesNotMatch(site("CompetitorCompare.astro"), /compare-card|background: var\(--ink\)/);
});

test("PLATFORM-SEO §1: /coba is retired — no page, no route, no link, not in the sitemap", async () => {
  const { existsSync } = await import("node:fs");
  assert.equal(existsSync("src/pages/platform/site/coba.astro"), false);
  assert.equal(platformSitePath("/coba"), null);
  assert.ok(!Object.values(SITE_PAGES).some((page) => page.path === "/coba"));
  const sources = readdirSync("src/platform/site").map((name) => readFileSync(`src/platform/site/${name}`, "utf8")).join("\n");
  assert.doesNotMatch(sources, /href="\/coba"/);
});

test("PLATFORM-SEO §5: no 'tanpa kartu', and Mode Preview (no deadline) is never run together with the 48-hour grace (after a paid term)", () => {
  const files = [
    ...readdirSync("src/pages/platform/site").filter((name) => name.endsWith(".astro")).map((name) => `src/pages/platform/site/${name}`),
    ...readdirSync("src/platform/site").map((name) => `src/platform/site/${name}`),
    "src/pages/platform/signup.astro",
    "src/pages/platform/masuk.astro",
  ];
  const copy = files.map((file) => readFileSync(file, "utf8")).join("\n");
  assert.doesNotMatch(copy, /tanpa kartu/i, "a Western 'no credit card' phrase; buyers here pay by QRIS or Virtual Account");
  // One sentence (up to a quote, full stop or semicolon) naming both reads as "preview lasts 48 hours".
  assert.doesNotMatch(copy, /Mode Preview[^.;"'`]*48 jam/, "Mode Preview and the 48-hour grace in one phrase");
  const pricing = readFileSync("src/platform/site/Pricing.astro", "utf8");
  assert.match(pricing, /Mode Preview tanpa batas waktu persiapan/);
  assert.match(pricing, /Masa tenggang 48 jam setelah jatuh tempo langganan/);
});

test("PLATFORM-SEO §3: every indexable inner page shows the breadcrumb its BreadcrumbList describes; the home and legal pages have none", async () => {
  const { breadcrumbName } = await import("./site/site.ts");
  const files: Record<string, string> = { fitur: "fitur", caraKerja: "cara-kerja", harga: "harga", faq: "faq", kontak: "kontak" };
  for (const [key, page] of Object.entries(SITE_PAGES)) {
    const data = JSON.parse(siteJsonLd({ PLATFORM_SITE_URL: "https://adsbook.id" }, page)) as { "@graph": Array<Record<string, any>> };
    const crumbs = data["@graph"].find((node) => node["@type"] === "BreadcrumbList");
    assert.equal(data["@graph"].some((node) => node["@type"] === "WebSite"), page.path === "/", `${key}: site name on the home only`);
    if (!files[key]) {
      assert.equal(crumbs, undefined, `${key}: no breadcrumb`);
      continue;
    }
    assert.deepEqual(crumbs?.itemListElement.map((item: Record<string, unknown>) => [item.position, item.name, item.item]), [
      [1, "Beranda", "https://adsbook.id/"],
      [2, page.nav, `https://adsbook.id${page.path}`],
    ]);
    // The page passes the same label to its visible breadcrumb.
    assert.match(readFileSync(`src/pages/platform/site/${files[key]}.astro`, "utf8"), new RegExp(`<PageHead crumb=\\{breadcrumbName\\(SITE_PAGES\\.${key}\\)\\}`), key);
    assert.equal(breadcrumbName(page), page.nav);
  }
  assert.match(readFileSync("src/platform/site/PageHead.astro", "utf8"), /aria-label="Breadcrumb"/);
});

/** Width and height from a PNG's IHDR chunk. */
const pngSize = (buffer: Buffer) => [buffer.readUInt32BE(16), buffer.readUInt32BE(20)];

test("PLATFORM-SEO §4: every page has its own 1200×630 share card under 120 KB, with alt text; the layout declares it and a large preview", async () => {
  const { existsSync } = await import("node:fs");
  const { ogImageFor } = await import("./site/site.ts");
  const seen = new Map<string, string>();
  for (const [key, page] of Object.entries(SITE_PAGES)) {
    assert.ok(page.ogImage && page.ogImageAlt, key);
    const file = `public${page.ogImage}`;
    assert.ok(existsSync(file), file);
    const bytes = readFileSync(file);
    assert.equal(bytes.subarray(1, 4).toString(), "PNG", `${file} is a PNG every share preview reads`);
    assert.deepEqual(pngSize(bytes), [1200, 630], file);
    assert.ok(bytes.length <= 120 * 1024, `${file} is ${bytes.length} bytes`);
    assert.ok(page.ogImageAlt!.length >= 10 && page.ogImageAlt!.length <= 125, `${key} alt`);
    // Unique per page; the two legal pages share one card on purpose.
    if (seen.has(page.ogImage!)) assert.deepEqual([seen.get(page.ogImage!), key].sort(), ["privasi", "syarat"]);
    seen.set(page.ogImage!, key);
    assert.match(ogImageFor({ PLATFORM_SITE_URL: "https://adsbook.id" }, page).url, /^https:\/\/adsbook\.id\/og\/og-[a-z-]+\.png$/);
  }
  const layout = readFileSync("src/platform/site/SiteLayout.astro", "utf8");
  for (const tag of ['property="og:image"', 'property="og:image:width" content="1200"', 'property="og:image:height" content="630"', 'property="og:image:alt"', 'name="twitter:card" content="summary_large_image"', 'name="twitter:image"']) {
    assert.ok(layout.includes(tag), tag);
  }
  assert.match(layout, /page\.noindex \? <meta name="robots" content="noindex, nofollow" \/> : <meta name="robots" content="max-image-preview:large" \/>/);
});

test("PLATFORM-SEO §4 (Paduka, 2026-11-19): the in-page 2.5D banners are retired; the pages keep their content and the share cards stay", async () => {
  const { existsSync } = await import("node:fs");
  const pages = ["index", "fitur", "cara-kerja", "harga", "faq", "kontak"].map((name) => readFileSync(`src/pages/platform/site/${name}.astro`, "utf8"));
  // Marketing components only: the sign-in studio (AuthSplit.astro, /masuk, /daftar) keeps its own illustration.
  const marketing = readdirSync("src/platform/site").filter((name) => name !== "AuthSplit.astro").map((name) => readFileSync(`src/platform/site/${name}`, "utf8"));
  assert.equal(existsSync("src/platform/site/VisualBanner.astro"), false);
  assert.doesNotMatch([...pages, ...marketing].join("\n"), /VisualBanner|\/visual\//, "no banner and no illustration on a marketing page");
  assert.match(pages[0], /<ClosingCta withShot=\{false\} \/>/, "the home ends on the band alone");
  for (const name of ["fitur", "cara-kerja", "harga", "faq", "kontak"]) assert.equal(existsSync(`public/visual/${name}.webp`), false, name);
  // The one illustration left is the sign-in studio's (feat/auth-minimalist-step-studio).
  assert.ok(existsSync("public/visual/home-closing.webp"));
  for (const page of Object.values(SITE_PAGES)) assert.ok(existsSync(`public${page.ogImage}`), page.ogImage);
});

test("PLATFORM-SEO §3: /llms.txt summarises the site from its public pages and never names sign-in, admin or APIs", async () => {
  const { platformLlmsTxt } = await import("./site/site.ts");
  const text = platformLlmsTxt({ PLATFORM_SITE_URL: "https://adsbook.id" });
  assert.match(text, /^# adsbook\.id\n\n> /);
  for (const page of Object.values(SITE_PAGES)) assert.ok(text.includes(`(https://adsbook.id${page.path === "/" ? "/" : page.path})`), page.path);
  assert.doesNotMatch(text, /\/daftar|\/masuk|\/platform|\/admin|\/api\/|\/hello|tanpa kartu/);
  assert.match(text, /Mode Preview gratis tanpa batas waktu persiapan/);
});


test("the closing band counts the required setup steps a new physical store really owes (bank account included since Entry 333; quotes on adsbook.id's Mengantar account since ADR-045)", async () => {
  const { SETUP_STEPS } = await import("./site/content.ts");
  const { buildSetupChecklist } = await import("../lib/setup-checklist.ts");
  const fresh = { catalogMode: "physical", physicalCatalog: false, digitalProduct: false, prepaid: false, storeName: true, product: false, primaryWarehouse: false, mengantar: true, mengantarOwnKey: false, payment: false, codDisabledProvinces: 15, enabledCouriers: 4, signals: false, customDomain: false, businessAddress: false } as const;
  const owed = buildSetupChecklist(fresh).filter((step) => step.required && !step.done);
  assert.equal(SETUP_STEPS.length, owed.length);
  const words = ["", "satu", "dua", "tiga", "empat", "lima"];
  assert.match(readFileSync("src/platform/site/ClosingCta.astro", "utf8"), new RegExp(`selesaikan ${words[owed.length]} langkah`));
  // The signup page's note says the same count, and never asks for a Mengantar key (ADR-045 silent default).
  const physicalNote = /data-next-steps="physical">([^<]*)</.exec(readFileSync("src/pages/platform/signup.astro", "utf8"))?.[1] ?? "";
  assert.match(physicalNote, new RegExp(`^Setelah daftar: ${owed.length} langkah`));
  assert.doesNotMatch(physicalNote, /API key|Mengantar/);
});

test("AUTH-MINIMALIST-STEP-UX-SPEC: /masuk and /daftar are one studio — no header, no footer, the wordmark and legal line in the studio", () => {
  const layout = readFileSync("src/platform/site/SiteLayout.astro", "utf8");
  assert.match(layout, /\{!heroHeader && !authStage && <SiteHeader /);
  assert.match(layout, /\{!authStage && <footer class="site-footer">/);
  assert.doesNotMatch(layout, /quietHeader/, "the old floating wordmark header is gone");
  for (const page of ["src/pages/platform/masuk.astro", "src/pages/platform/signup.astro"]) {
    assert.match(readFileSync(page, "utf8"), /<SiteLayout page=\{(LOGIN|SIGNUP)_PAGE\} authStage>/, page);
  }
  const studio = readFileSync("src/platform/site/AuthSplit.astro", "utf8");
  assert.match(studio, /min-height: 100svh/);
  assert.match(studio, /class="panel-top"[\s\S]*adsbook-id-wordmark\.svg/, "the wordmark tops the studio panel");
  assert.equal((studio.match(/href="\/syarat">Syarat Layanan<\/a> · <a href="\/privasi">Kebijakan Privasi<\/a>/g) ?? []).length, 2, "one legal line for the panel and one for a phone");
  assert.match(studio, /prefers-reduced-motion: reduce/);
});

test("AUTH-MINIMALIST-STEP-UX-SPEC §4: the bot check is explicit, invisible unless needed, full width, light, and waits at most 4 seconds; no vendor in the copy", () => {
  const signup = readFileSync("src/pages/platform/signup.astro", "utf8");
  for (const option of ["size: 'flexible'", "theme: 'light'", "appearance: 'interaction-only'", "language: 'id'", "'error-callback'", "'expired-callback'"]) {
    assert.ok(signup.includes(option), option);
  }
  assert.match(signup, /turnstile\/v0\/api\.js\?render=explicit&onload=__adsbookTurnstileReady/);
  assert.match(signup, /setTimeout\(resolve, 4000\)/, "a token still in flight is waited for, at most 4 seconds");
  // Every field of the three steps stays in the one form: a password manager sees email and new password together.
  const form = signup.slice(signup.indexOf('<form'), signup.indexOf('</form>'));
  for (const name of ["catalog_mode", "store_name", "slug", "email", "whatsapp", "password", "terms"]) assert.ok(form.includes(`name="${name}"`), name);
  assert.match(form, /autocomplete="email"[\s\S]*autocomplete="new-password"/);
  // Server errors return to their step.
  // Step 1 is the catalog and the address; the store's name is asked on step 2 with the owner's contact.
  assert.match(signup, /slug: \{[^}]*step: 1 \}/);
  assert.match(signup, /storeName: \{[^}]*step: 2 \}/);
  const step1 = signup.slice(signup.indexOf('data-step-panel="1"'), signup.indexOf('data-step-panel="2"'));
  assert.ok(step1.includes('name="slug"') && !step1.includes('name="store_name"'), "step 1 holds the address, not the name");
  assert.doesNotMatch(signup, /slugPill|slugReadout|slugEditor|slugEdit\b|toSlug\(/, "no address badge, disclosure or name-derived address");
  assert.match(signup, /email: \{[^}]*step: 2 \}/);
  // Product copy names no infrastructure vendor (Paduka, 2026-11-17).
  const markup = signup.split("<script>")[0].replace(/<script[^>]*>[\s\S]*?<\/script>|<!--[\s\S]*?-->/g, "");
  assert.doesNotMatch(markup.split("---").slice(2).join("---").replace(/\{[^}]*\}|<[^>]+>/g, " "), /Cloudflare|Turnstile/);
});

test("iOS viewport: the auth studio and the home hero size from the small viewport, and the stage refits only for real geometry", () => {
  const studio = readFileSync("src/platform/site/AuthSplit.astro", "utf8");
  const hero = readFileSync("src/platform/site/KineticHero3D.astro", "utf8");
  const stage = readFileSync("src/platform/site/kinetic-stage.ts", "utf8");
  // A stable first screen while Safari's bars come and go; min-height so taller content still scrolls.
  assert.match(studio, /min-height: 100vh;\s*min-height: 100svh;/);
  assert.doesNotMatch(studio, /\d+dvh/, "no dynamic-viewport sizing in the studio");
  assert.match(hero, /min-height: 520px;\s*min-height: max\(520px, 100vh\);\s*min-height: max\(520px, 100svh\);/);
  assert.doesNotMatch(hero, /\d+dvh/, "no dynamic-viewport sizing in the hero");
  assert.doesNotMatch(hero, /\n\s*height: 100s?vh/, "a minimum, never a fixed height that clips the copy");
  // A pinch that starts on the stage still zooms the page.
  assert.match(hero, /touch-action: pan-y; touch-action: pan-y pinch-zoom;/);
  // The visual viewport (pinch, keyboard, bars) never refits the stage; an unchanged geometry never resizes the canvas.
  assert.doesNotMatch(stage, /visualViewport\?*\.addEventListener/);
  assert.match(stage, /if \(geometry === fitted\) return false;/);
  assert.match(stage, /matchMedia\(`\(resolution: \$\{window\.devicePixelRatio \|\| 1\}dppx\)`\)/);
  // No zoom lock anywhere on the site's pages.
  assert.doesNotMatch(readFileSync("src/platform/site/SiteLayout.astro", "utf8"), /maximum-scale|user-scalable/);
});
