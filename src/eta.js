import { AVG_SPEED_KMH, MIN_TRAVEL_MINUTES } from './config.js';

const EARTH_RADIUS_KM = 6371;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

export function haversineKm(lat1, lng1, lat2, lng2) {
  if (![lat1, lng1, lat2, lng2].every((v) => Number.isFinite(Number(v)))) return 0;
  const dLat = toRad(Number(lat2) - Number(lat1));
  const dLng = toRad(Number(lng2) - Number(lng1));
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(Number(lat1))) * Math.cos(toRad(Number(lat2))) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(a));
}

/** Distance-based travel time at a fixed urban speed, with a 5 minute floor. */
export function travelMinutes(from, to) {
  const distanceKm = haversineKm(from.lat, from.lng, to.lat, to.lng);
  const raw = (distanceKm / AVG_SPEED_KMH) * 60;
  return {
    distance_km: Math.round(distanceKm * 100) / 100,
    travel_minutes: Math.max(MIN_TRAVEL_MINUTES, Math.ceil(raw)),
  };
}

/** Delivery ETA = prep minutes + travel minutes. */
export function deliveryEta(prepMinutes, restaurant, user) {
  const travel = travelMinutes(
    { lat: user.lat, lng: user.lng },
    { lat: restaurant.lat, lng: restaurant.lng },
  );
  const prep = Math.max(0, Math.round(Number(prepMinutes) || 0));
  return {
    distance_km: travel.distance_km,
    travel_minutes: travel.travel_minutes,
    prep_minutes: prep,
    delivery_eta_minutes: prep + travel.travel_minutes,
  };
}
