// The admin page heading contract (AdminPageHeader): the title said once (the top
// bar is a breadcrumb), a one-line description, the page's own actions only.
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { adminNavGroups } from "../components/admin/admin-navigation.ts";

const pages = [...globSync("src/pages/admin/**/*.astro"), ...globSync("src/components/admin/*.astro")];
/** Sidebar destinations: a header button that only goes there is a second menu. */
const menuHrefs = new Set(adminNavGroups.flatMap((group) => group.items.flatMap((item) => [item.href, ...(item.children ?? []).map((child) => child.href)])));

test("the page heading is the shared AdminPageHeader, the page's only h1", () => {
  const header = readFileSync("src/components/admin/AdminPageHeader.astro", "utf8");
  assert.match(header, /<h1\b/, "the page title is the h1");
  const shell = readFileSync("src/components/admin/AdminShell.tsx", "utf8");
  assert.doesNotMatch(shell, /<h1\b/, "the top bar names the location (a breadcrumb), not a second title");
  // No page hand-builds a title row next to the shared one.
  const handRolled = pages.filter((file) => file !== "src/components/admin/AdminPageHeader.astro" && /<h[12] class="text-xl font-semibold tracking-tight/.test(readFileSync(file, "utf8")));
  assert.deepEqual(handRolled, []);
});

test("every admin page has a title h1: the shared header, or its island's own", () => {
  const untitled: string[] = [];
  for (const file of globSync("src/pages/admin/**/*.astro")) {
    const source = readFileSync(file, "utf8");
    if (!source.includes("<AdminLayout")) continue;
    if (/<(?:AdminPageHeader|SettingsLayout|SectionRailLayout|ProfileLayout)\b|<h1\b/.test(source)) continue;
    // A page that is one island (Pengiriman, an order) titles itself inside it.
    const islands = [...source.matchAll(/<([A-Z]\w+)[^>]*\bclient:/g)].map((match) => match[1]);
    const titled = islands.some((name) => {
      const from = source.match(new RegExp(`import\\s+(?:\\{[^}]*\\b${name}\\b[^}]*\\}|${name})\\s+from\\s+'([^']+)'`))?.[1];
      if (!from) return false;
      const base = path.resolve(path.dirname(file), from);
      const target = [base, `${base}.tsx`, `${base}.ts`].find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
      return target ? /<h1\b/.test(readFileSync(target, "utf8")) : false;
    });
    if (!titled) untitled.push(file);
  }
  assert.deepEqual(untitled, []);
});

test("a page description is one short line, not a list of tasks", () => {
  const long: string[] = [];
  for (const file of pages) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/description[=:]\s*(?:"([^"]+)"|'([^']+)')/g)) {
      const text = match[1] ?? match[2];
      if (text.length > 80) long.push(`${file}: ${text.length} chars — ${text}`);
    }
  }
  assert.deepEqual(long, []);
});

test("header actions act on the page: at most one primary, never a shortcut to a menu", () => {
  const offenders: string[] = [];
  for (const file of pages) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/<(?:a|div)\b[^>]*slot="actions"[\s\S]*?(?=<\/AdminPageHeader>|<\/SectionRailLayout>|<\/SettingsLayout>|<\/ProfileLayout>)/g)) {
      const block = match[0];
      const primaries = (block.match(/btn-primary|class=\{buttonVariants\(\)\}/g) ?? []).length;
      if (primaries > 1) offenders.push(`${file}: ${primaries} primary actions`);
      for (const href of block.matchAll(/href="([^"]+)"/g)) {
        if (menuHrefs.has(href[1])) offenders.push(`${file}: header button to the menu item ${href[1]}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test("a row that scrolls sideways never scrolls up and down", () => {
  // `overflow-x: auto` alone computes the other axis to `auto` as well, so a row
  // whose content is a pixel taller than it (an underline, a focus ring) can be
  // dragged vertically. Every single-row scroller pins that axis shut.
  const sources = [...globSync("src/components/admin/**/*.{astro,tsx}"), ...globSync("src/pages/admin/**/*.astro"), ...globSync("src/components/platform/**/*.{astro,tsx}")];
  const loose: string[] = [];
  for (const file of sources) {
    for (const match of readFileSync(file, "utf8").matchAll(/class(?:Name)?="([^"]*\boverflow-x-auto\b[^"]*)"/g)) {
      const classes = match[1].split(/\s+/);
      // A flex row is one line of chips or tabs; a table wrapper grows with its rows and is not one.
      if (classes.includes("flex") && !classes.includes("overflow-y-hidden")) loose.push(`${file}: ${match[1].slice(0, 80)}`);
    }
  }
  assert.deepEqual(loose, []);

  // The status tabs band of a list card: pinned shut, and its tabs take the
  // shared geometry (a 44px tab in shadcn's 32px line list is what overflowed).
  const shell = readFileSync("src/components/admin/DataTableShell.tsx", "utf8");
  assert.match(shell, /data-slot="data-table-tabs" className="[^"]*\boverflow-x-auto\b[^"]*\boverflow-y-hidden\b/);
  const withTabs = globSync("src/components/admin/*.tsx").filter((file) => /<DataTableShell\b[\s\S]*?\btabs=\{/.test(readFileSync(file, "utf8")));
  assert.ok(withTabs.length >= 2, "Pesanan and Pesanan tertinggal");
  for (const file of withTabs) {
    const source = readFileSync(file, "utf8");
    assert.match(source, /<TabsList variant="line"[^>]*className=\{DATA_TABLE_TABS\.list\}/, `${file}: the tab list takes the shared height`);
    assert.match(source, /<TabsTrigger[^>]*className=\{DATA_TABLE_TABS\.trigger\}/, `${file}: each tab takes the shared height`);
  }
});
