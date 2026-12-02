// The admin top bar's two menus, the account menu and the notification bell,
// at a desktop and a phone width. The account menu did not open at all after
// the Base UI move (2026-11-24): its heading label threw Base UI error #31
// because a GroupLabel needs a Menu.Group. Nothing tested it.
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
  await page.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
}

for (const width of [1366, 390]) {
  test(`top bar at ${width}: account menu and notifications open and act`, async ({ page }) => {
    await page.setViewportSize({ width, height: 860 });
    await signIn(page);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => { if (message.type() === "error" && /Base UI error/.test(message.text())) errors.push(message.text()); });

    // The plan rides on the account button (a dot on a phone, a chip from lg); no separate plan link.
    await expect(page.locator(width >= 1024 ? "[data-account-plan-chip]" : "[data-account-plan]")).toBeVisible();
    await expect(page.locator("#headerPlanBadge")).toHaveCount(0);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `topbar at ${width}px must not overflow`).toBeLessThanOrEqual(0);

    // Account menu: who is signed in, links, Langganan, New Update, Keluar.
    await page.getByRole("button", { name: /^Menu akun/ }).click();
    const account = page.getByRole("menu");
    await expect(account.getByRole("menuitem", { name: /Profil & keamanan/ })).toBeVisible();
    await expect(account.getByRole("menuitem", { name: /Langganan/ })).toBeVisible();
    await expect(account.getByRole("menuitem", { name: "Keluar" })).toBeVisible();
    await account.getByRole("menuitem", { name: /New Update/ }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page.getByRole("heading", { name: "New Update" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // Notifications: the bell opens its panel with a heading and the mute switch.
    await page.getByRole("button", { name: /^Notifikasi/ }).click();
    await expect(page.getByText("Notifikasi", { exact: true })).toBeVisible();
    const mute = page.getByRole("menuitem", { name: /^(Bisukan|Bunyikan) notifikasi$/ });
    await expect(mute).toBeVisible();
    // Every action in the panel is a menu item: the arrow keys reach the mute switch,
    // and choosing it keeps the panel open.
    for (let step = 0; step < 6 && !(await mute.evaluate((el) => el === document.activeElement)); step += 1) await page.keyboard.press("ArrowDown");
    await expect(mute).toBeFocused();
    const before = await mute.getAttribute("aria-label");
    await page.keyboard.press("Enter");
    await expect(mute).not.toHaveAttribute("aria-label", before!);
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);

    // Keluar signs out.
    await page.getByRole("button", { name: /^Menu akun/ }).click();
    await page.getByRole("menu").getByRole("menuitem", { name: "Keluar" }).click();
    await page.waitForURL(/\/hello/);
    expect(errors).toEqual([]);
  });
}

