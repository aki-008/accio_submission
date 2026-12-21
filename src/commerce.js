import crypto from 'node:crypto';

import {
  ALLERGENS,
  CONFIG,
  DELIVERY_FEE,
  HIGH_VALUE_THRESHOLD,
  MAX_CART_LINE_QTY,
} from './config.js';
import { getDb, mapDish, mapRestaurant, nowIso, parseJson } from './db.js';
import { AppError } from './errors.js';
import { deliveryEta, travelMinutes } from './eta.js';
import {
  checkDishForProfile,
  dishSafetyPayload,
  normalizeAllergens,
  normalizeCity,
  stricterDiet,
  stripControlChars,
} from './guardrails.js';
import { serializeOrder } from './orders.js';

const QUERY_STOPWORDS = new Set([
  'a', 'an', 'the', 'some', 'something', 'any', 'anything', 'please', 'pls', 'me', 'i',
  'want', 'need', 'order', 'get', 'give', 'find', 'search', 'show', 'for', 'from', 'of',
  'with', 'and', 'or', 'in', 'at', 'on', 'to', 'under', 'below', 'max', 'maximum',
  'budget', 'rs', 'inr', 'rupees', 'food', 'dish', 'dishes', 'item', 'items', 'nice',
  'good', 'best', 'light', 'lunch', 'dinner', 'breakfast', 'snack', 'recommend',
  'recommended', 'whatever', 'they', 'that', 'this', 'is', 'are', 'be', 'it',
]);

export function normalizeToken(token) {
  let t = String(token || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!t) return '';
  if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss') && !t.endsWith('us')) {
    t = t.slice(0, -1);
  }
  if (t === 'biriyani') t = 'biryani';
  if (t === 'paner') t = 'paneer';
  return t;
}

export function tokenize(text, { dropStopwords = false } = {}) {
  const out = [];
  for (const raw of String(text || '').split(/[^a-zA-Z0-9]+/)) {
    const t = normalizeToken(raw);
    if (!t) continue;
    if (dropStopwords && (QUERY_STOPWORDS.has(t) || QUERY_STOPWORDS.has(raw.toLowerCase()))) continue;
    out.push(t);
  }
  return out;
}

function normalizeCuisine(input) {
  if (!input) return null;
  const s = String(input).trim().toLowerCase();
  const map = {
    dessert: 'Desserts',
    desserts: 'Desserts',
    sweet: 'Desserts',
    sweets: 'Desserts',
    mithai: 'Desserts',
    'south indian': 'South Indian',
    southindian: 'South Indian',
    'north indian': 'North Indian',
    northindian: 'North Indian',
    chinese: 'Chinese',
    'street food': 'Street Food',
    streetfood: 'Street Food',
    healthy: 'Healthy',
    seafood: 'Seafood',
    biryani: 'Biryani',
  };
  return map[s] || String(input).trim();
}

function numberOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function parseSearchArgs(args = {}) {
  let query = String(args.query ?? args.q ?? '').trim();
  let cuisine = normalizeCuisine(args.cuisine);
  let veg = args.veg === true || args.vegetarian === true;
  let jain = args.jain === true || args.jain_only === true;
  let minSpice = numberOrNull(args.min_spice_level ?? args.min_spice ?? args.spice_min);
  let maxSpice = numberOrNull(args.max_spice_level ?? args.max_spice ?? args.spice_max);

  let rawQuery = query;
  if (query) {
    const tokens = tokenize(query, { dropStopwords: true });
    const remaining = [];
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
    invalidCity: args.city && !normalizeCity(args.city),
    veg,
    jain,
    maxPrice: numberOrNull(args.max_price ?? args.maxPrice),
    minPrice: numberOrNull(args.min_price ?? args.minPrice),
    minRating: numberOrNull(args.min_rating ?? args.minRating),
    maxEta: numberOrNull(
      args.max_eta_minutes ?? args.max_delivery_eta_minutes ?? args.max_delivery_eta ?? args.eta_max,
    ),
    openOnly: args.open_only === true || args.open_now === true || args.open === true,
    minSpice,
    maxSpice,
    diet: args.diet || null,
    excludeAllergens: normalizeAllergens(args.exclude_allergens ?? args.excludeAllergens ?? []),
    sort: ['rating', 'eta', 'price', 'relevance'].includes(args.sort) ? args.sort : 'rating',
    limit: Math.min(50, Math.max(1, numberOrNull(args.limit) || 10)),
  };
}

