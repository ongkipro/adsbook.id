-- Store name and owner display name captured at signup and kept in sync with
-- store settings so the platform console (/platform/tenants) displays the
-- registrant's profile directly from PLATFORM_DB without reading tenant data (TEN-6).
ALTER TABLE tenants ADD COLUMN store_name TEXT;
ALTER TABLE tenants ADD COLUMN owner_name TEXT;
