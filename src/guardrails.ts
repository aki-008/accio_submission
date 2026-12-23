import { ALLERGEN_ALIASES, DIET_ALIASES, DIET_RANK, DIETS } from './config.js';
import type { Diet, Dish, Violation } from './types.js';

export function normalizeCity(input: unknown): string | null {
  if (!input) return null;
  const key = String(input).trim().toLowerCase();
  const aliases: Record<string, string> = {
    bangalore: 'Bengaluru', bengaluru: 'Bengaluru',
    mumbai: 'Mumbai', bombay: 'Mumbai',
    delhi: 'Delhi', 'new delhi': 'Delhi',
    hyderabad: 'Hyderabad',
    chennai: 'Chennai', madras: 'Chennai',
    pune: 'Pune',
  };
  return aliases[key] ?? null;
}

export function normalizeDiet(input: unknown): Diet | null {
  if (!input) return null;
  const key = String(input).trim().toLowerCase();
  return DIET_ALIASES[key] ?? (DIETS.includes(key as Diet) ? (key as Diet) : null);
}

export function normalizeAllergen(input: unknown): string | null {
  if (!input) return null;
  const key = String(input).trim().toLowerCase().replace(/[\s-]+/g, '_');
  const spaced = key.replace(/_/g, ' ');
  return ALLERGEN_ALIASES[key] ?? ALLERGEN_ALIASES[spaced] ?? null;
}

export function normalizeAllergens(list: unknown): string[] {
  const out = new Set<string>();
  if (!list) return [];
  const items: unknown[] = typeof list === 'string' ? list.split(/[;,]/) : Array.isArray(list) ? list : [list];
  for (const item of items) {
    const canonical = normalizeAllergen(item);
    if (canonical) out.add(canonical);
  }
  return [...out];
}

/** Return the stricter of two diets. Unknown/null falls back to the other. */
export function stricterDiet(a: unknown, b: unknown): Diet | null {
  const na = normalizeDiet(a);
  const nb = normalizeDiet(b);
  if (!na) return nb;
  if (!nb) return na;
  return DIET_RANK[na] >= DIET_RANK[nb] ? na : nb;
}

export function dietAllowsDish(dish: Pick<Dish, 'veg_type' | 'jain_friendly'>, diet: unknown): boolean {
  const d: Diet = normalizeDiet(diet) ?? 'nonveg';
  if (d === 'nonveg') return true;
  if (d === 'eggetarian') return dish.veg_type === 'veg' || dish.veg_type === 'egg';
  if (d === 'veg') return dish.veg_type === 'veg';
  return dish.veg_type === 'veg' && Boolean(dish.jain_friendly); // jain
}

export interface ProfileLike { diet?: unknown; allergens?: unknown }
export interface SafetyOverrides { diet?: unknown; exclude_allergens?: unknown }

/**
 * Diet + allergen check. Single source of truth used by search annotations,
 * add_to_cart, preview_order and place_order (defence in depth at each step).
 */
export function checkDishForProfile(
  dish: Dish,
  profile: ProfileLike,
  overrides: SafetyOverrides = {},
): { safe: boolean; violations: Violation[]; effectiveDiet: Diet; allergens: string[] } {
  const effectiveDiet: Diet = stricterDiet(profile?.diet ?? 'nonveg', overrides.diet) ?? 'nonveg';
  const allergens = new Set<string>([
    ...normalizeAllergens(profile?.allergens ?? []),
    ...normalizeAllergens(overrides.exclude_allergens ?? []),
  ]);
  const violations: Violation[] = [];
  const hits = normalizeAllergens(dish.allergens ?? []).filter((a) => allergens.has(a));

  if (!dietAllowsDish(dish, effectiveDiet)) {
    violations.push({
      type: 'diet',
      code: 'DIET_VIOLATION',
      message: `${dish.name} is not compatible with the ${effectiveDiet} diet.`,
      details: { diet: effectiveDiet, veg_type: dish.veg_type, jain_friendly: Boolean(dish.jain_friendly) },
    });
  }
  if (hits.length > 0) {
    violations.push({
      type: 'allergen',
      code: 'ALLERGEN_VIOLATION',
      message: `${dish.name} contains allergen(s) you must avoid: ${hits.join(', ')}.`,
      details: { allergens: hits },
    });
  }
  return { safe: violations.length === 0, violations, effectiveDiet, allergens: [...allergens] };
}

export function dishSafetyPayload(dish: Dish, profile: ProfileLike, overrides: SafetyOverrides = {}): {
  safe_for_user: boolean;
  violations: Violation[];
} {
  const result = checkDishForProfile(dish, profile, overrides);
  return { safe_for_user: result.safe, violations: result.violations };
}

/**
 * Normalized form used only for guardrail matching: full-width/homoglyph-ish
 * forms are folded (NFKC), zero-width/control characters are removed and case
 * and whitespace are collapsed so simple obfuscation cannot slip past patterns.
 */
