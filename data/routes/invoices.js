'use strict';
// GST bills (invoices) for orders: create (optionally paid on the spot), list a
// day's bills with totals by payment method, fetch one for reprint, settle an
// unpaid bill, cancel (owner/manager). Maths and numbering: data/invoice.js.

const { financialYear, formatInvoiceNo, buildBill } = require('../invoice');

const PAY_METHODS = ['cash', 'upi', 'card'];

// Local (IST) calendar day → [from, to) as the UTC 'YYYY-MM-DD HH:MM:SS' strings
// created_at is stored in.
function dayBoundsUtc(dateStr) {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(dateStr || '') ? new Date(`${dateStr}T00:00:00`) : new Date();
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const end = new Date(start); end.setDate(end.getDate() + 1);
  const fmt = (x) => x.toISOString().slice(0, 19).replace('T', ' ');
  return { fromUtc: fmt(start), toUtc: fmt(end) };
}

module.exports = function invoiceRoutes(ctx) {
  const { app, db, businesses, requireAuth, requireBranchAccess, requireRole, getBillingSettings, toIsoZ } = ctx;

  const out = (inv) => inv && ({ ...inv, created_at: toIsoZ(inv.created_at), paid_at: inv.paid_at ? toIsoZ(inv.paid_at) : null,
    cancelled_at: inv.cancelled_at ? toIsoZ(inv.cancelled_at) : null });

  function sellerFor(businessId, s) {
    const b = businesses.find((x) => x.id === businessId) || {};
    return {
      name: s.legalName || b.name || 'Café', address: s.address || b.location || '', phone: s.phone || b.contact || '',
      gstin: s.gstin || '', fssai: s.fssai || '', footer: s.footer || '',
    };
  }

  function ownInvoice(req, res) {
    const inv = db.getInvoiceById(req.params.invoiceId);
    if (!inv || inv.business_id !== req.params.id) { res.status(404).json({ error: 'Bill not found' }); return null; }
    return inv;
  }

  // POST /api/businesses/:id/invoices  { orderIds: [...], paymentMethod?: cash|upi|card }
  app.post('/api/businesses/:id/invoices', requireAuth, requireBranchAccess, (req, res) => {
    if (!db) return res.status(503).json({ error: 'DB not loaded' });
    const businessId = req.params.id;
    const orderIds = [...new Set((Array.isArray(req.body.orderIds) ? req.body.orderIds : []).map(String))].slice(0, 50);
    if (!orderIds.length) return res.status(400).json({ error: 'Pick at least one order to bill.' });
    const method = req.body.paymentMethod ? String(req.body.paymentMethod) : '';
    if (method && !PAY_METHODS.includes(method)) return res.status(400).json({ error: 'Payment must be cash, UPI or card.' });

    const orders = orderIds.map((id) => db.getOrderById(id));
    for (const o of orders) {
      if (!o || o.business_id !== businessId) return res.status(404).json({ error: 'Order not found' });
      if (o.status === 'cancelled') return res.status(400).json({ error: "A cancelled order can't be billed." });
      if (o.status === 'pending_approval') return res.status(400).json({ error: 'Approve this delivery order before billing it.' });
      if (o.invoice_id) return res.status(409).json({ error: 'This order is already on a bill.', invoiceId: o.invoice_id });
    }

    const settings = getBillingSettings(businessId);
    // No round-off when part of it was paid online: the bill must match the exact amount taken.
    const paidOnline = orders.some((o) => o.payment_status === 'paid' && o.payment_method === 'razorpay');
    const bill = buildBill(orders, { roundOff: !paidOnline });
    // How each order was (or is now being) paid. Orders already paid keep their own
    // method, so a bill that was part UPI and part cash records 'mixed', never
    // overstating one method in the day's totals.
    const methodOf = (o) => (o.payment_method === 'razorpay' ? 'online' : o.payment_method);
    const paidWith = orders.map((o) => (o.payment_status === 'paid' ? methodOf(o) : (method || null)));
    let paymentStatus = 'unpaid', paymentMethod = null;
    if (paidWith.every(Boolean)) {
      const methods = [...new Set(paidWith)];
      paymentStatus = 'paid'; paymentMethod = methods.length === 1 ? methods[0] : 'mixed';
    }
    const first = orders[0];
    const fy = financialYear(new Date());
    try {
      const inv = db.createInvoice({
        businessId, fy, numberFor: (seq) => formatInvoiceNo(settings.invoicePrefix || 'INV', fy, seq), orderIds,
        customerName: first.customer_name, customerPhone: first.customer_phone, tableNo: first.table_no, orderType: first.order_type,
        bill, pricesIncludeTax: !!settings.pricesIncludeTax, seller: sellerFor(businessId, settings),
        paymentStatus, paymentMethod, settleWith: method || null, createdBy: (req.staff && req.staff.name) || '',
      });
      db.logEvent(businessId, 'bill.created', { actor: req.staff ? `staff:${req.staff.id}` : 'staff',
        metadata: { invoiceId: inv.id, invoiceNo: inv.invoice_no, total: inv.total, orderIds, paymentStatus } });
      res.status(201).json(out(inv));
    } catch (e) {
      if (e.code === 'ORDER_ALREADY_BILLED') return res.status(409).json({ error: 'One of these orders was just billed. Refresh and try again.' });
      console.error('[invoices] create failed:', e.message);
      res.status(500).json({ error: 'Could not create the bill. Please try again.' });
    }
  });

  // GET /api/businesses/:id/invoices?date=YYYY-MM-DD (default today) → { invoices, summary }
  app.get('/api/businesses/:id/invoices', requireAuth, requireBranchAccess, (req, res) => {
    if (!db) return res.status(503).json({ error: 'DB not loaded' });
    const invoices = db.listInvoices(req.params.id, dayBoundsUtc(req.query.date));
    const live = invoices.filter((i) => i.status === 'issued');
    const sum = (list) => Math.round(list.reduce((s, i) => s + (Number(i.total) || 0), 0) * 100) / 100;
    const byMethod = {};
    for (const i of live.filter((x) => x.payment_status === 'paid')) byMethod[i.payment_method || 'other'] = sum([i]) + (byMethod[i.payment_method || 'other'] || 0);
    res.json({
      invoices: invoices.map(out),
      summary: {
        count: live.length, total: sum(live), tax: Math.round(live.reduce((s, i) => s + (Number(i.tax) || 0), 0) * 100) / 100,
        paid: sum(live.filter((i) => i.payment_status === 'paid')), unpaid: sum(live.filter((i) => i.payment_status !== 'paid')),
        byMethod, cancelled: invoices.length - live.length,
      },
    });
  });

  // GET /api/businesses/:id/invoices/:invoiceId — for reprinting
  app.get('/api/businesses/:id/invoices/:invoiceId', requireAuth, requireBranchAccess, (req, res) => {
    if (!db) return res.status(503).json({ error: 'DB not loaded' });
    const inv = ownInvoice(req, res);
    if (inv) res.json(out(inv));
  });

  // POST /api/businesses/:id/invoices/:invoiceId/settle  { paymentMethod: cash|upi|card }
  app.post('/api/businesses/:id/invoices/:invoiceId/settle', requireAuth, requireBranchAccess, (req, res) => {
    if (!db) return res.status(503).json({ error: 'DB not loaded' });
    const method = String(req.body.paymentMethod || '');
    if (!PAY_METHODS.includes(method)) return res.status(400).json({ error: 'Payment must be cash, UPI or card.' });
    const current = ownInvoice(req, res);
    if (!current) return;
    // Orders already paid another way (e.g. online) make the bill 'mixed'.
    const prior = current.order_ids.map((id) => db.getOrderById(id))
      .filter((o) => o && o.payment_status === 'paid')
      .map((o) => (o.payment_method === 'razorpay' ? 'online' : o.payment_method));
    const inv = db.settleInvoice(req.params.invoiceId, method, prior.every((m) => m === method) ? method : 'mixed');
    if (!inv) return res.status(409).json({ error: 'This bill is already paid or cancelled.' });
    db.logEvent(req.params.id, 'bill.paid', { actor: req.staff ? `staff:${req.staff.id}` : 'staff',
      metadata: { invoiceId: inv.id, total: inv.total, method } });
    res.json(out(inv));
  });

  // POST /api/businesses/:id/invoices/:invoiceId/cancel  { reason } — owner/manager only
  app.post('/api/businesses/:id/invoices/:invoiceId/cancel', requireAuth, requireBranchAccess,
    requireRole('owner', 'manager', 'agency_admin', 'admin'), (req, res) => {
      if (!db) return res.status(503).json({ error: 'DB not loaded' });
      const reason = String(req.body.reason || '').trim().slice(0, 200);
      if (reason.length < 3) return res.status(400).json({ error: 'Please give a reason for cancelling this bill.' });
      if (!ownInvoice(req, res)) return;
      const inv = db.cancelInvoice(req.params.invoiceId, reason);
      if (!inv) return res.status(409).json({ error: 'This bill is already cancelled.' });
      db.logEvent(req.params.id, 'bill.cancelled', { actor: req.staff ? `staff:${req.staff.id}` : 'staff',
        metadata: { invoiceId: inv.id, invoiceNo: inv.invoice_no, reason } });
      res.json(out(inv));
    });
};
