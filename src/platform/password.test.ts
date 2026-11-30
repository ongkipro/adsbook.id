// Security & behavioral tests for platform operator password management:
// 1. Authenticated self-service change (`changeOwnPlatformPassword`)
// 2. Public forgotten-password reset (`requestPlatformPasswordReset` + `completePlatformPasswordReset`)
//    requiring BOTH an 8-digit domain-separated email code AND a fresh 6-digit TOTP code.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";

import { hashAdminPassword } from "../lib/admin-credentials.ts";
import { verifyPasswordHash } from "../lib/auth.ts";
import type { SellerEmailMessage } from "./seller-email.ts";
import { createSqliteD1 } from "./testing/sqlite-d1.ts";
import type { PlatformUser } from "./admin/session.ts";
import { newTotpSecret, totpCode } from "./admin/totp.ts";

const dir = new URL("./migrations/", import.meta.url);
const CHAIN = readdirSync(dir)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => ({ name, sql: readFileSync(new URL(name, dir), "utf8") }));

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./bundled-migrations.ts" && /src\/platform\//.test(context.parentURL ?? "")) return { url: "stub:platform-chain-pw", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:platform-chain-pw") return { format: "module", source: `export const PLATFORM_MIGRATIONS = ${JSON.stringify(CHAIN)};`, shortCircuit: true };
    return nextLoad(url, context);
  },
});
void hooks;

const { ensureControlPlane } = await import("./control-plane.ts");
const { challengeHash, codeDigest, emailDigest, insertChallenge, markChallengeSent, newChallengeId, verificationKey } = await import("./signup-verification.ts");
const { changeOwnPlatformPassword, completePlatformPasswordReset, requestPlatformPasswordReset } = await import("./admin/password.ts");
const { platformLogin } = await import("./admin/session.ts");

const SECRET = "p".repeat(64);
const BASE_TIME = Date.now();

async function setup() {
  const db = createSqliteD1();
  await ensureControlPlane(db, CHAIN);
  const totpSecret = newTotpSecret();
  const initialPassword = "initial-owner-password-1";
  const hash = await hashAdminPassword(initialPassword);
  db.sqlite
    .prepare("INSERT INTO platform_users (id, email, password_hash, totp_secret, role, created_at) VALUES (?, ?, ?, ?, 'platform_owner', ?)")
    .run("pu_owner1", "owner@ops.test", hash, totpSecret, new Date(BASE_TIME - 86_400_000).toISOString());
  db.sqlite
    .prepare("INSERT INTO platform_sessions (id, user_id, expires_at, created_at) VALUES ('sess_1', 'pu_owner1', ?, ?)")
    .run(new Date(BASE_TIME + 3_600_000).toISOString(), new Date(BASE_TIME - 60_000).toISOString());
  const user: PlatformUser = { id: "pu_owner1", email: "owner@ops.test", role: "platform_owner" };
  const env: Record<string, unknown> = { PLATFORM_DB: db, PLATFORM_AUTH_SECRET: SECRET };
  return { db, env, user, totpSecret, initialPassword };
}

