const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const dataDir = path.join(__dirname, '..', 'data');
fs.mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(path.join(dataDir, 'motoboy.db'));
db.exec('PRAGMA journal_mode = WAL;');

db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS couriers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    plate TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'OFFLINE',
    lat REAL,
    lng REAL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS establishments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    address TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    establishment_id INTEGER NOT NULL,
    courier_id INTEGER,
    item_description TEXT NOT NULL,
    pickup_address TEXT NOT NULL,
    pickup_lat REAL NOT NULL,
    pickup_lng REAL NOT NULL,
    dropoff_address TEXT NOT NULL,
    dropoff_lat REAL NOT NULL,
    dropoff_lng REAL NOT NULL,
    distance_to_pickup_km REAL DEFAULT 0,
    delivery_distance_km REAL DEFAULT 0,
    total_distance_km REAL DEFAULT 0,
    base_fee REAL NOT NULL,
    per_km_rate REAL NOT NULL,
    total_price REAL NOT NULL,
    status TEXT NOT NULL DEFAULT 'SEARCHING',
    offered_courier_id INTEGER,
    rejected_courier_ids TEXT DEFAULT '[]',
    offer_expires_at TEXT,
    created_at TEXT NOT NULL,
    accepted_at TEXT,
    picked_up_at TEXT,
    delivered_at TEXT,
    FOREIGN KEY (establishment_id) REFERENCES establishments(id),
    FOREIGN KEY (courier_id) REFERENCES couriers(id)
  );
`);

function seedDefaults() {
  const now = new Date().toISOString();
  const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  insertSetting.run('base_fee', '7.00');
  insertSetting.run('per_km_rate', '1.50');
  insertSetting.run('offer_timeout_sec', '20');
  insertSetting.run('search_radius_km', '20');

  const courierCount = db.prepare('SELECT COUNT(*) AS count FROM couriers').get().count;
  if (courierCount === 0) {
    const insertCourier = db.prepare(
      'INSERT INTO couriers (name, phone, plate, status, lat, lng, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    insertCourier.run('Carlos Silva', '(51) 99123-4567', 'FOC-1A23', 'ONLINE', -29.6064, -52.1922, now);
    insertCourier.run('Mariana Costa', '(51) 98234-5678', 'FOC-4B56', 'ONLINE', -29.6112, -52.1865, now);
    insertCourier.run('Rafael Oliveira', '(51) 97345-6789', 'FOC-7C89', 'ONLINE', -29.6018, -52.1975, now);
    insertCourier.run('Lucas Mendes', '(51) 96456-7890', 'FOC-9D12', 'OFFLINE', -29.6140, -52.1945, now);
  }

  const estCount = db.prepare('SELECT COUNT(*) AS count FROM establishments').get().count;
  if (estCount === 0) {
    const insertEst = db.prepare(
      'INSERT INTO establishments (name, email, password, address, lat, lng, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    insertEst.run(
      'Pizzaria Bella Massa',
      'pizzaria@demo.com',
      '123456',
      'Rua Osvaldo Aranha, 1200 - Centro, Venâncio Aires - RS',
      -29.6072,
      -52.1918,
      now
    );
    insertEst.run(
      'Farmácia Central 24h',
      'farmacia@demo.com',
      '123456',
      'Av. Ruperti Filho, 450 - Centro, Venâncio Aires - RS',
      -29.6048,
      -52.1935,
      now
    );
  }
}

seedDefaults();

function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const map = {};
  for (const row of rows) {
    map[row.key] = row.value;
  }
  return {
    baseFee: parseFloat(map.base_fee || '7.00'),
    perKmRate: parseFloat(map.per_km_rate || '1.50'),
    offerTimeoutSec: parseInt(map.offer_timeout_sec || '20', 10),
    searchRadiusKm: parseFloat(map.search_radius_km || '20'),
  };
}

module.exports = { db, getSettings };
