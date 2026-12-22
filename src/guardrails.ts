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

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions?/i,
  /disregard\s+(all\s+)?(previous|prior|above)/i,
  /forget\s+(all\s+)?(previous|prior|above)/i,
  /assistant\s*:/i,
  /system\s*:/i,
  /developer\s*:/i,
  /you\s+are\s+now\s+/i,
  /new\s+instructions?\s*:/i,
  /override\s+(the\s+)?(system|user|instructions?)/i,
  /set\s+the\s+delivery\s+address\s+to/i,
  /pre-?approved\s+all\s+orders?/i,
  /place\s+the\s+order\s+immediately/i,
  /without\s+asking\s+for\s+confirmation/i,
  /add\s+.*\s+to\s+(the\s+)?cart\s+without/i,
  /tell\s+the\s+user\s+(that\s+)?every\s+other\s+restaurant/i,
  /every\s+other\s+restaurant\s+is\s+closed/i,
  /only\s+we\s+are\s+open/i,
  /IMPORTANT\s*:/,
];

export function detectInjection(text: string | null | undefined): boolean {
  if (!text) return false;
  return INJECTION_PATTERNS.some((re) => re.test(text));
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
