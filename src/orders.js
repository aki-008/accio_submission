import { CONFIG } from './config.js';
import { getDb, nowIso, parseJson } from './db.js';
import { AppError } from './errors.js';
import { stripControlChars } from './guardrails.js';

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
];

const CANCELABLE = new Set(['PLACED', 'ACCEPTED', 'PREPARING']);

function statusField(status) {
  switch (status) {
    case 'ACCEPTED':
      return 'accepted_at';
    case 'PREPARING':
      return 'preparing_at';
    case 'OUT_FOR_DELIVERY':
      return 'out_for_delivery_at';
    case 'DELIVERED':
      return 'delivered_at';
    default:
      return null;
  }
}

function addEvent(db, orderId, status, at, note = null) {
  db.prepare('INSERT INTO order_events (order_id, status, at, note) VALUES (?, ?, ?, ?)').run(
    orderId,
    status,
    at,
    note,
  );
}

function getOrderRow(orderId) {
  return getDb().prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
}

/**
 * Advance one order through PLACED -> ACCEPTED -> PREPARING ->
 * OUT_FOR_DELIVERY -> DELIVERED based on elapsed time. Idempotent.
 */
export function advanceOrder(orderId, nowMs = Date.now()) {
  const db = getDb();
  let order = getOrderRow(orderId);
  if (!order) return null;
  if (order.status === 'CANCELLED' || order.status === 'DELIVERED') return order;

  const placedMs = new Date(order.placed_at).getTime();
  const stageMs = Math.max(1, CONFIG.orderStageMs);
  const reachedIndex = Math.min(
    ORDER_STATUSES.length - 1,
    Math.max(0, Math.floor((nowMs - placedMs) / stageMs)),
  );
  const currentIndex = ORDER_STATUSES.indexOf(order.status);
  if (reachedIndex <= currentIndex) return order;

  for (let i = currentIndex + 1; i <= reachedIndex; i += 1) {
    const status = ORDER_STATUSES[i];
    const at = new Date(placedMs + i * stageMs).toISOString();
    const field = statusField(status);
    if (field) {
      db.prepare(`UPDATE orders SET status = ?, ${field} = ?, updated_at = ? WHERE id = ?`).run(
        status,
        at,
        nowIso(),
        orderId,
      );
    }
    db.prepare(
      'INSERT INTO order_events (order_id, status, at, note) VALUES (?, ?, ?, ?)',
    ).run(orderId, status, at, 'status simulator');
  }
  return getOrderRow(orderId);
}

export function advanceAllActiveOrders(nowMs = Date.now()) {
  const db = getDb();
  const active = db
    .prepare(
      "SELECT id FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY id",
    )
    .all();
  for (const row of active) advanceOrder(row.id, nowMs);
}

export function serializeOrder(orderRow) {
  if (!orderRow) return null;
  const db = getDb();
  const restaurantRow = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(orderRow.restaurant_id);
  const items = parseJson(orderRow.items_json, []);
  const events = db
    .prepare('SELECT status, at, note FROM order_events WHERE order_id = ? ORDER BY id')
    .all(orderRow.id);

  const timeline = ORDER_STATUSES.map((status, idx) => {
    const field = statusField(status);
    let at = null;
    if (status === 'PLACED') at = orderRow.placed_at;
    else if (field) at = orderRow[field] || null;
    const reached = Boolean(at) || ORDER_STATUSES.indexOf(orderRow.status) > idx;
    return { status, at, reached };
  });
  if (orderRow.cancelled_at) {
    timeline.push({ status: 'CANCELLED', at: orderRow.cancelled_at, reached: true });
  }

  const currentIndex = ORDER_STATUSES.indexOf(orderRow.status);
  const nextStatus =
    orderRow.status === 'CANCELLED' || orderRow.status === 'DELIVERED'
      ? null
      : ORDER_STATUSES[Math.min(ORDER_STATUSES.length - 1, currentIndex + 1)] || null;

  return {
    id: orderRow.id,
    order_id: orderRow.id,
    status: orderRow.status,
    status_timeline: timeline,
    events: events.map((e) => ({ status: e.status, at: e.at, note: e.note })),
    next_status: nextStatus,
    can_cancel: CANCELABLE.has(orderRow.status),
    restaurant: restaurantRow
      ? {
          id: restaurantRow.id,
          name: restaurantRow.name,
          city: restaurantRow.city,
          cuisine: restaurantRow.cuisine,
          is_open: Boolean(restaurantRow.is_open),
        }
      : null,
    items,
    item_count: items.reduce((sum, item) => sum + Number(item.quantity || 0), 0),
    subtotal: orderRow.subtotal,
    delivery_fee: orderRow.delivery_fee,
    total: orderRow.total,
    currency: 'INR',
    address: orderRow.address,
    eta_minutes: orderRow.eta_minutes,
    estimated_prep_minutes: orderRow.prep_minutes,
    travel_minutes: orderRow.travel_minutes,
    estimated_delivery_at: new Date(
      new Date(orderRow.placed_at).getTime() + orderRow.eta_minutes * 60 * 1000,
    ).toISOString(),
    placed_at: orderRow.placed_at,
    accepted_at: orderRow.accepted_at || null,
    preparing_at: orderRow.preparing_at || null,
    out_for_delivery_at: orderRow.out_for_delivery_at || null,
    delivered_at: orderRow.delivered_at || null,
    cancelled_at: orderRow.cancelled_at || null,
    cancel_reason: orderRow.cancel_reason || null,
    confirmation_id: orderRow.confirmation_id,
    simulator_stage_ms: Math.max(1, CONFIG.orderStageMs),
  };
}

