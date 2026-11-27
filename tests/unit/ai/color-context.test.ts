import { describe, expect, it } from "vitest";

import { isColorQuestion } from "../../../app/lib/ai/chat-intent";
import {
  formatProductColorContext,
  getColorFamilyBaseTitle,
  pickSiblingVariant,
} from "../../../app/lib/ai/color-context";

describe("isColorQuestion", () => {
  it.each([
    "Ce produit existe en quels coloris ?",
    "Do you have this in other colors?",
    "Quelles couleurs disponibles ?",
  ])("detects %s", (message) => {
    expect(isColorQuestion(message)).toBe(true);
  });

  it("ignores unrelated questions", () => {
    expect(isColorQuestion("Quelle taille choisir ?")).toBe(false);
  });
});

describe("pickSiblingVariant", () => {
  const sibling = {
    shopifyProductId: "gid://shopify/Product/2",
    title: "T-shirt Venum Tempest - Noir/Gris",
    handle: "tempest-noir",
    inStock: true,
    inStockVariants: [
      { shopifyVariantId: "v-m", title: "M", imageUrl: null, inventoryQuantity: 2 },
      { shopifyVariantId: "v-l", title: "L", imageUrl: null, inventoryQuantity: 9 },
    ],
  };

  it("prefers the size the shopper already has, else the best-stocked variant", () => {
    expect(pickSiblingVariant(sibling, "m")?.shopifyVariantId).toBe("v-m");
    expect(pickSiblingVariant(sibling, "XL")?.shopifyVariantId).toBe("v-l");
    expect(pickSiblingVariant({ ...sibling, inStockVariants: [] })).toBeNull();
  });
});

describe("color context", () => {
  it("extracts the family base title before the color suffix", () => {
    expect(getColorFamilyBaseTitle("T-shirt Dry-Tech Venum Tempest - Beige/Sable")).toBe("T-shirt Dry-Tech Venum Tempest");
    expect(getColorFamilyBaseTitle("Gants Venum")).toBe("Gants Venum");
  });

  it("lists own color and same-family siblings, and states when none exist", () => {
    const withSibling = formatProductColorContext({
      shopifyProductId: "gid://shopify/Product/1",
      title: "T-shirt Venum Tempest - Beige/Sable",
      handle: "tempest-beige",
      variants: [{ title: "M", inStock: true }, { title: "Default Title", inStock: true }],
      siblings: [{ shopifyProductId: "gid://shopify/Product/2", title: "T-shirt Venum Tempest - Noir", handle: "tempest-noir", inStock: false, inStockVariants: [] }],
    });
    expect(withSibling).toContain("Color of this product: Beige/Sable");
    expect(withSibling).toContain("T-shirt Venum Tempest - Noir (out of stock)");
    expect(withSibling).not.toContain("Default Title");

    const alone = formatProductColorContext({
      shopifyProductId: "gid://shopify/Product/1",
      title: "T-shirt Venum Tempest - Beige/Sable",
      handle: "tempest-beige",
      variants: [],
      siblings: [],
    });
    expect(alone).toContain("No other color of this exact product exists in the catalog");
  });
});
