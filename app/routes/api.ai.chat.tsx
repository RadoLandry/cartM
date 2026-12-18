import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { streamText } from "ai";

import type { CartToolAction, StorefrontChatRequest } from "../lib/ai/schemas";
import { StorefrontChatRequestSchema } from "../lib/ai/schemas";
import {
  buildProductComparisonDataError,
  buildStorefrontChatReply,
  createBudgetOptimizationContext,
  rememberCatalogActionCandidates,
  buildCompatibleAddToCartAction,
  resolveStorefrontChatBehavior,
  resolveCompatibleAddActionProposals,
  isCompatibleDiscoveryQuestion,
  buildCartAnalysisContext,
  enrichAddActionPreviews,
  listCartComplementProducts,
  listRememberedCatalogTitles,
  listRememberedCatalogProducts,
  createProductComparisonContext,
  normalizeBudgetOptimizationResult,
  resolveBudgetOptimizationStreamOutcome,
  normalizeProductComparisonResult,
  setBudgetOptimizationContextError,
  setBudgetOptimizationContextResult,
  setProductComparisonContextError,
  setProductComparisonContextResult,
} from "../lib/ai/storefront-chat";
import { buildStorefrontChatSystemPrompt } from "../lib/ai/prompts";
import { buildUngroundedProductFallback, findUngroundedProductMentions, isProductTitleMentioned } from "../lib/ai/product-grounding";
import {
  CHAT_INTL_LOCALES,
  CHAT_LOCALE_NAMES,
  detectLocaleSignal,
  detectMessageLocale,
  detectRequestedProductKind,
  buildProductKindSearchQuery,
  findShowFollowUpKinds,
  isGearFollowUpReply,
  productKindByKey,
  findPendingProductRequest,
  isColorQuestion,
  isCartAnalysisIntent,
  isGeneralShopIntent,
  isProductSearchIntent,
  isRuleEngineIntent,
  isShopOverviewIntent,
  productMatchesKind,
  toCopyLang,
} from "../lib/ai/chat-intent";
import { formatProductColorContext, pickSiblingVariant } from "../lib/ai/color-context";
import {
  analyzeApparelSizes,
  buildChangeCommands,
  buildSizeConsistencyHighlights,
  extractShopperClothingSize,
  extractShopperMeasurements,
  providesShopperMeasurements,
  variantTitleHasSize,
} from "../lib/ai/size-consistency";
import { getPrimaryModel, isAIAvailable } from "../lib/ai/providers";
import {
  buildBudgetOptimizationSelectionActionProposal,
  buildBudgetOptimizationToolRequest,
  resolveCartToolActionProposal,
  type CartToolClarification,
  buildCompareProductsToolRequest,
  buildComparisonSelectionActionProposal,
  createBudgetOptimizationContextId,
  createComparisonContextId,
  getBudgetOptimizationValidationError,
  getCompareProductsValidationError,
} from "../lib/ai/tools";
import { buildBudgetOptimizationProposal, buildBudgetOptimizationSummary } from "../lib/cart-intelligence/budget-optimization";
import { fetchBudgetOptimizationCandidates, fetchComparisonProducts } from "../lib/shopify/cart";
import {
  assertAllowedStorefrontOrigin,
  verifyStorefrontChatToken,
} from "../lib/shopify/app-proxy";
import { findSimilarProducts, getCustomerProfile, listCatalogOverviewProducts, listInStockVariantsByProduct, listProductColorContexts } from "../lib/db/queries";
import { resolveCustomerProfile, buildProfileKey } from "../lib/cart-intelligence/customer-profile";
import { generateEmbedding } from "../lib/knowledge-graph/embeddings";
import { analyzeKitGaps, buildStarterKit, detectStarterDiscipline, extractShopperWeightKg, isChildProduct, isChildShopper, parseOunces, pickGloveVariant, targetGloveOunces } from "../lib/ai/starter-kit";

const CORS_BASE_HEADERS = {
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
};

function getCorsHeaders(request: Request) {
  const origin = request.headers.get("origin");
  return origin
    ? { ...CORS_BASE_HEADERS, "access-control-allow-origin": origin, vary: "Origin" }
    : CORS_BASE_HEADERS;
}

function encodeSseEvent(payload: unknown) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function buildCompatibleActionIntro(latestMessage: string, count: number) {
  const isFrench = /\b(gants|avec|article|produit|trouve|cherche|recommande|compatible)\b/i.test(latestMessage);
  if (count > 1) {
    return isFrench
      ? `J'ai trouvé ${count} articles compatibles dans le catalogue. Faites défiler les propositions ci-dessous, puis validez le produit à ajouter au panier.`
      : `I found ${count} compatible products in the catalog. Swipe through the options below, then approve the product to add to cart.`;
  }

  return isFrench
    ? "J'ai trouvé un article compatible dans le catalogue. Vérifiez la proposition ci-dessous avant de l'ajouter au panier."
    : "I found a compatible product in the catalog. Review the proposed cart action below before adding it.";
}

// Reflects the deterministic cart mutation actually proposed (changeQuantity,
// swapVariant, addToCart, removeFromCart), so the conversational text never
// contradicts the action card the shopper is asked to confirm.
function buildCartMutationIntroText(action: CartToolAction | null, latestMessage: string) {
  const isFrench = /\b(mets|mettez|mettre|change|changer|modifie|modifier|passe|passer|diminue|augmente|retire|ajoute|remplace|taille|quantite|quantité|exemplaire)\b/i.test(latestMessage);
  // Multi-line previews are listed on the action card; the text stays generic.
  const afterLabel = action?.preview?.after?.includes("\n") ? undefined : action?.preview?.after;
  const quantitySummary = action?.payload.actionType === "swap_variant"
    ? (isFrench ? ` Quantité conservée : ${action.payload.quantity}.` : ` Quantity preserved: ${action.payload.quantity}.`)
    : "";

  return isFrench
    ? (afterLabel
      ? `J'ai préparé la modification suivante : ${afterLabel}.${quantitySummary} Confirmez ci-dessous pour l'appliquer.`
      : "J'ai préparé la modification demandée pour votre panier. Confirmez ci-dessous pour l'appliquer.")
    : (afterLabel
      ? `I prepared the following cart change: ${afterLabel}.${quantitySummary} Confirm below to apply it.`
      : "I prepared the requested cart change. Confirm below to apply it.");
}

