'use strict';
// Bill (invoice) maths and numbering for café billing. Pure functions, no I/O:
// data/routes/invoices.js and data/routes/orders.js call these, data/db.js stores
// the result.

// GST slabs a café can pick. Restaurant service is 5% for almost every café;
// 0% is for cafés that aren't GST-registered (or are on the composition scheme),
// which may not charge their customers GST at all.
const GST_RATES = [0, 5, 12, 18];

// SAC code for "restaurant services" (cafés, eating places, takeaway, delivery).
const SAC_RESTAURANT = '996331';

// 2-digit state code, PAN (5 letters, 4 digits, 1 letter), entity number,
// a literal Z, then a check character.
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Indian financial year (1 April to 31 March) of a date, in server-local time
// (server.js pins TZ to Asia/Kolkata): 2 Dec 2026 → '2026-27', 31 Mar 2027 → '2026-27'.
function financialYear(date = new Date()) {
  const startYear = date.getMonth() >= 3 ? date.getFullYear() : date.getFullYear() - 1;
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
}

// ('INV', '2026-27', 7) → 'INV/26-27/0007'. GST rules: unique, consecutive within
// the financial year, at most 16 characters. A prefix of up to 4 characters keeps
// every number up to seq 99999 within that limit.
function formatInvoiceNo(prefix, fy, seq) {
  return `${prefix}/${fy.slice(2)}/${String(seq).padStart(4, '0')}`;
}

// GST on an order's goods value (after discounts). With prices exclusive of tax it
// is added on top; with prices that already include it, it is the part of the
// price that was tax. `goods * (rate / 100)` keeps the 5% default byte-identical
// to the formula orders were always priced with (`goods * 0.05`).
function orderTax(goods, { gstRate, pricesIncludeTax } = {}) {
  const rate = Number(gstRate) || 0;
  if (!(rate > 0)) return 0;
  const tax = pricesIncludeTax ? goods * rate / (100 + rate) : goods * (rate / 100);
  return parseFloat(tax.toFixed(2));
}

// The order total for a goods value: tax is added only when prices exclude it.
function orderTotal(goods, tax, deliveryFee, { pricesIncludeTax } = {}) {
  return parseFloat((goods + (pricesIncludeTax ? 0 : tax) + (deliveryFee || 0)).toFixed(2));
}

// The rate a bill prints, derived from the amounts actually charged so the label
// always matches the numbers. Snaps to the nearest slab when it's a rounding hair
// away (₹333 at 5% is ₹16.65 tax, which is 4.9999…%).
function effectiveRate(tax, taxable) {
  if (!(taxable > 0) || !(tax > 0)) return 0;
  const rate = (tax / taxable) * 100;
  const slab = GST_RATES.find((r) => Math.abs(r - rate) < 0.1);
  return slab !== undefined ? slab : round2(rate);
}

// Combine one or more stored orders into the numbers a bill prints. Uses each
// order's stored amounts (what the customer was actually quoted), never today's
// menu or settings. Identical lines across orders (same item, price and item
// discount) merge into one line.
function buildBill(orders, { roundOff = true } = {}) {
  const lines = [];
  let subtotal = 0, discount = 0, tax = 0, deliveryFee = 0, total = 0;
  for (const o of orders) {
    subtotal += Number(o.subtotal) || 0;
    discount += Number(o.discount) || 0;
    tax += Number(o.tax) || 0;
    deliveryFee += Number(o.delivery_fee) || 0;
    total += Number(o.total) || 0;
    for (const it of o.items || []) {
      const price = Number(it.price) || 0;
      const itemDiscount = Number(it.discount) || 0;
      const qty = Math.max(1, parseInt(it.qty, 10) || 1);
      const same = lines.find((l) => String(l.id) === String(it.id) && l.price === price && l.discount === itemDiscount);
      if (same) same.qty += qty;
      else lines.push({ id: it.id, name: String(it.name || 'Item'), price, discount: itemDiscount, qty });
    }
  }
  const exact = round2(total);
  const grand = roundOff ? Math.round(exact) : exact;
  const taxRounded = round2(tax);
  const taxable = round2(exact - taxRounded - deliveryFee);
  const cgst = round2(taxRounded / 2);
  return {
    items: lines.map((l) => ({ ...l, amount: round2(l.price * l.qty) })),
    subtotal: round2(subtotal),
    discount: round2(discount),
    taxable,
    gstRate: effectiveRate(taxRounded, taxable),
    cgst,
    sgst: round2(taxRounded - cgst),
    tax: taxRounded,
    deliveryFee: round2(deliveryFee),
    roundOff: round2(grand - exact),
    total: grand,
  };
}

module.exports = {
  GST_RATES, SAC_RESTAURANT, GSTIN_RE,
  round2, financialYear, formatInvoiceNo, orderTax, orderTotal, effectiveRate, buildBill,
};
