const adapters = new Map();

export function registerProductAdapter(mode, adapter) {
  if (typeof mode !== "string" || !mode || !adapter || typeof adapter.validate !== "function") {
    throw new TypeError("Product adapters require a mode and validate function");
  }
  adapters.set(mode, adapter);
}

export function getProductAdapter(mode) {
  return adapters.get(mode) || null;
}

registerProductAdapter("mock", {
  async validate({ token, product }) {
    if (typeof token !== "string" || typeof product?.id !== "string") return { valid: false };
    const escapedSlug = product.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const result = token.match(new RegExp(`^PCLMOCK_${escapedSlug}_(VALID|FAIL)$`, "i"));
    return { valid: result?.[1].toUpperCase() === "VALID" };
  },
});