test("menus with a heading open: order actions and payment actions", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 860 });
  await signIn(page);
  const errors: string[] = [];
  page.on("console", (message) => { if (message.type() === "error" && /Base UI error/.test(message.text())) errors.push(message.text()); });

  await page.goto(`${STORE}/admin/orders`);
  await page.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
  await page.getByRole("button", { name: /Aksi/ }).first().click();
  await expect(page.getByRole("menu").getByText(/^Order /)).toBeVisible();
  await expect(page.getByRole("menu").getByRole("menuitem", { name: /Lihat Detail Order/ })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.goto(`${STORE}/admin/payments`);
  await page.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
  await page.getByRole("button", { name: "Buka aksi pembayaran" }).click();
  await expect(page.getByRole("menu").getByText("Pembayaran", { exact: true })).toBeVisible();
  await expect(page.getByRole("menu").getByRole("menuitem", { name: "Buka rekonsiliasi" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("Dashboard filters load their list on first click and still filter", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 860 });
  const scripts: string[] = [];
  page.on("request", (request) => { if (request.resourceType() === "script") scripts.push(request.url()); });
  await signIn(page);
  await page.goto(`${STORE}/admin/dashboard`);
  await page.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
  const loaded = (name: string) => scripts.some((url) => new RegExp(`/${name}\\.`).test(url));
  expect(["dropdown-menu", "popover", "AdminDateRangePanel", "FilterSelectMenu", "AccountMenu", "NotificationPanel"].filter(loaded), "no menu or popover code with the first paint").toEqual([]);

  // Pembanding: the first click opens the list; a pick closes it and shows the choice.
  const compare = page.locator("#dashboard-compare");
  await compare.click();
  await expect(page.getByRole("menuitemradio").first()).toBeVisible();
  const option = page.getByRole("menuitemradio").last();
  const choice = (await option.textContent())!.trim();
  await option.click();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.locator("#dashboard-compare")).toContainText(choice);

  // The date range opens its presets on the first click and applies one.
  await page.getByRole("button", { name: /hari|Hari ini|Kemarin|Rentang|minggu|bulan/i }).first().click();
  const popup = page.locator('[data-slot="popover-content"]');
  const preset = popup.getByRole("button", { name: "Kemarin", exact: true });
  await expect(preset).toBeVisible();
  // Presets: the arrows move between them without applying one or closing the popup.
  const presets = popup.locator("button[data-preset]");
  await expect(presets.and(page.locator('[tabindex="0"]'))).toHaveCount(1);
  await presets.and(page.locator('[tabindex="0"]')).focus();
  await page.keyboard.press("ArrowDown");
  await expect(popup).toBeVisible();
  await expect(presets.and(page.locator(":focus"))).toHaveCount(1);
  // The day grid: one tab stop, each day named in full, the arrows move a day, Home/End stay in the row.
  const today = popup.getByRole("button", { name: /, hari ini$/ });
  await expect(today).toHaveAttribute("tabindex", "0");
  await today.focus();
  await page.keyboard.press("ArrowLeft");
  const focused = popup.locator("[data-day-grid] button:focus");
  await expect(focused).toHaveAttribute("aria-label", /^\w+, \d+ \w+ \d{4}$/);
  // A week back, so the whole row is in the past whatever weekday today is.
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Home");
  await expect(focused).toHaveAttribute("aria-label", /^Minggu, /);
  await page.keyboard.press("End");
  await expect(focused).toHaveAttribute("aria-label", /^Sabtu, /);
  // Paging back a month keeps one day in the tab order.
  await popup.getByRole("button", { name: "Bulan sebelumnya" }).click();
  await expect(popup.locator('[data-day-grid] button[tabindex="0"]')).toHaveCount(1);
  await preset.click();
  await expect(popup).toHaveCount(0);
  // The active preset, clicked again, still closes the popup.
  await page.locator("section[aria-label='Date range dan pembanding'] button").first().click();
  await popup.getByRole("button", { name: "Kemarin", exact: true }).click();
  await expect(popup).toHaveCount(0);
  await expect(page.locator("section[aria-label='Date range dan pembanding'] button").first()).toContainText("Kemarin");
});

