import { describe, expect, it } from "vitest";

import {
  analyzeKitGaps,
  detectStarterDiscipline,
  extractShopperWeightKg,
  isBeginnerShopper,
  parseOunces,
  pickGloveVariant,
  targetGloveOunces,
} from "../../../app/lib/ai/starter-kit";

const variant = (title: string) => ({ shopifyVariantId: title, title, imageUrl: null, price: 40 });

describe("starter kit helpers", () => {
  it("lists every essential the cart does not cover yet for the discipline", () => {
    const cart = ["Gants de boxe Venum Challenger 4.0 - Noir/Bronze", "Protège-tibias Venum Contender 1.5 - Ivoire/Or"];
    const gaps = analyzeKitGaps(cart, ["que es qui manque pour faire du boxe?"], "fr");
    expect(gaps.discipline).toBe("boxing");
    expect(gaps.missing).toEqual(["wraps", "mouthguard", "groinguard", "headgear", "shorts"]);
    expect(analyzeKitGaps([...cart, "Short de training Venum Tempest"], ["boxe"], "en").missing).not.toContain("shorts");
    expect(analyzeKitGaps(cart, ["muay thai"], "en").missing).not.toContain("shinguards");
  });

  it("detects the discipline from the conversation", () => {
    expect(detectStarterDiscipline(["que recommande tu pour un débutant dans le boxe?"])).toBe("boxing");
    expect(detectStarterDiscipline(["je fais du boxe", "plutôt du muay thai en fait"])).toBe("muaythai");
    expect(detectStarterDiscipline(["bonjour"])).toBeNull();
  });

  it("detects beginners and weight", () => {
    expect(isBeginnerShopper(["je suis débutant"])).toBe(true);
    expect(isBeginnerShopper(["débutant", "niveau avancé"])).toBe(false);
    expect(extractShopperWeightKg(["je fais 82 kg"])).toBe(82);
  });

  it("targets an adult glove weight and skips kids weights", () => {
    expect(targetGloveOunces(null)).toBe(12);
    expect(targetGloveOunces(85)).toBe(16);
    expect(parseOunces("12 oz")).toBe(12);
    const picked = pickGloveVariant([variant("6 oz"), variant("8 oz"), variant("14 oz"), variant("16 oz")], 12);
    expect(picked?.title).toBe("14 oz");
    expect(pickGloveVariant([variant("6 oz"), variant("8 oz")], 12)).toBeNull();
  });
});
