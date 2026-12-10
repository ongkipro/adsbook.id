import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isStoreReady, readinessTrack } from "../platform/readiness.ts";
import { buildSetupChecklist, type SetupFacts } from "./setup-checklist.ts";

// A fresh signup: the name comes from the form, COD and the default couriers start on,
// COD excludes the default 15 provinces and no bank account exists yet.
const fresh: SetupFacts = {
  catalogMode: "physical",
  physicalCatalog: false,
  digitalProduct: false,
  prepaid: false,
  storeName: true,
  product: false,
  primaryWarehouse: false,
  mengantar: false,
  mengantarOwnKey: false,
  payment: false,
  codDisabledProvinces: 15,
  enabledCouriers: 4,
  signals: false,
  customDomain: false,
  businessAddress: false,
};

test("a fresh signup owes product, primary warehouse, Mengantar and a non-COD rail; domain and signals are optional", () => {
  const steps = buildSetupChecklist(fresh);
  assert.deepEqual(steps.map((step) => step.id), ["store", "product", "warehouse", "mengantar", "couriers", "payment", "address", "domain", "signals"]);
  assert.deepEqual(steps.filter((step) => step.required && !step.done).map((step) => step.id), ["product", "warehouse", "mengantar", "payment"]);
  assert.equal(steps.find((step) => step.id === "payment")?.label, "Tambahkan rekening bank (atau AutoLaris QRIS/VA)");
  assert.deepEqual(steps.filter((step) => !step.required).map((step) => step.id), ["address", "domain", "signals"]);
  assert.ok(steps.every((step) => step.href.startsWith("/admin/")));
});

test("the required steps are exactly the ready predicate, fact by fact (UX-2 = PR-23)", () => {
  const done: SetupFacts = { ...fresh, product: true, primaryWarehouse: true, mengantar: true, mengantarOwnKey: true, prepaid: true, payment: true };
  assert.equal(isStoreReady(done), true);
  assert.ok(buildSetupChecklist(done).filter((step) => step.required).every((step) => step.done));
  const cases: Array<[Partial<SetupFacts>, string]> = [
    [{ storeName: false }, "store"],
    [{ product: false }, "product"],
    [{ primaryWarehouse: false }, "warehouse"],
    [{ mengantar: false, mengantarOwnKey: false }, "mengantar"],
    [{ enabledCouriers: 0 }, "couriers"],
    [{ payment: false }, "payment"],
  ];
  for (const [change, id] of cases) {
    const facts = { ...done, ...change };
    assert.equal(isStoreReady(facts), false, id);
    assert.deepEqual(buildSetupChecklist(facts).filter((step) => step.required && !step.done).map((step) => step.id), [id]);
  }
  // Optional steps never change readiness.
  assert.equal(isStoreReady({ ...done, signals: true }), true);
});

test("DIGITAL-PRODUCTS-SPEC §3: a digital store owes name, a digital product with its link, and a prepaid rail — nothing that ships", () => {
  const digital: SetupFacts = { ...fresh, catalogMode: "digital", payment: true, enabledCouriers: 0 };
  assert.deepEqual(buildSetupChecklist(digital).map((step) => step.id), ["store", "product", "payment", "address", "domain", "signals"]);
  assert.deepEqual(buildSetupChecklist(digital).filter((step) => step.required && !step.done).map((step) => step.id), ["product", "payment"]);
  assert.equal(isStoreReady(digital), false);
  const done = { ...digital, digitalProduct: true, prepaid: true };
  assert.equal(isStoreReady(done), true, "no warehouse, no Mengantar key, no courier");
  for (const [change, id] of [[{ storeName: false }, "store"], [{ digitalProduct: false }, "product"], [{ prepaid: false }, "payment"]] as const) {
    const facts = { ...done, ...change };
    assert.equal(isStoreReady(facts), false, id);
    assert.deepEqual(buildSetupChecklist(facts).filter((step) => step.required && !step.done).map((step) => step.id), [id]);
  }
  // COD alone is not a prepaid rail: a digital order is never COD.
  assert.equal(isStoreReady({ ...done, prepaid: false, payment: true }), false);
});