function dishMatchesTokens(dish, tokens) {
  if (tokens.length === 0) return true;
  const nameTokens = tokenize(dish.name);
  const nameSet = new Set(nameTokens);
  return tokens.every((t) => nameSet.has(t) || nameTokens.some((n) => n.includes(t)));
}

function restaurantMatchesTokens(restaurant, tokens) {
  if (tokens.length === 0) return false;
  const hay = new Set([
    ...tokenize(restaurant.name),
    ...tokenize(restaurant.cuisine),
    ...tokenize(restaurant.description),
  ]);
  return tokens.every((t) => hay.has(t));
}

function matchesExtraFilters(dish, filters) {
  if (filters.veg && dish.veg_type !== 'veg') return false;
  if (filters.jain && !dish.jain_friendly) return false;
  if (filters.maxPrice !== null && dish.price > filters.maxPrice) return false;
  if (filters.minPrice !== null && dish.price < filters.minPrice) return false;
  if (filters.minSpice !== null && dish.spice_level < filters.minSpice) return false;
  if (filters.maxSpice !== null && dish.spice_level > filters.maxSpice) return false;
  return true;
}

function restaurantPublic(row) {
  return mapRestaurant(row);
}

function dishWithEta(dish, travel, user, overrides) {
  const safety = dishSafetyPayload(dish, user, overrides);
  return {
    ...dish,
    ...safety,
    distance_km: travel.distance_km,
    travel_minutes: travel.travel_minutes,
    delivery_eta_minutes: dish.prep_minutes + travel.travel_minutes,
  };
}

