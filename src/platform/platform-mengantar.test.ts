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
  // The MCP origin search only; its pickup registrar is checked below.
  "src/lib/mcp/tools/warehouse.ts",
]);

test("ADR-045: only the quote paths can take the platform Mengantar key", () => {
  const offenders = sourceFiles(join(ROOT, "src"))
    .map((file) => relative(ROOT, file))
    .filter((file) => !QUOTE_KEY_USERS.has(file))
    .filter((file) => /\b(?:quoteMengantarConfig|platformMengantarKey|PLATFORM_MENGANTAR_API_KEY)\b/.test(readFileSync(join(ROOT, file), "utf8")));
  assert.deepEqual(offenders, [], "a shipment path reached the platform's Mengantar key");
  // And the shipment paths are named, so a move cannot silently drop them from the check.
  for (const file of ["src/lib/mengantar-dispatch.ts", "src/lib/mengantar-shipping-sync.ts", "src/pages/api/admin/warehouses.ts", "src/lib/rts-scoring.ts", "src/pages/api/admin/check/resi.ts"]) {
    const text = readFileSync(join(ROOT, file), "utf8");
    assert.match(text, /getProviderConfig/, `${file} reads the store's own key`);
    assert.doesNotMatch(text, /quoteMengantarConfig|platform-mengantar/, `${file} must never take the quote key`);
  }
});

test("ADR-045: the MCP warehouse tools register a pickup address only through the store's own key", () => {
  const text = readFileSync(join(ROOT, "src/lib/mcp/tools/warehouse.ts"), "utf8");
  const registrar = text.slice(text.indexOf("async function pickupRegistrar"), text.indexOf("\n}\n", text.indexOf("async function pickupRegistrar")));
  assert.match(registrar, /getProviderConfig/, "the pickup registrar reads the store's own key");
  assert.doesNotMatch(registrar, /quoteMengantarConfig|metered/, "and never the quote key");
  assert.equal((text.match(/ensurePickupAddress/g) ?? []).length, 2, "only the registrar (type and call) reaches ensurePickupAddress");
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

test("the platform key's endpoint: Mengantar's own unless a valid override; plain http only on loopback", async () => {
  const { platformMengantarBaseUrl } = await import("./platform-mengantar.ts");
  const { DEFAULT_MENGANTAR_BASE_URL } = await import("../lib/provider-config.ts");
  assert.equal(platformMengantarBaseUrl({}), DEFAULT_MENGANTAR_BASE_URL);
  assert.equal(platformMengantarBaseUrl({ PLATFORM_MENGANTAR_BASE_URL: "http://127.0.0.1:8808" }), "http://127.0.0.1:8808");
  assert.equal(platformMengantarBaseUrl({ PLATFORM_MENGANTAR_BASE_URL: "https://sandbox.mengantar.test/" }), "https://sandbox.mengantar.test");
  assert.equal(platformMengantarBaseUrl({ PLATFORM_MENGANTAR_BASE_URL: "http://evil.example" }), DEFAULT_MENGANTAR_BASE_URL, "no http off loopback");
  assert.equal(platformMengantarBaseUrl({ PLATFORM_MENGANTAR_BASE_URL: "not a url" }), DEFAULT_MENGANTAR_BASE_URL);
});

test("ADR-045: kecamatan searches and rate quotes spend separate allowances, so a bot on the public search cannot block a buyer's quote", async () => {
  const counts = new Map<string, number>();
  const database = {
    prepare(sql: string) {
      let key = "";
      return {
        bind(...values: unknown[]) {
          key = String(values[0]);
          return this;
        },
        async first() {
          const current = counts.get(key) ?? 0;
          if (sql.includes("SELECT count")) return current ? { count: current } : null;
          counts.set(key, current + 1);
          return { count: current + 1 };
        },
      };
    },
  } as unknown as D1Database;
  const search = metered(database, { source: "platform" }, async () => "searched", "search");
  for (let index = 0; index < PLATFORM_MENGANTAR_CALLS_PER_HOUR; index += 1) await search();
  await assert.rejects(search(), PlatformMengantarLimitError, "the search allowance is spent");
  const quote = metered(database, { source: "platform" }, async () => "quoted");
  assert.equal(await quote(), "quoted", "the quote allowance is untouched");
});