test("changeOwnPlatformPassword: requires current password + fresh TOTP, keeps TOTP, revokes sessions, rejects replay", async () => {
  const { db, env, user, totpSecret, initialPassword } = await setup();
  const now = new Date(BASE_TIME);
  const step = Math.floor(BASE_TIME / 30_000);
  const code = await totpCode(totpSecret, step);

  // Refuses wrong current password, wrong TOTP, short / identical password.
  assert.equal((await changeOwnPlatformPassword(db, user, { current: "wrong-password-1", password: "brand-new-password-1", totp: code }, now)).ok, false);
  assert.equal((await changeOwnPlatformPassword(db, user, { current: initialPassword, password: "brand-new-password-1", totp: "000000" }, now)).ok, false);
  assert.equal((await changeOwnPlatformPassword(db, user, { current: initialPassword, password: "short", totp: code }, now)).ok, false);
  assert.equal((await changeOwnPlatformPassword(db, user, { current: initialPassword, password: initialPassword, totp: code }, now)).ok, false);
  assert.equal((await changeOwnPlatformPassword(db, user, { current: initialPassword, password: "owner@ops.test", totp: code }, now)).ok, false);

  // Valid change succeeds, keeps totp_secret, closes sessions, and audits without secrets.
  const ok = await changeOwnPlatformPassword(db, user, { current: initialPassword, password: "brand-new-password-1", totp: code }, now);
  assert.equal(ok.ok, true);
  const row = db.sqlite.prepare("SELECT password_hash, totp_secret, totp_last_step FROM platform_users WHERE id = 'pu_owner1'").get() as {
    password_hash: string;
    totp_secret: string;
    totp_last_step: number;
  };
  assert.equal(row.totp_secret, totpSecret, "existing TOTP enrollment is preserved");
  assert.equal(row.totp_last_step, step, "TOTP step claimed atomically");
  assert.equal(await verifyPasswordHash("brand-new-password-1", row.password_hash), true);
  assert.equal(await verifyPasswordHash(initialPassword, row.password_hash), false);

  const session = db.sqlite.prepare("SELECT revoked_at FROM platform_sessions WHERE id = 'sess_1'").get() as { revoked_at: string | null };
  assert.equal(session.revoked_at, now.toISOString(), "open session revoked");

  const audit = db.sqlite.prepare("SELECT kind, actor, detail_json FROM tenant_events WHERE tenant_id = '_platform'").all() as Array<{
    kind: string;
    actor: string;
    detail_json: string;
  }>;
  assert.deepEqual(audit.map((a) => a.kind), ["platform_password_changed"]);
  assert.ok(!audit[0].detail_json.includes("brand-new-password-1") && !audit[0].detail_json.includes(totpSecret));

  // Replaying the exact same TOTP step is refused.
  const replay = await changeOwnPlatformPassword(db, user, { current: "brand-new-password-1", password: "another-new-password-2", totp: code }, now);
  assert.equal(replay.ok, false);

  // Next TOTP step signs in with the new password; old password fails.
  const nextNow = new Date(BASE_TIME + 30_000);
  const nextCode = await totpCode(totpSecret, step + 1);
  assert.equal((await platformLogin(env, { email: user.email, password: initialPassword, totp: nextCode }, "203.0.113.1", nextNow)).ok, false);
  assert.equal((await platformLogin(env, { email: user.email, password: "brand-new-password-1", totp: nextCode }, "203.0.113.1", nextNow)).ok, true);
});

