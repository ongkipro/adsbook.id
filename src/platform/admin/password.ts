/**
 * Platform operator password management:
 *
 * 1. Authenticated self-service change (`changeOwnPlatformPassword`,
 *    `/platform/account` → `POST /api/platform/account/password`): requires the
 *    current password, a fresh 6-digit TOTP code (keeping existing enrollment),
 *    and a new 12–128 char password. Revokes all active sessions atomically.
 *
 * 2. Public forgotten-password reset (`requestPlatformPasswordReset` +
 *    `completePlatformPasswordReset`, `/platform/reset-password` →
 *    `POST /api/platform/reset-password`): requires BOTH an 8-digit email code
 *    mailed to the enrolled `platform_users.email` (under the domain-separated
 *    `platform_reset` HKDF purpose in `signup_email_challenges`) AND a fresh
 *    6-digit TOTP code. MFA is never weakened: email alone cannot reset a
 *    platform operator password. Losing TOTP remains owner-assisted / CLI
 *    break-glass (PLATFORM-RUNBOOK §10.4).
 */
import { EMAIL_USERNAME_PATTERN, hashAdminPassword } from "../../lib/admin-credentials.ts";
import { COMMON_PASSWORD_MESSAGE, isCommonPassword } from "../../lib/common-passwords.ts";
import { verifyPasswordHash } from "../../lib/auth.ts";
import { checkRateLimit } from "../../lib/rate-limit.ts";
import { ensureControlPlane } from "../control-plane.ts";
import { emailTransportFromEnv, type EmailTransport } from "../seller-email.ts";
import { verifyTurnstile } from "../signup.ts";
import {
  challengeClaim,
  challengeHash,
  codeDigest,
  emailDigest,
  insertChallenge,
  isChallengeId,
  isEmailCode,
  markChallengeSent,
  newChallengeId,
  newEmailCode,
  platformResetCodeMessage,
  sendSignupCode,
  verificationKey,
  voidChallenge,
} from "../signup-verification.ts";
import type { PlatformUser } from "./session.ts";
import { PLATFORM_EVENTS_TENANT } from "./team.ts";
import { verifyTotp } from "./totp.ts";

export const PLATFORM_PASSWORD_MIN = 12;
export const PLATFORM_PASSWORD_MAX = 128;
export const PLATFORM_PASSWORD_CHANGE_LIMIT = 10;
export const PLATFORM_RESET_REQUESTS_PER_IP_PER_HOUR = 10;
export const PLATFORM_RESET_SUBMITS_PER_IP_PER_HOUR = 20;

const FIFTEEN_MIN_MS = 15 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DUMMY_HASH = "pbkdf2-sha256$100000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

export type PasswordChangeResult =
  | { ok: true; message: string }
  | { ok: false; status: 400 | 401 | 422 | 429 | 503; error: string };

export type PlatformResetDeps = {
  now?: () => Date;
  verifyTurnstile?: (token: unknown, ip: string) => Promise<boolean>;
  emailTransport?: EmailTransport | null;
};

export type PlatformResetRequestResult =
  | { status: 200; challengeId: string }
  | { status: 400 | 429 | 503; error: string; errors?: Record<string, string> };

export type PlatformResetCompleteResult =
  | { status: 200; message: string }
  | { status: 400 | 422 | 429 | 503; error: string; errors?: Record<string, string> };

const UNAVAILABLE = { status: 503 as const, error: "Reset password belum tersedia. Coba lagi beberapa saat lagi." };
const TURNSTILE_FAILED = {
  status: 400 as const,
  error: "Verifikasi keamanan gagal. Muat ulang halaman lalu coba lagi.",
  errors: { turnstile: "Verifikasi gagal." },
};
const BAD_EMAIL = { status: 400 as const, error: "Periksa kembali isian formulir.", errors: { email: "Masukkan email yang valid." } };
const RESET_REFUSED = "Email, kode verifikasi email, atau kode autentikator salah atau sudah kedaluwarsa.";

const normalizeEmail = (value: unknown) => (typeof value === "string" ? value.trim().toLowerCase() : "");

export function validatePlatformPassword(password: unknown, email: string, current?: string): string | null {
  if (typeof password !== "string" || password.length < PLATFORM_PASSWORD_MIN || password.length > PLATFORM_PASSWORD_MAX) {
    return `Password baru harus ${PLATFORM_PASSWORD_MIN}–${PLATFORM_PASSWORD_MAX} karakter.`;
  }
  if (email && password.trim().toLowerCase() === email.trim().toLowerCase()) {
    return "Password baru tidak boleh sama dengan email.";
  }
  if (isCommonPassword(password)) return COMMON_PASSWORD_MESSAGE;
  if (current !== undefined && password === current) {
    return "Password baru harus berbeda dari password sekarang.";
  }
  return null;
}

