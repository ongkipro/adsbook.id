/**
 * Refuses a new password that is long enough but still among the first an
 * attacker tries (review 2026-12-10). Length alone (10+ characters) accepted
 * `password123`, `1234567890` and `qwerty12345`. No dependency and no list of
 * thousands: the passwords that pass a 10-character floor and still top breach
 * lists are a common word or a keyboard/number run, padded with digits or
 * symbols, and those shapes are what this checks. Shared by every place a
 * password is set (signup, profile, staff, owner reset, platform operators)
 * and by the signup form in the browser, so both say the same thing.
 *
 * lazy: shape rules plus a short word list, not a breach corpus. Upgrade path:
 * a k-anonymity range lookup (Have I Been Pwned) at the server, if a real
 * breach list is ever wanted.
 */
export const COMMON_PASSWORD_MESSAGE = "Password ini terlalu umum dan mudah ditebak. Pakai gabungan kata yang tidak biasa.";

/** Words people pad to reach the length floor (English breach lists and Indonesian favourites). */
const COMMON_WORDS = new Set([
  "password", "passw0rd", "pass", "qwerty", "admin", "administrator", "iloveyou", "welcome", "letmein",
  "login", "master", "dragon", "sunshine", "princess", "football", "monkey", "shadow", "superman",
  "abc", "test", "user", "secret", "changeme", "default",
  "bismillah", "sayang", "sayangku", "indonesia", "rahasia", "katasandi", "sandi", "toko", "tokoku",
  "jakarta", "cinta", "cintaku", "kucing", "anjing", "garuda", "merdeka", "alhamdulillah", "adsbook",
]);

const RUNS = ["01234567890", "12345678910", "abcdefghijklmnopqrstuvwxyz", "qwertyuiop", "asdfghjkl", "zxcvbnm", "1qaz2wsx3edc", "qazwsxedc"];

/** Whether the text is one contiguous piece of a known run, forwards or backwards (`1234567890`, `qwertyuiop`, `0987654321`). */
function isRun(text: string): boolean {
  if (text.length < 4) return false;
  return RUNS.some((run) => run.includes(text) || [...run].reverse().join("").includes(text));
}

/** Whether the text repeats one short block (`aaaaaaaaaa`, `abababab12`, `123123123`). */
function isRepeat(text: string): boolean {
  for (let size = 1; size <= 3; size += 1) {
    const block = text.slice(0, size);
    if (text.length >= size * 3 && block.repeat(Math.ceil(text.length / size)).startsWith(text)) return true;
  }
  return false;
}

export function isCommonPassword(password: string): boolean {
  // The two substitutions that never make a word less common: `p@$$word` is `password`.
  const lower = password.toLowerCase().replace(/@/g, "a").replace(/\$/g, "s");
  if (isRepeat(lower) || isRun(lower)) return true;
  // The core once digits and symbols are trimmed from both ends: `Password123!` → `password`.
  const core = lower.replace(/^[^a-z]+|[^a-z]+$/g, "");
  if (!core) {
    // Digits and symbols only: a run or a repeat with its padding (`1234567890!`, `11112222`) is common.
    const digits = lower.replace(/[^0-9]/g, "");
    return digits.length > 0 && (isRun(digits) || isRepeat(digits));
  }
  if (COMMON_WORDS.has(core)) return true;
  // A run or a repeat as the core, or a common word said twice (`qwertyuiop!`, `sayangsayang`).
  if (isRun(core) || isRepeat(core)) return true;
  if ([...COMMON_WORDS].some((word) => core.length > word.length && word.repeat(core.length / word.length) === core)) return true;
  // A common word followed by a run (`admin123456`, `password1234567`).
  const stripped = lower.replace(/[^a-z0-9]/g, "");
  return [...COMMON_WORDS].some((word) => stripped.startsWith(word) && isRun(stripped.slice(word.length)));
}
