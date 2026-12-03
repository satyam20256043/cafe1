// ═══════════════════════════════════════════════════════════════════════════
// Zordical receipts — customer bill and kitchen order ticket (KOT), laid out for
// 58mm or 80mm thermal paper. Prints through the browser's own print dialog, so it
// works with any printer the device can already print to (USB or Bluetooth
// thermal, or an ordinary printer).
//
// To print without the dialog on a counter or kitchen PC, start Chrome with
// --kiosk-printing: every print then goes straight to the default printer.
//
// Paper width is per device (localStorage), since the counter and the kitchen
// printers are often different. API: ZPrint.bill(invoice), ZPrint.kot(order, opts),
// ZPrint.test(seller), ZPrint.getPaper(), ZPrint.setPaper('58'|'80').
// ═══════════════════════════════════════════════════════════════════════════
(function () {
  'use strict';
  const PAPER_KEY = 'zd_paper_width';
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const money = (n) => (Number(n) || 0).toFixed(2);
  const TYPES = { dine_in: 'Dine-in', takeaway: 'Takeaway', delivery: 'Delivery' };
  const METHODS = { cash: 'Cash', upi: 'UPI', card: 'Card', online: 'Online', mixed: 'Mixed' };

  function getPaper() {
    try { return localStorage.getItem(PAPER_KEY) === '58' ? '58' : '80'; } catch (e) { return '80'; }
  }
  function setPaper(w) {
    try { localStorage.setItem(PAPER_KEY, w === '58' ? '58' : '80'); } catch (e) { /* private mode: default 80mm */ }
  }

  function css(paper) {
    const narrow = paper === '58';
    return `@page{margin:0}
html,body{margin:0;padding:0;background:#fff}
body{width:${narrow ? 48 : 72}mm;padding:3mm ${narrow ? 2 : 3}mm 6mm;font:${narrow ? 11 : 12}px/1.35 'Courier New',ui-monospace,monospace;color:#000}
.c{text-align:center}.r{text-align:right}.b{font-weight:700}
.big{font-size:${narrow ? 13 : 15}px}.huge{font-size:${narrow ? 17 : 21}px;line-height:1.2}
hr{border:0;border-top:1px dashed #000;margin:5px 0}
table{width:100%;border-collapse:collapse}td{vertical-align:top;padding:1px 0}
td.n{text-align:right;white-space:nowrap;padding-left:4px}
.sub{font-size:${narrow ? 9.5 : 10.5}px}
.stamp{border:2px solid #000;text-align:center;font-weight:700;padding:2px;margin:4px 0}`;
  }

  const docHtml = (bodyHtml, paper) =>
    `<!DOCTYPE html><html><head><meta charset="utf-8"><title>&#8203;</title><style>${css(paper)}</style></head><body>${bodyHtml}</body></html>`;

  // One print at a time: a second print while a dialog is open would be lost.
  let queue = Promise.resolve();
  function printDoc(bodyHtml) {
    const paper = getPaper();
    queue = queue.then(() => new Promise((resolve) => {
      const frame = document.createElement('iframe');
      frame.setAttribute('aria-hidden', 'true');
      frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
      document.body.appendChild(frame);
      const doc = frame.contentDocument;
      doc.open();
      doc.write(docHtml(bodyHtml, paper));
      doc.close();
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        setTimeout(() => { frame.remove(); resolve(); }, 300);
      };
      frame.contentWindow.addEventListener('afterprint', finish);
      setTimeout(finish, 120000); // never let a stuck dialog block every later print
      setTimeout(() => {
        try { frame.contentWindow.focus(); frame.contentWindow.print(); }
        catch (e) { console.error('[print]', e); finish(); }
      }, 60);
    }));
    return queue;
  }

  const fmtDate = (iso) => {
    const d = iso ? new Date(iso) : new Date();
    return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) + ' ' +
      d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
  };
  const row = (label, value, cls) => `<tr class="${cls || ''}"><td style="white-space:nowrap">${label}</td><td class="n">${value}</td></tr>`;

  function sellerHead(s) {
    return `<div class="c b big">${esc(s.name || 'Café')}</div>` +
      (s.address ? `<div class="c sub">${esc(s.address)}</div>` : '') +
      (s.phone ? `<div class="c sub">Ph: ${esc(s.phone)}</div>` : '') +
      (s.gstin ? `<div class="c sub">GSTIN: ${esc(s.gstin)}</div>` : '') +
      (s.fssai ? `<div class="c sub">FSSAI Lic. No: ${esc(s.fssai)}</div>` : '');
  }

  function billHtml(inv) {
    const s = inv.seller || {};
    const tax = Number(inv.tax) || 0;
    const title = s.gstin && tax > 0 ? 'TAX INVOICE' : s.gstin ? 'BILL OF SUPPLY' : 'BILL';
    // Print the rate only when it's a real slab. A bill combining orders taxed at
    // different rates (the café changed its GST while a table was open) has a
    // blended effective rate that no item was charged, so show amounts only.
    const slab = [5, 12, 18].includes(Number(inv.gst_rate)) ? Number(inv.gst_rate) : 0;
    const rate = slab ? ` @${slab / 2 % 1 ? (slab / 2).toFixed(1) : slab / 2}%` : '';
    const where = [TYPES[inv.order_type] || '', inv.table_no ? `Table ${esc(inv.table_no)}` : ''].filter(Boolean).join(' · ');
    const name = inv.customer_name && !/^(walk-?in|guest|customer)/i.test(inv.customer_name) ? esc(inv.customer_name) : '';

    let h = sellerHead(s) + '<hr>' +
      `<div class="c b">${title}</div>` +
      (inv.status === 'cancelled' ? '<div class="stamp">CANCELLED</div>' : '') +
      `<table>${row('Bill No', `<span class="b">${esc(inv.invoice_no)}</span>`)}${row('Date', esc(fmtDate(inv.created_at)))}</table>` +
      (where ? `<div>${where}</div>` : '') + (name ? `<div>Customer: ${name}</div>` : '') + '<hr>' +
      `<table><tr class="b"><td>Item</td><td class="n">Qty</td><td class="n">Amount</td></tr>`;
    for (const it of inv.items || []) {
      h += `<tr><td>${esc(it.name)}${it.qty > 1 ? `<div class="sub">@ ${money(it.price)}</div>` : ''}</td>` +
        `<td class="n">${esc(it.qty)}</td><td class="n">${money(it.amount)}</td></tr>`;
    }
    h += '</table><hr><table>' + row('Subtotal', money(inv.subtotal));
    if (inv.discount > 0) h += row('Discount', '-' + money(inv.discount));
    if (!inv.prices_include_tax) {
      if (tax > 0) h += row('Taxable value', money(inv.taxable)) + row(`CGST${rate}`, money(inv.cgst)) + row(`SGST${rate}`, money(inv.sgst));
    }
    if (inv.delivery_fee > 0) h += row('Delivery', money(inv.delivery_fee));
    if (inv.round_off) h += row('Round off', (inv.round_off > 0 ? '+' : '') + money(inv.round_off));
    h += `</table><hr><table>${row('TOTAL', '₹' + money(inv.total), 'b huge')}</table><hr>`;
    if (inv.prices_include_tax && tax > 0) {
      h += `<div class="sub">Prices include GST. Taxable ${money(inv.taxable)}, CGST${rate} ${money(inv.cgst)}, SGST${rate} ${money(inv.sgst)}</div>`;
    }
    h += inv.payment_status === 'paid'
      ? `<div class="c b">PAID · ${esc(METHODS[inv.payment_method] || inv.payment_method || '')}</div>`
      : '<div class="c b">PAYMENT DUE</div>';
    if (s.gstin && tax > 0) h += '<div class="c sub">SAC 996331 · Restaurant service</div>';
    if (s.gstin && !(tax > 0)) h += '<div class="c sub">Composition taxable person, not eligible to collect tax on supplies</div>';
    if (s.footer) h += `<div class="c" style="margin-top:6px">${esc(s.footer)}</div>`;
    if (inv.created_by) h += `<div class="c sub">Billed by ${esc(inv.created_by)}</div>`;
    return h;
  }

  function kotHtml(order, opts) {
    opts = opts || {};
    let items = order.items;
    if (typeof items === 'string') { try { items = JSON.parse(items); } catch (e) { items = []; } }
    const id = String(order.id || '').replace('ord_', '').slice(-6).toUpperCase();
    const type = order.order_type || order.orderType || 'dine_in';
    const table = order.table_no || order.tableNo;
    const where = type === 'dine_in' ? (table ? `TABLE ${esc(table)}` : 'DINE-IN') : esc((TYPES[type] || type).toUpperCase());
    const notes = order.notes || order.special_notes || '';
    return (opts.cafeName ? `<div class="c sub">${esc(opts.cafeName)}</div>` : '') +
      `<div class="c b huge">KOT</div><div class="c b huge">${where}</div>` +
      (opts.reprint ? '<div class="stamp">REPRINT</div>' : '') +
      `<div class="c">#${esc(id)} · ${esc(fmtDate(order.created_at))}</div>` +
      (order.customer_name || order.customerName ? `<div class="c">${esc(order.customer_name || order.customerName)}</div>` : '') +
      '<hr><table>' +
      (Array.isArray(items) ? items : []).map((i) =>
        `<tr class="big b"><td style="width:4ch">${esc(i.qty || 1)} x</td><td>${esc(i.name || 'Item')}</td></tr>`).join('') +
      '</table><hr>' + (notes ? `<div class="b">Note: ${esc(notes)}</div><hr>` : '');
  }

  window.ZPrint = {
    getPaper, setPaper,
    bill: (invoice) => printDoc(billHtml(invoice)),
    kot: (order, opts) => printDoc(kotHtml(order, opts)),
    // A sample bill with the café's real header, to check paper width and alignment.
    test: (seller) => printDoc(billHtml({
      seller: seller || {}, invoice_no: 'TEST', created_at: new Date().toISOString(), order_type: 'dine_in', table_no: '1',
      items: [{ name: 'Cappuccino', qty: 2, price: 120, amount: 240 }, { name: 'Veg Sandwich', qty: 1, price: 150, amount: 150 }],
      subtotal: 390, discount: 0, taxable: 390, gst_rate: 5, cgst: 9.75, sgst: 9.75, tax: 19.5, delivery_fee: 0,
      round_off: 0.5, total: 410, payment_status: 'paid', payment_method: 'upi', status: 'issued',
    }) + '<div class="stamp">TEST PRINT</div>'),
    // Full receipt page without printing, e.g. for an on-screen preview (iframe srcdoc).
    previewBill: (invoice, paper) => docHtml(billHtml(invoice), paper || getPaper()),
    previewKot: (order, opts, paper) => docHtml(kotHtml(order, opts), paper || getPaper()),
  };
})();
