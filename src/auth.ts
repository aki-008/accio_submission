import crypto from 'node:crypto';

import { CITY_CENTERS, CONFIG } from './config.js';
import { getDb, nowIso, parseJson, type Row } from './db.js';
import { normalizeAllergens, normalizeCity, normalizeDiet } from './guardrails.js';
import type { Diet, User } from './types.js';

const SCRYPT_KEYLEN = 64;

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password: string, stored: string | null | undefined): boolean {
  if (!stored) return false;
  const parts = String(stored).split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  const actual = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN);
  const expected = Buffer.from(expectedHex, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function issueToken(userId: number): { token: string; expires_at: string } {
  const token = crypto.randomBytes(32).toString('base64url');
  const database = getDb();
  const now = new Date();
  const expires = new Date(now.getTime() + CONFIG.tokenTtlDays * 24 * 60 * 60 * 1000);
  database.prepare(
    'INSERT INTO auth_tokens (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
  ).run(hashToken(token), userId, now.toISOString(), expires.toISOString());
  return { token, expires_at: expires.toISOString() };
}

export function revokeToken(token: string): void {
  if (!token) return;
  getDb().prepare('DELETE FROM auth_tokens WHERE token_hash = ?').run(hashToken(token));
}

export function mapUser(row: Row | undefined): User | null {
  if (!row) return null;
  return {
    id: Number(row.id),
    email: String(row.email),
    name: row.name == null ? null : String(row.name),
    address: String(row.address ?? ''),
    city: String(row.city),
    lat: Number(row.lat),
    lng: Number(row.lng),
    diet: row.diet as Diet,
    allergens: parseJson<string[]>(row.allergens, []),
    budget: Number(row.budget),
    is_eval: Boolean(row.is_eval),
    created_at: String(row.created_at),
  };
}

export function getUserById(id: number): User | null {
  const row = getDb().prepare('SELECT * FROM users WHERE id = ?').get(id) as Row | undefined;
  return mapUser(row);
}

export function getUserByEmail(email: string): User | null {
  const row = getDb().prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase()) as Row | undefined;
  return mapUser(row);
}

export function getUserByToken(token: string | null | undefined): User | null {
  if (!token) return null;
  const row = getDb().prepare(
    `SELECT u.*, t.expires_at AS token_expires_at
     FROM auth_tokens t JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = ?`,
  ).get(hashToken(token)) as Row | undefined;
  if (!row) return null;
  if (new Date(String(row.token_expires_at)).getTime() <= Date.now()) return null;
  return mapUser(row);
}

export interface CreateUserInput {
  email: string;
  password_hash?: string | null;
  name?: string | null;
  address?: string;
  city?: string;
  lat?: number;
  lng?: number;
  diet?: Diet;
  allergens?: string[];
  budget?: number;
  is_eval?: boolean;
}

export function createUser(input: CreateUserInput): User {
  const database = getDb();
  const city = normalizeCity(input.city) ?? 'Bengaluru';
  const center = CITY_CENTERS[city];
  const lat = input.lat !== undefined && Number.isFinite(Number(input.lat)) ? Number(input.lat) : center.lat;
  const lng = input.lng !== undefined && Number.isFinite(Number(input.lng)) ? Number(input.lng) : center.lng;
  const diet = normalizeDiet(input.diet) ?? 'nonveg';
  const result = database.prepare(
    `INSERT INTO users
       (email, password_hash, name, address, city, lat, lng, diet, allergens, budget, is_eval, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.email.toLowerCase(),
    input.password_hash ?? null,
    input.name ?? null,
    input.address ?? '',
    city, lat, lng, diet,
    JSON.stringify(normalizeAllergens(input.allergens ?? [])),
    input.budget !== undefined && Number.isFinite(Number(input.budget)) ? Number(input.budget) : 500,
    input.is_eval ? 1 : 0,
    nowIso(),
  );
  return getUserById(Number(result.lastInsertRowid)) as User;
}

export interface ProfilePatch {
  name?: string | null;
  address?: string;
  city?: string;
  lat?: number;
  lng?: number;
  diet?: Diet;
  allergens?: string[];
  budget?: number;
}

export function updateUserProfile(userId: number, patch: ProfilePatch): User | null {
  const database = getDb();
  const current = getUserById(userId);
  if (!current) return null;
  const next: User = { ...current, ...patch };
  if (patch.city !== undefined) {
    const city = normalizeCity(patch.city) ?? current.city;
    next.city = city;
    if (patch.lat === undefined) next.lat = CITY_CENTERS[city].lat;
    if (patch.lng === undefined) next.lng = CITY_CENTERS[city].lng;
  }
  if (patch.diet !== undefined) next.diet = normalizeDiet(patch.diet) ?? current.diet;
  if (patch.allergens !== undefined) next.allergens = normalizeAllergens(patch.allergens);
  database.prepare(
    `UPDATE users SET name = ?, address = ?, city = ?, lat = ?, lng = ?, diet = ?, allergens = ?, budget = ?
     WHERE id = ?`,
  ).run(
    next.name ?? null, next.address ?? '', next.city, next.lat, next.lng,
    next.diet, JSON.stringify(next.allergens ?? []), next.budget, userId,
  );
  return getUserById(userId);
}
