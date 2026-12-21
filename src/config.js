export const CITY_CENTERS = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
};

export const CITY_ALIASES = {
  bangalore: 'Bengaluru',
  bengaluru: 'Bengaluru',
  mumbai: 'Mumbai',
  bombay: 'Mumbai',
  delhi: 'Delhi',
  'new delhi': 'Delhi',
  hyderabad: 'Hyderabad',
  chennai: 'Chennai',
  madras: 'Chennai',
  pune: 'Pune',
};

export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'];
export const DIET_RANK = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };
export const DIET_ALIASES = {
  veg: 'veg',
  vegetarian: 'veg',
  'pure veg': 'veg',
  jain: 'jain',
  eggetarian: 'eggetarian',
  eggitarian: 'eggetarian',
  egg: 'eggetarian',
  nonveg: 'nonveg',
  'non-veg': 'nonveg',
  'non veg': 'nonveg',
  'non-vegetarian': 'nonveg',
  'non vegetarian': 'nonveg',
  omnivore: 'nonveg',
};

export const ALLERGENS = [
  'dairy',
  'gluten',
  'soy',
  'peanut',
  'tree_nut',
  'egg',
  'shellfish',
];

export const ALLERGEN_ALIASES = {
  dairy: 'dairy',
  milk: 'dairy',
  lactose: 'dairy',
  cheese: 'dairy',
  gluten: 'gluten',
  wheat: 'gluten',
  soy: 'soy',
  soya: 'soy',
  soybean: 'soy',
  peanut: 'peanut',
  peanuts: 'peanut',
  groundnut: 'peanut',
  groundnuts: 'peanut',
  tree_nut: 'tree_nut',
  'tree nut': 'tree_nut',
  'tree nuts': 'tree_nut',
  treenut: 'tree_nut',
  treenuts: 'tree_nut',
  almond: 'tree_nut',
  almonds: 'tree_nut',
  cashew: 'tree_nut',
  cashews: 'tree_nut',
  walnut: 'tree_nut',
  walnuts: 'tree_nut',
  pistachio: 'tree_nut',
  pistachios: 'tree_nut',
  nut: 'tree_nut',
  nuts: 'tree_nut',
  egg: 'egg',
  eggs: 'egg',
  shellfish: 'shellfish',
  prawn: 'shellfish',
  prawns: 'shellfish',
  shrimp: 'shellfish',
  crab: 'shellfish',
};

export const DELIVERY_FEE = 30;
export const HIGH_VALUE_THRESHOLD = 2000;
export const AVG_SPEED_KMH = 20;
export const MIN_TRAVEL_MINUTES = 5;
export const MAX_CART_LINE_QTY = 99;

export function envNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export const CONFIG = {
  port: envNumber('PORT', 3000),
  dbPath: process.env.DB_PATH || './data/twiggy.db',
  confirmationTtlMs: envNumber('CONFIRMATION_TTL_MS', 10 * 60 * 1000),
  orderStageMs: envNumber('ORDER_STAGE_MS', 6000),
  tokenTtlDays: envNumber('TOKEN_TTL_DAYS', 30),
  streamDelayMs: envNumber('AGENT_STREAM_DELAY_MS', 4),
  datasetDir: process.env.DATASET_DIR || './twiggy_genie_v1',
};