/**
 * Authenticated operator changes their own password while keeping their TOTP
 * secret. Atomically claims a fresh TOTP step, updates `password_hash`, closes
 * all sessions for this user, and writes an audit row.
 */
export async function changeOwnPlatformPassword(
  platformDb: D1Database | undefined,
  user: PlatformUser,
  input: { current?: unknown; password?: unknown; totp?: unknown },
  now = new Date(),
): Promise<PasswordChangeResult> {
  if (!platformDb?.prepare) return { ok: false, status: 503, error: "Layanan belum tersedia." };
  await ensureControlPlane(platformDb);

  const limit = await checkRateLimit(platformDb, `platform-pw-change:${user.id}`, PLATFORM_PASSWORD_CHANGE_LIMIT, FIFTEEN_MIN_MS, true, "closed");
  if (!limit.allowed) return { ok: false, status: 429, error: "Terlalu banyak percobaan. Coba lagi nanti." };

  const current = typeof input.current === "string" ? input.current : "";
  const next = typeof input.password === "string" ? input.password : "";
  const totp = typeof input.totp === "string" ? input.totp.trim() : "";
  if (!current || !/^\d{6}$/.test(totp)) {
    return { ok: false, status: 400, error: "Password sekarang dan kode autentikator 6 digit wajib diisi." };
  }
  const passwordError = validatePlatformPassword(next, user.email, current);
  if (passwordError) return { ok: false, status: 422, error: passwordError };

  const row = await platformDb
    .prepare("SELECT id, email, password_hash, totp_secret FROM platform_users WHERE id = ? AND disabled_at IS NULL")
    .bind(user.id)
    .first<{ id: string; email: string; password_hash: string; totp_secret: string | null }>();

  const [passwordOk, totpStep] = await Promise.all([
    verifyPasswordHash(current, row?.password_hash ?? DUMMY_HASH),
    verifyTotp(row?.totp_secret ?? "AAAAAAAAAAAAAAAA", totp, now.getTime()),
  ]);
  if (!row || !row.totp_secret || !passwordOk || totpStep === null) {
    return { ok: false, status: 401, error: "Password sekarang atau kode autentikator salah." };
  }

  const newHash = await hashAdminPassword(next);
  const at = now.toISOString();
  const detail = JSON.stringify({ user: row.id, email: row.email, totp_kept: true });
  const [updated] = await platformDb.batch([
    platformDb
      .prepare(
        `UPDATE platform_users SET password_hash = ?, totp_last_step = ?
         WHERE id = ? AND disabled_at IS NULL AND (totp_last_step IS NULL OR totp_last_step < ?)`,
      )
      .bind(newHash, totpStep, row.id, totpStep),
    platformDb
      .prepare(
        `UPDATE platform_sessions SET revoked_at = ?
         WHERE user_id = ? AND revoked_at IS NULL
           AND EXISTS (SELECT 1 FROM platform_users WHERE id = ? AND totp_last_step = ?)`,
      )
      .bind(at, row.id, row.id, totpStep),
    platformDb
      .prepare(
        `INSERT INTO tenant_events (tenant_id, kind, actor, at, detail_json)
         SELECT ?, 'platform_password_changed', ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM platform_users WHERE id = ? AND totp_last_step = ?)`,
      )
      .bind(PLATFORM_EVENTS_TENANT, `platform:${row.id}`, at, detail, row.id, totpStep),
  ]);

  if (Number(updated.meta?.changes ?? 0) !== 1) {
    return { ok: false, status: 401, error: "Kode autentikator sudah dipakai. Tunggu kode 6 digit berikutnya lalu coba lagi." };
  }
  return { ok: true, message: "Password diperbarui. Silakan masuk lagi dengan password baru." };
}

/**
 * Step 1 of forgotten-password reset on `/platform/reset-password`.
 * Non-enumerating: always returns `{ status: 200, challengeId }` after
 * Turnstile + rate-limit checks; only stores a challenge and sends an 8-digit
 * email when an active, MFA-enrolled platform user exists for that address.
 */
