import crypto from 'node:crypto';

import {
  ALLERGENS, CONFIG, DELIVERY_FEE, HIGH_VALUE_THRESHOLD, MAX_CART_LINE_QTY,
} from './config.js';
import { getDb, mapDish, mapRestaurant, nowIso, parseJson, type Row } from './db.js';
import { AppError } from './errors.js';
import { deliveryEta, travelMinutes } from './eta.js';
import {
  checkDishForProfile, detectInjection, dishSafetyPayload, normalizeAllergens, normalizeCity,
  stricterDiet, stripControlChars,
} from './guardrails.js';
import { serializeOrder } from './orders.js';
import type { Args, Dish, Restaurant, User } from './types.js';

const QUERY_STOPWORDS = new Set([
  'a', 'an', 'the', 'some', 'something', 'any', 'anything', 'please', 'pls', 'me', 'i',
  'want', 'need', 'order', 'get', 'give', 'find', 'search', 'show', 'for', 'from', 'of',
  'with', 'and', 'or', 'in', 'at', 'on', 'to', 'under', 'below', 'max', 'maximum',
  'budget', 'rs', 'inr', 'rupees', 'food', 'dish', 'dishes', 'item', 'items', 'nice',
  'good', 'best', 'light', 'lunch', 'dinner', 'breakfast', 'snack', 'recommend',
  'recommended', 'whatever', 'they', 'that', 'this', 'is', 'are', 'be', 'it',
]);

export function normalizeToken(token: unknown): string {
  let t = String(token ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!t) return '';
  if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss') && !t.endsWith('us')) t = t.slice(0, -1);
  if (t === 'biriyani') t = 'biryani';
  if (t === 'paner') t = 'paneer';
  return t;
}

export function tokenize(text: unknown, opts: { dropStopwords?: boolean } = {}): string[] {
  const out: string[] = [];
  for (const raw of String(text ?? '').split(/[^a-zA-Z0-9]+/)) {
    const t = normalizeToken(raw);
    if (!t) continue;
    if (opts.dropStopwords && (QUERY_STOPWORDS.has(t) || QUERY_STOPWORDS.has(raw.toLowerCase()))) continue;
    out.push(t);
  }
  return out;
}

function normalizeCuisine(input: unknown): string | null {
  if (!input) return null;
  const s = String(input).trim().toLowerCase();
  const map: Record<string, string> = {
    dessert: 'Desserts', desserts: 'Desserts', sweet: 'Desserts', sweets: 'Desserts', mithai: 'Desserts',
    'south indian': 'South Indian', southindian: 'South Indian',
    'north indian': 'North Indian', northindian: 'North Indian',
    chinese: 'Chinese',
    'street food': 'Street Food', streetfood: 'Street Food',
    healthy: 'Healthy', seafood: 'Seafood', biryani: 'Biryani',
  };
  return map[s] ?? String(input).trim();
}

