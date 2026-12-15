import assert from "node:assert/strict";
import test from "node:test";
import { getProductAdapter } from "../server/productIntegrations.js";

test("mock adapter accepts only the documented product-specific sandbox success token", async () => {
  const adapter = getProductAdapter("mock");
  assert.deepEqual(await adapter.validate({ token: "PCLMOCK_send-grid_VALID", product: { id: "send-grid" } }), { valid: true });
  assert.deepEqual(await adapter.validate({ token: "PCLMOCK_send-grid_FAIL", product: { id: "send-grid" } }), { valid: false });
  assert.deepEqual(await adapter.validate({ token: "any-real-looking-secret", product: { id: "send-grid" } }), { valid: false });
  assert.equal(getProductAdapter("api"), null);
});
