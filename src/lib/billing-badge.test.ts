import assert from "node:assert/strict";
import test from "node:test";
import { billingPlanMeta } from "./billing-badge.ts";

test("billingPlanMeta maps each billing state honestly without claiming free forever", () => {
  assert.equal(billingPlanMeta(undefined), null);
  assert.equal(billingPlanMeta(null), null);

  const pro = billingPlanMeta("subscribed", "2026-12-31T10:00:00.000Z");
  assert.ok(pro);
  assert.equal(pro.tone, "pro");
  assert.equal(pro.label, "PRO");
  assert.match(pro.spoken, /31 Des 2026 WIB/);
  assert.match(pro.detail, /31 Des 2026 WIB/);

  const preview = billingPlanMeta("preview");
  assert.ok(preview);
  assert.equal(preview.tone, "preview");
  assert.equal(preview.label, "Preview");
  assert.doesNotMatch(preview.label, /free/i);
  assert.doesNotMatch(preview.spoken, /free|gratis/i);
  assert.equal(preview.ctaLabel, "Aktifkan langganan");

  const grace = billingPlanMeta("grace", "2026-12-01T00:00:00.000Z", "2026-12-03T00:00:00.000Z");
  assert.ok(grace);
  assert.equal(grace.tone, "grace");
  assert.equal(grace.label, "Tenggang");
  assert.match(grace.spoken, /3 Des 2026 WIB/);
  assert.match(grace.detail, /3 Des 2026 WIB/);

  const expired = billingPlanMeta("expired", "invalid-date");
  assert.ok(expired);
  assert.equal(expired.tone, "expired");
  assert.equal(expired.label, "Berakhir");
  assert.doesNotMatch(expired.detail, /Invalid Date|NaN/);
  // The spoken name is a status, not an instruction: no "Klik", no call to action.
  for (const meta of [pro, preview, grace, expired]) assert.doesNotMatch(meta.spoken, /klik|kelola|aktifkan/i);
});

test("the Dashboard renewal card shows when the store must pay or is in its last 14 days", async () => {
  const { showDashboardRenewal } = await import("./billing-badge.ts");
  const now = Date.parse("2026-12-02T12:00:00.000Z");
  const inDays = (days: number) => new Date(now + days * 86_400_000).toISOString();
  assert.equal(showDashboardRenewal(null, null, now), false);
  for (const state of ["preview", "grace", "expired"] as const) assert.equal(showDashboardRenewal(state, inDays(90), now), true, state);
  assert.equal(showDashboardRenewal("subscribed", inDays(45), now), false);
  assert.equal(showDashboardRenewal("subscribed", inDays(14.5), now), false);
  assert.equal(showDashboardRenewal("subscribed", inDays(14), now), true);
  assert.equal(showDashboardRenewal("subscribed", inDays(1), now), true);
  assert.equal(showDashboardRenewal("subscribed", null, now), true);
  assert.equal(showDashboardRenewal("subscribed", "not a date", now), true);
});
