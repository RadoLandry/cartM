import { describe, expect, it } from "vitest";

import {
  auditCart,
  buildCartAuditFallbackText,
  detectGearRole,
  formatCartAuditForPrompt,
} from "../../../app/lib/cart-intelligence/cart-audit";

describe("auditCart", () => {
  const tshirtLine = {
    title: "T-shirt Dry-Tech pour Hommes Venum Tempest - Beige/Sable",
    variantTitle: "S",
    quantity: 12,
    role: detectGearRole("T-shirt Dry-Tech pour Hommes Venum Tempest"),
  };

  it("flags an unusual quantity of one variant", () => {
    const audit = auditCart([tshirtLine]);

    expect(audit.findings).toEqual([
      { code: "bulk_quantity", title: tshirtLine.title, variantTitle: "S", quantity: 12 },
    ]);
  });

  it("never reports the gear type already in the cart as missing", () => {
    const audit = auditCart([tshirtLine]);

    expect(audit.presentRoles).toEqual(["top"]);
    expect(audit.missingRoles).not.toContain("top");
    expect(audit.missingRoles).toEqual(["protective", "gloves", "bottom"]);
  });

  it("does not report gaps already covered by other cart lines", () => {
    const audit = auditCart([
      { title: "Gants de boxe", quantity: 1, role: "gloves" },
      { title: "Bandes de boxe", quantity: 1, role: "protective" },
    ]);

    expect(audit.missingRoles).toEqual([]);
    expect(audit.findings).toEqual([]);
  });

  it("infers nothing from products of unknown type", () => {
    expect(auditCart([{ title: "Sac", quantity: 1, role: "unknown" }]).missingRoles).toEqual([]);
  });
});

describe("cart audit wording", () => {
  const audit = auditCart([{ title: "T-shirt Venum", variantTitle: "S", quantity: 12, role: "top" }]);

  it("gives the LLM the quantity anomaly and the missing types", () => {
    const text = formatCartAuditForPrompt(audit, "fr").join(" ");

    expect(text).toContain("Quantité atypique : 12 × T-shirt Venum (S)");
    expect(text).toContain("des gants");
    expect(text).toContain("Ne proposez jamais un type déjà présent");
  });

  it("builds a deterministic fallback with shop products", () => {
    const text = buildCartAuditFallbackText(audit, ["Gants Venum (59,99 €)"], "fr");

    expect(text).toContain("Il vous manque probablement");
    expect(text).toContain("Gants Venum (59,99 €)");
  });
});
