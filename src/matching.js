const { db, getSettings } = require('./db');
const { haversineKm, calculateDeliveryPricing } = require('./geo');

const activeTimers = new Map();

function clearOfferTimer(deliveryId) {
  const timer = activeTimers.get(deliveryId);
  if (timer) {
    clearTimeout(timer);
    activeTimers.delete(deliveryId);
  }
}

function getLockedCourierIds(excludeDeliveryId = null) {
  const nowIso = new Date().toISOString();
  const rows = db
    .prepare(
      `SELECT id, offered_courier_id FROM deliveries
       WHERE status = 'SEARCHING' AND offered_courier_id IS NOT NULL AND offer_expires_at > ?`
    )
    .all(nowIso);

  const locked = new Set();
  for (const row of rows) {
    if (row.id !== excludeDeliveryId) {
      locked.add(row.offered_courier_id);
    }
  }
  return locked;
}

function findNearestAvailableCourier(pickupLat, pickupLng, excludedIds = [], maxRadiusKm = 20, deliveryId = null) {
  const locked = getLockedCourierIds(deliveryId);
  const excluded = new Set(excludedIds);

  const couriers = db
    .prepare(
      `SELECT * FROM couriers WHERE status = 'ONLINE' AND lat IS NOT NULL AND lng IS NOT NULL`
    )
    .all();

  const candidates = [];
  for (const courier of couriers) {
    if (excluded.has(courier.id) || locked.has(courier.id)) continue;
    const distanceKm = haversineKm(courier.lat, courier.lng, pickupLat, pickupLng);
    if (distanceKm <= maxRadiusKm) {
      candidates.push({ courier, distanceKm });
    }
  }

  candidates.sort((a, b) => a.distanceKm - b.distanceKm);
  return candidates[0] || null;
}

function getDeliveryWithRelations(deliveryId) {
  return db
    .prepare(
      `SELECT d.*,
              e.name AS establishment_name,
              e.address AS establishment_address,
              c.name AS courier_name,
              c.phone AS courier_phone,
              c.plate AS courier_plate,
              c.lat AS courier_lat,
              c.lng AS courier_lng
       FROM deliveries d
       JOIN establishments e ON e.id = d.establishment_id
       LEFT JOIN couriers c ON c.id = d.courier_id
       WHERE d.id = ?`
    )
    .get(deliveryId);
}

function emitDeliveryUpdate(io, delivery) {
  if (!io || !delivery) return;
  io.to('admin').emit('delivery:updated', delivery);
  io.to(`establishment:${delivery.establishment_id}`).emit('delivery:updated', delivery);
  if (delivery.courier_id) {
    io.to(`courier:${delivery.courier_id}`).emit('delivery:updated', delivery);
  }
}

function dispatchNextCourier(deliveryId, io) {
  clearOfferTimer(deliveryId);
  const delivery = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(deliveryId);
  if (!delivery || delivery.status !== 'SEARCHING') return;

  const settings = getSettings();
  let rejectedIds = [];
  try {
    rejectedIds = JSON.parse(delivery.rejected_courier_ids || '[]');
  } catch {
    rejectedIds = [];
  }

  const match = findNearestAvailableCourier(
    delivery.pickup_lat,
    delivery.pickup_lng,
    rejectedIds,
    settings.searchRadiusKm,
    delivery.id
  );

  if (!match) {
    db.prepare(
      `UPDATE deliveries
       SET offered_courier_id = NULL, offer_expires_at = NULL, status = 'NO_COURIER_AVAILABLE'
       WHERE id = ?`
    ).run(delivery.id);
    emitDeliveryUpdate(io, getDeliveryWithRelations(delivery.id));
    return;
  }

  const { courier } = match;
  const pricing = calculateDeliveryPricing({
    courierLat: courier.lat,
    courierLng: courier.lng,
    pickupLat: delivery.pickup_lat,
    pickupLng: delivery.pickup_lng,
    dropoffLat: delivery.dropoff_lat,
    dropoffLng: delivery.dropoff_lng,
    baseFee: delivery.base_fee,
    perKmRate: delivery.per_km_rate,
  });

  const expiresAt = new Date(Date.now() + settings.offerTimeoutSec * 1000).toISOString();
  db.prepare(
    `UPDATE deliveries
     SET offered_courier_id = ?,
         offer_expires_at = ?,
         distance_to_pickup_km = ?,
         delivery_distance_km = ?,
         total_distance_km = ?,
         total_price = ?
     WHERE id = ?`
  ).run(
    courier.id,
    expiresAt,
    pricing.distanceToPickupKm,
    pricing.deliveryDistanceKm,
    pricing.totalDistanceKm,
    pricing.totalPrice,
    delivery.id
  );

  const enriched = getDeliveryWithRelations(delivery.id);
  emitDeliveryUpdate(io, enriched);
  if (io) {
    io.to(`courier:${courier.id}`).emit('delivery:offer', {
      delivery: enriched,
      timeoutSec: settings.offerTimeoutSec,
      expiresAt,
    });
  }

  const timer = setTimeout(() => {
    const current = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(delivery.id);
    if (!current || current.status !== 'SEARCHING' || current.offered_courier_id !== courier.id) {
      return;
    }
    let currentRejected = [];
    try {
      currentRejected = JSON.parse(current.rejected_courier_ids || '[]');
    } catch {
      currentRejected = [];
    }
    if (!currentRejected.includes(courier.id)) {
      currentRejected.push(courier.id);
    }
    db.prepare(
      `UPDATE deliveries SET rejected_courier_ids = ?, offered_courier_id = NULL WHERE id = ?`
    ).run(JSON.stringify(currentRejected), delivery.id);
    if (io) {
      io.to(`courier:${courier.id}`).emit('delivery:offer_expired', { deliveryId: delivery.id });
    }
    dispatchNextCourier(delivery.id, io);
  }, settings.offerTimeoutSec * 1000);

  activeTimers.set(delivery.id, timer);
}

module.exports = {
  clearOfferTimer,
  findNearestAvailableCourier,
  getDeliveryWithRelations,
  emitDeliveryUpdate,
  dispatchNextCourier,
};
