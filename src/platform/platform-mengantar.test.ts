import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import {
  metered,
  PLATFORM_MENGANTAR_CALLS_PER_HOUR,
  PlatformMengantarLimitError,
  platformMengantarAvailable,
  platformMengantarKey,
} from "./platform-mengantar.ts";

const ROOT = new URL("../../", import.meta.url).pathname;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|astro)$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

/**
 * ADR-045's boundary: adsbook.id's Mengantar key prices quotes and searches
 * kecamatan, nothing else. A pickup address and a shipment belong 1:1 to the
 * account that created them, so order push, pickup registration and schedule,
 * resi tracking, status sync and RTS scoring must stay on the store's own key
 * (getProviderConfig). These are the only files allowed to take the quote key.
 */
const QUOTE_KEY_USERS = new Set([
  "src/platform/platform-mengantar.ts",
  "src/lib/shipping-quote.ts",
  "src/pages/api/admin/ongkir.ts",
  "src/pages/api/locations.ts",
]);

test("ADR-045: only the quote paths can take the platform Mengantar key", () => {
  const offenders = sourceFiles(join(ROOT, "src"))
    .map((file) => relative(ROOT, file))
    .filter((file) => !QUOTE_KEY_USERS.has(file))
    .filter((file) => /\b(?:quoteMengantarConfig|platformMengantarKey|PLATFORM_MENGANTAR_API_KEY)\b/.test(readFileSync(join(ROOT, file), "utf8")));
  assert.deepEqual(offenders, [], "a shipment path reached the platform's Mengantar key");
  // And the shipment paths are named, so a move cannot silently drop them from the check.
  for (const file of ["src/lib/mengantar-dispatch.ts", "src/lib/mengantar-shipping-sync.ts", "src/pages/api/admin/warehouses.ts", "src/lib/rts-scoring.ts", "src/pages/api/admin/check/resi.ts", "src/lib/mcp/tools/warehouse.ts"]) {
    const text = readFileSync(join(ROOT, file), "utf8");
    assert.match(text, /getProviderConfig/, `${file} reads the store's own key`);
    assert.doesNotMatch(text, /quoteMengantarConfig|platform-mengantar/, `${file} must never take the quote key`);
  }
});

test("the platform key is read from the Worker env only, trimmed, and absent means unavailable", () => {
  assert.equal(platformMengantarKey({ PLATFORM_MENGANTAR_API_KEY: "  key-1  " }), "key-1");
  assert.equal(platformMengantarKey({}), "");
  assert.equal(platformMengantarKey(null), "");
  assert.equal(platformMengantarAvailable({ PLATFORM_MENGANTAR_API_KEY: "" }), false);
  assert.equal(platformMengantarAvailable({ PLATFORM_MENGANTAR_API_KEY: "k" }), true);
});

/** A tenant rate_limits stand-in: `count` calls already spent this hour. */
function allowance(count = 0, failing = false) {
  let spent = count;
  return {
    get spent() {
      return spent;
    },
    prepare(sql: string) {
      return {
        bind() {
          return this;
        },
        async first() {
          if (failing) throw new Error("store down");
          if (sql.includes("SELECT count")) return spent ? { count: spent } : null;
          spent += 1;
          return { count: spent };
        },
      };
    },
  } as unknown as D1Database & { spent: number };
}

test("metered: a platform-key call spends one, past the hour's allowance it is refused before the call, and an unreadable count refuses too", async () => {
  let calls = 0;
  const call = async (value: number) => {
    calls += 1;
    return value * 2;
  };
  const fresh = allowance();
  assert.equal(await metered(fresh, { source: "platform" }, call)(4), 8);
  assert.equal(fresh.spent, 1);

  const full = allowance(PLATFORM_MENGANTAR_CALLS_PER_HOUR);
  await assert.rejects(metered(full, { source: "platform" }, call)(1), PlatformMengantarLimitError);
  await assert.rejects(metered(allowance(0, true), { source: "platform" }, call)(1), PlatformMengantarLimitError, "the shared account is not spent blind");
  assert.equal(calls, 1);

  // The store's own key is never metered here.
  const own = allowance(PLATFORM_MENGANTAR_CALLS_PER_HOUR);
  assert.equal(await metered(own, { source: "dashboard" }, call)(5), 10);
  assert.equal(own.spent, PLATFORM_MENGANTAR_CALLS_PER_HOUR);
});
