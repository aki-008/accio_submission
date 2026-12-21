import crypto from 'node:crypto';

import { CONFIG } from './config.js';
import { getDb, nowIso, parseJson } from './db.js';
import { normalizeCity } from './guardrails.js';
import { CITY_CENTERS } from './config.js';

const SCRYPT_KEYLEN = 64;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored) return false;
  const parts = String(stored).split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  const actual = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN);
  const expected = Buffer.from(expectedHex, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function issueToken(userId, label = null) {
  const token = crypto.randomBytes(32).toString('base64url');
  const db = getDb();
  const now = new Date();
  const expires = new Date(now.getTime() + CONFIG.tokenTtlDays * 24 * 60 * 60 * 1000);
  db.prepare(
    `INSERT INTO auth_tokens (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)`,
  ).run(hashToken(token), userId, now.toISOString(), expires.toISOString());
  return { token, expires_at: expires.toISOString(), label };
}

export function revokeToken(token) {
  if (!token) return;
  getDb().prepare('DELETE FROM auth_tokens WHERE token_hash = ?').run(hashToken(token));
}

export function mapUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    address: row.address,
    city: row.city,
    lat: row.lat,
    lng: row.lng,
    diet: row.diet,
    allergens: parseJson(row.allergens, []),
    budget: row.budget,
    is_eval: Boolean(row.is_eval),
    created_at: row.created_at,
  };
}

export function getUserById(id) {
  const row = getDb().prepare('SELECT * FROM users WHERE id = ?').get(id);
  return mapUser(row);
}

export function getUserByToken(token) {
  if (!token) return null;
  const db = getDb();
  const row = db
    .prepare(
      `SELECT u.*, t.expires_at AS token_expires_at
       FROM auth_tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ?`,
    )
    .get(hashToken(token));
  if (!row) return null;
  if (new Date(row.token_expires_at).getTime() <= Date.now()) return null;
  return mapUser(row);
}

export function createUser(input) {
  const db = getDb();
  const city = normalizeCity(input.city) || 'Bengaluru';
  const center = CITY_CENTERS[city];
  const lat = Number.isFinite(Number(input.lat)) && input.lat !== undefined ? Number(input.lat) : center.lat;
  const lng = Number.isFinite(Number(input.lng)) && input.lng !== undefined ? Number(input.lng) : center.lng;
  const now = nowIso();
  const result = db
    .prepare(
      `INSERT INTO users
        (email, password_hash, name, address, city, lat, lng, diet, allergens, budget, is_eval, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.email,
      input.password_hash || null,
      input.name || null,
      input.address || '',
      city,
      lat,
      lng,
      input.diet || 'nonveg',
      JSON.stringify(input.allergens || []),
      Number.isFinite(Number(input.budget)) ? Number(input.budget) : 500,
      input.is_eval ? 1 : 0,
      now,
    );
  return getUserById(Number(result.lastInsertRowid));
}

export function updateUserProfile(userId, patch) {
  const db = getDb();
  const current = getUserById(userId);
  if (!current) return null;
  const next = { ...current, ...patch };
  if (patch.city !== undefined) {
    const city = normalizeCity(patch.city) || current.city;
    next.city = city;
    if (patch.lat === undefined) next.lat = CITY_CENTERS[city].lat;
    if (patch.lng === undefined) next.lng = CITY_CENTERS[city].lng;
  }
  db.prepare(
    `UPDATE users SET name = ?, address = ?, city = ?, lat = ?, lng = ?, diet = ?, allergens = ?, budget = ?
     WHERE id = ?`,
  ).run(
    next.name ?? null,
    next.address ?? '',
    next.city,
    next.lat,
    next.lng,
    next.diet,
    JSON.stringify(next.allergens || []),
    next.budget,
    userId,
  );
  return getUserById(userId);
}
