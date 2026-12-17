import {
  findSimilarProducts,
  listInStockVariantsByProduct,
  type InStockVariantOption,
  type SimilarProduct,
} from "../db/queries";
import { generateEmbedding } from "../knowledge-graph/embeddings";
import { detectProductKindsInText } from "./chat-intent";

export type StarterDiscipline = "boxing" | "muaythai" | "mma" | "bjj";
type GearRole = "gloves" | "wraps" | "mouthguard" | "headgear" | "shinguards" | "gi" | "rashguard" | "shorts";

interface RoleSpec {
  role: GearRole;
  label: { fr: string; en: string };
  query: string;
  match: RegExp;
  exclude?: RegExp;
}

const KIDS_RE = /\b(?:enfants?|kids?|junior|juniors|children|child|youth|bebe|baby)\b/;
const GLOVE_EXCLUDE_RE = /\b(?:mma|grappling|sac|bag|punching|pads?|pattes?|mitaines?|mitts?)\b/;

const ROLE_SPECS: Record<GearRole, RoleSpec> = {
  gloves: {
    role: "gloves",
    label: { fr: "gants", en: "gloves" },
    query: "gants de boxe adulte entrainement sparring 12 oz boxing gloves",
    match: /\b(?:gants?|gloves?)\b/,
    exclude: GLOVE_EXCLUDE_RE,
  },
  wraps: {
    role: "wraps",
    label: { fr: "bandes de mains", en: "hand wraps" },
    query: "bandes de boxe hand wraps protection poignets",
    match: /\b(?:bandes?|wraps?|bandages?)\b/,
  },
  mouthguard: {
    role: "mouthguard",
    label: { fr: "protège-dents", en: "mouthguard" },
    query: "protege-dents mouthguard",
    match: /\b(?:protege[-\s]?dents?|mouth\s?guards?|gum\s?shield)\b/,
  },
  headgear: {
    role: "headgear",
    label: { fr: "casque", en: "headgear" },
    query: "casque de boxe sparring headgear",
    match: /\b(?:casques?|head\s?guards?|headgear)\b/,
  },
  shinguards: {
    role: "shinguards",
    label: { fr: "protège-tibias", en: "shin guards" },
    query: "protege-tibias shin guards muay thai kickboxing",
    match: /\b(?:protege[-\s]?tibias?|shin\s?guards?|shin\s?instep)\b/,
  },
  gi: {
    role: "gi",
    label: { fr: "kimono (gi)", en: "gi" },
    query: "kimono jjb gi brazilian jiu-jitsu",
    match: /\b(?:kimonos?|gi)\b/,
  },
  rashguard: {
    role: "rashguard",
    label: { fr: "rashguard", en: "rashguard" },
    query: "rashguard compression manches longues grappling",
    match: /\b(?:rash\s?guards?|compression)\b/,
  },
  shorts: {
    role: "shorts",
    label: { fr: "short", en: "shorts" },
    query: "short de combat fight shorts",
    match: /\b(?:shorts?|spats?)\b/,
  },
};

const DISCIPLINE_ROLES: Record<StarterDiscipline, GearRole[]> = {
  boxing: ["gloves", "wraps", "mouthguard", "headgear"],
  muaythai: ["gloves", "wraps", "shinguards", "mouthguard"],
  mma: ["gloves", "wraps", "mouthguard", "shinguards"],
  bjj: ["gi", "rashguard", "shorts", "mouthguard"],
};

const DISCIPLINE_PATTERNS: Array<[StarterDiscipline, RegExp]> = [
  ["muaythai", /\b(?:muay\s*thai|kick\s*boxing|kickboxing|thai)\b/],
  ["mma", /\bmma\b/],
  ["bjj", /\b(?:bjj|jjb|jiu[-\s]?jitsu|grappling)\b/],
  ["boxing", /\b(?:box(?:e|ing|er|eur)?)\b/],
];

