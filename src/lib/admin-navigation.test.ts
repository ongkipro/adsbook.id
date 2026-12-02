import assert from "node:assert/strict";
import test from "node:test";
import {
  getSearchableNavItems,
  getVisibleNavGroups,
  isAdminNavHrefActive,
  mobilePrimaryNavIds,
} from "../components/admin/admin-navigation.ts";
import { ADMIN_ROLES, canAccessAdminRoute } from "./auth.ts";
import {
  SETTINGS_GROUPS,
  SETTINGS_INDEX,
  activeSettingsTabs,
  isSettingsSectionActive,
  visibleSettingsGroups,
} from "../components/admin/settings-sections.ts";
import {
  ADS_RAIL_GROUPS,
  ANALYTICS_RAIL_GROUPS,
  CHECK_RAIL_GROUPS,
  EXPEDITIONS_RAIL_GROUPS,
  PAYMENTS_RAIL_GROUPS,
  visibleRailGroups,
} from "../components/admin/section-rails.ts";

test("visible admin navigation never exposes a route denied to its role", () => {
  for (const role of ADMIN_ROLES) {
    const links = getSearchableNavItems(role).map((item) => item.href);
    for (const href of links) {
      assert.equal(
        canAccessAdminRoute(role, new URL(href, "https://admin.local").pathname),
        true,
        `${role} cannot access visible link ${href}`,
      );
    }
  }
});

test("scoped roles see their complete workspace without privileged settings", () => {
  const advertiserItems = getVisibleNavGroups("advertiser").flatMap(
    (group) => group.items,
  );
  assert.deepEqual(
    advertiserItems.map((item) => item.id),
    // "content" is deliberately absent: the storefront content editor is
    // reachable at /admin/content and left out of the menu (ADR-018).
    ["dashboard", "products", "analytics", "ads"],
  );
  assert.equal(
    advertiserItems
      .find((item) => item.id === "products")
      ?.children?.some((child) => child.href === "/admin/landing-pages"),
    true,
  );

  const adminSettings = getVisibleNavGroups("admin")
    .flatMap((group) => group.items)
    .find((item) => item.id === "settings");
  assert.equal(
    adminSettings?.children?.some(
      (child) => child.href === "/admin/settings/access",
    ),
    false,
  );
});

test("navigation active matching keeps required query filters and accepts pagination", () => {
  assert.equal(
    isAdminNavHrefActive(
      "/admin/orders?status=abandoned&page=2",
      "/admin/orders?status=abandoned",
    ),
    true,
  );
  assert.equal(
    isAdminNavHrefActive(
      "/admin/orders?status=paid",
      "/admin/orders?status=abandoned",
    ),
    false,
  );
  assert.equal(
    isAdminNavHrefActive("/admin/landing-pages/12/edit", "/admin/landing-pages"),
    false,
  );
  // A plugin's settings page keeps "Plugin" lit; nothing else matches by prefix.
  assert.equal(isAdminNavHrefActive("/admin/settings/plugins/kelola", "/admin/settings/plugins"), true);
  assert.equal(isAdminNavHrefActive("/admin/settings/pluginsx", "/admin/settings/plugins"), false);
  assert.equal(isAdminNavHrefActive("/admin/settings/plugins/kelola", "/admin/settings/store"), false);
});

