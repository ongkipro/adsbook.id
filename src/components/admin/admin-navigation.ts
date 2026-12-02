import type { LucideIcon } from "lucide-react";
import type { AdminRole } from "../../lib/auth";
export type { AdminRole } from "../../lib/auth";
import {
  Activity,
  ChartNoAxesCombined,
  CircleUserRound,
  Download,
  ClipboardCheck,
  CreditCard,
  FilePenLine,
  LayoutDashboard,
  Megaphone,
  Package,
  Puzzle,
  Palette,
  Settings,
  ShoppingBag,
  Truck,
  UserX,
} from "lucide-react";
import { SETTINGS_GROUPS, SETTINGS_INDEX, visibleSettingsGroups } from "./settings-sections.ts";
import {
  ADS_RAIL_GROUPS,
  ANALYTICS_RAIL_GROUPS,
  CHECK_RAIL_GROUPS,
  EXPEDITIONS_RAIL_GROUPS,
  PAYMENTS_RAIL_GROUPS,
} from "./section-rails.ts";

/** Stable adsbook.id visual identity. Storefront tenant theming must not alter admin UI. */
export const ADMIN_ACCENT = "#2563eb";

export type AdminNavItem = {
  id: string;
  href: string;
  label: string;
  shortLabel?: string;
  description: string;
  icon: LucideIcon;
  keywords: string;
  children?: Array<{ href: string; label: string; icon?: LucideIcon }>;
  /** The item's pages carry their own section rail (SettingsLayout), so the desktop sidebar lists no children under it. */
  sectionRail?: boolean;
};

export type AdminNavGroup = {
  label: string;
  items: AdminNavItem[];
};

export const adminNavGroups: AdminNavGroup[] = [
  {
    label: "Operasional",
    items: [
      {
        id: "dashboard",
        href: "/admin/dashboard",
        label: "Dashboard",
        description: "Ringkasan performa toko",
        icon: LayoutDashboard,
        keywords: "dashboard ringkasan omzet performa",
      },
      {
        id: "orders",
        href: "/admin/orders",
        label: "Pesanan",
        shortLabel: "Pesanan",
        description: "Validasi dan proses pesanan",
        icon: ShoppingBag,
        keywords: "orders pesanan transaksi pelanggan terbengkalai abandoned leads",
        // A hybrid store splits the list by kind (`ordersForCatalog`); a lead
        // of either kind waits under Pesanan tertinggal until it is converted.
        children: [
          { href: "/admin/orders/abandoned", label: "Pesanan tertinggal", icon: UserX },
        ],
      },
      {
        id: "shipping",
        href: "/admin/shipping",
        label: "Pengiriman",
        description: "Kirim, pickup, cek WA/ongkir, dan ekspedisi",
        icon: Truck,
        keywords: "shipping pengiriman mengantar pickup resi ekspedisi kurir service rule cod provinsi check scoring whatsapp ongkir tarif tracking lacak paket awb",
        children: [
          { href: "/admin/check", label: "Cek WA & ongkir", icon: ClipboardCheck },
          ...EXPEDITIONS_RAIL_GROUPS.flatMap((group) => group.items).map(({ href, label, icon }) => ({
            href,
            label: href === "/admin/expeditions" ? "Ekspedisi" : label,
            icon,
          })),
        ],
      },
      {
        id: "products",
        href: "/admin/products",
        label: "Katalog",
        description: "Produk, landing page, dan tema toko",
        icon: Package,
        keywords: "products produk katalog varian stock landing pages tema theme tampilan toko beranda homepage banner warna aksen pasar rapi klasik",
        children: [
          { href: "/admin/landing-pages", label: "Landing page", icon: FilePenLine },
          { href: "/admin/settings/theme", label: "Tema & tampilan", icon: Palette },
        ],
      },
    ],
  },
  {
    label: "Pemasaran",
    items: [
      {
        id: "analytics",
        href: "/admin/analytics",
        label: "Analitik",
        description: "Sumber pesanan, produk, wilayah, dan kampanye",
        icon: ChartNoAxesCombined,
        keywords: "analitik analytics laporan trend produk lokasi waktu utm kampanye campaign",
        children: ANALYTICS_RAIL_GROUPS.flatMap((group) => group.items).map(({ href, label, icon }) => ({ href, label, icon })),
        sectionRail: true,
      },
      {
        id: "ads",
        href: "/admin/ads",
        label: "Iklan & tracking",
        description: "Sinyal konversi iklan",
        icon: Megaphone,
        keywords: "ads pixel capi google tiktok events api tracking conversion utm link kampanye campaign",
        children: ADS_RAIL_GROUPS.flatMap((group) => group.items)
          .filter((item) => item.href !== "/admin/ads")
          .map(({ href, label, icon }) => ({ href, label, icon })),
        sectionRail: true,
      },
    ],
  },
  {
    label: "Sistem",
    items: [
      {
        id: "payments",
        href: "/admin/payments",
        label: "Pembayaran",
        shortLabel: "Payment",
        description: "Metode dan rekonsiliasi",
        icon: CreditCard,
        keywords: "payments autolaris bank virtual account qris saldo",
        children: PAYMENTS_RAIL_GROUPS.flatMap((group) => group.items)
          .filter((item) => item.href !== "/admin/payments")
          .map(({ href, label, icon }) => ({ href, label, icon })),
        sectionRail: true,
      },
      // Its own workspace, right before Pengaturan: Pengaturan's sub-list opens
      // below Pengaturan, so this link never moves when that list opens or closes.
      // Its pages (/admin/settings/plugins and each plugin's page beneath it)
      // pass activeMenu="plugins"; management stays owner-only on the page and API.
      {
        id: "plugins",
        href: "/admin/settings/plugins",
        label: "Plugin",
        description: "Fitur opsional per toko",
        icon: Puzzle,
        keywords: "plugin ekstensi fitur opsional kelola crm",
      },
      {
        id: "settings",
        href: "/admin/settings",
        label: "Pengaturan",
        description: "Toko, gudang, dan akses",
        icon: Settings,
        keywords: "settings system store domain warehouse crm access headless developer api whatsapp wa cs rotator nomor langganan billing bayar paket perpanjang",
        // One list for the settings rail, the phone menu sheet and the search.
        children: SETTINGS_GROUPS.flatMap((group) => group.items)
          .filter((section) => section.href !== SETTINGS_INDEX)
          .map(({ href, label, icon }) => ({ href, label, icon })),
        sectionRail: true,
      },
    ],
  },
];

