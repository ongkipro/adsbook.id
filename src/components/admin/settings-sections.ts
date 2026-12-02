import type { LucideIcon } from "lucide-react";
import {
  CircleUserRound,
  CodeXml,
  FilePenLine,
  Globe,
  LayoutGrid,
  ShoppingBag,
  Warehouse,
} from "lucide-react";
import { canAccessAdminRoute, type AdminRole } from "../../lib/auth.ts";
import type { CatalogMode } from "./admin-navigation";

/**
 * Pengaturan's own menu (v1.2 — simplified from 11 to 6 sections across 2 groups):
 * the rail beside every settings page at 1280px+, and the directory on
 * `/admin/settings` on a phone. Closely related pages are grouped under one
 * rail item and switched via horizontal line tabs inside SettingsLayout, while
 * keeping every canonical URL answering 200 OK (zero broken deep-links).
 */
export type SettingsTab = {
  href: string;
  label: string;
  keywords?: string;
};

export type SettingsSection = {
  href: string;
  label: string;
  hint: string;
  icon: LucideIcon;
  /** Related sub-pages rendered as horizontal line tabs inside SettingsLayout. */
  tabs?: SettingsTab[];
};

export type SettingsGroup = { label: string; items: SettingsSection[] };

export const SETTINGS_INDEX = "/admin/settings";

export const SETTINGS_GROUPS: SettingsGroup[] = [
  {
    label: "Toko & operasional",
    items: [
      {
        href: SETTINGS_INDEX,
        label: "Status & setup",
        hint: "Ringkasan & checklist toko",
        icon: LayoutGrid,
        tabs: [
          { href: SETTINGS_INDEX, label: "Ringkasan", keywords: "status integrasi pengaturan" },
          { href: "/admin/setup", label: "Checklist setup", keywords: "setup checklist langkah siap jualan" },
        ],
      },
      {
        href: "/admin/settings/store",
        label: "Toko & kontak",
        hint: "Identitas, WA CS & privasi",
        icon: ShoppingBag,
        tabs: [
          { href: "/admin/settings/store", label: "Identitas toko", keywords: "nama toko logo alamat katalog embed" },
          { href: "/admin/settings/whatsapp", label: "WhatsApp CS", keywords: "whatsapp wa cs rotator nomor cod" },
          { href: "/admin/settings/privacy", label: "Kebijakan privasi", keywords: "privasi privacy kebijakan" },
        ],
      },
      {
        href: "/admin/settings/domains",
        label: "Domain",
        hint: "Alamat toko & custom domain",
        icon: Globe,
      },
      {
        href: "/admin/settings/warehouse",
        label: "Gudang & CRM",
        hint: "Asal kirim & template WA",
        icon: Warehouse,
        tabs: [
          { href: "/admin/settings/warehouse", label: "Gudang & pickup", keywords: "gudang warehouse pickup alamat kirim" },
          { href: "/admin/settings/crm", label: "Template CRM", keywords: "crm template pesan whatsapp follow up" },
        ],
      },
    ],
  },
  {
    label: "Tim & developer",
    items: [
      {
        href: "/admin/settings/access",
        label: "Akses tim",
        hint: "Akun operator & peran",
        icon: CircleUserRound,
      },
      {
        href: "/admin/settings/developer",
        label: "Developer API",
        hint: "API key & headless",
        icon: CodeXml,
      },
    ],
  },
];

/** A digital store ships nothing (DIGITAL-PRODUCTS-SPEC §4.1). */
const SHIPPING_HREFS = new Set(["/admin/settings/warehouse"]);

/**
 * The sections this role may open, for this store's catalogue mode.
 * On a digital store, warehouse is hidden and its companion CRM tab promotes
 * cleanly into a single "Template CRM" rail item.
 */
export function visibleSettingsGroups(role: AdminRole, catalogMode: CatalogMode = "hybrid"): SettingsGroup[] {
  return SETTINGS_GROUPS.map((group) => ({
    ...group,
    items: group.items.flatMap((item): SettingsSection[] => {
      const allowedTabs = item.tabs?.filter(
        (tab) => canAccessAdminRoute(role, tab.href) && !(catalogMode === "digital" && SHIPPING_HREFS.has(tab.href)),
      );

      if (catalogMode === "digital" && SHIPPING_HREFS.has(item.href)) {
        if (allowedTabs && allowedTabs.length > 0) {
          const [first] = allowedTabs;
          return [{
            href: first.href,
            label: first.label,
            hint: "Pesan WhatsApp ke pembeli",
            icon: FilePenLine,
            ...(allowedTabs.length > 1 ? { tabs: allowedTabs } : {}),
          }];
        }
        return [];
      }

      if (!canAccessAdminRoute(role, item.href)) return [];
      return [{
        ...item,
        ...(allowedTabs ? { tabs: allowedTabs } : {}),
      }];
    }),
  })).filter((group) => group.items.length > 0);
}

/** True when `path` matches the rail section itself or one of its grouped sub-tabs. */
export function isSettingsSectionActive(section: SettingsSection, path: string): boolean {
  if (path === section.href) return true;
  return Boolean(section.tabs?.some((tab) => tab.href === path));
}

/** Returns the horizontal tab list for the section containing `path` (empty if ungrouped). */
export function activeSettingsTabs(groups: SettingsGroup[], path: string): SettingsTab[] {
  for (const group of groups) {
    for (const item of group.items) {
      if (isSettingsSectionActive(item, path) && item.tabs && item.tabs.length > 1) {
        return item.tabs;
      }
    }
  }
  return [];
}