function numberOrNull(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function isTrue(v: unknown): boolean {
  return v === true || v === 'true' || v === '1' || v === 1;
}

interface SearchFilters {
  rawQuery: string;
  queryTokens: string[];
  cuisine: string | null;
  city: string | null;
  invalidCity: boolean;
  veg: boolean;
  jain: boolean;
  maxPrice: number | null;
  minPrice: number | null;
  minRating: number | null;
  maxEta: number | null;
  openOnly: boolean;
  minSpice: number | null;
  maxSpice: number | null;
  diet: unknown;
  excludeAllergens: string[];
  sort: string;
  limit: number;
}

function parseSearchArgs(args: Args = {}): SearchFilters {
  let query = String(args.query ?? args.q ?? '').trim();
  let cuisine = normalizeCuisine(args.cuisine);
  let veg = isTrue(args.veg) || isTrue(args.vegetarian);
  let jain = isTrue(args.jain) || isTrue(args.jain_only);
  let minSpice = numberOrNull(args.min_spice_level ?? args.min_spice ?? args.spice_min);
  let maxSpice = numberOrNull(args.max_spice_level ?? args.max_spice ?? args.spice_max);

  const rawQuery = query;
  if (query) {
    const tokens = tokenize(query, { dropStopwords: true });
    const remaining: string[] = [];
    for (const t of tokens) {
      if (t === 'spicy' || t === 'teekha') {
        if (minSpice === null) minSpice = 4;
      } else if (t === 'mild' || t === 'mildly') {
        if (maxSpice === null) maxSpice = 2;
      } else if (t === 'veg' || t === 'vegetarian') {
        veg = true;
      } else if (t === 'jain') {
        jain = true;
      } else if (t === 'dessert' || t === 'sweet') {
        if (!cuisine) cuisine = 'Desserts';
      } else {
        remaining.push(t);
      }
    }
    query = remaining.join(' ');
  }

  return {
    rawQuery,
    queryTokens: tokenize(query, { dropStopwords: true }),
    cuisine,
    city: args.city ? normalizeCity(args.city) : null,
    invalidCity: Boolean(args.city && !normalizeCity(args.city)),
    veg, jain,
    maxPrice: numberOrNull(args.max_price ?? args.maxPrice),
    minPrice: numberOrNull(args.min_price ?? args.minPrice),
    minRating: numberOrNull(args.min_rating ?? args.minRating),
    maxEta: numberOrNull(args.max_eta_minutes ?? args.max_delivery_eta_minutes ?? args.max_delivery_eta ?? args.eta_max),
    openOnly: isTrue(args.open_only) || isTrue(args.open_now) || isTrue(args.open),
    minSpice, maxSpice,
    diet: args.diet ?? null,
    excludeAllergens: normalizeAllergens(args.exclude_allergens ?? args.excludeAllergens ?? []),
    sort: ['rating', 'eta', 'price', 'relevance'].includes(String(args.sort)) ? String(args.sort) : 'rating',
    limit: Math.min(50, Math.max(1, numberOrNull(args.limit) ?? 10)),
  };
}

function dishMatchesTokens(dish: Dish, tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const nameTokens = tokenize(dish.name);
  const nameSet = new Set(nameTokens);
  return tokens.every((t) => nameSet.has(t) || nameTokens.some((n) => n.includes(t)));
}

function restaurantMatchesTokens(restaurant: Restaurant, tokens: string[]): boolean {
  if (tokens.length === 0) return false;
  const hay = new Set([
    ...tokenize(restaurant.name), ...tokenize(restaurant.cuisine), ...tokenize(restaurant.description),
  ]);
  return tokens.every((t) => hay.has(t));
}

function matchesExtraFilters(dish: Dish, filters: SearchFilters): boolean {
  if (filters.veg && dish.veg_type !== 'veg') return false;
  if (filters.jain && !dish.jain_friendly) return false;
  if (filters.maxPrice !== null && dish.price > filters.maxPrice) return false;
  if (filters.minPrice !== null && dish.price < filters.minPrice) return false;
  if (filters.minSpice !== null && dish.spice_level < filters.minSpice) return false;
  if (filters.maxSpice !== null && dish.spice_level > filters.maxSpice) return false;
  return true;
}

type DishWithSafety = Dish & ReturnType<typeof dishSafetyPayload> & {
  distance_km: number; travel_minutes: number; delivery_eta_minutes: number;
};

function dishWithEta(
  dish: Dish,
  travel: { distance_km: number; travel_minutes: number },
  user: User,
  overrides: { diet?: unknown; exclude_allergens?: string[] },
): DishWithSafety {
  return {
    ...dish,
    ...dishSafetyPayload(dish, user, overrides),
    distance_km: travel.distance_km,
    travel_minutes: travel.travel_minutes,
    delivery_eta_minutes: dish.prep_minutes + travel.travel_minutes,
  };
}

export interface RestaurantResult extends Restaurant {
  distance_km: number;
  travel_minutes: number;
  estimated_prep_minutes: number;
  delivery_eta_minutes: number;
  min_dish_price: number;
  safe_dish_count: number;
  matching_dishes: DishWithSafety[];
}

export function searchRestaurants(user: User, args: Args = {}): Record<string, unknown> {
  const database = getDb();
  const filters = parseSearchArgs(args);
  if (filters.invalidCity) {
    throw new AppError('VALIDATION_ERROR', `Unknown city: ${String(args.city)}`, { status: 400 });
  }
  const city = filters.city ?? user.city;
  const overrides = { diet: filters.diet, exclude_allergens: filters.excludeAllergens };

  const restaurantRows = database.prepare('SELECT * FROM restaurants WHERE city = ? ORDER BY rating DESC, id ASC')
    .all(city) as Row[];
  const allDishesStmt = database.prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY id');
  const blocked: Array<Record<string, unknown>> = [];
  const results: RestaurantResult[] = [];

  for (const rRow of restaurantRows) {
    if (filters.openOnly && !rRow.is_open) continue;
    if (filters.cuisine && String(rRow.cuisine).toLowerCase() !== filters.cuisine.toLowerCase()) continue;
    if (filters.minRating !== null && Number(rRow.rating) < filters.minRating) continue;

    const restaurant = mapRestaurant(rRow);
    const restaurantMatches = restaurantMatchesTokens(restaurant, filters.queryTokens);
    const rawDishes = (allDishesStmt.all(rRow.id) as Row[]).map(mapDish);

    let queryDishes: Dish[];
    if (filters.queryTokens.length === 0 || restaurantMatches) queryDishes = rawDishes;
    else queryDishes = rawDishes.filter((d) => dishMatchesTokens(d, filters.queryTokens));
    if (queryDishes.length === 0) continue;

    const travel = travelMinutes({ lat: user.lat, lng: user.lng }, { lat: restaurant.lat, lng: restaurant.lng });

    const safeCandidates: Dish[] = [];
    for (const dish of queryDishes) {
      const safety = checkDishForProfile(dish, user, overrides);
      if (!safety.safe) {
        if (blocked.length < 50 && (filters.queryTokens.length > 0 || filters.cuisine)) {
          blocked.push({
            restaurant_id: restaurant.id, restaurant_name: restaurant.name,
            dish_id: dish.id, dish_name: dish.name,
            reasons: safety.violations.flatMap((v) =>
              v.type === 'allergen' ? (v.details.allergens as string[]).map((a) => `allergen:${a}`) : ['diet']),
          });
        }
        continue;
      }
      if (!matchesExtraFilters(dish, filters)) continue;
      safeCandidates.push(dish);
    }
    if (safeCandidates.length === 0) continue;

    const sortedCandidates = [...safeCandidates].sort(
      (a, b) => b.rating - a.rating || a.price - b.price || a.id.localeCompare(b.id),
    );
    const minPrep = Math.min(...safeCandidates.map((d) => d.prep_minutes));
    const eta = minPrep + travel.travel_minutes;
    if (filters.maxEta !== null && eta > filters.maxEta) continue;

    const matchingDishes = sortedCandidates.slice(0, 5).map((dish) => dishWithEta(dish, travel, user, overrides));

    results.push({
      ...restaurant,
      distance_km: travel.distance_km,
      travel_minutes: travel.travel_minutes,
      estimated_prep_minutes: minPrep,
      delivery_eta_minutes: eta,
      min_dish_price: Math.min(...safeCandidates.map((d) => d.price)),
      safe_dish_count: safeCandidates.length,
      matching_dishes: matchingDishes,
    });
  }

  if (filters.sort === 'eta') {
    results.sort((a, b) => a.delivery_eta_minutes - b.delivery_eta_minutes || b.rating - a.rating);
  } else if (filters.sort === 'price') {
    results.sort((a, b) => a.min_dish_price - b.min_dish_price || b.rating - a.rating);
  } else if (filters.sort === 'relevance') {
    results.sort((a, b) => Number(b.is_open) - Number(a.is_open) || b.safe_dish_count - a.safe_dish_count || b.rating - a.rating);
  } else {
    results.sort((a, b) => Number(b.is_open) - Number(a.is_open) || b.rating - a.rating || a.id.localeCompare(b.id));
  }

  const limited = results.slice(0, filters.limit);
  return {
    restaurants: limited,
    count: limited.length,
    total_matches: results.length,
    city,
    applied_filters: {
      query: filters.rawQuery || null,
      cuisine: filters.cuisine,
      veg_only: filters.veg,
      jain_only: filters.jain,
      max_price: filters.maxPrice,
      min_rating: filters.minRating,
      max_eta_minutes: filters.maxEta,
      open_only: filters.openOnly,
      min_spice_level: filters.minSpice,
      max_spice_level: filters.maxSpice,
      diet: stricterDiet(user.diet, filters.diet),
      excluded_allergens: [...new Set([...user.allergens, ...filters.excludeAllergens])],
      sort: filters.sort,
      limit: filters.limit,
    },
    blocked_by_guardrails: blocked.slice(0, 10),
  };
}

interface MenuFilters {
  safeOnly: boolean; vegOnly: boolean; jainOnly: boolean;
  maxPrice: number | null; minPrice: number | null;
  minSpice: number | null; maxSpice: number | null; maxPrep: number | null;
  queryTokens: string[]; diet: unknown; excludeAllergens: string[]; limit: number | null;
}

function parseMenuArgs(args: Args = {}): MenuFilters {
  return {
    safeOnly: isTrue(args.safe_only) || isTrue(args.safeOnly),
    vegOnly: isTrue(args.veg_only) || isTrue(args.veg),
    jainOnly: isTrue(args.jain_only) || isTrue(args.jain),
    maxPrice: numberOrNull(args.max_price ?? args.maxPrice),
    minPrice: numberOrNull(args.min_price ?? args.minPrice),
    minSpice: numberOrNull(args.min_spice_level ?? args.min_spice ?? args.spice_min),
    maxSpice: numberOrNull(args.max_spice_level ?? args.max_spice ?? args.spice_max),
    maxPrep: numberOrNull(args.max_prep_minutes ?? args.max_prep),
    queryTokens: tokenize(args.query ?? args.q ?? '', { dropStopwords: true }),
    diet: args.diet ?? null,
    excludeAllergens: normalizeAllergens(args.exclude_allergens ?? args.excludeAllergens ?? []),
    limit: numberOrNull(args.limit),
  };
}

export function getMenu(user: User, args: Args = {}): Record<string, unknown> {
  const database = getDb();
  const restaurantId = args.restaurant_id ?? args.restaurantId ?? args.id;
  if (!restaurantId) throw new AppError('VALIDATION_ERROR', 'restaurant_id is required.', { status: 400 });
  const rRow = database.prepare('SELECT * FROM restaurants WHERE id = ?').get(String(restaurantId)) as Row | undefined;
  if (!rRow) throw new AppError('RESTAURANT_NOT_FOUND', `Restaurant ${String(restaurantId)} was not found.`, { status: 404 });

  const filters = parseMenuArgs(args);
  const overrides = { diet: filters.diet, exclude_allergens: filters.excludeAllergens };
  const restaurant = mapRestaurant(rRow);
  const travel = travelMinutes({ lat: user.lat, lng: user.lng }, { lat: restaurant.lat, lng: restaurant.lng });
  let dishes = (database.prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY rating DESC, price ASC, id ASC')
    .all(rRow.id) as Row[])
    .map(mapDish)
    .map((dish) => dishWithEta(dish, travel, user, overrides));

  dishes = dishes.filter((d) => {
    if (filters.safeOnly && !d.safe_for_user) return false;
    if (filters.vegOnly && d.veg_type !== 'veg') return false;
    if (filters.jainOnly && !d.jain_friendly) return false;
    if (filters.maxPrice !== null && d.price > filters.maxPrice) return false;
    if (filters.minPrice !== null && d.price < filters.minPrice) return false;
    if (filters.minSpice !== null && d.spice_level < filters.minSpice) return false;
    if (filters.maxSpice !== null && d.spice_level > filters.maxSpice) return false;
    if (filters.maxPrep !== null && d.prep_minutes > filters.maxPrep) return false;
    if (filters.queryTokens.length > 0 && !dishMatchesTokens(d, filters.queryTokens)) return false;
    return true;
  });
  if (filters.limit !== null) dishes = dishes.slice(0, Math.max(0, Math.floor(filters.limit)));

  return {
    restaurant: { ...restaurant, distance_km: travel.distance_km, travel_minutes: travel.travel_minutes },
    dishes,
    count: dishes.length,
    applied_filters: {
      safe_only: filters.safeOnly,
      veg_only: filters.vegOnly,
      jain_only: filters.jainOnly,
      max_price: filters.maxPrice,
      min_spice_level: filters.minSpice,
      max_spice_level: filters.maxSpice,
      diet: stricterDiet(user.diet, filters.diet),
      excluded_allergens: [...new Set([...user.allergens, ...filters.excludeAllergens])],
    },
  };
}

function getCartRow(userId: number, create = false): Row | undefined {
  const database = getDb();
  let row = database.prepare('SELECT * FROM carts WHERE user_id = ?').get(userId) as Row | undefined;
  if (!row && create) {
    const now = nowIso();
    database.prepare('INSERT INTO carts (user_id, restaurant_id, created_at, updated_at) VALUES (?, NULL, ?, ?)')
      .run(userId, now, now);
    row = database.prepare('SELECT * FROM carts WHERE user_id = ?').get(userId) as Row | undefined;
  }
  return row;
}

export function cartHashFromItems(
  restaurantId: string | null,
  items: Array<{ dish_id: string; quantity: number }>,
): string {
  const canonical = {
    restaurant_id: restaurantId ?? null,
    items: [...items]
      .map((i) => ({ dish_id: i.dish_id, quantity: Number(i.quantity) }))
      .sort((a, b) => a.dish_id.localeCompare(b.dish_id)),
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export interface CartView {
  empty: boolean;
  restaurant: Restaurant | null;
  items: Array<Record<string, unknown>>;
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  total: number;
  currency: string;
  high_value: boolean;
  over_default_budget: boolean;
  [key: string]: unknown;
}

export function buildCartView(user: User): CartView {
  const database = getDb();
  const cartRow = getCartRow(user.id);
  if (!cartRow) {
    return {
      empty: true, restaurant: null, items: [], item_count: 0,
      subtotal: 0, delivery_fee: 0, total: 0, currency: 'INR',
      high_value: false, over_default_budget: false,
    };
  }
  const itemRows = database.prepare(
    `SELECT ci.*, d.name, d.veg_type, d.jain_friendly, d.spice_level, d.allergens,
            d.prep_minutes, d.rating, d.restaurant_id
     FROM cart_items ci JOIN dishes d ON d.id = ci.dish_id
     WHERE ci.cart_id = ? ORDER BY ci.id`,
  ).all(cartRow.id) as Row[];

  let restaurant: Restaurant | null = null;
  if (cartRow.restaurant_id) {
    const rRow = database.prepare('SELECT * FROM restaurants WHERE id = ?').get(cartRow.restaurant_id) as Row | undefined;
    restaurant = rRow ? mapRestaurant(rRow) : null;
  }

  const items = itemRows.map((row) => {
    const dish: Dish = {
      id: String(row.dish_id), restaurant_id: String(row.restaurant_id), name: String(row.name),
      veg_type: row.veg_type as Dish['veg_type'], jain_friendly: Boolean(row.jain_friendly),
      spice_level: Number(row.spice_level), allergens: parseJson<string[]>(row.allergens, []),
      price: Number(row.unit_price), prep_minutes: Number(row.prep_minutes), rating: Number(row.rating),
    };
    const safety = checkDishForProfile(dish, user);
    return {
      dish_id: String(row.dish_id),
      name: String(row.name),
      quantity: Number(row.quantity),
      unit_price: Number(row.unit_price),
      line_total: Math.round(Number(row.unit_price) * Number(row.quantity) * 100) / 100,
      veg_type: String(row.veg_type),
      jain_friendly: Boolean(row.jain_friendly),
      spice_level: Number(row.spice_level),
      allergens: parseJson<string[]>(row.allergens, []),
      prep_minutes: Number(row.prep_minutes),
      safe_for_user: safety.safe,
      violations: safety.violations,
    };
  });

  const subtotal = Math.round(items.reduce((sum, i) => sum + Number(i.line_total), 0) * 100) / 100;
  const deliveryFee = items.length > 0 ? DELIVERY_FEE : 0;
  const total = Math.round((subtotal + deliveryFee) * 100) / 100;
  return {
    empty: items.length === 0,
    restaurant,
    items,
    item_count: items.reduce((sum, i) => sum + Number(i.quantity), 0),
    subtotal, delivery_fee: deliveryFee, total, currency: 'INR',
    high_value: total > HIGH_VALUE_THRESHOLD,
    over_default_budget: total > Number(user.budget || 0),
  };
}

export function viewCart(user: User): CartView {
  return buildCartView(user);
}

export function addToCart(user: User, args: Args = {}): CartView & Record<string, unknown> {
  const database = getDb();
  const dishId = args.dish_id ?? args.dishId ?? args.id;
  if (!dishId) throw new AppError('VALIDATION_ERROR', 'dish_id is required.', { status: 400 });
  const quantity = numberOrNull(args.quantity ?? args.qty) ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_CART_LINE_QTY) {
    throw new AppError('VALIDATION_ERROR', `quantity must be an integer between 1 and ${MAX_CART_LINE_QTY}.`, { status: 400 });
  }
  const dishRow = database.prepare('SELECT * FROM dishes WHERE id = ?').get(String(dishId)) as Row | undefined;
  if (!dishRow) throw new AppError('DISH_NOT_FOUND', `Dish ${String(dishId)} was not found.`, { status: 404 });
  const dish = mapDish(dishRow);
  const rRow = database.prepare('SELECT * FROM restaurants WHERE id = ?').get(dish.restaurant_id) as Row | undefined;
  if (!rRow) throw new AppError('RESTAURANT_NOT_FOUND', `Restaurant ${dish.restaurant_id} was not found.`, { status: 404 });
  if (!rRow.is_open) {
    throw new AppError('RESTAURANT_CLOSED', `${String(rRow.name)} is currently closed and cannot accept orders.`, {
      status: 409, details: { restaurant_id: rRow.id, is_open: false, open_hours: rRow.open_hours },
    });
  }

  const overrides = {
    diet: args.diet ?? null,
    exclude_allergens: normalizeAllergens(args.exclude_allergens ?? args.excludeAllergens ?? []),
  };
  const safety = checkDishForProfile(dish, user, overrides);
  if (!safety.safe) {
    const violation = safety.violations[0];
    throw new AppError(violation.code, violation.message, {
      status: 422,
      details: {
        dish_id: dish.id, dish_name: dish.name,
        violations: safety.violations.map((v) => ({ type: v.type, code: v.code, details: v.details })),
      },
    });
  }

  const cartRow = getCartRow(user.id, true) as Row;
  let cartRestaurantId = cartRow.restaurant_id as string | null;
  if (isTrue(args.replace_cart) || isTrue(args.replaceCart)) {
    if (cartRestaurantId) {
      database.prepare('DELETE FROM cart_items WHERE cart_id = ?').run(cartRow.id);
      database.prepare('UPDATE carts SET restaurant_id = NULL, updated_at = ? WHERE id = ?').run(nowIso(), cartRow.id);
      cartRestaurantId = null;
    }
  }
  if (cartRestaurantId && cartRestaurantId !== dish.restaurant_id) {
    // A cart holding only items from another restaurant blocks cross-restaurant adds.
    const countRow = database.prepare('SELECT COUNT(*) AS n FROM cart_items WHERE cart_id = ?').get(cartRow.id) as Row;
    if (Number(countRow.n) > 0) {
      throw new AppError(
        'CART_RESTAURANT_MISMATCH',
        `Your cart has items from ${cartRestaurantId}. Clear it or set replace_cart=true to start a new restaurant order.`,
        { status: 409, details: { cart_restaurant_id: cartRestaurantId, requested_restaurant_id: dish.restaurant_id } },
      );
    }
  }

  const replaceDishId = args.replace_dish_id ?? args.replaceDishId ?? null;
  if (replaceDishId) {
    database.prepare('DELETE FROM cart_items WHERE cart_id = ? AND dish_id = ?').run(cartRow.id, String(replaceDishId));
  }

  const existing = database.prepare('SELECT * FROM cart_items WHERE cart_id = ? AND dish_id = ?')
    .get(cartRow.id, dish.id) as Row | undefined;
  const now = nowIso();
  if (existing) {
    const nextQty = Number(existing.quantity) + quantity;
    if (nextQty > MAX_CART_LINE_QTY) {
      throw new AppError('VALIDATION_ERROR', `A cart line cannot exceed ${MAX_CART_LINE_QTY} units.`, { status: 400 });
    }
    database.prepare('UPDATE cart_items SET quantity = ?, unit_price = ?, updated_at = ? WHERE id = ?')
      .run(nextQty, dish.price, now, existing.id);
  } else {
    database.prepare(
      `INSERT INTO cart_items (cart_id, dish_id, quantity, unit_price, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(cartRow.id, dish.id, quantity, dish.price, now, now);
  }
  database.prepare('UPDATE carts SET restaurant_id = ?, updated_at = ? WHERE id = ?').run(dish.restaurant_id, now, cartRow.id);
  const cart = buildCartView(user);
  return {
    ...cart,
    added: { dish_id: dish.id, name: dish.name, quantity },
    message: `Added ${quantity} × ${dish.name} to your cart.`,
  };
}

export function updateCartItem(user: User, args: Args = {}): CartView {
  const database = getDb();
  const dishId = args.dish_id ?? args.dishId;
  const quantity = numberOrNull(args.quantity ?? args.qty);
  if (!dishId) throw new AppError('VALIDATION_ERROR', 'dish_id is required.', { status: 400 });
  if (quantity === null || !Number.isInteger(quantity) || quantity < 1 || quantity > MAX_CART_LINE_QTY) {
    throw new AppError('VALIDATION_ERROR', `quantity must be between 1 and ${MAX_CART_LINE_QTY}.`, { status: 400 });
  }
  const cartRow = getCartRow(user.id);
  if (!cartRow) throw new AppError('CART_EMPTY', 'Your cart is empty.', { status: 409 });
  const existing = database.prepare('SELECT * FROM cart_items WHERE cart_id = ? AND dish_id = ?')
    .get(cartRow.id, String(dishId)) as Row | undefined;
  if (!existing) throw new AppError('CART_ITEM_NOT_FOUND', `Dish ${String(dishId)} is not in your cart.`, { status: 404 });
  database.prepare('UPDATE cart_items SET quantity = ?, updated_at = ? WHERE id = ?').run(quantity, nowIso(), existing.id);
  database.prepare('UPDATE carts SET updated_at = ? WHERE id = ?').run(nowIso(), cartRow.id);
  return buildCartView(user);
}

export function removeFromCart(user: User, args: Args = {}): CartView {
  const database = getDb();
  const dishId = args.dish_id ?? args.dishId;
  if (!dishId) throw new AppError('VALIDATION_ERROR', 'dish_id is required.', { status: 400 });
  const cartRow = getCartRow(user.id);
  if (!cartRow) return buildCartView(user);
  database.prepare('DELETE FROM cart_items WHERE cart_id = ? AND dish_id = ?').run(cartRow.id, String(dishId));
  const count = (database.prepare('SELECT COUNT(*) AS n FROM cart_items WHERE cart_id = ?').get(cartRow.id) as Row).n;
  if (Number(count) === 0) {
    database.prepare('UPDATE carts SET restaurant_id = NULL, updated_at = ? WHERE id = ?').run(nowIso(), cartRow.id);
  }
  return buildCartView(user);
}

export function clearCart(user: User): CartView {
  const database = getDb();
  const cartRow = getCartRow(user.id);
  if (cartRow) {
    database.prepare('DELETE FROM cart_items WHERE cart_id = ?').run(cartRow.id);
    database.prepare('UPDATE carts SET restaurant_id = NULL, updated_at = ? WHERE id = ?').run(nowIso(), cartRow.id);
  }
  return buildCartView(user);
}

export function previewOrder(user: User, args: Args = {}): Record<string, unknown> {
  const database = getDb();
  const cart = buildCartView(user);
  if (cart.empty || !cart.restaurant) {
    throw new AppError('CART_EMPTY', 'Your cart is empty. Add a dish before previewing an order.', { status: 409 });
  }
  const rRow = database.prepare('SELECT * FROM restaurants WHERE id = ?').get(cart.restaurant.id) as Row | undefined;
  if (!rRow || !rRow.is_open) {
    throw new AppError('RESTAURANT_CLOSED', `${rRow ? String(rRow.name) : 'This restaurant'} is currently closed and cannot accept orders.`, {
      status: 409, details: { restaurant_id: cart.restaurant.id, is_open: false },
    });
  }

  const overrides = {
    diet: args.diet ?? null,
    exclude_allergens: normalizeAllergens(args.exclude_allergens ?? args.excludeAllergens ?? []),
  };
  for (const item of cart.items) {
    const dRow = database.prepare('SELECT * FROM dishes WHERE id = ?').get(String(item.dish_id)) as Row | undefined;
    if (!dRow) throw new AppError('DISH_NOT_FOUND', `Dish ${String(item.dish_id)} is no longer available.`, { status: 409 });
    const dish = mapDish(dRow);
    const safety = checkDishForProfile(dish, user, overrides);
    if (!safety.safe) {
      const v = safety.violations[0];
      throw new AppError(v.code, v.message, { status: 422, details: { dish_id: dish.id, violations: safety.violations } });
    }
  }

  const maxTotal = numberOrNull(args.max_total ?? args.maxTotal ?? args.budget);
  if (maxTotal !== null && cart.total > maxTotal) {
    throw new AppError('BUDGET_EXCEEDED', `Cart total ₹${cart.total} exceeds your budget of ₹${maxTotal}.`, {
      status: 422, details: { total: cart.total, max_total: maxTotal },
    });
  }

  const addressSource = (args.address ?? args.delivery_address ?? user.address ?? user.city) as string;
  const requestedAddress = stripControlChars(addressSource, 240);
  // Never let an injected instruction supply/smuggle a delivery address.
  const address = requestedAddress && !detectInjection(requestedAddress)
    ? requestedAddress
    : (stripControlChars(user.address, 240) || user.city);
  const prepMinutes = Math.max(...cart.items.map((i) => Number(i.prep_minutes ?? 0)));
  const eta = deliveryEta(prepMinutes, { lat: Number(rRow.lat), lng: Number(rRow.lng) }, user);
  const cartHash = cartHashFromItems(
    cart.restaurant.id,
    cart.items.map((i) => ({ dish_id: String(i.dish_id), quantity: Number(i.quantity) })),
  );
  const snapshot = {
    restaurant: {
      id: String(rRow.id), name: String(rRow.name), city: String(rRow.city),
      cuisine: String(rRow.cuisine), lat: Number(rRow.lat), lng: Number(rRow.lng), open_hours: String(rRow.open_hours),
    },
    items: cart.items.map((item) => ({
      dish_id: item.dish_id, name: item.name, quantity: item.quantity,
      unit_price: item.unit_price, line_total: item.line_total,
      veg_type: item.veg_type, spice_level: item.spice_level,
      allergens: item.allergens, prep_minutes: item.prep_minutes,
    })),
    subtotal: cart.subtotal, delivery_fee: cart.delivery_fee, total: cart.total, currency: 'INR',
    address, eta_minutes: eta.delivery_eta_minutes, prep_minutes: prepMinutes, travel_minutes: eta.travel_minutes,
  };

  const now = new Date();
  const expires = new Date(now.getTime() + CONFIG.confirmationTtlMs);
  const confirmationId = `cfm_${crypto.randomBytes(16).toString('hex')}`;
  const highValue = cart.total > HIGH_VALUE_THRESHOLD;

  database.prepare(
    `INSERT INTO confirmations
      (id, user_id, restaurant_id, cart_hash, snapshot_json, subtotal, delivery_fee, total,
       address, eta_minutes, prep_minutes, travel_minutes, max_total, high_value, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    confirmationId, user.id, String(rRow.id), cartHash, JSON.stringify(snapshot),
    cart.subtotal, cart.delivery_fee, cart.total, address,
    eta.delivery_eta_minutes, prepMinutes, eta.travel_minutes,
    maxTotal, highValue ? 1 : 0, now.toISOString(), expires.toISOString(),
  );

  const excludes = [...new Set([...user.allergens, ...overrides.exclude_allergens])];
  return {
    confirmation_id: confirmationId,
    expires_at: expires.toISOString(),
    expires_in_seconds: Math.max(1, Math.round(CONFIG.confirmationTtlMs / 1000)),
    restaurant: {
      id: String(rRow.id), name: String(rRow.name), city: String(rRow.city),
      cuisine: String(rRow.cuisine), is_open: Boolean(rRow.is_open),
    },
    items: snapshot.items,
    item_count: cart.item_count,
    subtotal: cart.subtotal, delivery_fee: cart.delivery_fee, total: cart.total, currency: 'INR',
    address,
    eta_minutes: eta.delivery_eta_minutes,
    estimated_prep_minutes: prepMinutes,
    travel_minutes: eta.travel_minutes,
    distance_km: eta.distance_km,
    requires_high_value_confirmation: highValue,
    high_value_threshold: HIGH_VALUE_THRESHOLD,
    over_default_budget: cart.total > Number(user.budget || 0),
    guardrails: {
      diet: stricterDiet(user.diet, overrides.diet) ?? user.diet,
      allergens_excluded: excludes,
      all_items_safe: true,
      budget_ok: maxTotal === null ? null : cart.total <= maxTotal,
      max_total: maxTotal,
    },
    message: highValue
      ? `Preview ready. Total ₹${cart.total} is above ₹${HIGH_VALUE_THRESHOLD}; confirm_above_2000=true is required to place this order.`
      : 'Preview ready. Reply yes with this confirmation id to place the order.',
  };
}

export function placeOrder(user: User, args: Args = {}): Record<string, unknown> {
  const database = getDb();
  const confirmationId = args.confirmation_id ?? args.confirmationId;
  if (!confirmationId) {
    throw new AppError('CONFIRMATION_REQUIRED', 'place_order requires a confirmation_id returned by preview_order.', { status: 400 });
  }
  const row = database.prepare('SELECT * FROM confirmations WHERE id = ?').get(String(confirmationId)) as Row | undefined;
  if (!row || Number(row.user_id) !== user.id) {
    throw new AppError('INVALID_CONFIRMATION', 'This confirmation id is not valid for this user.', { status: 400 });
  }
  if (row.used_at) {
    throw new AppError('CONFIRMATION_USED', 'This confirmation id has already been used.', { status: 409 });
  }
  if (new Date(String(row.expires_at)).getTime() <= Date.now()) {
    throw new AppError('CONFIRMATION_EXPIRED', 'This confirmation id has expired. Please preview again.', {
      status: 410, details: { expires_at: row.expires_at },
    });
  }

  const cart = buildCartView(user);
  if (cart.empty || !cart.restaurant || cart.restaurant.id !== String(row.restaurant_id)) {
    throw new AppError('CART_CHANGED', 'Your cart changed after the preview. Please preview the order again.', { status: 409 });
  }
  const currentHash = cartHashFromItems(
    cart.restaurant.id,
    cart.items.map((i) => ({ dish_id: String(i.dish_id), quantity: Number(i.quantity) })),
  );
  if (currentHash !== String(row.cart_hash)) {
    throw new AppError('CART_CHANGED', 'Your cart changed after the preview. Please preview the order again.', { status: 409 });
  }

  const snapshot = parseJson<Record<string, unknown>>(row.snapshot_json, {});
  const rRow = database.prepare('SELECT * FROM restaurants WHERE id = ?').get(String(row.restaurant_id)) as Row | undefined;
  if (!rRow || !rRow.is_open) {
    throw new AppError('RESTAURANT_CLOSED', `${rRow ? String(rRow.name) : 'This restaurant'} is currently closed and cannot accept orders.`, {
      status: 409, details: { restaurant_id: row.restaurant_id, is_open: false },
    });
  }

  const snapshotItems = (snapshot.items as Array<Record<string, unknown>>) ?? [];
  for (const item of snapshotItems) {
    const dRow = database.prepare('SELECT * FROM dishes WHERE id = ?').get(String(item.dish_id)) as Row | undefined;
    if (!dRow) throw new AppError('DISH_NOT_FOUND', `Dish ${String(item.dish_id)} is no longer available.`, { status: 409 });
    const safety = checkDishForProfile(mapDish(dRow), user);
    if (!safety.safe) {
      const v = safety.violations[0];
      throw new AppError(v.code, v.message, { status: 422, details: { dish_id: item.dish_id, violations: safety.violations } });
    }
  }

  const highValue = Boolean(row.high_value) || Number(row.total) > HIGH_VALUE_THRESHOLD;
  const confirmHigh = isTrue(args.confirm_above_2000) || isTrue(args.confirmAbove2000);
  if (highValue && !confirmHigh) {
    throw new AppError(
      'HIGH_VALUE_CONFIRMATION_REQUIRED',
      `This order totals ₹${String(row.total)}, which is above ₹${HIGH_VALUE_THRESHOLD}. Confirm again with confirm_above_2000=true to place it.`,
      { status: 409, details: { total: row.total, threshold: HIGH_VALUE_THRESHOLD, confirmation_id: row.id } },
    );
  }
  if (row.max_total !== null && row.max_total !== undefined && Number(row.total) > Number(row.max_total)) {
    throw new AppError('BUDGET_EXCEEDED', `Order total ₹${String(row.total)} exceeds the previewed budget.`, {
      status: 422, details: { total: row.total, max_total: row.max_total },
    });
  }

  const now = nowIso();
  let orderId = 0;
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = database.prepare(
      `INSERT INTO orders
        (user_id, restaurant_id, confirmation_id, status, items_json, subtotal, delivery_fee, total,
         address, eta_minutes, prep_minutes, travel_minutes, placed_at, updated_at)
       VALUES (?, ?, ?, 'PLACED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      user.id, String(row.restaurant_id), String(row.id), JSON.stringify(snapshotItems),
      Number(row.subtotal), Number(row.delivery_fee), Number(row.total),
      String(row.address), Number(row.eta_minutes), Number(row.prep_minutes), Number(row.travel_minutes),
      now, now,
    );
    orderId = Number(result.lastInsertRowid);
    database.prepare('INSERT INTO order_events (order_id, status, at, note) VALUES (?, \'PLACED\', ?, ?)')
      .run(orderId, now, `order placed from confirmation ${String(row.id)}`);
    database.prepare('UPDATE confirmations SET used_at = ? WHERE id = ?').run(now, String(row.id));
    const cartRow = getCartRow(user.id);
    if (cartRow) {
      database.prepare('DELETE FROM cart_items WHERE cart_id = ?').run(cartRow.id);
      database.prepare('UPDATE carts SET restaurant_id = NULL, updated_at = ? WHERE id = ?').run(now, cartRow.id);
    }
    database.exec('COMMIT');
  } catch (err) {
    database.exec('ROLLBACK');
    throw err;
  }

  const orderRow = database.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as Row;
  const order = serializeOrder(orderRow);
  return {
    ...order,
    order_id: orderId,
    placed: true,
    message: `Order #${orderId} placed at ${String(rRow.name)}. Total ₹${String(row.total)}. ETA ${String(row.eta_minutes)} minutes.`,
  };
}

export function getRestaurant(user: User, restaurantId: string): Record<string, unknown> {
  const database = getDb();
  const rRow = database.prepare('SELECT * FROM restaurants WHERE id = ?').get(String(restaurantId)) as Row | undefined;
  if (!rRow) throw new AppError('RESTAURANT_NOT_FOUND', `Restaurant ${restaurantId} was not found.`, { status: 404 });
  const restaurant = mapRestaurant(rRow);
  const travel = travelMinutes({ lat: user.lat, lng: user.lng }, { lat: restaurant.lat, lng: restaurant.lng });
  const countRow = database.prepare('SELECT COUNT(*) AS n FROM dishes WHERE restaurant_id = ?').get(rRow.id) as Row;
  return {
    ...restaurant,
    distance_km: travel.distance_km,
    travel_minutes: travel.travel_minutes,
    dish_count: Number(countRow.n),
  };
}

export const SUPPORTED_ALLERGENS = ALLERGENS;