test("review finding 1: a hybrid store is ready on either track; a physical product never closes a store selling digital", () => {
  const hybrid: SetupFacts = { ...fresh, catalogMode: "hybrid", digitalProduct: true, prepaid: true };
  assert.equal(readinessTrack(hybrid), "digital");
  assert.equal(isStoreReady(hybrid), true, "a hybrid creator opens before any warehouse");
  const withPhysical = { ...hybrid, physicalCatalog: true, product: true };
  assert.equal(isStoreReady(withPhysical), true, "adding a physical product keeps the digital store open");
  assert.equal(readinessTrack(withPhysical), "digital");
  const steps = buildSetupChecklist(withPhysical);
  assert.ok(steps.filter((step) => step.required).every((step) => step.done), "the checklist says ready exactly when the store is");
  assert.deepEqual(steps.filter((step) => !step.required && !step.done).map((step) => step.id), ["warehouse", "mengantar", "address", "domain", "signals"], "what the physical products still owe, as optional steps");
  // No digital track: the physical one decides, with its steps required.
  const physicalOnly: SetupFacts = { ...fresh, catalogMode: "hybrid", physicalCatalog: true, product: true };
  assert.equal(readinessTrack(physicalOnly), "physical");
  assert.equal(isStoreReady(physicalOnly), false);
  assert.equal(isStoreReady({ ...physicalOnly, primaryWarehouse: true, mengantar: true, mengantarOwnKey: true, payment: true }), true);
  // An existing store migrated to 'hybrid' keeps exactly the physical predicate.
  const existing: SetupFacts = { ...fresh, catalogMode: "hybrid", physicalCatalog: true, product: true, primaryWarehouse: true, mengantar: true, mengantarOwnKey: true, payment: true };
  assert.equal(isStoreReady(existing), true);
  assert.equal(isStoreReady({ ...existing, mengantar: false }), false);
  assert.equal(readinessTrack({ ...fresh, catalogMode: "physical", digitalProduct: true, prepaid: true }), "physical", "a physical store never takes the digital predicate");
  assert.equal(isStoreReady({ ...fresh, catalogMode: "physical", digitalProduct: true, prepaid: true }), false);
});

test("ONBOARDING-BANK-WAREHOUSE-SPEC §3: the product form guides toward the warehouse and a non-COD rail; the public address is its own optional step", async () => {
  const { physicalProductGuide } = await import("./setup-checklist.ts");
  assert.deepEqual(physicalProductGuide(fresh), { warehouse: true, mengantar: true, couriers: false, payment: true });
  assert.deepEqual(physicalProductGuide({ ...fresh, primaryWarehouse: true, mengantar: true, mengantarOwnKey: true }), { warehouse: false, mengantar: false, couriers: false, payment: true }, "a bank account still owed");
  assert.deepEqual(physicalProductGuide({ ...fresh, payment: true }), { warehouse: true, mengantar: true, couriers: false, payment: false });
  const shipping = { ...fresh, primaryWarehouse: true, payment: true, mengantar: true, mengantarOwnKey: true };
  assert.equal(physicalProductGuide(shipping), null, "nothing the banner names is owed");
  // Review: any one missing physical prerequisite shows the guide, the Mengantar key or the couriers alone included.
  assert.deepEqual(physicalProductGuide({ ...shipping, mengantar: false }), { warehouse: false, mengantar: true, couriers: false, payment: false });
  assert.deepEqual(physicalProductGuide({ ...shipping, enabledCouriers: 0 }), { warehouse: false, mengantar: false, couriers: true, payment: false });
  assert.equal(physicalProductGuide(null), null);
  const address = (facts: SetupFacts) => buildSetupChecklist(facts).find((step) => step.id === "address");
  assert.deepEqual([address(fresh)?.required, address(fresh)?.done, address(fresh)?.href], [false, false, "/admin/settings/store#businessAddress"]);
  assert.match(address(fresh)?.hint ?? "", /Kontak & Kebijakan Privasi/);
  assert.equal(address({ ...fresh, businessAddress: true })?.done, true);
  assert.equal(isStoreReady({ ...fresh, product: true, primaryWarehouse: true, mengantar: true, mengantarOwnKey: true, payment: true }), true, "the address never gates readiness");
  const digitalPayment = buildSetupChecklist({ ...fresh, catalogMode: "digital" }).find((step) => step.id === "payment");
  assert.equal(digitalPayment?.label, "Tambahkan rekening bank (atau AutoLaris QRIS/VA)");
  assert.match(digitalPayment?.hint ?? "", /^Pilih salah satu: rekening bank transfer manual/);
});

