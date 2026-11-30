import { ADMIN_CUSTOM_DATE_FILTER, adminDateSelectionFromQuery } from "./admin-date-filter.ts";
import { ORDER_LIST_SHIPPING_FILTERS, type OrderListKind } from "./order-list-filter.ts";

/**
 * One description of the `/admin/orders` list request, shared by the
 * OrdersTable island and the page that server-renders its first rows. The
 * page runs the list route itself with this query, so the first paint is the
 * API's own answer — same status CASE, date range, buyer links and bank
 * fallback — not a restated SELECT that drifted from it (review 2026-10-31:
 * the restated one still showed a void order as "Menunggu", ignored
 * `date_filter`, and sent the old payment link from a WA chip).
 */
export type OrderListFilters = {
  search: string;
  shippingFilter: string;
  paymentFilter: string;
  dateSelection: ReturnType<typeof adminDateSelectionFromQuery>;
  sourceFilter: string;
  sourceSlugFilter: string;
  /** Fixed by the page (Produk Fisik / Produk Digital), never by the query string. */
  kind: OrderListKind;
};

/**
 * The statuses a list view has a tab for. A digital order waits for payment,
 * then its access is open, or it is void (DIGITAL-PRODUCTS-SPEC §2.3); it is
 * never processing, shipped or returned.
 */
export const DIGITAL_LIST_STATUSES = ["all", "pending", "delivered", "cancelled"] as const;

export function listStatusesForView(view: "physical" | "digital"): readonly string[] {
  return view === "digital" ? DIGITAL_LIST_STATUSES : ORDER_LIST_SHIPPING_FILTERS;
}

/**
 * The filters a deep link opens the list under. A status the view has no tab
 * for (`?status=processing` on Produk digital, a typo) opens Semua: a filter
 * no tab shows is a list nobody can see they are in.
 */
export function initialOrderListFilters(pageQuery: URLSearchParams, kind: OrderListKind = "all", view: "physical" | "digital" = "physical"): OrderListFilters {
  const status = (pageQuery.get("status") || pageQuery.get("shipping_status") || "all").trim().toLowerCase();
  return {
    search: pageQuery.get("search") || "",
    shippingFilter: listStatusesForView(view).includes(status) ? status : "all",
    paymentFilter: pageQuery.get("payment_status") || "all",
    dateSelection: adminDateSelectionFromQuery(pageQuery),
    sourceFilter: pageQuery.get("source") || "all",
    sourceSlugFilter: pageQuery.get("source_slug") || "all",
    kind,
  };
}

/** The `GET /api/admin/orders` query for one page of the list. */
export function orderListQuery(filters: OrderListFilters, page: number, withSourceOptions: boolean) {
  const query = new URLSearchParams({ page: String(page), limit: "20" });
  const search = filters.search.trim();
  if (search) query.set("search", search);
  if (filters.shippingFilter !== "all") query.set("shipping_status", filters.shippingFilter);
  if (filters.paymentFilter !== "all") query.set("payment_status", filters.paymentFilter);
  if (filters.dateSelection.filter !== "all") {
    query.set("date_filter", filters.dateSelection.filter);
    if (filters.dateSelection.filter === ADMIN_CUSTOM_DATE_FILTER) {
      query.set("date_start", filters.dateSelection.start);
      query.set("date_end", filters.dateSelection.end);
    }
  }
  if (filters.sourceFilter !== "all") query.set("source", filters.sourceFilter);
  if (filters.sourceSlugFilter !== "all") query.set("source_slug", filters.sourceSlugFilter);
  if (filters.kind !== "all") query.set("fulfillment", filters.kind);
  if (withSourceOptions) query.set("source_options", "1");
  return query;
}