function buildCartClarificationText(clarification: CartToolClarification, conversationText: string) {
  const isFrench = /\b(taille|remplace|mets|passe|pantalon|quantit[eé])\b/i.test(conversationText)
    || detectMessageLocale(conversationText) === "fr";
  const product = clarification.productTitle || (isFrench ? "cet article" : "this item");
  const size = clarification.requestedSize?.toUpperCase();
  switch (clarification.code) {
    case "SIZE_REQUIRED":
      return isFrench
        ? "Quelle taille souhaitez-vous pour cet article ? Votre panier reste inchangé."
        : "Which size would you like for this item? Your cart is unchanged.";
    case "TARGET_REQUIRED":
      return isFrench
        ? `Je ne peux pas identifier une seule ligne du panier pour ce changement${size ? ` en taille ${size}` : ""}. Précisez le nom complet et la taille actuelle de l'article. Votre panier reste inchangé.`
        : `I cannot identify a single cart line for the change${size ? ` to size ${size}` : ""}. Please specify the full product name and current size. Your cart is unchanged.`;
    case "MIXED_CHANGES":
      return isFrench
        ? `Souhaitez-vous changer la taille de ${product} en conservant sa quantité, ou modifier aussi la quantité ? Votre panier reste inchangé.`
        : `Would you like to change the size of ${product} keeping its quantity, or also change the quantity? Your cart is unchanged.`;
    case "VARIANT_UNRESOLVED":
      return isFrench
        ? `Je ne peux pas confirmer une variante disponible de ${product}${size ? ` en taille ${size}` : ""} en conservant les autres options. Votre panier et sa quantité restent inchangés. Vérifiez la disponibilité sur la fiche produit ou indiquez une autre taille.`
        : `I cannot confirm an available variant of ${product}${size ? ` in size ${size}` : ""} with the other options unchanged. Your cart and quantity are unchanged. Check availability on the product page or request another size.`;
  }
}

type CatalogProduct = Awaited<ReturnType<typeof findSimilarProducts>>[number];

function formatCatalogContextProduct(product: CatalogProduct, currencyCode: string, formatLocale: string) {
  const parts: string[] = [product.title, `ProductRef: ${product.shopifyProductId}`];
  if (product.productType) parts.push(`Type: ${product.productType}`);
  if (product.disciplineTags.length > 0) parts.push(`Discipline: ${product.disciplineTags.join(", ")}`);
  if (product.categoryTags.length > 0) parts.push(`Category: ${product.categoryTags.join(", ")}`);
  if (product.price && product.price > 0) {
    parts.push(`Price: ${new Intl.NumberFormat(formatLocale, { style: "currency", currency: currencyCode }).format(product.price)}`);
  }
  if (product.shopifyVariantId) parts.push(`VariantRef: ${product.shopifyVariantId}`);
  if (product.description) parts.push(product.description.slice(0, 200));
  return parts.join(" | ");
}

function normalizeCatalogText(value: string) {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
}

function catalogTitleTokens(value: string) {
  return new Set(normalizeCatalogText(value).split(/[^a-z0-9]+/).filter((token) => token.length >= 4));
}

function isLikelyAlreadyInCart(
  product: Awaited<ReturnType<typeof findSimilarProducts>>[number],
  cartItems: StorefrontChatRequest["cart"]["items"],
) {
  const productTitle = normalizeCatalogText(product.title);
  const productTokens = catalogTitleTokens(product.title);

  return cartItems.some((item) => {
    if (product.shopifyProductId === item.productId) {
      return true;
    }

    const cartTitle = normalizeCatalogText(item.productTitle ?? "");
    if (!cartTitle) {
      return false;
    }

    if (productTitle.includes(cartTitle) || cartTitle.includes(productTitle)) {
      return true;
    }

    const cartTokens = catalogTitleTokens(cartTitle);
    let overlap = 0;
    for (const token of cartTokens) {
      if (productTokens.has(token)) {
        overlap += 1;
      }
    }

    return overlap >= Math.max(3, Math.ceil(cartTokens.size * 0.65));
  });
}

const APPAREL_PRODUCT_KINDS = new Set(["shorts", "pants", "tops", "rashguard", "gi"]);
const KIDS_REQUEST_RE = /\b(?:enfants?|kids?|junior|juniors|children|child)\b/i;

type PendingGloveRequest = NonNullable<ReturnType<typeof findPendingProductRequest>>;

// The shopper asked for gloves, then answered the assistant's sizing question with height/weight.
function findPendingGloveRequest(messages: StorefrontChatRequest["messages"]): PendingGloveRequest | null {
  const latest = messages[messages.length - 1]?.content ?? "";
  if (!providesShopperMeasurements(latest)) return null;
  const pending = findPendingProductRequest(messages);
  return pending?.kind.key === "gloves" ? pending : null;
}

const MAX_PRODUCT_SUGGESTIONS = 10;
const GLOVES_KIND = detectRequestedProductKind("gants")!;

// Gloves for an adult: each glove product is pointed at the in-stock variant closest to the ounce weight
// matching the shopper's body weight (12 oz by default); gloves only sold in children's weights are dropped.
// Other products pass through unchanged.
async function adaptGlovesForAdult(input: StorefrontChatRequest, products: CatalogProduct[], userTexts: string[]) {
  const weightKg = extractShopperWeightKg(userTexts);
  const targetOz = targetGloveOunces(weightKg);
  const isGlove = (product: CatalogProduct) => productMatchesKind(GLOVES_KIND, [product.title, product.productType ?? "", ...product.categoryTags].join(" "));
  const variantsByProduct = await listInStockVariantsByProduct(input.shop, products.filter(isGlove).map((product) => product.shopifyProductId));

  const sizeNotes = new Map<string, string>();
  const candidates: CatalogProduct[] = [];
  for (const product of products) {
    if (!isGlove(product)) {
      candidates.push(product);
      continue;
    }
    const variants = variantsByProduct.get(product.shopifyProductId) ?? [];
    const ounces = variants.map((variant) => parseOunces(variant.title)).filter((oz): oz is number => oz !== null);
    if (ounces.length > 0 && ounces.every((oz) => oz < 10)) continue;

    const variant = pickGloveVariant(variants, targetOz);
    if (!variant) {
      candidates.push(product);
      continue;
    }
    sizeNotes.set(
      product.shopifyProductId,
      `Suggested variant ${variant.title} (closest in-stock to ${targetOz} oz); other in-stock variants: ${variants.map((option) => option.title).join(", ")}`,
    );
    candidates.push({
      ...product,
      shopifyVariantId: variant.shopifyVariantId,
      variantTitle: variant.title,
      variantImageUrl: variant.imageUrl ?? product.variantImageUrl,
      price: variant.price ?? product.price ?? null,
    });
  }

  const gloveSummary = `Recommended adult glove weight: ${targetOz} oz${weightKg ? ` for ${weightKg} kg` : " (default for an adult; ask for body weight to refine)"}. Each glove product below is already set to the in-stock variant closest to it; never recommend 8 oz gloves to an adult.`;
  return { candidates, sizeNotes, gloveSummary, hadGloves: products.some(isGlove) };
}

async function searchAdultGloves(input: StorefrontChatRequest, products: CatalogProduct[], userTexts: string[]) {
  const adapted = await adaptGlovesForAdult(input, products, userTexts);
  return {
    candidates: adapted.candidates,
    sizeNotes: adapted.sizeNotes,
    summaryLine: adapted.candidates.length > 0
      ? adapted.gloveSummary
      : "No catalog gloves in an adult weight (10 oz or more) are in stock. Say so honestly instead of recommending children's gloves.",
  };
}

