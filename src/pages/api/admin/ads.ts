import { CREDENTIAL_KEY_UNAVAILABLE_MESSAGE, CredentialKeyUnavailableError, openCredential, sealCredential } from '../../../lib/credential-crypto.ts';
import type { APIRoute } from 'astro';
import { maskSecretValue } from '../../../lib/env.ts';
import { checkMetaPixelForSave, LOGIN_PIXEL_REFUSAL, loginPixelChangeRefusal, metaRequestContext, requeueMetaCapi, savePixelOnly, sendMetaTestEvent } from '../../../lib/meta-ads-actions.ts';
import { countRecoverableEvents } from '../../../lib/capi-outbox.ts';
import {
  GOOGLE_ADS_CONVERSION_ID_PATTERN,
  GOOGLE_ADS_CONVERSION_LABEL_PATTERN,
  TIKTOK_COD_TRIGGERS,
  TIKTOK_PIXEL_ID_PATTERN,
  TIKTOK_TEST_CODE_PATTERN,
  normalizeTikTokCodTrigger,
} from '../../../lib/store-ads.ts';
import { describeTikTokResult, sendTikTokEvents, tikTokProperties } from '../../../lib/tiktok-events.ts';
import {
  countRecoverableTikTokEvents,
  drainTikTokOutbox,
  readTikTokOutboxDepth,
  requeueRecoverableTikTokEvents,
} from '../../../lib/tiktok-outbox.ts';
import {
  normalizeGoogleAdsApiMode,
  normalizeGoogleAdsCodTrigger,
  planGoogleAdsOfflineSave,
  readGoogleAdsOfflineConfig,
  testGoogleAdsOfflineConnection,
  openGoogleAdsOfflineSecrets,
  sealGoogleAdsOfflineSecrets,
  type GoogleAdsOfflineRow,
} from '../../../lib/google-ads-offline.ts';
import { tenantDatabase } from '../../../lib/tenant-database.ts';

export const prerender = false;

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const GTM_ID_PATTERN = /^GTM-[A-Z0-9]{4,20}$/;

type AdsConfigPayload = {
  action?: 'save-meta' | 'save-google' | 'save-google-offline' | 'test-google-offline' | 'test-capi' | 'requeue-capi' | 'save-tiktok' | 'test-tiktok' | 'requeue-tiktok';
  meta_pixel_id?: string;
  meta_capi_token?: string;
  meta_test_event_code?: string;
  google_ads_conversion_id?: string;
  google_tag_manager_id?: string;
  google_ads_conversion_label?: string;
  tiktok_pixel_id?: string;
  tiktok_access_token?: string;
  tiktok_test_event_code?: string;
  tiktok_cod_trigger?: string;
  /** Removes the pixel, the token and the test code together. */
  tiktok_clear?: boolean;
  google_offline?: {
    clear?: boolean;
    customer_id?: string;
    conversion_action_id?: string;
    login_customer_id?: string;
    developer_token?: string;
    client_id?: string;
    client_secret?: string;
    refresh_token?: string;
    api_mode?: string;
    cod_trigger?: string;
  };
};