test("DIGITAL-PRODUCTS-SPEC §4.1: a digital store's menu drops shipping, couriers, rate check and the warehouse; physical and hybrid keep them", () => {
  const hrefs = (mode: "physical" | "digital" | "hybrid", role: "owner" | "admin" | "customer_service" = "owner") =>
    getVisibleNavGroups(role, mode).flatMap((group) => group.items.flatMap((item) => [item.href, ...(item.children ?? []).map((child) => child.href)]));
  const shipping = ["/admin/shipping", "/admin/expeditions", "/admin/check", "/admin/settings/warehouse"];
  for (const mode of ["physical", "hybrid"] as const) {
    for (const href of shipping) assert.ok(hrefs(mode).includes(href), `${mode} keeps ${href}`);
  }
  for (const role of ["owner", "admin", "customer_service"] as const) {
    for (const href of shipping) assert.ok(!hrefs("digital", role).includes(href), `${role} digital hides ${href}`);
  }
  for (const href of ["/admin/orders", "/admin/products", "/admin/payments", "/admin/ads/tiktok", "/admin/settings/store"]) {
    assert.ok(hrefs("digital").includes(href), `digital keeps ${href}`);
  }
  const search = getSearchableNavItems("owner", "digital").map((item) => item.href);
  for (const href of shipping) assert.ok(!search.includes(href), `search hides ${href}`);
  assert.deepEqual(getVisibleNavGroups("owner"), getVisibleNavGroups("owner", "hybrid"), "the default is today's menu");
});

test("Plugin is its own workspace right before Pengaturan for owner and admin, and nowhere for the scoped roles", () => {
  const PLUGINS = "/admin/settings/plugins";
  for (const role of ["owner", "admin"] as const) {
    const system = getVisibleNavGroups(role).find((group) => group.items.some((item) => item.id === "settings"));
    const ids = system?.items.map((item) => item.id) ?? [];
    assert.equal(ids.indexOf("plugins"), ids.indexOf("settings") - 1, `${role}: Plugin sits immediately before Pengaturan`);
    assert.equal(system?.items.find((item) => item.id === "plugins")?.href, PLUGINS, `${role}: same URL as before`);
    const settings = system?.items.find((item) => item.id === "settings");
    assert.equal(settings?.children?.some((child) => child.href === PLUGINS), false, `${role}: no second Plugin entry under Pengaturan`);
    assert.equal(getSearchableNavItems(role).filter((item) => item.href === PLUGINS).length, 1, `${role}: one search result`);
    // A digital store keeps it: plugins are not a shipping surface.
    assert.ok(getVisibleNavGroups(role, "digital").some((group) => group.items.some((item) => item.id === "plugins")), `${role}: digital keeps Plugin`);
  }
  for (const role of ["advertiser", "customer_service"] as const) {
    assert.equal(getSearchableNavItems(role).some((item) => item.href.startsWith(PLUGINS)), false, `${role}: no Plugin link anywhere`);
    assert.equal(canAccessAdminRoute(role, PLUGINS), false, `${role}: and no access to the page`);
  }
  // Operator CS keeps its focused operational workspace: Dashboard, Pesanan, Pengiriman (with Cek WA & ongkir inside).
  assert.deepEqual(getVisibleNavGroups("customer_service").flatMap((group) => group.items.map((item) => item.id)), ["dashboard", "orders", "shipping"]);
  assert.deepEqual(
    getVisibleNavGroups("customer_service").flatMap((group) => group.items).find((item) => item.id === "shipping")?.children?.map((child) => child.href),
    ["/admin/check"],
    "Operator CS keeps Cek WA & ongkir under Pengiriman without Ekspedisi/COD setup",
  );
  // Every plugin page, the list and each plugin's own page, lights the Plugin link.
  assert.equal(isAdminNavHrefActive("/admin/settings/plugins", PLUGINS), true);
  assert.equal(isAdminNavHrefActive("/admin/settings/plugins/kelola", PLUGINS), true);
});

