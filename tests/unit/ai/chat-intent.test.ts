import { describe, expect, it } from "vitest";

import {
  buildGeneralShopReply,
  buildProductKindSearchQuery,
  detectMessageLocale,
  detectRequestedProductKind,
  findPendingProductRequest,
  findShowFollowUpKinds,
  isCartAnalysisIntent,
  isGeneralShopIntent,
  isProductSearchIntent,
  isRuleEngineIntent,
  isShopOverviewIntent,
} from "../../../app/lib/ai/chat-intent";

describe("detectMessageLocale", () => {
  it.each([
    ["Je débute en boxe, que me conseillez-vous ?", "fr"],
    ["What do you sell?", "en"],
    ["Was verkauft ihr eigentlich? Ich brauche Handschuhe", "de"],
    ["Wat verkopen jullie? Ik ben beginner", "nl"],
    ["Cosa vendete? Sono principiante", "it"],
    ["¿Qué vendéis? Soy principiante", "es"],
    ["初心者におすすめの商品は？", "ja"],
    ["Что вы продаёте? Я новичок", "ru"],
  ])("detects %s", (text, locale) => {
    expect(detectMessageLocale(text)).toBe(locale);
  });
});

describe("isGeneralShopIntent", () => {
  it.each([
    "Bonjour, qu'est-ce que vous vendez ?",
    "Je débute en boxe, que me conseillez-vous ?",
    "Montre-moi des produits populaires pour le boxe",
    "I'm a beginner in boxing",
    "Hello",
    "Was verkauft ihr?",
    "Welke producten zijn populair?",
    "Quali prodotti sono più venduti?",
    "¿Qué productos tienen para principiantes?",
    "おすすめの商品を教えてください",
    "Какие товары самые популярные?",
  ])("treats %s as a shop-level question", (message) => {
    expect(isGeneralShopIntent(message)).toBe(true);
  });

  it.each([
    "Qu'est-ce qui s'accorde bien avec les articles déjà présents dans votre panier ?",
    "what works well with this product?",
    "Ces gants conviennent-ils à un débutant en boxe ?",
    "Ajoute des gants de boxe",
    "Does this fit a beginner?",
  ])("keeps %s tied to the cart", (message) => {
    expect(isGeneralShopIntent(message)).toBe(false);
  });
});

describe("isShopOverviewIntent", () => {
  it.each([
    "Qu'est-ce que vous vendez ?",
    "What do you sell?",
    "Hallo",
    "Что вы продаёте?",
  ])("samples the whole shop for %s", (message) => {
    expect(isShopOverviewIntent(message)).toBe(true);
  });

  it.each([
    "Quels produits pour la boxe ?",
    "Montre-moi des produits populaires",
    "Je débute en boxe, que me conseillez-vous ?",
  ])("keeps a targeted search for %s", (message) => {
    expect(isShopOverviewIntent(message)).toBe(false);
  });
});

describe("isRuleEngineIntent", () => {
  it("does not send discipline names alone to the rule engine", () => {
    expect(isRuleEngineIntent("quels gants de boxe me conseillez-vous ?")).toBe(false);
    expect(isRuleEngineIntent("je débute en boxe, que me conseillez-vous ?")).toBe(false);
  });

  it("keeps cart, size and budget requests on the rule engine", () => {
    expect(isRuleEngineIntent("add the gloves in size m")).toBe(true);
    expect(isRuleEngineIntent("compare these two")).toBe(true);
    expect(isRuleEngineIntent("quelle taille pour ces gants ?")).toBe(true);
  });

  it("sends catalog lookups that mention a size to the LLM", () => {
    expect(isRuleEngineIntent("vous n'avez pas de short, de ma taille?")).toBe(false);
    expect(isRuleEngineIntent("do you have shorts in size m?")).toBe(false);
  });
});

