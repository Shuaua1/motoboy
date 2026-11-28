const http = require('node:http');
const path = require('node:path');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');

const { db, getSettings } = require('./db');
const { haversineKm, calculateDeliveryPricing } = require('./geo');
const {
  clearOfferTimer,
  findNearestAvailableCourier,
  getDeliveryWithRelations,
  emitDeliveryUpdate,
  dispatchNextCourier,
} = require('./matching');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

// --- Settings ---
app.get('/api/settings', (_req, res) => {
  res.json(getSettings());
});

app.put('/api/settings', (req, res) => {
  const { baseFee, perKmRate, offerTimeoutSec, searchRadiusKm } = req.body;
  const upsert = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
  if (baseFee != null && Number(baseFee) >= 0) upsert.run('base_fee', String(Number(baseFee).toFixed(2)));
  if (perKmRate != null && Number(perKmRate) >= 0) upsert.run('per_km_rate', String(Number(perKmRate).toFixed(2)));
  if (offerTimeoutSec != null && Number(offerTimeoutSec) >= 5) upsert.run('offer_timeout_sec', String(parseInt(offerTimeoutSec, 10)));
  if (searchRadiusKm != null && Number(searchRadiusKm) >= 1) upsert.run('search_radius_km', String(Number(searchRadiusKm)));

  const updated = getSettings();
  io.emit('settings:updated', updated);
  res.json(updated);
});

// --- Establishments ---
app.get('/api/establishments', (_req, res) => {
  const rows = db
    .prepare('SELECT id, name, email, address, lat, lng, created_at FROM establishments ORDER BY id ASC')
    .all();
  res.json(rows);
});

app.post('/api/establishments/login', (req, res) => {
  const { email, password } = req.body;
  const est = db
    .prepare('SELECT id, name, email, address, lat, lng FROM establishments WHERE email = ? AND password = ?')
    .get(email, password);
  if (!est) {
    return res.status(401).json({ error: 'E-mail ou senha inválidos.' });
  }
  res.json(est);
});

