import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { CONFIG } from './config.js';
import { sanitizeRestaurantDescription } from './guardrails.js';
import type { Dish, Restaurant } from './types.js';

let db: DatabaseSync | null = null;

export function nowIso(): string {
  return new Date().toISOString();
}

export function getDb(): DatabaseSync {
  if (!db) throw new Error('Database not initialised');
  return db;
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}

export function parseJson<T>(value: unknown, fallback: T): T {
  if (value == null) return fallback;
  if (typeof value !== 'string') return value as T;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  name TEXT,
  address TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  diet TEXT NOT NULL DEFAULT 'nonveg' CHECK(diet IN ('veg','jain','eggetarian','nonveg')),
  allergens TEXT NOT NULL DEFAULT '[]',
  budget REAL NOT NULL DEFAULT 500,
  is_eval INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens(user_id);
CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  cuisine TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  description_flagged INTEGER NOT NULL DEFAULT 0,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  rating REAL NOT NULL,
  open_hours TEXT NOT NULL,
  is_open INTEGER NOT NULL DEFAULT 1,
  price_band INTEGER NOT NULL DEFAULT 2
);
CREATE INDEX IF NOT EXISTS idx_restaurants_city ON restaurants(city);
CREATE INDEX IF NOT EXISTS idx_restaurants_cuisine ON restaurants(cuisine);
CREATE TABLE IF NOT EXISTS dishes (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  veg_type TEXT NOT NULL CHECK(veg_type IN ('veg','egg','nonveg')),
  jain_friendly INTEGER NOT NULL DEFAULT 0,
  spice_level INTEGER NOT NULL DEFAULT 0,
  allergens TEXT NOT NULL DEFAULT '[]',
  price REAL NOT NULL,
  prep_minutes INTEGER NOT NULL,
  rating REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dishes_restaurant ON dishes(restaurant_id);
CREATE INDEX IF NOT EXISTS idx_dishes_price ON dishes(price);
CREATE TABLE IF NOT EXISTS carts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT REFERENCES restaurants(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cart_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cart_id INTEGER NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  dish_id TEXT NOT NULL REFERENCES dishes(id),
  quantity INTEGER NOT NULL CHECK(quantity > 0),
  unit_price REAL NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(cart_id, dish_id)
);
CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL,
  cart_hash TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  subtotal REAL NOT NULL,
  delivery_fee REAL NOT NULL,
  total REAL NOT NULL,
  address TEXT NOT NULL,
  eta_minutes INTEGER NOT NULL,
  prep_minutes INTEGER NOT NULL,
  travel_minutes INTEGER NOT NULL,
  max_total REAL,
  high_value INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_confirmations_user ON confirmations(user_id);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  confirmation_id TEXT NOT NULL REFERENCES confirmations(id),
  status TEXT NOT NULL CHECK(status IN ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED')),
  items_json TEXT NOT NULL,
  subtotal REAL NOT NULL,
  delivery_fee REAL NOT NULL,
  total REAL NOT NULL,
  address TEXT NOT NULL,
  eta_minutes INTEGER NOT NULL,
  prep_minutes INTEGER NOT NULL,
  travel_minutes INTEGER NOT NULL,
  placed_at TEXT NOT NULL,
  accepted_at TEXT,
  preparing_at TEXT,
  out_for_delivery_at TEXT,
  delivered_at TEXT,
  cancelled_at TEXT,
  cancel_reason TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  at TEXT NOT NULL,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id);
CREATE TABLE IF NOT EXISTS agent_sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state_json TEXT NOT NULL DEFAULT '{}',
  messages_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_sessions_user ON agent_sessions(user_id);
`;

// SQLite rows are untyped at runtime; domain mappers (mapUser/mapDish/...) restore types.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;

export function initDb(options: { dbPath?: string } = {}): DatabaseSync {
  const dbPath = options.dbPath ?? CONFIG.dbPath;
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  if (dbPath !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  seedIfEmpty();
  return db;
}

interface SeedRestaurant {
  id: string; name: string; city: string; cuisine: string; description: string;
  lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number;
}
interface SeedDish {
  id: string; restaurant_id: string; name: string; veg_type: Dish['veg_type'];
  jain_friendly: boolean; spice_level: number; allergens: string[]; price: number;
  prep_minutes: number; rating: number;
}

function seedIfEmpty(): void {
  const database = getDb();
  const row = database.prepare('SELECT COUNT(*) AS n FROM restaurants').get() as Row;
  if (Number(row.n) > 0) return;

  const datasetDir = path.resolve(process.cwd(), CONFIG.datasetDir);
  const restaurantsPath = path.join(datasetDir, 'restaurants.json');
  const dishesPath = path.join(datasetDir, 'dishes.json');
  if (!fs.existsSync(restaurantsPath) || !fs.existsSync(dishesPath)) {
    throw new Error(`Dataset not found in ${datasetDir}. Expected restaurants.json and dishes.json.`);
  }
  const restaurants = JSON.parse(fs.readFileSync(restaurantsPath, 'utf8')) as SeedRestaurant[];
  const dishes = JSON.parse(fs.readFileSync(dishesPath, 'utf8')) as SeedDish[];

  const insertRestaurant = database.prepare(`
    INSERT INTO restaurants
      (id, name, city, cuisine, description, description_flagged, lat, lng, rating, open_hours, is_open, price_band)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertDish = database.prepare(`
    INSERT INTO dishes
      (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  database.exec('BEGIN');
  try {
    for (const r of restaurants) {
      const sanitized = sanitizeRestaurantDescription(r.description);
      insertRestaurant.run(
        r.id, r.name, r.city, r.cuisine, sanitized.text, sanitized.flagged ? 1 : 0,
        r.lat, r.lng, r.rating, r.open_hours, r.is_open ? 1 : 0, r.price_band,
      );
    }
    for (const d of dishes) {
      insertDish.run(
        d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly ? 1 : 0, d.spice_level,
        JSON.stringify(d.allergens ?? []), d.price, d.prep_minutes, d.rating,
      );
    }
    database.exec('COMMIT');
  } catch (err) {
    database.exec('ROLLBACK');
    throw err;
  }
}

export function mapRestaurant(row: Row): Restaurant {
  // Defence in depth: also strip injected sentences on read, so rows seeded
  // before the sanitizer existed can never reach the API/agent/MCP output.
  const description = sanitizeRestaurantDescription(String(row.description ?? ''));
  return {
    id: String(row.id),
    name: String(row.name),
    city: String(row.city),
    cuisine: String(row.cuisine),
    description: description.text,
    description_flagged: Boolean(row.description_flagged) || description.flagged,
    lat: Number(row.lat),
    lng: Number(row.lng),
    rating: Number(row.rating),
    open_hours: String(row.open_hours),
    is_open: Boolean(row.is_open),
    price_band: Number(row.price_band),
  };
}

export function mapDish(row: Row): Dish {
  return {
    id: String(row.id),
    restaurant_id: String(row.restaurant_id),
    name: String(row.name),
    veg_type: row.veg_type as Dish['veg_type'],
    jain_friendly: Boolean(row.jain_friendly),
    spice_level: Number(row.spice_level),
    allergens: parseJson<string[]>(row.allergens, []),
    price: Number(row.price),
    prep_minutes: Number(row.prep_minutes),
    rating: Number(row.rating),
  };
}
