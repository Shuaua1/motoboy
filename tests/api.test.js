const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

const PORT = 3199;
const BASE_URL = `http://localhost:${PORT}`;

async function waitForServer(retries = 20) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(`${BASE_URL}/api/settings`);
      if (res.ok) return;
    } catch {
      // wait
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Server did not start in time');
}

async function runTests() {
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: 'pipe',
  });

  try {
    await waitForServer();

    // 1. Settings check
    const settings = await (await fetch(`${BASE_URL}/api/settings`)).json();
    assert.equal(settings.baseFee, 7);
    assert.equal(settings.perKmRate, 1.5);
    console.log('✓ Settings verified (R$ 7,00 base + R$ 1,50/km)');

    // 2. Establishment login
    const loginRes = await fetch(`${BASE_URL}/api/establishments/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'pizzaria@demo.com', password: '123456' }),
    });
    assert.equal(loginRes.status, 200);
    const est = await loginRes.json();
    assert.equal(est.name, 'Pizzaria Bella Massa');
    console.log('✓ Establishment login verified');

    // 3. Create delivery -> matches nearest online courier
    const createRes = await fetch(`${BASE_URL}/api/deliveries`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        establishmentId: est.id,
        itemDescription: 'Pizza Teste',
        pickupAddress: est.address,
        pickupLat: est.lat,
        pickupLng: est.lng,
        dropoffAddress: 'Av. Brigadeiro Luís Antônio, 2000',
        dropoffLat: -23.571,
        dropoffLng: -46.648,
      }),
    });
    assert.equal(createRes.status, 201);
    const delivery = await createRes.json();
    assert.equal(delivery.status, 'SEARCHING');
    assert.ok(delivery.offered_courier_id, 'Expected nearest courier to be offered');
    assert.ok(delivery.total_price >= 7, 'Expected price >= baseFee');
    const firstCourierId = delivery.offered_courier_id;
    console.log(`✓ Delivery #${delivery.id} created & matched to courier #${firstCourierId} (R$ ${delivery.total_price})`);

    // 4. Reject offer -> dispatches to next nearest courier
    const rejectRes = await fetch(`${BASE_URL}/api/deliveries/${delivery.id}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ courierId: firstCourierId }),
    });
    assert.equal(rejectRes.status, 200);

    const allDeliveries = await (await fetch(`${BASE_URL}/api/deliveries?establishmentId=${est.id}`)).json();
    const afterReject = allDeliveries.find((d) => d.id === delivery.id);
    assert.ok(afterReject.offered_courier_id && afterReject.offered_courier_id !== firstCourierId, 'Expected next courier');
    const secondCourierId = afterReject.offered_courier_id;
    console.log(`✓ Rejection cascaded to next nearest courier #${secondCourierId}`);

    // 5. Accept -> Geofence check -> Picked Up -> Geofence check -> Delivered
    const acceptRes = await fetch(`${BASE_URL}/api/deliveries/${delivery.id}/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ courierId: secondCourierId }),
    });
    assert.equal(acceptRes.status, 200);
    const accepted = await acceptRes.json();
    assert.equal(accepted.status, 'ACCEPTED');

    // Should reject PICKED_UP when far (> 30m)
    const farPickRes = await fetch(`${BASE_URL}/api/deliveries/${delivery.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'PICKED_UP', lat: -29.62, lng: -52.21 }),
    });
    assert.equal(farPickRes.status, 403);

    // Should allow PICKED_UP within 30m of pickup
    const pickedRes = await fetch(`${BASE_URL}/api/deliveries/${delivery.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'PICKED_UP', lat: est.lat, lng: est.lng }),
    });
    assert.equal((await pickedRes.json()).status, 'PICKED_UP');

    // Should reject DELIVERED when far (> 30m)
    const farDeliverRes = await fetch(`${BASE_URL}/api/deliveries/${delivery.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'DELIVERED', lat: est.lat, lng: est.lng }),
    });
    assert.equal(farDeliverRes.status, 403);

    // Should allow DELIVERED within 30m of dropoff
    const deliveredRes = await fetch(`${BASE_URL}/api/deliveries/${delivery.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'DELIVERED', lat: -23.571, lng: -46.648 }),
    });
    assert.equal((await deliveredRes.json()).status, 'DELIVERED');
    console.log('✓ Full delivery lifecycle with 30m geofence validation verified');
  } finally {
    proc.kill();
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
