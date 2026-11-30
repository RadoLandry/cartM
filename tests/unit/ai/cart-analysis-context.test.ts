import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../app/db.server", () => ({
  default: { product: { findMany: vi.fn() }, productVariant: { findMany: vi.fn() } },
}));

vi.mock("../../../app/lib/db/queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../app/lib/db/queries")>();
  return { ...actual, getActiveRelationshipsForProduct: vi.fn().mockResolvedValue([]) };
});

import db from "../../../app/db.server";
import { buildCartAnalysisContext, buildCompatibleAddToCartAction, enrichAddActionPreviews } from "../../../app/lib/ai/storefront-chat";
import { makeStorefrontChatRequest } from "../../helpers/storefront-chat-fixtures";

const variant = (id: string, price: number) => ({
  shopifyVariantId: `gid://shopify/ProductVariant/${id}`,
  title: "M",
  imageUrl: null,
  price,
});

const candidate = (id: string, title: string, categoryTags: string[], price: number) => ({
  id: `internal-${id}`,
  shopifyProductId: `gid://shopify/Product/${id}`,
  title,
  description: null,
  handle: `handle-${id}`,
  tags: categoryTags,
  disciplineTags: ["mma"],
  categoryTags,
  productType: null,
  variants: [variant(id, price)],
});

describe("enrichAddActionPreviews", () => {
  beforeEach(() => {
    process.env.STOREFRONT_CHAT_SIGNING_SECRET = "test-signing-secret";
    vi.mocked(db.productVariant.findMany).mockReset();
  });

  it("adds clean title, variant, brand, type, collections, price and a reason to add cards", async () => {
    const input = makeStorefrontChatRequest({ cart: { currencyCode: "EUR", items: [] } });
    const action = buildCompatibleAddToCartAction(input, "Bandes de Boxe Venum Kontact", "gid://shopify/ProductVariant/9", "Khaki / 4 m");

    vi.mocked(db.productVariant.findMany).mockResolvedValueOnce([{
      shopifyVariantId: "gid://shopify/ProductVariant/9",
      title: "Khaki / 4 m",
      price: 29.99,
      compareAtPrice: 54.9,
      product: {
        title: "Bandes de Boxe Venum Kontact",
        vendor: "Venum",
        productType: "Bandes",
        tags: ["wraps"],
        categoryTags: ["wraps", "protection"],
        disciplineTags: ["boxing"],
      },
    }] as never);

    await enrichAddActionPreviews(input, [action], "fr");

    expect(action.preview).toMatchObject({
      productTitle: "Bandes de Boxe Venum Kontact",
      variantTitle: "Khaki / 4 m",
      vendor: "Venum",
      productType: "Bandes",
      discountLabel: "Réduction 45 %",
      reason: "Complète votre panier : protection des mains",
    });
    expect(action.preview?.price).toMatch(/29,99/);
    expect(action.preview?.compareAtPrice).toMatch(/54,90/);
    expect(action.preview?.after).toContain("Add 1 x");
  });

  it("leaves the card unchanged when the variant is unknown", async () => {
    const input = makeStorefrontChatRequest({ cart: { currencyCode: "EUR", items: [] } });
    const action = buildCompatibleAddToCartAction(input, "Produit", "gid://shopify/ProductVariant/404");
    vi.mocked(db.productVariant.findMany).mockResolvedValueOnce([]);

    await enrichAddActionPreviews(input, [action], "en");

    expect(action.preview?.productTitle).toBeUndefined();
  });
});

describe("buildCartAnalysisContext", () => {
  beforeEach(() => {
    process.env.STOREFRONT_CHAT_SIGNING_SECRET = "test-signing-secret";
    vi.mocked(db.product.findMany).mockReset();
  });

  it("flags the quantity and proposes other gear types instead of more t-shirts", async () => {
    const input = makeStorefrontChatRequest({
      cart: {
        currencyCode: "EUR",
        items: [{
          lineId: "l1",
          productId: "gid://shopify/Product/1",
          productTitle: "T-shirt Dry-Tech Venum Tempest - Beige/Sable",
          variantId: "gid://shopify/ProductVariant/11",
          variantTitle: "S",
          quantity: 12,
        }],
      },
    });

    vi.mocked(db.product.findMany)
      .mockResolvedValueOnce([{
        id: "internal-1",
        shopifyProductId: "gid://shopify/Product/1",
        title: "T-shirt Dry-Tech Venum Tempest - Beige/Sable",
        status: "ACTIVE",
        tags: ["t-shirt"],
        disciplineTags: ["mma"],
        categoryTags: ["tops"],
        variants: [],
      }] as never)
      .mockResolvedValueOnce([
        candidate("2", "T-shirt de compression Venum Tempest 2.0", ["tops"], 54.98),
        candidate("3", "Gants MMA Venum Challenger", ["gloves"], 49.99),
        candidate("4", "Bandes de boxe Venum Kontact", ["wraps", "protection"], 12.99),
        candidate("5", "Fightshort Venum Gladiator", ["shorts"], 39.99),
      ] as never);

    const context = await buildCartAnalysisContext(input, "fr");
    const titles = context.products.map((product) => product.title);

    expect(titles).toEqual(expect.arrayContaining([
      "Gants MMA Venum Challenger",
      "Bandes de boxe Venum Kontact",
      "Fightshort Venum Gladiator",
    ]));
    expect(titles).not.toContain("T-shirt de compression Venum Tempest 2.0");
    expect(context.promptLines.join(" ")).toContain("Quantité atypique : 12");
    expect(context.fallbackText).toContain("Il vous manque probablement");
    expect(context.fallbackText).toContain("Gants MMA Venum Challenger");
  });
});