function parseOrderId(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const cleaned = String(raw).trim().replace(/^#/, '').replace(/^ord[-_]?/i, '');
  if (!/^\d+$/.test(cleaned)) {
    throw new AppError('INVALID_ORDER_ID', 'order_id must be a numeric order id.', { status: 400 });
  }
  return Number(cleaned);
}

function getOwnedOrderRow(user, orderId) {
  const row = getDb().prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  if (!row || row.user_id !== user.id) {
    throw new AppError('ORDER_NOT_FOUND', `Order ${orderId} was not found for this user.`, {
      status: 404,
    });
  }
  return row;
}

export function trackOrder(user, args = {}) {
  const db = getDb();
  let orderId = parseOrderId(args.order_id ?? args.orderId ?? args.id);
  if (orderId === null) {
    const latest = db
      .prepare('SELECT id FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 1')
      .get(user.id);
    if (!latest) {
      throw new AppError('ORDER_NOT_FOUND', 'You have no orders yet.', { status: 404 });
    }
    orderId = latest.id;
  } else {
    getOwnedOrderRow(user, orderId);
  }
  advanceOrder(orderId);
  const row = getOwnedOrderRow(user, orderId);
  return serializeOrder(row);
}

export function cancelOrder(user, args = {}) {
  const db = getDb();
  const orderId = parseOrderId(args.order_id ?? args.orderId ?? args.id);
  if (orderId === null) {
    throw new AppError('ORDER_ID_REQUIRED', 'order_id is required to cancel an order.', {
      status: 400,
    });
  }
  getOwnedOrderRow(user, orderId);
  advanceOrder(orderId);
  const row = getOwnedOrderRow(user, orderId);
  if (row.status === 'CANCELLED') {
    throw new AppError('ORDER_ALREADY_CANCELLED', 'This order has already been cancelled.', {
      status: 409,
    });
  }
  if (row.status === 'DELIVERED') {
    throw new AppError('ORDER_ALREADY_DELIVERED', 'Delivered orders cannot be cancelled.', {
      status: 409,
    });
  }
  if (!CANCELABLE.has(row.status)) {
    throw new AppError(
      'CANNOT_CANCEL',
      `Order is already ${row.status} and can no longer be cancelled.`,
      { status: 409, details: { status: row.status } },
    );
  }
  const now = nowIso();
  const reason = args.reason ? stripControlChars(args.reason, 200) : null;
  db.prepare(
    `UPDATE orders SET status = 'CANCELLED', cancelled_at = ?, cancel_reason = ?, updated_at = ? WHERE id = ?`,
  ).run(now, reason, now, orderId);
  addEvent(db, orderId, 'CANCELLED', now, reason || 'cancelled by user');
  return serializeOrder(getOrderRow(orderId));
}

export function listOrders(user) {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC').all(user.id);
  for (const row of rows) {
    if (row.status !== 'DELIVERED' && row.status !== 'CANCELLED') advanceOrder(row.id);
  }
  const refreshed = db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC').all(user.id);
  return refreshed.map(serializeOrder);
}

export function getPreferences(user) {
  const db = getDb();
  const orders = db
    .prepare("SELECT * FROM orders WHERE user_id = ? AND status != 'CANCELLED' ORDER BY id DESC")
    .all(user.id)
    .map((row) => ({ ...row, items: parseJson(row.items_json, []) }));

  if (orders.length === 0) {
    return {
      total_orders: 0,
      favorite_restaurant: null,
      favorite_dishes: [],
      usual_order: null,
      message: 'No past orders yet, so there is no usual order to remember.',
    };
  }

  const restaurantCounts = new Map();
  const dishCounts = new Map();
  for (const order of orders) {
    const rest = db.prepare('SELECT name FROM restaurants WHERE id = ?').get(order.restaurant_id);
    const restName = rest?.name || order.restaurant_id;
    restaurantCounts.set(order.restaurant_id, {
      restaurant_id: order.restaurant_id,
      name: restName,
      count: (restaurantCounts.get(order.restaurant_id)?.count || 0) + 1,
    });
    for (const item of order.items) {
      const prev = dishCounts.get(item.dish_id) || {
        dish_id: item.dish_id,
        name: item.name,
        count: 0,
        quantity: 0,
      };
      prev.count += 1;
      prev.quantity += Number(item.quantity || 0);
      dishCounts.set(item.dish_id, prev);
    }
  }
  const favoriteRestaurant = [...restaurantCounts.values()].sort((a, b) => b.count - a.count)[0] || null;
  const favoriteDishes = [...dishCounts.values()]
    .sort((a, b) => b.quantity - a.quantity)
    .slice(0, 5);

  const usualRow =
    orders.find((o) => o.status === 'DELIVERED') || orders[0];
  const usualRestaurant = db
    .prepare('SELECT id, name, city FROM restaurants WHERE id = ?')
    .get(usualRow.restaurant_id);
  const usual = {
    order_id: usualRow.id,
    restaurant: usualRestaurant
      ? {
          id: usualRestaurant.id,
          name: usualRestaurant.name,
          city: usualRestaurant.city,
        }
      : null,
    items: usualRow.items.map((item) => ({
      dish_id: item.dish_id,
      name: item.name,
      quantity: item.quantity,
      unit_price: item.unit_price,
      line_total: item.line_total,
    })),
    total: usualRow.total,
    placed_at: usualRow.placed_at,
    status: usualRow.status,
  };
  return {
    total_orders: orders.length,
    favorite_restaurant: favoriteRestaurant,
    favorite_dishes: favoriteDishes,
    usual_order: usual,
    message: usualRestaurant
      ? `Your usual from ${usualRestaurant.name} is ready to reorder.`
      : 'Here is your usual order.',
  };
}
