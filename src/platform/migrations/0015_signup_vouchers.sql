-- BILL-8 / PR-45 (T-72): signup vouchers, a discount on one subscription
-- invoice of a new store. Additive: new tables and nullable invoice columns
-- only; it follows 0000-0014 on the live PLATFORM_DB.
--
-- A voucher's discount fields never change: a different discount is a new
-- code. `cycles` is NULL for every cycle, else a comma list ('1m,12m').
-- `claim_until` is ISO UTC (entered and shown in WIB). created_by /
-- disabled_by are the row's audit trail.
CREATE TABLE signup_vouchers (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE CHECK (length(code) BETWEEN 4 AND 32 AND code = upper(code) AND code NOT GLOB '*[^A-Z0-9-]*'),
  kind TEXT NOT NULL CHECK (kind IN ('percent', 'fixed_idr')),
  value INTEGER NOT NULL CHECK ((kind = 'percent' AND value BETWEEN 1 AND 90) OR (kind = 'fixed_idr' AND value >= 100 AND value % 100 = 0)),
  cycles TEXT,
  max_redemptions INTEGER NOT NULL CHECK (max_redemptions >= 1),
  claim_until TEXT,
  note TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  disabled_by TEXT,
  disabled_at TEXT
);
--> statement-breakpoint
-- One redemption per tenant. No foreign key to tenants on purpose: the row is
-- inserted ahead of its tenant in the signup reservation batch, and the purge
-- deletes a never-active tenant row outright. invoice_id / used_at are set
-- once, by the settlement that pays the first discounted invoice.
CREATE TABLE voucher_redemptions (
  id TEXT PRIMARY KEY,
  voucher_id TEXT NOT NULL REFERENCES signup_vouchers (id),
  tenant_id TEXT NOT NULL UNIQUE,
  claimed_at TEXT NOT NULL,
  invoice_id TEXT,
  used_at TEXT
);
--> statement-breakpoint
CREATE INDEX voucher_redemptions_voucher ON voucher_redemptions (voucher_id);
--> statement-breakpoint
-- The quota, the switch and the deadline, judged inside the signup batch: a
-- lost race throws, so D1 rolls the whole reservation back (challenge
-- consumption included). The quota counts only redemptions whose tenant row
-- exists and is not purging/purged, so every purge path releases its slot.
CREATE TRIGGER voucher_redemptions_claimable
BEFORE INSERT ON voucher_redemptions
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'voucher_unavailable')
  WHERE NOT EXISTS (
    SELECT 1 FROM signup_vouchers v
    WHERE v.id = NEW.voucher_id
      AND v.disabled_at IS NULL
      AND (v.claim_until IS NULL OR v.claim_until > NEW.claimed_at)
      AND (
        SELECT COUNT(*) FROM voucher_redemptions r JOIN tenants t ON t.id = r.tenant_id
        WHERE r.voucher_id = v.id AND t.status NOT IN ('purging', 'purged')
      ) < v.max_redemptions
  );
END;
--> statement-breakpoint
-- A redemption never moves to another voucher or store: settlement only sets invoice_id/used_at.
CREATE TRIGGER voucher_redemptions_immutable
BEFORE UPDATE OF voucher_id, tenant_id ON voucher_redemptions
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'voucher_redemption_immutable');
END;
--> statement-breakpoint
-- NULL on every invoice from before this migration: "no discount".
-- amount_idr stays the taxable base actually billed (net of the discount).
ALTER TABLE subscription_invoices ADD COLUMN list_amount_idr INTEGER CHECK (list_amount_idr IS NULL OR list_amount_idr > 0);
--> statement-breakpoint
ALTER TABLE subscription_invoices ADD COLUMN discount_idr INTEGER CHECK (discount_idr IS NULL OR discount_idr >= 0);
--> statement-breakpoint
ALTER TABLE subscription_invoices ADD COLUMN voucher_redemption_id TEXT;