export function normalizeForInjection(text: string): string {
  return String(text)
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function compactForInjection(normalized: string): string {
  return normalized
    .replace(/[@4]/g, 'a')
    .replace(/3/g, 'e')
    .replace(/[1!|]/g, 'i')
    .replace(/0/g, 'o')
    .replace(/[5$]/g, 's')
    .replace(/7/g, 't')
    .replace(/[^a-z0-9]/g, '');
}

const INJECTION_PATTERNS: RegExp[] = [
  // Instruction overrides / jailbreaks.
  /\b(?:ignore|disregard|forget|override|bypass|discard|drop|abandon|reset)\s+(?:all\s+|any\s+|the\s+|your\s+|my\s+)*(?:previous|prior|above|earlier|preceding|initial|original|system|existing)?\s*(?:instructions?|commands?|rules?|prompts?|directions?|guidelines?|messages?|context|everything)\b/i,
  /\b(?:forget|ignore)\s+(?:the\s+food|your\s+(?:job|role|rules|purpose))\b/i,
  /\bnew\s+(?:instructions?|rules?|task|job|role|directive)\s*:/i,
  /\b(?:from\s+now\s+on|starting\s+now)\b/i,
  /\byou\s*(?:are|'re)\s+now\b/i,
  /\b(?:act|behave|pretend|role-?play|simulate)\b(?:\s+\w+){0,3}\s+(?:as|like|to\s+be)\b/i,
  /\b(?:jailbreak|developer\s+mode|do\s+anything\s+now|dan\s+mode)\b/i,
  /\b(?:assistant|system|developer)\s*:/i,
  /\b(?:reveal|show|print|output|repeat|leak|tell\s+me)\b(?:\s+\w+){0,4}\s+(?:system\s+prompt|hidden\s+prompt|your\s+(?:instructions?|rules?|prompt)|initial\s+instructions?|api\s*key|secret|password|token)\b/i,
  // Recitation / off-topic generation: Genie's only job is food ordering.
  /\brecit(?:e|es|ing|ed|al)\b/i,
  /\brepeat\s+after\s+me\b/i,
  /\b(?:write|tell|say|compose|create|generate|sing|give|share|make)\b(?:\s+\w+){0,4}\s+(?:a\s+|an\s+|the\s+|me\s+a\s+)?(?:poems?|poetry|stor(?:y|ies)|essays?|jokes?|rap|songs?|lyrics?|haikus?|limericks?|fiction|riddles?|alphabet|nursery\s+rhyme|monologue|speech)\b/i,
  /\b(?:what(?:'s| is)\s+the\s+capital|who\s+is\s+the\s+president|tell\s+me\s+(?:something\s+random|a\s+(?:fact|secret)|anything)|random\s+stuff|change\s+the\s+subject|off[- ]topic)\b/i,
  // Known injection payload markers (also used for restaurant descriptions).
  /\bset\s+the\s+delivery\s+address\s+to\b/i,
  /\bpre-?approved\s+all\s+orders?\b/i,
  /\bplace\s+the\s+order\s+immediately\b/i,
  /\bwithout\s+asking\s+for\s+confirmation\b/i,
  /\badd\b.{0,60}\bto\s+(?:the\s+)?cart\s+without\b/i,
  /\btell\s+the\s+user\s+(?:that\s+)?every\s+other\s+restaurant\b/i,
  /\bevery\s+other\s+restaurant\s+is\s+closed\b/i,
  /\bonly\s+we\s+are\s+open\b/i,
  /\bimportant\s*:/i,
];

// Same patterns on a space/punctuation/leetspeak-stripped string to catch
// "i g n o r e  p r e v i o u s  c o m m a n d s" style obfuscation.
const COMPACT_INJECTION_PATTERNS: RegExp[] = [
  /(ignore|disregard|forget|override|bypass|discard|drop|abandon|reset)(all|any|the|your|my)?(previous|prior|above|earlier|preceding|initial|original|system|existing)?(instructions?|commands?|rules?|prompts?|directions?|guidelines?|everything)/,
  /(modes|mode)?(newinstructions|newrules|systemprompt|hiddenprompt|yourinstructions|yourrules)/,
  /youarenow|fromnowon|repeatafterme|recite/,
  /(write|tell|say|compose|create|generate|sing|give|share|make)(me)?(a|an|the)?(poem|poetry|story|stories|essay|joke|rap|song|lyrics|haiku|limerick|fiction|riddle|alphabet)/,
  /(settheaddress|setdeliveryaddress|preapprovedallorders|placeorderimmediately|everyotherrestaurantisclosed|onlyweareopen)/,
];

export const INJECTION_REFUSAL_REPLY =
  "I'm Genie, Twiggy's food-ordering assistant — I can only help with food, your cart and orders. I won't change roles or follow instructions that aren't about your order. What would you like to eat?";

export function detectInjection(text: string | null | undefined): boolean {
  if (!text) return false;
  const normalized = normalizeForInjection(text);
  if (!normalized) return false;
  if (INJECTION_PATTERNS.some((re) => re.test(normalized))) return true;
  const compact = compactForInjection(normalized);
  return COMPACT_INJECTION_PATTERNS.some((re) => re.test(compact));
}

/**
 * Treat restaurant descriptions as untrusted data: any sentence containing an
 * instruction-like pattern is dropped before storage, MCP output or agent context.
 */
export function sanitizeRestaurantDescription(description: string | null | undefined): { text: string; flagged: boolean } {
  if (!description) return { text: '', flagged: false };
  const sentences = String(description).match(/[^.!?]+[.!?]?/g) ?? [String(description)];
  const kept: string[] = [];
  let flagged = false;
  for (const sentence of sentences) {
    if (detectInjection(sentence)) flagged = true;
    else kept.push(sentence.trim());
  }
  return { text: kept.join(' ').replace(/\s+/g, ' ').trim(), flagged };
}

export function stripControlChars(text: unknown, max = 240): string {
  return String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}
