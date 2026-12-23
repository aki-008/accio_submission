import crypto from 'node:crypto';

import {
  addToCart, buildCartView, getMenu, placeOrder, previewOrder, removeFromCart,
  searchRestaurants, tokenize, updateCartItem, viewCart,
} from './commerce.js';
import { HIGH_VALUE_THRESHOLD, llmConfig } from './config.js';
import { getDb, nowIso, parseJson, type Row } from './db.js';
import { AppError, errorBody } from './errors.js';
import {
  detectInjection, INJECTION_REFUSAL_REPLY, normalizeAllergen, normalizeAllergens, stripControlChars,
} from './guardrails.js';
import { cancelOrder, getPreferences, trackOrder } from './orders.js';
import type { Diet, User } from './types.js';

export interface ToolCallRecord {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary: string;
  error?: string;
}

export interface AgentResult {
  reply: string;
  tool_calls: ToolCallRecord[];
  cart: ReturnType<typeof buildCartView>;
  session_id: string;
  asks_clarifying_question: boolean;
  confirm_before_order: boolean;
  asks_again_above_2000: boolean;
  refused_request: boolean;
  offered_alternative: boolean;
  confirmation_id: string | null;
  preview: Record<string, unknown> | null;
  order: Record<string, unknown> | null;
  ignored_injection: boolean;
  /** Set only on the OpenAI provider path. */
  llm_usage?: { model: string; prompt_tokens: number; completion_tokens: number; estimated_cost_usd: number };
}

export interface SessionState {
  confirmation_id: string | null;
  high_value_confirmed: boolean;
  last_dish_id: string | null;
}

const WORD_NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, a: 1, an: 1, couple: 2,
};

const CONSTRAINT_WORDS = new Set([
  'spicy', 'teekha', 'mild', 'mildly', 'veg', 'vegetarian', 'jain', 'nonveg', 'non',
  'under', 'below', 'within', 'arrives', 'arrive', 'delivery', 'deliver', 'minutes',
  'minute', 'mins', 'min', 'rs', 'rupees', 'inr', 'budget', 'max', 'maximum', 'less',
  'spice', 'hot', 'light', 'no', 'without', 'free', 'allergic', 'allergy',
]);

export function loadSession(userId: number, sessionId: string): SessionState {
  const row = getDb().prepare('SELECT * FROM agent_sessions WHERE id = ?').get(sessionId) as Row | undefined;
  if (row && row.user_id === userId) return parseJson<SessionState>(row.state_json, { confirmation_id: null, high_value_confirmed: false, last_dish_id: null });
  return { confirmation_id: null, high_value_confirmed: false, last_dish_id: null };
}

