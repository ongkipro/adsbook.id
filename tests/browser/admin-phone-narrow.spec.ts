// The seller admin on the narrowest phone in use (iPhone SE, 320px). The top bar
// once laid the store mark under the search button (26px of overlap: a tap on
// the mark opened search), the bottom navigation cut "Dashboard" and
// "Pengiriman", the breadcrumb was a clipped word under the page's own h1, and
// the Pesanan toolbar's dispatch button ran 2px past its frame (the seeded store
// has no order ready to push, so that button is proven on the demo store, not here).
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

/** Pairs of top bar targets whose boxes overlap, in px. */
const topBarOverlaps = (page: Page) =>
  page.evaluate(() => {
    const boxes = [...document.querySelectorAll(".admin-topbar a, .admin-topbar button")]
      .map((el) => ({ name: el.getAttribute("aria-label") ?? el.textContent?.trim() ?? el.tagName, box: el.getBoundingClientRect() }))
      .filter(({ box }) => box.width > 0 && box.height > 0);
    const overlaps: string[] = [];
    for (let i = 0; i < boxes.length; i += 1)
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i].box, b = boxes[j].box;
        const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (x > 0.5 && y > 0.5) overlaps.push(`${boxes[i].name} × ${boxes[j].name}: ${Math.round(x)}px`);
      }
    return overlaps;
  });

for (const width of [320, 375]) {
  test(`admin at ${width}px: top bar, bottom navigation and Pesanan toolbar fit`, async ({ page }) => {
    await page.setViewportSize({ width, height: 640 });
    await signIn(page);
    await page.goto(`${STORE}/admin/orders`);
    await page.waitForFunction(() => [...document.querySelectorAll("astro-island")].every((el) => !el.hasAttribute("ssr")));

    expect(await topBarOverlaps(page), "no two top bar targets overlap").toEqual([]);
    const lastTarget = await page.evaluate(() => Math.max(...[...document.querySelectorAll(".admin-topbar a, .admin-topbar button")].map((el) => el.getBoundingClientRect()).filter((b) => b.width > 0).map((b) => b.right)));
    expect(lastTarget, "the account button stays on screen").toBeLessThanOrEqual(width);

    // The plan is a dot on the account avatar; the button's name says it in words.
    await expect(page.locator("[data-account-plan]")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Menu akun/ })).toHaveAttribute("aria-label", /^Menu akun \(Owner\), Paket Pro aktif/);
    // The page names itself once: the h1, not a clipped breadcrumb word above it.
    await expect(page.locator('.admin-topbar nav[aria-label="breadcrumb"]')).toBeHidden();
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

    const cutLabels = await page.evaluate(() =>
      [...document.querySelectorAll(".admin-bottom-nav a > span:last-child, .admin-bottom-nav button > span:last-child")]
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.textContent),
    );
    expect(cutLabels, "every bottom navigation label reads whole").toEqual([]);

    // The orders list's own toolbar: no button inside the frame runs past its right edge.
    const overflow = await page.evaluate(() => {
      const frame = document.querySelector('[data-slot="data-table-shell"]');
      if (!frame) return Infinity;
      const limit = frame.getBoundingClientRect().right;
      // A button inside a sideways scroller (the status tabs) is meant to sit past the edge.
      const inScroller = (el: Element) => {
        for (let node = el.parentElement; node && node !== frame; node = node.parentElement) if (getComputedStyle(node).overflowX !== "visible") return true;
        return false;
      };
      return [...frame.querySelectorAll("button")]
        .filter((el) => !inScroller(el))
        .map((el) => el.getBoundingClientRect())
        .filter((b) => b.width > 0)
        .reduce((max, b) => Math.max(max, b.right - limit), -Infinity);
    });
    expect(overflow, "no button runs past the list frame").toBeLessThanOrEqual(0.5);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  });
}