test("dropdown click-away leaves no lingering focus border and #admin-main stays borderless", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);

  const expectNoFocusBorder = async (locator: ReturnType<Page["locator"]>, label: string) => {
    const state = await locator.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        isActive: document.activeElement === el,
        focusVisible: el.matches(":focus-visible"),
        outlineStyle: cs.outlineStyle,
        outlineWidth: cs.outlineWidth,
      };
    });
    expect(state.focusVisible, `${label} must not stay :focus-visible after pointer click-away`).toBe(false);
    expect(state.outlineStyle === "none" || state.outlineWidth === "0px", `${label} must not show an outline`).toBe(true);
  };

  // 1. Dashboard compare dropdown → click empty page area
  const compare = page.locator("#dashboard-compare");
  await compare.click();
  await expect(page.getByRole("menu")).toBeVisible();
  const menuAnim = await page.locator('[data-slot="dropdown-menu-content"]').evaluate((el) => getComputedStyle(el).animationName);
  expect(menuAnim, "admin dropdowns open immediately without decorative animation").toBe("none");
  await page.mouse.click(700, 110);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expectNoFocusBorder(compare, "#dashboard-compare");
  await expectNoFocusBorder(page.locator("#admin-main"), "#admin-main");

  // 2. Account menu → click empty page area
  const accountBtn = page.getByRole("button", { name: /^Menu akun/ });
  await accountBtn.click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.mouse.click(700, 110);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expectNoFocusBorder(accountBtn, "Account menu trigger");

  // 3. Keyboard Escape still restores focus to trigger for accessibility
  await compare.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(compare).toBeFocused();

  // 4. Orders row action menu → click empty area
  await page.goto(`${STORE}/admin/orders`);
  await page.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
  const orderAction = page.getByRole("button", { name: /Aksi order/ }).first();
  await orderAction.click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.mouse.click(700, 110);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expectNoFocusBorder(orderAction, "Orders row action trigger");
  await expectNoFocusBorder(page.locator("#admin-main"), "#admin-main on orders");

  // 5. A dialog closed in code (useConfirm's Batal) by keyboard returns focus to the row menu, never <body>.
  const dialog = page.getByRole("dialog");
  const openDeleteByKeyboard = async () => {
    await orderAction.focus();
    await page.keyboard.press("Enter");
    const item = page.getByRole("menuitem", { name: /Hapus pesanan/ });
    await expect(item).toBeVisible();
    await item.focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
  };
  await openDeleteByKeyboard();
  await dialog.getByRole("button", { name: "Batal" }).focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(orderAction, "keyboard Batal returns focus to the row menu").toBeFocused();

  // 6. The same Batal by mouse leaves no focus ring on the trigger (a pointer user has no focus to lose).
  await orderAction.click();
  await page.getByRole("menuitem", { name: /Hapus pesanan/ }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Batal" }).click();
  await expect(dialog).toHaveCount(0);
  await expectNoFocusBorder(orderAction, "Orders row action trigger after a mouse Batal");

  // 7. Then a keyboard user who tabs into the page again and uses Batal still gets focus back.
  await openDeleteByKeyboard();
  await dialog.getByRole("button", { name: "Batal" }).focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(orderAction, "keyboard after mouse: focus still returns").toBeFocused();
});

test("keyboard focus is visible in the accent on primitives, ads tabs and plain links; a click into a field adds no second frame", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await signIn(page);
  // What the browser actually paints once the ring's transition has settled.
  const indicator = (locator: ReturnType<Page["locator"]>) =>
    locator.evaluate(async (el) => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const cs = getComputedStyle(el);
      const accent = /rgb\(37, 99, 235\)/;
      const rings = cs.boxShadow.split(/,(?![^(]*\))/).filter((part) => accent.test(part) && !/ 0px 0px 0px 0px/.test(part));
      return {
        focusVisible: el.matches(":focus-visible"),
        outline: cs.outlineStyle === "none" ? 0 : parseFloat(cs.outlineWidth),
        accentRing: rings.length > 0,
      };
    });
  const tabIn = async (locator: ReturnType<Page["locator"]>) => {
    await locator.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
  };

  for (const path of ["/admin/ads/google", "/admin/ads/meta", "/admin/ads/tiktok"]) {
    await page.goto(`${STORE}${path}`);
    // The active tab: its 2px underline stays, and the inset ring draws the other three sides.
    const active = page.locator(".tab-btn").first();
    await tabIn(page.locator(".tab-btn").nth(1));
    await page.keyboard.press("Shift+Tab");
    const state = await indicator(active);
    expect(state.focusVisible, `${path} active tab is keyboard-focused`).toBe(true);
    expect(state.accentRing, `${path} tab shows an accent focus ring`).toBe(true);
    expect(state.outline, `${path} tab draws no outline over its underline`).toBe(0);
  }

  await page.goto(`${STORE}/admin/orders`);
  await page.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
  // A shadcn Button and a Base UI checkbox (a <span>): their own 2px accent ring.
  const exportCsv = page.getByRole("button", { name: /Export CSV/ });
  await tabIn(exportCsv);
  const button = await indicator(exportCsv);
  expect(button.focusVisible).toBe(true);
  expect(button.accentRing, "a shadcn Button shows an accent focus ring").toBe(true);
  expect(button.outline, "and no second outline around it").toBe(0);
  const checkbox = page.locator('[aria-label="Tabel order desktop"] [role="checkbox"]').first();
  await tabIn(checkbox);
  expect((await indicator(checkbox)).accentRing, "a Base UI checkbox shows an accent focus ring").toBe(true);

  // A mouse click into a text field: its own focus frame only, no outline on top.
  const search = page.getByPlaceholder(/Invoice, nama/);
  await search.click();
  expect((await indicator(search)).outline, "no outline over a clicked field").toBe(0);

  // A mouse click on a button leaves no ring behind.
  await page.mouse.click(5, 300);
  await exportCsv.click();
  await page.keyboard.press("Escape").catch(() => undefined);
  const afterPointer = await indicator(exportCsv);
  expect(afterPointer.focusVisible, "no lingering focus ring after a pointer press").toBe(false);
});

