-- Connect Meta with Meta login (PR-49, PR-52, T-81). Additive only.
-- The Pixel ID and the sealed token stay in `meta_pixel_id` / `meta_capi_token`,
-- which every sender already reads; these columns say where the pair came from.
-- A null source is the manual form. `meta_auth_failed_at` is set when Meta
-- answers error 190 (the token is dead) and cleared by the next saved token.
ALTER TABLE `stores` ADD COLUMN `meta_connection_source` text CHECK (`meta_connection_source` IS NULL OR `meta_connection_source` IN ('manual', 'login'));
ALTER TABLE `stores` ADD COLUMN `meta_dataset_name` text;
ALTER TABLE `stores` ADD COLUMN `meta_connected_at` text;
ALTER TABLE `stores` ADD COLUMN `meta_token_expires_at` text;
ALTER TABLE `stores` ADD COLUMN `meta_auth_failed_at` text;
