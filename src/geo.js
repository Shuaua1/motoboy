const EARTH_RADIUS_KM = 6371;

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  if (
    lat1 == null ||
    lng1 == null ||
    lat2 == null ||
    lng2 == null ||
    Number.isNaN(lat1) ||
    Number.isNaN(lng1) ||
    Number.isNaN(lat2) ||
    Number.isNaN(lng2)
  ) {
    return Infinity;
  }

  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

function calculateDeliveryPricing({
  courierLat,
  courierLng,
  pickupLat,
  pickupLng,
  dropoffLat,
  dropoffLng,
  baseFee,
  perKmRate,
}) {
  const hasCourier = courierLat != null && courierLng != null;
  const distanceToPickupKm = hasCourier
    ? Number(haversineKm(courierLat, courierLng, pickupLat, pickupLng).toFixed(2))
    : 0;
  const deliveryDistanceKm = Number(
    haversineKm(pickupLat, pickupLng, dropoffLat, dropoffLng).toFixed(2)
  );
  const totalDistanceKm = Number((distanceToPickupKm + deliveryDistanceKm).toFixed(2));
  const rawPrice = baseFee + totalDistanceKm * perKmRate;
  const totalPrice = Number(Math.max(baseFee, rawPrice).toFixed(2));

  return {
    distanceToPickupKm,
    deliveryDistanceKm,
    totalDistanceKm,
    baseFee,
    perKmRate,
    totalPrice,
  };
}

module.exports = { haversineKm, calculateDeliveryPricing };