test("the WhatsApp CRM chips read in full in the orders table", async ({ page }) => {
  await signIn(page);
  for (const width of [1280, 1366]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`${STORE}/admin/orders`);
    await page.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
    const group = page.locator('[aria-label="Tabel order desktop"] [aria-label="Tahap follow-up"]').first();
    await expect(group.locator("a, button")).toHaveCount(10);
    // Equal fifths of the 244px column cut "Welcome" and "Process" to "Welc…" (PR #108).
    const cut = await group.locator("span.truncate").evaluateAll((spans) =>
      spans.filter((span) => (span as HTMLElement).scrollWidth > (span as HTMLElement).clientWidth + 0.5).map((span) => span.textContent),
    );
    expect(cut, `no CRM chip label is truncated at ${width}px`).toEqual([]);
  }
  // At 1366 the whole table fits: nothing scrolls, and the pinned Aksi column covers no chip.
  const fit = await page.evaluate(() => {
    const table = document.querySelector('[aria-label="Tabel order desktop"] table') as HTMLElement;
    const row = table.querySelector("tbody tr") as HTMLElement;
    const chips = (row.querySelector('[aria-label="Tahap follow-up"]') as HTMLElement).getBoundingClientRect();
    const aksi = (row.lastElementChild as HTMLElement).getBoundingClientRect();
    return { scrolls: table.parentElement!.scrollWidth > table.parentElement!.clientWidth + 1, overlap: Math.round(chips.right - aksi.left) };
  });
  expect(fit.scrolls, "the orders table fits 1366 without scrolling").toBe(false);
  expect(fit.overlap, "the Aksi column covers no CRM chip").toBeLessThanOrEqual(0);
});

test("Panduan chapters render screenshots and workflow diagrams cleanly at 1366 and 390", async ({ page }) => {
  await signIn(page);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));

  for (const width of [1366, 390]) {
    await page.setViewportSize({ width, height: 860 });
    for (const slug of ["mulai", "pesanan", "pengiriman", "pembayaran", "katalog", "iklan-analitik", "pengaturan", "integrasi"]) {
      await page.goto(`${STORE}/admin/docs/${slug}`);
      await page.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));
      const imgs = page.locator(".docs-prose figure img");
      const count = await imgs.count();
      for (let i = 0; i < count; i += 1) {
        const img = imgs.nth(i);
        await img.scrollIntoViewIfNeeded();
        await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);
      }
      const svgs = page.locator('.docs-prose figure svg[role="img"]');
      const svgCount = await svgs.count();
      for (let i = 0; i < svgCount; i += 1) {
        const box = await svgs.nth(i).boundingBox();
        expect(box && box.width > 100 && box.height > 40, `${slug} SVG diagram rendered`).toBe(true);
      }
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `/admin/docs/${slug} at ${width}px must not overflow`).toBeLessThanOrEqual(0);
      if (slug === "mulai") {
        await page.locator('.docs-prose figure svg[role="img"]').first().scrollIntoViewIfNeeded();
        await page.screenshot({ path: `test-results/docs-mulai-${width}.png` });
      }
    }
  }
  expect(errors).toEqual([]);
});