export const profileNavItem: AdminNavItem = {
  id: "profile",
  href: "/admin/profile",
  label: "Profil & integrasi",
  shortLabel: "Profil",
  description: "Akun, keamanan, dan API",
  icon: CircleUserRound,
  keywords: "profile akun password mengantar autolaris api domain",
};

/** Off the sidebar on purpose: the status icon beside the bell is its entry
 *  (PRD A39); the command palette finds it for owner and admin. */
export const statusNavItem: AdminNavItem = {
  id: "status",
  href: "/admin/status",
  label: "Status operasional",
  description: "Kesehatan sinyal dan setup toko",
  icon: Activity,
  keywords: "status kesehatan health setup operasional cron capi alert",
};

/** Menu items whose sub-pages are the item itself: each plugin's settings page
 *  lives under the plugin list (ADR-028), Atur beranda lives under Tema, and
 *  Cek ongkir / Cek resi live under Cek WA & ongkir. Every other item matches exactly. */
const NESTED_NAV_HREFS = new Set(["/admin/settings/plugins", "/admin/settings/theme", "/admin/check"]);

export function isAdminNavHrefActive(currentPath: string, href: string) {
  const base = "https://admin.local";
  const current = new URL(currentPath, base);
  const target = new URL(href, base);
  if (NESTED_NAV_HREFS.has(target.pathname) && current.pathname.startsWith(`${target.pathname}/`)) return true;
  if (current.pathname !== target.pathname) return false;
  for (const [key, value] of target.searchParams) {
    if (current.searchParams.get(key) !== value) return false;
  }
  return true;
}

/**
 * DIGITAL-PRODUCTS-SPEC §4.1: a digital store ships nothing, so its menu has no
 * shipping, couriers, rate check or warehouse. Hidden, not removed: the pages
 * still answer, and switching the mode back restores the menu as it was.
 */
const SHIPPING_ITEM_IDS = new Set(["shipping"]);
const SHIPPING_CHILD_HREFS = new Set(["/admin/settings/warehouse"]);

export type CatalogMode = "physical" | "digital" | "hybrid";

/**
 * Pesanan's submenu per catalog mode. Hybrid: Produk Fisik (`/admin/orders`),
 * Produk Digital and Pesanan tertinggal, so a digital order never sits among
 * parcels waiting on a courier. A single-mode store has one list, the item itself.
 */