test("Tema & tampilan lives under Katalog for owner and admin, opens its beranda page, and is closed to scoped roles", () => {
  const THEME = "/admin/settings/theme";
  for (const role of ["owner", "admin"] as const) {
    const katalog = getVisibleNavGroups(role).flatMap((group) => group.items).find((item) => item.id === "products");
    assert.deepEqual(
      katalog?.children?.map((child) => child.href),
      ["/admin/landing-pages", THEME],
      `${role}: Katalog holds Landing page and Tema & tampilan`,
    );
    assert.equal(canAccessAdminRoute(role, THEME), true, `${role}: page`);
    assert.equal(canAccessAdminRoute(role, `${THEME}/beranda`), true, `${role}: beranda`);
    assert.equal(canAccessAdminRoute(role, "/api/admin/settings/theme"), true, `${role}: API`);
    const digitalKatalog = getVisibleNavGroups(role, "digital").flatMap((group) => group.items).find((item) => item.id === "products");
    assert.equal(digitalKatalog?.children?.some((child) => child.href === THEME), true, `${role}: a digital store keeps Tema under Katalog`);
    // Sistem group is Pembayaran -> Plugin -> Pengaturan (9 top-level items total).
    const system = getVisibleNavGroups(role).find((group) => group.items.some((item) => item.id === "plugins"));
    assert.deepEqual(system?.items.map((item) => item.id), ["payments", "plugins", "settings"]);
  }
  for (const role of ["advertiser", "customer_service"] as const) {
    assert.equal(getSearchableNavItems(role).some((item) => item.href.startsWith(THEME)), false, `${role}: no Tema link`);
    assert.equal(canAccessAdminRoute(role, THEME), false, `${role}: no page`);
    assert.equal(canAccessAdminRoute(role, "/api/admin/settings/theme"), false, `${role}: no API`);
  }
  assert.equal(isAdminNavHrefActive(`${THEME}/beranda`, THEME), true, "the beranda page lights Tema");
  assert.equal(isAdminNavHrefActive("/admin/check/ongkir", "/admin/check"), true, "Cek ongkir lights Cek WA & ongkir");
  assert.equal(isAdminNavHrefActive("/admin/check/resi", "/admin/check"), true, "Cek resi lights Cek WA & ongkir");
  // "Tampilan toko" left Katalog: the banner lives under Tema now.
  const katalog = getVisibleNavGroups("owner").flatMap((group) => group.items).find((item) => item.id === "products");
  assert.equal(katalog?.children?.some((child) => child.href === "/admin/content/tampilan"), false);
});

test("Pengaturan's rail lists only sections the role may open, and the sidebar's Pengaturan children are that same list", () => {
  const hrefs = (role: (typeof ADMIN_ROLES)[number], mode?: "physical" | "digital" | "hybrid") =>
    visibleSettingsGroups(role, mode).flatMap((group) => group.items.map((item) => item.href));
  for (const role of ADMIN_ROLES) {
    for (const href of hrefs(role)) assert.equal(canAccessAdminRoute(role, href), true, `${role}: ${href}`);
  }
  assert.equal(hrefs("owner").includes("/admin/settings/access"), true);
  assert.equal(hrefs("admin").includes("/admin/settings/access"), false, "an admin never sees Akses pengguna");
  assert.deepEqual(hrefs("customer_service"), [], "a scoped role has no settings rail");
  assert.equal(hrefs("owner", "digital").includes("/admin/settings/warehouse"), false, "a digital store has no warehouse");
  assert.equal(hrefs("owner", "physical").includes("/admin/settings/warehouse"), true);

  // No section twice, and the overview first.
  const all = SETTINGS_GROUPS.flatMap((group) => group.items.map((item) => item.href));
  assert.equal(new Set(all).size, all.length);
  assert.equal(all[0], SETTINGS_INDEX);

  // One list: the phone menu sheet and the search read the sidebar item's children.
  for (const role of ["owner", "admin"] as const) {
    const settings = getVisibleNavGroups(role).flatMap((group) => group.items).find((item) => item.id === "settings");
    assert.equal(settings?.sectionRail, true);
    assert.deepEqual(settings?.children?.map((child) => child.href), hrefs(role).filter((href) => href !== SETTINGS_INDEX), role);
  }

  // v1.2 Phase 3: compact 6-item rail across 2 groups with grouped sub-tabs and digital CRM promotion.
  assert.equal(SETTINGS_GROUPS.length, 2);
  assert.equal(all.length, 6);
  const ownerGroups = visibleSettingsGroups("owner", "hybrid");
  assert.deepEqual(
    activeSettingsTabs(ownerGroups, "/admin/settings/whatsapp").map((tab) => tab.href),
    ["/admin/settings/store", "/admin/settings/whatsapp", "/admin/settings/privacy"],
  );
  assert.deepEqual(
    activeSettingsTabs(ownerGroups, "/admin/setup").map((tab) => tab.href),
    ["/admin/settings", "/admin/setup"],
  );
  assert.deepEqual(
    activeSettingsTabs(ownerGroups, "/admin/settings/crm").map((tab) => tab.href),
    ["/admin/settings/warehouse", "/admin/settings/crm"],
  );
  assert.equal(
    isSettingsSectionActive(ownerGroups[0].items[1], "/admin/settings/privacy"),
    true,
    "Toko & kontak lights up on sub-tab routes",
  );
  assert.equal(hrefs("owner", "digital").includes("/admin/settings/crm"), true, "digital stores promote Template CRM");
  assert.deepEqual(activeSettingsTabs(visibleSettingsGroups("owner", "digital"), "/admin/settings/crm"), [], "digital CRM needs no warehouse tab");
  const searchable = new Set(getSearchableNavItems("owner", "hybrid").map((item) => item.href));
  for (const subHref of ["/admin/setup", "/admin/settings/whatsapp", "/admin/settings/privacy", "/admin/settings/crm"]) {
    assert.equal(searchable.has(subHref), true, `Ctrl+K still finds ${subHref}`);
  }
});

