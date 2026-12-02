import * as React from "react";
import { cn } from "@/lib/utils";

/**
 * The geometry of line Tabs inside the shell's `tabs` band. shadcn's line list
 * is 32px tall with 3px of padding and draws the active underline 5px below
 * its tab; a 44px tab in it overflowed the list, and the band scrolled up and
 * down by that much. Here the list is as tall as its tabs (44px for a finger,
 * 40px from `md`) and the underline sits on the tab's own bottom edge, so
 * nothing leaves the row.
 */
export const DATA_TABLE_TABS = {
  list: "p-0 gap-0 group-data-horizontal/tabs:h-11 md:group-data-horizontal/tabs:h-10",
  trigger: "h-11 flex-none px-3 md:h-10 group-data-horizontal/tabs:after:bottom-0",
} as const;

/**
 * Canonical shadcn/ui table frame for seller admin lists (IBM Carbon + Shopify
 * Polaris IndexTable pattern): one bordered white surface uniting the toolbar,
 * count/meta bar, desktop table or mobile card stack, and pagination footer.
 */
export function DataTableShell({
  tabs,
  toolbar,
  meta,
  footer,
  children,
  className,
}: {
  /** The list's views (status tabs): the card's first band, so nothing floats above it. */
  tabs?: React.ReactNode;
  toolbar?: React.ReactNode;
  meta?: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section
      data-slot="data-table-shell"
      className={cn("overflow-hidden rounded-xl border border-slate-200 bg-white", className)}
    >
      {tabs && (
        // One fixed row: it scrolls sideways on a phone and never up or down.
        // `overflow-x: auto` alone turns the other axis to `auto` too, so the
        // row is pinned shut there; its tabs are sized by DATA_TABLE_TABS.
        <div data-slot="data-table-tabs" className="overflow-x-auto overflow-y-hidden overscroll-x-contain border-b border-slate-200 px-2">
          {tabs}
        </div>
      )}
      {toolbar && (
        <div className="border-b border-slate-100 p-4">
          {toolbar}
        </div>
      )}
      {meta && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/50 px-4 py-2.5">
          {meta}
        </div>
      )}
      {children}
      {footer && (
        <div className="border-t border-slate-100 px-4 py-3">
          {footer}
        </div>
      )}
    </section>
  );
}
