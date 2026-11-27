// Grounds "which colors does this product come in?" answers in real catalog data.
// Colorways are often modelled as separate products sharing a "Base title - Color" pattern,
// so the answer must combine the product's own variants with its same-family siblings.

export interface ColorSiblingVariant {
  shopifyVariantId: string;
  title: string;
  imageUrl: string | null;
  inventoryQuantity: number;
}

export interface ProductColorContext {
  shopifyProductId: string;
  title: string;
  handle: string;
  variants: { title: string; inStock: boolean }[];
  siblings: {
    shopifyProductId: string;
    title: string;
    handle: string;
    inStock: boolean;
    inStockVariants: ColorSiblingVariant[];
  }[];
}

// Prefers the variant matching what the shopper already has (same size), else the best-stocked one.
export function pickSiblingVariant(
  sibling: ProductColorContext["siblings"][number],
  preferredVariantTitle?: string | null,
) {
  const preferred = preferredVariantTitle?.trim().toLowerCase();
  const matching = preferred
    ? sibling.inStockVariants.find((variant) => variant.title.trim().toLowerCase() === preferred)
    : undefined;
  return matching
    ?? [...sibling.inStockVariants].sort((left, right) => right.inventoryQuantity - left.inventoryQuantity)[0]
    ?? null;
}

const TITLE_COLOR_SEPARATOR_RE = /\s[-–—]\s/;
const MAX_VARIANTS_LISTED = 12;

export function getColorFamilyBaseTitle(title: string) {
  return title.split(TITLE_COLOR_SEPARATOR_RE)[0]!.trim();
}

export function getColorFromTitle(title: string) {
  const parts = title.split(TITLE_COLOR_SEPARATOR_RE);
  return parts.length > 1 ? parts.slice(1).join(" - ").trim() : null;
}

function isDefaultVariantTitle(title: string) {
  return /^default title$/i.test(title.trim());
}

export function formatProductColorContext(context: ProductColorContext) {
  const ownColor = getColorFromTitle(context.title);
  const variants = context.variants.filter((variant) => !isDefaultVariantTitle(variant.title));
  const variantSummary = variants.length > 0
    ? `Variants of this product: ${variants
      .slice(0, MAX_VARIANTS_LISTED)
      .map((variant) => `${variant.title} (${variant.inStock ? "in stock" : "out of stock"})`)
      .join(", ")}`
    : "This product has no selectable variants";
  const siblingSummary = context.siblings.length > 0
    ? `Same product in other colors (separate catalog products): ${context.siblings
      .map((sibling) => `${sibling.title} (${sibling.inStock ? "in stock" : "out of stock"})`)
      .join(", ")}`
    : "No other color of this exact product exists in the catalog";

  return [
    `Color data for "${context.title}"`,
    ownColor ? `Color of this product: ${ownColor}` : null,
    variantSummary,
    siblingSummary,
  ].filter(Boolean).join(" | ");
}
