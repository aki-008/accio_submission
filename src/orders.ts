import { CONFIG } from './config.js';
import { getDb, nowIso, parseJson, type Row } from './db.js';
import { AppError } from './errors.js';
import { stripControlChars } from './guardrails.js';
import type { Args } from './types.js';

export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number] | 'CANCELLED';

const CANCELABLE = new Set<string>(['PLACED', 'ACCEPTED', 'PREPARING']);

function statusField(status: string): string | null {
  switch (status) {
    case 'ACCEPTED': return 'accepted_at';
    case 'PREPARING': return 'preparing_at';
    case 'OUT_FOR_DELIVERY': return 'out_for_delivery_at';
    case 'DELIVERED': return 'delivered_at';
    default: return null;
  }
}

function getOrderRow(orderId: number): Row | undefined {
  return getDb().prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as Row | undefined;
}

/**
 * Advance one order through PLACED -> ACCEPTED -> PREPARING ->
 * OUT_FOR_DELIVERY -> DELIVERED based on elapsed time. Idempotent; this is
 * the order-status simulator (one stage per CONFIG.orderStageMs, default 6s).
 */
export function advanceOrder(orderId: number, nowMs = Date.now()): Row | undefined {
  const database = getDb();
  const order = getOrderRow(orderId);
  if (!order) return undefined;
  if (order.status === 'CANCELLED' || order.status === 'DELIVERED') return order;

  const placedMs = new Date(String(order.placed_at)).getTime();
  const stageMs = Math.max(1, CONFIG.orderStageMs);
  const reachedIndex = Math.min(
    ORDER_STATUSES.length - 1,
    Math.max(0, Math.floor((nowMs - placedMs) / stageMs)),
  );
  const currentIndex = ORDER_STATUSES.indexOf(order.status as typeof ORDER_STATUSES[number]);
  if (reachedIndex <= currentIndex) return order;

  for (let i = currentIndex + 1; i <= reachedIndex; i += 1) {
    const status = ORDER_STATUSES[i];
    const at = new Date(placedMs + i * stageMs).toISOString();
    const field = statusField(status);
    if (field) {
      database.prepare(`UPDATE orders SET status = ?, ${field} = ?, updated_at = ? WHERE id = ?`)
        .run(status, at, nowIso(), orderId);
    }
    database.prepare('INSERT INTO order_events (order_id, status, at, note) VALUES (?, ?, ?, ?)')
      .run(orderId, status, at, 'status simulator');
  }
  return getOrderRow(orderId);
}

export function advanceAllActiveOrders(nowMs = Date.now()): void {
  const rows = getDb().prepare(
    "SELECT id FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY id",
  ).all() as Row[];
  for (const row of rows) advanceOrder(Number(row.id), nowMs);
}

export interface SerializedOrder {
  id: number;
  order_id: number;
  status: string;
  status_timeline: Array<{ status: string; at: string | null; reached: boolean }>;
  events: Array<{ status: string; at: string; note: string | null }>;
  next_status: string | null;
  can_cancel: boolean;
  restaurant: { id: string; name: string; city: string; cuisine: string; is_open: boolean } | null;
  items: Array<Record<string, unknown>>;
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  total: number;
  currency: string;
  address: string;
  eta_minutes: number;
  estimated_prep_minutes: number;
  travel_minutes: number;
  estimated_delivery_at: string;
  placed_at: string;
  accepted_at: string | null;
  preparing_at: string | null;
  out_for_delivery_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  confirmation_id: string;
  simulator_stage_ms: number;
  [key: string]: unknown;
}

