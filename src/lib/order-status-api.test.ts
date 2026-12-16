import assert from "node:assert/strict";
import test from "node:test";
import { POST } from "../pages/api/order-status.ts";

/**
 * The public status endpoint with its payment-retry gate. The fake answers
 * the status join, the pk lookup, the rate-limit statements, and records
 * whether the AutoLaris orchestration was reached (its order SELECT).
 */
function createDatabase(options: {
  transactionStatus: string | null;
  paymentStatus?: string;
  shippingStatus?: string;
  channel?: string;
  paymentMethod?: string;
  perOrderCount?: number;
  adviceOrderCount?: number;
}) {
  const reached = { orchestration: 0, adviceQuery: 0 };
  const database = {
    prepare(sql: string) {
      let values: unknown[] = [];
      const statement = {
        bind(...next: unknown[]) {
          values = next;
          return statement;
        },
        async first() {
          if (sql.includes("SELECT count FROM rate_limits")) {
            const key = String(values[0]);
            if (key.startsWith("public-payment-retry-order:")) return { count: options.perOrderCount ?? 0 };
            if (key.startsWith("public-payment-advice:")) return { count: options.adviceOrderCount ?? 0 };
            return null;
          }
          if (sql.includes("INSERT INTO rate_limits")) return { count: 1 };
          if (sql.includes("SELECT id FROM orders")) return { id: 41 };
          if (sql.includes("SELECT order_number, event_suffix FROM orders")) return { order_number: "INV-10041", event_suffix: "aaaa1111" };
          if (sql.includes("FROM orders o") && sql.includes("LEFT JOIN payment_transactions pt")) {
            if (values[2] !== "tok-41") return null;
            return {
              order_number: "INV-10041",
              total_amount: 118_400,
              product_value: 100_000,
              payment_method: options.paymentMethod ?? "qris",
              payment_status: options.paymentStatus ?? "pending",
              shipping_status: options.shippingStatus ?? "pending",
              channel_code: options.transactionStatus ? (options.channel ?? "QRIS") : null,
              fee_bearer: "buyer",
              transaction_status: options.transactionStatus,
              amount: 118_400,
              admin_fee: 0,
              payment_total: 118_400,
              virtual_account: null,
              qr_payload: options.transactionStatus === "pending" ? "QR" : null,
              payment_code: null,
              provider_payment_url: null,
              expires_at: new Date(Date.now() + 3_600_000).toISOString(),
              failed_reason: options.transactionStatus === "failed" ? "upstream down" : null,
            };
          }
          if (sql.includes("FROM payment_transactions pt")) {
            reached.orchestration += 1;
            // Pretend the orchestration found a live row so it stops here.
            return {
              id: 91, order_id: 41, order_number: "INV-10041", public_token: "p", channel_code: "QRIS",
              fee_bearer: "buyer", status: "pending", amount: 118_400, admin_fee: 0, total_amount: 118_400,
              virtual_account: null, qr_payload: "QR", payment_code: null, provider_payment_url: null,
              expires_at: new Date(Date.now() + 3_600_000).toISOString(), failed_reason: null,
            };
          }
          if (sql.includes("autolaris_api_key")) {
            reached.adviceQuery += 1;
            return null;
          }
          if (sql.includes("FROM stores")) return null;
          throw new Error(`unexpected first(): ${sql}`);
        },
        async run() {
          return { meta: { changes: 1 } };
        },
      };
      return statement;
    },
  } as unknown as D1Database;
  return { database, reached };
}

const call = (database: D1Database, body: Record<string, unknown>) =>
  POST({
    request: new Request("https://store.example.test/api/order-status", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.5" },
      body: JSON.stringify(body),
    }),
    locals: { tenantDb: database, runtimeEnv: { OMS_DB: database}, tenant: { siteUrl: "https://store.example.test" } },
  } as never);