// Gloves for a shopper whose body weight is now known: the product already suggested comes first.
async function searchGlovesForShopper(
  input: StorefrontChatRequest,
  pending: PendingGloveRequest,
  userTexts: string[],
  excludeProductIds: string[],
) {
  const search = await searchRequestedProducts(input, pending.request, userTexts, excludeProductIds);
  const weightKg = extractShopperWeightKg(userTexts);
  const previousReply = normalizeCatalogText(pending.assistantReply);
  const candidates = [...search.candidates].sort((left, right) => (
    Number(previousReply.includes(normalizeCatalogText(right.title))) - Number(previousReply.includes(normalizeCatalogText(left.title)))
  ));

  return {
    candidates,
    sizeNotes: search.sizeNotes,
    summaryLine: `The shopper just answered your sizing question (${weightKg ? `${weightKg} kg` : "weight unknown"}) after asking for gloves to match their cart. ${search.summaryLine ?? ""}`.trim(),
  };
}

// Catalog lookup for "do you have shorts in my size?": products of the requested type, with the
// shopper's stated clothing size checked against in-stock variants so the answer is grounded.
async function searchRequestedProducts(
  input: StorefrontChatRequest,
  latestMessage: string,
  userTexts: string[],
  excludeProductIds: string[],
  kindOverride?: ReturnType<typeof detectRequestedProductKind>,
  maxResults = MAX_PRODUCT_SUGGESTIONS,
) {
  const kind = kindOverride ?? detectRequestedProductKind(latestMessage);
  const embedding = await generateEmbedding(kind ? buildProductKindSearchQuery(kind, latestMessage) : latestMessage);
  const found = await findSimilarProducts(input.shop, embedding, kind ? 80 : 24, excludeProductIds);
  const wantsKids = KIDS_REQUEST_RE.test(userTexts.join(" "));
  const matching = found
    .filter((product) => !kind
      || productMatchesKind(kind, [product.title, product.productType ?? "", ...product.categoryTags].join(" ")))
    .filter((product) => wantsKids || !isChildProduct(product))
    .sort((left, right) => Number(Boolean(right.shopifyVariantId)) - Number(Boolean(left.shopifyVariantId)))
    .slice(0, maxResults);

  const sizeNotes = new Map<string, string>();
  if (matching.length === 0) {
    return {
      candidates: [] as CatalogProduct[],
      sizeNotes,
      summaryLine: "No catalog product of the requested type was found. Say so honestly and offer related categories instead of inventing products.",
    };
  }

  if (kind?.key === "gloves" && !wantsKids) {
    return searchAdultGloves(input, matching, userTexts);
  }

  const shopperSize = kind && APPAREL_PRODUCT_KINDS.has(kind.key) ? extractShopperClothingSize(input.messages) : undefined;
  if (!shopperSize) {
    return { candidates: matching, sizeNotes, summaryLine: undefined };
  }

  const variantsByProduct = await listInStockVariantsByProduct(input.shop, matching.map((product) => product.shopifyProductId));
  const resolved = matching.map((product): { product: CatalogProduct; available: boolean } => {
    const inStock = variantsByProduct.get(product.shopifyProductId) ?? [];
    const variant = inStock.find((option) => variantTitleHasSize(option.title, shopperSize));
    if (variant) {
      sizeNotes.set(product.shopifyProductId, `Size ${shopperSize}: IN STOCK (variant ${variant.title})`);
      return {
        available: true,
        product: {
          ...product,
          shopifyVariantId: variant.shopifyVariantId,
          variantTitle: variant.title,
          variantImageUrl: variant.imageUrl ?? product.variantImageUrl,
          price: variant.price ?? product.price ?? null,
        },
      };
    }
    sizeNotes.set(
      product.shopifyProductId,
      `Size ${shopperSize}: NOT available${inStock.length > 0 ? `; in-stock variants: ${inStock.map((option) => option.title).join(", ")}` : "; no variant in stock"}`,
    );
    return { available: false, product: { ...product, shopifyVariantId: null } };
  });
  resolved.sort((a, b) => Number(b.available) - Number(a.available));

  return {
    candidates: resolved.map((entry) => entry.product),
    sizeNotes,
    summaryLine: `The shopper stated clothing size ${shopperSize}. Report availability in that size for each product below; only products marked IN STOCK can be added to the cart.`,
  };
}

function buildProductSuggestionIntro(conversationText: string, count: number) {
  const french = detectMessageLocale(conversationText) === "fr";
  if (french) {
    return count > 1
      ? `Voici ${count} produits de la boutique qui correspondent à votre demande. Consultez les photos ci-dessous, puis ajoutez celui qui vous convient au panier.`
      : "Voici un produit de la boutique qui correspond à votre demande. Consultez la photo ci-dessous, puis ajoutez-le au panier si vous le souhaitez.";
  }
  return count > 1
    ? `Here are ${count} products from the shop that match your request. Check the photos below, then add the one you like to your cart.`
    : "Here is a product from the shop that matches your request. Check the photo below, then add it to your cart if you like.";
}

// The shopper answered "what is your size/weight?" after the assistant named gear to look for: answer
// about that gear first (glove weight when gloves are involved), then flag cart apparel sizes that
// do not fit the same measurements.
function buildSizingFollowUpGuidance(input: StorefrontChatRequest) {
  const lang = toCopyLang(detectMessageLocale(input.messages.filter((message) => message.role === "user").map((message) => message.content).join(" ")));
  const analysis = analyzeApparelSizes(input.cart.items, extractShopperMeasurements(input.messages));
  const lines = [
    "The shopper's last message (height/weight) answers your earlier sizing question about the gear they are looking for. Do not treat it as a cart review and never ask again for height or weight.",
    "Lead with the recommendation for that gear: for gloves the ounce weight with the body-weight reasoning; name the exact titles of the catalog products provided (with the in-stock variant suggested) and say their add-to-cart cards are shown below. Give your verdict first, then at most two short reasons.",
  ];
  if (analysis && analysis.issueCount > 0) {
    const issues = analysis.lines.filter((line) => line.fit !== "ok" && line.fit !== "unknown");
    const commands = buildChangeCommands(analysis, lang);
    lines.push(
      `After that advice, add ONE short separate note about the cart sizing, because their measurements (${analysis.measurements.heightCm ?? "?"} cm, ${analysis.measurements.weightKg ?? "?"} kg) do not match: ${buildSizeConsistencyHighlights({ ...analysis, lines: issues }, lang).join(" ")}`,
      commands.length > 0 ? `Tell them they can fix it by saying for example ${commands.join(" or ")}, and that it is an estimate from a generic size chart (check the brand's size guide). Do not claim the cart was changed.` : "",
    );
  }
  return lines.filter(Boolean);
}

