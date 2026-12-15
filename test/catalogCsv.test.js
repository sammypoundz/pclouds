import assert from "node:assert/strict";
import test from "node:test";
import { catalogCsvValue, csvCell, normalizeCatalogPricingModel, normalizeCatalogSlug, parseCatalogCsv } from "../server/catalogCsv.js";

test("catalog CSV parser preserves quoted commas, quotes, and embedded newlines", () => {
  const parsed = parseCatalogCsv('Product Name,Short Description\r\nWidget,"Mail, storage, and ""events"""\r\nLine,"First line\nSecond line"\r\n');
  assert.deepEqual(parsed, {
    headers: ["productname", "shortdescription"],
    rows: [
      ["Widget", 'Mail, storage, and "events"'],
      ["Line", "First line\nSecond line"],
    ],
  });
});

test("catalog CSV parser rejects duplicate headers and unclosed quotes", () => {
  assert.equal(parseCatalogCsv("Name,name\nWidget,Widget").error, "CSV headers must be unique");
  assert.equal(parseCatalogCsv('Name,Description\nWidget,"broken').error, "CSV contains an unclosed quoted field");
});

test("catalog CSV values resolve aliases to column indexes", () => {
  assert.equal(catalogCsvValue(["productname", "slug"], ["Widget", "widget"], ["productname", "name"]), "Widget");
  assert.equal(catalogCsvValue(["productname", "slug"], ["Widget", "widget"], ["provider"]), "");
});

test("catalog slugs normalize source punctuation into URL-safe identifiers", () => {
  assert.equal(normalizeCatalogSlug("amazon-simple-email-service-(ses)"), "amazon-simple-email-service-ses");
  assert.equal(normalizeCatalogSlug("Africa's Talking"), "africa-s-talking");
  assert.equal(normalizeCatalogSlug("ssl.com-certificates"), "ssl-com-certificates");
});

test("CSV export escapes fields without changing plain values", () => {
  assert.equal(csvCell("Widget"), "Widget");
  assert.equal(csvCell('A "quoted", value'), '"A ""quoted"", value"');
});

test("descriptive pricing labels normalize conservatively to supported catalog models", () => {
  assert.equal(normalizeCatalogPricingModel("Free trial + subscription"), "subscription");
  assert.equal(normalizeCatalogPricingModel("Usage-based / quote"), "quote-based");
  assert.equal(normalizeCatalogPricingModel("Per-server license"), "per-server");
  assert.equal(normalizeCatalogPricingModel("Transaction fee"), "usage-based");
  assert.equal(normalizeCatalogPricingModel("Free"), "fixed");
});