export async function requestPlatformPasswordReset(
  env: Record<string, unknown>,
  input: { email?: unknown; turnstileToken?: unknown },
  ip: string,
  deps: PlatformResetDeps = {},
): Promise<PlatformResetRequestResult> {
  const platformDb = env.PLATFORM_DB as D1Database | undefined;
  const key = await verificationKey(env, "platform_reset");
  const transport = deps.emailTransport === undefined ? emailTransportFromEnv(env) : deps.emailTransport;
  if (!platformDb?.prepare || !key || !transport) return UNAVAILABLE;

  const now = (deps.now ?? (() => new Date()))();
  await ensureControlPlane(platformDb);

  const email = normalizeEmail(input.email);
  if (email.length > 254 || !EMAIL_USERNAME_PATTERN.test(email)) return BAD_EMAIL;

  const limit = await checkRateLimit(platformDb, `platform-reset-request:${ip}`, PLATFORM_RESET_REQUESTS_PER_IP_PER_HOUR, HOUR_MS, true, "closed");
  if (!limit.allowed) return { status: 429, error: "Terlalu banyak permintaan dari jaringan ini. Coba lagi nanti." };

  const human = await (deps.verifyTurnstile ?? ((token, address) => verifyTurnstile(env, token, address)))(input.turnstileToken, ip);
  if (!human) return TURNSTILE_FAILED;

  const challengeId = newChallengeId();
  const neutral = { status: 200 as const, challengeId };

  const target = await platformDb
    .prepare("SELECT id, email FROM platform_users WHERE lower(trim(email)) = ? AND disabled_at IS NULL AND totp_secret IS NOT NULL LIMIT 1")
    .bind(email)
    .first<{ id: string; email: string }>();
  if (!target) return neutral;

  const code = newEmailCode();
  const idHash = await challengeHash(challengeId);
  const addressDigest = await emailDigest(key, email);
  try {
    const inserted = await insertChallenge(platformDb, {
      idHash,
      emailDigest: addressDigest,
      codeDigest: await codeDigest(key, challengeId, email, code),
      now: now.getTime(),
    }).run();
    if (Number(inserted.meta?.changes ?? 0) !== 1) return neutral;
  } catch (error) {
    console.error("platform-reset-code-store-failed", { error: error instanceof Error ? error.name : "unknown" });
    return UNAVAILABLE;
  }

  if (!(await sendSignupCode(transport, platformResetCodeMessage(target.email, code)))) {
    console.error("platform-reset-code-not-sent", { user: target.id });
    await voidChallenge(platformDb, idHash).run().catch(() => undefined);
    return UNAVAILABLE;
  }

  try {
    await platformDb.batch([
      ...markChallengeSent(platformDb, idHash, addressDigest),
      platformDb
        .prepare("INSERT INTO tenant_events (tenant_id, kind, actor, at, detail_json) VALUES (?, 'platform_reset_code_sent', 'platform:self-service', ?, ?)")
        .bind(PLATFORM_EVENTS_TENANT, now.toISOString(), JSON.stringify({ user: target.id, email: target.email })),
    ]);
  } catch (error) {
    console.error("platform-reset-code-mark-failed", { user: target.id, error: error instanceof Error ? error.name : "unknown" });
    return UNAVAILABLE;
  }

  return neutral;
}

/**
 * Step 2 of forgotten-password reset on `/platform/reset-password`.
 * Requires BOTH a valid single-use 8-digit email code (domain-separated
 * `platform_reset` purpose) AND a fresh 6-digit TOTP code. Atomically updates
 * `password_hash`, claims `totp_last_step`, revokes all active sessions, and
 * writes an audit row.
 */
