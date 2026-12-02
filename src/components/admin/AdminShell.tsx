import * as React from "react";
import { buttonVariants } from "../ui/button";
import { StoreMark } from "./StoreMark";
import { TOPBAR_ICON_BUTTON } from "./topbar-styles";
import {
  SidebarInset,
  SidebarProvider,
} from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
// The search palette (cmdk) loads the first time it opens, not with every admin page.
const AdminSearch = React.lazy(() => import("./AdminSearch").then((module) => ({ default: module.AdminSearch })));
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Toaster } from "@/components/ui/sonner";
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronRight,
  Crown,
  BookOpen,
  History,
  Menu,
  Search,
  Sparkles,
} from "lucide-react";
import { billingPlanMeta, type BillingPlanTone } from "@/lib/billing-badge";
import type { BillingState } from "@/platform/billing";
import { AppSidebar } from "./AppSidebar";
// Loaded when opened, not with every admin page.
const ChangelogModal = React.lazy(() => import("./ChangelogModal").then((module) => ({ default: module.ChangelogModal })));
const AccountMenu = React.lazy(() => import("./AccountMenu").then((module) => ({ default: module.AccountMenu })));
import { AccountButton } from "./AccountButton";
import { NotificationBell } from "./NotificationBell";
import { OperationalStatusIcon } from "./OperationalStatusIcon";
import { CMS_VERSION } from "@/lib/version";
import {
  ADMIN_ACCENT,
  getSearchableNavItems,
  type CatalogMode,
  getVisibleNavGroups,
  isAdminNavHrefActive,
  profileNavItem,
  type AdminRole,
  mobilePrimaryNavIds,
  adminBreadcrumb,
} from "./admin-navigation";
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@/components/ui/breadcrumb";

interface AdminShellProps {
  children: React.ReactNode;
  title: string;
  adminName: string;
  siteName?: string;
  siteLogo?: string;
  activeMenu: string;
  currentPath: string;
  siteUrl: string;
  adminRole: AdminRole;
  /** Shown in the account menu's header; the session's own username. */
  adminUsername?: string;
  /** Audited platform_owner read-only inspection session. */
  readOnlyInspect?: boolean;
  mustChangePassword?: boolean;
  sidebarDefaultOpen?: boolean;
  wideLayoutDefault?: boolean;
  /** DIGITAL-PRODUCTS-SPEC §4.1: a digital store's menu has nothing that ships. */
  catalogMode?: CatalogMode;
  billingState?: BillingState;
  subscriptionEndsAt?: string;
  graceEndsAt?: string;
}

const PLAN_PILL_STYLES: Record<BillingPlanTone, string> = {
  pro: "border-blue-200 bg-blue-50/90 text-blue-700 hover:bg-blue-100/80",
  preview: "border-slate-200 bg-slate-100/90 text-slate-700 hover:bg-slate-200/70",
  grace: "border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100/80",
  expired: "border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100/80",
};

