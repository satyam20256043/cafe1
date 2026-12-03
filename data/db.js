// ─────────────────────────────────────────────────────────────────────────────
// db.js — SQLite Database Module for Zordic California
// Place this file in your project root (same folder as server.js)
// ─────────────────────────────────────────────────────────────────────────────
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

// This file already lives in the data/ directory — do NOT join another 'data'
// segment here. That bug used to make this module read/write a phantom
// data/data/cafe_hq.db that server.js and every route module never saw,
// while migrateFromJSON() silently failed to find businesses.json (wrong
// path) and left the `businesses` table empty, which then made every order
// insert fail its FOREIGN KEY constraint and crash the whole process.
const DATA_DIR = __dirname;
const DB_PATH  = path.join(DATA_DIR, 'cafe_hq.db');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ── Shared phone normalization ────────────────────────────────────────────────
// Canonical form used everywhere a phone number is stored or looked up: strip
// everything but digits, keep the last 10 (drops country codes like 91/+91).
function normalizePhone(phone) {
  if (!phone) return '';
  return String(phone).replace(/[^0-9]/g, '').slice(-10);
}

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// ── Schema ────────────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS businesses (
    id       TEXT PRIMARY KEY,
    name     TEXT NOT NULL,
    location TEXT,
    timings  TEXT,
    contact  TEXT,
    map      TEXT,
    wifi     TEXT,
    review   TEXT,
    status   TEXT DEFAULT 'online',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS staff (
    id            TEXT PRIMARY KEY,
    business_id   TEXT NOT NULL,
    name          TEXT NOT NULL,
    username      TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role          TEXT DEFAULT 'owner',
    active        INTEGER DEFAULT 1,
    created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(business_id, username)
  );
  -- Add missing columns to existing DBs
  -- (SQLite ignores errors from ALTER TABLE in db.exec only via pragma)

  CREATE TABLE IF NOT EXISTS customers (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id  TEXT NOT NULL,
    phone        TEXT NOT NULL,
    name         TEXT,
    visits       INTEGER DEFAULT 0,
    last_intent  TEXT,
    loyalty_tier TEXT DEFAULT 'New',
    tags         TEXT DEFAULT '[]',
    notes        TEXT,
    total_spent  REAL DEFAULT 0,
    birthday     TEXT,
    last_seen    DATETIME,
    created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(business_id, phone)
  );

  CREATE TABLE IF NOT EXISTS menu_items (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id TEXT NOT NULL,
    name        TEXT NOT NULL,
    category    TEXT DEFAULT 'General',
    price       REAL NOT NULL,
    discount    INTEGER DEFAULT 0,
    description TEXT,
    available   INTEGER DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS reservations (
    id          TEXT PRIMARY KEY,
    business_id TEXT NOT NULL,
    name        TEXT,
    phone       TEXT,
    guests      INTEGER DEFAULT 1,
    datetime    TEXT,
    status      TEXT DEFAULT 'pending',
    notes       TEXT,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS feedback (
    id            TEXT PRIMARY KEY,
    business_id   TEXT NOT NULL,
    customer_name TEXT,
    phone         TEXT,
    rating        INTEGER DEFAULT 5,
    comment       TEXT,
    source        TEXT DEFAULT 'web',
    coupon_code   TEXT,
    reply         TEXT,
    created_at    DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS offers (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id       TEXT NOT NULL,
    phone             TEXT,
    customer_name     TEXT,
    requested_item    TEXT,
    status            TEXT DEFAULT 'pending',
    approved_discount INTEGER DEFAULT 0,
    created_at        DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS settings (
    business_id       TEXT PRIMARY KEY,
    auto_pilot_active INTEGER DEFAULT 0,
    gbp_linked        INTEGER DEFAULT 0,
    gbp_place_id      TEXT,
    loyalty_enabled   INTEGER DEFAULT 1,
    loyalty_ratio     INTEGER DEFAULT 10,
    points_per_visit  INTEGER DEFAULT 5
  );

  -- loyalty_points: see Phase 3 schema block below

  CREATE TABLE IF NOT EXISTS audit_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id TEXT,
    staff_id    TEXT,
    staff_name  TEXT,
    action      TEXT,
    details     TEXT,
    ip          TEXT,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS backups (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    filename   TEXT,
    size_kb    INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- Business Intelligence event log — append-only record of every meaningful
  -- action, so future AI features (churn, forecasting, personalization) have
  -- history to learn from instead of starting from zero.
  CREATE TABLE IF NOT EXISTS events (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id    TEXT NOT NULL,
    event_type     TEXT NOT NULL,
    customer_phone TEXT,
    actor          TEXT,
    metadata       TEXT,
    created_at     DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_events_biz_time  ON events(business_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_events_biz_type  ON events(business_id, event_type);
  CREATE INDEX IF NOT EXISTS idx_events_biz_phone ON events(business_id, customer_phone);

  -- Coupons — every offer/campaign issues one of these instead of a bare
  -- string discount code, so "campaign sent -> redeemed -> revenue" becomes
  -- provable attribution data instead of a guess.
  CREATE TABLE IF NOT EXISTS coupons (
    id               TEXT PRIMARY KEY,
    business_id      TEXT NOT NULL,
    code             TEXT NOT NULL,
    source_type      TEXT NOT NULL,   -- ai_campaign|offer_request|feedback5|review|winback|birthday|autopilot
    source_id        TEXT,
    customer_phone   TEXT,
    discount_type    TEXT NOT NULL,   -- percent|flat|free_item
    discount_value   REAL DEFAULT 0,
    status           TEXT DEFAULT 'issued',  -- issued|redeemed|expired
    issued_at        DATETIME DEFAULT CURRENT_TIMESTAMP,
    expires_at       DATETIME,
    redeemed_at      DATETIME,
    order_id         TEXT,
    redeemed_revenue REAL,
    UNIQUE(business_id, code)
  );
  CREATE INDEX IF NOT EXISTS idx_coupons_biz_status ON coupons(business_id, status);

  CREATE TABLE IF NOT EXISTS escalations (
    id                TEXT PRIMARY KEY,
    business_id       TEXT NOT NULL,
    customer_phone    TEXT,
    customer_name     TEXT,
    category          TEXT NOT NULL,   -- complaint_refund|large_booking|payment_dispute|unanswerable
    customer_message  TEXT,
    ai_suggestion     TEXT,
    status            TEXT DEFAULT 'pending',   -- pending|resolved
    created_at        DATETIME DEFAULT CURRENT_TIMESTAMP,
    resolved_at       DATETIME,
    resolved_by       TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_escalations_biz_status ON escalations(business_id, status);

  CREATE TABLE IF NOT EXISTS chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id TEXT NOT NULL, phone TEXT NOT NULL,
    customer_name TEXT, direction TEXT NOT NULL,   -- in|out
    message TEXT NOT NULL, channel TEXT DEFAULT 'whatsapp',  -- whatsapp|web|simulator
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_chat_biz ON chat_messages(business_id, phone, created_at);

  -- Re-engagement nudges (user decision 2026-07-30): tracks a conversation
  -- that's gone quiet after OUR side sent the last message. anchor_at is the
  -- created_at of whichever outbound message is currently "waiting" for a
  -- reply — it gets moved forward each time we send a nudge, so the same
  -- table drives both the soft check-in and the follow-up offer without
  -- needing separate timers. A row is only ever meaningful while the most
  -- recent chat_messages row for that phone is still outbound; once the
  -- customer replies, the sweep just stops matching it (self-clearing).
  CREATE TABLE IF NOT EXISTS reengagement_state (
    business_id TEXT NOT NULL, phone TEXT NOT NULL,
    anchor_at   DATETIME NOT NULL,
    stage       TEXT NOT NULL DEFAULT 'pending',  -- pending|checkin_sent|offer_sent
    updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (business_id, phone)
  );

  -- Last known original WhatsApp id (e.g. "<digits>@lid" or "<digits>@c.us") a
  -- QR-linked customer messaged in from. Some WhatsApp accounts are only
  -- reachable via this exact id, not a phone-number-reconstructed one ("No LID
  -- for user" from a hand-built "<phone>@c.us") — every feature that INITIATES
  -- a message (re-engagement, campaigns, trial reminders, offers) needs this to
  -- reach those customers at all; replying within a live conversation already
  -- works without it since that uses the inbound message's own id directly.
  CREATE TABLE IF NOT EXISTS wa_contact_ids (
    business_id TEXT NOT NULL, phone TEXT NOT NULL,
    wa_id       TEXT NOT NULL,
    updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (business_id, phone)
  );

  -- Sales pipeline (prospects who haven't signed up yet — no business_id, admin-only)
  CREATE TABLE IF NOT EXISTS crm_leads (
    id TEXT PRIMARY KEY,
    cafe_name TEXT NOT NULL,
    phone TEXT,
    owner_name TEXT,
    location TEXT,
    status TEXT DEFAULT 'Prospect',
    follow_up_date TEXT,            -- YYYY-MM-DD, nullable
    notes TEXT,
    assigned_to TEXT,                -- staff id of the sales rep who owns this lead, NULL = operator's own pipeline
    linked_business_id TEXT,         -- set once, on first successful link-business call — stops reuse
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_crm_leads_status ON crm_leads(status);
  CREATE TABLE IF NOT EXISTS crm_lead_statuses (
    label TEXT PRIMARY KEY,
    color TEXT NOT NULL,           -- hex, e.g. #C9A84C
    is_default INTEGER DEFAULT 0,
    sort_order INTEGER DEFAULT 100
  );
  -- One immutable row per payment received. commission_rate/commission_amount/
  -- is_first_payment are frozen at write time from that moment's rate — never
  -- recomputed from current plan prices or the rep's current rate, so past
  -- earnings can't silently change if pricing or a rep's book changes later.
  CREATE TABLE IF NOT EXISTS payments (
    id            TEXT PRIMARY KEY,
    business_id   TEXT NOT NULL,
    amount        REAL NOT NULL,          -- rupees actually received
    plan          TEXT,                   -- plan id at time of payment
    paid_at       DATETIME NOT NULL,      -- when money changed hands
    recorded_by   TEXT,                   -- staff id who logged it
    reference     TEXT,                   -- UPI ref / cheque no / note
    sales_rep_id  TEXT,                   -- frozen: who earns on this
    commission_rate REAL,                 -- frozen: 0.10 or 0.05
    commission_amount REAL,               -- frozen: amount * rate
    is_first_payment INTEGER DEFAULT 0,   -- frozen: drove the rate
    created_at    DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_payments_business ON payments(business_id);
  CREATE INDEX IF NOT EXISTS idx_payments_rep ON payments(sales_rep_id);
  -- Per-café daily counter for metered premium AI. Starter cafés get a limited
  -- number of Claude (Haiku) replies per day; growth/pro are unmetered.
  CREATE TABLE IF NOT EXISTS ai_daily_usage (
    business_id  TEXT NOT NULL,
    usage_date   TEXT NOT NULL,      -- YYYY-MM-DD (server-local)
    claude_count INTEGER DEFAULT 0,
    PRIMARY KEY (business_id, usage_date)
  );
`);


// Phase 3 tables created early so prepared statements below succeed (loyalty_points must exist before stmts.getLoyalty is prepared)
db.exec(`
  CREATE TABLE IF NOT EXISTS loyalty_points (
    id          TEXT PRIMARY KEY,
    business_id TEXT NOT NULL,
    phone       TEXT NOT NULL,
    customer_name TEXT,
    points      INTEGER DEFAULT 0,
    stamps      INTEGER DEFAULT 0,
    tier        TEXT DEFAULT 'New',
    birthday    TEXT,
    total_spent REAL DEFAULT 0,
    visits      INTEGER DEFAULT 0,
    last_visit  DATETIME,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(business_id, phone)
  );

  CREATE TABLE IF NOT EXISTS loyalty_transactions (
    id          TEXT PRIMARY KEY,
    business_id TEXT NOT NULL,
    phone       TEXT NOT NULL,
    type        TEXT NOT NULL,
    points      INTEGER DEFAULT 0,
    stamps      INTEGER DEFAULT 0,
    description TEXT,
    order_id    TEXT,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_loyalty_biz   ON loyalty_points(business_id);
  CREATE INDEX IF NOT EXISTS idx_loyalty_phone ON loyalty_points(business_id, phone);
  CREATE INDEX IF NOT EXISTS idx_loyalty_bday  ON loyalty_points(birthday);

  CREATE TABLE IF NOT EXISTS password_reset_otps (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    staff_id    TEXT NOT NULL,
    code        TEXT NOT NULL,
    expires_at  DATETIME NOT NULL,
    used        INTEGER DEFAULT 0,
    attempts    INTEGER DEFAULT 0,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_otp_staff ON password_reset_otps(staff_id, code);

  -- ── Google Business Profile tables (GB1) ──────────────────────────────────
  CREATE TABLE IF NOT EXISTS google_connections (
    business_id        TEXT PRIMARY KEY,
    status             TEXT NOT NULL DEFAULT 'pending_location',
    google_email       TEXT,
    account_name       TEXT,
    location_name      TEXT,
    location_title     TEXT,
    maps_uri           TEXT,
    access_token_enc   TEXT,
    refresh_token_enc  TEXT,
    token_expires_at   INTEGER,
    last_sync_at       TEXT,
    last_sync_error    TEXT,
    connected_at       TEXT,
    connected_by       TEXT,
    updated_at         TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS google_reviews (
    review_name     TEXT PRIMARY KEY,
    business_id     TEXT NOT NULL,
    reviewer_name   TEXT,
    reviewer_photo  TEXT,
    star_rating     INTEGER,
    comment         TEXT,
    create_time     TEXT,
    update_time     TEXT,
    reply_text      TEXT,
    reply_time      TEXT,
    sentiment       TEXT,
    topics          TEXT,
    ai_draft        TEXT,
    draft_status    TEXT DEFAULT 'none',
    publish_error   TEXT,
    replied_by      TEXT,
    synced_at       TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_greviews_biz_time   ON google_reviews(business_id, create_time);
  CREATE INDEX IF NOT EXISTS idx_greviews_biz_status ON google_reviews(business_id, draft_status);

  CREATE TABLE IF NOT EXISTS google_posts (
    id               TEXT PRIMARY KEY,
    business_id      TEXT NOT NULL,
    topic_type       TEXT NOT NULL DEFAULT 'STANDARD',
    summary          TEXT NOT NULL,
    cta_type         TEXT,
    cta_url          TEXT,
    title            TEXT,
    start_date       TEXT,
    end_date         TEXT,
    coupon_code      TEXT,
    image_url        TEXT,
    status           TEXT NOT NULL DEFAULT 'draft',
    scheduled_for    TEXT,
    google_post_name TEXT,
    attempts         INTEGER DEFAULT 0,
    last_error       TEXT,
    ai_generated     INTEGER DEFAULT 0,
    created_by       TEXT,
    approved_by      TEXT,
    created_at       TEXT DEFAULT (datetime('now')),
    updated_at       TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_gposts_biz_status ON google_posts(business_id, status);
  CREATE INDEX IF NOT EXISTS idx_gposts_due        ON google_posts(status, scheduled_for);

  CREATE TABLE IF NOT EXISTS google_daily_metrics (
    business_id  TEXT NOT NULL,
    date         TEXT NOT NULL,
    metric       TEXT NOT NULL,
    value        INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (business_id, date, metric)
  );

  CREATE TABLE IF NOT EXISTS google_audits (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id  TEXT NOT NULL,
    score        INTEGER NOT NULL,
    findings     TEXT NOT NULL,
    created_at   TEXT DEFAULT (datetime('now'))
  );
`);

// ── Safe column migrations (handles existing DBs missing columns) ─────────────
(function migrateColumns() {
  const cols = [
    // Staff
    ['staff',  'active',              'INTEGER DEFAULT 1'],
    ['staff',  'created_at',          "DATETIME DEFAULT CURRENT_TIMESTAMP"],
    ['staff',  'phone',               'TEXT'],
    // Password reset codes — wrong-guess counter (lock after 5)
    ['password_reset_otps', 'attempts', 'INTEGER DEFAULT 0'],
    // Orders
    ['orders', 'table_no',            'TEXT'],
    ['orders', 'order_type',          "TEXT DEFAULT 'dine_in'"],
    ['orders', 'discount',            'REAL DEFAULT 0'],
    ['orders', 'tax',                 'REAL DEFAULT 0'],
    ['orders', 'payment_status',      "TEXT DEFAULT 'pending'"],
    ['orders', 'payment_method',      "TEXT DEFAULT 'cash'"],
    ['orders', 'razorpay_order_id',   'TEXT'],
    ['orders', 'razorpay_payment_id', 'TEXT'],
    ['orders', 'staff_confirmed',     'INTEGER DEFAULT 0'],
    ['orders', 'notes',               'TEXT'],
    ['orders', 'updated_at',          'DATETIME DEFAULT CURRENT_TIMESTAMP'],
    ['orders', 'delivery_address',    'TEXT'],
    ['orders', 'delivery_fee',        'REAL DEFAULT 0'],
    // Loyalty Phase 3 columns (for DBs created before Phase 3)
    ['loyalty_points', 'customer_name',    'TEXT'],
    ['loyalty_points', 'stamps',           'INTEGER DEFAULT 0'],
    ['loyalty_points', 'total_stamps',     'INTEGER DEFAULT 0'],
    ['loyalty_points', 'redeemed_stamps',  'INTEGER DEFAULT 0'],
    ['loyalty_points', 'tier',             "TEXT DEFAULT 'New'"],
    ['loyalty_points', 'birthday',         'TEXT'],
    ['loyalty_points', 'total_spent',      'REAL DEFAULT 0'],
    ['loyalty_points', 'visits',           'INTEGER DEFAULT 0'],
    ['loyalty_points', 'last_visit',       'DATETIME'], ['feedback','order_id','TEXT'],
    // Backups table: columns logBackup() writes (older schema only had filename/size_kb)
    ['backups', 'path',    'TEXT'],
    ['backups', 'size_mb', 'REAL'],
    ['backups', 'status',  'TEXT'],
    // Sales rep foundation
    ['crm_leads', 'assigned_to', 'TEXT'],
    // Set once a lead successfully links to a business — stops the same lead
    // being reused to attach an unrelated business to a rep's commission.
    ['crm_leads', 'linked_business_id', 'TEXT'],
  ];
  cols.forEach(([tbl, col, def]) => {
    try { db.prepare(`ALTER TABLE ${tbl} ADD COLUMN ${col} ${def}`).run(); }
    catch(e) { /* column already exists or table not yet created — ignore */ }
  });
  // Must run after the ALTER TABLE above, not in the initial CREATE TABLE
  // block — on a pre-existing DB, crm_leads already existed without
  // assigned_to, so an index on that column there would fail before this
  // migration ever got a chance to add it.
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_crm_leads_assigned_to ON crm_leads(assigned_to)'); } catch(e) { /* ignore */ }
  // Ensure loyalty_transactions table exists (for old DBs)
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS loyalty_transactions (
      id          TEXT PRIMARY KEY,
      business_id TEXT NOT NULL,
      phone       TEXT NOT NULL,
      type        TEXT NOT NULL,
      points      INTEGER DEFAULT 0,
      stamps      INTEGER DEFAULT 0,
      description TEXT,
      order_id    TEXT,
      created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
  } catch(e) {}
  // Ensure existing staff rows have active=1
  try { db.prepare('UPDATE staff SET active=1 WHERE active IS NULL').run(); } catch {}
})();

// ── Prepared statements ───────────────────────────────────────────────────────
const stmts = {
  // Businesses
  getAllBusinesses:    db.prepare('SELECT * FROM businesses ORDER BY created_at'),
  getBusinessById:    db.prepare('SELECT * FROM businesses WHERE id = ?'),
  insertBusiness:     db.prepare('INSERT OR REPLACE INTO businesses (id,name,location,timings,contact,map,wifi,review,status) VALUES (?,?,?,?,?,?,?,?,?)'),
  updateBusiness:     db.prepare('UPDATE businesses SET name=?,location=?,timings=?,contact=?,map=?,wifi=?,review=?,status=? WHERE id=?'),

  // Staff
  getStaffByUsername: db.prepare('SELECT * FROM staff WHERE business_id = ? AND username = ?'),
  getStaffByBranch:   db.prepare('SELECT * FROM staff WHERE business_id = ?'),
  insertStaff:        db.prepare('INSERT INTO staff (business_id,username,password_hash,name,role) VALUES (?,?,?,?,?)'),
  updateStaffPassword:db.prepare('UPDATE staff SET password_hash=? WHERE id=?'),

  // Customers
  getCustomers:       db.prepare('SELECT * FROM customers WHERE business_id=? ORDER BY visits DESC'),
  getCustomer:        db.prepare('SELECT * FROM customers WHERE business_id=? AND phone=?'),
  upsertCustomer:     db.prepare(`INSERT INTO customers (business_id,phone,name,visits,last_intent,loyalty_tier,tags,last_seen)
                                  VALUES (?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
                                  ON CONFLICT(business_id,phone) DO UPDATE SET
                                  name=COALESCE(excluded.name,name),
                                  visits=visits+excluded.visits,
                                  last_intent=COALESCE(excluded.last_intent,last_intent),
                                  loyalty_tier=CASE WHEN excluded.loyalty_tier IS NULL OR excluded.loyalty_tier IN ('New','New Customer') THEN loyalty_tier ELSE excluded.loyalty_tier END,
                                  last_seen=CURRENT_TIMESTAMP`),

  // Menu
  getMenu:            db.prepare('SELECT * FROM menu_items WHERE business_id=? ORDER BY category,name'),
  insertMenuItem:     db.prepare('INSERT INTO menu_items (business_id,name,category,price,discount,description) VALUES (?,?,?,?,?,?)'),
  updateMenuItem:     db.prepare('UPDATE menu_items SET name=?,category=?,price=?,discount=?,description=?,available=? WHERE id=? AND business_id=?'),
  deleteMenuItem:     db.prepare('DELETE FROM menu_items WHERE id=? AND business_id=?'),

  // Reservations
  getReservations:    db.prepare('SELECT * FROM reservations WHERE business_id=? ORDER BY created_at DESC'),
  insertReservation:  db.prepare('INSERT INTO reservations (id,business_id,name,phone,guests,datetime) VALUES (?,?,?,?,?,?)'),
  updateReservation:  db.prepare('UPDATE reservations SET status=? WHERE id=? AND business_id=?'),

  // Feedback
  getFeedback:        db.prepare('SELECT * FROM feedback WHERE business_id=? ORDER BY created_at DESC'),
  insertFeedback:     db.prepare('INSERT INTO feedback (id,business_id,customer_name,phone,rating,comment,source,coupon_code) VALUES (?,?,?,?,?,?,?,?)'),
  updateFeedbackReply:db.prepare('UPDATE feedback SET reply=? WHERE id=? AND business_id=?'),

  // Offers
  getOffers:          db.prepare('SELECT * FROM offers WHERE business_id=? ORDER BY created_at DESC'),
  insertOffer:        db.prepare('INSERT INTO offers (business_id,phone,customer_name,requested_item) VALUES (?,?,?,?)'),
  updateOffer:        db.prepare('UPDATE offers SET status=?,approved_discount=? WHERE id=? AND business_id=?'),

  // Settings
  getSettings:        db.prepare('SELECT * FROM settings WHERE business_id=?'),
  upsertSettings:     db.prepare(`INSERT INTO settings (business_id,auto_pilot_active,loyalty_enabled) VALUES (?,?,1)
                                  ON CONFLICT(business_id) DO UPDATE SET auto_pilot_active=excluded.auto_pilot_active`),

  // Loyalty (basic lookup only — full loyalty handled by Phase 3 helpers)
  getLoyalty:         db.prepare('SELECT * FROM loyalty_points WHERE business_id=? AND phone=?'),

  // Audit log
  insertAudit:        db.prepare('INSERT INTO audit_log (business_id,staff_id,staff_name,action,details,ip) VALUES (?,?,?,?,?,?)'),
  getAuditLog:        db.prepare('SELECT * FROM audit_log WHERE business_id=? ORDER BY created_at DESC LIMIT 100'),

  // Analytics
  getAnalytics:       db.prepare(`SELECT
    (SELECT COUNT(*) FROM reservations WHERE business_id=? AND date(created_at)=date('now')) as today_reservations,
    (SELECT COUNT(*) FROM feedback    WHERE business_id=? AND date(created_at)=date('now')) as today_feedback,
    (SELECT COUNT(*) FROM customers   WHERE business_id=?)                                  as total_customers,
    (SELECT ROUND(AVG(rating),1) FROM feedback WHERE business_id=?)                        as avg_rating,
    (SELECT COUNT(*) FROM customers WHERE business_id=? AND loyalty_tier IN ('VIP','Elite')) as vip_count`),
};

// ── Helper: migrate existing JSON data to SQLite ──────────────────────────────
function migrateFromJSON() {
  const BUSINESSES_FILE = path.join(DATA_DIR, 'businesses.json');
  if (!fs.existsSync(BUSINESSES_FILE)) return;

  const existing = stmts.getAllBusinesses.all();
  if (existing.length > 0) return; // already migrated

  console.log('[DB] Migrating JSON data to SQLite...');
  try {
    const businesses = JSON.parse(fs.readFileSync(BUSINESSES_FILE, 'utf-8'));
    const migrateTx = db.transaction(() => {
      businesses.forEach(b => {
        // The businesses row is the one insert every other table's FOREIGN KEY
        // depends on (orders, etc.) — it must NEVER be rolled back by a later
        // failure in this branch's optional JSON files, so it isn't wrapped in
        // the same try/catch as the rest.
        stmts.insertBusiness.run(b.id, b.name, b.location, b.timings, b.contact, b.map||'', b.wifi||'', b.review||'', b.status||'online');

        // Menu
        try {
          const menuFile = path.join(DATA_DIR, b.id, 'menu.json');
          if (fs.existsSync(menuFile)) {
            const menu = JSON.parse(fs.readFileSync(menuFile, 'utf-8'));
            menu.forEach(item => stmts.insertMenuItem.run(b.id, item.name, item.category||'General', item.price||0, item.discount||0, item.description||''));
          }
        } catch (e) { console.error(`[DB] Migration: menu import failed for ${b.id}:`, e.message); }

        // Reservations — ids in the seed JSON (e.g. 'r1','r2') are only unique
        // per branch, but the reservations table's id is a global PRIMARY KEY,
        // so prefix with the branch id to avoid cross-branch collisions.
        try {
          const resFile = path.join(DATA_DIR, b.id, 'reservations.json');
          if (fs.existsSync(resFile)) {
            const res = JSON.parse(fs.readFileSync(resFile, 'utf-8'));
            res.forEach(r => stmts.insertReservation.run(`${b.id}_${r.id || Date.now() + '_' + Math.random()}`, b.id, r.name, r.phone, r.guests||1, r.datetime));
          }
        } catch (e) { console.error(`[DB] Migration: reservations import failed for ${b.id}:`, e.message); }

        // Feedback — same cross-branch id collision risk as reservations.
        try {
          const fbFile = path.join(DATA_DIR, b.id, 'feedback.json');
          if (fs.existsSync(fbFile)) {
            const fb = JSON.parse(fs.readFileSync(fbFile, 'utf-8'));
            fb.forEach(f => stmts.insertFeedback.run(`${b.id}_${f.id || Date.now() + '_' + Math.random()}`, b.id, f.customerName, f.phone, f.rating||5, f.comment, f.source||'web', f.couponCode||null));
          }
        } catch (e) { console.error(`[DB] Migration: feedback import failed for ${b.id}:`, e.message); }

        // CRM
        try {
          const crmFile = path.join(DATA_DIR, b.id, 'customer_profiles.json');
          if (fs.existsSync(crmFile)) {
            const crm = JSON.parse(fs.readFileSync(crmFile, 'utf-8'));
            crm.forEach(c => stmts.upsertCustomer.run(b.id, c.phone, c.name||'', c.visits||0, c.lastIntent||'', c.loyaltyTier||'New', JSON.stringify(c.tags||[])));
          }
        } catch (e) { console.error(`[DB] Migration: customer profiles import failed for ${b.id}:`, e.message); }

        // Settings
        try {
          const setFile = path.join(DATA_DIR, b.id, 'settings.json');
          if (fs.existsSync(setFile)) {
            const s = JSON.parse(fs.readFileSync(setFile, 'utf-8'));
            stmts.upsertSettings.run(b.id, s.autoPilotActive ? 1 : 0);
          } else {
            stmts.upsertSettings.run(b.id, 0);
          }
        } catch (e) { console.error(`[DB] Migration: settings import failed for ${b.id}:`, e.message); }
      });
    });
    migrateTx();
    console.log(`[DB] Migration complete — ${businesses.length} branches imported.`);
  } catch (err) {
    console.error('[DB] Migration error:', err.message);
  }
}

// ── Helper: analytics ─────────────────────────────────────────────────────────
function getAnalytics(businessId) {
  return stmts.getAnalytics.get(businessId, businessId, businessId, businessId, businessId);
}

// ── Helper: loyalty tier ─────────────────────────────────────────────────────
function getLoyaltyTier(visits) {
  if (visits >= 10) return 'Elite';
  if (visits >= 5)  return 'VIP';
  if (visits >= 2)  return 'Regular';
  return 'New';
}

// ── Helper: audit log ────────────────────────────────────────────────────────
function audit(businessId, staffId, staffName, action, details, ip='') {
  stmts.insertAudit.run(businessId, staffId, staffName, action, typeof details==='object'?JSON.stringify(details):details, ip);
}

// Run migration on startup
migrateFromJSON();

module.exports = { db, stmts, getAnalytics, getLoyaltyTier, audit, normalizePhone };

// ── Raw DB access (for backup.js) ────────────────────────────────────────────
function raw() { return db; }

// ── Additional staff helpers (needed by auth.js) ─────────────────────────────
function getStaffByUsername(businessId, username) {
  return db.prepare('SELECT * FROM staff WHERE business_id=? AND username=? LIMIT 1')
           .get(businessId, username);
}
// Keeps the minimal SQLite `businesses` row (used for the orders FK and other
// SQL joins) in sync with the full record in businesses.json. Every business
// creation/update path must call this — without it, orders.business_id's
// FOREIGN KEY constraint fails for any business that only ever existed in
// businesses.json (this was the case for every /api/onboard and quick-add
// business until this fix — every order for a newly created café crashed).
function upsertBusinessRow(b) {
  stmts.insertBusiness.run(
    b.id, b.name, b.location || '', b.timings || '', b.contact || '',
    b.map || '', b.wifi || '', b.review || '', b.status || 'online'
  );
}
function getStaffById(id) {
  return db.prepare('SELECT * FROM staff WHERE id=? LIMIT 1').get(id);
}
// Agency-wide login: matches by username only, restricted to platform-operator
// roles (never used for café staff, who must always match their own business_id).
// If an old setup left two agency accounts with the same username, always pick the same one:
// active first, then the real HQ account (business_id '_agency'), then the oldest.
function getAdminStaffByUsername(username) {
  return db.prepare(`SELECT * FROM staff WHERE username=? AND role IN ('agency_admin','admin','sales')
                     ORDER BY COALESCE(active,1) DESC, (business_id = '_agency') DESC, created_at ASC, rowid ASC LIMIT 1`)
           .get(username);
}
function listStaff(businessId) {
  return db.prepare('SELECT * FROM staff WHERE business_id=? ORDER BY role, name').all(businessId);
}
// Agency-level staff (agency_admin/admin/sales) — business_id='_agency' by
// convention, not attached to any real café. listStaff(businessId) alone
// can't surface these since it's always scoped to one café's business_id.
function listAgencyStaff() {
  return db.prepare("SELECT * FROM staff WHERE role IN ('agency_admin','admin','sales') ORDER BY role, name").all();
}
function createStaff({ businessId, name, username, passwordHash, role, phone }) {
  const textId = `staff_${Date.now()}_${Math.random().toString(36).slice(2,7)}`;
  let finalId;
  try {
    // Try TEXT primary key (Phase 1+ schema)
    db.prepare(`INSERT INTO staff (id,business_id,name,username,password_hash,role,phone,active,created_at)
                VALUES (?,?,?,?,?,?,?,1,datetime('now'))`)
      .run(textId, businessId, name, username, passwordHash, role, phone || null);
    finalId = textId;
  } catch(e) {
    if (e.message && (e.message.includes('datatype mismatch') || e.message.includes('UNIQUE'))) {
      // Old schema: INTEGER PK AUTOINCREMENT — don't specify id
      db.prepare(`INSERT OR IGNORE INTO staff (business_id,name,username,password_hash,role,phone,active)
                  VALUES (?,?,?,?,?,?,1)`)
        .run(businessId, name, username, passwordHash, role, phone || null);
      const row = db.prepare('SELECT id FROM staff WHERE business_id=? AND username=? LIMIT 1').get(businessId, username);
      finalId = row ? row.id : null;
    } else throw e;
  }
  return getStaffById(finalId);
}
function updateStaffPassword(id, passwordHash) {
  db.prepare('UPDATE staff SET password_hash=? WHERE id=?').run(passwordHash, id);
}
function setStaffActive(id, active) {
  db.prepare('UPDATE staff SET active=? WHERE id=?').run(active ? 1 : 0, id);
}
function logBackup({ filename, path: bPath, sizeMb, status }) {
  // id is INTEGER PK AUTOINCREMENT — let SQLite assign it; size_kb kept for old-schema readers
  db.prepare(`INSERT INTO backups (filename,path,size_mb,size_kb,status,created_at)
              VALUES (?,?,?,?,?,datetime('now'))`)
    .run(filename, bPath || '', sizeMb || 0, Math.round((sizeMb || 0) * 1024), status || 'success');
}

// ── Password reset OTPs (WhatsApp-delivered) ─────────────────────────────────
function createPasswordResetOtp(staffId, code, expiresAt) {
  db.prepare('INSERT INTO password_reset_otps (staff_id,code,expires_at) VALUES (?,?,?)').run(staffId, code, expiresAt);
}
function getValidPasswordResetOtp(staffId, code) {
  return db.prepare(`SELECT * FROM password_reset_otps
                      WHERE staff_id=? AND code=? AND used=0 AND expires_at > datetime('now')
                      ORDER BY id DESC LIMIT 1`).get(staffId, code);
}
function consumePasswordResetOtp(id) {
  db.prepare('UPDATE password_reset_otps SET used=1 WHERE id=?').run(id);
}

// Checks a reset code against the NEWEST unused, unexpired code for this staff member only.
// Each wrong guess counts; after OTP_MAX_ATTEMPTS the code is cancelled, so the 6 digits
// can't be brute-forced inside the 10-minute window. Returns { ok, id } or { ok:false, reason }.
const OTP_MAX_ATTEMPTS = 5;
function checkPasswordResetOtp(staffId, code) {
  const row = db.prepare("SELECT * FROM password_reset_otps WHERE staff_id=? AND used=0 AND expires_at > datetime('now') ORDER BY id DESC LIMIT 1").get(staffId);
  if (!row) return { ok: false, reason: 'none' };
  if (String(code || '').trim() === String(row.code)) return { ok: true, id: row.id };
  const attempts = (row.attempts || 0) + 1;
  db.prepare('UPDATE password_reset_otps SET attempts=?, used=CASE WHEN ? >= ? THEN 1 ELSE used END WHERE id=?').run(attempts, attempts, OTP_MAX_ATTEMPTS, row.id);
  return attempts >= OTP_MAX_ATTEMPTS ? { ok: false, reason: 'locked' } : { ok: false, reason: 'wrong', triesLeft: OTP_MAX_ATTEMPTS - attempts };
}

// Re-export with all helpers
Object.assign(module.exports, {
  raw, getStaffByUsername, getAdminStaffByUsername, getStaffById, listStaff, listAgencyStaff,
  createStaff, updateStaffPassword, setStaffActive, logBackup, checkPasswordResetOtp,
  createPasswordResetOtp, getValidPasswordResetOtp, consumePasswordResetOtp,
  upsertBusinessRow,
  migrateFromJSON,
});

// ── Phase 2: Orders schema migration ─────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    id            TEXT PRIMARY KEY,
    business_id   TEXT NOT NULL,
    customer_name TEXT NOT NULL,
    customer_phone TEXT,
    table_no      TEXT,
    order_type    TEXT DEFAULT 'dine_in',  -- dine_in | takeaway | delivery
    items         TEXT NOT NULL,           -- JSON array
    subtotal      REAL NOT NULL DEFAULT 0,
    discount      REAL NOT NULL DEFAULT 0,
    tax           REAL NOT NULL DEFAULT 0,
    total         REAL NOT NULL DEFAULT 0,
    status        TEXT DEFAULT 'pending',  -- pending|confirmed|preparing|ready|served|cancelled
    payment_status TEXT DEFAULT 'pending', -- pending|paid|failed|refunded
    payment_method TEXT DEFAULT 'cash',   -- cash|razorpay|upi
    razorpay_order_id  TEXT,
    razorpay_payment_id TEXT,
    staff_confirmed INTEGER DEFAULT 0,
    notes         TEXT,
    delivery_address TEXT,
    delivery_fee  REAL DEFAULT 0,
    created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(business_id) REFERENCES businesses(id)
  );

  CREATE INDEX IF NOT EXISTS idx_orders_business ON orders(business_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_orders_status   ON orders(business_id, status);
`);

// ── Billing: GST bills (invoices) ─────────────────────────────────────────────
// Created here, after `orders`, not in migrateColumns(): that runs before the
// orders table exists on a fresh database, where its ALTERs silently do nothing.
// A bill stores a snapshot of what was billed (lines, amounts, the café's
// name/GSTIN at the time) so a reprint always matches the original, whatever the
// menu or settings say later. Numbers are consecutive per café per financial year.
db.exec(`
  CREATE TABLE IF NOT EXISTS invoices (
    id             TEXT PRIMARY KEY,
    business_id    TEXT NOT NULL,
    invoice_no     TEXT NOT NULL,
    fy             TEXT NOT NULL,          -- financial year, e.g. 2026-27
    seq            INTEGER NOT NULL,       -- 1, 2, 3… within (business_id, fy)
    order_ids      TEXT NOT NULL,          -- JSON array of the orders on this bill
    customer_name  TEXT,
    customer_phone TEXT,
    table_no       TEXT,
    order_type     TEXT,
    items          TEXT NOT NULL,          -- JSON snapshot of the billed lines
    subtotal       REAL NOT NULL DEFAULT 0,
    discount       REAL NOT NULL DEFAULT 0,
    taxable        REAL NOT NULL DEFAULT 0,
    gst_rate       REAL NOT NULL DEFAULT 0,
    cgst           REAL NOT NULL DEFAULT 0,
    sgst           REAL NOT NULL DEFAULT 0,
    tax            REAL NOT NULL DEFAULT 0,
    delivery_fee   REAL NOT NULL DEFAULT 0,
    round_off      REAL NOT NULL DEFAULT 0,
    total          REAL NOT NULL DEFAULT 0,
    prices_include_tax INTEGER NOT NULL DEFAULT 0,
    seller         TEXT NOT NULL,          -- JSON snapshot: name, address, phone, gstin, fssai, footer
    payment_status TEXT NOT NULL DEFAULT 'unpaid',  -- unpaid | paid
    payment_method TEXT,                   -- cash | upi | card | online | mixed
    paid_at        DATETIME,
    status         TEXT NOT NULL DEFAULT 'issued',  -- issued | cancelled
    cancel_reason  TEXT,
    cancelled_at   DATETIME,
    created_by     TEXT,
    created_at     DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_number   ON invoices(business_id, fy, seq);
  CREATE INDEX        IF NOT EXISTS idx_invoices_business ON invoices(business_id, created_at DESC);
`);
try { db.prepare('ALTER TABLE orders ADD COLUMN invoice_id TEXT').run(); } catch (e) { /* already there */ }
db.exec('CREATE INDEX IF NOT EXISTS idx_orders_invoice ON orders(invoice_id)');

// ── Inventory: stock items, recipes, stock movements ──────────────────────────
// Each stock item is counted in one base unit (g, ml or pcs; screens show kg / L
// when large). A recipe says how much of each stock item one serving of a menu
// item uses. Every change to a quantity is a row in stock_movements, so the
// on-hand figure can always be explained. Stock may go negative: a sale is never
// blocked because the count is off; a physical count corrects it.
db.exec(`
  CREATE TABLE IF NOT EXISTS stock_items (
    id             TEXT PRIMARY KEY,
    business_id    TEXT NOT NULL,
    name           TEXT NOT NULL,
    unit           TEXT NOT NULL DEFAULT 'g',   -- g | ml | pcs
    qty            REAL NOT NULL DEFAULT 0,     -- on hand, in the base unit
    reorder_level  REAL NOT NULL DEFAULT 0,
    cost_per_unit  REAL NOT NULL DEFAULT 0,     -- ₹ per base unit, from the latest purchase
    active         INTEGER NOT NULL DEFAULT 1,
    created_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at     DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_stock_items_business ON stock_items(business_id, active);

  CREATE TABLE IF NOT EXISTS recipe_lines (
    business_id    TEXT NOT NULL,
    menu_item_id   TEXT NOT NULL,
    stock_item_id  TEXT NOT NULL,
    qty            REAL NOT NULL,               -- per serving, in the stock item's base unit
    PRIMARY KEY (business_id, menu_item_id, stock_item_id)
  );
  CREATE INDEX IF NOT EXISTS idx_recipe_lines_stock ON recipe_lines(stock_item_id);

  CREATE TABLE IF NOT EXISTS stock_movements (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id    TEXT NOT NULL,
    stock_item_id  TEXT NOT NULL,
    kind           TEXT NOT NULL,               -- opening | purchase | sale | sale_return | wastage | count
    delta          REAL NOT NULL,
    qty_after      REAL NOT NULL,
    unit_cost      REAL,                        -- ₹ per base unit at the time
    order_id       TEXT,
    note           TEXT,
    created_by     TEXT,
    created_at     DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_stock_mov_business ON stock_movements(business_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_stock_mov_item     ON stock_movements(stock_item_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_stock_mov_order    ON stock_movements(order_id);
`);
// NULL = placed before inventory existed (never touched); 0 = not yet taken out
// of stock; 1 = taken out. New orders are inserted with 0 (createOrder).
try { db.prepare('ALTER TABLE orders ADD COLUMN stock_deducted INTEGER').run(); } catch (e) { /* already there */ }

// ── Order helpers ─────────────────────────────────────────────────────────────
// deliveryAddress/deliveryFee default to ''/0 and `status` defaults to
// 'pending' — every existing call site (which passes none of these) inserts a
// byte-identical row to before. `status` exists so a delivery order gated on
// manager approval can be born at 'pending_approval' instead (see DL2); no
// caller uses that yet.
function createOrder({ businessId, customerName, customerPhone, tableNo, orderType, items, subtotal, discount, tax, total, notes, paymentMethod, deliveryAddress, deliveryFee, status }) {
  const id = `ord_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;
  db.prepare(`
    INSERT INTO orders
      (id,business_id,customer_name,customer_phone,table_no,order_type,items,subtotal,discount,tax,total,notes,payment_method,delivery_address,delivery_fee,status,payment_status,stock_deducted,created_at,updated_at)
    VALUES
      (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',0,datetime('now'),datetime('now'))
  `).run(id, businessId, customerName, customerPhone||'', tableNo||'', orderType||'dine_in',
         JSON.stringify(items), subtotal, discount||0, tax, total, notes||'', paymentMethod||'cash',
         deliveryAddress||'', deliveryFee||0, status||'pending');
  return getOrderById(id);
}

function getOrderById(id) {
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(id);
  if (o) o.items = JSON.parse(o.items || '[]');
  return o;
}

function listOrders(businessId, { status, limit=50, offset=0 } = {}) {
  // invoice_no rides along so staff screens can show which bill an order is on
  // without a second request. Cancelling a bill clears invoice_id, so only live
  // bills ever match.
  let q = `SELECT o.*, i.invoice_no FROM orders o
           LEFT JOIN invoices i ON i.id = o.invoice_id AND i.status = 'issued'
           WHERE o.business_id=?`;
  const params = [businessId];
  if (status) { q += ' AND o.status=?'; params.push(status); }
  q += ' ORDER BY o.created_at DESC LIMIT ? OFFSET ?';
  params.push(limit, offset);
  return db.prepare(q).all(...params).map(o => ({ ...o, items: JSON.parse(o.items||'[]') }));
}

function updateOrderStatus(id, status) {
  db.prepare("UPDATE orders SET status=?, updated_at=datetime('now') WHERE id=?").run(status, id);
  return getOrderById(id);
}

function updateOrderPayment(id, { paymentStatus, paymentMethod, razorpayOrderId, razorpayPaymentId }) {
  db.prepare(`UPDATE orders SET payment_status=?, payment_method=?,
    razorpay_order_id=COALESCE(?,razorpay_order_id),
    razorpay_payment_id=COALESCE(?,razorpay_payment_id),
    updated_at=datetime('now') WHERE id=?`)
    .run(paymentStatus, paymentMethod, razorpayOrderId||null, razorpayPaymentId||null, id);
  return getOrderById(id);
}

// Unified staff "Confirm Payment" tap — same one button regardless of method.
// Cash has no other signal, so the tap itself is what makes it paid. Razorpay
// orders are already auto-marked paid by verify-payment's signature check on
// success; this only records the staff's acknowledgment on top and never
// overrides payment_status for a non-cash order (must never let a tap alone
// mark an unverified razorpay order as paid).
function confirmOrderPayment(id) {
  const order = getOrderById(id);
  if (!order) return null;
  if (order.payment_method === 'cash') {
    db.prepare(`UPDATE orders SET payment_status='paid', staff_confirmed=1, updated_at=datetime('now') WHERE id=?`).run(id);
  } else {
    db.prepare(`UPDATE orders SET staff_confirmed=1, updated_at=datetime('now') WHERE id=?`).run(id);
  }
  return getOrderById(id);
}

// ── Bills (invoices) ──────────────────────────────────────────────────────────
function parseInvoiceRow(row) {
  if (!row) return row;
  return {
    ...row,
    order_ids: JSON.parse(row.order_ids || '[]'),
    items: JSON.parse(row.items || '[]'),
    seller: JSON.parse(row.seller || '{}'),
    prices_include_tax: !!row.prices_include_tax,
  };
}

function getInvoiceById(id) {
  return parseInvoiceRow(db.prepare('SELECT * FROM invoices WHERE id=?').get(id));
}

// Bills created in [fromUtc, toUtc): 'YYYY-MM-DD HH:MM:SS' UTC strings, the same
// format created_at is stored in.
function listInvoices(businessId, { fromUtc, toUtc, limit = 500 } = {}) {
  return db.prepare(`SELECT * FROM invoices WHERE business_id=? AND created_at >= ? AND created_at < ?
                     ORDER BY created_at DESC, seq DESC LIMIT ?`)
    .all(businessId, fromUtc, toUtc, limit).map(parseInvoiceRow);
}

// Marks an order paid because its bill was paid. An order already paid (e.g.
// online, signature-verified) is never touched.
const markOrderPaidByBillStmt = db.prepare(`UPDATE orders SET payment_status='paid', payment_method=?,
  staff_confirmed=1, updated_at=datetime('now') WHERE id=? AND payment_status != 'paid'`);

// Numbers a new bill and ties its orders to it in one transaction, so two bills
// can never share a number or claim the same order. Throws an Error with code
// 'ORDER_ALREADY_BILLED' (and rolls everything back) if any order is already on a
// bill. `numberFor(seq)` formats the bill number; `settleWith` (cash/upi/card)
// marks the orders paid as part of the same transaction.
const createInvoice = db.transaction((inv) => {
  const { next } = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM invoices WHERE business_id=? AND fy=?')
    .get(inv.businessId, inv.fy);
  const id = `inv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const b = inv.bill;
  db.prepare(`INSERT INTO invoices
      (id, business_id, invoice_no, fy, seq, order_ids, customer_name, customer_phone, table_no, order_type,
       items, subtotal, discount, taxable, gst_rate, cgst, sgst, tax, delivery_fee, round_off, total,
       prices_include_tax, seller, payment_status, payment_method, created_by, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?, ?,?,?,?,?,?,?,?,?,?,?, ?,?,?,?,?, datetime('now'))`)
    .run(id, inv.businessId, inv.numberFor(next), inv.fy, next, JSON.stringify(inv.orderIds),
         inv.customerName || '', inv.customerPhone || '', inv.tableNo || '', inv.orderType || '',
         JSON.stringify(b.items), b.subtotal, b.discount, b.taxable, b.gstRate, b.cgst, b.sgst, b.tax,
         b.deliveryFee, b.roundOff, b.total,
         inv.pricesIncludeTax ? 1 : 0, JSON.stringify(inv.seller), inv.paymentStatus, inv.paymentMethod || null,
         inv.createdBy || '');
  if (inv.paymentStatus === 'paid') db.prepare("UPDATE invoices SET paid_at=datetime('now') WHERE id=?").run(id);
  const claim = db.prepare(`UPDATE orders SET invoice_id=?, updated_at=datetime('now')
                            WHERE id=? AND business_id=? AND invoice_id IS NULL`);
  for (const orderId of inv.orderIds) {
    if (claim.run(id, orderId, inv.businessId).changes !== 1) {
      throw Object.assign(new Error('An order on this bill is already billed'), { code: 'ORDER_ALREADY_BILLED' });
    }
    if (inv.settleWith) markOrderPaidByBillStmt.run(inv.settleWith, orderId);
  }
  return getInvoiceById(id);
});

// Marks an unpaid bill paid, and every unpaid order on it paid with `method`.
// `billMethod` is what the bill records ('mixed' when some orders were already
// paid another way). Returns null if the bill is cancelled or already paid.
const settleInvoice = db.transaction((id, method, billMethod = method) => {
  const r = db.prepare(`UPDATE invoices SET payment_status='paid', payment_method=?, paid_at=datetime('now')
                        WHERE id=? AND status='issued' AND payment_status='unpaid'`).run(billMethod, id);
  if (r.changes !== 1) return null;
  for (const orderId of getInvoiceById(id).order_ids) markOrderPaidByBillStmt.run(method, orderId);
  return getInvoiceById(id);
});

// Cancels a bill. Its number is never reused (GST requires the gap to stay on
// record); its orders are released so they can go on a fresh bill. Payments
// already taken stay recorded on the orders. Returns null if already cancelled.
const cancelInvoice = db.transaction((id, reason) => {
  const r = db.prepare(`UPDATE invoices SET status='cancelled', cancel_reason=?, cancelled_at=datetime('now')
                        WHERE id=? AND status='issued'`).run(reason, id);
  if (r.changes !== 1) return null;
  db.prepare(`UPDATE orders SET invoice_id=NULL, updated_at=datetime('now') WHERE invoice_id=?`).run(id);
  return getInvoiceById(id);
});

// ── Inventory helpers ─────────────────────────────────────────────────────────
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const isLow = (qty, level) => qty <= 0 || (level > 0 && qty <= level);

function getStockItem(id) {
  return db.prepare('SELECT * FROM stock_items WHERE id=?').get(id);
}

// Active stock items, each with how many menu items use it.
function listStockItems(businessId) {
  return db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM recipe_lines r WHERE r.stock_item_id = s.id) AS used_in
                     FROM stock_items s WHERE s.business_id=? AND s.active=1 ORDER BY s.name COLLATE NOCASE`)
    .all(businessId);
}

function findActiveStockItemByName(businessId, name, exceptId) {
  return db.prepare(`SELECT id FROM stock_items WHERE business_id=? AND active=1 AND name=? COLLATE NOCASE AND id != ?`)
    .get(businessId, name, exceptId || '');
}

const insertMovementStmt = db.prepare(`INSERT INTO stock_movements
  (business_id, stock_item_id, kind, delta, qty_after, unit_cost, order_id, note, created_by, created_at)
  VALUES (?,?,?,?,?,?,?,?,?, datetime('now'))`);
const setStockQtyStmt = db.prepare(`UPDATE stock_items SET qty=?, updated_at=datetime('now') WHERE id=?`);

// Applies `delta` to one stock item and records why. Returns the movement plus
// whether this change took the item to or below its reorder level.
function moveStock(item, kind, delta, { unitCost, orderId, note, createdBy } = {}) {
  const before = item.qty;
  const after = r3(before + delta);
  setStockQtyStmt.run(after, item.id);
  insertMovementStmt.run(item.business_id, item.id, kind, r3(delta), after,
    unitCost == null ? item.cost_per_unit : unitCost, orderId || null, note || '', createdBy || '');
  item.qty = after;
  return { becameLow: !isLow(before, item.reorder_level) && isLow(after, item.reorder_level) };
}

const createStockItem = db.transaction(({ businessId, name, unit, qty, reorderLevel, costPerUnit, createdBy }) => {
  const id = `stk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  db.prepare(`INSERT INTO stock_items (id, business_id, name, unit, qty, reorder_level, cost_per_unit)
              VALUES (?,?,?,?,0,?,?)`).run(id, businessId, name, unit, r3(reorderLevel), costPerUnit || 0);
  const item = getStockItem(id);
  if (qty) moveStock(item, 'opening', qty, { note: 'Opening stock', createdBy });
  return getStockItem(id);
});

function updateStockItem(id, { name, reorderLevel, costPerUnit }) {
  db.prepare(`UPDATE stock_items SET name=?, reorder_level=?, cost_per_unit=?, updated_at=datetime('now') WHERE id=?`)
    .run(name, r3(reorderLevel), costPerUnit || 0, id);
  return getStockItem(id);
}

// Removes an item from the stock list and from every recipe. Its history stays.
const archiveStockItem = db.transaction((id) => {
  db.prepare(`UPDATE stock_items SET active=0, updated_at=datetime('now') WHERE id=?`).run(id);
  db.prepare('DELETE FROM recipe_lines WHERE stock_item_id=?').run(id);
});

// A manual change: purchase (adds qty), wastage (removes qty) or count (sets the
// on-hand figure to what was counted). A purchase with a unit cost updates the
// item's cost. Returns { item, becameLow }.
const adjustStock = db.transaction((id, { kind, qty, unitCost, note, createdBy }) => {
  const item = getStockItem(id);
  const delta = kind === 'purchase' ? qty : kind === 'wastage' ? -qty : r3(qty - item.qty);
  if (kind === 'purchase' && unitCost > 0) {
    db.prepare('UPDATE stock_items SET cost_per_unit=? WHERE id=?').run(unitCost, id);
    item.cost_per_unit = unitCost;
  }
  const { becameLow } = moveStock(item, kind, delta, { note, createdBy });
  return { item: getStockItem(id), becameLow };
});

// { menuItemId: [{ stock_item_id, qty }] } for every recipe of the café.
function getRecipes(businessId) {
  const out = {};
  for (const r of db.prepare('SELECT menu_item_id, stock_item_id, qty FROM recipe_lines WHERE business_id=?').all(businessId)) {
    (out[r.menu_item_id] = out[r.menu_item_id] || []).push({ stock_item_id: r.stock_item_id, qty: r.qty });
  }
  return out;
}

// Replaces one menu item's recipe. `lines` are already validated by the caller.
const setRecipe = db.transaction((businessId, menuItemId, lines) => {
  db.prepare('DELETE FROM recipe_lines WHERE business_id=? AND menu_item_id=?').run(businessId, menuItemId);
  const ins = db.prepare('INSERT INTO recipe_lines (business_id, menu_item_id, stock_item_id, qty) VALUES (?,?,?,?)');
  for (const l of lines) ins.run(businessId, menuItemId, l.stockItemId, r3(l.qty));
  return getRecipes(businessId)[menuItemId] || [];
});

// Takes an order's ingredients out of stock, once. Skips orders placed before
// inventory existed (stock_deducted NULL), already taken out (1), cancelled, or
// still awaiting approval: returns null for those. Otherwise returns the stock
// items this pushed to or below their reorder level: [{ id, name, unit, qty, reorder_level }].
const deductStockForOrder = db.transaction((orderId) => {
  const order = db.prepare('SELECT id, business_id, items, status, stock_deducted FROM orders WHERE id=?').get(orderId);
  if (!order || order.stock_deducted !== 0 || ['cancelled', 'pending_approval'].includes(order.status)) return null;
  const recipes = getRecipes(order.business_id);
  const need = new Map();
  for (const line of JSON.parse(order.items || '[]')) {
    const qty = Math.max(1, parseInt(line.qty, 10) || 1);
    for (const r of recipes[String(line.id)] || []) need.set(r.stock_item_id, (need.get(r.stock_item_id) || 0) + r.qty * qty);
  }
  const low = [];
  for (const [stockId, amount] of need) {
    const item = getStockItem(stockId);
    if (!item || !item.active || !(amount > 0)) continue;
    if (moveStock(item, 'sale', -amount, { orderId }).becameLow) {
      low.push({ id: item.id, name: item.name, unit: item.unit, qty: item.qty, reorder_level: item.reorder_level });
    }
  }
  db.prepare('UPDATE orders SET stock_deducted=1 WHERE id=?').run(orderId);
  return low;
});

// Puts back exactly what deductStockForOrder took for this order (from its
// movements, not today's recipes, which may have changed since). Returns the
// number of stock items restored.
const restoreStockForOrder = db.transaction((orderId) => {
  const order = db.prepare('SELECT id, stock_deducted FROM orders WHERE id=?').get(orderId);
  if (!order || order.stock_deducted !== 1) return 0;
  const net = db.prepare(`SELECT stock_item_id, SUM(delta) AS delta FROM stock_movements
                          WHERE order_id=? AND kind IN ('sale','sale_return') GROUP BY stock_item_id`).all(orderId);
  let n = 0;
  for (const m of net) {
    const item = getStockItem(m.stock_item_id);
    if (!item || !(m.delta < 0)) continue;
    moveStock(item, 'sale_return', -m.delta, { orderId, note: 'Order cancelled' });
    n++;
  }
  db.prepare('UPDATE orders SET stock_deducted=0 WHERE id=?').run(orderId);
  return n;
});

// Movements, newest first, optionally for one item and/or a [fromUtc, toUtc) window.
function listStockMovements(businessId, { stockItemId, fromUtc, toUtc, limit = 200 } = {}) {
  let q = `SELECT m.*, s.name AS item_name, s.unit FROM stock_movements m
           JOIN stock_items s ON s.id = m.stock_item_id WHERE m.business_id=?`;
  const p = [businessId];
  if (stockItemId) { q += ' AND m.stock_item_id=?'; p.push(stockItemId); }
  if (fromUtc) { q += ' AND m.created_at >= ?'; p.push(fromUtc); }
  if (toUtc) { q += ' AND m.created_at < ?'; p.push(toUtc); }
  q += ' ORDER BY m.created_at DESC, m.id DESC LIMIT ?';
  p.push(limit);
  return db.prepare(q).all(...p);
}

// Per stock item over [fromUtc, toUtc): totals by kind, and the ₹ value of what
// sales used and what was wasted (at the cost recorded on each movement).
function stockUsageReport(businessId, { fromUtc, toUtc }) {
  return db.prepare(`
    SELECT s.id, s.name, s.unit, s.qty, s.active,
      COALESCE(SUM(CASE WHEN m.kind IN ('purchase','opening') THEN m.delta END), 0)          AS added,
      COALESCE(-SUM(CASE WHEN m.kind IN ('sale','sale_return') THEN m.delta END), 0)         AS used,
      COALESCE(-SUM(CASE WHEN m.kind = 'wastage' THEN m.delta END), 0)                       AS wasted,
      COALESCE(SUM(CASE WHEN m.kind = 'count' THEN m.delta END), 0)                          AS count_diff,
      COALESCE(-SUM(CASE WHEN m.kind IN ('sale','sale_return') THEN m.delta * COALESCE(m.unit_cost,0) END), 0) AS used_cost,
      COALESCE(-SUM(CASE WHEN m.kind = 'wastage' THEN m.delta * COALESCE(m.unit_cost,0) END), 0)             AS wasted_cost,
      COALESCE(SUM(CASE WHEN m.kind = 'count' THEN m.delta * COALESCE(m.unit_cost,0) END), 0)                AS count_diff_cost
    FROM stock_movements m JOIN stock_items s ON s.id = m.stock_item_id
    WHERE m.business_id=? AND m.created_at >= ? AND m.created_at < ?
    GROUP BY s.id ORDER BY s.name COLLATE NOCASE`).all(businessId, fromUtc, toUtc);
}

// Same two corrections as getDailyRevenue below: revenue is food actually sold
// (non-cancelled orders, not payment-confirmed ones — cash sits 'pending' until
// staff tap Confirm Payment), and cancelled orders no longer inflate the order
// counts. Local-day boundaries via LOCAL_TZ_OFFSET so "today" means the café's
// today, not UTC's. `today_unconfirmed` surfaces how much is still awaiting a
// payment tap so the collection gap stays visible.
// 'pending_approval' orders are excluded from every revenue figure below —
// the café hasn't agreed to fulfil them yet, so counting their total as
// revenue overstates today's take before a manager has even looked at them.
// pending_count DOES include them: they're exactly the orders needing staff
// attention right now, which is what that tile is for.
function getRevenueStats(businessId) {
  const T = LOCAL_TZ_OFFSET;
  const row = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN date(created_at,@tz)=date('now',@tz) AND status NOT IN ('cancelled','pending_approval') THEN total ELSE 0 END),0)  AS today_revenue,
      COUNT(CASE WHEN date(created_at,@tz)=date('now',@tz) AND status NOT IN ('cancelled','pending_approval') THEN 1 END)                        AS today_orders,
      COALESCE(SUM(CASE WHEN date(created_at,@tz)=date('now',@tz) AND status NOT IN ('cancelled','pending_approval') AND payment_status!='paid' THEN total ELSE 0 END),0) AS today_unconfirmed,
      COALESCE(SUM(CASE WHEN date(created_at,@tz)>=date('now',@tz,'-6 days') AND status NOT IN ('cancelled','pending_approval') THEN total ELSE 0 END),0) AS week_revenue,
      COUNT(CASE WHEN date(created_at,@tz)>=date('now',@tz,'-6 days') AND status NOT IN ('cancelled','pending_approval') THEN 1 END)             AS week_orders,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',created_at,@tz)=strftime('%Y-%m','now',@tz) AND status NOT IN ('cancelled','pending_approval') THEN total ELSE 0 END),0) AS month_revenue,
      COUNT(CASE WHEN strftime('%Y-%m',created_at,@tz)=strftime('%Y-%m','now',@tz) AND status NOT IN ('cancelled','pending_approval') THEN 1 END) AS month_orders,
      COUNT(CASE WHEN status IN ('pending','pending_approval') THEN 1 END)                                             AS pending_count,
      COUNT(CASE WHEN status='preparing' THEN 1 END)                                                                   AS preparing_count
    FROM orders WHERE business_id=@biz
  `).get({ tz: T, biz: businessId });
  return row;
}

// All timestamps are stored UTC (SQLite datetime('now')), and everything
// user-facing converts in the browser via toIsoZ. Chart bucketing is the one
// place that can't defer: "how busy am I at 9am" and "what did I take on
// Tuesday" are questions about LOCAL time, so a UTC bucket would file a 9am IST
// order under 03:30 and a late-evening order under the previous day. Zordical is
// India-only (₹ pricing, GST, Indian cafés), so a fixed IST offset is correct
// here — if the platform ever ships outside India this becomes a per-café field.
// NB: must be a SINGLE SQLite modifier. '+5 hours 30 minutes' is not valid —
// SQLite silently returns NULL for it rather than erroring, which would turn
// every chart blank with no clue why. '+330 minutes' is the working form.
const LOCAL_TZ_OFFSET = '+330 minutes';

// Daily revenue for the chart in Orders & Revenue.
//
// Two deliberate choices, both fixing charts that used to misrepresent a real
// café's week:
//
// 1. ZERO-FILLED. A plain GROUP BY emits no row for a day with no orders, so the
//    chart drew quiet days as if they never existed — two bars a week apart
//    rendered side by side and a slump looked like steady business. Every day in
//    the window is returned, present or not.
// 2. REVENUE = FOOD SOLD, not payment-confirmed. Revenue used to require
//    payment_status='paid', but cash orders stay 'pending' until staff tap
//    Confirm Payment in the kitchen — so a cash-heavy café showed ₹0 for a week
//    it actually earned well. Non-cancelled orders count; `unconfirmed` reports
//    how much of that is still awaiting a payment tap, so the gap stays visible
//    rather than silently deflating the number.
function getDailyRevenue(businessId, days=14) {
  const rows = db.prepare(`
    SELECT date(created_at, ?) AS day,
           COUNT(*) AS orders,
           COALESCE(SUM(total),0) AS revenue,
           COALESCE(SUM(CASE WHEN payment_status!='paid' THEN total ELSE 0 END),0) AS unconfirmed
    FROM orders
    WHERE business_id=? AND status NOT IN ('cancelled','pending_approval')
      AND date(created_at, ?) >= date('now', ?, '-'||?||' days')
    GROUP BY day
  `).all(LOCAL_TZ_OFFSET, businessId, LOCAL_TZ_OFFSET, LOCAL_TZ_OFFSET, days - 1);

  const byDay = new Map(rows.map(r => [r.day, r]));
  // days-1 above and here: a "14 day" window means today plus the 13 before it,
  // not 15 buckets (the old `-14 days` with >= quietly returned 15).
  //
  // Date maths stays in UTC end to end. Building `new Date('YYYY-MM-DDT00:00:00')`
  // yields LOCAL midnight, and toISOString() then converts back to UTC — which
  // rolls the date back a day in any positive-offset zone (IST included), so
  // every bucket would be labelled one day early. Date.UTC + whole-day
  // arithmetic avoids the round trip entirely.
  const [y, m, d0] = byDayToday(LOCAL_TZ_OFFSET).split('-').map(Number);
  const base = Date.UTC(y, m - 1, d0);
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const key = new Date(base - i * 86400000).toISOString().slice(0, 10);
    const hit = byDay.get(key);
    out.push(hit
      ? { day: key, orders: hit.orders, revenue: hit.revenue, unconfirmed: hit.unconfirmed }
      : { day: key, orders: 0, revenue: 0, unconfirmed: 0 });
  }
  return out;
}

// Today's date in the café's local zone, as 'YYYY-MM-DD'.
function byDayToday(tz) {
  return db.prepare(`SELECT date('now', ?) AS d`).get(tz).d;
}

// Hourly customer activity for the Overview "Traffic" chart.
//
// Replaces data/<branch>/traffic_stats.json, which was seeded with invented
// numbers at café creation, keyed by weekday with no date (so it accumulated
// every Monday ever into one bucket and never decreased), and only counted
// inbound chat — leaving QR-ordering cafés with a flat line. Derived live from
// real rows instead, so it cannot drift or be stale.
//
// "Activity" = anything a customer actually did: placed an order, messaged the
// café, or booked a table. Cancelled orders don't count as activity.
function getHourlyTraffic(businessId, days=7) {
  const rows = db.prepare(`
    SELECT date(created_at, ?) AS day,
           CAST(strftime('%H', created_at, ?) AS INTEGER) AS hour,
           COUNT(*) AS n
    FROM (
      SELECT created_at FROM orders
        WHERE business_id=? AND status!='cancelled'
      UNION ALL
      SELECT created_at FROM chat_messages
        WHERE business_id=? AND direction='in'
      UNION ALL
      SELECT created_at FROM reservations
        WHERE business_id=?
    )
    WHERE date(created_at, ?) >= date('now', ?, '-'||?||' days')
    GROUP BY day, hour
  `).all(LOCAL_TZ_OFFSET, LOCAL_TZ_OFFSET, businessId, businessId, businessId,
         LOCAL_TZ_OFFSET, LOCAL_TZ_OFFSET, days - 1);

  const todayKey = byDayToday(LOCAL_TZ_OFFSET);
  const today = Array(24).fill(0);
  const totals = Array(24).fill(0);
  const daysSeen = new Set();
  let total = 0;

  for (const r of rows) {
    totals[r.hour] += r.n;
    total += r.n;
    daysSeen.add(r.day);
    if (r.day === todayKey) today[r.hour] += r.n;
  }
  // Average over the whole window, not just days that happened to have activity
  // — dividing by daysSeen would make one busy day look like the normal day.
  const avg = totals.map(n => Math.round((n / days) * 10) / 10);

  return { today, avg, total, days, activeDays: daysSeen.size };
}

// Average paid revenue per weekday over the last N days — the basis for the
// weekly growth suggestion (G4). Returns per-weekday totals plus how many
// times each weekday actually occurred in the window (not just days/7, since
// the window rarely divides evenly), so averages are accurate either way.
function getWeekdayRevenue(businessId, days=28) {
  const rows = db.prepare(`
    SELECT CAST(strftime('%w', created_at) AS INTEGER) AS weekday,
           COALESCE(SUM(CASE WHEN payment_status='paid' THEN total ELSE 0 END),0) AS revenue,
           COUNT(CASE WHEN payment_status='paid' THEN 1 END) AS orders
    FROM orders WHERE business_id=? AND date(created_at)>=date('now','-'||?||' days')
    GROUP BY weekday
  `).all(businessId, days);

  const WEEKDAY_NAMES = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
  const occurrences = [0,0,0,0,0,0,0];
  const now = new Date();
  for (let i = 0; i < days; i++) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    occurrences[d.getDay()]++;
  }

  const byWeekday = WEEKDAY_NAMES.map((name, idx) => {
    const row = rows.find(r => r.weekday === idx);
    const totalRevenue = row ? row.revenue : 0;
    const occ = occurrences[idx] || 1;
    return { weekday: idx, name, totalRevenue, occurrences: occ, avgRevenue: totalRevenue / occ };
  });

  const totalRevenue = byWeekday.reduce((s, w) => s + w.totalRevenue, 0);
  const overallDailyAvg = days ? totalRevenue / days : 0;

  return { byWeekday, overallDailyAvg, totalRevenue };
}

function getTopItems(businessId, limit=5) {
  // Parse JSON items and aggregate — done in JS since SQLite JSON_EACH requires extension
  const orders = db.prepare(
    "SELECT items FROM orders WHERE business_id=? AND payment_status='paid'"
  ).all(businessId);
  const counts = {};
  orders.forEach(o => {
    try {
      JSON.parse(o.items).forEach(item => {
        counts[item.name] = (counts[item.name]||0) + (item.qty||1);
      });
    } catch {}
  });
  return Object.entries(counts)
    .sort((a,b) => b[1]-a[1])
    .slice(0, limit)
    .map(([name,qty]) => ({ name, qty }));
}

Object.assign(module.exports, {
  createOrder, getOrderById, listOrders,
  updateOrderStatus, updateOrderPayment, confirmOrderPayment,
  createInvoice, getInvoiceById, listInvoices, settleInvoice, cancelInvoice,
  getStockItem, listStockItems, findActiveStockItemByName, createStockItem, updateStockItem, archiveStockItem,
  adjustStock, getRecipes, setRecipe, deductStockForOrder, restoreStockForOrder, listStockMovements, stockUsageReport,
  getRevenueStats, getDailyRevenue, getWeekdayRevenue, getTopItems, getHourlyTraffic,
});

// ══════════════════════════════════════════════════════════════════════════════
// Phase 3 — Loyalty Points Engine
// ══════════════════════════════════════════════════════════════════════════════
db.exec(`
  CREATE TABLE IF NOT EXISTS loyalty_points (
    id          TEXT PRIMARY KEY,
    business_id TEXT NOT NULL,
    phone       TEXT NOT NULL,
    customer_name TEXT,
    points      INTEGER DEFAULT 0,
    stamps      INTEGER DEFAULT 0,
    tier        TEXT DEFAULT 'New',
    birthday    TEXT,
    total_spent REAL DEFAULT 0,
    visits      INTEGER DEFAULT 0,
    last_visit  DATETIME,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(business_id, phone)
  );

  CREATE TABLE IF NOT EXISTS loyalty_transactions (
    id          TEXT PRIMARY KEY,
    business_id TEXT NOT NULL,
    phone       TEXT NOT NULL,
    type        TEXT NOT NULL,  -- earned | redeemed | adjusted | stamp
    points      INTEGER DEFAULT 0,
    stamps      INTEGER DEFAULT 0,
    description TEXT,
    order_id    TEXT,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_loyalty_biz   ON loyalty_points(business_id);
  CREATE INDEX IF NOT EXISTS idx_loyalty_phone ON loyalty_points(business_id, phone);
  CREATE INDEX IF NOT EXISTS idx_loyalty_bday  ON loyalty_points(birthday);
`);

// ── Loyalty helpers ───────────────────────────────────────────────────────────
// ── Loyalty economics — platform defaults ────────────────────────────────────
// These are DEFAULTS ONLY. Each café can override the two rate values in its
// Settings (branch-settings.json → loyalty{}), passed in via the optional
// `opts` argument on awardPoints/redeemPoints below. A café that has never
// touched Settings keeps exactly this behaviour.
//
// ⚠️ Earn and burn are INDEPENDENT levers and must stay decoupled. They used to
// share one constant (`discount = points / (POINTS_PER_RUPEE * 10)`), which
// meant raising the earn rate silently *reduced* each point's redemption value
// by the same factor — an owner "being generous" handed back identical rupees.
const POINTS_PER_RUPEE = 1;        // earn: 1 point per ₹1 spent
const REDEEM_POINTS_PER_RUPEE = 10; // burn: 10 points per ₹1 off (500 pts = ₹50)
const STAMPS_PER_VISIT = 1;      // 1 stamp per visit
const STAMPS_FOR_FREE  = 10;     // 10 stamps = free item
const POINTS_FOR_FREE  = 500;    // 500 points = ₹50 off

function loyaltyTier(points, visits) {
  if (visits >= 20 || points >= 2000) return 'Elite';
  if (visits >= 10 || points >= 1000) return 'VIP';
  if (visits >=  3 || points >=  200) return 'Regular';
  return 'New';
}

function getLoyaltyCard(businessId, phone) {
  return db.prepare('SELECT * FROM loyalty_points WHERE business_id=? AND phone=?').get(businessId, phone);
}

function getOrCreateCard(businessId, phone, name) {
  let card = getLoyaltyCard(businessId, phone);
  if (!card) {
    const textId = `loy_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;
    try {
      // Phase 3 schema: TEXT primary key + full columns
      db.prepare(`INSERT INTO loyalty_points
        (id,business_id,phone,customer_name,points,stamps,tier,visits,last_visit)
        VALUES (?,?,?,?,0,0,'New',0,datetime('now'))`)
        .run(textId, businessId, phone, name || 'Customer');
    } catch(e) {
      if (e.message && (e.message.includes('datatype mismatch') || e.message.includes('no column'))) {
        // Old schema: INTEGER PK AUTOINCREMENT — let DB auto-assign id
        try {
          db.prepare(`INSERT OR IGNORE INTO loyalty_points (business_id,phone,customer_name,points)
            VALUES (?,?,?,0)`)
            .run(businessId, phone, name || 'Customer');
        } catch(e2) {
          // Absolute fallback — minimal insert
          db.prepare(`INSERT OR IGNORE INTO loyalty_points (business_id,phone) VALUES (?,?)`)
            .run(businessId, phone);
        }
      } else throw e;
    }
    card = getLoyaltyCard(businessId, phone);
  }
  // Update name if missing
  if (card && name && !card.customer_name) {
    try { db.prepare('UPDATE loyalty_points SET customer_name=? WHERE business_id=? AND phone=?').run(name, businessId, phone); }
    catch(e) {}
    card = getLoyaltyCard(businessId, phone);
  }
  return card;
}

// ── Rolling-inactivity point expiry ──────────────────────────────────────────
// The whole balance lapses after `expiryMonths` with no visit; any visit resets
// the clock (last_visit is bumped by awardPoints). Applied lazily on read/write
// rather than by a cron sweep — no scheduler to drift or miss.
//
// GRANDFATHERING (non-negotiable): the clock starts at whichever is LATER —
// the customer's last visit, or the moment this café first switched expiry on
// (`expiryStartedAt`). So enabling expiry never destroys a balance somebody
// already earned under "points never expire"; everyone gets a full fresh window
// from the switch-on date. Silently voiding earned points is a trust problem,
// not a technical one.
//
// No-ops entirely when expiryMonths is 0/absent, which is the default.
function expireStalePointsIfDue(businessId, phone, opts = {}) {
  const months = Number(opts.expiryMonths) > 0 ? Number(opts.expiryMonths) : 0;
  if (!months) return null;
  const card = getLoyaltyCard(businessId, phone);
  if (!card || !card.points || card.points <= 0) return null;

  const lastVisit = card.last_visit ? new Date(card.last_visit + 'Z') : null;
  const startedAt = opts.expiryStartedAt ? new Date(opts.expiryStartedAt) : null;
  // Later of the two — see grandfathering note above.
  const times = [lastVisit, startedAt].filter(d => d && !isNaN(d));
  if (!times.length) return null;
  const clockStart = new Date(Math.max(...times.map(d => d.getTime())));

  const deadline = new Date(clockStart);
  deadline.setMonth(deadline.getMonth() + months);
  if (Date.now() < deadline.getTime()) return null;

  const lost = card.points;
  // Zero points only — stamps/visits/total_spent are a separate reward track.
  db.prepare('UPDATE loyalty_points SET points=0 WHERE business_id=? AND phone=?')
    .run(businessId, phone);
  const txId = `ltx_${Date.now()}_${Math.random().toString(36).slice(2,5)}`;
  db.prepare(`INSERT INTO loyalty_transactions
    (id,business_id,phone,type,points,description) VALUES (?,?,?,?,?,?)`)
    .run(txId, businessId, phone, 'expired', -lost,
      `${lost} pts expired after ${months} month(s) of no visit`);
  return { expired: lost };
}

// `opts` is optional and additive — every pre-existing caller keeps today's
// platform defaults. Pass { pointsPerRupee } (and expiry opts, see
// expireStalePointsIfDue) to honour a café's own configured rate.
function awardPoints(businessId, phone, name, amountSpent, orderId, opts = {}) {
  getOrCreateCard(businessId, phone, name);
  // Expire BEFORE reading the balance, so a lapsed balance isn't topped up and
  // silently kept alive. Re-read after, or `card.points` would be pre-expiry.
  expireStalePointsIfDue(businessId, phone, opts);
  const card   = getLoyaltyCard(businessId, phone);
  const rate   = Number(opts.pointsPerRupee) > 0 ? Number(opts.pointsPerRupee) : POINTS_PER_RUPEE;
  const earned = Math.floor(amountSpent * rate);
  const newPts = card.points + earned;
  const newVis = card.visits + 1;
  const newStamps = Math.min(card.stamps + STAMPS_PER_VISIT, 99);
  const tier   = loyaltyTier(newPts, newVis);

  db.prepare(`UPDATE loyalty_points SET
    points=?, stamps=?, tier=?, visits=?, total_spent=total_spent+?,
    customer_name=COALESCE(?,customer_name), last_visit=datetime('now')
    WHERE business_id=? AND phone=?`)
    .run(newPts, newStamps, tier, newVis, amountSpent, name||null, businessId, phone);

  // Log transaction
  const txId = `ltx_${Date.now()}_${Math.random().toString(36).slice(2,5)}`;
  db.prepare(`INSERT INTO loyalty_transactions
    (id,business_id,phone,type,points,stamps,description,order_id)
    VALUES (?,?,?,?,?,?,?,?)`)
    .run(txId, businessId, phone, 'earned', earned, STAMPS_PER_VISIT,
      `Earned ${earned} pts + 1 stamp on ₹${amountSpent} order`, orderId||null);

  return getLoyaltyCard(businessId, phone);
}

// Award a fixed bonus (no order, no stamp) — used for 5-star reviews, referrals, etc.
function getLoyaltyTransactions(businessId, phone, limit) {
  const p = phone.replace(/[^0-9]/g,'').slice(-10);
  const rows = db.prepare(
    `SELECT * FROM loyalty_transactions WHERE business_id=? AND phone=?
     ORDER BY created_at DESC LIMIT ?`
  ).all(businessId, p, limit || 20);
  return rows;
}

function awardBonusPoints(businessId, phone, name, bonusPoints, description, opts = {}) {
  getOrCreateCard(businessId, phone, name);
  // Same expiry-before-read guard as awardPoints/redeemPoints — without this a
  // stale, past-deadline balance gets a bonus stacked straight on top instead
  // of being zeroed first, silently reviving points that should be gone.
  expireStalePointsIfDue(businessId, phone, opts);
  const card   = getLoyaltyCard(businessId, phone);
  const newPts = card.points + bonusPoints;
  const tier   = loyaltyTier(newPts, card.visits);

  db.prepare(`UPDATE loyalty_points SET
    points=?, tier=?, customer_name=COALESCE(?,customer_name)
    WHERE business_id=? AND phone=?`)
    .run(newPts, tier, name||null, businessId, phone);

  // Log transaction
  const txId = `ltx_${Date.now()}_${Math.random().toString(36).slice(2,5)}`;
  db.prepare(`INSERT INTO loyalty_transactions
    (id,business_id,phone,type,points,stamps,description,order_id)
    VALUES (?,?,?,?,?,?,?,?)`)
    .run(txId, businessId, phone, 'bonus', bonusPoints, 0,
      description || `Bonus +${bonusPoints} pts`, null);

  return getLoyaltyCard(businessId, phone);
}

function redeemStamps(businessId, phone) {
  const card = getLoyaltyCard(businessId, phone);
  if (!card || card.stamps < STAMPS_FOR_FREE) {
    return { success: false, message: `Need ${STAMPS_FOR_FREE} stamps. You have ${card?.stamps||0}.` };
  }
  db.prepare('UPDATE loyalty_points SET stamps=stamps-? WHERE business_id=? AND phone=?')
    .run(STAMPS_FOR_FREE, businessId, phone);
  const txId = `ltx_${Date.now()}_${Math.random().toString(36).slice(2,5)}`;
  db.prepare(`INSERT INTO loyalty_transactions
    (id,business_id,phone,type,stamps,description) VALUES (?,?,?,?,?,?)`)
    .run(txId, businessId, phone, 'redeemed', -STAMPS_FOR_FREE, '10 stamps redeemed — free item!');
  return { success: true, message: '🎉 Free item unlocked!' };
}

function redeemPoints(businessId, phone, pointsToRedeem, opts = {}) {
  // Expire before checking the balance — never let a lapsed balance be spent.
  expireStalePointsIfDue(businessId, phone, opts);
  const card = getLoyaltyCard(businessId, phone);
  const minRedeem = Number(opts.minRedeemPoints) > 0 ? Number(opts.minRedeemPoints) : 0;
  if (minRedeem && pointsToRedeem < minRedeem) {
    return { success: false, message: `You need at least ${minRedeem} points to redeem. You're trying to use ${pointsToRedeem}.` };
  }
  if (!card || card.points < pointsToRedeem) {
    return { success: false, message: `Not enough points. Have ${card?.points||0}, need ${pointsToRedeem}.` };
  }
  db.prepare('UPDATE loyalty_points SET points=points-? WHERE business_id=? AND phone=?')
    .run(pointsToRedeem, businessId, phone);
  // Burn rate is INDEPENDENT of the earn rate (see the constants block) — this
  // deliberately no longer derives from POINTS_PER_RUPEE.
  const burn = Number(opts.redeemPointsPerRupee) > 0 ? Number(opts.redeemPointsPerRupee) : REDEEM_POINTS_PER_RUPEE;
  const discount = Math.floor(pointsToRedeem / burn);
  const txId = `ltx_${Date.now()}_${Math.random().toString(36).slice(2,5)}`;
  db.prepare(`INSERT INTO loyalty_transactions
    (id,business_id,phone,type,points,description) VALUES (?,?,?,?,?,?)`)
    .run(txId, businessId, phone, 'redeemed', -pointsToRedeem,
      `${pointsToRedeem} pts redeemed — ₹${discount} discount`);
  return { success: true, discount, message: `₹${discount} discount applied!` };
}

function updateBirthday(businessId, phone, birthday) {
  // A customer setting their birthday before their first order/visit has no
  // card row yet — create one first, or the UPDATE below silently matches
  // zero rows and the birthday is discarded with no signal to the caller.
  getOrCreateCard(businessId, phone);
  const result = db.prepare('UPDATE loyalty_points SET birthday=? WHERE business_id=? AND phone=?')
    .run(birthday, businessId, phone);
  return { success: result.changes > 0 };
}

function getLoyaltyLeaderboard(businessId, limit=20, opts = {}) {
  // Expire any stale balance before ranking — otherwise a customer whose
  // points should already be gone still shows up ranked on a number that
  // would evaporate the instant anything else touched their card.
  if (Number(opts.expiryMonths) > 0) {
    const stale = db.prepare(`SELECT phone FROM loyalty_points WHERE business_id=? AND points>0`).all(businessId);
    for (const r of stale) expireStalePointsIfDue(businessId, r.phone, opts);
  }
  // manager.html's renderLeaderboard/updateLoyaltyKPIs read r.name (matching
  // the JSON-mode fallback below, which builds that field manually) — the raw
  // column here is customer_name, so without this alias every row rendered
  // "Guest" regardless of the actual customer name on file.
  return db.prepare(`SELECT *, customer_name AS name FROM loyalty_points
    WHERE business_id=? ORDER BY points DESC LIMIT ?`).all(businessId, limit);
}

function getUpcomingBirthdays(businessId, days=7) {
  // Match birthday (MM-DD) within next N days
  const rows = db.prepare(`SELECT * FROM loyalty_points WHERE business_id=? AND birthday IS NOT NULL`)
    .all(businessId);
  const today = new Date();
  today.setHours(0, 0, 0, 0); // midnight, so a birthday that's today counts as 0 days away, not next year
  return rows.filter(r => {
    if (!r.birthday) return false;
    const parts = r.birthday.split('-');
    if (parts.length < 2) return false;
    const [, mm, dd] = parts.length === 3 ? parts : ['', parts[0], parts[1]];
    const bday = new Date(today.getFullYear(), parseInt(mm)-1, parseInt(dd));
    if (bday < today) bday.setFullYear(today.getFullYear()+1);
    const diff = (bday - today) / (1000*60*60*24);
    return diff >= 0 && diff <= days;
  }).sort((a,b) => {
    const toDate = s => { const p=s.split('-'); return new Date(2000,parseInt(p[p.length-2])-1,parseInt(p[p.length-1])); };
    return toDate(a.birthday) - toDate(b.birthday);
  });
}

function getLoyaltyHistory(businessId, phone, limit=10) {
  return db.prepare(`SELECT * FROM loyalty_transactions
    WHERE business_id=? AND phone=? ORDER BY created_at DESC LIMIT ?`)
    .all(businessId, phone, limit);
}

Object.assign(module.exports, {
  getLoyaltyCard, getOrCreateCard, awardPoints, awardBonusPoints, getLoyaltyTransactions,
  redeemStamps, redeemPoints, updateBirthday, expireStalePointsIfDue,
  getLoyaltyLeaderboard, getUpcomingBirthdays, getLoyaltyHistory,
  STAMPS_FOR_FREE, POINTS_FOR_FREE, POINTS_PER_RUPEE, REDEEM_POINTS_PER_RUPEE,
});

// ── Business Intelligence event log ───────────────────────────────────────────
const logEventStmt = db.prepare(`
  INSERT INTO events (business_id, event_type, customer_phone, actor, metadata)
  VALUES (?, ?, ?, ?, ?)
`);

// Never throws — logging must not break the request that triggered it.
function logEvent(businessId, eventType, { customerPhone, actor, metadata } = {}) {
  try {
    logEventStmt.run(
      businessId,
      eventType,
      customerPhone ? normalizePhone(customerPhone) : null,
      actor || 'system',
      metadata !== undefined ? JSON.stringify(metadata) : null
    );
  } catch (e) {
    console.error('[events] logEvent failed:', e.message);
  }
}

function getEvents(businessId, { type, from, to, limit = 200 } = {}) {
  let q = 'SELECT * FROM events WHERE business_id = ?';
  const params = [businessId];
  if (type) { q += ' AND event_type = ?'; params.push(type); }
  if (from) { q += ' AND created_at >= ?'; params.push(from); }
  if (to)   { q += ' AND created_at <= ?'; params.push(to); }
  q += ' ORDER BY created_at DESC LIMIT ?';
  params.push(limit);
  return db.prepare(q).all(...params).map(r => ({
    ...r,
    metadata: r.metadata ? JSON.parse(r.metadata) : null,
  }));
}

// Agency-wide roll-up across all businesses (for HQ).
function getAllEvents({ type, from, to, limit = 200 } = {}) {
  let q = 'SELECT * FROM events WHERE 1=1';
  const params = [];
  if (type) { q += ' AND event_type = ?'; params.push(type); }
  if (from) { q += ' AND created_at >= ?'; params.push(from); }
  if (to)   { q += ' AND created_at <= ?'; params.push(to); }
  q += ' ORDER BY created_at DESC LIMIT ?';
  params.push(limit);
  return db.prepare(q).all(...params).map(r => ({
    ...r,
    metadata: r.metadata ? JSON.parse(r.metadata) : null,
  }));
}

Object.assign(module.exports, { logEvent, getEvents, getAllEvents });

// ── Coupons & attribution ──────────────────────────────────────────────────────
const insertCouponStmt = db.prepare(`
  INSERT INTO coupons (id, business_id, code, source_type, source_id, customer_phone,
                        discount_type, discount_value, status, expires_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'issued', ?)
`);
const getCouponStmt = db.prepare(`SELECT * FROM coupons WHERE business_id = ? AND code = ?`);
const findCouponBySourceStmt = db.prepare(
  `SELECT * FROM coupons WHERE business_id = ? AND source_type = ? AND source_id = ? ORDER BY issued_at DESC LIMIT 1`
);
function findCouponBySource(businessId, sourceType, sourceId) {
  return findCouponBySourceStmt.get(businessId, sourceType, sourceId);
}

// Has this phone already received a coupon of this type recently? Used to
// stop an unauthenticated, repeatable action (like the public feedback form)
// from minting unlimited coupons against one phone number just by resubmitting.
function hasRecentCouponForPhone(businessId, sourceType, phone, sinceDays = 30) {
  if (!phone) return false;
  const p = normalizePhone(phone);
  const row = db.prepare(
    `SELECT 1 FROM coupons WHERE business_id=? AND source_type=? AND customer_phone=?
     AND issued_at >= datetime('now', '-'||?||' days') LIMIT 1`
  ).get(businessId, sourceType, p, sinceDays);
  return !!row;
}
const redeemCouponStmt = db.prepare(`
  UPDATE coupons SET status = 'redeemed', redeemed_at = datetime('now'), order_id = ?, redeemed_revenue = ?
  WHERE business_id = ? AND code = ? AND status = 'issued'
`);

function generateCouponCode(sourceType) {
  const prefixMap = {
    ai_campaign: 'AI', offer_request: 'OFR', feedback5: 'THX', review: 'REV',
    winback: 'WIN', birthday: 'BDAY', autopilot: 'AUTO', ai_instant: 'DEAL', reengagement: 'BACK',
  };
  const prefix = prefixMap[sourceType] || 'ZRD';
  const suffix = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `${prefix}-${suffix}`;
}

// { businessId, sourceType, sourceId, customerPhone, discountType, discountValue, expiresInDays }
function issueCoupon({ businessId, sourceType, sourceId, customerPhone, discountType, discountValue, expiresInDays = 14 }) {
  const id = `cpn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  let code, attempt = 0;
  // Retry on the rare code collision (UNIQUE(business_id, code))
  while (true) {
    code = generateCouponCode(sourceType);
    const expiresAt = new Date(Date.now() + expiresInDays * 86400000).toISOString();
    try {
      insertCouponStmt.run(id, businessId, code, sourceType, sourceId || null,
        customerPhone ? normalizePhone(customerPhone) : null, discountType || 'percent',
        discountValue || 0, expiresAt);
      break;
    } catch (e) {
      if (e.message && e.message.includes('UNIQUE') && attempt++ < 5) continue;
      throw e;
    }
  }
  logEvent(businessId, 'coupon.issued', {
    customerPhone, actor: 'system',
    metadata: { code, sourceType, sourceId: sourceId || null, discountType, discountValue },
  });
  return { id, code, businessId, sourceType, discountType, discountValue };
}

// Returns { valid, coupon?, reason? } — never throws; safe to call from a
// customer-facing "apply coupon" flow.
function validateCoupon(businessId, code) {
  if (!code) return { valid: false, reason: 'No code provided' };
  const coupon = getCouponStmt.get(businessId, String(code).trim().toUpperCase());
  if (!coupon) return { valid: false, reason: 'Coupon not found' };
  if (coupon.status === 'redeemed') return { valid: false, reason: 'Coupon already redeemed' };
  if (coupon.status === 'expired') return { valid: false, reason: 'Coupon expired' };
  if (coupon.expires_at && new Date(coupon.expires_at) < new Date()) {
    return { valid: false, reason: 'Coupon expired' };
  }
  return { valid: true, coupon };
}

// Marks a coupon redeemed against a specific order. Idempotent-safe: only
// transitions status from 'issued' -> 'redeemed' (a second call is a no-op).
function redeemCoupon(businessId, code, orderId, orderRevenue) {
  const check = validateCoupon(businessId, code);
  if (!check.valid) return { success: false, reason: check.reason };
  const result = redeemCouponStmt.run(orderId, orderRevenue || 0, businessId, String(code).trim().toUpperCase());
  if (result.changes === 0) return { success: false, reason: 'Coupon already redeemed' };
  logEvent(businessId, 'coupon.redeemed', {
    customerPhone: check.coupon.customer_phone, actor: 'customer',
    metadata: { code, orderId, revenue: orderRevenue, sourceType: check.coupon.source_type },
  });
  return { success: true, coupon: check.coupon, discountType: check.coupon.discount_type, discountValue: check.coupon.discount_value };
}

// Attribution rollup: per source_type (and source_id when present), how many
// coupons were issued vs redeemed, the revenue they produced, and a simple
// ROI = attributed revenue / (discount cost estimated from redeemed coupons).
function getAttributionReport(businessId, { from, to } = {}) {
  let q = `SELECT source_type, source_id, status, discount_type, discount_value, redeemed_revenue
           FROM coupons WHERE business_id = ?`;
  const params = [businessId];
  if (from) { q += ' AND issued_at >= ?'; params.push(from); }
  if (to)   { q += ' AND issued_at <= ?'; params.push(to); }
  const rows = db.prepare(q).all(...params);

  const bySource = {};
  for (const r of rows) {
    const key = r.source_id ? `${r.source_type}:${r.source_id}` : r.source_type;
    if (!bySource[key]) {
      bySource[key] = { sourceType: r.source_type, sourceId: r.source_id, issued: 0, redeemed: 0, revenue: 0, discountCost: 0 };
    }
    const b = bySource[key];
    b.issued += 1;
    if (r.status === 'redeemed') {
      b.redeemed += 1;
      b.revenue += r.redeemed_revenue || 0;
      b.discountCost += r.discount_type === 'flat' ? (r.discount_value || 0)
        : r.discount_type === 'percent' ? (r.redeemed_revenue || 0) * (r.discount_value || 0) / 100
        : 0;
    }
  }

  return Object.values(bySource).map(b => ({
    ...b,
    redemptionRate: b.issued ? Math.round((b.redeemed / b.issued) * 1000) / 10 : 0,
    roi: b.discountCost > 0 ? Math.round((b.revenue / b.discountCost) * 100) / 100 : (b.revenue > 0 ? null : 0),
  }));
}

Object.assign(module.exports, { issueCoupon, findCouponBySource, hasRecentCouponForPhone, validateCoupon, redeemCoupon, getAttributionReport });

// ── AI escalations ────────────────────────────────────────────────────────────
const insertEscalationStmt = db.prepare(`
  INSERT INTO escalations (id, business_id, customer_phone, customer_name, category,
                            customer_message, ai_suggestion)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);
const listEscalationsStmt = db.prepare(`
  SELECT * FROM escalations WHERE business_id = ? AND status = ? ORDER BY created_at DESC
`);
const listAllEscalationsStmt = db.prepare(`
  SELECT * FROM escalations WHERE business_id = ? ORDER BY created_at DESC
`);
const resolveEscalationStmt = db.prepare(`
  UPDATE escalations SET status = 'resolved', resolved_at = datetime('now'), resolved_by = ?
  WHERE id = ? AND business_id = ? AND status = 'pending'
`);

function createEscalation({ businessId, customerPhone, customerName, category, customerMessage, aiSuggestion }) {
  const id = `esc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  insertEscalationStmt.run(
    id, businessId, customerPhone ? normalizePhone(customerPhone) : null,
    customerName || null, category, customerMessage || null, aiSuggestion || null
  );
  logEvent(businessId, 'escalation.created', {
    customerPhone, actor: 'ai',
    metadata: { category, message: customerMessage },
  });
  return { id, businessId, category, customerPhone, customerName, customerMessage, aiSuggestion, status: 'pending' };
}

function listEscalations(businessId, status) {
  return status ? listEscalationsStmt.all(businessId, status) : listAllEscalationsStmt.all(businessId);
}

// Returns { success, escalation? } — never throws; safe for a route handler.
function resolveEscalation(businessId, id, staffId) {
  const result = resolveEscalationStmt.run(staffId || 'staff', id, businessId);
  if (result.changes === 0) return { success: false };
  logEvent(businessId, 'escalation.resolved', { actor: staffId ? `staff:${staffId}` : 'staff', metadata: { escalationId: id } });
  return { success: true };
}

Object.assign(module.exports, { createEscalation, listEscalations, resolveEscalation });

// ── Chat message log ──────────────────────────────────────────────────────────
// Persisted for every AI conversation channel (WhatsApp webhook, web widget,
// manager chat simulator) so the manager/owner can browse full history.
const insertChatMessageStmt = db.prepare(`
  INSERT INTO chat_messages (business_id, phone, customer_name, direction, message, channel)
  VALUES (?, ?, ?, ?, ?, ?)
`);

function saveChatMessage(businessId, phone, customerName, direction, message, channel) {
  try {
    insertChatMessageStmt.run(
      businessId, phone ? normalizePhone(phone) : '',
      customerName || null, direction, message || '', channel || 'whatsapp'
    );
  } catch (e) { console.error('[chat_messages] insert failed:', e.message); }
}

Object.assign(module.exports, { saveChatMessage });

// ── WhatsApp contact id (QR/@lid resolution) ────────────────────────────────
const upsertWaContactIdStmt = db.prepare(`
  INSERT INTO wa_contact_ids (business_id, phone, wa_id, updated_at)
  VALUES (?, ?, ?, datetime('now'))
  ON CONFLICT(business_id, phone) DO UPDATE SET wa_id=excluded.wa_id, updated_at=datetime('now')
`);
// phone is always normalized here regardless of what callers pass — the one
// canonical-key guarantee (see docs/ZORDIC_WA_IDENTITY_TIME_GUIDE.md §3 W1b)
// lives at this shared boundary so it can't be missed at an individual call
// site. waId itself is untouched — it must stay the full original WhatsApp id.
function saveWaContactId(businessId, phone, waId) {
  try { upsertWaContactIdStmt.run(businessId, normalizePhone(phone), waId); }
  catch (e) { console.error('[wa_contact_ids] save failed:', e.message); }
}

const getWaContactIdStmt = db.prepare(`SELECT wa_id FROM wa_contact_ids WHERE business_id=? AND phone=?`);
function getWaContactId(businessId, phone) {
  const row = getWaContactIdStmt.get(businessId, normalizePhone(phone));
  return row ? row.wa_id : null;
}

Object.assign(module.exports, { saveWaContactId, getWaContactId });

// ── Re-engagement nudges ─────────────────────────────────────────────────────
// Finds (business_id, phone) threads whose single most recent message OVERALL
// (any direction) is outbound and falls inside the lookback window — i.e. we
// spoke last and they haven't replied since. Windowing over ALL directions
// first (not just 'out') matters: if we filtered to direction='out' before
// windowing, a phone that replied again after an old outbound message would
// still match on that stale outbound row, since the query would never see
// their newer inbound reply at all — silently breaking the self-clearing
// behavior the whole design depends on. Bounded by sinceIso so the sweep
// never rescans long-dormant conversations. Tiebreak on id DESC as well as
// created_at DESC — SQLite's CURRENT_TIMESTAMP is only second-precision, and
// an inbound message immediately followed by our reply can easily land in
// the same second; without a secondary key ROW_NUMBER()'s tie order is
// unspecified and can pick the inbound row, silently dropping the thread.
// Threads whose last message is a staff notice or a campaign (channel 'notice'/'campaign',
// see messageCustomer in server.js) are left out: the customer didn't walk away from a chat.
const staleOutboundThreadsStmt = db.prepare(`
  SELECT business_id, phone, message, created_at FROM (
    SELECT business_id, phone, direction, message, created_at, channel,
           ROW_NUMBER() OVER (PARTITION BY business_id, phone ORDER BY created_at DESC, id DESC) rn
    FROM chat_messages
    WHERE created_at >= ?
  ) WHERE rn = 1 AND direction = 'out' AND COALESCE(channel, '') NOT IN ('notice', 'campaign')
`);
function getStaleOutboundThreads(sinceIso) {
  return staleOutboundThreadsStmt.all(sinceIso);
}

// Also needed: does this phone have any INBOUND message newer than a given
// outbound anchor? If so, the "last message" query above would already have
// excluded them (their reply would be the true latest message) — this is a
// belt-and-suspenders check used only when composing the sweep, not required
// for correctness of the query above, but cheap and removes any doubt.
const lastMessageStmt = db.prepare(
  `SELECT direction, message, created_at FROM chat_messages WHERE business_id=? AND phone=? ORDER BY created_at DESC LIMIT 1`
);
function getLastMessage(businessId, phone) { return lastMessageStmt.get(businessId, phone); }

const lastInboundStmt = db.prepare(
  `SELECT message, created_at FROM chat_messages WHERE business_id=? AND phone=? AND direction='in' ORDER BY created_at DESC LIMIT 1`
);
function getLastInboundMessage(businessId, phone) { return lastInboundStmt.get(businessId, phone); }

const getReengagementStmt = db.prepare(
  `SELECT * FROM reengagement_state WHERE business_id=? AND phone=?`
);
function getReengagementRow(businessId, phone) { return getReengagementStmt.get(businessId, phone); }

const upsertReengagementStmt = db.prepare(`
  INSERT INTO reengagement_state (business_id, phone, anchor_at, stage, updated_at)
  VALUES (?, ?, ?, 'pending', datetime('now'))
  ON CONFLICT(business_id, phone) DO UPDATE SET anchor_at=excluded.anchor_at, stage='pending', updated_at=datetime('now')
`);
// Starts (or restarts) tracking for this thread anchored on the given
// outbound message's timestamp — used both the first time we notice a stale
// thread, and whenever the actual latest outbound message has moved past
// whatever we were previously tracking (e.g. a normal reply went out after
// our last nudge attempt for an unrelated reason).
function resetReengagementAnchor(businessId, phone, anchorAt) {
  upsertReengagementStmt.run(businessId, phone, anchorAt);
}

const advanceReengagementStmt = db.prepare(
  `UPDATE reengagement_state SET stage=?, anchor_at=?, updated_at=datetime('now') WHERE business_id=? AND phone=?`
);
// Call after successfully sending a nudge — moves the anchor to the nudge's
// own timestamp (so the NEXT stage's wait is measured from it) and advances
// the stage so the same message never gets sent twice.
function advanceReengagementStage(businessId, phone, stage, anchorAt) {
  advanceReengagementStmt.run(stage, anchorAt, businessId, phone);
}

const deleteReengagementStmt = db.prepare(
  `DELETE FROM reengagement_state WHERE business_id=? AND phone=?`
);
function clearReengagementRow(businessId, phone) { deleteReengagementStmt.run(businessId, phone); }

Object.assign(module.exports, {
  getStaleOutboundThreads, getLastMessage, getLastInboundMessage, getReengagementRow,
  resetReengagementAnchor, advanceReengagementStage, clearReengagementRow,
});

// ── Sales pipeline (CRM leads) ─────────────────────────────────────────────────
// Tracks prospective cafés the operator is pitching — global, not per-tenant
// (no business_id: these cafés haven't signed up yet). Admin-only, always.
const DEFAULT_LEAD_STATUSES = [
  ['Prospect',    '#9A8870', 1],
  ['Called',      '#2C6E9E', 2],
  ['Messaged',    '#1D9E75', 3],
  ['Trial',       '#B8860B', 4],
  ['Progressing', '#C9A84C', 5],
  ['Paid',        '#2d7a2d', 6],
  ['Lost',        '#C0392B', 7],
];
const seedLeadStatusStmt = db.prepare(`
  INSERT OR IGNORE INTO crm_lead_statuses (label, color, is_default, sort_order) VALUES (?, ?, 1, ?)
`);
for (const [label, color, order] of DEFAULT_LEAD_STATUSES) seedLeadStatusStmt.run(label, color, order);

const insertLeadStmt = db.prepare(`
  INSERT INTO crm_leads (id, cafe_name, phone, owner_name, location, status, follow_up_date, notes, assigned_to)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const listLeadsStmt = db.prepare(`SELECT * FROM crm_leads ORDER BY created_at DESC`);
const listLeadsByRepStmt = db.prepare(`SELECT * FROM crm_leads WHERE assigned_to = ? ORDER BY created_at DESC`);
const deleteLeadStmt = db.prepare(`DELETE FROM crm_leads WHERE id = ?`);
const listLeadStatusesStmt = db.prepare(`SELECT * FROM crm_lead_statuses ORDER BY sort_order ASC, label ASC`);
const insertLeadStatusStmt = db.prepare(`
  INSERT INTO crm_lead_statuses (label, color, is_default, sort_order) VALUES (?, ?, 0, 100)
`);
const deleteLeadStatusStmt = db.prepare(`DELETE FROM crm_lead_statuses WHERE label = ? AND is_default = 0`);

function createLead({ cafeName, phone, ownerName, location, status, followUpDate, notes, assignedTo }) {
  const id = `lead_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  insertLeadStmt.run(
    id, cafeName, phone || null, ownerName || null, location || null,
    status || 'Prospect', followUpDate || null, notes || null, assignedTo || null
  );
  return db.prepare('SELECT * FROM crm_leads WHERE id = ?').get(id);
}

// { assignedTo } omitted/undefined -> every lead (admin view); provided ->
// only that rep's leads (server-side scoping, see data/routes/leads.js).
function listLeads({ assignedTo } = {}) {
  return assignedTo ? listLeadsByRepStmt.all(assignedTo) : listLeadsStmt.all();
}

// Whitelisted partial update — only touches fields actually present in `fields`.
const LEAD_EDITABLE_FIELDS = {
  cafeName: 'cafe_name', phone: 'phone', ownerName: 'owner_name', location: 'location',
  status: 'status', followUpDate: 'follow_up_date', notes: 'notes', assignedTo: 'assigned_to',
};
function updateLead(id, fields) {
  const sets = [];
  const params = [];
  for (const [key, column] of Object.entries(LEAD_EDITABLE_FIELDS)) {
    if (Object.prototype.hasOwnProperty.call(fields, key)) {
      sets.push(`${column} = ?`);
      params.push(fields[key]);
    }
  }
  if (!sets.length) return db.prepare('SELECT * FROM crm_leads WHERE id = ?').get(id) || null;
  sets.push(`updated_at = CURRENT_TIMESTAMP`);
  params.push(id);
  const result = db.prepare(`UPDATE crm_leads SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  if (result.changes === 0) return null;
  return db.prepare('SELECT * FROM crm_leads WHERE id = ?').get(id);
}

function deleteLead(id) {
  const result = deleteLeadStmt.run(id);
  return { success: result.changes > 0 };
}

function listLeadStatuses() {
  return listLeadStatusesStmt.all();
}

// Returns { success, error? }
function addLeadStatus(label, color) {
  try {
    insertLeadStatusStmt.run(label, color);
    return { success: true };
  } catch (e) {
    if (e.message && e.message.includes('UNIQUE')) return { success: false, error: 'A status with that name already exists' };
    return { success: false, error: e.message };
  }
}

// Refuses to delete a default status. Returns { success, error? }
function deleteLeadStatus(label) {
  const row = db.prepare('SELECT * FROM crm_lead_statuses WHERE label = ?').get(label);
  if (!row) return { success: false, error: 'Status not found' };
  if (row.is_default) return { success: false, error: 'Default statuses cannot be deleted' };
  deleteLeadStatusStmt.run(label);
  return { success: true };
}

Object.assign(module.exports, {
  createLead, listLeads, updateLead, deleteLead,
  listLeadStatuses, addLeadStatus, deleteLeadStatus,
});

// ── Payments ledger ─────────────────────────────────────────────────────────
// One immutable row per payment. commission_rate/commission_amount/
// is_first_payment are frozen at insert time — reads must sum the stored
// commission_amount, never recompute from current rates or plan prices.
const insertPaymentStmt = db.prepare(`
  INSERT INTO payments (id, business_id, amount, plan, paid_at, recorded_by, reference, sales_rep_id, commission_rate, commission_amount, is_first_payment)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const countPaymentsForBusinessStmt = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE business_id = ?');
const listPaymentsForBusinessStmt = db.prepare('SELECT * FROM payments WHERE business_id = ? ORDER BY paid_at DESC');
const listPaymentsForRepStmt = db.prepare('SELECT * FROM payments WHERE sales_rep_id = ? ORDER BY paid_at DESC');

function recordPayment({ businessId, amount, plan, paidAt, recordedBy, reference, salesRepId }) {
  const isFirst = countPaymentsForBusinessStmt.get(businessId).n === 0;
  // A café signed with no rep (direct signup) is normal — still record the
  // payment, just with no commission attached, rather than blocking it.
  const rate = salesRepId ? (isFirst ? 0.10 : 0.05) : null;
  const commissionAmount = salesRepId ? Math.round(amount * rate * 100) / 100 : 0;
  const id = `pay_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  insertPaymentStmt.run(
    id, businessId, amount, plan || null, paidAt || new Date().toISOString(),
    recordedBy || null, reference || null, salesRepId || null,
    rate, commissionAmount, isFirst ? 1 : 0
  );
  return db.prepare('SELECT * FROM payments WHERE id = ?').get(id);
}

function listPaymentsForBusiness(businessId) {
  return listPaymentsForBusinessStmt.all(businessId);
}

function listPaymentsForRep(salesRepId, { from, to } = {}) {
  let rows = listPaymentsForRepStmt.all(salesRepId);
  if (from) rows = rows.filter(r => r.paid_at >= from);
  if (to) rows = rows.filter(r => r.paid_at <= to);
  return rows;
}

// Sums the frozen commission_amount on each row — never recomputes from
// today's rate, so a rep's historical earnings can't shift if rates change.
function getRepCommissionSummary(salesRepId) {
  const rows = listPaymentsForRepStmt.all(salesRepId);
  const now = new Date();
  const monthPrefix = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  let lifetimeCommission = 0, firstPaymentCount = 0, repeatPaymentCount = 0, thisMonthCommission = 0;
  for (const r of rows) {
    const amt = r.commission_amount || 0;
    lifetimeCommission += amt;
    if (r.is_first_payment) firstPaymentCount++; else repeatPaymentCount++;
    if (String(r.paid_at).startsWith(monthPrefix)) thisMonthCommission += amt;
  }
  return {
    salesRepId,
    lifetimeCommission: Math.round(lifetimeCommission * 100) / 100,
    firstPaymentCount, repeatPaymentCount,
    thisMonthCommission: Math.round(thisMonthCommission * 100) / 100,
  };
}

Object.assign(module.exports, {
  recordPayment, listPaymentsForBusiness, listPaymentsForRep, getRepCommissionSummary,
});

// SQL-side half of the admin rep-performance view. cafesSigned/conversionRate
// need the in-memory `businesses` array (salesRepId lives in businesses.json,
// not SQLite) so those are resolved by the caller in data/routes/leads.js.
function getSalesPerformance() {
  const reps = db.prepare("SELECT id, name, username FROM staff WHERE role = 'sales' ORDER BY name").all();
  const today = new Date().toISOString().slice(0, 10);
  const now = new Date();
  const monthPrefix = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

  return reps.map(rep => {
    const leads = db.prepare('SELECT status, follow_up_date FROM crm_leads WHERE assigned_to = ?').all(rep.id);
    const leadsTotal = leads.length;
    const byStatus = {};
    for (const l of leads) byStatus[l.status] = (byStatus[l.status] || 0) + 1;
    // 'Paid' and 'Lost' are the two seeded terminal statuses (won/dead) — a
    // lead sitting in either no longer needs its follow-up chased. Any other
    // status, default or operator-added custom, still counts as active.
    const followUpsOverdue = leads.filter(l =>
      l.follow_up_date && l.follow_up_date < today && l.status !== 'Paid' && l.status !== 'Lost'
    ).length;

    const payments = db.prepare('SELECT business_id, amount, commission_amount, paid_at FROM payments WHERE sales_rep_id = ?').all(rep.id);
    const payingCafes = new Set(payments.map(p => p.business_id)).size;
    let revenueDriven = 0, commissionLifetime = 0, commissionThisMonth = 0;
    for (const p of payments) {
      revenueDriven += p.amount || 0;
      commissionLifetime += p.commission_amount || 0;
      if (String(p.paid_at).startsWith(monthPrefix)) commissionThisMonth += p.commission_amount || 0;
    }

    return {
      repId: rep.id, name: rep.name, username: rep.username,
      leadsTotal, byStatus, followUpsOverdue, payingCafes,
      revenueDriven: Math.round(revenueDriven * 100) / 100,
      commissionLifetime: Math.round(commissionLifetime * 100) / 100,
      commissionThisMonth: Math.round(commissionThisMonth * 100) / 100,
    };
  });
}

Object.assign(module.exports, { getSalesPerformance });

// ── Metered premium AI (Starter daily Claude cap) ──────────────────────────────
const getClaudeUsageStmt  = db.prepare('SELECT claude_count FROM ai_daily_usage WHERE business_id = ? AND usage_date = ?');
const bumpClaudeUsageStmt = db.prepare(`
  INSERT INTO ai_daily_usage (business_id, usage_date, claude_count) VALUES (?, ?, 1)
  ON CONFLICT(business_id, usage_date) DO UPDATE SET claude_count = claude_count + 1
  RETURNING claude_count
`);
function getClaudeUsageToday(businessId, date) {
  const row = getClaudeUsageStmt.get(businessId, date);
  return row ? row.claude_count : 0;
}
// Records one Claude reply for the day and returns the new running total
// (single statement — RETURNING gives the post-increment value directly).
function bumpClaudeUsage(businessId, date) {
  return bumpClaudeUsageStmt.get(businessId, date).claude_count;
}
Object.assign(module.exports, { getClaudeUsageToday, bumpClaudeUsage });

// ── Google Business Profile accessors (GB1) ───────────────────────────────────
// Every by-id accessor takes businessId and filters on it. Column names are spliced
// into SQL, so they are checked against these whitelists.

const GOOGLE_CONNECTION_COLS = new Set(['status', 'google_email', 'account_name', 'location_name', 'location_title',
  'maps_uri', 'access_token_enc', 'refresh_token_enc', 'token_expires_at', 'last_sync_at', 'last_sync_error',
  'connected_at', 'connected_by']);
const GOOGLE_REVIEW_COLS = new Set(['review_name', 'reviewer_name', 'reviewer_photo', 'star_rating', 'comment',
  'create_time', 'update_time', 'reply_text', 'reply_time']);
const GOOGLE_POST_COLS = new Set(['topic_type', 'summary', 'cta_type', 'cta_url', 'title', 'start_date', 'end_date',
  'coupon_code', 'image_url', 'status', 'scheduled_for', 'google_post_name', 'attempts', 'last_error', 'ai_generated',
  'created_by', 'approved_by']);

function checkGoogleColumns(fields, allowed, fn) {
  for (const k of Object.keys(fields)) {
    if (!allowed.has(k)) throw new Error(`${fn}: unknown column "${k}"`);
  }
}

function getGoogleConnection(businessId) {
  return db.prepare('SELECT * FROM google_connections WHERE business_id = ?').get(businessId) || null;
}

function findGoogleLocationOwner(locationName, exceptBusinessId) {
  const row = db.prepare(
    "SELECT business_id FROM google_connections WHERE location_name = ? AND business_id != ? AND status != 'disconnected' LIMIT 1"
  ).get(locationName, exceptBusinessId);
  return row ? row.business_id : null;
}

function upsertGoogleConnection(businessId, fields) {
  checkGoogleColumns(fields, GOOGLE_CONNECTION_COLS, 'upsertGoogleConnection');
  const now = new Date().toISOString();
  const existing = getGoogleConnection(businessId);
  if (!existing) {
    const cols = ['business_id', 'updated_at', ...Object.keys(fields)];
    const vals = [businessId, now, ...Object.values(fields)];
    const placeholders = cols.map(() => '?').join(',');
    db.prepare(`INSERT INTO google_connections (${cols.join(',')}) VALUES (${placeholders})`).run(...vals);
  } else {
    const sets = Object.keys(fields).map(k => `${k} = ?`).join(', ');
    db.prepare(`UPDATE google_connections SET ${sets}, updated_at = ? WHERE business_id = ?`).run(...Object.values(fields), now, businessId);
  }
  return getGoogleConnection(businessId);
}

// Returns { inserted } so GB5 alerts only on new rows. Only Google-owned columns are written, so our
// draft fields survive a re-sync. A review_name already stored under another business is left untouched.
function upsertGoogleReview(businessId, review) {
  checkGoogleColumns(review, GOOGLE_REVIEW_COLS, 'upsertGoogleReview');
  if (!review.review_name) throw new Error('upsertGoogleReview: review_name is required');
  const now = new Date().toISOString();
  const existing = db.prepare('SELECT business_id FROM google_reviews WHERE review_name = ?').get(review.review_name);
  if (!existing) {
    const cols = ['business_id', 'synced_at', ...Object.keys(review)];
    db.prepare(`INSERT INTO google_reviews (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
      .run(businessId, now, ...Object.values(review));
    return { inserted: true };
  }
  if (existing.business_id !== businessId) return { inserted: false, skipped: 'other_business' };
  const keys = Object.keys(review).filter(k => k !== 'review_name');
  const sets = keys.map(k => `${k} = ?, `).join('');
  db.prepare(`UPDATE google_reviews SET ${sets}synced_at = ? WHERE review_name = ? AND business_id = ?`)
    .run(...keys.map(k => review[k]), now, review.review_name, businessId);
  return { inserted: false };
}

// Returns the number of rows changed (0 = no such review for this business).
function updateGoogleReviewDraft(businessId, reviewName, patch) {
  const col = { sentiment: 'sentiment', topics: 'topics', aiDraft: 'ai_draft',
    draftStatus: 'draft_status', publishError: 'publish_error',
    repliedBy: 'replied_by', replyText: 'reply_text', replyTime: 'reply_time' };
  const fields = {};
  for (const [k, v] of Object.entries(patch)) {
    if (!col[k]) throw new Error(`updateGoogleReviewDraft: unknown field "${k}"`);
    if (v !== undefined) fields[col[k]] = k === 'topics' && Array.isArray(v) ? JSON.stringify(v) : v;
  }
  if (Object.keys(fields).length === 0) return 0;
  const sets = Object.keys(fields).map(k => `${k} = ?`).join(', ');
  return db.prepare(`UPDATE google_reviews SET ${sets} WHERE review_name = ? AND business_id = ?`)
    .run(...Object.values(fields), reviewName, businessId).changes;
}

function getGoogleReview(businessId, reviewName) {
  const r = db.prepare('SELECT * FROM google_reviews WHERE review_name = ? AND business_id = ?').get(reviewName, businessId);
  return r ? { ...r, topics: r.topics ? JSON.parse(r.topics) : [] } : null;
}

function listGoogleReviews(businessId, { filter, limit, offset } = {}) {
  const safeFilter = filter || 'needs_reply';
  const safeLimit  = Math.min(Math.max(1, parseInt(limit)  || 20),  100);
  const safeOffset = Math.max(0, parseInt(offset) || 0);
  let extra = '';
  if (safeFilter === 'needs_reply') extra = " AND (reply_text IS NULL OR reply_text = '')";
  else if (safeFilter === 'negative') extra = ' AND star_rating <= 3';
  else if (safeFilter === 'replied') extra = " AND reply_text IS NOT NULL AND reply_text != ''";
  const rows = db.prepare(`SELECT * FROM google_reviews WHERE business_id = ?${extra} ORDER BY create_time DESC LIMIT ? OFFSET ?`).all(businessId, safeLimit, safeOffset);
  return rows.map(r => ({ ...r, topics: r.topics ? JSON.parse(r.topics) : [] }));
}

function countGoogleReviewSummary(businessId) {
  const total      = db.prepare('SELECT COUNT(*) as n FROM google_reviews WHERE business_id = ?').get(businessId).n;
  const needsReply = db.prepare("SELECT COUNT(*) as n FROM google_reviews WHERE business_id = ? AND (reply_text IS NULL OR reply_text = '')").get(businessId).n;
  const negativeNeedsReply = db.prepare("SELECT COUNT(*) as n FROM google_reviews WHERE business_id = ? AND star_rating <= 3 AND (reply_text IS NULL OR reply_text = '')").get(businessId).n;
  const avgRow     = db.prepare('SELECT AVG(star_rating) as avg FROM google_reviews WHERE business_id = ?').get(businessId);
  const avgRating  = avgRow && avgRow.avg ? Math.round(avgRow.avg * 10) / 10 : null;
  const since90    = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
  const total90    = db.prepare('SELECT COUNT(*) as n FROM google_reviews WHERE business_id = ? AND create_time >= ?').get(businessId, since90).n;
  const replied90  = db.prepare("SELECT COUNT(*) as n FROM google_reviews WHERE business_id = ? AND create_time >= ? AND reply_text IS NOT NULL AND reply_text != ''").get(businessId, since90).n;
  const responseRate90d = total90 > 0 ? Math.round((replied90 / total90) * 100) : null;
  return { total, needsReply, negativeNeedsReply, avgRating, responseRate90d };
}

// ── Google posts ──────────────────────────────────────────────────────────────

function createGooglePost(businessId, fields) {
  checkGoogleColumns(fields, GOOGLE_POST_COLS, 'createGooglePost');
  const id   = 'gp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  const now  = new Date().toISOString();
  const cols = ['id', 'business_id', 'created_at', 'updated_at', ...Object.keys(fields)];
  db.prepare(`INSERT INTO google_posts (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
    .run(id, businessId, now, now, ...Object.values(fields));
  return getGooglePost(businessId, id);
}

function updateGooglePost(businessId, id, fields) {
  checkGoogleColumns(fields, GOOGLE_POST_COLS, 'updateGooglePost');
  const keys = Object.keys(fields);
  const sets = keys.map(k => `${k} = ?, `).join('');
  db.prepare(`UPDATE google_posts SET ${sets}updated_at = ? WHERE id = ? AND business_id = ?`)
    .run(...keys.map(k => fields[k]), new Date().toISOString(), id, businessId);
  return getGooglePost(businessId, id);
}

function getGooglePost(businessId, id) {
  return db.prepare('SELECT * FROM google_posts WHERE id = ? AND business_id = ?').get(id, businessId) || null;
}

function listGooglePosts(businessId, { status, limit, offset } = {}) {
  const safeLimit  = Math.min(Math.max(1, parseInt(limit)  || 20), 100);
  const safeOffset = Math.max(0, parseInt(offset) || 0);
  let where  = 'business_id = ?';
  const params = [businessId];
  if (status) { where += ' AND status = ?'; params.push(status); }
  return db.prepare(`SELECT * FROM google_posts WHERE ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...params, safeLimit, safeOffset);
}

// Atomic publish claim — returns true only if THIS call won the race.
function claimGooglePostForPublishing(businessId, id) {
  return db.prepare(
    "UPDATE google_posts SET status = 'publishing', updated_at = ? WHERE id = ? AND business_id = ? AND status IN ('draft','scheduled')"
  ).run(new Date().toISOString(), id, businessId).changes === 1;
}

function deleteGooglePost(businessId, id) {
  return db.prepare('DELETE FROM google_posts WHERE id = ? AND business_id = ?').run(id, businessId).changes;
}

// Scheduled posts whose time has come (status='scheduled' and scheduled_for <= now).
function listDueGooglePosts(limit) {
  const now = new Date().toISOString();
  return db.prepare(
    "SELECT * FROM google_posts WHERE status = 'scheduled' AND scheduled_for IS NOT NULL AND scheduled_for <= ? ORDER BY scheduled_for ASC LIMIT ?"
  ).all(now, Math.min(parseInt(limit) || 50, 200));
}

// ── Google daily metrics ──────────────────────────────────────────────────────

function upsertGoogleMetric(businessId, date, metric, value) {
  db.prepare(`
    INSERT INTO google_daily_metrics (business_id, date, metric, value) VALUES (?, ?, ?, ?)
    ON CONFLICT(business_id, date, metric) DO UPDATE SET value = excluded.value
  `).run(businessId, date, metric, value);
}

function getGoogleMetrics(businessId, { days, metrics } = {}) {
  const safeDays = parseInt(days) || 28;
  const since = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  let q = 'SELECT date, metric, value FROM google_daily_metrics WHERE business_id = ? AND date >= ?';
  const params = [businessId, since];
  if (metrics && metrics.length) {
    q += ' AND metric IN (' + metrics.map(() => '?').join(',') + ')';
    params.push(...metrics);
  }
  return db.prepare(q + ' ORDER BY date ASC').all(...params);
}

function getGoogleMetricsBetween(businessId, startDate, endDate) {
  return db.prepare('SELECT date, metric, value FROM google_daily_metrics WHERE business_id = ? AND date >= ? AND date <= ? ORDER BY date ASC')
    .all(businessId, startDate, endDate);
}

function getLatestGoogleMetricDate(businessId) {
  const row = db.prepare('SELECT MAX(date) AS d FROM google_daily_metrics WHERE business_id = ?').get(businessId);
  return row && row.d ? row.d : null;
}

// Orders and revenue per local day — same rule as getRevenueStats (cancelled and
// not-yet-approved orders don't count).
function getDailyOrderSeries(businessId, startDate, endDate) {
  return db.prepare(`
    SELECT date(created_at, @tz) AS date, COUNT(*) AS orders, COALESCE(SUM(total), 0) AS revenue
    FROM orders
    WHERE business_id = @biz AND status NOT IN ('cancelled','pending_approval')
      AND date(created_at, @tz) >= @start AND date(created_at, @tz) <= @end
    GROUP BY date(created_at, @tz) ORDER BY date ASC
  `).all({ tz: LOCAL_TZ_OFFSET, biz: businessId, start: startDate, end: endDate });
}

function listConnectedGoogleBusinessIds() {
  return db.prepare("SELECT business_id FROM google_connections WHERE status = 'connected'").all().map(r => r.business_id);
}

// ── Google audits ─────────────────────────────────────────────────────────────

function saveGoogleAudit(businessId, score, findings) {
  db.prepare('INSERT INTO google_audits (business_id, score, findings) VALUES (?, ?, ?)').run(businessId, score, JSON.stringify(findings));
}

function getLatestGoogleAudits(businessId, limit) {
  const n = parseInt(limit) || 2;
  return db.prepare('SELECT * FROM google_audits WHERE business_id = ? ORDER BY created_at DESC LIMIT ?').all(businessId, n).map(r => ({
    ...r, findings: JSON.parse(r.findings),
  }));
}

Object.assign(module.exports, {
  getGoogleConnection, upsertGoogleConnection, findGoogleLocationOwner,
  upsertGoogleReview, updateGoogleReviewDraft, getGoogleReview, listGoogleReviews, countGoogleReviewSummary,
  createGooglePost, updateGooglePost, getGooglePost, listGooglePosts, claimGooglePostForPublishing,
  deleteGooglePost, listDueGooglePosts,
  upsertGoogleMetric, getGoogleMetrics, getGoogleMetricsBetween, getLatestGoogleMetricDate, getDailyOrderSeries,
  saveGoogleAudit, getLatestGoogleAudits,
  listConnectedGoogleBusinessIds,
});
