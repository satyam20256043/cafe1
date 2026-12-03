'use strict';
// Auto-extracted from server.js — do not edit manually.
const { orderTax, orderTotal } = require('../invoice');

module.exports = function register(ctx) {
  const {
    app, io, fs, path,
    DATA_DIR, BUSINESSES_FILE, businesses,
    getBranchData, writeBranchData,
    updateCustomerProfile, processCafeBotReply, toIsoZ,
    waApi, genAI, getRazorpayConfig, getLoyaltySettings, getDeliverySettings, getBillingSettings, sendWhatsAppToCustomer,
    requireAuth, requireBranchAccess, requireRole,
    signToken, verifyToken, loadStaff, STAFF_FILE,
    getSubscriptionStatus, requireActiveSubscription,
    db,
    emitToBranch,
  } = ctx;

// SQLite's created_at/updated_at have no zone marker (see toIsoZ in server.js)
// — every order object leaving this file, whether via res.json or an
// emitToBranch socket payload (kitchen.html listens live for 'new_order'),
// needs both fields converted or staff see the wrong time for new orders.
function orderWithIsoTimes(o) {
  if (!o) return o;
  return { ...o, created_at: toIsoZ(o.created_at), updated_at: toIsoZ(o.updated_at) };
}

// Inventory: an order's ingredients leave stock once it reaches the kitchen and
// come back if it's cancelled. Both are idempotent (orders.stock_deducted), so
// calling this on every status change is safe. An inventory problem must never
// fail the order itself, so errors are only logged.
function syncOrderStock(businessId, orderId, status) {
  if (!db || !db.deductStockForOrder) return;
  try {
    if (status === 'cancelled') {
      if (db.restoreStockForOrder(orderId)) emitToBranch(businessId, 'stock_changed', { businessId });
      return;
    }
    const low = db.deductStockForOrder(orderId); // null when nothing was due
    if (!low) return;
    emitToBranch(businessId, 'stock_changed', { businessId });
    if (low.length) emitToBranch(businessId, 'stock_low', { businessId, items: low });
  } catch (e) {
    console.error('[inventory] stock update failed for order', orderId, e.message);
  }
}

// ── Place a new order ─────────────────────────────────────────────────────────
// POST /api/businesses/:id/orders
app.post('/api/businesses/:id/orders', async (req, res) => {
  const businessId = req.params.id;
  const { customerName, customerPhone, tableNo, orderType, items, notes, paymentMethod, couponCode, deliveryAddress } = req.body;

  if (!customerName || !items || !items.length) {
    return res.status(400).json({ error: 'customerName and items are required' });
  }

  // Validate the coupon (if any) BEFORE building the order, so a bad code
  // fails the request instead of silently placing a full-price order.
  let couponCheck = null;
  if (couponCode && db) {
    couponCheck = db.validateCoupon(businessId, couponCode);
    if (!couponCheck.valid) {
      return res.status(400).json({ error: `Coupon error: ${couponCheck.reason}` });
    }
  }

  try {
    // Fetch live prices from menu to prevent tampering. Every item MUST
    // resolve to a real menu row — no client-supplied price/name fallback.
    // An order with an unrecognized item id is rejected outright rather than
    // silently priced from whatever the client sent.
    const menu = getBranchData(businessId, 'menu.json');
    let subtotal = 0, discount = 0;
    const validatedItems = items.map(item => {
      const menuItem = menu.find(m => String(m.id) === String(item.id));
      if (!menuItem) {
        throw Object.assign(new Error(`Item not found in menu: ${item.id}`), { statusCode: 400 });
      }
      const price    = menuItem.price;
      const disc     = menuItem.discount || 0;
      const qty      = Math.max(1, parseInt(item.qty) || 1);
      const lineTotal = price * qty * (1 - disc / 100);
      subtotal  += price * qty;
      discount  += price * qty * (disc / 100);
      return { id: item.id, name: menuItem.name, price, discount: disc, qty, lineTotal };
    });

    // Apply the coupon's discount on top of any menu-item discounts
    // (percent/flat only — free_item coupons are honored by staff at the
    // counter and don't reduce the bill total here).
    if (couponCheck && couponCheck.valid) {
      const c = couponCheck.coupon;
      if (c.discount_type === 'percent') discount += (subtotal - discount) * (c.discount_value / 100);
      else if (c.discount_type === 'flat') discount += c.discount_value;
    }

    // GST from the café's billing settings (default: 5% added on top, exactly the
    // formula every order was priced with before the setting existed).
    const billing = getBillingSettings(businessId);
    const tax = orderTax(subtotal - discount, billing);

    // S2: the fee is read from the café's own settings, never from the request
    // body — a client-supplied delivery fee would be exactly the same class of
    // tampering the menu-price refetch above already guards against. Applied
    // after tax as its own line — a service charge on the delivery, not on the
    // food, so it never shifts the GST any café already reports today (S3).
    // dcfg is read once and reused for both the fee and the approval decision.
    let deliveryFee = 0, needsApproval = false;
    if ((orderType || 'dine_in') === 'delivery') {
      // A delivery order with no way to reach the customer or find their door
      // isn't fixable after the fact — required here, not just in the UI.
      if (!customerPhone || !String(customerPhone).trim()) {
        throw Object.assign(new Error('A phone number is required for delivery orders.'), { statusCode: 400 });
      }
      if (!deliveryAddress || !String(deliveryAddress).trim()) {
        throw Object.assign(new Error('A delivery address is required for delivery orders.'), { statusCode: 400 });
      }
      const dcfg = getDeliverySettings(businessId);
      if (!dcfg.enabled) {
        return res.status(400).json({ error: 'This café is not accepting delivery orders right now.' });
      }
      const goods = subtotal - discount;
      if (dcfg.minOrderValue > 0 && goods < dcfg.minOrderValue) {
        return res.status(400).json({ error: `Minimum order for delivery is ₹${dcfg.minOrderValue}.` });
      }
      deliveryFee   = (dcfg.freeAbove > 0 && goods >= dcfg.freeAbove) ? 0 : dcfg.fee;
      needsApproval = !!dcfg.requireApproval;
    }
    const total = orderTotal(subtotal - discount, tax, deliveryFee, billing);

    let order;
    if (db) {
      // S4: a delivery order gated on approval is born at 'pending_approval',
      // never 'pending' — the kitchen board only ever queries pending+, so this
      // is what keeps it invisible until a manager approves it (see DL4).
      order = db.createOrder({ businessId, customerName, customerPhone, tableNo,
        orderType: orderType || 'dine_in', items: validatedItems,
        subtotal, discount, tax, total, notes, paymentMethod: paymentMethod || 'cash',
        deliveryAddress, deliveryFee, status: needsApproval ? 'pending_approval' : 'pending' });
    } else {
      // Legacy JSON fallback
      const orders = getBranchData(businessId, 'orders.json') || [];
      order = { id: `ord_${Date.now()}`, businessId, customerName, customerPhone, tableNo,
        orderType: orderType||'dine_in', items: validatedItems, subtotal, discount, tax, total,
        notes, paymentMethod: paymentMethod||'cash', status: 'pending', payment_status: 'pending',
        created_at: new Date().toISOString() };
      orders.push(order);
      writeBranchData(businessId, 'orders.json', orders);
    }

    if (couponCheck && couponCheck.valid && db) {
      db.redeemCoupon(businessId, couponCode, order.id, total);
    }
    if (db) syncOrderStock(businessId, order.id, order.status);

    if (db) db.logEvent(businessId, 'order.placed',
      { customerPhone: customerPhone, actor: 'customer', metadata: { orderId: order.id, total, itemCount: validatedItems.length, orderType: orderType || 'dine_in', couponCode: couponCode || null } });

    // S4: a 'pending_approval' order must never reach the kitchen board — it
    // only ever listens for 'new_order'. Fire a separate event instead; DL4's
    // approval action fires the real 'new_order' itself once approved.
    if (order.status === 'pending_approval') {
      emitToBranch(businessId, 'order_awaiting_approval', { businessId, order: orderWithIsoTimes(order) });
    } else {
      emitToBranch(businessId, 'new_order', { businessId, order: orderWithIsoTimes(order) });
    }
    res.status(201).json(orderWithIsoTimes(order));
  } catch (err) {
    console.error('[orders] Failed to create order:', err.message);
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    res.status(500).json({ error: 'Could not place order. Please try again or ask staff for help.' });
  }
});

// ── Validate a coupon before checkout (staff/billing UI) ─────────────────────
// POST /api/businesses/:id/coupons/validate  { code }
app.post('/api/businesses/:id/coupons/validate', requireAuth, requireBranchAccess, (req, res) => {
  if (!db) return res.status(503).json({ error: 'DB not loaded' });
  const { code } = req.body;
  res.json(db.validateCoupon(req.params.id, code));
});

// ── Attribution / campaign ROI report (staff) ────────────────────────────────
// GET /api/businesses/:id/attribution?from&to
app.get('/api/businesses/:id/attribution', requireAuth, requireBranchAccess, (req, res) => {
  if (!db) return res.status(503).json({ error: 'DB not loaded' });
  const { from, to } = req.query;
  res.json(db.getAttributionReport(req.params.id, { from, to }));
});

// ── List orders ───────────────────────────────────────────────────────────────
// GET /api/businesses/:id/orders?status=pending&limit=50
app.get('/api/businesses/:id/orders', requireAuth, requireBranchAccess, (req, res) => {
  const { status, limit, offset } = req.query;
  if (db) {
    const orders = db.listOrders(req.params.id, {
      status, limit: parseInt(limit)||50, offset: parseInt(offset)||0
    });
    return res.json(orders.map(orderWithIsoTimes));
  }
  const orders = getBranchData(req.params.id, 'orders.json') || [];
  res.json(status ? orders.filter(o => o.status === status) : orders);
});

// ── Update order status ───────────────────────────────────────────────────────
// POST /api/businesses/:id/orders/:orderId/status  { status }
app.post('/api/businesses/:id/orders/:orderId/status', requireAuth, requireBranchAccess, (req, res) => {
  const { orderId } = req.params;
  const { status }  = req.body;
  // pending_approval/out_for_delivery/delivered are delivery-only stages (DL3).
  // 'delivered' was already referenced below at the loyalty-award and status-
  // notify branches before this change — it was simply unreachable until now.
  const validStatuses = ['pending_approval','pending','confirmed','preparing','ready','out_for_delivery','delivered','served','cancelled'];
  if (!validStatuses.includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }
  let order, previousStatus = null;
  if (db) {
    // S5/cross-tenant: confirm this order actually belongs to the business in
    // the URL before touching it — updateOrderStatus itself has no business_id
    // filter, so this is the only thing standing between "my café's order" and
    // "any order id on the platform."
    const existing = db.getOrderById(orderId);
    if (!existing || existing.business_id !== req.params.id) {
      return res.status(404).json({ error: 'Order not found' });
    }
    // A billed order stays on its bill until the bill itself is cancelled
    // (Orders → Bills), so a printed bill never quietly includes a cancelled order.
    if (status === 'cancelled' && existing.invoice_id) {
      return res.status(409).json({ error: 'This order is on a bill. Cancel the bill first (Orders → Bills), then cancel the order.' });
    }
    previousStatus = existing.status;
    order = db.updateOrderStatus(orderId, status);
    syncOrderStock(req.params.id, orderId, status);
  } else {
    const orders = getBranchData(req.params.id, 'orders.json') || [];
    order = orders.find(o => o.id === orderId);
    if (order) { previousStatus = order.status; order.status = status; writeBranchData(req.params.id, 'orders.json', orders); }
  }
  if (!order) return res.status(404).json({ error: 'Order not found' });
  // Phase 4B: Auto-award loyalty stamp + points on order completion
  const bizId = req.params.id;
  const customerPhone = order.customer_phone || order.phone;
  const customerName  = order.customer_name  || order.name || 'Customer';
  const orderTotal    = parseFloat(order.total || 0);

  if (db) db.logEvent(bizId, 'order.status',
    { customerPhone, actor: req.staff ? `staff:${req.staff.id}` : 'staff', metadata: { orderId, status, total: orderTotal } });

  // Staff/kitchen/agency get the normal branch-scoped broadcast; the tracking
  // customer gets it via their own order-scoped room, joined client-side only
  // after they placed this specific order — not the whole branch's public
  // room, which used to leak every other customer's order id/status to
  // anyone with the ordering page open, order or no order.
  emitToBranch(req.params.id, 'order_status_update', { businessId: req.params.id, orderId, status });
  io.to(`order:${orderId}`).emit('order_status_update', { businessId: req.params.id, orderId, status });

  // Push notification to customer browser on key status changes
  if (customerPhone && (status === 'ready' || status === 'preparing' || status === 'cancelled')) {
    const pushPayload = {
      title: status === 'ready' ? '🔔 Order Ready!' : status === 'preparing' ? '👨‍🍳 Being Prepared' : '❌ Order Cancelled',
      body: status === 'ready' ? 'Your order is ready for pickup at the counter!' : status === 'preparing' ? 'Your order is being freshly made right now!' : 'Your order was cancelled. Please contact us for help.',
      tag: 'order-' + orderId,
      url: '/cafe/' + req.params.id
    };
    // sendPushToPhone lives in loyalty.js and is shared via ctx (was a ReferenceError here)
    if (ctx.sendPushToPhone) ctx.sendPushToPhone(req.params.id, customerPhone, pushPayload).catch(()=>{});
  }

  // Closing message — ALL order types (dine-in, takeaway, delivery). One
  // message at the end of a completed order carrying the customer's updated
  // loyalty card: a receipt and a retention nudge, not status spam, so the
  // per-conversation Cloud API cost is a defensible spend regardless of type.
  // Only the transition INTO a completed state earns points — a repeat call
  // (double-tap, client retry, or flipping back and re-completing) must not
  // re-award, since previousStatus already being served/delivered means this
  // exact order already ran through this block once.
  const alreadyCompleted = previousStatus === 'served' || previousStatus === 'delivered';
  if (db && customerPhone && (status === 'served' || status === 'delivered') && !alreadyCompleted) {
    try {
      const phone = customerPhone.replace(/[^0-9]/g,'').slice(-10);
      const card  = db.awardPoints(bizId, phone, customerName, orderTotal, orderId, getLoyaltySettings(bizId).loyalty);
      emitToBranch(bizId, 'loyalty_update', { businessId: bizId, card });

      const business = businesses.find(b=>b.id===bizId)||{name:'Café'};
      const stampsLeft = Math.max(0, 10-(card.stamps||0));
      const verb = status === 'delivered' ? 'Delivered' : 'Served';
      const waMsg = `✅ *Order ${verb}!* Thank you, ${customerName}! 🙏\n\n` +
        `Your loyalty card has been updated:\n` +
        `☕ Stamps: *${card.stamps||0}/10*${(card.stamps||0)>=10?' 🎁 FREE item ready!':'('+stampsLeft+' more for a free item!)'}\n` +
        `💰 Points: *${card.points||0} pts* (+${Math.round(orderTotal)} earned today)\n` +
        `🏅 Tier: *${card.tier||'New'}*\n\n` +
        `See you soon at ${business.name}! ☕✨`;
      sendWhatsAppToCustomer(bizId, phone, waMsg).catch(e=>console.error('[WA loyalty notify]',e.message||e));
    } catch(e) { console.error('[Phase4 auto-stamp error]', e.message); }
  }

  // ── Per-status WhatsApp updates — DELIVERY ORDERS ONLY ─────────────────────
  // A dine-in/takeaway customer is in the café with the live tracking stepper
  // already open and staff about to hand them the food — a "being prepared"
  // WhatsApp tells them nothing they can't see, and Cloud API bills per
  // conversation, so sending this on every status change of every dine-in
  // order would be a real recurring cost across every café for no benefit.
  // A delivery customer isn't watching a screen, so the same updates carry
  // real value there.
  const isDeliveryOrder = (order.order_type || order.orderType) === 'delivery';
  if (isDeliveryOrder && customerPhone && status !== 'delivered') {
    try {
      const phone = customerPhone.replace(/[^0-9]/g,'').slice(-10);
      const business = businesses.find(b=>b.id===bizId)||{name:'Café'};
      const statusEmoji = { pending_approval:'🕐', pending:'⏳', confirmed:'✅', preparing:'👨‍🍳', ready:'📦', out_for_delivery:'🛵', cancelled:'❌' };
      const statusMsg   = {
        pending_approval: "Thanks for your order! We're reviewing it and will confirm shortly.",
        pending:   'Your order has been received and is pending confirmation.',
        confirmed: "Your order is confirmed! We're getting started.",
        preparing: 'Your order is being freshly prepared right now! 👨‍🍳',
        ready:     'Packed and ready — your rider is on the way shortly!',
        out_for_delivery: '🛵 Your order is on its way!',
        cancelled: 'Your order has been cancelled. Please contact us if this was a mistake.'
      };
      const waMsg = `${statusEmoji[status]||'📋'} *Order Update — ${business.name}*\n\n` +
        `${statusMsg[status]||'Status: '+status}\n\n` +
        `Order: *#${orderId.slice(-6).toUpperCase()}* | ₹${orderTotal.toFixed(0)}\n` +
        `For help: ${business.contact||'contact us'}`;
      sendWhatsAppToCustomer(bizId, phone, waMsg).catch(e=>console.error('[WA status notify]',e.message||e));
    } catch(e) { console.error('[Phase4 status notify error]', e.message); }
  }
  // ─────────────────────────────────────────────────────────────────────────

  res.json(orderWithIsoTimes(order));
});

// ── Approve a gated delivery order (staff) ────────────────────────────────────
// POST /api/businesses/:id/orders/:orderId/approve
// Distinct from the generic status endpoint above: a 'pending_approval' order
// has never fired 'new_order' (that's the whole point of the gate — S4 keeps
// it off the kitchen board), so a plain status update to 'pending' would leave
// it invisible until the kitchen's next poll. This fires 'new_order' itself,
// the exact event a genuinely-new order triggers, so it appears live.
app.post('/api/businesses/:id/orders/:orderId/approve', requireAuth, requireBranchAccess, requireRole('owner','manager','agency_admin','admin'), (req, res) => {
  if (!db) return res.status(503).json({ error: 'DB not loaded' });
  const order = db.getOrderById(req.params.orderId);
  if (!order || order.business_id !== req.params.id) {
    return res.status(404).json({ error: 'Order not found' });
  }
  if (order.status !== 'pending_approval') {
    return res.status(400).json({ error: 'This order is not awaiting approval.' });
  }
  const updated = db.updateOrderStatus(req.params.orderId, 'pending');
  syncOrderStock(req.params.id, req.params.orderId, 'pending');
  db.logEvent(req.params.id, 'order.approved', {
    customerPhone: updated.customer_phone,
    actor: req.staff ? `staff:${req.staff.id}` : 'staff',
    metadata: { orderId: updated.id },
  });
  emitToBranch(req.params.id, 'new_order', { businessId: req.params.id, order: orderWithIsoTimes(updated) });
  // The customer watching their own tracking screen also needs this — without
  // it an approved delivery order sat on "awaiting approval" on their phone
  // until some later transition happened to move it, even though the café had
  // already accepted it. Same order-scoped room the status endpoint uses.
  io.to(`order:${req.params.orderId}`).emit('order_status_update', {
    businessId: req.params.id, orderId: req.params.orderId, status: 'pending',
  });
  res.json(orderWithIsoTimes(updated));
});

// ── Confirm payment (staff) ───────────────────────────────────────────────────
// POST /api/businesses/:id/orders/:orderId/confirm-payment
// One unified action for staff regardless of payment_method: for cash it's the
// only signal there is, so tapping it marks the order paid; for razorpay it's
// an acknowledgment on top of the automatic signature-verified payment_status
// (never overrides it — see db.confirmOrderPayment).
app.post('/api/businesses/:id/orders/:orderId/confirm-payment', requireAuth, requireBranchAccess, (req, res) => {
  const { orderId } = req.params;
  if (!db) return res.status(503).json({ error: 'DB not loaded' });
  const existing = db.getOrderById(orderId);
  if (!existing || existing.business_id !== req.params.id) {
    return res.status(404).json({ error: 'Order not found' });
  }
  const order = db.confirmOrderPayment(orderId);
  if (!order) return res.status(404).json({ error: 'Order not found' });

  db.logEvent(req.params.id, 'payment.confirmed', {
    customerPhone: order.customer_phone,
    actor: req.staff ? `staff:${req.staff.id}` : 'staff',
    metadata: { orderId, total: order.total, method: order.payment_method },
  });

  emitToBranch(req.params.id, 'payment_confirmed', { businessId: req.params.id, orderId });
  io.to(`order:${orderId}`).emit('payment_confirmed', { businessId: req.params.id, orderId });
  res.json(orderWithIsoTimes(order));
});

// ── Create Razorpay order ─────────────────────────────────────────────────────
// POST /api/businesses/:id/orders/:orderId/razorpay
app.post('/api/businesses/:id/orders/:orderId/razorpay', async (req, res) => {
  const { keyId, keySecret } = getRazorpayConfig(req.params.id);
  if (!keyId || !keySecret) {
    return res.status(503).json({ error: 'Razorpay not configured', cashOnly: true });
  }
  const order = db ? db.getOrderById(req.params.orderId) : null;
  if (!order || order.business_id !== req.params.id) return res.status(404).json({ error: 'Order not found' });

  try {
    const razorpay = new (require('razorpay'))({ key_id: keyId, key_secret: keySecret });
    const rzpOrder = await razorpay.orders.create({
      amount:   Math.round(order.total * 100),   // paise
      currency: 'INR',
      receipt:  req.params.orderId,
      notes:    { businessId: req.params.id, customerName: order.customer_name },
    });
    if (db) db.updateOrderPayment(req.params.orderId, {
      paymentStatus: 'pending', paymentMethod: 'razorpay', razorpayOrderId: rzpOrder.id
    });
    res.json({ razorpayOrderId: rzpOrder.id, amount: rzpOrder.amount, currency: rzpOrder.currency,
      keyId });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Verify Razorpay payment ───────────────────────────────────────────────────
// POST /api/businesses/:id/orders/:orderId/verify-payment
app.post('/api/businesses/:id/orders/:orderId/verify-payment', (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
  const { keyId, keySecret } = getRazorpayConfig(req.params.id);
  if (!keyId || !keySecret) return res.status(503).json({ error: 'Razorpay not configured' });
  if (!db) return res.status(503).json({ error: 'DB not loaded' });

  const order = db.getOrderById(req.params.orderId);
  if (!order || order.business_id !== req.params.id) {
    return res.status(404).json({ error: 'Order not found' });
  }
  // A valid signature only proves *some* payment happened with this café's
  // key — it must also match the razorpay_order_id this specific order was
  // issued at creation time (POST .../razorpay above), otherwise a signature
  // captured from one (cheap) order could be replayed to mark any other
  // order on this café "paid" for free.
  if (!order.razorpay_order_id || order.razorpay_order_id !== razorpay_order_id) {
    return res.status(400).json({ error: 'Payment does not match this order' });
  }

  const crypto = require('crypto');
  const expectedSig = crypto.createHmac('sha256', keySecret)
    .update(razorpay_order_id + '|' + razorpay_payment_id)
    .digest('hex');

  if (expectedSig !== razorpay_signature) {
    return res.status(400).json({ error: 'Payment signature mismatch' });
  }

  if (db) {
    db.updateOrderPayment(req.params.orderId, {
      paymentStatus: 'paid', paymentMethod: 'razorpay',
      razorpayOrderId: razorpay_order_id, razorpayPaymentId: razorpay_payment_id
    });
    db.updateOrderStatus(req.params.orderId, 'confirmed');
    syncOrderStock(req.params.id, req.params.orderId, 'confirmed');
    const paidOrder = db.getOrderById(req.params.orderId);
    db.logEvent(req.params.id, 'payment.paid', {
      customerPhone: paidOrder?.customer_phone, actor: 'customer',
      metadata: { orderId: req.params.orderId, total: paidOrder?.total, method: 'razorpay' },
    });
  }

  emitToBranch(req.params.id, 'payment_confirmed', { businessId: req.params.id, orderId: req.params.orderId });
  io.to(`order:${req.params.orderId}`).emit('payment_confirmed', { businessId: req.params.id, orderId: req.params.orderId });
  res.json({ success: true });
});

// ── Revenue stats ─────────────────────────────────────────────────────────────
// GET /api/businesses/:id/revenue
app.get('/api/businesses/:id/revenue', requireAuth, requireBranchAccess, (req, res) => {
  if (!db) return res.status(503).json({ error: 'DB not loaded' });
  const stats  = db.getRevenueStats(req.params.id);
  const daily  = db.getDailyRevenue(req.params.id, 14);
  const topItems = db.getTopItems(req.params.id, 5);
  res.json({ stats, daily, topItems });
});

// ── Razorpay config (for frontend) ───────────────────────────────────────────
// GET /api/razorpay-config/:id — per-café: which key (if any) that café's
// customers should pay to. No secret ever returned here.
app.get('/api/razorpay-config/:id', (req, res) => {
  const { keyId, keySecret } = getRazorpayConfig(req.params.id);
  res.json({
    enabled: !!(keyId && keySecret),
    keyId: keyId || null,
  });
});

// GET /api/tax-config/:id — public, unauthenticated: the GST rate and whether menu
// prices already include it, so the customer ordering pages show the same total the
// server charges (orderTax/orderTotal in data/invoice.js).
app.get('/api/tax-config/:id', (req, res) => {
  const b = getBillingSettings(req.params.id);
  res.json({ gstRate: Number(b.gstRate) || 0, pricesIncludeTax: !!b.pricesIncludeTax });
});

// GET /api/delivery-config/:id — public, unauthenticated: tells the customer
// ordering page whether this café delivers, what it charges, and its minimum.
// `requireApproval` is deliberately withheld — whether an order gets vetted is
// the café's internal business, not something a customer needs to know.
app.get('/api/delivery-config/:id', (req, res) => {
  const d = getDeliverySettings(req.params.id);
  res.json({
    enabled: !!d.enabled,
    fee: d.fee,
    freeAbove: d.freeAbove,
    minOrderValue: d.minOrderValue,
    areaNote: d.areaNote,
  });
});


// The unauthenticated GET /api/setup/seed-owner endpoint that used to live here
// was removed in Phase 0: it reset every owner password to a known default
// ("cafe1234") for anyone who requested the URL. Owner seeding happens safely at
// boot via auth.seedOwnerIfNeeded(); password resets go through
// PUT /api/admin/staff/:id/password (agency_admin only).

};