test("Section rails stay aligned with navigation and role rules, while Pesanan and Katalog keep sidebar tree submenus", () => {
  const specs = [
    { id: "expeditions", groups: EXPEDITIONS_RAIL_GROUPS, indexHref: "/admin/expeditions" },
    { id: "scoring", groups: CHECK_RAIL_GROUPS, indexHref: "/admin/check" },
    { id: "analytics", groups: ANALYTICS_RAIL_GROUPS, indexHref: null },
    { id: "ads", groups: ADS_RAIL_GROUPS, indexHref: "/admin/ads" },
    { id: "payments", groups: PAYMENTS_RAIL_GROUPS, indexHref: "/admin/payments" },
  ] as const;

  for (const spec of specs) {
    const all = spec.groups.flatMap((group) => group.items.map((item) => item.href));
    assert.equal(new Set(all).size, all.length, `${spec.id}: no duplicate hrefs`);
    for (const role of ADMIN_ROLES) {
      const visible = visibleRailGroups(spec.groups, role).flatMap((group) => group.items.map((item) => item.href));
      for (const href of visible) {
        assert.equal(canAccessAdminRoute(role, href), true, `${spec.id}/${role}: ${href}`);
      }
      const navItem = getVisibleNavGroups(role).flatMap((group) => group.items).find((item) => item.id === spec.id);
      if (navItem) {
        assert.equal(navItem.sectionRail, true, `${spec.id}: desktop sidebar stays flat`);
        const expectedChildren = spec.indexHref ? visible.filter((href) => href !== spec.indexHref) : visible;
        assert.deepEqual(navItem.children?.map((child) => child.href), expectedChildren, `${spec.id}/${role} children match rail`);
      }
    }
  }

  // Pesanan, Pengiriman (Cek WA & ongkir + Ekspedisi + Kebijakan provinsi), and Katalog (Landing page + Tema & tampilan) keep desktop tree sub-menus.
  const ownerGroups = getVisibleNavGroups("owner");
  assert.equal(ownerGroups.length, 3, "sidebar uses 3 clean groups: Operasional, Pemasaran, Sistem");
  const ownerItems = ownerGroups.flatMap((group) => group.items);
  assert.equal(ownerItems.length, 9, "v1.2.1 sidebar consolidates cleanly to 9 top-level items");
  assert.equal(ownerItems.find((item) => item.id === "orders")?.sectionRail, undefined);
  assert.equal(ownerItems.find((item) => item.id === "shipping")?.sectionRail, undefined);
  assert.equal(ownerItems.find((item) => item.id === "products")?.sectionRail, undefined);
  assert.deepEqual(
    ownerItems.find((item) => item.id === "shipping")?.children?.map((child) => child.href),
    ["/admin/check", "/admin/expeditions", "/admin/expeditions/cod-policy"],
    "Pengiriman folds Cek WA & ongkir, Ekspedisi & Kebijakan provinsi for owner/admin",
  );
  assert.deepEqual(
    getVisibleNavGroups("customer_service").flatMap((group) => group.items).find((item) => item.id === "shipping")?.children?.map((child) => child.href),
    ["/admin/check"],
    "Operator CS sees Cek WA & ongkir under Pengiriman, never Ekspedisi/COD setup",
  );
  // Ctrl+K keeps Cek ongkir and Cek resi searchable for physical/hybrid stores and hides them for digital stores.
  for (const href of ["/admin/check", "/admin/check/ongkir", "/admin/check/resi"]) {
    assert.equal(getSearchableNavItems("owner", "hybrid").some((item) => item.href === href), true, `Ctrl+K finds ${href}`);
    assert.equal(getSearchableNavItems("customer_service", "hybrid").some((item) => item.href === href), true, `CS Ctrl+K finds ${href}`);
    assert.equal(getSearchableNavItems("owner", "digital").some((item) => item.href === href), false, `digital hides ${href}`);
  }
});