test("a plain status read never reaches the payment orchestration", async () => {
  const { database, reached } = createDatabase({ transactionStatus: "failed" });
  const response = await call(database, { order_pk: "41", status_token: "tok-41" });
  assert.equal(response.status, 200);
  assert.equal(((await response.clone().json()) as { conversion_event_id: string }).conversion_event_id, "INV-10041-aaaa1111", "the browser leg gets the server's event ID");
  const body = (await response.json()) as { payment: { status: string } };
  assert.equal(body.payment.status, "failed");
  assert.equal(reached.orchestration, 0);
});

test("retry regenerates only a failed or expired instruction on a live unpaid order", async () => {
  const yes = createDatabase({ transactionStatus: "failed" });
  assert.equal((await call(yes.database, { order_pk: "41", status_token: "tok-41", retry_payment: true })).status, 200);
  assert.equal(yes.reached.orchestration, 1);

  for (const blocked of [
    { transactionStatus: "pending" },                              // live instruction
    { transactionStatus: "failed", shippingStatus: "cancelled" },  // cancelled order
    { transactionStatus: "failed", paymentStatus: "refunded" },    // refunded order
    { transactionStatus: "failed", paymentMethod: "manual_transfer", channel: "BCA" },
    { transactionStatus: null },                                   // no instruction row at all
  ]) {
    const { database, reached } = createDatabase(blocked);
    const response = await call(database, { order_pk: "41", status_token: "tok-41", retry_payment: true });
    assert.equal(response.status, 200, JSON.stringify(blocked));
    assert.equal(reached.orchestration, 0, JSON.stringify(blocked));
  }
});

test("a wrong token is a 404 and a per-order retry ceiling is a 429, both before the provider", async () => {
  const wrong = createDatabase({ transactionStatus: "failed" });
  assert.equal((await call(wrong.database, { order_pk: "41", status_token: "nope", retry_payment: true })).status, 404);
  assert.equal(wrong.reached.orchestration, 0);

  const capped = createDatabase({ transactionStatus: "failed", perOrderCount: 3 });
  const response = await call(capped.database, { order_pk: "41", status_token: "tok-41", retry_payment: true });
  assert.equal(response.status, 429);
  assert.equal(capped.reached.orchestration, 0);
});

test("check_payment throttles per-order cleanly with 200 and skips non-AutoLaris/closed orders", async () => {
  // Wrong token is still 404 before any Advice check.
  const wrong = createDatabase({ transactionStatus: "pending" });
  assert.equal((await call(wrong.database, { order_pk: "41", status_token: "nope", check_payment: true })).status, 404);
  assert.equal(wrong.reached.adviceQuery, 0);

  // Unthrottled live AutoLaris pending order reaches Advice.
  const live = createDatabase({ transactionStatus: "pending", adviceOrderCount: 0 });
  assert.equal((await call(live.database, { order_pk: "41", status_token: "tok-41", check_payment: true })).status, 200);
  assert.equal(live.reached.adviceQuery, 1);

  // Per-order cooldown returns 200 with advice_outcome='throttled' without touching provider.
  const throttled = createDatabase({ transactionStatus: "pending", adviceOrderCount: 1 });
  const throttledRes = await call(throttled.database, { order_pk: "41", status_token: "tok-41", check_payment: true });
  assert.equal(throttledRes.status, 200);
  const throttledBody = (await throttledRes.json()) as { advice_outcome: string | null };
  assert.equal(throttledBody.advice_outcome, "throttled");
  assert.equal(throttled.reached.adviceQuery, 0);

  // Manual transfer, cancelled, refunded, or paid orders skip Advice entirely.
  for (const blocked of [
    { transactionStatus: "pending", paymentMethod: "manual_transfer", channel: "BCA" },
    { transactionStatus: "pending", shippingStatus: "cancelled" },
    { transactionStatus: "pending", paymentStatus: "paid" },
    { transactionStatus: "failed" },
  ]) {
    const { database, reached } = createDatabase(blocked);
    const res = await call(database, { order_pk: "41", status_token: "tok-41", check_payment: true });
    assert.equal(res.status, 200, JSON.stringify(blocked));
    assert.equal(reached.adviceQuery, 0, JSON.stringify(blocked));
  }
});
