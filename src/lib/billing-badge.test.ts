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
  assert.equal(pro.compactLabel, "PRO");
  assert.match(pro.title, /31 Des 2026 WIB/);
  assert.match(pro.detail, /31 Des 2026 WIB/);

  const preview = billingPlanMeta("preview");
  assert.ok(preview);
  assert.equal(preview.tone, "preview");
  assert.equal(preview.label, "Preview");
  assert.doesNotMatch(preview.label, /free/i);
  assert.equal(preview.ctaLabel, "Aktifkan langganan");

  const grace = billingPlanMeta("grace", "2026-12-01T00:00:00.000Z", "2026-12-03T00:00:00.000Z");
  assert.ok(grace);
  assert.equal(grace.tone, "grace");
  assert.equal(grace.label, "PRO · Tenggang");
  assert.equal(grace.compactLabel, "Tenggang");
  assert.match(grace.detail, /3 Des 2026 WIB/);

  const expired = billingPlanMeta("expired", "invalid-date");
  assert.ok(expired);
  assert.equal(expired.tone, "expired");
  assert.equal(expired.label, "Berakhir");
  assert.doesNotMatch(expired.detail, /Invalid Date|NaN/);
});
