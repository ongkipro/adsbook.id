-- The ad-platform event ID of a conversion, unique across stores. Additive only.
-- Every store numbers its orders from INV-10001, and Meta drops a second event
-- with the same name and ID on one Pixel within 48 hours, so two stores sharing
-- a Pixel lost each other's purchases. A random suffix per order ends that.
-- NULL keeps the bare order number: orders placed before this migration (their
-- browser event may already have left with it) and headless checkouts, whose own
-- storefront sends the order number from the browser.
ALTER TABLE `orders` ADD COLUMN `event_suffix` text;