export async function completePlatformPasswordReset(
  env: Record<string, unknown>,
  input: { email?: unknown; challengeId?: unknown; emailCode?: unknown; totp?: unknown; password?: unknown; turnstileToken?: unknown },
  ip: string,
  deps: PlatformResetDeps = {},
): Promise<PlatformResetCompleteResult> {
  const platformDb = env.PLATFORM_DB as D1Database | undefined;
  const key = await verificationKey(env, "platform_reset");
  if (!platformDb?.prepare || !key) return UNAVAILABLE;

  const now = (deps.now ?? (() => new Date()))();
  await ensureControlPlane(platformDb);

  const email = normalizeEmail(input.email);
  if (email.length > 254 || !EMAIL_USERNAME_PATTERN.test(email)) return BAD_EMAIL;

  const password = typeof input.password === "string" ? input.password : "";
  const passwordError = validatePlatformPassword(password, email);
  if (passwordError) return { status: 422, error: passwordError, errors: { password: passwordError } };

  const totp = typeof input.totp === "string" ? input.totp.trim() : "";
  if (!/^\d{6}$/.test(totp)) {
    return { status: 400, error: "Masukkan kode autentikator 6 digit.", errors: { totp: "Kode autentikator terdiri dari 6 angka." } };
  }

  const limit = await checkRateLimit(platformDb, `platform-reset-submit:${ip}`, PLATFORM_RESET_SUBMITS_PER_IP_PER_HOUR, HOUR_MS, true, "closed");
  if (!limit.allowed) return { status: 429, error: "Terlalu banyak percobaan dari jaringan ini. Coba lagi nanti." };

  const human = await (deps.verifyTurnstile ?? ((token, address) => verifyTurnstile(env, token, address)))(input.turnstileToken, ip);
  if (!human) return TURNSTILE_FAILED;

  const challengeId = typeof input.challengeId === "string" ? input.challengeId : "";
  const emailCode = typeof input.emailCode === "string" ? input.emailCode.trim() : "";
  if (!isChallengeId(challengeId) || !isEmailCode(emailCode)) {
    return { status: 400, error: RESET_REFUSED, errors: { emailCode: RESET_REFUSED } };
  }

  const row = await platformDb
    .prepare("SELECT id, email, totp_secret, totp_last_step FROM platform_users WHERE lower(trim(email)) = ? AND disabled_at IS NULL AND totp_secret IS NOT NULL LIMIT 1")
    .bind(email)
    .first<{ id: string; email: string; totp_secret: string; totp_last_step: number | null }>();

  const totpStep = await verifyTotp(row?.totp_secret ?? "AAAAAAAAAAAAAAAA", totp, now.getTime());
  if (!row || totpStep === null) {
    // Still spend one attempt on the challenge if it exists, without consuming on wrong TOTP.
    const idHash = await challengeHash(challengeId);
    const addrDigest = await emailDigest(key, email);
    await platformDb
      .prepare(
        `UPDATE signup_email_challenges
         SET attempts = attempts + 1,
             state = CASE WHEN attempts + 1 >= 5 THEN 'exhausted' ELSE state END
         WHERE challenge_id_hash = ? AND email_digest = ? AND state = 'sent' AND expires_at > ? AND attempts < 5`,
      )
      .bind(idHash, addrDigest, now.getTime())
      .run()
      .catch(() => undefined);
    return { status: 400, error: RESET_REFUSED };
  }
  if (row.totp_last_step !== null && totpStep <= Number(row.totp_last_step)) {
    return { status: 400, error: "Kode autentikator sudah dipakai. Tunggu kode 6 digit berikutnya lalu coba lagi.", errors: { totp: "Tunggu kode 6 digit berikutnya." } };
  }

  const newHash = await hashAdminPassword(password);
  const claim = await challengeClaim(platformDb, key, { challengeId, email, code: emailCode, now: now.getTime() });
  const at = now.toISOString();
  const detail = JSON.stringify({ user: row.id, email: row.email, via: "email+totp", totp_kept: true });

  const [, updated] = await platformDb.batch([
    claim.consume,
    platformDb
      .prepare(
        `UPDATE platform_users SET password_hash = ?, totp_last_step = ?
         WHERE id = ? AND disabled_at IS NULL
           AND (totp_last_step IS NULL OR totp_last_step < ?)
           AND ${claim.guard}`,
      )
      .bind(newHash, totpStep, row.id, totpStep, ...claim.guardBinds),
    platformDb
      .prepare(
        `UPDATE platform_sessions SET revoked_at = ?
         WHERE user_id = ? AND revoked_at IS NULL
           AND EXISTS (SELECT 1 FROM platform_users WHERE id = ? AND totp_last_step = ?)
           AND ${claim.guard}`,
      )
      .bind(at, row.id, row.id, totpStep, ...claim.guardBinds),
    platformDb
      .prepare(
        `INSERT INTO tenant_events (tenant_id, kind, actor, at, detail_json)
         SELECT ?, 'platform_password_reset', 'platform:self-service', ?, ?
         WHERE EXISTS (SELECT 1 FROM platform_users WHERE id = ? AND totp_last_step = ?)
           AND ${claim.guard}`,
      )
      .bind(PLATFORM_EVENTS_TENANT, at, detail, row.id, totpStep, ...claim.guardBinds),
  ]);

  if (Number(updated.meta?.changes ?? 0) !== 1) {
    return { status: 400, error: RESET_REFUSED };
  }

  return { status: 200, message: "Password baru tersimpan. Silakan masuk dengan password baru dan kode autentikator berikutnya." };
}
