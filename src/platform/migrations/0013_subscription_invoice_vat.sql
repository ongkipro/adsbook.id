-- ADR-043: a subscription invoice bills the cycle price plus PPN, and the
-- platform bears the payment gateway's fee. Additive: it follows 0000-0012 on
-- the live PLATFORM_DB.
--
-- vat_idr is the PPN the seller is billed on top of amount_idr, stored rather
-- than derived so a later rate change never rewrites an issued invoice. Rows
-- from before this migration carry 0: they billed the price plus the gateway
-- fee and no PPN (total_idr = amount_idr + admin_fee_idr).
-- From here on total_idr = amount_idr + vat_idr, and admin_fee_idr is what the
-- gateway keeps out of it.
ALTER TABLE subscription_invoices ADD COLUMN vat_idr INTEGER NOT NULL DEFAULT 0 CHECK (vat_idr >= 0);

-- Paduka, 2026-11-30: PPN applies to every invoice from here on. A paid invoice
-- stays as it was paid. An instruction still waiting for payment was priced
-- without PPN, so it is withdrawn and the seller raises a new one. One paid
-- late anyway is still found: Advice keeps asking about a withdrawn instruction
-- for its late-payment window, and credits its days at the price it showed.
UPDATE subscription_invoices SET status = 'cancelled' WHERE status = 'pending';
