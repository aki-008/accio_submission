import { AVG_SPEED_KMH, MIN_TRAVEL_MINUTES } from './config.js';

const EARTH_RADIUS_KM = 6371;
const toRad = (deg: number): number => (deg * Math.PI) / 180;

export interface LatLng { lat: number; lng: number }

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  if (![lat1, lng1, lat2, lng2].every((v) => Number.isFinite(Number(v)))) return 0;
  const dLat = toRad(Number(lat2) - Number(lat1));
  const dLng = toRad(Number(lng2) - Number(lng1));
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(Number(lat1))) * Math.cos(toRad(Number(lat2))) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(a));
}

/** Distance-based travel time at a fixed urban speed, with a 5 minute floor. */
export function travelMinutes(from: LatLng, to: LatLng): { distance_km: number; travel_minutes: number } {
  const distanceKm = haversineKm(from.lat, from.lng, to.lat, to.lng);
  const raw = (distanceKm / AVG_SPEED_KMH) * 60;
  return {
    distance_km: Math.round(distanceKm * 100) / 100,
    travel_minutes: Math.max(MIN_TRAVEL_MINUTES, Math.ceil(raw)),
  };
}

/** Delivery ETA = prep minutes + travel minutes. */
export function deliveryEta(
  prepMinutes: number,
  restaurant: LatLng,
  user: LatLng,
): { distance_km: number; travel_minutes: number; prep_minutes: number; delivery_eta_minutes: number } {
  const travel = travelMinutes(user, restaurant);
  const prep = Math.max(0, Math.round(Number(prepMinutes) || 0));
  return {
    distance_km: travel.distance_km,
    travel_minutes: travel.travel_minutes,
    prep_minutes: prep,
    delivery_eta_minutes: prep + travel.travel_minutes,
  };
}
