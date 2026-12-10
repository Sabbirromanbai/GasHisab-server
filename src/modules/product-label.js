/**
 * Human display name for a product, safe for every kind.
 *
 * Cylinders are "brand sizekg" (e.g. "beximco 12kg"); accessories and
 * services have no brand/size — their own name (Bangla first, then
 * English) is the identity. Never returns "undefined": a product with
 * no usable name falls back to a plain Bangla word, so dealer-facing
 * text (alerts, reports, errors) can embed the label directly.
 */
export const productLabel = (product) => {
  if (!product || typeof product !== 'object') return 'একটি পণ্য';
  const name = [product.nameBn, product.nameEn]
    .find((value) => typeof value === 'string' && value.trim());
  if (product.kind === 'accessory' || product.kind === 'service') {
    return name ? name.trim() : 'একটি পণ্য';
  }
  const brand = typeof product.brand === 'string' && product.brand.trim() ? product.brand.trim() : null;
  const size = Number.isFinite(product.cylinderSizeKg) ? product.cylinderSizeKg : null;
  if (brand && size !== null) return `${brand} ${size}kg`;
  if (brand) return brand;
  if (name) return name.trim();
  return 'একটি পণ্য';
};