const NON_ADULT_RE = /\b(?:mon\s+(?:fils|fille|enfant)|my\s+(?:son|daughter|kid|child))\b/;
const BEGINNER_HINT_RE = /\b(?:debut\w*|commenc\w*|premiere\s+fois|beginner|starting|just\s+start\w*|new\s+to|getting\s+started)\b/;
const EXPERIENCED_HINT_RE = /\b(?:intermediaire|avance|confirme|experimente|competition|intermediate|advanced|experienced)\b/;

function plain(value: string) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

export function detectStarterDiscipline(texts: string[]): StarterDiscipline | null {
  // The most recent message mentioning a discipline wins.
  for (const text of [...texts].reverse()) {
    const normalized = plain(text);
    for (const [discipline, pattern] of DISCIPLINE_PATTERNS) {
      if (pattern.test(normalized)) return discipline;
    }
  }
  return null;
}

export function isChildShopper(texts: string[]) {
  return texts.some((text) => NON_ADULT_RE.test(plain(text)));
}

export function isBeginnerShopper(texts: string[]) {
  const normalized = texts.map(plain);
  return normalized.some((text) => BEGINNER_HINT_RE.test(text)) && !normalized.some((text) => EXPERIENCED_HINT_RE.test(text));
}

export function extractShopperWeightKg(texts: string[]): number | null {
  for (const text of [...texts].reverse()) {
    const match = plain(text).match(/\b(\d{2,3})\s?(?:kg|kilos?)\b/);
    if (match) return Number(match[1]);
  }
  return null;
}

export function parseOunces(value: string): number | null {
  const match = plain(value).match(/\b(\d{1,2})\s?oz\b/);
  return match ? Number(match[1]) : null;
}

// Common sparring guidance: 12 oz up to ~70 kg, 14 oz up to ~80 kg, 16 oz above; adults never below 10 oz.
export function targetGloveOunces(weightKg: number | null) {
  if (weightKg === null) return 12;
  if (weightKg >= 80) return 16;
  if (weightKg >= 70) return 14;
  return 12;
}

export function pickGloveVariant(variants: InStockVariantOption[], targetOz: number) {
  const sized = variants
    .map((variant) => ({ variant, oz: parseOunces(variant.title) }))
    .filter((entry): entry is { variant: InStockVariantOption; oz: number } => entry.oz !== null && entry.oz >= 10);
  if (sized.length === 0) return null;
  return sized.sort((a, b) => Math.abs(a.oz - targetOz) - Math.abs(b.oz - targetOz) || a.oz - b.oz)[0]!.variant;
}

function productSearchText(product: SimilarProduct) {
  return plain([product.title, product.productType ?? "", ...product.categoryTags].join(" "));
}

export function isChildProduct(product: SimilarProduct) {
  return KIDS_RE.test(productSearchText(product));
}

function matchesRole(product: SimilarProduct, spec: RoleSpec) {
  const text = productSearchText(product);
  return spec.match.test(text) && !(spec.exclude?.test(text));
}

export interface StarterKitItem {
  role: GearRole;
  label: string;
  product: SimilarProduct | null;
  note?: string;
}

export interface StarterKit {
  discipline: StarterDiscipline;
  targetOunces: number | null;
  items: StarterKitItem[];
}

// Gear a practitioner needs to train safely, by priority. Keys match the chat's product kinds.
const KIT_ESSENTIALS: Record<StarterDiscipline, string[]> = {
  boxing: ["gloves", "wraps", "mouthguard", "groinguard", "headgear", "shorts"],
  muaythai: ["gloves", "wraps", "shinguards", "mouthguard", "groinguard", "shorts"],
  mma: ["gloves", "wraps", "mouthguard", "shinguards", "groinguard", "shorts", "rashguard"],
  bjj: ["gi", "rashguard", "shorts", "mouthguard"],
};

