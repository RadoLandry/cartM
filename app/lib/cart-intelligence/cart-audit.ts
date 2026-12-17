export type GearRole = "gloves" | "shin_guards" | "gi" | "top" | "bottom" | "protective" | "unknown";

export const GEAR_ROLE_SEARCH_TERMS: Record<Exclude<GearRole, "unknown">, string[]> = {
  protective: ["wraps", "hand-wraps", "bandages", "bandage", "bandes", "mouthguard", "protege-dents", "protection"],
  gloves: ["gloves", "glove", "gants", "gant"],
  shin_guards: ["shin", "tibia", "protege-tibias"],
  bottom: ["shorts", "short", "fight-shorts", "pantalon", "spats", "leggings"],
  top: ["t-shirt", "rashguard", "tee"],
  gi: ["kimono", "bjj"],
};

// Safety-critical roles first: they decide which gaps are surfaced when only a few fit.
const ROLE_PRIORITY: GearRole[] = ["protective", "gloves", "shin_guards", "bottom", "top", "gi"];

// What a cart holding a given role usually still needs to be usable.
const EXPECTED_COMPANIONS: Record<GearRole, GearRole[]> = {
  top: ["bottom", "gloves", "protective"],
  bottom: ["top", "gloves", "protective"],
  gloves: ["protective"],
  shin_guards: ["gloves", "protective"],
  gi: ["protective"],
  protective: ["gloves"],
  unknown: [],
};

// A single variant ordered this many times is unusual for an individual shopper.
export const BULK_QUANTITY_THRESHOLD = 5;

const ROLE_LABELS: Record<"fr" | "en", Record<GearRole, string>> = {
  en: {
    gloves: "gloves",
    protective: "hand wraps / mouthguard (protection)",
    shin_guards: "shin guards",
    bottom: "shorts or pants",
    top: "a top (t-shirt / rashguard)",
    gi: "a gi",
    unknown: "other gear",
  },
  fr: {
    gloves: "des gants",
    protective: "des bandes de mains / un protège-dents (protection)",
    shin_guards: "des protège-tibias",
    bottom: "un short ou un pantalon",
    top: "un haut (t-shirt / rashguard)",
    gi: "un kimono",
    unknown: "d'autres équipements",
  },
};

export interface CartAuditLine {
  title: string;
  variantTitle?: string | null;
  quantity: number;
  role: GearRole;
}

export interface BulkQuantityFinding {
  code: "bulk_quantity";
  title: string;
  variantTitle?: string;
  quantity: number;
}

export interface CartAuditResult {
  presentRoles: GearRole[];
  missingRoles: GearRole[];
  findings: BulkQuantityFinding[];
}

function normalizeText(text: string) {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
}

export function detectGearRole(text: string): GearRole {
  const haystack = normalizeText(text);

  if (/\b(wraps?|bandages?|bandes?|mouthguards?|protege-dents|protection|protective)\b/.test(haystack)) return "protective";
  if (/\b(glove|gloves|gants?|boxing-gloves|gant-de-boxe|gants-de-boxe)\b/.test(haystack)) return "gloves";
  if (/\b(shin|tibia|prot[eè]ge-tibias?|shin-guards?)\b/.test(haystack)) return "shin_guards";
  if (/\b(gi|kimono|bjj|jiu-jitsu)\b/.test(haystack)) return "gi";
  if (/\b(pants?|pantalons?|trousers?|joggers?|legging|leggings|spats|shorts?|fight-shorts?|fightshort)\b/.test(haystack)) return "bottom";
  if (/\b(t-?shirt|tee|top|tops|shirt|dry-tech|rashguard|vetement|v[eê]tement)\b/.test(haystack)) return "top";

  return "unknown";
}

export function auditCart(lines: CartAuditLine[]): CartAuditResult {
  const presentRoles: GearRole[] = Array.from(new Set(lines.map((line) => line.role).filter((role) => role !== "unknown")));

  const missing = new Set<GearRole>();
  for (const role of presentRoles) {
    for (const companion of EXPECTED_COMPANIONS[role]) {
      if (!presentRoles.includes(companion)) missing.add(companion);
    }
  }
  const missingRoles = ROLE_PRIORITY.filter((role) => missing.has(role));

  const findings: BulkQuantityFinding[] = lines
    .filter((line) => line.quantity >= BULK_QUANTITY_THRESHOLD)
    .map((line) => ({
      code: "bulk_quantity" as const,
      title: line.title,
      ...(line.variantTitle ? { variantTitle: line.variantTitle } : {}),
      quantity: line.quantity,
    }));

  return { presentRoles, missingRoles, findings };
}