const HYBRID_ORDER_CHILDREN: NonNullable<AdminNavItem["children"]> = [
  { href: "/admin/orders", label: "Produk fisik", icon: Package },
  { href: "/admin/orders/digital", label: "Produk digital", icon: Download },
  { href: "/admin/orders/abandoned", label: "Pesanan tertinggal", icon: UserX },
];

function ordersForCatalog(groups: AdminNavGroup[], catalogMode: CatalogMode): AdminNavGroup[] {
  if (catalogMode !== "hybrid") return groups;
  return groups.map((group) => ({
    ...group,
    items: group.items.map((item) => (item.id === "orders" ? { ...item, children: HYBRID_ORDER_CHILDREN } : item)),
  }));
}

function forCatalog(groups: AdminNavGroup[], role: AdminRole, catalogMode: CatalogMode): AdminNavGroup[] {
  const settingsChildren = visibleSettingsGroups(role, catalogMode)
    .flatMap((group) => group.items)
    .filter((section) => section.href !== SETTINGS_INDEX)
    .map(({ href, label, icon }) => ({ href, label, icon }));
  const syncSettings = (list: AdminNavGroup[]) =>
    list.map((group) => ({
      ...group,
      items: group.items.map((item) => (item.id === "settings" ? { ...item, children: settingsChildren } : item)),
    }));
  if (catalogMode !== "digital") return syncSettings(ordersForCatalog(groups, catalogMode));
  return syncSettings(
    groups
      .map((group) => ({
        ...group,
        items: group.items
          .filter((item) => !SHIPPING_ITEM_IDS.has(item.id))
          .map((item) =>
            item.children
              ? { ...item, children: item.children.filter((child) => !SHIPPING_CHILD_HREFS.has(child.href)) }
              : item,
          ),
      }))
      .filter((group) => group.items.length > 0),
  );
}

/**
 * The phone's bottom bar per role: four menu ids, then "Menu". An id missing
 * from the role's menu used to vanish without a trace (advertiser kept the
 * removed "content" and showed three tabs); admin-navigation.test.ts pins each
 * to the role's visible menu.
 */
export function mobilePrimaryNavIds(role: AdminRole, catalogMode: CatalogMode = "hybrid"): readonly string[] {
  // A digital store has no shipping, couriers or rate check (forCatalog): its bar
  // takes the next useful item instead of leaving a gap.
  const wanted =
    role === "advertiser" ? ["dashboard", "products", "analytics", "ads"]
    : role === "customer_service" ? ["dashboard", "orders", "shipping", "products"]
    : ["dashboard", "orders", "shipping", "products", "payments"];
  const visible = new Set(getVisibleNavGroups(role, catalogMode).flatMap((group) => group.items.map((item) => item.id)));
  return wanted.filter((id) => visible.has(id)).slice(0, 4);
}

export function getVisibleNavGroups(role: AdminRole, catalogMode: CatalogMode = "hybrid") {
  return forCatalog(navGroupsForRole(role), role, catalogMode);
}

function navGroupsForRole(role: AdminRole) {
  if (role === "owner") return adminNavGroups;
  const visibleIds = role === "admin"
    ? new Set(adminNavGroups.flatMap((group) => group.items.map((item) => item.id)))
    : role === "advertiser"
      // "content" was here too, but no group defines that id any more - the page is
      // deliberately off the menu and reached from Pengaturan > Toko.
      ? new Set(["dashboard", "products", "analytics", "ads"])
      : new Set(["dashboard", "orders", "shipping"]);
  return adminNavGroups
    .map((group) => ({
      ...group,
      items: group.items
        .filter((item) => visibleIds.has(item.id))
        .map((item) => {
          if (role === "admin" && item.id === "settings") {
            return {
              ...item,
              children: item.children?.filter((child) => child.href !== "/admin/settings/access"),
            };
          }
          if (role === "advertiser" && item.id === "products") {
            // Advertiser manages products and landing pages, never store theme settings.
            return {
              ...item,
              children: item.children?.filter((child) => child.href !== "/admin/settings/theme"),
            };
          }
          if (role === "customer_service" && item.id === "shipping") {
            // Operator CS works shipments and Cek WA/ongkir/resi, never courier/COD policy setup.
            return {
              ...item,
              children: item.children?.filter((child) => child.href === "/admin/check"),
            };
          }
          return item;
        }),
    }))
    .filter((group) => group.items.length > 0);
}