app.post('/api/establishments', (req, res) => {
  const { name, email, password, address, lat, lng } = req.body;
  if (!name || !email || !password || !address || lat == null || lng == null) {
    return res.status(400).json({ error: 'Preencha todos os campos obrigatórios.' });
  }
  try {
    const info = db
      .prepare(
        'INSERT INTO establishments (name, email, password, address, lat, lng, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(name, email, password, address, Number(lat), Number(lng), new Date().toISOString());
    const created = db
      .prepare('SELECT id, name, email, address, lat, lng, created_at FROM establishments WHERE id = ?')
      .get(info.lastInsertRowid);
    io.to('admin').emit('establishment:created', created);
    res.status(201).json(created);
  } catch (err) {
    res.status(409).json({ error: 'E-mail já cadastrado.' });
  }
});

// --- Couriers ---
app.get('/api/couriers', (_req, res) => {
  const rows = db.prepare('SELECT * FROM couriers ORDER BY id ASC').all();
  res.json(rows);
});

app.post('/api/couriers', (req, res) => {
  const { name, phone, plate, lat, lng } = req.body;
  if (!name || !phone || !plate) {
    return res.status(400).json({ error: 'Nome, telefone e placa são obrigatórios.' });
  }
  const info = db
    .prepare(
      'INSERT INTO couriers (name, phone, plate, status, lat, lng, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .run(
      name,
      phone,
      plate,
      'ONLINE',
      lat != null ? Number(lat) : -29.6064,
      lng != null ? Number(lng) : -52.1922,
      new Date().toISOString()
    );
  const courier = db.prepare('SELECT * FROM couriers WHERE id = ?').get(info.lastInsertRowid);
  io.emit('courier:updated', courier);
  res.status(201).json(courier);
});

app.patch('/api/couriers/:id/status', (req, res) => {
  const courierId = Number(req.params.id);
  const { status, lat, lng } = req.body;
  const allowed = ['ONLINE', 'OFFLINE', 'BUSY'];
  if (!allowed.includes(status)) {
    return res.status(400).json({ error: 'Status inválido.' });
  }
  const existing = db.prepare('SELECT * FROM couriers WHERE id = ?').get(courierId);
  if (!existing) return res.status(404).json({ error: 'Motoboy não encontrado.' });

  const newLat = lat != null ? Number(lat) : existing.lat;
  const newLng = lng != null ? Number(lng) : existing.lng;
  db.prepare('UPDATE couriers SET status = ?, lat = ?, lng = ?, updated_at = ? WHERE id = ?').run(
    status,
    newLat,
    newLng,
    new Date().toISOString(),
    courierId
  );
  const updated = db.prepare('SELECT * FROM couriers WHERE id = ?').get(courierId);
  io.emit('courier:updated', updated);
  res.json(updated);
});

app.patch('/api/couriers/:id/location', (req, res) => {
  const courierId = Number(req.params.id);
  const { lat, lng } = req.body;
  if (lat == null || lng == null) {
    return res.status(400).json({ error: 'Latitude e longitude são obrigatórias.' });
  }
  db.prepare('UPDATE couriers SET lat = ?, lng = ?, updated_at = ? WHERE id = ?').run(
    Number(lat),
    Number(lng),
    new Date().toISOString(),
    courierId
  );
  const updated = db.prepare('SELECT * FROM couriers WHERE id = ?').get(courierId);
  if (!updated) return res.status(404).json({ error: 'Motoboy não encontrado.' });

  io.emit('courier:location', updated);
  res.json(updated);
});

// --- Pricing Estimate ---
app.post('/api/deliveries/estimate', (req, res) => {
  const { pickupLat, pickupLng, dropoffLat, dropoffLng } = req.body;
  if (pickupLat == null || pickupLng == null || dropoffLat == null || dropoffLng == null) {
    return res.status(400).json({ error: 'Coordenadas de retirada e entrega são obrigatórias.' });
  }
  const settings = getSettings();
  const match = findNearestAvailableCourier(
    Number(pickupLat),
    Number(pickupLng),
    [],
    settings.searchRadiusKm
  );
  const pricing = calculateDeliveryPricing({
    courierLat: match ? match.courier.lat : null,
    courierLng: match ? match.courier.lng : null,
    pickupLat: Number(pickupLat),
    pickupLng: Number(pickupLng),
    dropoffLat: Number(dropoffLat),
    dropoffLng: Number(dropoffLng),
    baseFee: settings.baseFee,
    perKmRate: settings.perKmRate,
  });

  res.json({
    ...pricing,
    nearestCourier: match
      ? { id: match.courier.id, name: match.courier.name, distanceKm: Number(match.distanceKm.toFixed(2)) }
      : null,
  });
});

// --- Deliveries ---
app.get('/api/deliveries', (req, res) => {
  const { establishmentId, courierId } = req.query;
  let query = `
    SELECT d.*,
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
  `;
  const params = [];
  if (establishmentId) {
    query += ' WHERE d.establishment_id = ?';
    params.push(Number(establishmentId));
  } else if (courierId) {
    query += ' WHERE (d.courier_id = ? OR (d.status = "SEARCHING" AND d.offered_courier_id = ?))';
    params.push(Number(courierId), Number(courierId));
  }
  query += ' ORDER BY d.id DESC LIMIT 100';
  const rows = db.prepare(query).all(...params);
  res.json(rows);
});

app.post('/api/deliveries', (req, res) => {
  const {
    establishmentId,
    itemDescription,
    pickupAddress,
    pickupLat,
    pickupLng,
    dropoffAddress,
    dropoffLat,
    dropoffLng,
  } = req.body;

  if (
    !establishmentId ||
    !itemDescription ||
    !pickupAddress ||
    pickupLat == null ||
    pickupLng == null ||
    !dropoffAddress ||
    dropoffLat == null ||
    dropoffLng == null
  ) {
    return res.status(400).json({ error: 'Dados incompletos para solicitar entrega.' });
  }

  const settings = getSettings();
  const pricing = calculateDeliveryPricing({
    courierLat: null,
    courierLng: null,
    pickupLat: Number(pickupLat),
    pickupLng: Number(pickupLng),
    dropoffLat: Number(dropoffLat),
    dropoffLng: Number(dropoffLng),
    baseFee: settings.baseFee,
    perKmRate: settings.perKmRate,
  });

  const info = db
    .prepare(
      `INSERT INTO deliveries (
        establishment_id, item_description, pickup_address, pickup_lat, pickup_lng,
        dropoff_address, dropoff_lat, dropoff_lng,
        distance_to_pickup_km, delivery_distance_km, total_distance_km,
        base_fee, per_km_rate, total_price, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SEARCHING', ?)`
    )
    .run(
      Number(establishmentId),
      itemDescription,
      pickupAddress,
      Number(pickupLat),
      Number(pickupLng),
      dropoffAddress,
      Number(dropoffLat),
      Number(dropoffLng),
      pricing.distanceToPickupKm,
      pricing.deliveryDistanceKm,
      pricing.totalDistanceKm,
      settings.baseFee,
      settings.perKmRate,
      pricing.totalPrice,
      new Date().toISOString()
    );

  const deliveryId = Number(info.lastInsertRowid);
  dispatchNextCourier(deliveryId, io);
  const created = getDeliveryWithRelations(deliveryId);
  res.status(201).json(created);
});

app.post('/api/deliveries/:id/accept', (req, res) => {
  const deliveryId = Number(req.params.id);
  const { courierId } = req.body;
  const delivery = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(deliveryId);

  if (!delivery) return res.status(404).json({ error: 'Entrega não encontrada.' });
  if (delivery.status !== 'SEARCHING' || delivery.offered_courier_id !== Number(courierId)) {
    return res.status(409).json({ error: 'Oferta não está mais disponível para este motoboy.' });
  }

  clearOfferTimer(deliveryId);
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE deliveries
     SET courier_id = ?, offered_courier_id = NULL, offer_expires_at = NULL,
         status = 'ACCEPTED', accepted_at = ?
     WHERE id = ?`
  ).run(Number(courierId), now, deliveryId);

  db.prepare(`UPDATE couriers SET status = 'BUSY', updated_at = ? WHERE id = ?`).run(
    now,
    Number(courierId)
  );
  const updatedCourier = db.prepare('SELECT * FROM couriers WHERE id = ?').get(Number(courierId));
  io.emit('courier:updated', updatedCourier);

  const updatedDelivery = getDeliveryWithRelations(deliveryId);
  emitDeliveryUpdate(io, updatedDelivery);
  res.json(updatedDelivery);
});

app.post('/api/deliveries/:id/reject', (req, res) => {
  const deliveryId = Number(req.params.id);
  const { courierId } = req.body;
  const delivery = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(deliveryId);

  if (!delivery || delivery.status !== 'SEARCHING' || delivery.offered_courier_id !== Number(courierId)) {
    return res.status(409).json({ error: 'Oferta inválida ou já expirada.' });
  }

  clearOfferTimer(deliveryId);
  let rejected = [];
  try {
    rejected = JSON.parse(delivery.rejected_courier_ids || '[]');
  } catch {
    rejected = [];
  }
  if (!rejected.includes(Number(courierId))) rejected.push(Number(courierId));

  db.prepare(
    `UPDATE deliveries SET rejected_courier_ids = ?, offered_courier_id = NULL WHERE id = ?`
  ).run(JSON.stringify(rejected), deliveryId);

  dispatchNextCourier(deliveryId, io);
  res.json({ ok: true });
});

app.post('/api/deliveries/:id/retry', (req, res) => {
  const deliveryId = Number(req.params.id);
  const delivery = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(deliveryId);
  if (!delivery) return res.status(404).json({ error: 'Entrega não encontrada.' });

  db.prepare(
    `UPDATE deliveries SET status = 'SEARCHING', rejected_courier_ids = '[]', offered_courier_id = NULL WHERE id = ?`
  ).run(deliveryId);

  dispatchNextCourier(deliveryId, io);
  res.json(getDeliveryWithRelations(deliveryId));
});

app.post('/api/deliveries/:id/assign', (req, res) => {
  const deliveryId = Number(req.params.id);
  const { courierId } = req.body;
  const delivery = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(deliveryId);
  const courier = db.prepare('SELECT * FROM couriers WHERE id = ?').get(Number(courierId));
  if (!delivery || !courier) return res.status(404).json({ error: 'Entrega ou motoboy não encontrado.' });

  clearOfferTimer(deliveryId);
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

  const now = new Date().toISOString();
  db.prepare(
    `UPDATE deliveries
     SET courier_id = ?, offered_courier_id = NULL, offer_expires_at = NULL,
         status = 'ACCEPTED', accepted_at = ?,
         distance_to_pickup_km = ?, delivery_distance_km = ?, total_distance_km = ?, total_price = ?
     WHERE id = ?`
  ).run(
    courier.id,
    now,
    pricing.distanceToPickupKm,
    pricing.deliveryDistanceKm,
    pricing.totalDistanceKm,
    pricing.totalPrice,
    deliveryId
  );

  db.prepare(`UPDATE couriers SET status = 'BUSY', updated_at = ? WHERE id = ?`).run(now, courier.id);
  io.emit('courier:updated', db.prepare('SELECT * FROM couriers WHERE id = ?').get(courier.id));

  const updated = getDeliveryWithRelations(deliveryId);
  emitDeliveryUpdate(io, updated);
  res.json(updated);
});

app.patch('/api/deliveries/:id/status', (req, res) => {
  const deliveryId = Number(req.params.id);
  const { status, lat, lng } = req.body;
  const allowed = ['PICKED_UP', 'DELIVERED', 'CANCELLED'];
  if (!allowed.includes(status)) {
    return res.status(400).json({ error: 'Status inválido.' });
  }

  const delivery = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(deliveryId);
  if (!delivery) return res.status(404).json({ error: 'Entrega não encontrada.' });

  // 30-meter geofence validation for PICKED_UP and DELIVERED
  if (status === 'PICKED_UP' || status === 'DELIVERED') {
    const courier = delivery.courier_id
      ? db.prepare('SELECT lat, lng FROM couriers WHERE id = ?').get(delivery.courier_id)
      : null;
    const cLat = lat != null ? Number(lat) : courier?.lat;
    const cLng = lng != null ? Number(lng) : courier?.lng;
    const targetLat = status === 'PICKED_UP' ? delivery.pickup_lat : delivery.dropoff_lat;
    const targetLng = status === 'PICKED_UP' ? delivery.pickup_lng : delivery.dropoff_lng;
    const distMeters = Math.round(haversineKm(cLat, cLng, targetLat, targetLng) * 1000);

    if (!Number.isFinite(distMeters) || distMeters > 30) {
      return res.status(403).json({
        error:
          status === 'PICKED_UP'
            ? `Aproxime-se do local de retirada (distância atual: ${distMeters}m, máximo permitido: 30m).`
            : `Aproxime-se do local de entrega (distância atual: ${distMeters}m, máximo permitido: 30m).`,
        distanceMeters: distMeters,
      });
    }
  }

  clearOfferTimer(deliveryId);
  const now = new Date().toISOString();

  if (status === 'PICKED_UP') {
    db.prepare(`UPDATE deliveries SET status = 'PICKED_UP', picked_up_at = ? WHERE id = ?`).run(now, deliveryId);
  } else if (status === 'DELIVERED') {
    db.prepare(`UPDATE deliveries SET status = 'DELIVERED', delivered_at = ? WHERE id = ?`).run(now, deliveryId);
    if (delivery.courier_id) {
      db.prepare(`UPDATE couriers SET status = 'ONLINE', updated_at = ? WHERE id = ?`).run(now, delivery.courier_id);
      io.emit('courier:updated', db.prepare('SELECT * FROM couriers WHERE id = ?').get(delivery.courier_id));
    }
  } else if (status === 'CANCELLED') {
    db.prepare(`UPDATE deliveries SET status = 'CANCELLED', offered_courier_id = NULL WHERE id = ?`).run(deliveryId);
    if (delivery.courier_id) {
      db.prepare(`UPDATE couriers SET status = 'ONLINE', updated_at = ? WHERE id = ?`).run(now, delivery.courier_id);
      io.emit('courier:updated', db.prepare('SELECT * FROM couriers WHERE id = ?').get(delivery.courier_id));
    }
  }

  const updated = getDeliveryWithRelations(deliveryId);
  emitDeliveryUpdate(io, updated);
  res.json(updated);
});

// --- Socket.IO ---
io.on('connection', (socket) => {
  socket.on('join', ({ role, id }) => {
    if (role === 'admin') {
      socket.join('admin');
    } else if (role === 'establishment' && id) {
      socket.join(`establishment:${id}`);
    } else if (role === 'courier' && id) {
      socket.join(`courier:${id}`);
    }
  });

  socket.on('courier:location', ({ courierId, lat, lng }) => {
    if (!courierId || lat == null || lng == null) return;
    db.prepare('UPDATE couriers SET lat = ?, lng = ?, updated_at = ? WHERE id = ?').run(
      Number(lat),
      Number(lng),
      new Date().toISOString(),
      Number(courierId)
    );
    const updated = db.prepare('SELECT * FROM couriers WHERE id = ?').get(Number(courierId));
    if (updated) io.emit('courier:location', updated);
  });
});

// Clean routes for pages
app.get('/admin', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'admin.html')));
app.get('/estabelecimento', (_req, res) =>
  res.sendFile(path.join(__dirname, '..', 'public', 'estabelecimento.html'))
);
app.get('/motoboy', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'motoboy.html')));

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Foca Entregas server running at http://localhost:${PORT}`);
});