test("Pesanan's submenu follows the catalog mode: hybrid splits by kind, a single-mode store keeps one list", () => {
  const orderChildren = (mode: "physical" | "digital" | "hybrid", role: "owner" | "customer_service" = "owner") =>
    getVisibleNavGroups(role, mode).flatMap((group) => group.items).find((item) => item.id === "orders")?.children?.map((child) => child.href);
  for (const role of ["owner", "customer_service"] as const) {
    assert.deepEqual(orderChildren("hybrid", role), ["/admin/orders", "/admin/orders/digital", "/admin/orders/abandoned"], `${role} hybrid`);
    assert.deepEqual(orderChildren("physical", role), ["/admin/orders/abandoned"], `${role} physical`);
    assert.deepEqual(orderChildren("digital", role), ["/admin/orders/abandoned"], `${role} digital`);
  }
  // The submenu does not leak into the shared definition another mode reads.
  assert.deepEqual(orderChildren("physical"), ["/admin/orders/abandoned"]);
  assert.ok(getSearchableNavItems("owner", "hybrid").some((item) => item.href === "/admin/orders/digital"));
  assert.ok(!getSearchableNavItems("owner", "physical").some((item) => item.href === "/admin/orders/digital"));
  assert.equal(canAccessAdminRoute("customer_service", "/admin/orders/digital"), true);
  assert.equal(canAccessAdminRoute("advertiser", "/admin/orders/digital"), false);
});

test("every role's phone bottom bar names four items its menu actually has", () => {
  for (const mode of ["physical", "digital", "hybrid"] as const) {
    for (const role of ADMIN_ROLES) {
      const ids = mobilePrimaryNavIds(role, mode);
      const visible = new Set(getVisibleNavGroups(role, mode).flatMap((group) => group.items.map((item) => item.id)));
      for (const id of ids) assert.ok(visible.has(id), `${mode} ${role}: bottom bar item "${id}" is in the menu`);
      // Four tabs before Menu wherever the role's menu has four items to offer.
      assert.equal(ids.length, Math.min(4, visible.size), `${mode} ${role}: ${ids.join(", ")}`);
    }
  }
  assert.deepEqual([...mobilePrimaryNavIds("owner", "digital")], ["dashboard", "orders", "products", "payments"]);
  assert.deepEqual([...mobilePrimaryNavIds("advertiser")], ["dashboard", "products", "analytics", "ads"]);
});

