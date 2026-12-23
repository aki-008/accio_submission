import type { Diet } from './types.js';

// Load .env (if present) before reading any env vars below. No-op when absent.
try {
  process.loadEnvFile();
} catch {
  /* .env is optional; real environment variables win */
}

export const CITY_CENTERS: Record<string, { lat: number; lng: number }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
};

export const CITY_LIST = Object.keys(CITY_CENTERS);

export const DIETS: Diet[] = ['veg', 'jain', 'eggetarian', 'nonveg'];
export const DIET_RANK: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };
export const DIET_ALIASES: Record<string, Diet> = {
  veg: 'veg', vegetarian: 'veg', 'pure veg': 'veg',
  jain: 'jain',
  eggetarian: 'eggetarian', eggitarian: 'eggetarian', egg: 'eggetarian',
  nonveg: 'nonveg', 'non-veg': 'nonveg', 'non veg': 'nonveg',
  'non-vegetarian': 'nonveg', 'non vegetarian': 'nonveg', omnivore: 'nonveg',
};

export const ALLERGENS = ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'];

export const ALLERGEN_ALIASES: Record<string, string> = {
  dairy: 'dairy', milk: 'dairy', lactose: 'dairy', cheese: 'dairy',
  gluten: 'gluten', wheat: 'gluten',
  soy: 'soy', soya: 'soy', soybean: 'soy',
  peanut: 'peanut', peanuts: 'peanut', groundnut: 'peanut', groundnuts: 'peanut',
  tree_nut: 'tree_nut', 'tree nut': 'tree_nut', 'tree nuts': 'tree_nut',
  treenut: 'tree_nut', treenuts: 'tree_nut',
  almond: 'tree_nut', almonds: 'tree_nut', cashew: 'tree_nut', cashews: 'tree_nut',
  walnut: 'tree_nut', walnuts: 'tree_nut', pistachio: 'tree_nut', pistachios: 'tree_nut',
  nut: 'tree_nut', nuts: 'tree_nut',
  egg: 'egg', eggs: 'egg',
  shellfish: 'shellfish', prawn: 'shellfish', prawns: 'shellfish', shrimp: 'shellfish', crab: 'shellfish',
};

export const DELIVERY_FEE = 30;
export const HIGH_VALUE_THRESHOLD = 2000;
export const AVG_SPEED_KMH = 20;
export const MIN_TRAVEL_MINUTES = 5;
export const MAX_CART_LINE_QTY = 99;

export function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export const CONFIG = {
  port: envNumber('PORT', 3000),
  // Serverless filesystems are read-only except /tmp: on Vercel keep the
  // SQLite file there (ephemeral per instance — see README "Deploying").
  dbPath: process.env.DB_PATH || (process.env.VERCEL ? '/tmp/twiggy.db' : './data/twiggy.db'),
  confirmationTtlMs: envNumber('CONFIRMATION_TTL_MS', 10 * 60 * 1000),
  orderStageMs: envNumber('ORDER_STAGE_MS', 6000),
  tokenTtlDays: envNumber('TOKEN_TTL_DAYS', 30),
  datasetDir: process.env.DATASET_DIR || './twiggy_genie_v1',
};

export type GenieProvider = 'openai' | 'deterministic';

/**
 * Live-read LLM configuration (not frozen at import time, so scripts/tests can
 * toggle providers via process.env). Provider resolution:
 * GENIE_PROVIDER=openai|deterministic forces a mode; anything else ("auto")
 * uses OpenAI when OPENAI_API_KEY is set and falls back to deterministic.
 */
export function llmConfig(): {
  apiKey: string | null;
  model: string;
  /** Custom OpenAI-compatible provider endpoint (e.g. OpenRouter, Groq, local Ollama/LM Studio). Undefined = api.openai.com. */
  baseUrl: string | undefined;
  /** Extra headers for custom providers/gateways, from OPENAI_DEFAULT_HEADERS (JSON object). */
  headers: Record<string, string>;
  provider: GenieProvider;
  forced: boolean;
} {
  const apiKey = process.env.OPENAI_API_KEY?.trim() || null;
  const forcedRaw = (process.env.GENIE_PROVIDER ?? 'auto').trim().toLowerCase();
  const forced = forcedRaw === 'openai' || forcedRaw === 'deterministic';
  const rawBaseUrl = process.env.OPENAI_BASE_URL?.trim() || undefined;
  let headers: Record<string, string> = {};
  const rawHeaders = process.env.OPENAI_DEFAULT_HEADERS?.trim();
  if (rawHeaders) {
    try {
      const parsed = JSON.parse(rawHeaders) as Record<string, unknown>;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        headers = Object.fromEntries(
          Object.entries(parsed).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, v as string]),
        );
      }
    } catch {
      /* malformed JSON: ignore, provider falls back to plain requests */
    }
  }
  return {
    apiKey,
    model: process.env.OPENAI_MODEL?.trim() || 'gpt-4o-mini',
    baseUrl: rawBaseUrl ? rawBaseUrl.replace(/\/+$/, '') : undefined,
    headers,
    provider: forcedRaw === 'deterministic' ? 'deterministic' : apiKey ? 'openai' : 'deterministic',
    forced,
  };
}