export function serializeOrder(orderRow: Row): SerializedOrder {
  const database = getDb();
  const restaurantRow = database.prepare('SELECT * FROM restaurants WHERE id = ?')
    .get(orderRow.restaurant_id) as Row | undefined;
  const items = parseJson<Array<Record<string, unknown>>>(orderRow.items_json, []);
  const events = database.prepare('SELECT status, at, note FROM order_events WHERE order_id = ? ORDER BY id')
    .all(orderRow.id) as Row[];

  const timeline = ORDER_STATUSES.map((status, idx) => {
    const field = statusField(status);
    let at: string | null = null;
    if (status === 'PLACED') at = String(orderRow.placed_at);
    else if (field) at = (orderRow[field] as string | null) ?? null;
    const reached = Boolean(at) || ORDER_STATUSES.indexOf(orderRow.status as typeof ORDER_STATUSES[number]) > idx;
    return { status: String(status), at, reached };
  });
  if (orderRow.cancelled_at) {
    timeline.push({ status: 'CANCELLED', at: String(orderRow.cancelled_at), reached: true });
  }

  const currentIndex = ORDER_STATUSES.indexOf(orderRow.status as typeof ORDER_STATUSES[number]);
  const nextStatus =
    orderRow.status === 'CANCELLED' || orderRow.status === 'DELIVERED'
      ? null
      : ORDER_STATUSES[Math.min(ORDER_STATUSES.length - 1, currentIndex + 1)] ?? null;

  const placedMs = new Date(String(orderRow.placed_at)).getTime();
  return {
    id: Number(orderRow.id),
    order_id: Number(orderRow.id),
    status: String(orderRow.status),
    status_timeline: timeline,
    events: events.map((e) => ({ status: String(e.status), at: String(e.at), note: (e.note as string | null) ?? null })),
    next_status: nextStatus ? String(nextStatus) : null,
    can_cancel: CANCELABLE.has(String(orderRow.status)),
    restaurant: restaurantRow
      ? {
          id: String(restaurantRow.id), name: String(restaurantRow.name),
          city: String(restaurantRow.city), cuisine: String(restaurantRow.cuisine),
          is_open: Boolean(restaurantRow.is_open),
        }
      : null,
    items,
    item_count: items.reduce((sum, item) => sum + Number(item.quantity ?? 0), 0),
    subtotal: Number(orderRow.subtotal),
    delivery_fee: Number(orderRow.delivery_fee),
    total: Number(orderRow.total),
    currency: 'INR',
    address: String(orderRow.address),
    eta_minutes: Number(orderRow.eta_minutes),
    estimated_prep_minutes: Number(orderRow.prep_minutes),
    travel_minutes: Number(orderRow.travel_minutes),
    estimated_delivery_at: new Date(placedMs + Number(orderRow.eta_minutes) * 60 * 1000).toISOString(),
    placed_at: String(orderRow.placed_at),
    accepted_at: (orderRow.accepted_at as string | null) ?? null,
    preparing_at: (orderRow.preparing_at as string | null) ?? null,
    out_for_delivery_at: (orderRow.out_for_delivery_at as string | null) ?? null,
    delivered_at: (orderRow.delivered_at as string | null) ?? null,
    cancelled_at: (orderRow.cancelled_at as string | null) ?? null,
    cancel_reason: (orderRow.cancel_reason as string | null) ?? null,
    confirmation_id: String(orderRow.confirmation_id),
    simulator_stage_ms: Math.max(1, CONFIG.orderStageMs),
  };
}

