import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { createSqliteD1 } from "./testing/sqlite-d1.ts";

// The route asks for the control plane without a chain, which reads Vite's
// migration glob; under node the chain comes from the files themselves.
const platformDir = new URL("./migrations/", import.meta.url);
const PLATFORM_CHAIN = readdirSync(platformDir)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => ({ name, sql: readFileSync(new URL(name, platformDir), "utf8") }));
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./bundled-migrations.ts" && /src\/platform\//.test(context.parentURL ?? "")) return { url: "stub:platform-chain", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:platform-chain") return { format: "module", source: `export const PLATFORM_MIGRATIONS = ${JSON.stringify(PLATFORM_CHAIN)};`, shortCircuit: true };
    return nextLoad(url, context);
  },
});
const route = await import("../pages/api/platform/slug.ts");

/** One GET of the slug check from `ip`, with the platform database bound as the Worker env. */
async function check(platformDb: D1Database, slug: string, ip: string): Promise<Response> {
  const url = new URL(`https://adsbook.id/api/platform/slug?slug=${encodeURIComponent(slug)}`);
  const request = new Request(url, { headers: { "cf-connecting-ip": ip } });
  return (route.GET as (context: never) => Promise<Response>)({ request, url, locals: { runtimeEnv: { PLATFORM_DB: platformDb } } } as never);
}

test("the slug check answers an address up to its per-minute limit, then 429 without a lookup, and other addresses keep theirs", async () => {
  const platformDb = createSqliteD1();
  for (let index = 0; index < route.SLUG_CHECKS_PER_MINUTE; index += 1) {
    const response = await check(platformDb, `toko-cek-${index}`, "198.51.100.7");
    assert.equal(response.status, 200, `check ${index + 1} is answered`);
  }
  const before = platformDb.queries.length;
  const refused = await check(platformDb, "toko-cek-lagi", "198.51.100.7");
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.headers.get("retry-after")) >= 1);
  assert.equal(platformDb.queries.slice(before).some((sql) => /FROM tenants/.test(sql)), false, "a refused check never reads the tenants");
  assert.equal((await check(platformDb, "toko-cek-lain", "203.0.113.9")).status, 200, "another address is not affected");
});