const KIT_KIND_LABELS: Record<string, { fr: string; en: string }> = {
  gloves: { fr: "gants", en: "gloves" },
  wraps: { fr: "bandes de mains", en: "hand wraps" },
  mouthguard: { fr: "protège-dents", en: "mouthguard" },
  groinguard: { fr: "coquille", en: "groin guard" },
  headgear: { fr: "casque (pour le sparring)", en: "headgear (for sparring)" },
  shinguards: { fr: "protège-tibias", en: "shin guards" },
  shorts: { fr: "short", en: "shorts" },
  rashguard: { fr: "rashguard", en: "rashguard" },
  gi: { fr: "kimono (gi)", en: "gi" },
};

const KIT_DISCIPLINE_LABELS: Record<StarterDiscipline, { fr: string; en: string }> = {
  boxing: { fr: "la boxe", en: "boxing" },
  muaythai: { fr: "le Muay Thai", en: "Muay Thai" },
  mma: { fr: "le MMA", en: "MMA" },
  bjj: { fr: "le JJB", en: "BJJ" },
};

export interface KitGapAnalysis {
  discipline: StarterDiscipline;
  disciplineLabel: string;
  missing: string[];
  missingLabels: string[];
}

/** Essential gear of the shopper's discipline that no cart line covers yet (discipline defaults to boxing). */
export function analyzeKitGaps(cartTitles: string[], shopperTexts: string[], lang: "fr" | "en"): KitGapAnalysis {
  const present = new Set(detectProductKindsInText(cartTitles.join(" ")).map((kind) => kind.key));
  const discipline = detectStarterDiscipline([...cartTitles, ...shopperTexts]) ?? "boxing";
  const missing = KIT_ESSENTIALS[discipline].filter((key) => !present.has(key));
  return {
    discipline,
    disciplineLabel: KIT_DISCIPLINE_LABELS[discipline][lang],
    missing,
    missingLabels: missing.map((key) => KIT_KIND_LABELS[key]?.[lang] ?? key),
  };
}

export async function buildStarterKit(input: {
  shop: string;
  discipline: StarterDiscipline;
  lang: "fr" | "en";
  weightKg: number | null;
  excludeProductIds: string[];
  isCartProduct: (product: SimilarProduct) => boolean;
}): Promise<StarterKit | undefined> {
  const specs = DISCIPLINE_ROLES[input.discipline].map((role) => ROLE_SPECS[role]);

  const found = await Promise.all(specs.map(async (spec) => {
    const embedding = await generateEmbedding(spec.query);
    const candidates = await findSimilarProducts(input.shop, embedding, 12, input.excludeProductIds);
    return candidates.find((product) => (
      product.shopifyVariantId && matchesRole(product, spec) && !isChildProduct(product) && !input.isCartProduct(product)
    )) ?? null;
  }));

  const targetOunces = DISCIPLINE_ROLES[input.discipline].includes("gloves") ? targetGloveOunces(input.weightKg) : null;
  const glove = found[specs.findIndex((spec) => spec.role === "gloves")];
  const variantsByProduct = glove
    ? await listInStockVariantsByProduct(input.shop, [glove.shopifyProductId])
    : new Map<string, InStockVariantOption[]>();

  const items: StarterKitItem[] = specs.map((spec, index) => {
    let product = found[index] ?? null;
    if (product && spec.role === "gloves" && targetOunces !== null) {
      const variant = pickGloveVariant(variantsByProduct.get(product.shopifyProductId) ?? [], targetOunces);
      if (!variant) {
        // No adult-weight variant in stock: better to report a gap than to show 6-8 oz gloves.
        return { role: spec.role, label: spec.label[input.lang], product: null };
      }
      product = {
        ...product,
        shopifyVariantId: variant.shopifyVariantId,
        variantTitle: variant.title,
        variantImageUrl: variant.imageUrl ?? product.variantImageUrl,
        price: variant.price ?? product.price ?? null,
      };
    }
    return { role: spec.role, label: spec.label[input.lang], product };
  });

  return items.some((item) => item.product) ? { discipline: input.discipline, targetOunces, items } : undefined;
}
