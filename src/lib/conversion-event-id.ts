/**
 * The `event_id` one conversion carries to Meta and TikTok, on the browser and
 * the server leg alike. Only the wire value: both outboxes and every report
 * stay keyed on the order number (migration 0092).
 */
export function conversionEventId(orderNumber: string, suffix: string | null | undefined): string {
  return suffix ? `${orderNumber}-${suffix}` : orderNumber;
}

/** A new order's suffix: 32 random bits on top of the order number. */
export function newEventSuffix(): string {
  return crypto.randomUUID().slice(0, 8);
}
