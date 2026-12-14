import assert from "node:assert/strict";
import test from "node:test";
import { isCommonPassword } from "./common-passwords.ts";

test("passwords that clear the length floor but top breach lists are refused", () => {
  for (const password of [
    "password123", "Password123!", "P@ssw0rd2026", "passw0rd!!", "1234567890", "0987654321", "12345678910",
    "qwerty12345", "qwertyuiop", "Qwertyuiop1", "asdfghjkl;", "1qaz2wsx3edc", "aaaaaaaaaa", "1111111111",
    "123123123123", "abcdefghij", "admin123456", "bismillah123", "Indonesia2026", "sayangsayang", "iloveyou12",
    "katasandi123", "rahasia1234", "welcome2026!", "qwerty2026!!",
  ]) {
    assert.equal(isCommonPassword(password), true, password);
  }
});

test("ordinary strong passwords pass, including ones that merely contain a common word", () => {
  for (const password of [
    "kopi-susu-gula-aren", "Herbal Nusantara 88", "tokoherbal-jkt-2026", "passwordku2026kuat", "MerahPutih#Cilegon7",
    "dev-local-password-123", "password-baru-aman-1", "kucing oranye lompat", "8jT!q2zR#mW4", "bismillahlarisberkah",
  ]) {
    assert.equal(isCommonPassword(password), false, password);
  }
});

test("every place a password is set refuses a common one with the same message", async () => {
  const { COMMON_PASSWORD_MESSAGE } = await import("./common-passwords.ts");
  const { validateNewAdminPassword } = await import("./admin-credentials.ts");
  const { validatePlatformPassword } = await import("../platform/admin/password.ts");
  // Profile change, staff password, owner reset and the install's owner credential share this rule.
  assert.equal(validateNewAdminPassword("Password123!", "owner@toko.example"), COMMON_PASSWORD_MESSAGE);
  assert.equal(validateNewAdminPassword("kopi-susu-gula-aren", "owner@toko.example"), "");
  // Platform operators (reset and change), whose floor is longer.
  assert.equal(validatePlatformPassword("qwertyuiop1234", "ops@adsbook.id"), COMMON_PASSWORD_MESSAGE);
  assert.equal(validatePlatformPassword("kopi-susu-gula-aren-88", "ops@adsbook.id"), null);
});