export function getSearchableNavItems(role: AdminRole, catalogMode: CatalogMode = "hybrid") {
  const groups = getVisibleNavGroups(role, catalogMode);
  const allVisible = groups.flatMap((group) => group.items);
  const shippingItem = allVisible.find((item) => item.id === "shipping");
  const checkSubTabs = shippingItem
    ? CHECK_RAIL_GROUPS.flatMap((group) => group.items)
        .filter((tab) => tab.href !== "/admin/check")
        .map((tab) => ({
          ...shippingItem,
          href: tab.href,
          label: tab.label,
          description: "Pengiriman · Cek WA & ongkir",
          icon: tab.icon,
          keywords: `${shippingItem.keywords} ${tab.hint}`.trim(),
          group: "Operasional",
        }))
    : [];
  const settingsItem = allVisible.find((item) => item.id === "settings");
  const settingsSubTabs = settingsItem
    ? visibleSettingsGroups(role, catalogMode)
        .flatMap((group) => group.items)
        .flatMap((section) =>
          (section.tabs ?? [])
            .filter((tab) => tab.href !== section.href)
            .map((tab) => ({
              ...settingsItem,
              href: tab.href,
              label: tab.label,
              description: `Pengaturan · ${section.label}`,
              icon: section.icon,
              keywords: `${settingsItem.keywords} ${tab.keywords ?? ""}`.trim(),
              group: "Sistem",
            })),
        )
    : [];
  return [
    ...groups.flatMap((group) =>
      group.items.flatMap((item) => [
        { ...item, group: group.label },
        ...(item.children ?? []).map((child) => ({
          ...item,
          href: child.href,
          label: child.label,
          description: item.label,
          icon: child.icon ?? item.icon,
          group: group.label,
        })),
      ]),
    ),
    ...checkSubTabs,
    ...settingsSubTabs,
    ...(role === "owner" || role === "admin"
      ? [
          { ...statusNavItem, group: "Akun" },
          {
            id: "billing",
            href: "/admin/billing",
            label: "Langganan & tagihan",
            description: "Paket, pembayaran, dan riwayat tagihan",
            icon: CreditCard,
            keywords: "langganan billing bayar paket perpanjang invoice tagihan pro",
            group: "Akun",
          },
        ]
      : []),
    { ...profileNavItem, group: "Akun" },
  ];
}

/**
 * The top bar's location: the menu item the page belongs to, then the page
 * itself when it is a child of that item (Pesanan › Produk fisik). The page
 * heading carries the title; the top bar says where it sits instead of
 * repeating it. Falls back to the page title alone (a page off the menu).
 */
export function adminBreadcrumb(
  groups: AdminNavGroup[],
  activeMenu: string,
  currentPath: string,
  title: string,
): Array<{ label: string; href?: string }> {
  const item =
    groups.flatMap((group) => group.items).find((candidate) => candidate.id === activeMenu) ??
    [profileNavItem, statusNavItem].find((candidate) => candidate.id === activeMenu);
  if (!item) return [{ label: title }];
  const current = new URL(currentPath, "https://admin.local");
  const pathname = current.pathname;
  const ownPage = pathname === new URL(item.href, "https://admin.local").pathname;
  const exactChild = item.children?.find((candidate) => {
    const target = new URL(candidate.href, "https://admin.local");
    if (pathname !== target.pathname) return false;
    for (const [key, value] of target.searchParams) {
      if (current.searchParams.get(key) !== value) return false;
    }
    return true;
  });
  // A child may share the item's own href (Produk fisik is /admin/orders on a
  // hybrid store, Ringkasan is /admin/analytics): the parent is then a label,
  // never a link to the page already open.
  if (exactChild) return [ownPage ? { label: item.label } : { label: item.label, href: item.href }, { label: exactChild.label }];
  // A page below a child (Edit landing page under Landing page, Atur beranda
  // under Tema & tampilan, Cek ongkir under Cek WA & ongkir) keeps the child
  // as its middle step. A child that is the item's own href never claims the
  // item's sub-pages: a digital order is not under Produk fisik.
  const section = item.children?.find((candidate) => candidate.href !== item.href && pathname.startsWith(`${new URL(candidate.href, "https://admin.local").pathname}/`));
  if (section) return [{ label: item.label, href: item.href }, { label: section.label, href: section.href }, { label: title }];
  // On the item's own page, or a page below it the menu does not list (an order,
  // a product, a plugin's settings page).
  return ownPage ? [{ label: item.label }] : [{ label: item.label, href: item.href }, { label: title }];
}