async function retrieveCatalogContextForChat(
  input: StorefrontChatRequest,
  presetInput?: CatalogProduct[],
  // Gear types the answer must show products for (follow-up replies, missing essentials).
  forcedKinds?: NonNullable<ReturnType<typeof productKindByKey>>[] | null,
) {
  const latestMessage = input.messages[input.messages.length - 1]?.content ?? "";
  const aiAvailable = isAIAvailable();
  const showKinds = forcedKinds && forcedKinds.length > 0 ? forcedKinds : null;
  const presetCandidates = showKinds ? undefined : presetInput;
  const pendingGloves = presetCandidates ? null : findPendingGloveRequest(input.messages);
  const isProductRequest = isProductSearchIntent(latestMessage) || Boolean(pendingGloves) || Boolean(showKinds);
  // Without the AI provider only the knowledge-graph recommendations can serve a product request.
  if (!latestMessage.trim() || (!aiAvailable && !isProductRequest && !presetCandidates)) {
    return undefined;
  }

  const cartContextText = input.cart.items
    .map((item) => `${item.productTitle ?? item.productId} ${item.variantTitle ?? ""}`.trim())
    .join("; ");
  const cartProductIds = input.cart.items.map((item) => item.productId);

  try {
    let candidates: CatalogProduct[];
    let starterKitLines: string[] | undefined;
    let sizeNotes = new Map<string, string>();
    let searchSummaryLine: string | undefined;
    const userTexts = input.messages.filter((message) => message.role === "user").map((message) => message.content);
    const starterDiscipline = aiAvailable && !presetCandidates && !showKinds && isGeneralShopIntent(latestMessage) && !isShopOverviewIntent(latestMessage)
      && !isChildShopper(userTexts)
      ? detectStarterDiscipline(userTexts)
      : null;
    const starterKit = starterDiscipline
      ? await buildStarterKit({
          shop: input.shop,
          discipline: starterDiscipline,
          lang: toCopyLang(detectMessageLocale(latestMessage)),
          weightKg: extractShopperWeightKg(userTexts),
          excludeProductIds: cartProductIds,
          isCartProduct: (product) => isLikelyAlreadyInCart(product, input.cart.items),
        }).catch(() => undefined)
      : undefined;
    if (!aiAvailable && !presetCandidates) {
      candidates = [];
    } else if (starterKit) {
      const kitFormatLocale = CHAT_INTL_LOCALES[detectMessageLocale(latestMessage)];
      candidates = starterKit.items.flatMap((item) => (item.product ? [item.product] : []));
      starterKitLines = starterKit.items.map((item) => (
        item.product
          ? `${item.label}: ${formatCatalogContextProduct(item.product, input.cart.currencyCode, kitFormatLocale)}${item.product.variantTitle ? ` | Suggested size/variant: ${item.product.variantTitle}` : ""}`
          : `${item.label}: NO suitable in-stock product found in the catalog`
      ));
      if (starterKit.targetOunces) {
        starterKitLines.push(`Recommended glove weight for this shopper: ${starterKit.targetOunces} oz${extractShopperWeightKg(userTexts) ? "" : " (default for an adult beginner; adjust with body weight)"}`);
      }
    } else if (presetCandidates) {
      const adapted = await adaptGlovesForAdult(input, presetCandidates, userTexts);
      candidates = adapted.candidates;
      sizeNotes = adapted.sizeNotes;
      searchSummaryLine = adapted.hadGloves ? adapted.gloveSummary : undefined;
    } else if (pendingGloves) {
      const search = await searchGlovesForShopper(input, pendingGloves, userTexts, cartProductIds);
      candidates = search.candidates;
      sizeNotes = search.sizeNotes;
      searchSummaryLine = search.summaryLine;
    } else if (showKinds) {
      // The result cap is shared out between the types, the highest-priority ones getting the extra slots.
      const baseCount = Math.floor(MAX_PRODUCT_SUGGESTIONS / showKinds.length);
      const extraSlots = MAX_PRODUCT_SUGGESTIONS % showKinds.length;
      const searches = await Promise.all(showKinds.map((kind, index) => (
        searchRequestedProducts(input, userTexts.join(" "), userTexts, cartProductIds, kind, Math.max(1, baseCount + (index < extraSlots ? 1 : 0)))
      )));
      candidates = searches.flatMap((search) => search.candidates)
        .filter((product, index, all) => all.findIndex((other) => other.shopifyProductId === product.shopifyProductId) === index);
      for (const search of searches) {
        search.sizeNotes.forEach((note, productId) => sizeNotes.set(productId, note));
      }
      const missingKinds = showKinds.filter((_, index) => searches[index]!.candidates.length === 0).map((kind) => kind.key);
      searchSummaryLine = [
        "Catalog products for the gear types in question are listed below, grouped by type. Present them briefly, type by type, and say the add-to-cart cards are shown below; do not hold them back behind a question.",
        ...(missingKinds.length > 0 ? [`No in-stock catalog product was found for: ${missingKinds.join(", ")}; say so honestly for those only.`] : []),
        ...searches.filter((search) => search.candidates.length > 0).map((search) => search.summaryLine ?? ""),
      ].filter(Boolean).join(" ");
    } else if (isShopOverviewIntent(latestMessage)) {
      candidates = await listCatalogOverviewProducts(input.shop);
    } else if (isProductSearchIntent(latestMessage)) {
      const search = await searchRequestedProducts(input, latestMessage, userTexts, cartProductIds);
      candidates = search.candidates;
      sizeNotes = search.sizeNotes;
      searchSummaryLine = search.summaryLine;
    } else {
      const searchText = isGeneralShopIntent(latestMessage)
        ? latestMessage
        : `${latestMessage}\nCart: ${cartContextText}`;
      const queryEmbedding = await generateEmbedding(searchText);
      const vectorCandidates = await findSimilarProducts(input.shop, queryEmbedding, 8, cartProductIds);
      const complements = isCompatibleDiscoveryQuestion(latestMessage)
        ? await listCartComplementProducts(input)
        : [];
      const seenProductIds = new Set<string>();
      candidates = [...complements, ...vectorCandidates].filter((product) => {
        if (seenProductIds.has(product.shopifyProductId)) return false;
        seenProductIds.add(product.shopifyProductId);
        return true;
      });
    }
    let similarProducts = candidates
      .filter((product) => !isLikelyAlreadyInCart(product, input.cart.items))
      .slice(0, isProductRequest || presetCandidates ? MAX_PRODUCT_SUGGESTIONS : 6);
    // A product request must always end with purchasable suggestions: when the search found none,
    // fall back to the knowledge-graph complements of the cart, restricted to the requested type.
    if (isProductRequest && !similarProducts.some((product) => product.shopifyVariantId)) {
      const requestedKinds = showKinds ?? [detectRequestedProductKind(pendingGloves?.request ?? latestMessage)].filter((kind) => kind !== null);
      const graphProducts = (await listCartComplementProducts(input).catch(() => []))
        .filter((product) => product.shopifyVariantId
          && (requestedKinds.length === 0
            || requestedKinds.some((kind) => productMatchesKind(kind, [product.title, product.productType ?? "", ...product.categoryTags].join(" ")))));
      if (graphProducts.length > 0) {
        similarProducts = graphProducts;
        searchSummaryLine = undefined;
        sizeNotes = new Map();
      }
    }
    rememberCatalogActionCandidates({
      shop: input.shop,
      sessionKey: input.sessionKey,
      candidates: similarProducts
        .filter((product) => product.shopifyVariantId)
        .map((product) => ({
          shopifyProductId: product.shopifyProductId,
          title: product.title,
          variantId: product.shopifyVariantId!,
          ...(product.variantTitle ? { variantTitle: product.variantTitle } : {}),
          ...(product.variantImageUrl ? { imageUrl: product.variantImageUrl } : {}),
          ...(product.handle ? { productHandle: product.handle } : {}),
        })),
    });
    const formatLocale = CHAT_INTL_LOCALES[detectMessageLocale(latestMessage)];
    if (starterKit && starterKitLines) {
      return { lines: starterKitLines, products: similarProducts, starterKit: true as const };
    }
    return similarProducts.length > 0 || searchSummaryLine
      ? {
          lines: [
            ...(searchSummaryLine ? [searchSummaryLine] : []),
            ...similarProducts.map((product) => {
              const note = sizeNotes.get(product.shopifyProductId);
              const line = formatCatalogContextProduct(product, input.cart.currencyCode, formatLocale);
              return note ? `${line} | ${note}` : line;
            }),
          ],
          products: similarProducts,
          starterKit: false as const,
        }
      : undefined;
  } catch {
    return undefined;
  }
}

