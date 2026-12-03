'use strict';
// Inventory: stock items (ingredients and packaging), recipes per menu item, manual
// stock changes (purchase / wastage / physical count), history and a usage report.
// Sales take stock out automatically: see syncOrderStock in routes/orders.js and
// deductStockForOrder / restoreStockForOrder in db.js.

const UNITS = ['g', 'ml', 'pcs'];
const MAX_QTY = 10000000; // 10 tonnes in grams: anything above is a typo
const MANAGERS = ['owner', 'manager', 'agency_admin', 'admin'];

// Local (IST) dates 'YYYY-MM-DD' → [from 00:00, day after `to` 00:00) as the UTC
// 'YYYY-MM-DD HH:MM:SS' strings created_at is stored in. Defaults to today.
function rangeUtc(from, to) {
  const day = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(s || '') ? new Date(`${s}T00:00:00`) : null);
  const now = new Date();
  const start = day(from) || new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const endDay = day(to) || new Date(start);
  const end = new Date(endDay.getFullYear(), endDay.getMonth(), endDay.getDate() + 1);
  const fmt = (x) => x.toISOString().slice(0, 19).replace('T', ' ');
  return { fromUtc: fmt(start), toUtc: fmt(end) };
}

// A finite number in [min, max], or null.
function num(v, min = 0, max = MAX_QTY) {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

module.exports = function inventoryRoutes(ctx) {
  const { app, db, fs, path, DATA_DIR, getBranchData, requireAuth, requireBranchAccess, requireRole, emitToBranch, toIsoZ } = ctx;
  const canManage = requireRole(...MANAGERS);
  const who = (req) => (req.staff && req.staff.name) || '';
  const changed = (businessId) => emitToBranch(businessId, 'stock_changed', { businessId });

  function ownItem(req, res) {
    const item = db.getStockItem(req.params.itemId);
    if (!item || item.business_id !== req.params.id || !item.active) {
      res.status(404).json({ error: 'Stock item not found' });
      return null;
    }
    return item;
  }

  // Name, reorder level and cost shared by create and edit. Returns an error string or null.
  function readItemFields(body, businessId, exceptId) {
    const name = String(body.name || '').trim().replace(/\s+/g, ' ');
    if (!name || name.length > 60) return { error: 'Give the item a name (up to 60 characters).' };
    if (db.findActiveStockItemByName(businessId, name, exceptId)) return { error: `"${name}" is already in your stock list.` };
    const reorderLevel = body.reorderLevel == null || body.reorderLevel === '' ? 0 : num(body.reorderLevel);
    if (reorderLevel === null) return { error: 'Reorder level must be 0 or more.' };
    const costPerUnit = body.costPerUnit == null || body.costPerUnit === '' ? 0 : num(body.costPerUnit, 0, 100000);
    if (costPerUnit === null) return { error: 'Cost must be 0 or more.' };
    return { name, reorderLevel, costPerUnit };
  }

  // Appends to the café's expense log, in the same format the Expenses tab writes
  // (POST /api/businesses/:id/expenses in routes/extras.js).
  function logPurchaseExpense(businessId, { amount, description }) {
    const dir = path.join(DATA_DIR, businessId);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'expenses.json');
    let expenses = [];
    try { if (fs.existsSync(file)) expenses = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch (e) { expenses = []; }
    const d = new Date();
    expenses.unshift({
      id: 'exp_' + Date.now(), category: 'ingredients', description, vendor: '', amount: Math.round(amount * 100) / 100,
      expense_date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
      gst_amount: 0, receipt_no: '', createdAt: d.toISOString(),
    });
    fs.writeFileSync(file, JSON.stringify(expenses, null, 2));
  }

  // GET /api/businesses/:id/inventory → { items, recipes }
  app.get('/api/businesses/:id/inventory', requireAuth, requireBranchAccess, (req, res) => {
    if (!db) return res.status(503).json({ error: 'DB not loaded' });
    res.json({ items: db.listStockItems(req.params.id), recipes: db.getRecipes(req.params.id) });
  });

  // POST /api/businesses/:id/inventory/items  { name, unit, qty, reorderLevel, costPerUnit }
  app.post('/api/businesses/:id/inventory/items', requireAuth, requireBranchAccess, canManage, (req, res) => {
    if (!db) return res.status(503).json({ error: 'DB not loaded' });
    const f = readItemFields(req.body, req.params.id);
    if (f.error) return res.status(400).json({ error: f.error });
    const unit = String(req.body.unit || '');
    if (!UNITS.includes(unit)) return res.status(400).json({ error: 'Unit must be weight (g), volume (ml) or pieces.' });
    const qty = req.body.qty == null || req.body.qty === '' ? 0 : num(req.body.qty);
    if (qty === null) return res.status(400).json({ error: 'Opening stock must be 0 or more.' });
    const item = db.createStockItem({ businessId: req.params.id, ...f, unit, qty, createdBy: who(req) });
    changed(req.params.id);
    res.status(201).json(item);
  });

  // PUT /api/businesses/:id/inventory/items/:itemId  { name, reorderLevel, costPerUnit }
  // The unit can't change: recipes and history are in it.
  app.put('/api/businesses/:id/inventory/items/:itemId', requireAuth, requireBranchAccess, canManage, (req, res) => {
    if (!db) return res.status(503).json({ error: 'DB not loaded' });
    const item = ownItem(req, res);
    if (!item) return;
    const f = readItemFields(req.body, req.params.id, item.id);
    if (f.error) return res.status(400).json({ error: f.error });
    const updated = db.updateStockItem(item.id, f);
    changed(req.params.id);
    res.json(updated);
  });

  // DELETE /api/businesses/:id/inventory/items/:itemId — leaves the stock list and every recipe; history stays.
  app.delete('/api/businesses/:id/inventory/items/:itemId', requireAuth, requireBranchAccess, canManage, (req, res) => {
    if (!db) return res.status(503).json({ error: 'DB not loaded' });
    const item = ownItem(req, res);
    if (!item) return;
    db.archiveStockItem(item.id);
    changed(req.params.id);
    res.json({ ok: true });
  });

  // POST /api/businesses/:id/inventory/items/:itemId/adjust
  //   { kind: purchase|wastage|count, qty, totalCost?, note?, logExpense? }
  // qty is in the item's base unit; for a count it's the amount actually on the shelf.
  app.post('/api/businesses/:id/inventory/items/:itemId/adjust', requireAuth, requireBranchAccess, canManage, (req, res) => {
    if (!db) return res.status(503).json({ error: 'DB not loaded' });
    const item = ownItem(req, res);
    if (!item) return;
    const kind = String(req.body.kind || '');
    if (!['purchase', 'wastage', 'count'].includes(kind)) return res.status(400).json({ error: 'Choose purchase, wastage or count.' });
    const qty = num(req.body.qty);
    if (qty === null || (kind !== 'count' && !(qty > 0))) {
      return res.status(400).json({ error: kind === 'count' ? 'Enter the amount you counted (0 or more).' : 'Enter an amount above 0.' });
    }
    const note = String(req.body.note || '').trim().slice(0, 120);
    if (kind === 'wastage' && note.length < 3) return res.status(400).json({ error: 'Say why it was wasted (e.g. spilled, expired).' });
    let unitCost = null, totalCost = 0;
    if (kind === 'purchase' && req.body.totalCost != null && req.body.totalCost !== '') {
      totalCost = num(req.body.totalCost, 0, 10000000);
      if (totalCost === null) return res.status(400).json({ error: 'Amount paid must be 0 or more.' });
      if (totalCost > 0) unitCost = totalCost / qty;
    }
    const { item: updated, becameLow } = db.adjustStock(item.id, { kind, qty, unitCost, note, createdBy: who(req) });
    if (kind === 'purchase' && req.body.logExpense && totalCost > 0) {
      try {
        logPurchaseExpense(req.params.id, { amount: totalCost, description: `Stock: ${item.name}${note ? ' (' + note + ')' : ''}` });
      } catch (e) { console.error('[inventory] expense log failed:', e.message); }
    }
    db.logEvent(req.params.id, 'stock.' + kind, { actor: req.staff ? `staff:${req.staff.id}` : 'staff',
      metadata: { stockItemId: item.id, name: item.name, qty, totalCost: totalCost || undefined } });
    changed(req.params.id);
    if (becameLow) emitToBranch(req.params.id, 'stock_low', { businessId: req.params.id,
      items: [{ id: updated.id, name: updated.name, unit: updated.unit, qty: updated.qty, reorder_level: updated.reorder_level }] });
    res.json(updated);
  });

  // PUT /api/businesses/:id/inventory/recipes/:menuItemId  { lines: [{ stockItemId, qty }] }
  // qty is per serving, in the stock item's unit. An empty list removes the recipe.
  app.put('/api/businesses/:id/inventory/recipes/:menuItemId', requireAuth, requireBranchAccess, canManage, (req, res) => {
    if (!db) return res.status(503).json({ error: 'DB not loaded' });
    const businessId = req.params.id;
    const menuItemId = String(req.params.menuItemId);
    const menu = getBranchData(businessId, 'menu.json') || [];
    if (!menu.some((m) => String(m.id) === menuItemId)) return res.status(404).json({ error: 'Menu item not found' });
    const raw = Array.isArray(req.body.lines) ? req.body.lines : [];
    if (raw.length > 40) return res.status(400).json({ error: 'A recipe can have up to 40 ingredients.' });
    const lines = [], seen = new Set();
    for (const l of raw) {
      const s = db.getStockItem(String(l.stockItemId || ''));
      if (!s || s.business_id !== businessId || !s.active) return res.status(400).json({ error: 'One of the ingredients is no longer in your stock list.' });
      if (seen.has(s.id)) return res.status(400).json({ error: `${s.name} is listed twice.` });
      const qty = num(l.qty, 0, 100000);
      if (!(qty > 0)) return res.status(400).json({ error: `Enter how much ${s.name} one serving uses.` });
      seen.add(s.id);
      lines.push({ stockItemId: s.id, qty });
    }
    res.json({ menuItemId, lines: db.setRecipe(businessId, menuItemId, lines) });
  });

  // GET /api/businesses/:id/inventory/movements?itemId=&from=&to=&limit=
  app.get('/api/businesses/:id/inventory/movements', requireAuth, requireBranchAccess, (req, res) => {
    if (!db) return res.status(503).json({ error: 'DB not loaded' });
    const range = req.query.from || req.query.to ? rangeUtc(req.query.from, req.query.to) : {};
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 200));
    const rows = db.listStockMovements(req.params.id, { stockItemId: req.query.itemId || undefined, ...range, limit });
    res.json(rows.map((m) => ({ ...m, created_at: toIsoZ(m.created_at) })));
  });

  // GET /api/businesses/:id/inventory/usage?from=YYYY-MM-DD&to=YYYY-MM-DD (default today)
  app.get('/api/businesses/:id/inventory/usage', requireAuth, requireBranchAccess, canManage, (req, res) => {
    if (!db) return res.status(503).json({ error: 'DB not loaded' });
    const rows = db.stockUsageReport(req.params.id, rangeUtc(req.query.from, req.query.to));
    const sum = (k) => Math.round(rows.reduce((s, r) => s + (r[k] || 0), 0) * 100) / 100;
    res.json({ rows, totals: { usedCost: sum('used_cost'), wastedCost: sum('wasted_cost'), countDiffCost: sum('count_diff_cost') } });
  });
};