export function describeGearRole(role: GearRole, lang: "fr" | "en") {
  return ROLE_LABELS[lang][role];
}

const ROLE_SHORT_LABELS: Record<"fr" | "en", Record<GearRole, string>> = {
  en: { gloves: "Gloves", protective: "Hand protection", shin_guards: "Shin guards", bottom: "Shorts / pants", top: "Top", gi: "Gi", unknown: "" },
  fr: { gloves: "Gants", protective: "Protection des mains", shin_guards: "Protège-tibias", bottom: "Short / pantalon", top: "Haut", gi: "Kimono", unknown: "" },
};

// Short noun used on product cards, e.g. "Protection des mains"; empty when the type is unknown.
export function describeGearRoleShort(role: GearRole, lang: "fr" | "en") {
  return ROLE_SHORT_LABELS[lang][role];
}

function formatFindingFact(finding: BulkQuantityFinding, lang: "fr" | "en") {
  const label = finding.variantTitle ? `${finding.title} (${finding.variantTitle})` : finding.title;
  return lang === "fr"
    ? `Quantité atypique : ${finding.quantity} × ${label}, tous de la même variante.`
    : `Unusual quantity: ${finding.quantity} × ${label}, all the same variant.`;
}

function formatFindingQuestion(lang: "fr" | "en") {
  return lang === "fr"
    ? "Est-ce voulu (club, équipe) ou une erreur de quantité ?"
    : "Is this intended (club, team) or a quantity mistake?";
}

// Facts handed to the LLM so its analysis rests on the deterministic audit, not on guesses.
export function formatCartAuditForPrompt(audit: CartAuditResult, lang: "fr" | "en", options: { omitMissing?: boolean } = {}) {
  const lines: string[] = [];
  for (const finding of audit.findings) {
    lines.push(`${formatFindingFact(finding, lang)} ${lang === "fr" ? "Demandez au client si c'est voulu (club, équipe) ou si la quantité est une erreur." : "Ask the shopper whether this is intended (club, team) or a quantity mistake."}`);
  }

  if (audit.presentRoles.length > 0) {
    lines.push(
      lang === "fr"
        ? `Types d'équipement déjà dans le panier : ${audit.presentRoles.map((role) => ROLE_LABELS.fr[role]).join(", ")}.`
        : `Gear types already in the cart: ${audit.presentRoles.map((role) => ROLE_LABELS.en[role]).join(", ")}.`,
    );
  }

  if (options.omitMissing) {
    // The caller supplies its own, more precise list of missing gear.
  } else if (audit.missingRoles.length > 0) {
    lines.push(
      lang === "fr"
        ? `Types d'équipement qui manquent probablement (par priorité) : ${audit.missingRoles.map((role) => ROLE_LABELS.fr[role]).join(" ; ")}. Ne proposez jamais un type déjà présent dans le panier comme accessoire.`
        : `Gear types probably missing (by priority): ${audit.missingRoles.map((role) => ROLE_LABELS.en[role]).join("; ")}. Never suggest a type already in the cart as an accessory.`,
    );
  } else {
    lines.push(
      lang === "fr"
        ? "Aucun manque évident n'a pu être déduit des types d'équipement du panier."
        : "No obvious gap could be inferred from the gear types in the cart.",
    );
  }

  return lines;
}

// Deterministic answer used when no LLM is available.
export function buildCartAuditFallbackText(audit: CartAuditResult, suggestedTitles: string[], lang: "fr" | "en") {
  const parts: string[] = [];

  for (const finding of audit.findings) parts.push(`${formatFindingFact(finding, lang)} ${formatFindingQuestion(lang)}`);

  if (audit.missingRoles.length > 0) {
    const missing = audit.missingRoles.map((role) => ROLE_LABELS[lang][role]).join(lang === "fr" ? " ; " : "; ");
    parts.push(lang === "fr" ? `Il vous manque probablement : ${missing}.` : `You are probably missing: ${missing}.`);
  } else if (parts.length === 0) {
    parts.push(lang === "fr" ? "Je ne vois pas de manque évident dans ce panier." : "I don't see an obvious gap in this cart.");
  }

  if (suggestedTitles.length > 0) {
    parts.push(
      lang === "fr"
        ? `Dans la boutique : ${suggestedTitles.join(" ; ")}.`
        : `From the shop: ${suggestedTitles.join("; ")}.`,
    );
  }

  return parts.join(" ");
}