// The admin guide (/admin/docs) quotes these labels; it went stale once and told
// sellers the non-COD payment step was optional and to install at /install.
test("the admin guide names every checklist step label and none of the single-tenant leftovers", () => {
  const guide = readFileSync(new URL("../components/admin/docs/DocsAdminChapter.astro", import.meta.url), "utf8");
  const hybrid: SetupFacts = { ...fresh, catalogMode: "hybrid", physicalCatalog: true, digitalProduct: true, prepaid: true };
  // ADR-045: and the wording a store sees on adsbook.id's default Mengantar rates.
  const onPlatform: SetupFacts = { ...fresh, mengantar: true, mengantarOwnKey: false };
  const labels = new Set([fresh, { ...fresh, catalogMode: "digital" as const }, hybrid, onPlatform].flatMap((facts) => buildSetupChecklist(facts).map((step) => step.label)));
  for (const label of labels) assert.ok(guide.includes(`"${label}"`), `guide quotes "${label}"`);
  for (const stale of ["/install", "token instalasi", "file Astro di repository", "opsional: pembayaran non-COD"]) {
    assert.ok(!guide.includes(stale), `guide still says ${stale}`);
  }
  const images = [...guide.matchAll(/src="(\/images\/guide\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(images.length >= 9, "guide embeds its Seller Admin screenshots");
  for (const src of images) {
    const fileUrl = new URL(`../../public${src}`, import.meta.url);
    assert.ok(readFileSync(fileUrl).byteLength > 1000, `guide image exists and is non-empty: ${src}`);
  }
});

test("ADR-045: on adsbook.id's Mengantar rates the store is quotable without its own key; its own key stays an optional step", async () => {
  const { isStoreReady } = await import("../platform/readiness.ts");
  const onPlatform: SetupFacts = { ...fresh, product: true, primaryWarehouse: true, mengantar: true, mengantarOwnKey: false, prepaid: true, payment: true };
  const steps = buildSetupChecklist(onPlatform);
  const mengantar = steps.find((step) => step.id === "mengantar")!;
  assert.equal(mengantar.done, true);
  assert.equal(mengantar.required, true);
  assert.equal(mengantar.label, "Ongkir aktif");
  // The default is silent (owner, 2026-12-10): no step names whose account prices it.
  assert.ok(steps.every((step) => !/adsbook\.id|tarif standar|platform/i.test(`${step.label} ${step.hint}`)), "the platform key is never shown to the seller");
  const own = steps.find((step) => step.id === "mengantar-own")!;
  assert.equal(own.required, false, "the store's own key never gates readiness");
  assert.equal(own.done, false);
  assert.match(steps.find((step) => step.id === "warehouse")!.hint, /kecamatan asal/);
  assert.equal(isStoreReady(onPlatform), true, "ready on the platform's rates");
  // With its own key the wording and the optional step are the old ones.
  const own2 = buildSetupChecklist({ ...onPlatform, mengantarOwnKey: true });
  assert.equal(own2.some((step) => step.id === "mengantar-own"), false);
  assert.equal(own2.find((step) => step.id === "mengantar")!.label, "Simpan API key Mengantar");
});