describe("isProductSearchIntent", () => {
  it.each([
    "vous n'avez pas de short, de ma taille?",
    "Avez-vous des shorts de boxe ?",
    "Do you have fight shorts in my size?",
    "Je cherche un rashguard",
    "I'm looking for a mouthguard",
    "Recommande-moi des gants de boxe",
    "des gants qui vont avec le short",
    "je cherche des gants qui va avec ce short",
    "Can you recommend some gloves?",
  ])("treats %s as a catalog lookup", (message) => {
    expect(isProductSearchIntent(message)).toBe(true);
  });

  it.each([
    "quelle taille pour ces gants ?",
    "Est-ce que cet article convient au sparring ?",
    "niveau intermediaire, taille M, 1m70",
    "Bonjour",
  ])("ignores %s", (message) => {
    expect(isProductSearchIntent(message)).toBe(false);
  });

  it("builds a search query for the requested type instead of the cart item it should go with", () => {
    const kind = detectRequestedProductKind("je cherche des gants qui va avec le short")!;
    expect(buildProductKindSearchQuery(kind, "je cherche des gants qui va avec le short")).not.toMatch(/short/);
  });

  it("finds the gear types to show after the assistant listed what is missing", () => {
    const messages = [
      { role: "user", content: "il me manque quoi pour faire du boxe?" },
      { role: "assistant", content: "Votre panier a déjà un protège-tibias. Il vous faut : 1. Bandes de mains 2. Gants de boxe 3. Protège-dents" },
      { role: "user", content: "non montre les moi simplement et je choisirai" },
    ];
    expect(findShowFollowUpKinds(messages, ["Protège-tibias Venum"])?.map((kind) => kind.key)).toEqual(["wraps", "gloves", "mouthguard"]);
    expect(findShowFollowUpKinds([...messages.slice(0, 2), { role: "user", content: "montre moi des gants" }], [])).toBeNull();
    expect(findShowFollowUpKinds([...messages.slice(0, 2), { role: "user", content: "quelle taille ?" }], [])).toBeNull();
  });

  it("continues the product search on short replies to the assistant's gear list", () => {
    const assistant = {
      role: "assistant",
      content: "Il vous manque : 1. Gants de boxe 2. Bandages pour les mains 3. Bouche. Souhaitez-vous que je vous aide à trouver des gants ? Avez-vous une préférence de poids ?",
    };
    const keys = (reply: string) => findShowFollowUpKinds([{ role: "user", content: "qu'es qui manque" }, assistant, { role: "user", content: reply }], ["Casque de protection Venum"])?.map((kind) => kind.key) ?? null;
    expect(keys("oui")).toEqual(["gloves", "wraps", "mouthguard"]);
    expect(keys("1m70, 90kg")).toEqual(["gloves", "wraps", "mouthguard"]);
    expect(keys("boxing")).toEqual(["gloves", "wraps", "mouthguard"]);
    expect(keys("débutant")).toEqual(["gloves", "wraps", "mouthguard"]);
    expect(keys("non")).toBeNull();
  });

  it("never treats a reply to a cart action prompt as a product follow-up", () => {
    const messages = [
      { role: "assistant", content: "J'ai préparé la modification : short en M. Confirmez ci-dessous pour l'appliquer. Souhaitez-vous autre chose ?" },
      { role: "user", content: "oui" },
    ];
    expect(findShowFollowUpKinds(messages, [])).toBeNull();
  });

  it("detects the requested product kind", () => {
    expect(detectRequestedProductKind("vous n'avez pas de short ?")?.key).toBe("shorts");
    expect(detectRequestedProductKind("niveau intermediaire")).toBeNull();
    expect(detectRequestedProductKind("Je cherche des gants qui va avec le short")?.key).toBe("gloves");
  });
});

describe("findPendingProductRequest", () => {
  const request = { role: "user", content: "Je cherche des gants qui va avec le short" };
  const question = { role: "assistant", content: "Les gants Venum Contender 1.5 conviennent. Pourriez-vous me dire votre poids ou votre taille ?" };

  it("links a measurements-only reply to the earlier gloves request", () => {
    const pending = findPendingProductRequest([request, question, { role: "user", content: "1m70, 70kg" }]);
    expect(pending?.kind.key).toBe("gloves");
    expect(pending?.request).toBe(request.content);
  });

  it("recognises a request that points at the cart item with a demonstrative", () => {
    const withDemonstrative = { role: "user", content: "je cherche des gants qui va avec ce short" };
    const pending = findPendingProductRequest([withDemonstrative, question, { role: "user", content: "Je mesure 1m75, 70 kg," }]);
    expect(pending?.kind.key).toBe("gloves");
  });

  it("returns null without a sizing question or an earlier product request", () => {
    expect(findPendingProductRequest([request, { role: "assistant", content: "Voici mes suggestions." }, { role: "user", content: "1m70, 70kg" }])).toBeNull();
    expect(findPendingProductRequest([{ role: "user", content: "Bonjour" }, question, { role: "user", content: "1m70, 70kg" }])).toBeNull();
  });
});

describe("isCartAnalysisIntent", () => {
  it.each([
    "Analyse mon panier et dis-moi ce qui manque?",
    "Qu'est-ce qui me manque ?",
    "What's missing from my cart?",
    "Review my cart",
    "Complète mon kit",
    "qu'es qui manque pour faire du boxe?",
  ])("treats %s as a whole-cart review", (message) => {
    expect(isCartAnalysisIntent(message)).toBe(true);
  });

  it.each([
    "analyse proactive du panier",
    "Ajoute des gants de boxe",
    "Quelles couleurs existent ?",
    "Bonjour",
  ])("ignores %s", (message) => {
    expect(isCartAnalysisIntent(message)).toBe(false);
  });
});

describe("buildGeneralShopReply", () => {
  it("answers in the shopper's locale without cart-specific content", () => {
    expect(buildGeneralShopReply("de", false)).toContain("Warenkorb ist leer");
    expect(buildGeneralShopReply("ja", true)).toContain("CartMind");
  });
});