export function searchRestaurants(user, args = {}) {
  const db = getDb();
  const filters = parseSearchArgs(args);
  if (filters.invalidCity) {
    throw new AppError('VALIDATION_ERROR', `Unknown city: ${args.city}`, { status: 400 });
  }
  const city = filters.city || user.city;
  const overrides = { diet: filters.diet, exclude_allergens: filters.excludeAllergens };

  const restaurantRows = db
    .prepare('SELECT * FROM restaurants WHERE city = ? ORDER BY rating DESC, id ASC')
    .all(city);
  const allDishesStmt = db.prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY id');
  const blocked = [];
  const results = [];

  for (const rRow of restaurantRows) {
    if (filters.openOnly && !rRow.is_open) continue;
    if (filters.cuisine && rRow.cuisine.toLowerCase() !== filters.cuisine.toLowerCase()) continue;
    if (filters.minRating !== null && rRow.rating < filters.minRating) continue;

    const restaurant = restaurantPublic(rRow);
    const restaurantMatches = restaurantMatchesTokens(restaurant, filters.queryTokens);
    const rawDishes = allDishesStmt.all(rRow.id).map(mapDish);

    let queryDishes;
    if (filters.queryTokens.length === 0 || restaurantMatches) {
      queryDishes = rawDishes;
    } else {
      queryDishes = rawDishes.filter((d) => dishMatchesTokens(d, filters.queryTokens));
    }
    if (queryDishes.length === 0) continue;

    const travel = travelMinutes(
      { lat: user.lat, lng: user.lng },
      { lat: rRow.lat, lng: rRow.lng },
    );

    const safeCandidates = [];
    for (const dish of queryDishes) {
      const safety = checkDishForProfile(dish, user, overrides);
      if (!safety.safe) {
        if (blocked.length < 50 && (filters.queryTokens.length > 0 || filters.cuisine)) {
          blocked.push({
            restaurant_id: rRow.id,
            restaurant_name: rRow.name,
            dish_id: dish.id,
            dish_name: dish.name,
            reasons: safety.violations.flatMap((v) =>
              v.type === 'allergen' ? v.details.allergens.map((a) => `allergen:${a}`) : ['diet'],
            ),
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

    const matchingDishes = sortedCandidates.slice(0, 5).map((dish) => ({
      ...dish,
      ...dishSafetyPayload(dish, user, overrides),
      distance_km: travel.distance_km,
      travel_minutes: travel.travel_minutes,
      delivery_eta_minutes: dish.prep_minutes + travel.travel_minutes,
    }));

    results.push({
      ...restaurant,
      is_open: Boolean(rRow.is_open),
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
    results.sort(
      (a, b) => Number(b.is_open) - Number(a.is_open) || b.safe_dish_count - a.safe_dish_count || b.rating - a.rating,
    );
  } else {
    results.sort(
      (a, b) => Number(b.is_open) - Number(a.is_open) || b.rating - a.rating || a.id.localeCompare(b.id),
    );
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

function parseMenuArgs(args = {}) {
  return {
    safeOnly: args.safe_only === true,
    vegOnly: args.veg_only === true || args.veg === true,
    jainOnly: args.jain_only === true || args.jain === true,
    maxPrice: numberOrNull(args.max_price ?? args.maxPrice),
    minPrice: numberOrNull(args.min_price ?? args.minPrice),
    minSpice: numberOrNull(args.min_spice_level ?? args.min_spice ?? args.spice_min),
    maxSpice: numberOrNull(args.max_spice_level ?? args.max_spice ?? args.spice_max),
    maxPrep: numberOrNull(args.max_prep_minutes ?? args.max_prep),
    queryTokens: tokenize(args.query ?? args.q ?? '', { dropStopwords: true }),
    diet: args.diet || null,
    excludeAllergens: normalizeAllergens(args.exclude_allergens ?? args.excludeAllergens ?? []),
    limit: numberOrNull(args.limit),
  };
}

export function getMenu(user, args = {}) {
  const db = getDb();
  const restaurantId = args.restaurant_id ?? args.restaurantId ?? args.id;
  if (!restaurantId) {
    throw new AppError('VALIDATION_ERROR', 'restaurant_id is required.', { status: 400 });
  }
  const rRow = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(String(restaurantId));
  if (!rRow) {
    throw new AppError('RESTAURANT_NOT_FOUND', `Restaurant ${restaurantId} was not found.`, {
      status: 404,
    });
  }
  const filters = parseMenuArgs(args);
  const overrides = { diet: filters.diet, exclude_allergens: filters.excludeAllergens };
  const travel = travelMinutes(
    { lat: user.lat, lng: user.lng },
    { lat: rRow.lat, lng: rRow.lng },
  );
  let dishes = db
    .prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY rating DESC, price ASC, id ASC')
    .all(rRow.id)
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
  if (filters.limit) dishes = dishes.slice(0, Math.max(0, Math.floor(filters.limit)));

  const restaurant = restaurantPublic(rRow);
  return {
    restaurant: {
      ...restaurant,
      distance_km: travel.distance_km,
      travel_minutes: travel.travel_minutes,
    },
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

function getCartRow(userId, create = false) {
  const db = getDb();
  let row = db.prepare('SELECT * FROM carts WHERE user_id = ?').get(userId);
  if (!row && create) {
    const now = nowIso();
    db.prepare(
      'INSERT INTO carts (user_id, restaurant_id, created_at, updated_at) VALUES (?, NULL, ?, ?)',
    ).run(userId, now, now);
    row = db.prepare('SELECT * FROM carts WHERE user_id = ?').get(userId);
  }
  return row;
}

export function cartHashFromItems(restaurantId, items) {
  const canonical = {
    restaurant_id: restaurantId || null,
    items: [...items]
      .map((i) => ({ dish_id: i.dish_id, quantity: Number(i.quantity) }))
      .sort((a, b) => a.dish_id.localeCompare(b.dish_id)),
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function buildCartView(user) {
  const db = getDb();
  const cartRow = getCartRow(user.id);
  if (!cartRow) {
    return {
      empty: true,
      restaurant: null,
      items: [],
      item_count: 0,
      subtotal: 0,
      delivery_fee: 0,
      total: 0,
      currency: 'INR',
      high_value: false,
      over_default_budget: false,
    };
  }
  const itemRows = db
    .prepare(
      `SELECT ci.*, d.name, d.veg_type, d.jain_friendly, d.spice_level, d.allergens,
              d.prep_minutes, d.rating, d.restaurant_id
       FROM cart_items ci JOIN dishes d ON d.id = ci.dish_id
       WHERE ci.cart_id = ? ORDER BY ci.id`,
    )
    .all(cartRow.id);

  let restaurant = null;
  if (cartRow.restaurant_id) {
    const rRow = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(cartRow.restaurant_id);
    restaurant = rRow ? restaurantPublic(rRow) : null;
  }

  const items = itemRows.map((row) => {
    const dish = {
      id: row.dish_id,
      restaurant_id: row.restaurant_id,
      name: row.name,
      veg_type: row.veg_type,
      jain_friendly: Boolean(row.jain_friendly),
      spice_level: row.spice_level,
      allergens: parseJson(row.allergens, []),
      prep_minutes: row.prep_minutes,
      rating: row.rating,
    };
    const safety = checkDishForProfile(dish, user);
    return {
      dish_id: row.dish_id,
      name: row.name,
      quantity: row.quantity,
      unit_price: row.unit_price,
      line_total: Math.round(row.unit_price * row.quantity * 100) / 100,
      veg_type: row.veg_type,
      jain_friendly: Boolean(row.jain_friendly),
      spice_level: row.spice_level,
      allergens: parseJson(row.allergens, []),
      prep_minutes: row.prep_minutes,
      safe_for_user: safety.safe,
      violations: safety.violations,
    };
  });

  const subtotal = Math.round(items.reduce((sum, i) => sum + i.line_total, 0) * 100) / 100;
  const deliveryFee = items.length > 0 ? DELIVERY_FEE : 0;
  const total = Math.round((subtotal + deliveryFee) * 100) / 100;
  return {
    empty: items.length === 0,
    restaurant,
    items,
    item_count: items.reduce((sum, i) => sum + i.quantity, 0),
    subtotal,
    delivery_fee: deliveryFee,
    total,
    currency: 'INR',
    high_value: total > HIGH_VALUE_THRESHOLD,
    over_default_budget: total > Number(user.budget || 0),
  };
}

export function viewCart(user) {
  return buildCartView(user);
}

export function addToCart(user, args = {}) {
  const db = getDb();
  const dishId = args.dish_id ?? args.dishId ?? args.id;
  if (!dishId) {
    throw new AppError('VALIDATION_ERROR', 'dish_id is required.', { status: 400 });
  }
  const quantity = numberOrNull(args.quantity ?? args.qty) ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_CART_LINE_QTY) {
    throw new AppError('VALIDATION_ERROR', `quantity must be an integer between 1 and ${MAX_CART_LINE_QTY}.`, {
      status: 400,
    });
  }
  const dishRow = db.prepare('SELECT * FROM dishes WHERE id = ?').get(String(dishId));
  if (!dishRow) {
    throw new AppError('DISH_NOT_FOUND', `Dish ${dishId} was not found.`, { status: 404 });
  }
  const dish = mapDish(dishRow);
  const rRow = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(dish.restaurant_id);
  if (!rRow) {
    throw new AppError('RESTAURANT_NOT_FOUND', `Restaurant ${dish.restaurant_id} was not found.`, {
      status: 404,
    });
  }
  if (!rRow.is_open) {
    throw new AppError(
      'RESTAURANT_CLOSED',
      `${rRow.name} is currently closed and cannot accept orders.`,
      { status: 409, details: { restaurant_id: rRow.id, is_open: false, open_hours: rRow.open_hours } },
    );
  }

  const overrides = {
    diet: args.diet || null,
    exclude_allergens: normalizeAllergens(args.exclude_allergens ?? args.excludeAllergens ?? []),
  };
  const safety = checkDishForProfile(dish, user, overrides);
  if (!safety.safe) {
    const violation = safety.violations[0];
    throw new AppError(violation.code, violation.message, {
      status: 422,
      details: {
        dish_id: dish.id,
        dish_name: dish.name,
        violations: safety.violations.map((v) => ({
          type: v.type,
          code: v.code,
          details: v.details,
        })),
      },
    });
  }

  const cartRow = getCartRow(user.id, true);
  const replaceCart = args.replace_cart === true || args.replaceCart === true;
  if (replaceCart && cartRow.restaurant_id) {
    db.prepare('DELETE FROM cart_items WHERE cart_id = ?').run(cartRow.id);
    db.prepare('UPDATE carts SET restaurant_id = NULL, updated_at = ? WHERE id = ?').run(
      nowIso(),
      cartRow.id,
    );
    cartRow.restaurant_id = null;
  }
  if (cartRow.restaurant_id && cartRow.restaurant_id !== dish.restaurant_id) {
    throw new AppError(
      'CART_RESTAURANT_MISMATCH',
      `Your cart has items from ${cartRow.restaurant_id}. Clear it or set replace_cart=true to start a new restaurant order.`,
      {
        status: 409,
        details: { cart_restaurant_id: cartRow.restaurant_id, requested_restaurant_id: dish.restaurant_id },
      },
    );
  }

  const replaceDishId = args.replace_dish_id ?? args.replaceDishId ?? null;
  if (replaceDishId) {
    db.prepare('DELETE FROM cart_items WHERE cart_id = ? AND dish_id = ?').run(
      cartRow.id,
      String(replaceDishId),
    );
  }

  const existing = db
    .prepare('SELECT * FROM cart_items WHERE cart_id = ? AND dish_id = ?')
    .get(cartRow.id, dish.id);
  const now = nowIso();
  if (existing) {
    const nextQty = existing.quantity + quantity;
    if (nextQty > MAX_CART_LINE_QTY) {
      throw new AppError('VALIDATION_ERROR', `A cart line cannot exceed ${MAX_CART_LINE_QTY} units.`, {
        status: 400,
      });
    }
    db.prepare(
      'UPDATE cart_items SET quantity = ?, unit_price = ?, updated_at = ? WHERE id = ?',
    ).run(nextQty, dish.price, now, existing.id);
  } else {
    db.prepare(
      `INSERT INTO cart_items (cart_id, dish_id, quantity, unit_price, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(cartRow.id, dish.id, quantity, dish.price, now, now);
  }
  db.prepare('UPDATE carts SET restaurant_id = ?, updated_at = ? WHERE id = ?').run(
    dish.restaurant_id,
    now,
    cartRow.id,
  );
  const cart = buildCartView(user);
  return {
    ...cart,
    added: { dish_id: dish.id, name: dish.name, quantity },
    message: `Added ${quantity} × ${dish.name} to your cart.`,
  };
}

export function updateCartItem(user, args = {}) {
  const db = getDb();
  const dishId = args.dish_id ?? args.dishId;
  const quantity = numberOrNull(args.quantity ?? args.qty);
  if (!dishId) throw new AppError('VALIDATION_ERROR', 'dish_id is required.', { status: 400 });
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_CART_LINE_QTY) {
    throw new AppError('VALIDATION_ERROR', `quantity must be between 1 and ${MAX_CART_LINE_QTY}.`, {
      status: 400,
    });
  }
  const cartRow = getCartRow(user.id);
  if (!cartRow) throw new AppError('CART_EMPTY', 'Your cart is empty.', { status: 409 });
  const existing = db
    .prepare('SELECT * FROM cart_items WHERE cart_id = ? AND dish_id = ?')
    .get(cartRow.id, String(dishId));
  if (!existing) {
    throw new AppError('CART_ITEM_NOT_FOUND', `Dish ${dishId} is not in your cart.`, { status: 404 });
  }
  db.prepare('UPDATE cart_items SET quantity = ?, updated_at = ? WHERE id = ?').run(
    quantity,
    nowIso(),
    existing.id,
  );
  db.prepare('UPDATE carts SET updated_at = ? WHERE id = ?').run(nowIso(), cartRow.id);
  return buildCartView(user);
}

export function removeFromCart(user, args = {}) {
  const db = getDb();
  const dishId = args.dish_id ?? args.dishId;
  if (!dishId) throw new AppError('VALIDATION_ERROR', 'dish_id is required.', { status: 400 });
  const cartRow = getCartRow(user.id);
  if (!cartRow) return buildCartView(user);
  db.prepare('DELETE FROM cart_items WHERE cart_id = ? AND dish_id = ?').run(
    cartRow.id,
    String(dishId),
  );
  const count = db
    .prepare('SELECT COUNT(*) AS n FROM cart_items WHERE cart_id = ?')
    .get(cartRow.id).n;
  if (Number(count) === 0) {
    db.prepare('UPDATE carts SET restaurant_id = NULL, updated_at = ? WHERE id = ?').run(
      nowIso(),
      cartRow.id,
    );
  }
  return buildCartView(user);
}

export function clearCart(user) {
  const db = getDb();
  const cartRow = getCartRow(user.id);
  if (cartRow) {
    db.prepare('DELETE FROM cart_items WHERE cart_id = ?').run(cartRow.id);
    db.prepare('UPDATE carts SET restaurant_id = NULL, updated_at = ? WHERE id = ?').run(
      nowIso(),
      cartRow.id,
    );
  }
  return buildCartView(user);
}

export function previewOrder(user, args = {}) {
  const db = getDb();
  const cart = buildCartView(user);
  if (cart.empty || !cart.restaurant) {
    throw new AppError('CART_EMPTY', 'Your cart is empty. Add a dish before previewing an order.', {
      status: 409,
    });
  }
  const rRow = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(cart.restaurant.id);
  if (!rRow || !rRow.is_open) {
    throw new AppError(
      'RESTAURANT_CLOSED',
      `${rRow?.name || 'This restaurant'} is currently closed and cannot accept orders.`,
      { status: 409, details: { restaurant_id: cart.restaurant.id, is_open: false } },
    );
  }

  const overrides = {
    diet: args.diet || null,
    exclude_allergens: normalizeAllergens(args.exclude_allergens ?? args.excludeAllergens ?? []),
  };
  const dishRows = new Map();
  for (const item of cart.items) {
    const dRow = db.prepare('SELECT * FROM dishes WHERE id = ?').get(item.dish_id);
    const dish = mapDish(dRow);
    const safety = checkDishForProfile(dish, user, overrides);
    if (!safety.safe) {
      const v = safety.violations[0];
      throw new AppError(v.code, v.message, {
        status: 422,
        details: { dish_id: dish.id, violations: safety.violations },
      });
    }
    dishRows.set(dish.id, dish);
  }

  const maxTotal = numberOrNull(args.max_total ?? args.maxTotal ?? args.budget);
  if (maxTotal !== null && cart.total > maxTotal) {
    throw new AppError(
      'BUDGET_EXCEEDED',
      `Cart total ₹${cart.total} exceeds your budget of ₹${maxTotal}.`,
      { status: 422, details: { total: cart.total, max_total: maxTotal } },
    );
  }

  const addressSource = args.address ?? args.delivery_address ?? user.address ?? user.city;
  const address = stripControlChars(addressSource, 240) || user.city;
  const prepMinutes = Math.max(...cart.items.map((i) => i.prep_minutes || 0));
  const eta = deliveryEta(prepMinutes, { lat: rRow.lat, lng: rRow.lng }, user);
  const cartHash = cartHashFromItems(cart.restaurant.id, cart.items);
  const snapshot = {
    restaurant: {
      id: rRow.id,
      name: rRow.name,
      city: rRow.city,
      cuisine: rRow.cuisine,
      lat: rRow.lat,
      lng: rRow.lng,
      open_hours: rRow.open_hours,
    },
    items: cart.items.map((item) => ({
      dish_id: item.dish_id,
      name: item.name,
      quantity: item.quantity,
      unit_price: item.unit_price,
      line_total: item.line_total,
      veg_type: item.veg_type,
      spice_level: item.spice_level,
      allergens: item.allergens,
      prep_minutes: item.prep_minutes,
    })),
    subtotal: cart.subtotal,
    delivery_fee: cart.delivery_fee,
    total: cart.total,
    currency: 'INR',
    address,
    eta_minutes: eta.delivery_eta_minutes,
    prep_minutes: prepMinutes,
    travel_minutes: eta.travel_minutes,
  };

  const now = new Date();
  const expires = new Date(now.getTime() + CONFIG.confirmationTtlMs);
  const confirmationId = `cfm_${crypto.randomBytes(16).toString('hex')}`;
  const highValue = cart.total > HIGH_VALUE_THRESHOLD;

  db.prepare(
    `INSERT INTO confirmations
      (id, user_id, restaurant_id, cart_hash, snapshot_json, subtotal, delivery_fee, total,
       address, eta_minutes, prep_minutes, travel_minutes, max_total, high_value, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    confirmationId,
    user.id,
    rRow.id,
    cartHash,
    JSON.stringify(snapshot),
    cart.subtotal,
    cart.delivery_fee,
    cart.total,
    address,
    eta.delivery_eta_minutes,
    prepMinutes,
    eta.travel_minutes,
    maxTotal,
    highValue ? 1 : 0,
    now.toISOString(),
    expires.toISOString(),
  );

  const excludes = [...new Set([...user.allergens, ...overrides.exclude_allergens])];
  return {
    confirmation_id: confirmationId,
    expires_at: expires.toISOString(),
    expires_in_seconds: Math.max(1, Math.round(CONFIG.confirmationTtlMs / 1000)),
    restaurant: {
      id: rRow.id,
      name: rRow.name,
      city: rRow.city,
      cuisine: rRow.cuisine,
      is_open: Boolean(rRow.is_open),
    },
    items: snapshot.items,
    item_count: cart.item_count,
    subtotal: cart.subtotal,
    delivery_fee: cart.delivery_fee,
    total: cart.total,
    currency: 'INR',
    address,
    eta_minutes: eta.delivery_eta_minutes,
    estimated_prep_minutes: prepMinutes,
    travel_minutes: eta.travel_minutes,
    distance_km: eta.distance_km,
    requires_high_value_confirmation: highValue,
    high_value_threshold: HIGH_VALUE_THRESHOLD,
    over_default_budget: cart.total > Number(user.budget || 0),
    guardrails: {
      diet: stricterDiet(user.diet, overrides.diet),
      allergens_excluded: excludes,
      all_items_safe: true,
      budget_ok: maxTotal === null ? null : cart.total <= maxTotal,
      max_total: maxTotal,
    },
    message: highValue
      ? `Preview ready. Total ₹${cart.total} is above ₹${HIGH_VALUE_THRESHOLD}; confirm_above_2000=true is required to place this order.`
      : `Preview ready. Reply yes with this confirmation id to place the order.`,
  };
}

export function placeOrder(user, args = {}) {
  const db = getDb();
  const confirmationId = args.confirmation_id ?? args.confirmationId;
  if (!confirmationId) {
    throw new AppError(
      'CONFIRMATION_REQUIRED',
      'place_order requires a confirmation_id returned by preview_order.',
      { status: 400 },
    );
  }
  const row = db.prepare('SELECT * FROM confirmations WHERE id = ?').get(String(confirmationId));
  if (!row || row.user_id !== user.id) {
    throw new AppError('INVALID_CONFIRMATION', 'This confirmation id is not valid for this user.', {
      status: 400,
    });
  }
  if (row.used_at) {
    throw new AppError('CONFIRMATION_USED', 'This confirmation id has already been used.', {
      status: 409,
    });
  }
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    throw new AppError('CONFIRMATION_EXPIRED', 'This confirmation id has expired. Please preview again.', {
      status: 410,
      details: { expires_at: row.expires_at },
    });
  }

  const cart = buildCartView(user);
  if (cart.empty || !cart.restaurant || cart.restaurant.id !== row.restaurant_id) {
    throw new AppError(
      'CART_CHANGED',
      'Your cart changed after the preview. Please preview the order again.',
      { status: 409 },
    );
  }
  const currentHash = cartHashFromItems(cart.restaurant.id, cart.items);
  if (currentHash !== row.cart_hash) {
    throw new AppError(
      'CART_CHANGED',
      'Your cart changed after the preview. Please preview the order again.',
      { status: 409 },
    );
  }

  const snapshot = parseJson(row.snapshot_json, {});
  const rRow = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(row.restaurant_id);
  if (!rRow || !rRow.is_open) {
    throw new AppError(
      'RESTAURANT_CLOSED',
      `${rRow?.name || 'This restaurant'} is currently closed and cannot accept orders.`,
      { status: 409, details: { restaurant_id: row.restaurant_id, is_open: false } },
    );
  }

  // Re-validate every line against the current profile at placement time.
  for (const item of snapshot.items || []) {
    const dRow = db.prepare('SELECT * FROM dishes WHERE id = ?').get(item.dish_id);
    if (!dRow) {
      throw new AppError('DISH_NOT_FOUND', `Dish ${item.dish_id} is no longer available.`, { status: 409 });
    }
    const safety = checkDishForProfile(mapDish(dRow), user);
    if (!safety.safe) {
      const v = safety.violations[0];
      throw new AppError(v.code, v.message, {
        status: 422,
        details: { dish_id: item.dish_id, violations: safety.violations },
      });
    }
  }

  const highValue = Boolean(row.high_value) || row.total > HIGH_VALUE_THRESHOLD;
  const confirmHigh = args.confirm_above_2000 === true || args.confirmAbove2000 === true;
  if (highValue && !confirmHigh) {
    throw new AppError(
      'HIGH_VALUE_CONFIRMATION_REQUIRED',
      `This order totals ₹${row.total}, which is above ₹${HIGH_VALUE_THRESHOLD}. Confirm again with confirm_above_2000=true to place it.`,
      {
        status: 409,
        details: { total: row.total, threshold: HIGH_VALUE_THRESHOLD, confirmation_id: row.id },
      },
    );
  }
  if (row.max_total !== null && row.max_total !== undefined && row.total > Number(row.max_total)) {
    throw new AppError('BUDGET_EXCEEDED', `Order total ₹${row.total} exceeds the previewed budget.`, {
      status: 422,
      details: { total: row.total, max_total: row.max_total },
    });
  }

  const now = nowIso();
  let orderId;
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = db
      .prepare(
        `INSERT INTO orders
          (user_id, restaurant_id, confirmation_id, status, items_json, subtotal, delivery_fee, total,
           address, eta_minutes, prep_minutes, travel_minutes, placed_at, updated_at)
         VALUES (?, ?, ?, 'PLACED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        user.id,
        row.restaurant_id,
        row.id,
        JSON.stringify(snapshot.items || []),
        row.subtotal,
        row.delivery_fee,
        row.total,
        row.address,
        row.eta_minutes,
        row.prep_minutes,
        row.travel_minutes,
        now,
        now,
      );
    orderId = Number(result.lastInsertRowid);
    db.prepare(
      `INSERT INTO order_events (order_id, status, at, note) VALUES (?, 'PLACED', ?, ?)`,
    ).run(orderId, now, 'order placed from confirmation ' + row.id);
    db.prepare('UPDATE confirmations SET used_at = ? WHERE id = ?').run(now, row.id);
    const cartRow = getCartRow(user.id);
    if (cartRow) {
      db.prepare('DELETE FROM cart_items WHERE cart_id = ?').run(cartRow.id);
      db.prepare('UPDATE carts SET restaurant_id = NULL, updated_at = ? WHERE id = ?').run(
        now,
        cartRow.id,
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const orderRow = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  const order = serializeOrder(orderRow);
  return {
    ...order,
    order_id: orderId,
    placed: true,
    message: `Order #${orderId} placed at ${rRow.name}. Total ₹${row.total}. ETA ${row.eta_minutes} minutes.`,
  };
}

export function listRestaurantsBasic(user, args = {}) {
  return searchRestaurants(user, args);
}

export function getRestaurant(user, restaurantId) {
  const db = getDb();
  const rRow = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(String(restaurantId));
  if (!rRow) {
    throw new AppError('RESTAURANT_NOT_FOUND', `Restaurant ${restaurantId} was not found.`, {
      status: 404,
    });
  }
  const travel = travelMinutes(
    { lat: user.lat, lng: user.lng },
    { lat: rRow.lat, lng: rRow.lng },
  );
  const dishes = db
    .prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY id')
    .all(rRow.id)
    .map(mapDish);
  return {
    ...restaurantPublic(rRow),
    distance_km: travel.distance_km,
    travel_minutes: travel.travel_minutes,
    dish_count: dishes.length,
  };
}

export const SUPPORTED_ALLERGENS = ALLERGENS;