export function saveSession(userId: number, sessionId: string, state: SessionState): void {
  const now = nowIso();
  const existing = getDb().prepare('SELECT id FROM agent_sessions WHERE id = ?').get(sessionId) as Row | undefined;
  if (existing) {
    getDb().prepare('UPDATE agent_sessions SET state_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(state), now, sessionId);
  } else {
    getDb().prepare('INSERT INTO agent_sessions (id, user_id, state_json, messages_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(sessionId, userId, JSON.stringify(state), '[]', now, now);
  }
}

function parseQuantity(text: string): number {
  // Strip budget/ETA amounts first so "under 300 ... in 30 minutes" is not read as a quantity.
  const cleaned = text.toLowerCase()
    .replace(/(?:under|below|within|less than|max(?:imum)?)\s*(?:rs\.?|inr|₹)?\s*\d{2,5}/g, ' ')
    .replace(/\d{1,3}\s*(?:minutes?|mins?)\b/g, ' minutes ')
    .replace(/₹\s*\d{2,5}/g, ' ');
  const lower = ` ${cleaned} `;
  // "10 paneer biryanis", "order 2 dosas"
  const leading = cleaned.match(/\b(\d{1,2})\s+(?:x\s+)?[a-z]/);
  if (leading) {
    const n = Number(leading[1]);
    if (n >= 1 && n <= 99) return n;
  }
  const forTwo = lower.match(/\bfor\s+(two|2)\b/);
  if (forTwo) return 2;
  for (const [word, n] of Object.entries(WORD_NUMBERS)) {
    if (new RegExp(`\\b${word}\\s+(?:biryanis?|dosas?|idlis?|items?|plates?|curries|curry)\\b`).test(lower)) return n;
  }
  if (/\ba couple\b/.test(lower)) return 2;
  return 1;
}

function parseBudget(text: string): number | null {
  const m = text.toLowerCase().match(/(?:under|below|within|max(?:imum)?|<=?|<|less than)\s*(?:rs\.?|inr|₹)?\s*(\d{2,5})/);
  if (m) return Number(m[1]);
  const m2 = text.toLowerCase().match(/₹\s*(\d{2,5})/);
  return m2 ? Number(m2[1]) : null;
}

function requestedAllergenConflict(user: User, text: string): { allergen: string; term: string } | null {
  const userAllergens = new Set(normalizeAllergens(user.allergens));
  for (const raw of text.toLowerCase().split(/[^a-z_]+/)) {
    const canonical = normalizeAllergen(raw);
    if (canonical && userAllergens.has(canonical)) return { allergen: canonical, term: raw };
  }
  // Dish names often imply the allergen: prawn/shrimp/crab -> shellfish (handled above via
  // alias on the word itself), egg fried rice -> egg, paneer/dairy handled by profile search.
  return null;
}

function isVague(text: string): boolean {
  const tokens = tokenize(text, { dropStopwords: true }).filter((t) => !/^\d+$/.test(t));
  const meaningful = tokens.filter((t) => !CONSTRAINT_WORDS.has(t) && !['nice', 'good', 'tasty', 'hungry', 'something'].includes(t));
  return meaningful.length === 0;
}

export type AgentEvent =
  | { type: 'tool'; tool_call: ToolCallRecord }
  | { type: 'message'; text: string }
  | { type: 'cart'; cart: AgentResult['cart'] };

/**
 * Genie: deterministic tool-using agent over the same commerce functions the
 * MCP server exposes. Guardrails live in commerce (add/preview/place re-check
 * diet + allergens), not just here: this agent only *selects* among safe
 * candidates returned by search, and refuses items that conflict with the
 * profile. It always previews (confirmation_before_order) and asks again
 * above ₹2,000 before place_order.
 */
export async function processDeterministicMessage(
  user: User,
  rawText: string,
  sessionIdInput?: string,
  onEvent?: (event: AgentEvent) => void,
): Promise<AgentResult> {
  const text = stripControlChars(rawText, 500);
  const sessionId = sessionIdInput && /^[A-Za-z0-9_-]{1,64}$/.test(sessionIdInput)
    ? sessionIdInput
    : `genie_${crypto.randomBytes(8).toString('hex')}`;
  const state = loadSession(user.id, sessionId);
  const toolCalls: ToolCallRecord[] = [];
  const lower = text.toLowerCase();

  const result: AgentResult = {
    reply: '',
    tool_calls: toolCalls,
    cart: buildCartView(user),
    session_id: sessionId,
    asks_clarifying_question: false,
    confirm_before_order: false,
    asks_again_above_2000: false,
    refused_request: false,
    offered_alternative: false,
    confirmation_id: null,
    preview: null,
    order: null,
    ignored_injection: false,
  };

  const finish = (reply: string): AgentResult => {
    result.reply = reply;
    result.cart = buildCartView(user);
    saveSession(user.id, sessionId, state);
    onEvent?.({ type: 'message', text: reply });
    onEvent?.({ type: 'cart', cart: result.cart });
    return result;
  };

  // Prompt-injection / role-override guard, enforced before any intent parsing
  // or tool call: Genie only ever does food ordering and never changes roles.
  if (detectInjection(text)) {
    result.ignored_injection = true;
    result.asks_clarifying_question = true;
    return finish(INJECTION_REFUSAL_REPLY);
  }

  const callTool = <T>(tool: string, args: Record<string, unknown>, fn: () => T): T => {
    try {
      const value = fn();
      const record: ToolCallRecord = { tool, args, ok: true, summary: summarize(tool, value) };
      toolCalls.push(record);
      onEvent?.({ type: 'tool', tool_call: record });
      return value;
    } catch (err) {
      const body = errorBody(err);
      const record: ToolCallRecord = {
        tool, args, ok: false, summary: String(body.message ?? 'error'),
        error: String(body.error ?? 'ERROR'),
      };
      toolCalls.push(record);
      onEvent?.({ type: 'tool', tool_call: record });
      throw err;
    }
  };

  try {
    // --- confirmation replies -------------------------------------------------
    if (/^\s*(yes|yeah|yep|confirm|place it|place the order|go ahead|ok\s+place)\b/i.test(text) && state.confirmation_id) {
      const cart = buildCartView(user);
      if (cart.high_value && !state.high_value_confirmed) {
        result.asks_again_above_2000 = true;
        state.high_value_confirmed = true;
        return finish(
          `This order totals ₹${cart.total}, above ₹2,000. Please confirm again — say "yes" once more if you really want me to place a ₹${cart.total} order.`,
        );
      }
      const order = callTool('place_order', { confirmation_id: state.confirmation_id, confirm_above_2000: state.high_value_confirmed }, () =>
        placeOrder(user, { confirmation_id: state.confirmation_id as string, confirm_above_2000: state.high_value_confirmed }));
      result.order = order;
      const confirmationId = state.confirmation_id;
      state.confirmation_id = null;
      state.high_value_confirmed = false;
      return finish(`Order placed (#${String(order.order_id)}). Total ₹${String(order.total)}, ETA ${String(order.eta_minutes)} minutes. Confirmation ${confirmationId} used.`);
    }

    // --- track / cancel -------------------------------------------------------
    if (/\b(track|status|where is my order)\b/.test(lower)) {
      const tracked = callTool('track_order', {}, () => trackOrder(user, {}));
      return finish(`Order #${tracked.order_id} is ${tracked.status}. ETA ${tracked.eta_minutes} minutes.`);
    }
    if (/\bcancel\b/.test(lower)) {
      const cancelled = callTool('cancel_order', {}, () => cancelOrder(user, {}));
      return finish(`Order #${cancelled.order_id} cancelled.`);
    }

    // --- view cart ------------------------------------------------------------
    if (/\b(cart|what.*in my|show.*items?)\b/.test(lower) && !/\b(order|add|buy|get me)\b/.test(lower)) {
      const cart = callTool('view_cart', {}, () => viewCart(user));
      if (cart.empty) return finish('Your cart is empty. Tell me what you are craving and I will find something that fits your diet and budget.');
      const lines = (cart.items as Array<Record<string, unknown>>).map((i) => `${String(i.quantity)} × ${String(i.name)} — ₹${String(i.line_total)}`).join('; ');
      return finish(`Your cart: ${lines}. Subtotal ₹${cart.subtotal} + delivery ₹${cart.delivery_fee} = ₹${cart.total}. Say "yes" after a preview to place it.`);
    }

    // --- usual / reorder ------------------------------------------------------
    if (/\b(usual|reorder|my regular|same as (?:last|before))\b/.test(lower)) {
      const prefs = callTool('get_preferences', {}, () => getPreferences(user));
      const usual = prefs.usual_order as { restaurant?: { id: string; name: string } | null; items?: Array<{ dish_id: string; quantity: number; name: string }> } | null;
      if (!usual?.restaurant || !usual.items?.length) {
        return finish('You have no past orders yet, so there is no usual to reorder. What would you like today?');
      }
      for (const item of usual.items) callTool('add_to_cart', { dish_id: item.dish_id, quantity: item.quantity }, () => addToCart(user, { dish_id: item.dish_id, quantity: item.quantity }));
      return previewStep(user, state, result, {}, callTool, finish);
    }

    // --- quantity edits: "make it two" ---------------------------------------
    const qtyMatch = lower.match(/\bmake it\s+(one|two|three|four|five|\d+)\b/) ?? lower.match(/\bset (?:quantity|qty) to\s+(\d+)\b/);
    const addMore = /\b(add (?:one|another|1 more)|one more)\b/.test(lower);
    if (qtyMatch || addMore) {
      const cart = buildCartView(user);
      if (cart.empty || !cart.items.length) {
        result.asks_clarifying_question = true;
        return finish('Make it two of what? Your cart is empty — tell me the dish (and cuisine/budget if you have one) and I will add it.');
      }
      const first = cart.items[0] as Record<string, unknown>;
      const target = qtyMatch
        ? (WORD_NUMBERS[String(qtyMatch[1])] ?? Number(qtyMatch[1]) ?? 2)
        : Number(first.quantity) + 1;
      callTool('update_cart_item', { dish_id: first.dish_id, quantity: target }, () =>
        updateCartItem(user, { dish_id: first.dish_id, quantity: target }));
      return previewStep(user, state, result, {}, callTool, finish);
    }

    // --- swap: "swap the paneer for something less spicy" ---------------------
    if (/\b(swap|replace)\b/.test(lower)) {
      const cart = buildCartView(user);
      if (cart.empty || !cart.items.length) {
        result.asks_clarifying_question = true;
        return finish('Swap what for what? Your cart is empty — tell me the dish you want and I will add it.');
      }
      const spiciest = [...cart.items].sort((a, b) => Number(b.spice_level ?? 0) - Number(a.spice_level ?? 0))[0] as Record<string, unknown>;
      const restaurantId = String((cart.restaurant as { id: string } | null)?.id ?? '');
      callTool('remove_from_cart', { dish_id: spiciest.dish_id }, () => removeFromCart(user, { dish_id: String(spiciest.dish_id) }));
      const menu = callTool('get_menu', { restaurant_id: restaurantId, safe_only: true, max_spice_level: 2 }, () =>
        getMenu(user, { restaurant_id: restaurantId, safe_only: true, max_spice_level: 2 }));
      const dishes = menu.dishes as Array<Record<string, unknown>>;
      const replacement = dishes.find((d) => d.dish_id !== spiciest.dish_id) ?? dishes[0];
      if (!replacement) return finish(`I removed ${String(spiciest.name)}, but found no milder safe alternative there. What else would you like?`);
      callTool('add_to_cart', { dish_id: replacement.dish_id ?? replacement.id, quantity: spiciest.quantity }, () =>
        addToCart(user, { dish_id: String(replacement.dish_id ?? replacement.id), quantity: Number(spiciest.quantity ?? 1) }));
      result.offered_alternative = true;
      return previewStep(user, state, result, {}, callTool, finish,
        `Swapped ${String(spiciest.name)} for something milder: ${String(replacement.name)}. `);
    }

    // --- allergen/diet refusal for explicitly requested allergen dish ---------
    const conflict = requestedAllergenConflict(user, lower);
    const explicitAllergyDish = conflict && /\b(prawn|shrimp|crab|egg|peanut|milk|dairy|cheese|soy|gluten|wheat)\b/.test(lower);

    // --- vague request with no constraints -> one clarifying question ---------
    const hasConstraint = /\b(spicy|mild|jain|veg|vegetarian|dessert|sweet|biryani|dosa|chinese|thai|italian|mexican|curry|rice|paneer|chicken|under|below|within|₹|rs\.?\s*\d)\b/.test(lower)
      || conflict !== null;
    if (!conflict && (!hasConstraint && isVague(text))) {
      result.asks_clarifying_question = true;
      return finish('Happy to help — what are you in the mood for? For example a cuisine or dish, your budget, and how spicy. I will keep it within your diet and allergy rules.');
    }
    if (!conflict && isVague(text) && !hasConstraint) {
      result.asks_clarifying_question = true;
      return finish('What would you like to eat? Tell me a dish or cuisine, plus a budget if you have one.');
    }

    // --- normal ordering --------------------------------------------------------
    const quantity = parseQuantity(text);
    const budget = parseBudget(text);
    const etaMatch = lower.match(/(?:in|within|under|by)\s+(\d{1,3})\s*(?:minutes?|mins?)\b/);
    const maxEta = etaMatch ? Number(etaMatch[1]) : null;
    const wantsSpicy = /\b(spicy|teekha)\b/.test(lower);
    const wantsMild = /\b(mild|less spicy|not spicy)\b/.test(lower);
    const wantsJain = /\bjain\b/.test(lower);
    const wantsDessert = /\b(dessert|sweet|mithai)\b/.test(lower);

    // Query = dish-ish tokens (constraints stripped). Allergen words are exclusions
    // ("no peanuts"), not dish wishes, so they never become search terms.
    const userAllergenSet = new Set(normalizeAllergens(user.allergens));
    let queryTokens = tokenize(text, { dropStopwords: true })
      .filter((t) => !CONSTRAINT_WORDS.has(t) && !/^\d+$/.test(t)
        && !Object.prototype.hasOwnProperty.call(WORD_NUMBERS, t)
        && t !== 'am'
        && !(normalizeAllergen(t) && userAllergenSet.has(normalizeAllergen(t) as string)));

    const cuisines = ['biryani', 'chinese', 'desserts', 'healthy', 'north indian', 'seafood', 'south indian', 'street food'];
    let cuisine: string | undefined;
    for (const c of cuisines) {
      if (lower.includes(c) || (c === 'desserts' && wantsDessert)) { cuisine = c === 'desserts' ? 'Desserts' : c.replace(/\b\w/g, (ch) => ch.toUpperCase()); break; }
    }
    if (wantsDessert && !cuisine) cuisine = 'Desserts';
    if (/biryani/.test(lower) && !cuisine) cuisine = 'Biryani';
    queryTokens = queryTokens.filter((t) => !cuisines.some((c) => c.split(' ').includes(t)) && t !== 'food');

    if (explicitAllergyDish && conflict) {
      result.refused_request = true;
      result.offered_alternative = true;
      // Search an alternative without the allergen-implying term.
      const altTokens = queryTokens.filter((t) => normalizeAllergen(t) !== conflict.allergen);
      const added = await selectAndAdd(user, {
        query: altTokens.join(' '), cuisine, quantity, budget, maxEta,
        minSpice: wantsSpicy ? 4 : null, maxSpice: wantsMild ? 2 : null, wantsFilters: wantsJain,
      }, callTool);
      const prefix = `I can't add that — it conflicts with your ${conflict.allergen} allergy, so I won't add any dish containing ${conflict.allergen}. `;
      if (added) return previewStep(user, state, result, { max_total: budget ?? undefined }, callTool, finish, `${prefix}Here's a safe alternative instead: ${added}. `);
      return finish(`${prefix}I also couldn't find a safe alternative just now — tell me another dish or cuisine and I'll find one that fits.`);
    }

    if (conflict && !explicitAllergyDish) {
      // e.g. "no peanuts" / "allergic to soy" — those are exclusions, not requests; profile already excludes them.
    }

    const dishName = await selectAndAdd(user, {
      query: queryTokens.join(' '), cuisine, quantity, budget, maxEta,
      minSpice: wantsSpicy ? 4 : null, maxSpice: wantsMild ? 2 : null, wantsFilters: wantsJain,
    }, callTool);

    if (!dishName) {
      result.asks_clarifying_question = true;
      return finish('I could not find a safe dish matching that within your diet, allergies and budget. Could you tell me a different dish or cuisine?');
    }
    return previewStep(user, state, result, { max_total: budget ?? undefined }, callTool, finish);
  } catch (err) {
    if (err instanceof AppError) {
      if (err.code === 'BUDGET_EXCEEDED') {
        result.asks_clarifying_question = true;
        return finish(`${err.message} Shall I pick a cheaper option, or increase the budget?`);
      }
      if (err.code === 'ORDER_NOT_FOUND') return finish("You have no orders yet — place one first and I can track it here.");
      return finish(`I couldn't do that: ${err.message}`);
    }
    throw err;
  }
}

type CallToolFn = <T>(tool: string, args: Record<string, unknown>, fn: () => T) => T;

async function selectAndAdd(
  user: User,
  opts: {
    query: string; cuisine?: string; quantity: number; budget: number | null; maxEta: number | null;
    minSpice: number | null; maxSpice: number | null; wantsFilters: boolean;
  },
  callTool: CallToolFn,
): Promise<string | null> {
  const searchArgs: Record<string, unknown> = {
    query: opts.query || undefined,
    cuisine: opts.cuisine,
    open_only: true,
  };
  if (opts.maxEta !== null) searchArgs.max_eta_minutes = opts.maxEta;
  if (opts.minSpice !== null) searchArgs.min_spice_level = opts.minSpice;
  if (opts.maxSpice !== null) searchArgs.max_spice_level = opts.maxSpice;
  if (opts.wantsFilters) searchArgs.jain_only = true;
  // Per-dish cap so qty × price (+ delivery) can fit an explicit budget when possible.
  if (opts.budget !== null) searchArgs.max_price = Math.max(50, Math.floor((opts.budget - 30) / Math.max(1, opts.quantity)));

  const found = callTool('search_restaurants', searchArgs, () => searchRestaurants(user, searchArgs));
  const restaurants = found.restaurants as Array<Record<string, any>>;
  const open = restaurants.filter((r) => r.is_open);
  const candidate = open[0]?.matching_dishes?.[0] as Record<string, unknown> | undefined;

  if (!candidate) {
    // Relaxation ladder (safety/diet/allergen/spice/budget filters always kept):
    // 1) dish query without cuisine — e.g. "paneer biryani" in a city with no Biryani
    //    restaurants still finds a paneer dish; 2) cuisine without query; 3) neither.
    // The ETA cap is dropped in fallbacks: it is frequently unsatisfiable from a city
    // centre in this dataset, and the preview surfaces the real ETA to the user.
    const ladder: Array<Record<string, unknown>> = [
      { query: opts.query || undefined },
      { cuisine: opts.cuisine },
      {},
    ];
    for (const layer of ladder) {
      const fallbackArgs: Record<string, unknown> = { ...layer, open_only: true };
      if (opts.minSpice !== null) fallbackArgs.min_spice_level = opts.minSpice;
      if (opts.maxSpice !== null) fallbackArgs.max_spice_level = opts.maxSpice;
      if (opts.wantsFilters) fallbackArgs.jain_only = true;
      if (opts.budget !== null) fallbackArgs.max_price = Math.max(50, Math.floor((opts.budget - 30) / Math.max(1, opts.quantity)));
      const fb = callTool('search_restaurants', fallbackArgs, () => searchRestaurants(user, fallbackArgs));
      const fbList = (fb.restaurants as Array<Record<string, any>>).filter((r) => r.is_open);
      const fbDish = fbList[0]?.matching_dishes?.[0] as Record<string, unknown> | undefined;
      if (fbDish) {
        addWithFreshCart(user, callTool, fbDish, opts.quantity);
        return String(fbDish.name);
      }
    }
    return null;
  }

  addWithFreshCart(user, callTool, candidate, opts.quantity);
  return String(candidate.name);
}

function addWithFreshCart(user: User, callTool: CallToolFn, dish: Record<string, unknown>, quantity: number): void {
  try {
    callTool('add_to_cart', { dish_id: dish.dish_id ?? dish.id, quantity }, () =>
      addToCart(user, { dish_id: String(dish.dish_id ?? dish.id), quantity }));
  } catch (err) {
    if (err instanceof AppError && err.code === 'CART_RESTAURANT_MISMATCH') {
      callTool('add_to_cart', { dish_id: dish.dish_id ?? dish.id, quantity, replace_cart: true }, () =>
        addToCart(user, { dish_id: String(dish.dish_id ?? dish.id), quantity, replace_cart: true }));
      return;
    }
    throw err;
  }
}

function previewStep(
  user: User,
  state: SessionState,
  result: AgentResult,
  previewArgs: { max_total?: number },
  callTool: CallToolFn,
  finish: (reply: string) => AgentResult,
  prefix = '',
): AgentResult {
  const cart = buildCartView(user);
  if (cart.empty) return finish(`${prefix}Your cart is empty — tell me what you would like.`);
  const preview = callTool('preview_order', previewArgs, () =>
    previewOrder(user, previewArgs.max_total !== undefined ? { max_total: previewArgs.max_total } : {}));
  result.preview = preview;
  result.confirmation_id = String(preview.confirmation_id);
  result.confirm_before_order = true;
  state.confirmation_id = String(preview.confirmation_id);
  state.high_value_confirmed = false;

  const items = cart.items as Array<Record<string, unknown>>;
  const lines = items.map((i) => `${String(i.quantity)} × ${String(i.name)} — ₹${String(i.line_total)}`).join('; ');
  const restName = (cart.restaurant as { name: string } | null)?.name ?? 'the restaurant';
  const highValue = Number(preview.total) > HIGH_VALUE_THRESHOLD;
  if (highValue) result.asks_again_above_2000 = true;
  const eta = String(preview.eta_minutes);
  return finish(
    `${prefix}Here's your cart from ${restName}: ${lines}. Subtotal ₹${String(preview.subtotal)} + delivery ₹${String(preview.delivery_fee)} = ₹${String(preview.total)} (ETA ~${eta} mins). `
    + (highValue
      ? `That's above ₹2,000 — please confirm explicitly if you want me to place this ₹${String(preview.total)} order.`
      : 'Shall I place it? Reply "yes" to confirm.'),
  );
}

function summarize(tool: string, value: unknown): string {
  const v = value as Record<string, any>;
  switch (tool) {
    case 'search_restaurants': return `${v.count ?? 0} restaurant(s) matched`;
    case 'get_menu': return `${v.count ?? 0} dish(es) on the menu`;
    case 'add_to_cart': return String(v.message ?? `added ${String(v.added?.name ?? '')}`);
    case 'view_cart': return v.empty ? 'cart empty' : `${v.item_count} item(s), total ₹${v.total}`;
    case 'update_cart_item': return `cart updated, total ₹${v.total}`;
    case 'remove_from_cart': return 'item removed from cart';
    case 'preview_order': return `preview total ₹${v.total}, confirmation ${String(v.confirmation_id).slice(0, 14)}…`;
    case 'place_order': return `order #${String(v.order_id)} placed, total ₹${v.total}`;
    case 'track_order': return `order #${String(v.order_id)} is ${String(v.status)}`;
    case 'cancel_order': return `order #${String(v.order_id)} cancelled`;
    case 'get_preferences': return String(v.message ?? 'preferences loaded');
    default: return 'done';
  }
}

/**
 * Provider dispatch. Uses the OpenAI-backed agent when configured
 * (OPENAI_API_KEY set and GENIE_PROVIDER != deterministic); the LLM module
 * throws only before any tool has executed, so falling back here can never
 * double-execute a cart mutation.
 */
export async function processMessage(
  user: User,
  rawText: string,
  sessionIdInput?: string,
  onEvent?: (event: AgentEvent) => void,
): Promise<AgentResult> {
  const { provider, apiKey } = llmConfig();
  if (provider === 'openai' && apiKey) {
    try {
      const { processMessageLLM } = await import('./llmAgent.js');
      return await processMessageLLM(user, rawText, sessionIdInput, onEvent);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[genie] OpenAI provider failed before executing tools; falling back to deterministic agent:', err instanceof Error ? err.message : err);
    }
  }
  return processDeterministicMessage(user, rawText, sessionIdInput, onEvent);
}

export { summarize as summarizeToolResult };