type AdsRow = GoogleAdsOfflineRow & {
  meta_pixel_id: string | null;
  meta_capi_token: string | null;
  google_tag_manager_id: string | null;
  google_ads_conversion_id: string | null;
  google_ads_conversion_label: string | null;
  tiktok_pixel_id: string | null;
  tiktok_access_token: string | null;
  tiktok_test_event_code: string | null;
  tiktok_cod_trigger: string | null;
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function getD1(locals: App.Locals) {
  const database = tenantDatabase(locals);
  return database && typeof database === 'object' ? database as D1Database : null;
}

function clean(value: unknown, maxLength: number) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

/** The row with its secrets opened (ADR-040); a value that cannot be opened reads as not set. */
async function getAdsRow(database: D1Database) {
  const row = await readAdsRow(database);
  if (!row) return null;
  const opened = await openGoogleAdsOfflineSecrets(database, row);
  return {
    ...opened!,
    meta_capi_token: await openCredential(database, 'meta_capi_token', row.meta_capi_token),
    tiktok_access_token: await openCredential(database, 'tiktok_access_token', row.tiktok_access_token),
  };
}

async function readAdsRow(database: D1Database) {
  return await database.prepare(`
    SELECT meta_pixel_id, meta_capi_token,
      google_tag_manager_id, google_ads_conversion_id, google_ads_conversion_label,
      google_ads_customer_id, google_ads_offline_conversion_action_id, google_ads_login_customer_id,
      google_ads_offline_start_at, google_ads_developer_token, google_ads_client_id, google_ads_client_secret,
      google_ads_refresh_token, google_ads_api_mode, google_ads_cod_trigger,
      tiktok_pixel_id, tiktok_access_token, tiktok_test_event_code, tiktok_cod_trigger
    FROM stores
    ORDER BY id
    LIMIT 1
  `).first() as AdsRow | null;
}

/** The tenant's own saved values only (T-45): no env token is shown or used. */
function publicConfig(row: AdsRow) {
  const token = row.meta_capi_token ?? '';
  return {
    meta_pixel_id: row.meta_pixel_id ?? '',
    meta_capi_configured: Boolean(token),
    meta_capi_token_masked: maskSecretValue(token),
    google_tag_manager_id: row.google_tag_manager_id ?? '',
    google_ads_conversion_id: row.google_ads_conversion_id ?? '',
    google_ads_conversion_label: row.google_ads_conversion_label ?? '',
    // Secrets leave masked or as a flag only (AGENTS.md: never echo a credential).
    google_offline: {
      configured: readGoogleAdsOfflineConfig(row) !== null,
      customer_id: row.google_ads_customer_id ?? '',
      conversion_action_id: row.google_ads_offline_conversion_action_id ?? '',
      login_customer_id: row.google_ads_login_customer_id ?? '',
      start_at: row.google_ads_offline_start_at ?? '',
      developer_token_masked: maskSecretValue(row.google_ads_developer_token ?? ''),
      client_id_masked: maskSecretValue(row.google_ads_client_id ?? ''),
      client_secret_set: Boolean(row.google_ads_client_secret?.trim()),
      refresh_token_set: Boolean(row.google_ads_refresh_token?.trim()),
      api_mode: normalizeGoogleAdsApiMode(row.google_ads_api_mode),
      cod_trigger: normalizeGoogleAdsCodTrigger(row.google_ads_cod_trigger),
    },
    // ADR-040: the token leaves as a flag and a mask, never in full.
    tiktok: {
      pixel_id: row.tiktok_pixel_id ?? '',
      access_token_configured: Boolean(row.tiktok_access_token),
      access_token_masked: maskSecretValue(row.tiktok_access_token ?? ''),
      test_event_code: row.tiktok_test_event_code ?? '',
      cod_trigger: normalizeTikTokCodTrigger(row.tiktok_cod_trigger),
    },
  };
}

/**
 * One TikTok test event, carrying the seller's Test Event Code so it lands in
 * Events Manager → Test Events and never counts as a conversion.
 */
async function sendTikTokTestEvent(pixelId: string, token: string, testCode: string, request: Request) {
  return sendTikTokEvents(
    pixelId,
    token,
    [
      {
        event: 'ViewContent',
        event_time: Math.floor(Date.now() / 1000),
        event_id: `settings_test_${Date.now()}`,
        user: {
          ip: request.headers.get('cf-connecting-ip') || undefined,
          user_agent: request.headers.get('user-agent') || undefined,
        },
        properties: tikTokProperties({ value: 0 }),
        page: { url: new URL(request.url).origin },
      },
    ],
    testCode,
  );
}

export const GET: APIRoute = async ({ locals }) => {
  const database = getD1(locals);
  if (!database) return json({ success: false, error: 'Database konfigurasi belum tersedia.' }, 503);

  try {
    const row = await getAdsRow(database);
    if (!row) return json({ success: false, error: 'Store belum tersedia.' }, 404);
    return json({
      success: true,
      data: {
        ...publicConfig(row),
        // Surfaced so the operator is told the outage is recoverable rather
        // than having to know to ask. Zero on a healthy store.
        capi_recoverable_events: await countRecoverableEvents(database).catch(() => 0),
        tiktok_outbox: await readTikTokOutboxDepth(database),
        tiktok_recoverable_events: await countRecoverableTikTokEvents(database).catch(() => 0),
      },
    });
  } catch (error) {
    console.error('ads-config-get', error);
    return json({ success: false, error: 'Gagal mengambil konfigurasi iklan & tracking.' }, 500);
  }
};

export const PUT: APIRoute = async ({ request, locals }) => {
  const database = getD1(locals);
  if (!database) return json({ success: false, error: 'Database konfigurasi belum tersedia.' }, 503);

  const body = await request.json().catch(() => null) as AdsConfigPayload | null;
  if (!body) return json({ success: false, error: 'Payload tidak valid.' }, 400);

  try {
    const current = await getAdsRow(database);
    if (!current) return json({ success: false, error: 'Store belum tersedia.' }, 404);

    const submittedPixelId = clean(body.meta_pixel_id, 25);
    const submittedToken = clean(body.meta_capi_token, 4096);
    const testEventCode = clean(body.meta_test_event_code, 24).toUpperCase();
    const storedToken = submittedToken || current.meta_capi_token || '';

    if (body.action === 'save-tiktok' || body.action === 'test-tiktok' || body.action === 'requeue-tiktok') {
      return await handleTikTok(database, body, current, request);
    }

    if (body.action === 'test-google-offline') {
      // validateOnly on the Data Manager API: Google checks everything and records nothing.
      const config = readGoogleAdsOfflineConfig(current);
      if (!config) {
        return json({ success: false, error: 'Lengkapi dan simpan semua kolom wajib upload offline dulu.' }, 400);
      }
      const result = await testGoogleAdsOfflineConnection(config);
      return json({ success: result.ok, message: result.message, data: result.warnings ? { warnings: result.warnings } : undefined }, result.ok ? 200 : 400);
    }

    if (body.action === 'requeue-capi') {
      const result = await requeueMetaCapi({
        database,
        pixelId: submittedPixelId || current.meta_pixel_id || '',
        token: storedToken,
        context: metaRequestContext(request),
      });
      return json(
        result.success
          ? { success: true, message: result.message, data: result.data }
          : { success: false, error: result.message },
        result.success ? 200 : 400,
      );
    }

    if (body.action === 'test-capi') {
      const result = await sendMetaTestEvent({
        pixelId: submittedPixelId || current.meta_pixel_id || '',
        token: storedToken,
        testEventCode,
        context: metaRequestContext(request),
      });
      // A refused input answers `error`, Meta's verdict answers `message` (unchanged contract).
      return json(
        result.refused ? { success: false, error: result.message } : { success: result.success, message: result.message },
        result.success ? 200 : 400,
      );
    }

    let identityWarning: string | undefined;
    if (body.action === 'save-meta') {
      const refusal = submittedToken ? null : await loginPixelChangeRefusal(database, submittedPixelId);
      if (refusal) return json({ success: false, error: refusal }, 409);
      const pixelCheck = await checkMetaPixelForSave(submittedPixelId, current.meta_pixel_id, storedToken);
      if (!pixelCheck.ok) return json({ success: false, error: pixelCheck.error }, 400);
      identityWarning = pixelCheck.warning;
      // A token typed by hand ends a login connection (PR-53) and any "connect again" notice, in the same write.
      const written = submittedToken
        ? await database.prepare(`
            UPDATE stores
            SET meta_pixel_id = ?, meta_capi_token = ?, meta_connection_source = 'manual', meta_dataset_name = NULL,
                meta_connected_at = NULL, meta_token_expires_at = NULL, meta_auth_failed_at = NULL
            WHERE id = (SELECT id FROM stores ORDER BY id LIMIT 1)
          `).bind(submittedPixelId || null, await sealCredential(database, 'meta_capi_token', submittedToken)).run()
        : await savePixelOnly(database, submittedPixelId);
      if (!written.meta.changes) return json({ success: false, error: LOGIN_PIXEL_REFUSAL }, 409);
    } else if (body.action === 'save-google') {
      const googleTagManagerId = clean(body.google_tag_manager_id, 24).toUpperCase();
      const googleId = clean(body.google_ads_conversion_id, 24);
      const googleLabel = clean(body.google_ads_conversion_label, 100);
      if (Boolean(googleId) !== Boolean(googleLabel)) return json({ success: false, error: 'Conversion ID dan Label harus diisi berpasangan.' }, 400);
      if (googleTagManagerId && !GTM_ID_PATTERN.test(googleTagManagerId)) return json({ success: false, error: 'Google Tag Manager ID harus berformat GTM-XXXXXXX.' }, 400);
      if (googleId && !GOOGLE_ADS_CONVERSION_ID_PATTERN.test(googleId)) return json({ success: false, error: 'Google Ads Conversion ID harus berformat AW-XXXXXXXXX.' }, 400);
      if (googleLabel && !GOOGLE_ADS_CONVERSION_LABEL_PATTERN.test(googleLabel)) return json({ success: false, error: 'Google Ads Conversion Label tidak valid.' }, 400);
      await database.prepare(`
        UPDATE stores
        SET google_tag_manager_id = ?, google_ads_conversion_id = ?, google_ads_conversion_label = ?
        WHERE id = (SELECT id FROM stores ORDER BY id LIMIT 1)
      `).bind(googleTagManagerId || null, googleId || null, googleLabel || null).run();
    } else if (body.action === 'save-google-offline') {
      const offline = body.google_offline ?? {};
      const plan = planGoogleAdsOfflineSave(
        {
          clear: offline.clear,
          customerId: offline.customer_id,
          conversionActionId: offline.conversion_action_id,
          loginCustomerId: offline.login_customer_id,
          developerToken: offline.developer_token,
          clientId: offline.client_id,
          clientSecret: offline.client_secret,
          refreshToken: offline.refresh_token,
          apiMode: offline.api_mode,
          codTrigger: offline.cod_trigger,
        },
        current,
        new Date(),
      );
      if (!plan.ok) return json({ success: false, error: plan.error }, 400);
      // ADR-040: `current` was opened, so a kept secret is plaintext here; seal it all again.
      const sealedRow = await sealGoogleAdsOfflineSecrets(database, plan.row);
      const columns = Object.keys(sealedRow) as (keyof typeof sealedRow)[];
      await database.prepare(`
        UPDATE stores SET ${columns.map((column) => `${column} = ?`).join(', ')}
        WHERE id = (SELECT id FROM stores ORDER BY id LIMIT 1)
      `).bind(...columns.map((column) => sealedRow[column])).run();
    } else {
      return json({ success: false, error: 'Action tidak dikenal.' }, 400);
    }

    const updated = await getAdsRow(database);
    return json({
      success: true,
      message: identityWarning ?? 'Konfigurasi tracking berhasil disimpan.',
      data: updated ? publicConfig(updated) : undefined,
    });
  } catch (error) {
    if (error instanceof CredentialKeyUnavailableError) {
      return json({ success: false, error: CREDENTIAL_KEY_UNAVAILABLE_MESSAGE }, 503);
    }
    console.error('ads-config-put', error);
    return json({ success: false, error: 'Gagal memperbarui konfigurasi iklan & tracking.' }, 500);
  }
};

type CurrentAdsRow = NonNullable<Awaited<ReturnType<typeof getAdsRow>>>;

/** `/admin/ads/tiktok` (tracking chapter 11 §2.5). Every refusal names the field to fix. */
async function handleTikTok(database: D1Database, body: AdsConfigPayload, current: CurrentAdsRow, request: Request) {
  const submittedPixelId = clean(body.tiktok_pixel_id, 32).toUpperCase();
  const submittedToken = clean(body.tiktok_access_token, 4096);
  const submittedTestCode = clean(body.tiktok_test_event_code, 40);
  const pixelId = submittedPixelId || current.tiktok_pixel_id || '';
  const token = submittedToken || current.tiktok_access_token || '';
  const testCode = submittedTestCode || current.tiktok_test_event_code || '';

  if (body.action === 'test-tiktok' || body.action === 'requeue-tiktok') {
    if (!TIKTOK_PIXEL_ID_PATTERN.test(pixelId) || !token) {
      return json({ success: false, error: 'Simpan TikTok Pixel ID dan Access Token yang valid dulu.' }, 400);
    }
    // A test always carries the Test Event Code, so it never becomes a
    // billable conversion; the requeue proves the token with the same test.
    if (!TIKTOK_TEST_CODE_PATTERN.test(testCode)) {
      return json({ success: false, error: 'Isi Test Event Code dari TikTok Events Manager (contoh: TEST12345).' }, 400);
    }
    const result = await sendTikTokTestEvent(pixelId, token, testCode, request);
    const accepted = result.httpStatus >= 200 && result.httpStatus < 300 && result.code === 0;
    if (!accepted) {
      return json({ success: false, error: `TikTok menolak test event (${describeTikTokResult(result)}).` }, 400);
    }
    if (body.action === 'test-tiktok') {
      return json({ success: true, message: 'Test event diterima TikTok. Cek Events Manager → Test Events.' });
    }
    const requeued = await requeueRecoverableTikTokEvents(database);
    const delivered = requeued ? await drainTikTokOutbox(database, { pixelId, accessToken: token }) : 0;
    return json({
      success: true,
      message: requeued
        ? `${requeued} event dikirim ulang, ${delivered} sudah diterima TikTok. Sisanya menunggu antrean.`
        : 'Tidak ada event gagal yang bisa dikirim ulang.',
      data: { requeued, delivered },
    });
  }

  if (body.tiktok_clear === true) {
    await database.prepare(`
      UPDATE stores
      SET tiktok_pixel_id = NULL, tiktok_access_token = NULL, tiktok_test_event_code = NULL
      WHERE id = (SELECT id FROM stores ORDER BY id LIMIT 1)
    `).run();
  } else {
    if (submittedPixelId && !TIKTOK_PIXEL_ID_PATTERN.test(submittedPixelId)) {
      return json({ success: false, error: 'TikTok Pixel ID hanya berisi huruf kapital dan angka, 10–32 karakter.' }, 400);
    }
    if (submittedTestCode && !TIKTOK_TEST_CODE_PATTERN.test(submittedTestCode)) {
      return json({ success: false, error: 'Test Event Code harus diawali TEST (contoh: TEST12345).' }, 400);
    }
    const trigger = clean(body.tiktok_cod_trigger, 20);
    if (trigger && !(TIKTOK_COD_TRIGGERS as readonly string[]).includes(trigger)) {
      return json({ success: false, error: 'Pilihan waktu konversi COD tidak dikenal.' }, 400);
    }
    // A blank token keeps the sealed one (ADR-040); a new one is sealed here.
    await database.prepare(`
      UPDATE stores
      SET tiktok_pixel_id = ?,
          tiktok_access_token = CASE WHEN ? = '' THEN tiktok_access_token ELSE ? END,
          tiktok_test_event_code = ?,
          tiktok_cod_trigger = ?
      WHERE id = (SELECT id FROM stores ORDER BY id LIMIT 1)
    `).bind(
      submittedPixelId || null,
      submittedToken,
      submittedToken && await sealCredential(database, 'tiktok_access_token', submittedToken),
      submittedTestCode || null,
      normalizeTikTokCodTrigger(trigger || current.tiktok_cod_trigger),
    ).run();
  }
  const updated = await getAdsRow(database);
  return json({
    success: true,
    message: 'Konfigurasi TikTok berhasil disimpan.',
    data: updated ? publicConfig(updated) : undefined,
  });
}