test("the top bar names where a page sits instead of repeating its title", async () => {
  const { adminBreadcrumb } = await import("../components/admin/admin-navigation.ts");
  const groups = getVisibleNavGroups("owner", "hybrid");
  assert.deepEqual(adminBreadcrumb(groups, "orders", "/admin/orders", "Pesanan produk fisik"), [{ label: "Pesanan" }, { label: "Produk fisik" }], "never a link to the page already open");
  assert.deepEqual(adminBreadcrumb(groups, "analytics", "/admin/analytics", "Analitik"), [{ label: "Analitik" }, { label: "Ringkasan" }]);
  assert.deepEqual(adminBreadcrumb(groups, "orders", "/admin/orders/digital", "Pesanan produk digital"), [{ label: "Pesanan", href: "/admin/orders" }, { label: "Produk digital" }]);
  assert.deepEqual(adminBreadcrumb(groups, "orders", "/admin/orders/INV-10001", "Order INV-10001"), [{ label: "Pesanan", href: "/admin/orders" }, { label: "Order INV-10001" }]);
  assert.deepEqual(adminBreadcrumb(groups, "dashboard", "/admin/dashboard", "Dashboard"), [{ label: "Dashboard" }]);
  assert.deepEqual(adminBreadcrumb(groups, "products", "/admin/landing-pages", "Landing page"), [{ label: "Katalog", href: "/admin/products" }, { label: "Landing page" }]);
  assert.deepEqual(adminBreadcrumb(groups, "profile", "/admin/profile", "Profil"), [{ label: "Profil & integrasi" }]);
  assert.deepEqual(adminBreadcrumb(groups, "profile", "/admin/billing", "Langganan & Tagihan"), [{ label: "Profil & integrasi", href: "/admin/profile" }, { label: "Langganan & Tagihan" }]);
  assert.deepEqual(adminBreadcrumb(groups, "products", "/admin/settings/theme/beranda", "Atur beranda"), [{ label: "Katalog", href: "/admin/products" }, { label: "Tema & tampilan", href: "/admin/settings/theme" }, { label: "Atur beranda" }]);
  assert.deepEqual(adminBreadcrumb(groups, "products", "/admin/settings/theme", "Tema"), [{ label: "Katalog", href: "/admin/products" }, { label: "Tema & tampilan" }]);
  assert.deepEqual(adminBreadcrumb(groups, "shipping", "/admin/check", "Cek WA (RTS)"), [{ label: "Pengiriman", href: "/admin/shipping" }, { label: "Cek WA & ongkir" }]);
  assert.deepEqual(adminBreadcrumb(groups, "shipping", "/admin/check/ongkir", "Cek ongkir"), [{ label: "Pengiriman", href: "/admin/shipping" }, { label: "Cek WA & ongkir", href: "/admin/check" }, { label: "Cek ongkir" }]);
  assert.deepEqual(adminBreadcrumb(groups, "products", "/admin/landing-pages/7/edit", "Edit landing page"), [{ label: "Katalog", href: "/admin/products" }, { label: "Landing page", href: "/admin/landing-pages" }, { label: "Edit landing page" }]);
  assert.deepEqual(adminBreadcrumb(groups, "orders", "/admin/orders/INV-20001", "Order INV-20001"), [{ label: "Pesanan", href: "/admin/orders" }, { label: "Order INV-20001" }], "an order is not filed under Produk fisik: it may be digital");
  assert.deepEqual(adminBreadcrumb(groups, "nowhere", "/admin/x", "Halaman X"), [{ label: "Halaman X" }]);
  // A physical-only store: Pesanan has no Produk fisik child, its page is the item itself.
  assert.deepEqual(adminBreadcrumb(getVisibleNavGroups("owner", "physical"), "orders", "/admin/orders", "Pesanan"), [{ label: "Pesanan" }]);
});