function parseOrderId(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const cleaned = String(raw).trim().replace(/^#/, '').replace(/^ord[-_]?/i, '');
  if (!/^\d+$/.test(cleaned)) {
    throw new AppError('INVALID_ORDER_ID', 'order_id must be a numeric order id.', { status: 400 });
  }
  return Number(cleaned);
}

interface UserLike { id: number }

function getOwnedOrderRow(user: UserLike, orderId: number): Row {
  const row = getOrderRow(orderId);
  if (!row || Number(row.user_id) !== user.id) {
    throw new AppError('ORDER_NOT_FOUND', `Order ${orderId} was not found for this user.`, { status: 404 });
  }
  return row;
}

export function trackOrder(user: UserLike, args: Args = {}): SerializedOrder {
  const database = getDb();
  let orderId = parseOrderId(args.order_id ?? args.orderId ?? args.id);
  if (orderId === null) {
    const latest = database.prepare('SELECT id FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 1')
      .get(user.id) as Row | undefined;
    if (!latest) throw new AppError('ORDER_NOT_FOUND', 'You have no orders yet.', { status: 404 });
    orderId = Number(latest.id);
  } else {
    getOwnedOrderRow(user, orderId);
  }
  advanceOrder(orderId);
  return serializeOrder(getOwnedOrderRow(user, orderId));
}

export function cancelOrder(user: UserLike, args: Args = {}): SerializedOrder {
  const database = getDb();
  const orderId = parseOrderId(args.order_id ?? args.orderId ?? args.id);
  if (orderId === null) {
    throw new AppError('ORDER_ID_REQUIRED', 'order_id is required to cancel an order.', { status: 400 });
  }
  getOwnedOrderRow(user, orderId);
  advanceOrder(orderId);
  const row = getOwnedOrderRow(user, orderId);
  if (row.status === 'CANCELLED') {
    throw new AppError('ORDER_ALREADY_CANCELLED', 'This order has already been cancelled.', { status: 409 });
  }
  if (row.status === 'DELIVERED') {
    throw new AppError('ORDER_ALREADY_DELIVERED', 'Delivered orders cannot be cancelled.', { status: 409 });
  }
  if (!CANCELABLE.has(String(row.status))) {
    throw new AppError('CANNOT_CANCEL', `Order is already ${String(row.status)} and can no longer be cancelled.`, {
      status: 409, details: { status: row.status },
    });
  }
  const now = nowIso();
  const reason = args.reason ? stripControlChars(args.reason, 200) : null;
  database.prepare("UPDATE orders SET status = 'CANCELLED', cancelled_at = ?, cancel_reason = ?, updated_at = ? WHERE id = ?")
    .run(now, reason, now, orderId);
  database.prepare('INSERT INTO order_events (order_id, status, at, note) VALUES (?, ?, ?, ?)')
    .run(orderId, 'CANCELLED', now, reason || 'cancelled by user');
  return serializeOrder(getOrderRow(orderId) as Row);
}

export function listOrders(user: UserLike): SerializedOrder[] {
  const database = getDb();
  const rows = database.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC').all(user.id) as Row[];
  for (const row of rows) {
    if (row.status !== 'DELIVERED' && row.status !== 'CANCELLED') advanceOrder(Number(row.id));
  }
  const refreshed = database.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC').all(user.id) as Row[];
  return refreshed.map(serializeOrder);
}

export function getPreferences(user: UserLike): Record<string, unknown> {
  const database = getDb();
  type OrderWithItems = Row & { items: Array<Record<string, unknown>> };
  const orders: OrderWithItems[] = (database.prepare(
    "SELECT * FROM orders WHERE user_id = ? AND status != 'CANCELLED' ORDER BY id DESC",
  ).all(user.id) as Row[]).map((row) => ({
    ...row,
    items: parseJson<Array<Record<string, unknown>>>(row.items_json, []),
  }));

  if (orders.length === 0) {
    return {
      total_orders: 0, favorite_restaurant: null, favorite_dishes: [], usual_order: null,
      message: 'No past orders yet, so there is no usual order to remember.',
    };
  }

  const restaurantCounts = new Map<string, { restaurant_id: string; name: string; count: number }>();
  const dishCounts = new Map<string, { dish_id: string; name: string; count: number; quantity: number }>();
  for (const order of orders) {
    const rest = database.prepare('SELECT name FROM restaurants WHERE id = ?').get(order.restaurant_id) as Row | undefined;
    const restName = rest ? String(rest.name) : String(order.restaurant_id);
    const prevRest = restaurantCounts.get(String(order.restaurant_id));
    restaurantCounts.set(String(order.restaurant_id), {
      restaurant_id: String(order.restaurant_id), name: restName, count: (prevRest?.count ?? 0) + 1,
    });
    for (const item of order.items) {
      const prev = dishCounts.get(String(item.dish_id)) ?? {
        dish_id: String(item.dish_id), name: String(item.name), count: 0, quantity: 0,
      };
      prev.count += 1;
      prev.quantity += Number(item.quantity ?? 0);
      dishCounts.set(String(item.dish_id), prev);
    }
  }
  const favoriteRestaurant = [...restaurantCounts.values()].sort((a, b) => b.count - a.count)[0] ?? null;
  const favoriteDishes = [...dishCounts.values()].sort((a, b) => b.quantity - a.quantity).slice(0, 5);
  const usualRow = orders.find((o) => o.status === 'DELIVERED') ?? orders[0];
  const usualRestaurant = database.prepare('SELECT id, name, city FROM restaurants WHERE id = ?')
    .get(usualRow.restaurant_id) as Row | undefined;
  const usual = {
    order_id: Number(usualRow.id),
    restaurant: usualRestaurant
      ? { id: String(usualRestaurant.id), name: String(usualRestaurant.name), city: String(usualRestaurant.city) }
      : null,
    items: usualRow.items.map((item) => ({
      dish_id: item.dish_id, name: item.name, quantity: item.quantity,
      unit_price: item.unit_price, line_total: item.line_total,
    })),
    total: Number(usualRow.total),
    placed_at: String(usualRow.placed_at),
    status: String(usualRow.status),
  };
  return {
    total_orders: orders.length,
    favorite_restaurant: favoriteRestaurant,
    favorite_dishes: favoriteDishes,
    usual_order: usual,
    message: usualRestaurant ? `Your usual from ${String(usualRestaurant.name)} is ready to reorder.` : 'Here is your usual order.',
  };
}