export function AdminShell({
  children,
  title,
  adminName,
  siteName,
  siteLogo,
  activeMenu,
  currentPath,
  siteUrl,
  adminRole,
  adminUsername = "",
  readOnlyInspect = false,
  mustChangePassword = false,
  sidebarDefaultOpen = true,
  wideLayoutDefault = false,
  catalogMode = "hybrid",
  billingState,
  subscriptionEndsAt,
  graceEndsAt,
}: AdminShellProps) {
  const [searchOpen, setSearchOpen] = React.useState(false);
  const [searchQuery, setSearchQuery] = React.useState("");
  const roleLabel = readOnlyInspect
    ? "Mode Pantau"
    : adminRole === "owner" ? "Owner" : adminRole === "admin" ? "Admin" : adminRole === "customer_service" ? "CS" : "Advertiser";
  const [menuOpen, setMenuOpen] = React.useState(false);
  // Open the phone menu on the page the operator is on: its row in view, not
  // the top of a long list. The list mounts before the sheet is laid out, so
  // it scrolls the first time it has a height, then stops watching.
  const scrollMenuToCurrent = React.useCallback((list: HTMLDivElement | null) => {
    if (!list || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const current = list.querySelector<HTMLElement>('[aria-current="page"]');
      if (!current || list.clientHeight === 0) return;
      const top = current.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
      list.scrollTop = Math.max(0, top - list.clientHeight / 3);
      observer.disconnect();
    });
    observer.observe(list);
  }, []);
  const [expandedMobileMenus, setExpandedMobileMenus] = React.useState<Set<string>>(
    () => new Set([activeMenu]),
  );
  const [isDesktop, setIsDesktop] = React.useState(false);
  const [sidebarOpen, setSidebarOpen] = React.useState(sidebarDefaultOpen);
  const [wideLayout, setWideLayout] = React.useState(wideLayoutDefault);
  const [changelogOpen, setChangelogOpen] = React.useState(false);
  const [accountMenuLoaded, setAccountMenuLoaded] = React.useState(false);
  const handleWideLayoutChange = (next: boolean) => {
    setWideLayout(next);
    document.cookie = `wide_layout=${next}; path=/; max-age=31536000; samesite=lax`;
  };
  const shellWidthClass = wideLayout ? "max-w-none" : "max-w-[1440px]";
  const rawStoreName = siteName || adminName;
  const storeName = rawStoreName
    .replace(/\s+preview\s+ops$/i, "")
    .replace(/\s+preview$/i, "")
    .replace(/\s+ops$/i, "")
    .replace(/\s+dashboard$/i, "")
    .replace(/\s+cms$/i, "")
    .trim();
  const displayDomain = siteUrl.replace(/^https?:\/\//, "") || "adsbook.internal";
  const groups = mustChangePassword ? [] : getVisibleNavGroups(adminRole, catalogMode);
  // The API & CLI docs speak to whoever manages API keys: owner and admin
  // (auth.ts ADMIN_PAGE_ROUTES holds /admin/docs for them alone).
  const accountButtonClass = `ml-0.5 flex h-11 min-w-11 shrink-0 items-center justify-center gap-2 rounded-full pl-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-300 md:ml-1 md:h-9 md:min-w-0 lg:pr-2.5 data-popup-open:bg-slate-100 ${
                    activeMenu === "profile" ? "bg-slate-100 text-slate-900" : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                  }`;
  const docsHref = !mustChangePassword && (adminRole === "owner" || adminRole === "admin") ? "/admin/docs" : undefined;
  const planMeta = !mustChangePassword && (adminRole === "owner" || adminRole === "admin")
    ? billingPlanMeta(billingState, subscriptionEndsAt, graceEndsAt)
    : null;
  const onBillingPage = currentPath === "/admin/billing" || currentPath.startsWith("/admin/billing?");
  const searchItems = mustChangePassword ? [] : getSearchableNavItems(adminRole, catalogMode);
  const allItems = groups.flatMap((group) => group.items);
  const crumbs = mustChangePassword ? [{ label: title }] : adminBreadcrumb(groups, activeMenu, currentPath, title);
  const mobilePrimary = (mustChangePassword ? ["profile"] : mobilePrimaryNavIds(adminRole, catalogMode))
    .map((id) => [...allItems, profileNavItem].find((item) => item.id === id))
    .filter((item): item is NonNullable<typeof item> => Boolean(item));
  const menuIsActive = !mobilePrimary.some((item) => item.id === activeMenu);

  React.useEffect(() => {
    const media = window.matchMedia("(min-width: 768px)");
    const wideMedia = window.matchMedia("(min-width: 1024px)");
    const updateViewport = () => setIsDesktop(media.matches);
    const updateSidebar = () => {
      const open = wideMedia.matches;
      setSidebarOpen(open);
      document.cookie = `sidebar_state=${open}; path=/; max-age=604800; samesite=lax`;
    };
    // Ctrl/Cmd+K is caught by AdminLayout's plain script from page load (React
    // hydrates 40-55 ms after the island is marked ready, and a press in that
    // gap was lost); it dispatches this event, which toggles the search.
    const onShortcut = () => setSearchOpen((open) => !open);
    updateViewport();
    updateSidebar();
    media.addEventListener("change", updateViewport);
    wideMedia.addEventListener("change", updateSidebar);
    window.addEventListener("admin:search-toggle", onShortcut);
    window.dispatchEvent(new Event("admin:search-ready"));
    return () => {
      media.removeEventListener("change", updateViewport);
      wideMedia.removeEventListener("change", updateSidebar);
      window.removeEventListener("admin:search-toggle", onShortcut);
    };
  }, []);

  const handleSearchOpenChange = (open: boolean) => {
    setSearchOpen(open);
    if (!open) setSearchQuery("");
  };


  return (
    <TooltipProvider>
      <SidebarProvider open={sidebarOpen} style={{ "--sidebar-width": "15rem" } as React.CSSProperties} className="h-full min-h-0 flex-col overflow-clip">
        <header className="admin-topbar z-30 w-full shrink-0 border-b border-slate-200/80 bg-white">
          <div className={`mx-auto flex h-[60px] w-full items-center gap-1 px-1.5 md:h-16 md:gap-0 md:px-0 ${shellWidthClass}`}>
            {/* Desktop brand column: aligned 1:1 over the 240px sidebar (or 48px tablet rail). */}
            <div className="hidden shrink-0 items-center md:flex md:w-12 md:justify-center lg:w-60 lg:justify-start lg:px-3">
              <a
                href={mustChangePassword ? "/admin/profile" : "/admin/dashboard"}
                aria-label={mustChangePassword ? "Keamanan akun" : `Buka dashboard ${storeName}`}
                className="flex min-w-0 items-center gap-2.5 rounded-lg p-1.5 transition-colors hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-300 lg:w-full"
              >
                <StoreMark logo={siteLogo} name={storeName} className="size-8 shrink-0" />
                <span className="hidden min-w-0 flex-1 leading-tight lg:block">
                  <span className="block truncate text-sm font-semibold tracking-tight text-slate-950">{storeName}</span>
                  <span className="block truncate text-xs text-slate-500">{displayDomain}</span>
                </span>
              </a>
            </div>

            <div className="flex min-w-0 flex-1 items-center justify-between gap-1 md:gap-3 md:px-6">
              <div className="flex min-w-0 flex-1 items-center gap-1.5 md:gap-3">
                <button
                  type="button"
                  onClick={() => setMenuOpen(true)}
                  className={`${TOPBAR_ICON_BUTTON} md:hidden`}
                  aria-label="Buka menu navigasi"
                >
                  <Menu className="size-5" aria-hidden="true" />
                </button>
                <a href={mustChangePassword ? "/admin/profile" : "/admin/dashboard"} className="flex size-9 shrink-0 items-center justify-center md:hidden" aria-label={mustChangePassword ? "Keamanan akun" : `Dashboard ${adminName}`}>
                  <StoreMark logo={siteLogo} name={storeName} className="size-8" />
                </a>
                {/* Where the page sits (Pesanan › Produk fisik); the page's own heading is its h1. */}
                {/* Phones hide it: there is no room for more than a clipped word, and the page's h1 sits right below. */}
                <Breadcrumb className="min-w-0 max-sm:hidden">
                  <BreadcrumbList className="flex-nowrap text-sm">
                    {crumbs.map((crumb, index) => (
                      <React.Fragment key={`${crumb.label}-${index}`}>
                        {/* A phone shows the last crumb alone; a middle crumb (Landing page) waits
                            for 2xl, the page's back link names it below. Parents keep their words;
                            only the page's own name truncates. */}
                        {index > 0 && <BreadcrumbSeparator className={index < crumbs.length - 1 ? "max-2xl:hidden" : "max-md:hidden"} />}
                        <BreadcrumbItem className={index === crumbs.length - 1 ? "min-w-0" : index > 0 ? "max-w-48 shrink-0 max-2xl:hidden" : "max-w-48 shrink-0 max-md:hidden"}>
                          {index === crumbs.length - 1 ? (
                            <BreadcrumbPage className="truncate font-semibold">{crumb.label}</BreadcrumbPage>
                          ) : crumb.href ? (
                            <BreadcrumbLink href={crumb.href} className="truncate">{crumb.label}</BreadcrumbLink>
                          ) : (
                            // A parent with no page of its own here (Pesanan on Produk fisik): plain text, not the current page.
                            <span className="truncate text-muted-foreground">{crumb.label}</span>
                          )}
                        </BreadcrumbItem>
                      </React.Fragment>
                    ))}
                  </BreadcrumbList>
                </Breadcrumb>
              </div>

              {!mustChangePassword && <button
                type="button"
                onClick={() => setSearchOpen(true)}
                className="group mx-2 hidden h-9 min-w-0 flex-[0_1_15rem] items-center xl:flex-[0_1_17rem] 2xl:flex-[0_1_22rem] gap-2.5 rounded-lg bg-slate-100/80 px-3 text-left text-sm text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-300 md:flex 2xl:mx-4"
              >
                <Search className="size-4 text-slate-500 transition-colors group-hover:text-slate-700" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">Cari halaman atau tugas…</span>
                <kbd className="rounded bg-white px-1.5 py-0.5 font-sans text-xs font-medium text-slate-500 ring-1 ring-slate-200">
                  ⌘K
                </kbd>
              </button>}

              <div className="flex shrink-0 items-center justify-end gap-0.5 md:gap-1">
                {!mustChangePassword && <button
                  type="button"
                  onClick={() => setSearchOpen(true)}
                  className={`${TOPBAR_ICON_BUTTON} md:hidden`}
                  aria-label="Cari halaman admin"
                >
                  <Search className="size-[18px]" aria-hidden="true" />
                </button>}
                {planMeta && (
                  <a
                    id="headerPlanBadge"
                    href="/admin/billing"
                    title={planMeta.title}
                    aria-label={planMeta.title}
                    aria-current={onBillingPage ? "page" : undefined}
                    className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-full border px-2 text-xs font-semibold tracking-wide transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 sm:h-8 sm:gap-1.5 sm:px-2.5 max-[359px]:size-9 max-[359px]:justify-center max-[359px]:px-0 ${PLAN_PILL_STYLES[planMeta.tone]} ${onBillingPage ? "ring-2 ring-blue-600/20" : ""}`}
                  >
                    {planMeta.tone === "pro" || planMeta.tone === "grace" ? (
                      <Crown className="size-3.5 shrink-0" aria-hidden="true" />
                    ) : planMeta.tone === "expired" ? (
                      <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
                    ) : (
                      <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
                    )}
                    {/* Below 360px (iPhone SE) the icon alone: the row's five targets need the width. aria-label keeps the name. */}
                    {planMeta.compactLabel === planMeta.label ? (
                      <span className="max-[359px]:sr-only">{planMeta.label}</span>
                    ) : (
                      <>
                        <span className="max-[359px]:sr-only sm:hidden">{planMeta.compactLabel}</span>
                        <span className="hidden sm:inline">{planMeta.label}</span>
                      </>
                    )}
                  </a>
                )}
                {!mustChangePassword && <a href="/" target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: "ghost", className: "hidden h-9 gap-1 font-normal text-slate-600 xl:inline-flex" })}>
                  Lihat storefront <ArrowUpRight className="size-3.5" aria-hidden="true" />
                </a>}
                {!mustChangePassword && <span className="mx-1 hidden h-5 w-px bg-slate-200 xl:block" aria-hidden="true" />}
                {/* A first-run session may only rotate its password. Advertiser
                    may not read notifications; asking logged a 403 on every page
                    (audit 2026-10-31 L1). */}
                {!mustChangePassword && adminRole !== "advertiser" && <NotificationBell />}
                {/* Owner and admin only: the other roles send no status request (A39). */}
                {!mustChangePassword && (adminRole === "owner" || adminRole === "admin") && (
                  <OperationalStatusIcon active={activeMenu === "status"} />
                )}
                {/* The account menu loads on first open (AccountMenu.tsx): until then a
                    plain button stands in, so the menu and its popup code are not
                    in every admin page's first download. */}
                {accountMenuLoaded ? (
                  <React.Suspense fallback={<AccountButton className={accountButtonClass} label={roleLabel} showLabel={!mustChangePassword} />}>
                    <AccountMenu
                      defaultOpen
                      triggerClassName={accountButtonClass}
                      roleLabel={roleLabel}
                      showRoleLabel={!mustChangePassword}
                      adminUsername={adminUsername}
                      storeLabel={siteName || adminName}
                      profileHref={profileNavItem.href}
                      profileLabel={mustChangePassword ? "Keamanan akun" : "Profil & keamanan"}
                      showSettings={!mustChangePassword && allItems.some((item) => item.id === "settings")}
                      billingHref={planMeta ? "/admin/billing" : undefined}
                      billingLabel={planMeta?.compactLabel}
                      billingTone={planMeta?.tone}
                      showStorefront={!mustChangePassword}
                      docsHref={docsHref}
                      logoutLabel={readOnlyInspect ? "Keluar mode pantau" : "Keluar"}
                      version={CMS_VERSION.version}
                      onOpenChangelog={() => setChangelogOpen(true)}
                    />
                  </React.Suspense>
                ) : (
                  <AccountButton
                    className={accountButtonClass}
                    label={roleLabel}
                    showLabel={!mustChangePassword}
                    onClick={() => setAccountMenuLoaded(true)}
                  />
                )}
              </div>
            </div>
          </div>
        </header>

        <div className="min-h-0 w-full flex-1 overflow-clip">
          <div className={`mx-auto flex h-full min-h-0 w-full ${shellWidthClass}`}>
            <AppSidebar
              adminName={adminName}
              siteName={siteName}
              siteLogo={siteLogo}
              activeMenu={activeMenu}
              currentPath={currentPath}
              siteUrl={siteUrl}
              adminRole={adminRole}
              catalogMode={catalogMode}
              restricted={mustChangePassword}
              wideLayout={wideLayout}
              onWideLayoutChange={handleWideLayoutChange}
              onOpenChangelog={() => setChangelogOpen(true)}
              docsHref={docsHref}
            />
            <SidebarInset className="h-full min-h-0 min-w-0 flex-1 overflow-clip bg-transparent">
              {mustChangePassword && (
                <div role="status" className="border-b border-amber-200 bg-amber-50 px-3 py-3 text-sm text-amber-950 md:px-6">
                  <div className="flex w-full items-start gap-3">
                    <span className="mt-1 size-2 shrink-0 rounded-full bg-amber-500" aria-hidden="true" />
                    <p className="leading-5"><strong>Amankan akun sebelum melanjutkan.</strong> Ganti password bawaan; menu operasional akan terbuka setelah Anda login kembali.</p>
                  </div>
                </div>
              )}

              <div id="admin-main" tabIndex={-1} className="admin-main min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-4 pb-[calc(5.25rem+env(safe-area-inset-bottom))] pt-4 outline-none focus:outline-none md:px-6 md:pb-8 md:pt-6">
                {/* Centered 2-layer width contract: every page fills the 1152px
                    canvas (inside the 1440px shell) — or expands when Layar Lebar
                    is active — so all 54 routes share one left and right edge. */}
                <div className="w-full">{children}</div>
              </div>
            </SidebarInset>
          </div>
        </div>

        <nav aria-label="Navigasi utama mobile" className="admin-bottom-nav fixed inset-x-0 bottom-0 z-40 border-t border-slate-200/80 bg-white/95 shadow-[0_-8px_30px_rgba(15,23,42,0.06)] backdrop-blur-xl md:hidden" style={{ paddingBottom: "env(safe-area-inset-bottom)" }}>
          <div className="grid h-16 items-stretch" style={{ gridTemplateColumns: `repeat(${mobilePrimary.length + 1}, minmax(0, 1fr))` }}>
            {mobilePrimary.map((item) => {
              const active = activeMenu === item.id;
              return (
                <a key={item.href} href={item.href} aria-current={isAdminNavHrefActive(currentPath, item.href) ? "page" : undefined} className={`group flex min-w-0 flex-col items-center justify-center gap-1 px-1 text-xs max-[359px]:px-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-slate-300 ${active ? "font-medium text-slate-950" : "font-normal text-slate-500"}`}>
                  <span className="relative grid size-8 place-items-center rounded-xl transition-colors" style={active ? { backgroundColor: `${ADMIN_ACCENT}14`, color: ADMIN_ACCENT } : undefined}>
                    <item.icon className="size-[19px]" aria-hidden="true" />
                    {active && <span className="absolute -bottom-1 h-0.5 w-3 rounded-full" style={{ backgroundColor: ADMIN_ACCENT }} aria-hidden="true" />}
                  </span>
                  <span className="w-full truncate text-center max-[359px]:tracking-tighter">{item.shortLabel ?? item.label}</span>
                </a>
              );
            })}
            <button id="admin-mobile-menu-trigger" type="button" onClick={() => setMenuOpen(true)} aria-current={menuIsActive ? "page" : undefined} className={`flex min-w-0 flex-col items-center justify-center gap-1 px-1 text-xs max-[359px]:px-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-slate-300 ${menuIsActive ? "font-medium text-slate-950" : "font-normal text-slate-500"}`} aria-label={mustChangePassword ? "Buka menu akun" : "Buka semua menu"}>
              <span className="relative grid size-8 place-items-center rounded-xl" style={menuIsActive ? { backgroundColor: `${ADMIN_ACCENT}14`, color: ADMIN_ACCENT } : undefined}>
                <Menu className="size-[19px]" aria-hidden="true" />
                {menuIsActive && <span className="absolute -bottom-1 h-0.5 w-3 rounded-full" style={{ backgroundColor: ADMIN_ACCENT }} aria-hidden="true" />}
              </span>
              <span>Menu</span>
            </button>
          </div>
        </nav>

        <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
          <SheetContent
            side="bottom"
            className="max-h-[86dvh] gap-0 overflow-hidden rounded-t-[1.25rem] border-slate-200 bg-white p-0 md:hidden"
            finalFocus={() => document.getElementById("admin-mobile-menu-trigger")}
          >
            <SheetHeader className="border-b border-slate-200 px-4 pb-3 pt-4 text-left">
              <SheetTitle className="text-base font-semibold tracking-tight text-slate-950">{mustChangePassword ? "Keamanan akun" : "Semua menu"}</SheetTitle>
              <SheetDescription className="text-xs">{mustChangePassword ? "Ganti password bawaan atau akhiri sesi ini." : "Pilih workspace yang ingin dikelola."}</SheetDescription>
            </SheetHeader>
            <div ref={scrollMenuToCurrent} data-menu-scroll className="overflow-y-auto overscroll-contain px-2 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-2">
              {groups.map((group) => (
                <section key={group.label} className="mb-3">
                  <h2 className="px-2 pb-1.5 text-xs font-semibold uppercase tracking-[0.06em] text-slate-500">{group.label}</h2>
                  <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
                    {group.items.map((item) => {
                      const active = activeMenu === item.id;
                      const hasChildren = Boolean(item.children?.length);
                      const expanded = hasChildren && expandedMobileMenus.has(item.id);
                      const activeChild = item.children?.find((child) =>
                        isAdminNavHrefActive(currentPath, child.href),
                      );
                      return (
                        <div key={item.id} className="border-b border-slate-100 last:border-b-0">
                          <div className="flex min-h-13 items-center gap-2 px-3 py-2 active:bg-slate-50">
                            <a href={item.href} aria-current={!activeChild && isAdminNavHrefActive(currentPath, item.href) ? "page" : undefined} className="flex min-w-0 flex-1 items-center gap-3">
                            <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-slate-100 text-slate-600" style={active ? { backgroundColor: `${ADMIN_ACCENT}14`, color: ADMIN_ACCENT } : undefined}>
                              <item.icon className="size-4" aria-hidden="true" />
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className={`block truncate text-sm text-slate-900 ${active ? "font-medium" : "font-normal"}`}>{item.label}</span>
                              <span className="block truncate text-xs text-slate-500">{item.description}</span>
                            </span>
                            {!hasChildren && (
                              <ChevronRight className="size-4 shrink-0 text-slate-300" aria-hidden="true" />
                            )}
                          </a>
                            {hasChildren && (
                              <button
                                type="button"
                                className="grid size-9 shrink-0 place-items-center rounded-lg text-slate-500 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400"
                                aria-label={`${expanded ? "Tutup" : "Buka"} submenu ${item.label}`}
                                aria-expanded={expanded}
                                aria-controls={`mobile-submenu-${item.id}`}
                                onClick={() => setExpandedMobileMenus((current) => {
                                  const next = new Set(current);
                                  if (next.has(item.id)) next.delete(item.id);
                                  else next.add(item.id);
                                  return next;
                                })}
                              >
                                <ChevronRight className={`size-4 ${expanded ? "rotate-90" : ""}`} aria-hidden="true" />
                              </button>
                            )}
                          </div>
                          {item.children && expanded && (
                            <div id={`mobile-submenu-${item.id}`} className="bg-slate-50/50 pb-1.5 pl-14 pr-3 pt-0">
                              {item.children.map((child) => {
                                const childActive = isAdminNavHrefActive(
                                  currentPath,
                                  child.href,
                                );
                                return (
                                  <a key={child.href} href={child.href} aria-current={childActive ? "page" : undefined} className={`flex min-h-11 items-center justify-between gap-3 border-t border-slate-100/60 py-1.5 text-sm active:bg-slate-100/50 ${childActive ? "font-medium text-slate-950" : "font-normal text-slate-600"}`}>
                                    <span className="truncate">{child.label}</span>
                                    <ChevronRight className="size-3.5 shrink-0 text-slate-300" aria-hidden="true" />
                                  </a>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))}
              <a href={profileNavItem.href} className="mb-2 flex min-h-13 items-center gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2">
                <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-slate-100 text-slate-600"><profileNavItem.icon className="size-4" /></span>
                <span className="min-w-0 flex-1"><span className="block text-sm font-normal text-slate-900">{profileNavItem.label}</span><span className="block truncate text-xs text-slate-500">{profileNavItem.description}</span></span>
                <ChevronRight className="size-4 text-slate-300" aria-hidden="true" />
              </a>
              {docsHref && (
                <a href={docsHref} className="mb-2 flex min-h-13 items-center gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2">
                  <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-slate-100 text-slate-600"><BookOpen className="size-4" aria-hidden="true" /></span>
                  <span className="min-w-0 flex-1"><span className="block text-sm font-normal text-slate-900">Panduan</span><span className="block truncate text-xs text-slate-500">Panduan admin, API key, Headless API, CLI</span></span>
                  <ChevronRight className="size-4 text-slate-300" aria-hidden="true" />
                </a>
              )}
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  setChangelogOpen(true);
                }}
                className="mb-2 flex min-h-13 w-full items-center gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2 text-left active:bg-slate-50"
              >
                <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-slate-100 text-slate-600">
                  <History className="size-4" aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-normal text-slate-900">New Update</span>
                  <span className="block truncate text-xs text-slate-500">adsbook.id v{CMS_VERSION.version}</span>
                </span>
                <ChevronRight className="size-4 text-slate-300" aria-hidden="true" />
              </button>
            </div>
          </SheetContent>
        </Sheet>

        {!mustChangePassword && searchOpen && (
          <React.Suspense fallback={null}>
            <AdminSearch
              open={searchOpen}
              onOpenChange={handleSearchOpenChange}
              isDesktop={isDesktop}
              query={searchQuery}
              onQueryChange={setSearchQuery}
              items={searchItems}
            />
          </React.Suspense>
        )}
        {changelogOpen && (
          <React.Suspense fallback={null}>
            <ChangelogModal open={changelogOpen} onOpenChange={setChangelogOpen} />
          </React.Suspense>
        )}
        <Toaster position="top-center" />
      </SidebarProvider>
    </TooltipProvider>
  );
}