test("forgotten-password reset: non-enumerating, requires BOTH email code AND fresh TOTP, blocks cross-purpose & replay", async () => {
  const { db, env, user, totpSecret, initialPassword } = await setup();
  let clock = BASE_TIME;
  const mails: SellerEmailMessage[] = [];
  const deps = {
    now: () => new Date(clock),
    verifyTurnstile: async () => true,
    emailTransport: async (message: SellerEmailMessage) => {
      mails.push(message);
      return { messageId: `m_${mails.length}` };
    },
  };

  // Unknown email gets the exact same 200 challenge shape, but sends no mail and writes no challenge.
  const unknown = await requestPlatformPasswordReset(env, { email: "nobody@ops.test", turnstileToken: "ok" }, "198.51.100.1", deps);
  assert.equal(unknown.status, 200);
  assert.equal(mails.length, 0);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM signup_email_challenges").get()?.n, 0);

  // Real platform owner gets an 8-digit code email.
  const requested = await requestPlatformPasswordReset(env, { email: "Owner@Ops.Test", turnstileToken: "ok" }, "198.51.100.2", deps);
  assert.equal(requested.status, 200);
  if (requested.status !== 200) return;
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, "owner@ops.test");
  const emailCode = mails[0].text.match(/\b\d{8}\b/)?.[0] ?? "";
  assert.match(emailCode, /^\d{8}$/);

  const step = Math.floor(clock / 30_000);
  const goodTotp = await totpCode(totpSecret, step);

  // Cross-purpose isolation: a seller 'reset' challenge cannot complete platform reset.
  const sellerResetKey = (await verificationKey(env, "reset"))!;
  const sellerChallengeId = newChallengeId();
  const sellerIdHash = await challengeHash(sellerChallengeId);
  const sellerEmailDig = await emailDigest(sellerResetKey, "owner@ops.test");
  await insertChallenge(db, {
    idHash: sellerIdHash,
    emailDigest: sellerEmailDig,
    codeDigest: await codeDigest(sellerResetKey, sellerChallengeId, "owner@ops.test", "12345678"),
    now: clock,
  }).run();
  await db.batch(markChallengeSent(db, sellerIdHash, sellerEmailDig));
  const crossPurpose = await completePlatformPasswordReset(
    env,
    { email: "owner@ops.test", challengeId: sellerChallengeId, emailCode: "12345678", totp: goodTotp, password: "reset-new-password-1", turnstileToken: "ok" },
    "198.51.100.2",
    deps,
  );
  assert.equal(crossPurpose.status, 400, "seller reset code must never reset a platform operator");

  // MFA invariant: valid email code + wrong TOTP is refused (and does not change password).
  const badTotp = await completePlatformPasswordReset(
    env,
    { email: "owner@ops.test", challengeId: requested.challengeId, emailCode, totp: "000000", password: "reset-new-password-1", turnstileToken: "ok" },
    "198.51.100.2",
    deps,
  );
  assert.equal(badTotp.status, 400);

  // Valid TOTP + wrong email code is refused.
  const badEmailCode = await completePlatformPasswordReset(
    env,
    { email: "owner@ops.test", challengeId: requested.challengeId, emailCode: "99999999", totp: goodTotp, password: "reset-new-password-1", turnstileToken: "ok" },
    "198.51.100.2",
    deps,
  );
  assert.equal(badEmailCode.status, 400);

  // Both valid email code AND fresh TOTP succeed atomically, revoking open sessions.
  const done = await completePlatformPasswordReset(
    env,
    { email: "owner@ops.test", challengeId: requested.challengeId, emailCode, totp: goodTotp, password: "reset-new-password-1", turnstileToken: "ok" },
    "198.51.100.2",
    deps,
  );
  assert.equal(done.status, 200);

  const row = db.sqlite.prepare("SELECT password_hash, totp_secret, totp_last_step FROM platform_users WHERE id = 'pu_owner1'").get() as {
    password_hash: string;
    totp_secret: string;
    totp_last_step: number;
  };
  assert.equal(row.totp_secret, totpSecret);
  assert.equal(row.totp_last_step, step);
  assert.equal(await verifyPasswordHash("reset-new-password-1", row.password_hash), true);
  assert.equal(await verifyPasswordHash(initialPassword, row.password_hash), false);

  const session = db.sqlite.prepare("SELECT revoked_at FROM platform_sessions WHERE id = 'sess_1'").get() as { revoked_at: string | null };
  assert.equal(session.revoked_at, new Date(clock).toISOString());

  // Replaying the consumed email challenge with a newer TOTP step is refused.
  clock += 30_000;
  const nextTotp = await totpCode(totpSecret, step + 1);
  const replay = await completePlatformPasswordReset(
    env,
    { email: "owner@ops.test", challengeId: requested.challengeId, emailCode, totp: nextTotp, password: "reset-new-password-2", turnstileToken: "ok" },
    "198.51.100.2",
    deps,
  );
  assert.equal(replay.status, 400, "consumed email challenge cannot be replayed");

  // Platform login works with the new password and next TOTP step.
  const loggedIn = await platformLogin(env, { email: user.email, password: "reset-new-password-1", totp: nextTotp }, "198.51.100.2", new Date(clock));
  assert.equal(loggedIn.ok, true);
});