// Resolves the product(s) a color question refers to: those named in the last assistant
// reply first, then cart items, then the retrieved catalog candidates.
async function retrieveColorContextForChat(input: StorefrontChatRequest, catalogProducts: CatalogProduct[]) {
  const lastAssistantReply = [...input.messages]
    .reverse()
    .find((message) => message.role === "assistant")?.content.toLowerCase() ?? "";
  const discussedIds = listRememberedCatalogProducts(input.shop, input.sessionKey)
    .filter((product) => lastAssistantReply.includes(product.title.toLowerCase()))
    .map((product) => product.shopifyProductId);
  const focusIds = Array.from(new Set([
    ...discussedIds,
    ...input.cart.items.map((item) => item.productId),
    ...catalogProducts.map((product) => product.shopifyProductId),
  ].filter(Boolean))).slice(0, 4);

  try {
    const byId = new Map((await listProductColorContexts(input.shop, focusIds))
      .map((context) => [context.shopifyProductId, context]));
    const contexts = focusIds
      .map((id) => byId.get(id) ?? byId.get(`gid://shopify/Product/${id.match(/\d+/)?.[0] ?? id}`))
      .filter((context): context is NonNullable<typeof context> => Boolean(context));
    if (contexts.length === 0) {
      return undefined;
    }

    // Add-to-cart offers only target the primary product's other in-stock colors.
    const digitsOf = (value: string) => value.match(/\d+/)?.[0] ?? value;
    const primary = contexts[0]!;
    const cartProductDigits = new Set(input.cart.items.map((item) => digitsOf(item.productId)));
    const preferredVariantTitle = input.cart.items
      .find((item) => digitsOf(item.productId) === digitsOf(primary.shopifyProductId))?.variantTitle;
    const colorOffers = primary.siblings
      .filter((sibling) => !cartProductDigits.has(digitsOf(sibling.shopifyProductId)))
      .flatMap((sibling) => {
        const variant = pickSiblingVariant(sibling, preferredVariantTitle);
        return variant ? [{ title: sibling.title, handle: sibling.handle, variant }] : [];
      })
      .slice(0, 3);

    return {
      lines: contexts.map(formatProductColorContext),
      titles: contexts.flatMap((context) => [context.title, ...context.siblings.map((sibling) => sibling.title)]),
      offers: colorOffers,
    };
  } catch {
    return undefined;
  }
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const body = await request.json().catch(() => null);
  const parsed = StorefrontChatRequestSchema.safeParse(body);

  if (!parsed.success) {
    return Response.json(
      {
        ok: false,
        error: parsed.error.flatten(),
      },
      { status: 400, headers: getCorsHeaders(request) },
    );
  }

  const verification = verifyStorefrontChatToken(parsed.data.streamToken);

  if (!verification.ok) {
    return Response.json(
      {
        ok: false,
        error: {
          code: verification.code,
          message: verification.message,
        },
      },
      {
        status: verification.code === "TOKEN_EXPIRED" ? 401 : 403,
        headers: getCorsHeaders(request),
      },
    );
  }

  if (
    verification.payload.shop !== parsed.data.shop
    || verification.payload.sessionKey !== parsed.data.sessionKey
    || verification.payload.cartId !== parsed.data.cart.cartId
  ) {
    return Response.json(
      {
        ok: false,
        error: {
          code: "INVALID_TOKEN_SCOPE",
          message: "Chat token scope does not match the request.",
        },
      },
      { status: 403, headers: getCorsHeaders(request) },
    );
  }

  const originCheck = assertAllowedStorefrontOrigin(request, parsed.data.shop);

  if (!originCheck.ok) {
    return Response.json(
      {
        ok: false,
        error: {
          code: originCheck.code,
          message: originCheck.message,
        },
      },
      { status: 403, headers: getCorsHeaders(request) },
    );
  }

  const behaviorResolution = await resolveStorefrontChatBehavior(parsed.data.shop);

  const sessionId = verification.payload.sessionKey.startsWith("chat_")
    ? verification.payload.sessionKey.slice(5)
    : undefined;
  const storedRecord = sessionId
    ? await getCustomerProfile(parsed.data.shop, undefined, sessionId).catch(() => null)
    : null;
  const storedProfile = storedRecord
    ? {
        profileKey: buildProfileKey(storedRecord.shop, storedRecord.shopifyCustomerId, storedRecord.sessionId),
        shop: storedRecord.shop,
        shopifyCustomerId: storedRecord.shopifyCustomerId,
        sessionId: storedRecord.sessionId,
        sizeProfile: storedRecord.sizeProfile,
        disciplineProfile: storedRecord.disciplineProfile,
        explicitProfile: storedRecord.explicitProfile,
        purchaseSummary: storedRecord.purchaseSummary,
        behaviorSummary: storedRecord.behaviorSummary,
        confidenceSummary: storedRecord.confidenceSummary,
        lastActiveAt: storedRecord.lastActiveAt,
      }
    : null;
  const resolvedProfile = resolveCustomerProfile({
    shop: parsed.data.shop,
    sessionId,
    storedProfile,
  });

  const budgetValidationError = getBudgetOptimizationValidationError(parsed.data);
  const budgetRequest = buildBudgetOptimizationToolRequest(parsed.data);
  const isBudgetRequest = Boolean(budgetRequest || budgetValidationError);
  const budgetFrench = /\b(mon|maximum|propose|sans|panier|euros)\b/i.test(parsed.data.messages.at(-1)?.content ?? "");
  let budgetReplyText = budgetFrench ? "Le plan budgetaire ne peut pas etre calcule. Verifiez le budget et actualisez le panier." : "The budget plan could not be calculated. Check the target and refresh your cart.";
  const compatibleActionProposals = isBudgetRequest ? [] : await resolveCompatibleAddActionProposals(parsed.data);
  const guidanceReply = isBudgetRequest ? { text: "", guidanceBlocks: [] } : await buildStorefrontChatReply(parsed.data, behaviorResolution.config);
  const comparisonValidationError = getCompareProductsValidationError(parsed.data);
  const comparisonRequest = buildCompareProductsToolRequest(parsed.data);
  const comparisonParts = [] as Array<{ type: string; [key: string]: unknown }>;
  let comparisonActionProposal: ReturnType<typeof buildComparisonSelectionActionProposal> | null = null;
  const budgetParts = [] as Array<{ type: string; [key: string]: unknown }>;
  let budgetActionProposal: ReturnType<typeof buildBudgetOptimizationSelectionActionProposal> | null = null;

  if (comparisonValidationError) {
    comparisonParts.push({
      type: "comparison.error",
      error: {
        comparisonContextId: "comparison-validation",
        code: comparisonValidationError.code,
        message: comparisonValidationError.message,
        retryable: true,
        suggestedNextStep: comparisonValidationError.suggestedNextStep,
      },
    });
  }

  if (budgetValidationError) {
    budgetParts.push({
      type: "budget-optimization.error",
      error: {
        optimizationContextId: "budget-validation",
        code: budgetValidationError.code,
        message: budgetValidationError.message,
        retryable: true,
        suggestedNextStep: budgetValidationError.suggestedNextStep,
      },
    });
  }

  if (budgetRequest && !budgetValidationError) {
    const optimizationContextId = createBudgetOptimizationContextId(budgetRequest.requestId);
    createBudgetOptimizationContext({
      optimizationContextId,
      request: budgetRequest,
    });

    budgetParts.push({
      type: "budget-optimization.proposed",
      optimization: {
        optimizationContextId,
        request: budgetRequest,
      },
    });

    const candidateFetch = await fetchBudgetOptimizationCandidates({
      shop: budgetRequest.shop,
      request: budgetRequest,
      cart: parsed.data.cart,
    });

    if (candidateFetch.pricingUnavailable || (candidateFetch.items.length === 0 && candidateFetch.baselineSubtotal > budgetRequest.targetBudgetAmount)) {
      budgetReplyText = candidateFetch.pricingUnavailable
        ? (budgetFrench ? "Les prix remises du panier sont absents ou incoherents. Actualisez le panier avant de demander un plan budgetaire. Aucun changement propose." : "Discounted cart prices are missing or inconsistent. Refresh the cart before requesting a budget plan. No changes proposed.")
        : (budgetFrench ? "Aucun changement ne permet de respecter ce budget sans risquer de retirer une protection necessaire. Aucun changement propose." : "No eligible changes can meet this budget without risking necessary protection. No changes proposed.");
      const budgetError = {
        optimizationContextId,
        code: "NO_ELIGIBLE_CANDIDATES" as const,
        message: budgetReplyText,
        retryable: true,
        suggestedNextStep: candidateFetch.pricingUnavailable ? "Refresh your cart to retrieve current prices." : "Review your budget or clarify which non-protective items are optional.",
      };

      setBudgetOptimizationContextError({
        optimizationContextId,
        error: budgetError,
      });

      budgetParts.push({
        type: "budget-optimization.error",
        error: budgetError,
      });
    } else {
      const budgetResult = normalizeBudgetOptimizationResult(buildBudgetOptimizationProposal({
        optimizationContextId,
        requestId: budgetRequest.requestId,
        baselineSubtotal: candidateFetch.baselineSubtotal,
        targetBudgetAmount: budgetRequest.targetBudgetAmount,
        candidates: candidateFetch.items,
        fetchedAt: candidateFetch.fetchedAt,
      }));

      const streamOutcome = resolveBudgetOptimizationStreamOutcome({
        optimizationContextId,
        result: budgetResult,
      });

      if (streamOutcome.kind === "error") {
        budgetReplyText = budgetFrench ? "Le budget ne peut pas etre atteint avec les changements sans risque disponibles. Aucun changement propose." : streamOutcome.error.message;
        setBudgetOptimizationContextError({
          optimizationContextId,
          error: streamOutcome.error,
        });

        budgetParts.push({
          type: "budget-optimization.error",
          error: streamOutcome.error,
        });
      } else {
        budgetReplyText = buildBudgetOptimizationSummary(budgetResult, parsed.data.cart, budgetFrench);
        setBudgetOptimizationContextResult({
          optimizationContextId,
          result: budgetResult,
        });

        budgetParts.push({
          type: "budget-optimization.result",
          optimization: { ...budgetResult, summary: budgetReplyText },
        });

        budgetActionProposal = buildBudgetOptimizationSelectionActionProposal({
          shop: parsed.data.shop,
          sessionKey: parsed.data.sessionKey,
          cartId: parsed.data.cart.cartId,
          optimization: budgetResult,
          summary: budgetReplyText,
          cart: parsed.data.cart,
        });
      }
    }
  }

  if (comparisonRequest && !comparisonValidationError) {
    const comparisonContextId = createComparisonContextId(comparisonRequest.requestId);
    createProductComparisonContext({
      comparisonContextId,
      request: comparisonRequest,
    });

    comparisonParts.push({
      type: "comparison.proposed",
      comparison: {
        comparisonContextId,
        request: comparisonRequest,
      },
    });

    const comparisonFetch = await fetchComparisonProducts({
      shop: comparisonRequest.shop,
      productRefs: comparisonRequest.productRefs,
      cart: parsed.data.cart,
    });

    const dataError = buildProductComparisonDataError({
      comparisonContextId,
      requestedRefs: comparisonRequest.productRefs,
      snapshots: comparisonFetch.items,
    });

    if (dataError) {
      setProductComparisonContextError({
        comparisonContextId,
        error: dataError,
      });

      comparisonParts.push({
        type: "comparison.error",
        error: dataError,
      });
    } else if (comparisonFetch.items.length >= 2) {
      const comparisonResult = normalizeProductComparisonResult({
        comparisonContextId,
        request: comparisonRequest,
        fetchedAt: comparisonFetch.fetchedAt,
        snapshots: comparisonFetch.items,
      });

      setProductComparisonContextResult({
        comparisonContextId,
        result: comparisonResult,
      });

      comparisonParts.push({
        type: "comparison.result",
        comparison: comparisonResult,
      });

      comparisonActionProposal = buildComparisonSelectionActionProposal({
        shop: parsed.data.shop,
        sessionKey: parsed.data.sessionKey,
        cartId: parsed.data.cart.cartId,
        comparison: comparisonResult,
      });
    } else {
      const comparisonError = {
        comparisonContextId,
        code: "INSUFFICIENT_PRODUCTS" as const,
        message: "Please select at least two products to compare.",
        retryable: true,
        suggestedNextStep: "Add one more distinct product and ask to compare again.",
      };

      setProductComparisonContextError({
        comparisonContextId,
        error: comparisonError,
      });

      comparisonParts.push({
        type: "comparison.error",
        error: comparisonError,
      });
    }
  }

  const cartResolution = isBudgetRequest || compatibleActionProposals.length > 0
    ? { status: "no_action" as const }
    : await resolveCartToolActionProposal(parsed.data);
  const cartClarification = cartResolution.status === "clarification" ? cartResolution.clarification : null;
  const cartActionProposals = compatibleActionProposals.length > 0
    ? compatibleActionProposals
    : cartResolution.status === "proposed" ? [cartResolution.action] : [];
  const toolActionEvents = [...cartActionProposals, comparisonActionProposal, budgetActionProposal]
    .filter((action): action is NonNullable<typeof action> => Boolean(action))
    .map((action) => ({
      type: "tool-action-proposed" as const,
      action,
    }));
  const toolActionStatusEvents = toolActionEvents.map((event) => ({
    type: "tool-action-status" as const,
    actionId: event.action.actionId,
    status: "proposed" as const,
    summary: "Awaiting shopper confirmation.",
  }));

  const messageId = `${parsed.data.sessionKey}-assistant-${parsed.data.messages.length}`;
  const aiEnabled = isAIAvailable();
  const latestRawMessage = parsed.data.messages[parsed.data.messages.length - 1]?.content ?? "";
  const latestMessage = latestRawMessage.toLowerCase();
  const conversationLanguageText = parsed.data.messages.filter((message) => message.role === "user")
    .map((message) => message.content).join(" ");
  const shopperTexts = parsed.data.messages.filter((message) => message.role === "user").map((message) => message.content);
  const cartTitles = parsed.data.cart.items.map((item) => item.productTitle ?? "");
  const analysisLang = toCopyLang(detectMessageLocale(conversationLanguageText));
  const isGearReply = isGearFollowUpReply(parsed.data.messages);
  // The essentials list comes from the shopper's discipline, so it stays complete over the whole
  // exchange ("what is missing?" then "beginner" / "show me" / "oui") instead of whatever the last text named.
  const continuesCartAnalysis = isGearReply
    && parsed.data.messages.slice(0, -1).some((message) => message.role === "user" && isCartAnalysisIntent(message.content));
  const kitGaps = parsed.data.cart.items.length > 0 && (isCartAnalysisIntent(latestRawMessage) || continuesCartAnalysis)
    ? analyzeKitGaps(cartTitles, shopperTexts, analysisLang)
    : null;
  const kitKinds = kitGaps
    ? kitGaps.missing.flatMap((key) => productKindByKey(key) ?? [])
    : [];
  const showFollowUpKinds = isGearReply
    ? (continuesCartAnalysis && kitKinds.length > 0 ? kitKinds : findShowFollowUpKinds(parsed.data.messages, cartTitles))
    : null;
  // "oui" to an offer to show gear is not a cart confirmation; it continues the product search.
  const isConfirmationReply = !showFollowUpKinds
    && /^(?:oui|non|yes|no|ok|okay|confirme|je confirme|confirm|annule|cancel|applique|apply)[.!\s]*$/i.test(latestRawMessage.trim());
  const confirmationReply = /\b(oui|non|confirme|annule|applique|taille|remplace|pantalon|quantit[eé])\b/i.test(conversationLanguageText)
    ? "Aucune modification du panier n'est confirmee par ce message. Utilisez Appliquer ou Ignorer sur la carte de modification souhaitee ; si elle est annulee ou expiree, demandez une nouvelle proposition."
    : "This message does not confirm a cart change. Use Apply or Ignore on the intended action card; if it was declined or expired, request a new proposal.";
  const hasCompatibleActionProposals = compatibleActionProposals.length > 0;
  // Direct mutation proposals (changeQuantity/swapVariant/addToCart/removeFromCart)
  // inferred straight from the shopper's own wording, as opposed to compatible-add
  // suggestions surfaced from catalog search.
  const hasDirectCartMutationProposal = !hasCompatibleActionProposals && cartActionProposals.length > 0;
  const cartAnalysisContext = isCartAnalysisIntent(latestRawMessage)
    && parsed.data.cart.items.length > 0
    && !isBudgetRequest && !isConfirmationReply && !hasCompatibleActionProposals
    && !hasDirectCartMutationProposal && !cartClarification
    && !providesShopperMeasurements(latestMessage) && !isRuleEngineIntent(latestMessage)
    ? await buildCartAnalysisContext(parsed.data, analysisLang, 10, kitGaps && kitGaps.missing.length > 0 ? kitGaps : undefined)
    : undefined;
  const replyText = isBudgetRequest ? budgetReplyText : isConfirmationReply ? confirmationReply : hasCompatibleActionProposals
    ? buildCompatibleActionIntro(latestMessage, compatibleActionProposals.length)
    : hasDirectCartMutationProposal
      ? buildCartMutationIntroText(cartActionProposals[0], conversationLanguageText)
      : cartClarification
        ? buildCartClarificationText(cartClarification, conversationLanguageText)
        : cartAnalysisContext
          ? cartAnalysisContext.fallbackText
          : guidanceReply.text;
  const guidanceBlocks = (isBudgetRequest || isConfirmationReply || hasCompatibleActionProposals || hasDirectCartMutationProposal || cartClarification) ? [] : guidanceReply.guidanceBlocks;
  // Measurements only matter to the rule engine when the cart holds apparel it can size-check;
  // otherwise the LLM answers (acknowledging the level and measurements already given).
  const pendingGloveRequest = findPendingGloveRequest(parsed.data.messages);
  const answersSizingQuestion = Boolean(pendingGloveRequest) || (Boolean(showFollowUpKinds) && providesShopperMeasurements(latestMessage));
  const measurementsHandledByRules = !isProductSearchIntent(latestRawMessage)
    && !answersSizingQuestion
    && providesShopperMeasurements(latestMessage)
    && analyzeApparelSizes(parsed.data.cart.items, extractShopperMeasurements(parsed.data.messages)) !== null;
  const shouldBypassLLM = measurementsHandledByRules || isRuleEngineIntent(latestMessage);
  const shouldUseLLM = aiEnabled && !isBudgetRequest && !isConfirmationReply && !hasCompatibleActionProposals && !hasDirectCartMutationProposal && !cartClarification && !shouldBypassLLM;
  const followUpGuidance = [
    ...(answersSizingQuestion ? buildSizingFollowUpGuidance(parsed.data) : []),
    ...(continuesCartAnalysis && kitGaps && kitGaps.missing.length > 0
      ? [`Essential gear still missing for ${kitGaps.disciplineLabel} (authoritative list, by priority): ${kitGaps.missingLabels.join("; ")}. The shopper's reply continues your missing-gear analysis: cover all of them, using the catalog products provided, and never re-suggest a type already in the cart.`]
      : []),
  ];
  // Rule-based cart cards would contradict a free-form LLM answer to a general question.
  const visibleGuidanceBlocks = shouldUseLLM && !/^analyse\s+proactive/i.test(latestRawMessage.trim()) ? [] : guidanceBlocks;
  const replyLocaleSignal = detectLocaleSignal(latestRawMessage);
  const isProductSearch = isProductSearchIntent(latestRawMessage);
  // Every product request ends with purchasable suggestions (photo + add-to-cart card),
  // whether or not the LLM text names them.
  const canSuggestProducts = (isProductSearch || Boolean(pendingGloveRequest) || Boolean(showFollowUpKinds))
    && !isBudgetRequest && !isConfirmationReply && !hasCompatibleActionProposals
    && !hasDirectCartMutationProposal && !cartClarification;
  // Missing-gear analysis shows its in-stock products as cards too.
  const showAllCards = canSuggestProducts || Boolean(cartAnalysisContext);
  const catalogRetrieval = shouldUseLLM || showAllCards
    ? await retrieveCatalogContextForChat(
        parsed.data,
        cartAnalysisContext?.products,
        showFollowUpKinds ?? (cartAnalysisContext && kitGaps && kitGaps.missing.length > 0 ? kitKinds : null),
      )
    : undefined;
  const catalogContext = catalogRetrieval?.lines;
  const colorRetrieval = shouldUseLLM && isColorQuestion(latestRawMessage)
    ? await retrieveColorContextForChat(parsed.data, catalogRetrieval?.products ?? [])
    : undefined;
  const shouldProposeCatalogCards = showAllCards || (shouldUseLLM
    && (isGeneralShopIntent(latestRawMessage) || isCompatibleDiscoveryQuestion(latestRawMessage)));
  const purchasableProducts = (catalogRetrieval?.products ?? []).filter((product) => product.shopifyVariantId);
  const textWithoutLLM = canSuggestProducts && purchasableProducts.length > 0
    ? buildProductSuggestionIntro(conversationLanguageText, Math.min(purchasableProducts.length, MAX_PRODUCT_SUGGESTIONS))
    : replyText;
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (payload: unknown) => {
        controller.enqueue(encoder.encode(encodeSseEvent(payload)));
      };
      let streamedText = "";

      // 1. Texte — LLM réel ou fallback rule-based. The LLM text is buffered so that
      // product names absent from the catalog never reach the shopper.
      if (shouldUseLLM) {
        try {
          const result = streamText({
            model: getPrimaryModel(),
            system: buildStorefrontChatSystemPrompt({
              shop: parsed.data.shop,
              cart: parsed.data.cart,
              behavior: behaviorResolution.config,
              profile: resolvedProfile,
              ...(replyLocaleSignal ? { locale: CHAT_LOCALE_NAMES[replyLocaleSignal] } : {}),
              ...(catalogContext ? { catalogContext } : {}),
              ...(catalogRetrieval?.starterKit ? { starterKit: true } : {}),
              ...(cartAnalysisContext ? { cartAuditContext: cartAnalysisContext.promptLines } : {}),
              ...(followUpGuidance.length > 0 ? { followUpGuidance } : {}),
              ...(colorRetrieval ? { colorContext: colorRetrieval.lines } : {}),
            }),
            messages: parsed.data.messages
              .filter((m) => m.role === "user" || m.role === "assistant")
              .map((m) => ({ role: m.role as "user" | "assistant", content: m.content })),
            maxOutputTokens: 600,
            temperature: 0.4,
          });
          let llmText = "";
          for await (const chunk of result.textStream) {
            llmText += chunk;
          }

          const catalogProducts = catalogRetrieval?.products ?? [];
          const knownTitles = [
            ...catalogProducts.map((product) => product.title),
            ...parsed.data.cart.items.map((item) => item.productTitle ?? ""),
            ...listRememberedCatalogTitles(parsed.data.shop, parsed.data.sessionKey),
            ...(colorRetrieval?.titles ?? []),
          ].filter(Boolean);
          streamedText = findUngroundedProductMentions(llmText, knownTitles).length > 0
            ? buildUngroundedProductFallback({
                lang: (replyLocaleSignal ?? detectMessageLocale(conversationLanguageText)) === "fr" ? "fr" : "en",
                products: catalogProducts.slice(0, 4),
                currencyCode: parsed.data.cart.currencyCode,
              })
            : llmText;
          emit({ type: "text-delta", text: streamedText });
        } catch {
          streamedText = textWithoutLLM;
          emit({ type: "text-delta", text: textWithoutLLM });
        }
      } else {
        streamedText = textWithoutLLM;
        emit({ type: "text-delta", text: textWithoutLLM });
      }


      // Cards for the catalog products the LLM named in its answer. For general shop
      // questions the LLM describes gear types without naming products, so the top
      // retrieved products are shown as cards instead. Product requests always get cards,
      // the products named in the text first.
      const mentionedProducts = purchasableProducts.filter((product) => isProductTitleMentioned(streamedText, product.title));
      const cardProducts = showAllCards
        ? [...mentionedProducts, ...purchasableProducts.filter((product) => !mentionedProducts.includes(product))]
        : mentionedProducts.length > 0 || (!isGeneralShopIntent(latestRawMessage) && !isProductSearch)
          ? mentionedProducts
          : purchasableProducts;
      const catalogCardEvents = shouldProposeCatalogCards
        ? cardProducts
          .slice(0, showAllCards ? MAX_PRODUCT_SUGGESTIONS : 4)
          .map((product) => ({
            type: "tool-action-proposed" as const,
            action: buildCompatibleAddToCartAction(
              parsed.data,
              product.title,
              product.shopifyVariantId!,
              product.variantTitle ?? undefined,
              product.variantImageUrl ?? undefined,
              product.handle,
            ),
          }))
        : [];
      const colorCardEvents = (colorRetrieval?.offers ?? []).map((offer) => ({
        type: "tool-action-proposed" as const,
        action: buildCompatibleAddToCartAction(
          parsed.data,
          offer.title,
          offer.variant.shopifyVariantId,
          offer.variant.title,
          offer.variant.imageUrl ?? undefined,
          offer.handle,
        ),
      }));
      const offerCardEvents = [...catalogCardEvents, ...colorCardEvents];
      await enrichAddActionPreviews(
        parsed.data,
        [...toolActionEvents, ...offerCardEvents].map((event) => event.action),
        toCopyLang(detectMessageLocale(latestRawMessage)),
      ).catch(() => undefined);

      // 2. Guidance blocks structurés (cart-aware, rule-based)
      for (const block of visibleGuidanceBlocks) {
        emit({ type: "guidance-block", block });
      }

      // 3. Résultats comparaison / budget
      for (const part of comparisonParts) { emit(part); }
      for (const part of budgetParts) { emit(part); }

      // 4. Propositions d'action panier
      for (const event of [...toolActionEvents, ...offerCardEvents]) { emit(event); }
      for (const statusEvent of [
        ...toolActionStatusEvents,
        ...offerCardEvents.map((event) => ({
          type: "tool-action-status" as const,
          actionId: event.action.actionId,
          status: "proposed" as const,
          summary: "Awaiting shopper confirmation.",
        })),
      ]) { emit(statusEvent); }

      // 5. Fin de stream
      emit({ type: "message-complete", messageId });
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      ...getCorsHeaders(request),
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "content-type": "text/event-stream; charset=utf-8",
    },
  });
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: getCorsHeaders(request),
    });
  }

  return Response.json(
    { ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "Use POST." } },
    { status: 405, headers: getCorsHeaders(request) },
  );
};