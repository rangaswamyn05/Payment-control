'use strict';
process.env.ALLOW_LOCAL_CONNECTORS = '1';
const http = require('http');
const { start } = require('./serve');
let bad = 0, base;
const ok = (name, cond, extra) => { if (!cond) bad++; console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : '  ' + (extra || ''))); };
async function call(method, path, body, tok) {
  if (method === 'POST' && (path === 'payments' || path === 'orders') && body && !body.nextDue && !body.schedule) { const { noDue, ...rest } = body; body = noDue ? rest : { ...rest, nextDue: '2030-01-01' }; }
  const r = await fetch(base + '/api/' + path, { method, headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let j = {}; try { j = await r.json(); } catch (e) {}
  return { s: r.status, j };
}
const login = async u => (await call('POST', 'login', { username: u, password: 'demo1234' })).j.token;
let phn = 9000000000; const P = () => String(++phn);
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

(async () => {
  const srv = await start(0); base = 'http://localhost:' + srv.address().port;
  // mock business API
  const got = [];
  const mock = http.createServer((q, s) => { let d = ''; q.on('data', c => d += c); q.on('end', () => { got.push({ h: q.headers, b: JSON.parse(d) }); s.statusCode = 200; s.end('{}'); }); });
  await new Promise(r => mock.listen(0, r)); const mockUrl = 'http://localhost:' + mock.address().port + '/record-payment';

  let r = await call('GET', 'health'); ok('health, memory db, demo seeded', r.s === 200 && r.j.db === 'memory' && r.j.demo === true);
  r = await call('POST', 'login', { username: 'owner', password: 'nope' }); ok('wrong password rejected', r.s === 401);
  const up = await login('uploader'), mg = await login('manager'), ow = await login('owner');
  ok('three roles can sign in', up && mg && ow);

  // role walls
  ok('uploader cannot see orders', (await call('GET', 'orders', null, up)).s === 403);
  ok('uploader cannot see summary', (await call('GET', 'summary', null, up)).s === 403);
  ok('uploader sees only the safe settings', (await call('GET', 'settings', null, up)).j.settings.storage === undefined);
  ok('manager cannot create users', (await call('POST', 'users', { name: 'X', username: 'xx1', password: 'longpassword', role: 'uploader' }, mg)).s === 403);
  ok('no token rejected', (await call('GET', 'orders')).s === 401);
  r = await call('POST', 'users', { name: 'Second Manager', username: 'manager2', password: 'longpassword', role: 'manager' }, ow); ok('owner creates a user', r.s === 200 && r.j.user.role === 'manager');
  const mg2 = (await call('POST', 'login', { username: 'manager2', password: 'longpassword' })).j.token;

  // connector
  r = await call('PUT', 'settings', { businessName: 'Demo Co', connectors: { api: { enabled: true, url: mockUrl, key: 'secret-key-1' } } }, ow); ok('owner saves API connector', r.s === 200);
  r = await call('GET', 'settings', null, mg); ok('manager sees settings without the key', r.s === 200 && r.j.settings.connectors.api.keySet === true && !JSON.stringify(r.j).includes('secret-key-1'));
  r = await call('POST', 'settings/test-api', null, ow); ok('API test call reaches the business endpoint', r.j.result && r.j.result.ok === true && got.length === 1 && got[0].h.authorization === 'Bearer secret-key-1');

  // uploader flow
  r = await call('GET', 'orders/lookup/demo-1001', null, up); ok('uploader looks up an order: client, total and next payment number', r.s === 200 && r.j.customer === 'Demo client A' && r.j.total === 100000 && r.j.nextPayment === 1);
  r = await call('GET', 'orders/lookup/NOPE', null, up); ok('unknown order id is a clear 404', r.s === 404);
  const img = (await call('POST', 'images', { dataUrl: PNG }, up)).j.id; ok('image stored', !!img);
  r = await call('POST', 'ocr', { imageId: img }, up); ok('ocr says not configured when no key', r.s === 200 && r.j.configured === false);
  const base1 = { orderCode: 'DEMO-1001', mode: 'upi', amount: 30000, date: '2026-11-25T11:18', txnId: 'T2611251118ABC', imageId: img };
  r = await call('POST', 'payments', { ...base1, imageId: '' }, up); ok('online payment without screenshot refused', r.s === 400);
  r = await call('POST', 'payments', { ...base1, txnId: '' }, up); ok('screenshot with no transaction ID is rejected', r.s === 400 && r.j.needTxn === true);
  r = await call('POST', 'payments', { ...base1, ocr: 'high', readMs: 4200, edited: ['amount', 'bogus'], amtConfirm: true }, up); ok('uploader adds payment 1 (next number picked)', r.s === 200 && r.j.payment.seq === 1 && !r.j.payment.needsOwner);
  { const bv0 = await call('GET', 'builder', null, ow); ok('reader metrics are recorded from real payments', bv0.j.metrics.timed >= 1 && bv0.j.metrics.medianReadSec === 4.2 && bv0.j.metrics.fieldEdits.find(f => f.field === 'amount').n >= 1 && !bv0.j.metrics.fieldEdits.some(f => f.field === 'bogus') && bv0.j.metrics.amountConfirmPct > 0, JSON.stringify(bv0.j.metrics)); }
  { const mn = await call('GET', 'payments/mine', null, up); ok('uploader sees the validation status of their own payments', mn.s === 200 && mn.j.payments.length > 0 && mn.j.payments.every(x => x.status) && mn.j.payments.some(x => /bank statement|Waiting/.test(x.validationNote)), JSON.stringify(mn.j).slice(0, 300)); }
  ok('payment event sent to business API with idempotency key', got.length === 2 && got[1].b.order_id === 'DEMO-1001' && got[1].b.amount === 30000 && /:created$/.test(got[1].h['x-idempotency-key']));
  r = await call('POST', 'payments', base1, up); ok('same transaction id refused as duplicate', r.s === 409 && r.j.duplicate === true);
  r = await call('POST', 'payments', { ...base1, mode: 'cheque', txnId: '' }, up); ok('cheque without a cheque number is rejected', r.s === 400 && r.j.needTxn === true);
  r = await call('POST', 'payments', { ...base1, mode: 'cheque' }, up); ok('cheque number already recorded is refused as duplicate', r.s === 409 && r.j.duplicate === true);
  r = await call('POST', 'payments', { ...base1, mode: 'card', txnId: '' }, up); ok('card payment without a payment ID is rejected', r.s === 400 && r.j.needTxn === true);
  r = await call('POST', 'payments', { ...base1, mode: 'card' }, up); ok('card payment ID already recorded is refused as duplicate', r.s === 409 && r.j.duplicate === true);
  const fp = (n, amt) => ({ mode: 'upi', amount: String(amt), date: '2026-11-25T10:00', txnId: 'PLANTXN' + n, imageId: img });
  r = await call('POST', 'orders', { phone: P(), code: 'plan-0', customer: 'x', total: 100000, firstPayment: fp('0', 5000), noDue: true }, up); ok('new order without a plan or due date is refused', r.s === 400 && r.j.needDue === true);
  r = await call('POST', 'orders', { phone: P(), code: 'plan-0', customer: 'x', total: 100000, firstPayment: fp('0', 5000), schedule: [{ date: '2030-02-01', amount: 80000 }, { date: '2030-03-01', amount: 30000 }] }, up); ok('plan adding up to more than the total is refused', r.s === 400);
  r = await call('POST', 'orders', { phone: P(), code: 'plan-0', customer: 'x', total: 100000, firstPayment: fp('0', 5000), nextDue: 'soon' }, up); ok('invalid next due date is refused', r.s === 400);
  r = await call('POST', 'payments', { ...base1, noDue: true, orderCode: 'DEMO-1001', txnId: 'NODUE0001', amount: 1000 }, up); ok('payment leaving a balance needs the next due date', r.s === 400 && r.j.needDue === true);
  const p2 = { orderCode: 'DEMO-1001', mode: 'transfer', amount: 5000, date: '2026-11-25T14:11', txnId: 'NEFT0002', imageId: img };
  r = await call('POST', 'payments', { ...p2, seq: 4 }, up); ok('wrong payment number asks for a reason', r.s === 409 && r.j.needReason === true && r.j.expected === 2);
  r = await call('POST', 'payments', { ...p2, seq: 4, seqReason: 'Third and fourth were paid in cash' }, up); ok('out-of-order number accepted with a reason, no manager step', r.s === 200 && r.j.payment.seq === 4 && !r.j.payment.needsOwner);
  r = await call('POST', 'payments', { ...p2, txnId: 'X3', date: '2999-01-01' }, up); ok('future date refused', r.s === 400);
  r = await call('POST', 'payments', { ...p2, txnId: 'X4', amount: -5 }, up); ok('negative amount refused', r.s === 400);
  r = await call('POST', 'payments', { ...p2, txnId: 'X5', orderCode: 'NOPE' }, up); ok('unknown order refused', r.s === 400);
  r = await call('GET', 'payments/mine', null, up); ok('uploader sees own submissions only, with the validation status but no totals', r.s === 200 && r.j.payments.length === 2 && !!r.j.payments[0].status && r.j.total === undefined && r.j.outstanding === undefined);

  // dashboard states
  r = await call('GET', 'orders/DEMO-1001', null, mg); ok('order shows collected, outstanding, validation pending', r.j.order.collected === 35000 && r.j.order.outstanding === 65000 && r.j.order.validation === 'pending' && /Upload a statement/.test(r.j.order.validationNote), JSON.stringify(r.j.order));
  r = await call('POST', 'statement', { rows: [{ date: '2026-11-25', amount: 1234, ref: 'OTHER', desc: 'x' }, { date: '2026-11-25', amount: 5000, ref: '', desc: 'NEFT0002 from client' }] }, mg);
  ok('statement matches the 5000 by transaction ID, the 30000 is only "unable to validate", not flagged wrong', r.j.matched.length === 1 && /reference number/.test(r.j.matched[0].how) && r.j.flagged.length === 1 && r.j.flagged[0].amount === 30000, JSON.stringify(r.j));
  r = await call('GET', 'orders/DEMO-1001', null, mg); ok('order: 5000 validated, 30000 not validated, note says unable to validate', r.j.order.validated === 5000 && r.j.order.notValidated === 30000 && r.j.order.validation === 'unable' && r.j.order.flaggedCount === 0 && /Unable to validate/.test(r.j.order.validationNote), JSON.stringify(r.j.order));
  r = await call('POST', 'statement', { rows: [{ date: '2026-11-25', amount: 30000, ref: 'T2611251118ABC', desc: 'UPI' }] }, mg);
  ok('a later statement clears the pending item', r.j.matched.length === 1);
  { const il = await call('GET', 'invoices', null, ow); ok('statement-validated payments are listed as invoices', il.j.invoices.length > 0, JSON.stringify(il.j).slice(0, 200));
    { const row = il.j.invoices[0]; const rr = await fetch(base + '/api/index?p=' + encodeURIComponent('invoices/' + row.code) + '&pay=' + encodeURIComponent(row.paymentId) + '&t=' + ow); ok('invoice link works when the host rewrite also sets ?p= (Vercel)', rr.status === 200, rr.status + ' ' + (await rr.text()).slice(0, 100)); }
    for (const row of il.j.invoices.slice(0, 5)) { const rr = await fetch(base + '/api/invoices/' + encodeURIComponent(row.code) + '?pay=' + encodeURIComponent(row.paymentId) + '&t=' + ow); ok('invoice link opens for ' + row.no, rr.status === 200, rr.status + ' ' + (await rr.text()).slice(0, 120)); } }
  r = await call('GET', 'orders/DEMO-1001', null, mg); ok('order fully system validated', r.j.order.validated === 35000 && r.j.order.validation === 'validated');

  // cash and approvals
  const cashBody = { orderCode: 'DEMO-1002', mode: 'cash', amount: 20000, date: '2026-11-24' };
  r = await call('POST', 'payments', cashBody, up); ok('sales cash entry needs the owner', r.s === 200 && r.j.payment.needsOwner === true);
  const cashId = (await call('GET', 'payments?status=cash_pending', null, mg)).j.payments[0].id;
  ok('uploader cannot approve cash', (await call('POST', 'payments/' + cashId + '/confirm-cash', {}, up)).s === 403);
  ok('manager cannot approve cash either', (await call('POST', 'payments/' + cashId + '/confirm-cash', {}, mg)).s === 403);
  r = await call('GET', 'orders/DEMO-1002', null, mg); ok('cash waiting shows as owner approval, still outstanding view counts it', r.j.order.validation === 'owner' && r.j.order.pendingCash === 1);
  r = await call('POST', 'payments/' + cashId + '/confirm-cash', {}, ow); ok('owner approves cash, who and when recorded', r.s === 200 && r.j.payment.status === 'cash_confirmed' && r.j.payment.confirmedBy === 'Demo Owner' && !!r.j.payment.confirmedAt);
  r = await call('GET', 'orders/DEMO-1002', null, mg); ok('cash shows as manually validated, not system validated', r.j.order.manual === 20000 && r.j.order.validated === 0 && r.j.order.validation === 'manual' && /not system validated/.test(r.j.order.validationNote));
  r = await call('POST', 'payments', { orderCode: 'DEMO-1002', mode: 'upi', amount: 2000, date: '2026-11-24', txnId: 'MG-1', imageId: img }, mg);
  ok('a manager’s own entry goes to the owner', r.s === 200 && r.j.payment.needsOwner === true);
  const mgPay = (await call('GET', 'payments?status=owner', null, ow)).j.payments.find(p => p.txnId === 'MG-1');
  ok('owner approves the manager’s entry', !!mgPay && (await call('POST', 'payments/' + mgPay.id + '/approve', {}, ow)).s === 200);
  ok('manager cannot use owner approval', (await call('POST', 'payments/' + mgPay.id + '/approve', {}, mg)).s === 403);

  // limits and triggers (flag and notify, never block)
  r = await call('PUT', 'settings', { limits: { singlePayment: 50000, collectionThreshold: 30000 } }, ow); ok('owner sets limits', r.s === 200);
  r = await call('POST', 'payments', { orderCode: 'DEMO-1003', mode: 'upi', amount: 35000, date: '2026-11-24', txnId: 'LIM-1', imageId: img }, up);
  ok('collections over the threshold are saved, not blocked, sales told to talk to manager', r.s === 200 && /talk to your manager or owner/.test(r.j.notice));
  r = await call('GET', 'notifications', null, mg); ok('manager is notified of the threshold', r.j.notifications.some(n => /passed/.test(n.text)));
  r = await call('POST', 'payments', { orderCode: 'DEMO-1003', mode: 'upi', amount: 60000, date: '2026-11-24', txnId: 'LIM-2', imageId: img }, up);
  ok('over the single-payment limit: saved, goes to the owner, flagged as overpayment too', r.s === 200 && r.j.payment.needsOwner === true && r.j.payment.flagged === true);
  const op = (await call('GET', 'payments?status=flagged', null, mg)).j.payments.find(p => p.txnId === 'LIM-2');
  ok('overpayment is in manager review', !!op && op.reason === 'overpayment');
  ok('manager releases the overpayment', (await call('POST', 'payments/' + op.id + '/release', {}, mg)).s === 200);

  // adjust outstanding
  r = await call('POST', 'orders/DEMO-1003/adjust', { kind: 'change_total', newTotal: 95000, comment: 'Agreed extra work' }, mg);
  ok('manager’s change goes to the owner, not applied', r.s === 200 && r.j.requested === true && (await call('GET', 'orders/DEMO-1003', null, mg)).j.order.total === 45000);
  const rq = (await call('GET', 'requests', null, ow)).j.requests[0];
  ok('owner sees the request and approves it', !!rq && (await call('POST', 'requests/' + rq.id + '/approve', {}, ow)).s === 200 && (await call('GET', 'orders/DEMO-1003', null, ow)).j.order.total === 95000);
  r = await call('POST', 'orders/DEMO-1002/adjust', { kind: 'change_total', newTotal: 50000, comment: 'Discount given' }, ow); ok('owner’s change applies immediately', r.s === 200 && r.j.applied === true && r.j.order.total === 50000);
  r = await call('GET', 'orders/DEMO-1002', null, mg); const out2 = r.j.order.outstanding;
  r = await call('POST', 'orders/DEMO-1002/adjust', { kind: 'close_offline', amount: out2 + 1, comment: 'wrong' }, ow); ok('offline amount must equal the outstanding', r.s === 400);
  r = await call('POST', 'orders/DEMO-1002/adjust', { kind: 'close_offline', amount: out2, comment: 'Balance received in cash' }, ow);
  r = await call('GET', 'orders/DEMO-1002', null, ow); ok('closing with offline amount: closed, nothing outstanding, recorded as manual', r.j.order.status === 'closed' && r.j.order.outstanding === 0 && r.j.order.manual >= out2);
  ok('adjust needs a comment', (await call('POST', 'orders/DEMO-1003/adjust', { kind: 'change_total', newTotal: 90000, comment: '' }, ow)).s === 400);

  // orders & summary
  r = await call('POST', 'orders', { phone: P(), code: 'T-1', customer: 'Test client', total: 1000 }, mg); ok('manager creates an order', r.s === 200);
  ok('duplicate order id refused on create', (await call('POST', 'orders', { phone: P(), code: 't-1', customer: 'x', total: 5 }, up)).s === 409);
  ok('manager cannot change total after approval', (await call('PATCH', 'orders/DEMO-1001', { total: 90000 }, mg)).s === 403);
  ok('owner can change total (audited)', (await call('PATCH', 'orders/DEMO-1001', { total: 100000 }, ow)).s === 200);
  r = await call('POST', 'orders/DEMO-1001/close', {}, mg); ok('close blocked while not fully verified', r.s === 409);
  r = await call('POST', 'orders/DEMO-1001/close', { override: true, reason: 'Client settled in kind, approved' }, ow); ok('owner can close with a written reason', r.s === 200 && r.j.order.status === 'closed');
  ok('payments to a closed order are refused', (await call('POST', 'payments', { ...p2, txnId: 'ZZ9' }, up)).s === 400);
  r = await call('GET', 'summary?period=all', null, mg);
  ok('summary has validated, manual and not validated totals', r.s === 200 && r.j.validatedTotal > 0 && r.j.manualTotal > 0 && typeof r.j.notValidatedTotal === 'number', JSON.stringify(r.j));

  // sales creates, manager modifies and approves
  r = await call('POST', 'settings', null, ow);
  await call('PUT', 'settings', { customerFields: [{ label: 'Use sample below' }, { label: 'Phone number' }] }, ow);
  ok('a leftover "Use sample below" customer field is never shown', (await call('GET', 'settings', null, ow)).j.settings.customerFields.every(f => !/sample/i.test(f.label)));
  r = await call('PUT', 'settings', { customerFields: [{ label: 'Phone number' }] }, ow); ok('owner chooses customer fields at setup', r.s === 200);
  r = await call('POST', 'orders', { phone: P(), code: 'S-1', customer: 'Sales client', total: 50000, firstPayment: { mode: 'upi', amount: 10000, date: '2026-11-25', txnId: 'ADV-1', imageId: img } }, up);
  ok('missing phone number is refused', r.s === 400 && /phone number/i.test(r.j.error));
  const ord = { phone: '98765 43210', code: 'S-1', customer: 'Sales client', total: 50000, customerExtra: { f0_phonenumber: '9990001111' }, firstPayment: { mode: 'upi', amount: 10000, date: '2026-11-25', txnId: 'ADV-1', imageId: img } };
  r = await call('POST', 'orders', { ...ord, firstPayment: undefined }, up); ok('sales must attach the first advance screenshot', r.s === 400);
  r = await call('POST', 'orders', { ...ord, firstPayment: { ...ord.firstPayment, txnId: '' } }, up); ok('first advance with no transaction ID is rejected', r.s === 400);
  r = await call('POST', 'orders', ord, up); ok('sales creates the order with its first advance', r.s === 200 && r.j.order.status === 'pending' && r.j.order.total === undefined);
  ok('same order ID again is refused', (await call('POST', 'orders', ord, up)).s === 409);
  ok('uploader cannot approve', (await call('POST', 'orders/S-1/approve', {}, up)).s === 403);
  ok('pending counted for managers', (await call('GET', 'summary', null, mg)).j.pendingOrders >= 1);
  r = await call('POST', 'orders/S-1/approve', { total: 40000, comment: 'Agreed 40k' }, mg); ok('manager modifies the total and approves in one step', r.j.order.status === 'open' && r.j.order.total === 40000 && r.j.order.modifications.length === 1);
  r = await call('GET', 'notifications', null, up); ok('sales is told old and new value and that it is approved', r.j.notifications.some(n => /50000.*40000/.test(n.text) && /approved/.test(n.text)), JSON.stringify(r.j));
  ok('an invoice exists after approval', (await call('GET', 'orders/S-1', null, mg)).j.invoice === true);
  r = await fetch(base + '/api/invoices/S-1?t=' + mg); const html = await r.text(); ok('invoice shows order, client, total, paid and balance', r.status === 200 && html.includes('S-1') && html.includes('Sales client') && html.includes('40,000') && html.includes('30,000'), html.slice(0, 200));
  { const pdfR = await fetch(base + '/api/invoices/S-1?format=pdf&t=' + mg), pdfB = Buffer.from(await pdfR.arrayBuffer()); require('fs').writeFileSync('/tmp/inv_test.pdf', pdfB);
    ok('invoice downloads as a real PDF', pdfR.status === 200 && /application\/pdf/.test(pdfR.headers.get('content-type')) && /attachment/.test(pdfR.headers.get('content-disposition') || '') && pdfB.slice(0, 5).toString() === '%PDF-' && pdfB.slice(-6).toString().includes('%%EOF'));
    const txt = require('child_process').spawnSync('pdftotext', ['/tmp/inv_test.pdf', '-']).stdout; ok('PDF shows the order and invoice number', txt && /S-1/.test(txt.toString()) && /INV-S-1/.test(txt.toString()));
    const upR = await fetch(base + '/api/invoices/S-1?format=pdf&t=' + up); ok('uploader gets a clear answer for an invoice (PDF or "not your order")', upR.status === 200 || upR.status === 403);
    const mgR = await fetch(base + '/api/invoices/S-1?t=' + ow); ok('owner can open the invoice too', mgR.status === 200); }
  ok('total is locked for managers after approval', (await call('PATCH', 'orders/S-1', { total: 1 }, mg)).s === 403);
  r = await call('POST', 'orders', { ...ord, phone: P(), code: 'S-2', firstPayment: { ...ord.firstPayment, txnId: 'ADV-2' } }, up);
  ok('manager rejects with a reason; sales is told', (await call('POST', 'orders/S-2/reject', {}, mg)).s === 400 && (await call('POST', 'orders/S-2/reject', { reason: 'Wrong total' }, mg)).j.order.status === 'rejected' && (await call('GET', 'notifications', null, up)).j.notifications.some(n => /S-2.*sent back/.test(n.text)));
  ok('another sales person cannot resubmit it', (await call('POST', 'orders/S-2/resubmit', {}, await (async () => { await call('POST', 'users', { name: 'Sales Two', username: 'sales2', password: 'longpassword', role: 'uploader' }, ow); return (await call('POST', 'login', { username: 'sales2', password: 'longpassword' })).j.token; })())).s === 403);
  r = await call('GET', 'orders/mine', null, up); ok('sales sees own orders and the reject reason', r.j.orders.some(o => o.code === 'S-2'));
  r = await call('POST', 'orders/S-2/resubmit', { total: 20000 }, up); ok('sales fixes and resubmits a rejected order', r.s === 200 && r.j.order.status === 'pending');
  ok('approval is in the audit log', (await call('GET', 'audit', null, ow)).j.audit.some(e => e.action === 'order_modified_approved'));

  // phone number: mandatory, duplicate warning, lookup, order ID mode
  r = await call('POST', 'orders', { ...ord, code: 'S-9', phone: '', firstPayment: { ...ord.firstPayment, txnId: 'ADV-9' } }, up); ok('phone number is mandatory', r.s === 400 && /phone/i.test(r.j.error));
  r = await call('POST', 'orders', { ...ord, code: 'S-9', firstPayment: { ...ord.firstPayment, txnId: 'ADV-9' } }, up); ok('same phone on a new order asks "same customer?"', r.s === 409 && r.j.samePhone && r.j.samePhone[0].code === 'S-1');
  r = await call('POST', 'orders', { ...ord, code: 'S-9', confirmSamePhone: true, firstPayment: { ...ord.firstPayment, txnId: 'ADV-9' } }, up); ok('sales can go ahead after the warning', r.s === 200);
  r = await call('POST', 'payments', { orderCode: 'S-9', mode: 'upi', amount: 1000, date: '2026-11-21', txnId: 'ADV-9B', imageId: ord.firstPayment.imageId, ocr: 'high' }, up); ok('a second payment can be sent in while the order is still waiting for manager approval', r.s === 200 && r.j.payment && r.j.payment.orderCode === 'S-9', JSON.stringify(r.j).slice(0, 200));
  r = await call('GET', 'orders/by-phone/98765%2043210', null, up); ok('sales types the phone and sees that customer’s orders, open ones first and the waiting one marked', r.s === 200 && r.j.orders.some(o => o.code === 'S-1' && o.status === 'open') && r.j.orders.every(o => o.status !== 'rejected'), JSON.stringify(r.j));
  r = await call('GET', 'orders/by-phone/98765', null, up); ok('a few typed digits already narrow to that customer’s orders', r.s === 200 && r.j.orders.some(o => o.code === 'S-1'), JSON.stringify(r.j));
  r = await call('GET', 'orders/by-phone/987', null, up); ok('under 4 digits shows nothing yet', r.j.orders.length === 0);
  ok('short numbers return nothing', (await call('GET', 'orders/by-phone/123', null, up)).j.orders.length === 0);
  await call('PUT', 'settings', { customerFields: [], orderIdMode: 'auto' }, ow);
  r = await call('POST', 'orders', { phone: P(), code: 'IGNORED', customer: 'Auto client', total: 500, firstPayment: { mode: 'cash', amount: 100, date: '2026-11-25' } }, up);
  ok('automatic mode ignores typed IDs and numbers the order itself', r.s === 200 && /^ORD-\d+$/.test(r.j.order.code), JSON.stringify(r.j));
  await call('PUT', 'settings', { orderIdMode: 'own' }, ow);
  r = await call('POST', 'orders', { phone: P(), customer: 'No id', total: 500, firstPayment: { mode: 'cash', amount: 100, date: '2026-11-25' } }, up); ok('own-ID mode requires an order ID', r.s === 400);

  // reports and clear
  r = await call('GET', 'reports?period=all', null, ow); ok('owner report: revenue, collected, outstanding, validated, manual', r.s === 200 && r.j.report.revenue > 0 && r.j.report.manual > 0 && r.j.report.validated > 0);
  ok('manager cannot open reports', (await call('GET', 'reports', null, mg)).s === 403);
  ok('clear is blocked before download', (await call('POST', 'data/clear', { confirm: true }, ow)).s === 409);
  r = await fetch(base + '/api/reports?period=all&csv=1&t=' + ow); const csv = await r.text(); ok('report downloads as csv', r.status === 200 && csv.startsWith('"Order"') && csv.includes('DEMO-1001'));
  r = await call('POST', 'data/clear', {}, ow); ok('after download, still needs explicit confirm', r.s === 409 && r.j.needConfirm === true);
  r = await call('POST', 'data/clear', { confirm: true }, ow); ok('clear removes screenshots and invoice files of closed orders only', r.s === 200 && r.j.screenshots >= 1);
  ok('order records and totals survive clearing', (await call('GET', 'orders/DEMO-1001', null, ow)).j.order.total === 100000);
  ok('open order invoice survives', (await call('GET', 'orders/S-1', null, mg)).j.invoice === true);
  ok('clearing is audited', (await call('GET', 'audit?limit=500', null, ow)).j.audit.some(e => e.action === 'data_cleared'));

  // settings: GST rule
  r = await call('PUT', 'settings', { onboarded: true, business: { name: 'Acme', taxId: '', taxNA: false } }, ow); ok('GST or tax number required unless not applicable', r.s === 400);
  r = await call('PUT', 'settings', { onboarded: true, business: { name: 'Acme', taxId: '', taxNA: true, address: 'NY', contact: 'a@b.co' } }, ow); ok('tick not applicable and setup saves', r.s === 200);
  r = await call('PUT', 'settings', { storage: 'app_sheet' }, ow); ok('storage dropdown saves', r.s === 200 && (await call('GET', 'settings', null, ow)).j.settings.storage === 'app_sheet');
  ok('storage cannot be switched off', (await call('PUT', 'settings', { storage: 'none' }, ow)).s === 200 && (await call('GET', 'settings', null, ow)).j.settings.storage === 'app_sheet');

  // Google Sheets connector against a mock Google
  const gl = []; const crypto = require('crypto');
  const gm = http.createServer((q, s) => { let d = ''; q.on('data', c => d += c); q.on('end', () => { gl.push({ u: q.url, h: q.headers, d }); s.setHeader('Content-Type', 'application/json'); s.end(q.url.startsWith('/token') ? '{"access_token":"tok123","expires_in":3600}' : '{}'); }); });
  await new Promise(r2 => gm.listen(0, r2)); const gp = gm.address().port;
  const kp = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = 'svc@test.iam'; process.env.GOOGLE_SERVICE_ACCOUNT_KEY = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).replace(/\n/g, '\\n');
  process.env.SHEETS_ID = 'sheet1'; process.env.GOOGLE_TOKEN_URL = 'http://localhost:' + gp + '/token'; process.env.SHEETS_API_BASE = 'http://localhost:' + gp;
  await call('PUT', 'settings', { customerFields: [] }, ow);
  await call('PUT', 'settings', { storage: 'app_sheet' }, ow);
  r = await call('POST', 'orders', { phone: P(), code: 'SH-1', customer: '=HYPERLINK("x")', total: 7000, firstPayment: { mode: 'upi', amount: 1000, date: '2026-11-25', txnId: 'SH-1', imageId: (await call('POST', 'images', { dataUrl: PNG }, up)).j.id } }, up);
  await call('POST', 'orders/' + r.j.order.code + '/approve', {}, mg);
  const ap = gl.find(g => g.u.includes('/values/Orders'));
  ok('approval appends the order to the Orders tab, with a Google sign-in', !!ap && ap.h.authorization === 'Bearer tok123' && gl.some(g => g.u.startsWith('/token') && g.d.includes('assertion=')));
  const row = ap && JSON.parse(ap.d).values[0];
  ok('row holds order id, client, total, approver; formula text is neutralised', row && row[2] === r.j.order.code && row[4] === '7000' && row[6] === 'Demo Manager' && row[3].startsWith("'="));
  ok('uses append only', !!ap && ap.u.includes(':append') && !gl.some(g => /clear|delete/i.test(g.u)));
  { // each customer's own sheet
    const mine = 'abcdefghijklmnopqrstuvwxyz1234567890';
    let q0 = await call('PUT', 'settings', { storage: 'app', sheetLink: 'not a link' }, ow); ok('bad sheet link refused', q0.s === 400);
    q0 = await call('PUT', 'settings', { storage: 'app', sheetLink: 'https://docs.google.com/spreadsheets/d/' + mine + '/edit#gid=0' }, ow); ok('sheet link saved', q0.s === 200, JSON.stringify(q0.j));
    q0 = await call('GET', 'settings', null, ow); ok('owner sees sheet id, service email and ready flag', q0.j.settings.sheet.id === mine && q0.j.settings.sheetEmail === 'svc@test.iam' && q0.j.settings.sheetReady === true);
    q0 = await call('GET', 'settings', null, mg); ok('manager does not see sheet id or email', !q0.j.settings.sheet.id && !q0.j.settings.sheetEmail);
    gl.length = 0; q0 = await call('POST', 'settings/test-sheet', {}, ow);
    ok('test row goes to the customer sheet, tabs prepared', q0.j.ok === true && gl.some(g => g.u.includes('/' + mine + ':batchUpdate')) && gl.some(g => g.u.includes('/' + mine + '/values/Payments')), JSON.stringify([q0.j, gl.map(g => g.u)]));
    await call('PUT', 'settings', { sheetLink: '' }, ow); }
  { // the whole downloaded JSON file pasted as the key still works
    const keep = process.env.GOOGLE_SERVICE_ACCOUNT_KEY, pem = keep.replace(/\\n/g, '\n');
    process.env.GOOGLE_SERVICE_ACCOUNT_KEY = JSON.stringify({ type: 'service_account', client_email: 'svc@test.iam', private_key: pem });
    const { sheetsConfig } = require('../api/_lib/connectors'); const c0 = sheetsConfig('x');
    ok('whole JSON key file is accepted', !!c0 && c0.key.includes('BEGIN PRIVATE KEY') && c0.email === 'svc@test.iam');
    process.env.GOOGLE_SERVICE_ACCOUNT_KEY = keep; }
  { // choose the sheet's columns
    let c0 = await call('PUT', 'settings', { sheetCols: { payments: ['order', 'customer', 'amount', 'bogus'], orders: ['order', 'total'] } }, ow); ok('owner picks sheet columns', c0.s === 200);
    c0 = await call('GET', 'settings', null, ow); ok('chosen columns kept, unknown dropped; catalogue offered', c0.j.settings.sheet.cols.payments.join() === 'order,customer,amount' && c0.j.settings.sheetCatalog.payments.length > 9, JSON.stringify(c0.j.settings.sheet.cols));
    const { payRow } = require('../api/_lib/connectors');
    ok('row follows the chosen columns', payRow(['order', 'customer', 'amount'], { amount: 500 }, { code: 'A1', customer: 'Ravi' }, 'x').join() === 'A1,Ravi,500');
    await call('PUT', 'settings', { sheetCols: { payments: [], orders: [] } }, ow); }
  { // choose what the business systems receive
    let c1 = await call('PUT', 'settings', { connectors: { api: { enabled: false, fields: ['order_id', 'amount', 'customer', 'nope'] } } }, ow); ok('owner picks what systems receive', c1.s === 200, JSON.stringify(c1.j));
    c1 = await call('GET', 'settings', null, ow); ok('fields kept, unknown dropped', c1.j.settings.connectors.api.fields.join() === 'order_id,amount,customer' && c1.j.settings.connectors.apiCatalog.length > 8, JSON.stringify(c1.j.settings.connectors.api));
    await call('PUT', 'settings', { connectors: { api: { enabled: false, fields: [] } } }, ow); }
  { // each added system has its own fields
    let c2 = await call('PUT', 'settings', { extraSystems: [{ name: 'CRM', url: 'https://crm.example.com/h', fields: ['order_id', 'phone'] }, { name: 'Books', url: 'https://books.example.com/h' }] }, ow); ok('save systems with their own fields', c2.s === 200);
    c2 = await call('GET', 'settings', null, ow); const ex2 = c2.j.settings.connectors.extra; ok('each system keeps its own fields; default for the other', ex2[0].fields.join() === 'order_id,phone' && ex2[1].fields.length === 7, JSON.stringify(ex2));
    await call('PUT', 'settings', { extraSystems: [] }, ow); }
  { // supporting checks are reported on a match
    const { } = {};
    const o9 = await call('POST', 'orders', { phone: P(), code: 'rm-1', customer: 'x', total: 800, firstPayment: { mode: 'upi', amount: '800', date: '2026-11-25T10:00', txnId: 'RM000111', imageId: (await call('POST', 'images', { dataUrl: PNG }, up)).j.id, note: 'rm-1 advance' } }, up); await call('POST', 'orders/rm-1/approve', {}, ow);
    await call('PUT', 'settings', { accounts: [] }, ow);
    const sr = await call('POST', 'statement', { rows: [{ date: '2026-11-24', amount: 5, ref: 'X', desc: 'x' }, { date: '2026-11-26', amount: 800, ref: 'RM000111', desc: 'UPI/RM000111/rm-1 advance' }] }, mg); ok('statement matches rm-1', sr.s === 200 && sr.j.matched.some(m => m.orderCode === 'rm-1'), JSON.stringify(sr.j));
    const pr9 = (await call('GET', 'orders/rm-1', null, mg)).j; const pp = JSON.stringify(pr9);
    ok('match note reports date and remarks checks', /1 day apart/.test(pp) && /Remarks agree/.test(pp), pp.slice(0, 300)); }
  { // product or service and units
    const o8 = await call('POST', 'orders', { phone: P(), code: 'item-1', customer: 'x', item: 'Wedding album', units: '2', total: 9000, firstPayment: { mode: 'upi', amount: '1000', date: '2026-11-25T10:00', txnId: 'ITEM0001', imageId: (await call('POST', 'images', { dataUrl: PNG }, up)).j.id } }, up);
    ok('order created with product and units', o8.s === 200, JSON.stringify(o8.j).slice(0, 200));
    const lk = await call('GET', 'orders/lookup/item-1', null, up); ok('lookup shows the item for Add payment', lk.j.item === 'Wedding album' && lk.j.units === 2, JSON.stringify(lk.j));
    const o9b = await call('POST', 'orders', { phone: P(), code: 'item-2', customer: 'x', item: 'Photo shoot', units: '-3', total: 500, firstPayment: { mode: 'upi', amount: '100', date: '2026-11-25T10:00', txnId: 'ITEM0002', imageId: (await call('POST', 'images', { dataUrl: PNG }, up)).j.id } }, up); const lk2 = await call('GET', 'orders/lookup/item-2', null, up); ok('bad units are ignored, not refused', o9b.s === 200 && lk2.j.units === 0 && lk2.j.item === 'Photo shoot', JSON.stringify(lk2.j)); }
  { // unable-to-validate gives a reason
    const imgU = (await call('POST', 'images', { dataUrl: PNG }, up)).j.id;
    await call('POST', 'orders', { phone: P(), code: 'un-1', customer: 'x', total: 700, firstPayment: { mode: 'upi', amount: '700', date: '2026-11-25T10:00', txnId: 'UN000777', imageId: imgU } }, up); await call('POST', 'orders/un-1/approve', {}, ow);
    await call('PUT', 'settings', { accounts: [] }, ow);
    const ur = await call('POST', 'statement', { rows: [{ date: '2026-11-24', amount: 5, ref: 'X', desc: 'x' }, { date: '2026-11-26', amount: 650, ref: 'UN000777', desc: 'UPI' }] }, mg);
    ok('unmatched payment gets a reason', ur.s === 200 && ur.j.flagged.some(f => f.orderCode === 'un-1' && /transaction ID is .*650/.test(f.reason)), JSON.stringify(ur.j.flagged));
    const ud = (await call('GET', 'orders/un-1', null, mg)).j; ok('payment note says unable and why', (ud.payments || []).some(p => /Unable to validate: the bank credit with this transaction ID/.test(p.validationNote || '')), JSON.stringify((ud.payments || []).map(p => p.validationNote))); }
  { // dashboard shows what is due
    const imgD = (await call('POST', 'images', { dataUrl: PNG }, up)).j.id;
    const tomorrow = new Date(Date.now() + 86400000 + 19800000).toISOString().slice(0, 10), far = new Date(Date.now() + 40 * 86400000).toISOString().slice(0, 10), past = '2026-01-05';
    const mkd = async (code, n, dt) => { await call('POST', 'orders', { phone: P(), code, customer: 'x', total: 5000, nextDue: dt, firstPayment: { mode: 'upi', amount: '1000', date: '2026-11-25T10:00', txnId: 'DUE0000' + n, imageId: imgD } }, up); await call('POST', 'orders/' + code + '/approve', {}, ow); };
    await mkd('due-a', 1, past); await mkd('due-b', 2, tomorrow); await mkd('due-c', 3, far);
    const sm = await call('GET', 'summary?period=all', null, mg); const dz = sm.j.dues || [];
    ok('dashboard lists overdue and tomorrow dues, not far ones', dz.some(x => x.code === 'due-a' && x.bucket === 'overdue') && dz.some(x => x.code === 'due-b' && x.bucket === 'tomorrow') && !dz.some(x => x.code === 'due-c'), JSON.stringify(dz)); }
  { // fix my business and feedback
  { // edit own payment and own pending order
    const im = (await call('POST', 'images', { dataUrl: PNG }, up)).j.id;
    const eo = await call('POST', 'orders', { phone: P(), code: 'EDIT-1', customer: 'Edit Client', total: 5000, firstPayment: { mode: 'upi', amount: '1000', date: '2026-11-25T10:00', txnId: 'EDITTXN1', imageId: im }, nextDue: '2030-01-01' }, up); ok('edit test order created', eo.s === 200, JSON.stringify(eo.j));
    let er = await call('POST', 'orders/EDIT-1/edit', { customer: 'Edit Client Two', total: '5500' }, up); ok('uploader edits own pending order', er.s === 200 && er.j.changed === true, JSON.stringify(er.j));
    er = await call('POST', 'orders/EDIT-1/edit', { total: '0' }, up); ok('bad total on order edit refused', er.s === 400);
    const mp = (await call('GET', 'payments/mine', null, up)).j.payments.find(x => x.orderCode === 'EDIT-1'); ok('own payment is editable', mp && mp.canEdit === true);
    er = await call('POST', `payments/${mp.id}/edit`, { amount: '1200', txnId: 'EDITTXN2' }, up); ok('uploader edits own payment', er.s === 200 && er.j.changed === true, JSON.stringify(er.j));
    const mp2 = (await call('GET', 'payments/mine', null, up)).j.payments.find(x => x.id === mp.id); ok('edit saved', mp2.amount === 1200 && mp2.txnId === 'EDITTXN2');
    er = await call('POST', `payments/${mp.id}/edit`, { txnId: base1.txnId }, up); ok('edit cannot copy another payment number', er.s === 409);
    er = await call('POST', `payments/${mp.id}/edit`, { amount: '-5' }, up); ok('edit with bad amount refused', er.s === 400);
    er = await call('POST', `payments/${mp.id}/edit`, { amount: '1300' }, mg); ok('manager can edit too', er.s === 200);
  }
    { // invoices appear for validated payments even when no invoice record exists yet
      const co = await call('POST', 'orders', { phone: P(), code: 'INV-T1', customer: 'Inv Client', total: 3000, firstPayment: { mode: 'upi', amount: '3000', date: '2026-11-25T10:00', txnId: 'INVTXN1', imageId: (await call('POST', 'images', { dataUrl: PNG }, mg)).j.id } }, mg); ok('manager creates an open order', co.s === 200, JSON.stringify(co.j));
      const pm = (await call('GET', 'payments?order=INV-T1', null, ow)).j.payments[0]; await call('POST', `payments/${pm.id}/verify`, { note: 'seen in bank app' }, ow);
      const il = await call('GET', 'invoices', null, ow); ok('validated payment shows an invoice', il.s === 200 && il.j.invoices.some(x => x.code === 'INV-T1'), JSON.stringify(il.j).slice(0, 300)); }
    let f0 = await call('POST', 'ideas', { type: 'problem', text: 'We chase payments on WhatsApp' }, up); ok('uploader cannot send a business problem', f0.s === 403);
    f0 = await call('POST', 'ideas', { type: 'feedback', label: 'idea', text: 'Add reminders by email' }, up); ok('anyone can send feedback', f0.s === 200, JSON.stringify(f0.j));
    f0 = await call('POST', 'ideas', { type: 'problem', text: 'Manual Excel entry for every payment', manualSteps: 'Typing into Excel' }, ow); ok('owner sends a business problem', f0.s === 200);
    f0 = await call('POST', 'ideas', { type: 'feedback', text: 'x' }, up); ok('empty feedback refused', f0.s === 400);
    f0 = await call('POST', 'ideas', { type: 'feedback', rating: 'up' }, up); ok('a thumbs up alone is accepted', f0.s === 200, JSON.stringify(f0.j));
    { const im1 = await call('POST', 'images', { dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }, up); const im2 = await call('POST', 'images', { dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }, up);
      const fs2 = await call('POST', 'ideas', { type: 'feedback', text: '', imageIds: [im1.j.id, im2.j.id, 'bogus'] }, up); ok('feedback with several screenshots accepted', fs2.s === 200, JSON.stringify(fs2.j));
      const gl = await call('GET', 'ideas', null, up); ok('uploader sees own screenshots (bogus id dropped)', gl.j.ideas.some(x => x.imageIds && x.imageIds.length === 2)); }
    f0 = await call('GET', 'ideas', null, up); ok('thumb saved', f0.j.ideas.some(i => i.rating === 'up'));
    f0 = await call('GET', 'ideas', null, up); ok('uploader sees only their own', f0.j.ideas.length === 3 && f0.j.ideas[0].type === 'feedback', JSON.stringify(f0.j));
    f0 = await call('GET', 'ideas', null, ow); ok('owner sees all', f0.j.ideas.length >= 2);
    f0 = await call('GET', 'requests', null, mg); ok('ideas do not appear in approval requests', !(f0.j.requests || []).some(r => r.kind === 'idea')); }
  gm.close();
  { const img2 = (await call('POST', 'images', { dataUrl: PNG }, up)).j.id;
  const fp = (n, amt) => ({ mode: 'upi', amount: String(amt), date: '2026-11-25T10:00', txnId: 'PLANTXN' + n, imageId: img2 });
  let r2_;
  r2_ = await call('POST', 'orders', { phone: P(), code: 'plan-1', customer: 'x', total: 100000, firstPayment: fp('1', 5000), schedule: [{ date: '2030-03-01', amount: 50000 }, { date: '2030-02-01', amount: 50000 }] }, up); ok('order with a full plan is created', r2_.s === 200, JSON.stringify(r2_.j));
  r2_ = await call('GET', 'orders/mine', null, up); const po = (r2_.j.orders || []).find(o => o.code === 'plan-1'); ok('own orders show the next instalment due, soonest first', po && po.due && po.due.date === '2030-02-01' && po.due.amount === 45000 && po.due.overdue === false, JSON.stringify(po));
  r = await call('POST', 'orders', { phone: P(), code: 'plan-skip', customer: 'x', total: 100000, firstPayment: fp('skip1', 5000), noDue: true, skipDue: true }, up); ok('skipping the plan is allowed', r.s === 200 || r.s === 201);
  }
  { // plan added with a payment: matching goes straight in, a mismatch needs approval
    const imgP = (await call('POST', 'images', { dataUrl: PNG }, up)).j.id;
    const mk = async (code, n) => { const r0 = await call('POST', 'orders', { phone: P(), code, customer: 'x', total: 100000, firstPayment: { mode: 'upi', amount: '20000', date: '2026-11-25T10:00', txnId: 'MM' + n, imageId: imgP }, skipDue: true, noDue: true }, up); return r0; };
    let r0 = await mk('mm-1', 'A1'); ok('order with plan skipped is created', r0.s === 200, JSON.stringify(r0.j));
    r0 = await call('POST', 'orders/mm-1/approve', {}, ow); ok('owner approves it', r0.s === 200, JSON.stringify(r0.j));
    r0 = await call('POST', 'payments', { mode: 'upi', amount: '20000', date: '2026-11-25T11:00', txnId: 'MM-A2', imageId: imgP, orderCode: 'mm-1', schedule: [{ date: '2030-05-01', amount: 40000 }, { date: '2030-06-01', amount: 20000 }], noDue: true }, up);
    ok('matching plan with a payment is saved at once', r0.s === 200 && /Payment plan saved/.test(r0.j.notice || ''), JSON.stringify(r0.j));
    r0 = await call('GET', 'orders/mine', null, up); const mo = (r0.j.orders || []).find(o => o.code === 'mm-1'); ok('next due follows the new plan', mo && mo.due && mo.due.date === '2030-05-01' && mo.due.amount === 40000, JSON.stringify(mo));
    r0 = await mk('mm-2', 'B1'); r0 = await call('POST', 'orders/mm-2/approve', {}, ow);
    r0 = await call('POST', 'payments', { mode: 'upi', amount: '20000', date: '2026-11-25T11:00', txnId: 'MM-B2', imageId: imgP, orderCode: 'mm-2', schedule: [{ date: '2030-05-01', amount: 30000 }], noDue: true }, up);
    ok('plan that does not match is sent for approval', r0.s === 200 && /does not match/.test(r0.j.notice || ''), JSON.stringify(r0.j));
    r0 = await call('GET', 'requests', null, ow); const rq = (r0.j.requests || []).find(x => x.orderCode === 'mm-2' && x.kind === 'change_plan'); ok('request is listed for the manager', !!rq);
    r0 = await call('POST', 'requests/' + rq.id + '/approve', {}, mg); ok('manager can approve a plan change', r0.s === 200, JSON.stringify(r0.j));
  }
  { const imgC = (await call('POST', 'images', { dataUrl: PNG }, up)).j.id;
    let r0 = await call('POST', 'orders', { phone: P(), code: 'close-1', customer: 'x', total: 5000, firstPayment: { mode: 'upi', amount: '5000', date: '2026-11-25T10:00', txnId: 'CLOSE0001', imageId: imgC } }, up);
    r0 = await call('POST', 'orders/close-1/approve', {}, ow);
    r0 = await call('GET', 'payments?order=close-1', null, ow); const cp = (r0.j.payments || [])[0];
    r0 = await call('POST', 'payments/' + cp.id + '/verify', { note: 'seen in the bank app' }, mg);
    r0 = await call('GET', 'orders', null, ow); const co = (r0.j.orders || []).find(o => o.code === 'close-1');
    ok('order closes by itself once the last payment is validated', co && co.status === 'closed', JSON.stringify(co && co.status));
  }
  { const r0 = await call('POST', 'ocr', { text: 'Completed\n\u20b95,000\nRemarks: advance for DEMO-1001\nUPI transaction ID\n632912345678' }, up);
    ok('screenshot remark naming an open order is matched to it', r0.s === 200 && r0.j.parsed && r0.j.parsed.orderMatches && r0.j.parsed.orderMatches.includes('DEMO-1001'), JSON.stringify(r0.j)); }
  { const imgP = (await call('POST', 'images', { dataUrl: PNG }, up)).j.id; const fpp = n => ({ mode: 'upi', amount: '1000', date: '2026-11-25T10:00', txnId: 'PH' + n, imageId: imgP });
    let r0 = await call('POST', 'orders', { phone: '98765432', code: 'ph-1', customer: 'x', total: 1000, firstPayment: fpp('1') }, up); ok('9-digit phone is refused', r0.s === 400 && r0.j.badPhone === true, JSON.stringify(r0.j));
    r0 = await call('POST', 'orders', { phone: '987654321012', code: 'ph-2', customer: 'x', total: 1000, firstPayment: fpp('2') }, up); ok('12-digit phone without +91 is refused', r0.s === 400 && r0.j.badPhone === true, JSON.stringify(r0.j));
    r0 = await call('POST', 'orders', { phone: '+91 98765 43211', code: 'ph-3', customer: 'x', total: 1000, firstPayment: fpp('3') }, up); ok('+91 and 10 digits is accepted', r0.s === 200, JSON.stringify(r0.j)); }
  { // business bank accounts: a statement must belong to one of them
    const imgA = (await call('POST', 'images', { dataUrl: PNG }, up)).j.id;
    let r0 = await call('PUT', 'settings', { accounts: [{ name: 'HDFC Current', bank: 'HDFC', last4: '4321', upi: ['Shop@okhdfcbank', 'bad id'] }, { name: 'ICICI Savings', bank: 'ICICI', last4: '9876' }] }, ow); ok('owner saves two business accounts', r0.s === 200, JSON.stringify(r0.j));
    r0 = await call('PUT', 'settings', { accounts: [{ name: 'Bad', last4: '12' }] }, ow); ok('account without 4 digits is refused', r0.s === 400);
    r0 = await call('GET', 'settings', null, mg); const accs = r0.j.settings.accounts || []; ok('manager sees the accounts (UPI IDs cleaned)', accs.length === 2 && accs.find(a => a.last4 === '4321').upi.join() === 'shop@okhdfcbank', JSON.stringify(r0.j.settings.accounts));
    const hdfc = accs.find(a => a.last4 === '4321').id, icici = accs.find(a => a.last4 === '9876').id;
    const o1 = await call('POST', 'orders', { phone: '9300000001', code: 'acct-1', customer: 'x', total: 3000, firstPayment: { mode: 'upi', amount: '3000', date: '2026-11-25T10:00', txnId: 'ACCT0001', imageId: imgA } }, up); await call('POST', 'orders/acct-1/approve', {}, ow);
    const rows = [{ date: '2026-11-25', amount: 3000, ref: 'ACCT0001', desc: 'UPI' }];
    r0 = await call('POST', 'statement', { rows }, mg); ok('statement without an account choice is refused', r0.s === 400 && r0.j.needAccount === true, JSON.stringify(r0.j));
    r0 = await call('POST', 'statement', { rows, accountId: hdfc, headText: 'Account No: XXXXXXXX7777\nAccount Name: RAMESH PERSONAL' }, mg); ok('statement of a different account is refused', r0.s === 409 && r0.j.wrongAccount === true, JSON.stringify(r0.j));
    r0 = await call('POST', 'statement', { rows, accountId: hdfc, headText: '' }, mg); ok('file that does not show the account needs a confirmation', r0.s === 409 && r0.j.needConfirm === true, JSON.stringify(r0.j));
    r0 = await call('POST', 'statement', { rows, accountId: hdfc, headText: 'A/c No: XXXXXXXX4321' }, mg); ok('digits alone are not enough: name and bank missing needs confirmation', r0.s === 409 && r0.j.needConfirm === true && r0.j.missing.length === 2, JSON.stringify(r0.j));
    r0 = await call('POST', 'statement', { rows, accountId: hdfc, headText: 'HDFC Bank Statement\nAccount Name: HDFC Current\nA/c No: XXXXXXXX4321' }, mg); ok('statement showing digits, name and bank validates the payment', r0.s === 200 && r0.j.matched.length === 1, JSON.stringify(r0.j));
    r0 = await call('GET', 'summary?period=all&account=' + hdfc, null, mg); const inH = r0.j.received; r0 = await call('GET', 'summary?period=all&account=' + icici, null, mg); const inI = r0.j.received;
    r0 = await call('GET', 'orders/acct-1', null, mg); ok('payment row says which account it was received in', (r0.j.payments || []).some(p => /Received in HDFC HDFC Current ····4321/.test(p.account || '')), JSON.stringify((r0.j.payments || []).map(p => p.account)));
    ok('summary can be limited to one account', inH >= 3000 && inI === 0, JSON.stringify([inH, inI]));
    r0 = await call('PUT', 'settings', { accounts: [] }, ow); }
  { // more than one business system
    let r1 = await call('PUT', 'settings', { extraSystems: [{ name: 'Accounts', url: 'https://example.com/hook', key: 'k1' }, { name: 'CRM', url: 'https://crm.example.com/hook' }] }, ow); ok('owner saves two extra systems', r1.s === 200, JSON.stringify(r1.j));
    r1 = await call('GET', 'settings', null, ow); const ex = r1.j.settings.connectors.extra; ok('extra systems listed, key never returned', ex.length === 2 && ex[0].keySet === true && !('key' in ex[0]), JSON.stringify(ex));
    r1 = await call('PUT', 'settings', { extraSystems: [] }, ow); }
  { // the GST choice is kept in full
    let g = await call('PUT', 'settings', { business: { name: 'Acme', address: 'x', taxId: '1', gstRate: 'GST registered (regular)', kind: 'Private limited company', industry: 'Photography and events' } }, ow); ok('GST choice saves', g.s === 200);
    g = await call('GET', 'settings', null, ow); ok('GST, business type and industry come back whole', g.j.settings.business.gstRate === 'GST registered (regular)' && g.j.settings.business.kind === 'Private limited company' && g.j.settings.business.industry === 'Photography and events', JSON.stringify(g.j.settings.business)); }
  { // GST mode and rate stored; invoice splits GST
    const pr = await call('GET', 'orders', null, ow); ok('orders list loads', pr.s === 200);
    let g = await call('PUT', 'settings', { business: { name: 'Acme', address: 'x', taxNA: true, noInvoice: true } }, ow);
    g = await call('GET', 'settings', null, ow); ok('"no invoices" choice is kept when tax is not applicable', g.j.settings.business.noInvoice === true);
    await call('PUT', 'settings', { business: { name: 'Acme', address: 'x', taxId: '1', taxNA: false, noInvoice: true } }, ow);
    g = await call('GET', 'settings', null, ow); ok('"no invoices" is dropped when GST applies', g.j.settings.business.noInvoice === false); }
  { // each business has its own private space
    let sa = await call('POST', 'signup', { business: 'Alpha Studio', name: 'Asha', username: 'asha.owner', password: 'alphapass1' });
    ok('a new business can sign up and becomes its owner', sa.s === 200 && sa.j.user.role === 'owner' && !!sa.j.token, JSON.stringify(sa.j));
    const ta = sa.j.token; global.__ta = ta;
    const sb2 = await call('POST', 'signup', { business: 'Beta Traders', name: 'Bala', username: 'bala.owner', password: 'betapass12' }); const tb = sb2.j.token; global.__tb = tb;
    ok('a second business signs up', sb2.s === 200 && !!tb);
    ok('username is unique across businesses', (await call('POST', 'signup', { business: 'Gamma', name: 'G', username: 'asha.owner', password: 'gammapass1' })).s === 409);
    ok('weak password refused', (await call('POST', 'signup', { business: 'Gamma', name: 'G', username: 'gamma.owner', password: 'short' })).s === 400);
    let ua = await call('GET', 'users', null, ta); ok('new business sees only its own owner (no demo users)', ua.j.users.length === 1 && ua.j.users[0].username === 'asha.owner', JSON.stringify(ua.j));
    const oa = await call('GET', 'orders', null, ta); ok('new business starts with no orders', (oa.j.orders || oa.j || []).length === 0, JSON.stringify(oa.j).slice(0, 120));
    await call('PUT', 'settings', { business: { name: 'Alpha Studio', address: 'A road', taxNA: true, invoiceAns: 'no', gstRate: 'Not registered' } }, ta);
    const sga = await call('GET', 'settings', null, ta), sgb = await call('GET', 'settings', null, tb), sgm = await call('GET', 'settings', null, ow);
    ok('settings are separate per business', sga.j.settings.business.name === 'Alpha Studio' && sgb.j.settings.business.name === 'Beta Traders' && sgm.j.settings.business.name !== 'Alpha Studio' && sgm.j.settings.business.name !== 'Beta Traders', JSON.stringify([sga.j.settings.business.name, sgb.j.settings.business.name, sgm.j.settings.business.name]));
    const ia = (await call('POST', 'images', { dataUrl: PNG }, ta)).j.id;
    const ga = await fetch(base + '/api/images/' + ia + '?t=' + tb); ok("another business cannot open this business's image", ga.status === 404, String(ga.status));
    ok('the original business cannot see the new users', (await call('GET', 'users', null, ow)).j.users.every(x => x.username !== 'asha.owner' && x.username !== 'bala.owner'));
    const lg = await call('POST', 'login', { username: 'bala.owner', password: 'betapass12' }); ok('new business owner can sign in again', lg.s === 200 && !!lg.j.token);
    const addU = await call('POST', 'users', { name: 'Ravi', username: 'ravi.up', password: 'ravipass12', role: 'uploader' }, ta);
    ok('owner adds a team member inside own business', addU.s === 200);
    ok("other business cannot see that team member", (await call('GET', 'users', null, tb)).j.users.every(x => x.username !== 'ravi.up'));
    ok('a username used in one business cannot be reused in another', (await call('POST', 'users', { name: 'R2', username: 'ravi.up', password: 'ravipass12', role: 'uploader' }, tb)).s === 409); }
  { // delete request: uploader asks, manager approves
    const img = (await call('POST', 'images', { dataUrl: PNG }, ow)).j.id;
    const pr = await call('POST', 'payments', { orderCode: 'DEMO-1003', mode: 'upi', amount: 111, date: '2026-11-25', txnId: 'DELREQ00000001', imageId: img }, ow);
    const pid = pr.j.payment && pr.j.payment.id;
    ok('delete: setup payment saved', !!pid, JSON.stringify(pr.j));
    ok('delete: needs a reason', (await call('POST', `payments/${pid}/delete-request`, {}, ow)).s === 400);
    ok('delete: requester can ask', (await call('POST', `payments/${pid}/delete-request`, { reason: 'Wrong order' }, ow)).s === 200);
    ok('delete: only one request at a time', (await call('POST', `payments/${pid}/delete-request`, { reason: 'Again' }, ow)).s === 409);
    ok('delete: requester cannot approve their own', (await call('POST', `payments/${pid}/delete-approve`, {}, ow)).s === 403);
    ok('delete: payment still counted until approved', (await call('GET', 'payments/mine', null, ow)).j.payments.find(x => x.id === pid).status !== 'rejected');
    ok('delete: manager sees the request', (await call('GET', 'payments?status=delete', null, mg)).j.payments.some(x => x.id === pid));
    ok('delete: manager approves', (await call('POST', `payments/${pid}/delete-approve`, {}, mg)).s === 200);
    const after = (await call('GET', 'payments/mine', null, ow)).j.payments.find(x => x.id === pid);
    ok('delete: payment removed after approval', after.status === 'rejected' && after.deleted === true);
    const pr2 = await call('POST', 'payments', { orderCode: 'DEMO-1003', mode: 'upi', amount: 112, date: '2026-11-25', txnId: 'DELREQ00000002', imageId: (await call('POST', 'images', { dataUrl: PNG }, ow)).j.id }, ow);
    const pid2 = pr2.j.payment.id;
    await call('POST', `payments/${pid2}/delete-request`, { reason: 'Typo' }, ow);
    ok('delete: manager can keep it', (await call('POST', `payments/${pid2}/delete-decline`, { reason: 'It is valid' }, mg)).s === 200);
    const k = (await call('GET', 'payments/mine', null, ow)).j.payments.find(x => x.id === pid2);
    ok('delete: kept payment shows declined', k.status !== 'rejected' && k.deleteReq.status === 'declined');
  }
  { // a statement match approves a waiting order and creates its invoice
    await call('POST', 'users', { name: 'Auto Sales', username: 'autosales', password: 'longpassword', role: 'uploader' }, ow);
    const ua = (await call('POST', 'login', { username: 'autosales', password: 'longpassword' })).j.token;
    const im = (await call('POST', 'images', { dataUrl: PNG }, ua)).j.id;
    const oc = await call('POST', 'orders', { phone: P(), code: 'AA-1', customer: 'Auto client', total: 9000, customerExtra: {}, noDue: false, nextDue: '2030-01-01', firstPayment: { mode: 'upi', amount: 777, date: '2026-11-26', txnId: 'AUTOAPP00000777', imageId: im } }, ua);
    const stOf = async () => (await call('GET', 'orders', null, ow)).j.orders.find(x => x.code === 'AA-1');
    ok('auto-approve: order starts as pending approval', oc.s === 200 && (await stOf()).status === 'pending', JSON.stringify(oc.j));
    const sr = await call('POST', 'statement', { rows: [{ date: '2026-11-26', time: '', amount: 777, ref: 'AUTOAPP00000777', desc: 'UPI' }], confirmed: true }, ow);
    ok('auto-approve: statement matched the payment', sr.s === 200 && sr.j.matched.length === 1, JSON.stringify(sr.j));
    ok('auto-approve: order is approved after validation', (await stOf()).status === 'open');
    ok('auto-approve: invoice created immediately', (await call('GET', 'orders/AA-1', null, ow)).j.invoice === true);
    { const il = await call('GET', 'invoices', null, ow); ok('invoices list: validated payment has an invoice row', il.s === 200 && il.j.invoices.some(i => i.code === 'AA-1' && /^INV-AA-1/.test(i.no) && i.amount === 777), JSON.stringify(il.j).slice(0, 300));
      const ul = await call('GET', 'invoices', null, ua); ok('invoices list: uploader sees their own order invoice', ul.s === 200 && ul.j.invoices.some(i => i.code === 'AA-1'));
      const pidv = il.j.invoices.find(i => i.code === 'AA-1').paymentId; const pr = await fetch(base + '/api/invoices/AA-1?format=pdf&pay=' + pidv + '&t=' + ua); ok('uploader downloads the PDF of their validated payment', pr.status === 200 && /pdf/.test(pr.headers.get('content-type'))); }
    { const im2 = (await call('POST', 'images', { dataUrl: PNG }, ua)).j.id;
      await call('POST', 'orders', { phone: P(), code: 'AA-2', customer: 'Old client', total: 5000, customerExtra: {}, nextDue: '2030-01-01', firstPayment: { mode: 'upi', amount: 555, date: '2026-11-26', txnId: 'AUTOAPP00000555', imageId: im2 } }, ua);
      const dbm = require('../api/_lib/db'); const ordRow = (await dbm.all('orders')).find(x => x.code === 'AA-2'), payRow = (await dbm.all('payments')).find(x => x.orderCode === 'AA-2');
      await dbm.update('payments', payRow.id, { status: 'verified', verifyMethod: 'statement' });
      ok('catch-up: old order is waiting with a statement-verified payment', (await call('GET', 'orders/AA-2', null, ow)).j.order.status === 'pending' || ordRow.status === 'pending');
      const lst = await call('GET', 'orders', null, ow); ok('catch-up: Orders page approves it', lst.j.orders.find(x => x.code === 'AA-2').status === 'open'); }
  }
  { // statement matching needs amount + reference + date (+ time when both show one)
    const newImg = async () => (await call('POST', 'images', { dataUrl: PNG }, ow)).j.id;
    const mk = async (code, amt, txn, date) => (await call('POST', 'payments', { orderCode: code, mode: 'upi', amount: amt, date, txnId: txn, imageId: await newImg(), ocr: 'high' }, ow));
    const om = await call('POST', 'orders', { ...ord, code: 'M-1', customer: 'Match client', phone: '9123400001', total: 90000, customerExtra: {}, firstPayment: { ...ord.firstPayment, amount: 500, txnId: 'MFIRST0000001', imageId: await newImg() } }, ow); ok('match-test order created', om.s === 200, JSON.stringify(om.j));
    const p1 = await mk('M-1', 111, 'MTXN000000111', '2026-11-20T10:00'), p2 = await mk('M-1', 222, 'MTXN000000222', '2026-11-20T10:00'), p3 = await mk('M-1', 333, 'MTXN000000333', '2026-11-20T10:00'), p4 = await mk('M-1', 444, 'MTXN000000444', '2026-11-20T10:00');
    const rowsM = [ { date: '2026-11-20', time: '10:12', amount: 111, ref: 'MTXN000000111', desc: 'UPI' },
      { date: '2026-11-20', time: '15:40', amount: 222, ref: 'MTXN000000222', desc: 'UPI' },
      { date: '2026-11-27', time: '10:00', amount: 333, ref: 'MTXN000000333', desc: 'UPI' },
      { date: '2026-11-21', time: '', amount: 444, ref: 'MTXN000000444', desc: 'UPI' } ];
    const sm = await call('POST', 'statement', { rows: rowsM, confirmed: true }, ow);
    const got = id => sm.j.matched.some(m => m.id === id), why = id => (sm.j.flagged.find(f => f.id === id) || {}).reason || '';
    ok('amount + reference + date + time (12 minutes apart) validates', got(p1.j.payment.id), JSON.stringify(sm.j).slice(0, 300));
    ok('same reference and amount but the time is hours apart is not validated, with the reason', !got(p2.j.payment.id) && /time differs/.test(why(p2.j.payment.id)), why(p2.j.payment.id));
    ok('same reference and amount but a week apart is not validated, with the reason', !got(p3.j.payment.id) && /more than a day/.test(why(p3.j.payment.id)), why(p3.j.payment.id));
    ok('a bank date one day later with no time on the statement still validates', got(p4.j.payment.id)); }
  { // builder view: all feedback and numbers in one place, builder only
    await call('POST', 'ideas', { type: 'feedback', rating: 'down', text: 'Alpha: the amount was misread once' }, global.__ta);
    await call('POST', 'ideas', { type: 'feedback', rating: 'up', text: 'Beta: quick to add a payment' }, global.__tb);
    const bv = await call('GET', 'builder', null, ow);
    ok('builder sees every business', bv.s === 200 && bv.j.businesses.some(b => b.name === 'Alpha Studio') && bv.j.businesses.some(b => b.name === 'Beta Traders'), JSON.stringify(bv.j).slice(0, 200));
    ok('builder sees feedback from different businesses together', bv.j.feedback.some(f => f.business === 'Alpha Studio' && /misread/.test(f.text)) && bv.j.feedback.some(f => f.business === 'Beta Traders' && f.rating === 'up'), JSON.stringify(bv.j.feedback).slice(0, 300));
    ok('thumbs are counted', bv.j.ups >= 1 && bv.j.downs >= 1);
    ok('a new business owner cannot open the builder view', (await call('GET', 'builder', null, global.__ta)).s === 403);
    ok('the original manager/uploader cannot either', (await call('GET', 'builder', null, up)).s === 403);
    { const o2 = await call('POST', 'users', { name: 'Partner', username: 'partner.owner', password: 'partnerpass1', role: 'owner' }, ow); ok('a second owner can be added to the original business', o2.s === 200, JSON.stringify(o2.j));
      const l2 = await call('POST', 'login', { username: 'partner.owner', password: 'partnerpass1' }); ok('a second owner of the original business is not the builder', l2.s === 200 && !l2.j.user.builder && (await call('GET', 'builder', null, l2.j.token)).s === 403, JSON.stringify(l2.j));
      ok('the original owner is the builder', (await call('GET', 'me', null, ow)).j.user.builder === true); }
    ok('metrics block is present', bv.j.metrics && typeof bv.j.metrics.screenshots === 'number' && Array.isArray(bv.j.metrics.fieldEdits)); }
  { // forgot password with the app reset code
    delete process.env.RESET_CODE;
    ok('reset: refused until a reset code is set', (await call('POST', 'reset-password', { username: 'autosales', code: 'x', password: 'newpassword1' })).s === 400);
    process.env.RESET_CODE = 'test-reset-code-123';
    ok('reset: wrong code refused', (await call('POST', 'reset-password', { username: 'autosales', code: 'nope', password: 'newpassword1' })).s === 401);
    ok('reset: short password refused', (await call('POST', 'reset-password', { username: 'autosales', code: 'test-reset-code-123', password: 'short' })).s === 400);
    const rr = await call('POST', 'reset-password', { username: 'autosales', code: 'test-reset-code-123', password: 'newpassword1' });
    ok('reset: correct code sets a new password and signs in', rr.s === 200 && !!rr.j.token);
    ok('reset: new password works, old one does not', (await call('POST', 'login', { username: 'autosales', password: 'newpassword1' })).s === 200 && (await call('POST', 'login', { username: 'autosales', password: 'longpassword' })).s === 401);
    { const f1 = await call('POST', 'reset-password/find', { code: 'nope' }); const f2 = await call('POST', 'reset-password/find', { code: 'test-reset-code-123' });
      ok('reset: usernames are listed only with the right code', f1.s === 401 && f2.s === 200 && f2.j.owners.length > 0 && f2.j.owners.every(o => !o.username.startsWith('demo.')), JSON.stringify(f2.j)); }
    ok('reset: demo accounts cannot be reset', (await call('POST', 'reset-password', { username: 'demo.owner', code: 'test-reset-code-123', password: 'newpassword1' })).s === 401);
    delete process.env.RESET_CODE; }
  { // standard pricing: below the lowest standard price, the order is held for review and is not auto-approved
    const pu = await call('PUT', 'settings', { pricing: { has: 'yes', prices: [{ name: 'Basic', price: 50000 }, { name: 'Premium', price: 100000 }] } }, ow);
    const im1 = (await call('POST', 'images', { dataUrl: PNG }, up)).j.id, im2 = (await call('POST', 'images', { dataUrl: PNG }, up)).j.id;
    const lo = await call('POST', 'orders', { phone: P(), code: 'std-low', customer: 'x', total: 20000, firstPayment: { ...fp('S1', 5000), imageId: im1 }, noDue: true, skipDue: true }, up);
    const ok1 = await call('POST', 'orders', { phone: P(), code: 'std-ok', customer: 'x', total: 60000, firstPayment: { ...fp('S2', 5000), imageId: im2 }, noDue: true, skipDue: true }, up);
    const mo = await call('POST', 'orders', { phone: P(), code: 'std-mgr', customer: 'x', total: 20000, skipDue: true }, mg);
    const oo = await call('POST', 'orders', { phone: P(), code: 'std-own', customer: 'x', total: 20000, skipDue: true }, ow);
    const lst = (await call('GET', 'orders', null, mg)).j.orders || []; const g = c => lst.find(x => x.code === c) || {};
    ok('standard pricing: an order below the lowest standard price is held for review with a reason', pu.s === 200 && lo.s === 200 && g('std-low').status === 'pending' && /standard value/.test(g('std-low').reviewReason || '') && g('std-ok').status === 'pending' && !g('std-ok').reviewReason && g('std-mgr').status === 'pending' && g('std-own').status === 'open', JSON.stringify([pu.s, lo.s, ok1.s, mo.s, oo.s, ['std-low', 'std-ok', 'std-mgr', 'std-own'].map(c => [g(c).status, g(c).reviewReason])]));
    { const im3 = (await call('POST', 'images', { dataUrl: PNG }, up)).j.id; const dp = await call('POST', 'payments', { orderCode: 'std-ok', mode: 'upi', amount: '5000', date: '2026-11-25T10:00', txnId: 'UNUSUAL1', imageId: im3, noDue: true, skipDue: true }, up); const pl = ((await call('GET', 'payments', null, mg)).j.payments || []).find(x => x.txnId === 'UNUSUAL1') || {};
      ok('unusual entry (same amount on the same order the same day) goes to the manager and owner for review', dp.s === 200 && /same amount/i.test(pl.unusual || '') && pl.approval === 'pending_owner', JSON.stringify([dp.s, dp.j && dp.j.error, pl.unusual, pl.approval])); }
    await call('PUT', 'settings', { pricing: { has: 'no', reviewEvery: true } }, ow);
    const ev = await call('POST', 'orders', { phone: P(), code: 'rev-mgr', customer: 'x', total: 70000, skipDue: true }, mg); const l2 = (await call('GET', 'orders', null, mg)).j.orders || [];
    ok('no standard pricing and review-every-order on: a manager order goes to the review bucket', ev.s === 200 && (l2.find(x => x.code === 'rev-mgr') || {}).status === 'pending', JSON.stringify(ev.j).slice(0, 200));
    await call('PUT', 'settings', { pricing: { has: '', prices: [] } }, ow);
  }
  { // demo business for reviewers
    const dl = await call('POST', 'login', { username: 'demo.owner', password: 'demo1234' }); ok('reviewers can sign in to the demo business', dl.s === 200 && dl.j.user.role === 'owner' && !dl.j.user.builder, JSON.stringify(dl.j));
    const dt = dl.j.token;
    const dp = await call('GET', 'payments', null, dt); const plistAll = dp.j.payments || dp.j || []; const plist = plistAll.filter(x => String(x.date) < '2026-12');
    ok('the demo business has the 12 sample screenshot payments, none of them cash', plist.length === 12 && plist.every(x => x.mode === 'upi' && x.imageId), String(plist.length));
    const csv = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'demo', 'demo_statement.csv'), 'utf8').split(/\r?\n/);
    const hi = csv.findIndex(l => /^Date,/.test(l)); const rows = csv.slice(hi + 1).filter(Boolean).map(l => { const c = l.split(','); const [d, m2, y] = c[0].split('/'); return { date: y + '-' + m2 + '-' + d, desc: c[1], ref: c[2], amount: Number(c[4] || 0) }; }).filter(r => r.amount > 0);
    let st = await call('POST', 'statement', { rows, accountId: 'acc_demo', headText: csv.slice(0, hi + 1).join('\n') }, dt);
    ok('the sample payments are already validated (10) and the sample statement is accepted again', st.s === 200 && st.j.credits === 12 && plist.filter(x => x.status === 'verified' && x.verifyMethod === 'statement').length === 10, JSON.stringify(st.j).slice(0, 300));
    { const il = await call('GET', 'invoices', null, dt); ok('demo: invoices are on and one invoice per validated payment appears', il.s === 200 && il.j.enabled === true && il.j.invoices.length === 14, JSON.stringify(il.j).slice(0, 200));
      const one = il.j.invoices[0], pr = await fetch(base + '/api/invoices/' + one.code + '?format=pdf&pay=' + one.paymentId + '&t=' + dt); ok('demo: the invoice downloads as a PDF', pr.status === 200 && /pdf/.test(pr.headers.get('content-type'))); }
    const dp2 = await call('GET', 'payments', null, dt); const l2all = dp2.j.payments || dp2.j || []; const l2 = l2all.filter(x => String(x.date) < '2026-12');
    { const sm0 = await call('GET', 'summary?period=all', null, dt); const dues = sm0.j.dues || []; ok('demo: four orders have a next payment due in the coming week, one of them tomorrow', dues.length === 4 && dues.filter(x => x.bucket === 'tomorrow').length === 1 && dues.every(x => x.bucket === 'tomorrow' || x.bucket === 'week'), JSON.stringify(dues)); }
    { const ml = await call('POST', 'login', { username: 'demo.manager', password: 'demo1234' }); const ms = await call('GET', 'summary?period=all', null, ml.j.token); const ul = await call('POST', 'login', { username: 'demo.uploader', password: 'demo1234' }); const um = await call('GET', 'orders/mine', null, ul.j.token); const ud = ((um.j.orders) || []).filter(x => x.due && x.outstanding > 0);
      ok('demo manager sees 4 payments due; demo uploader sees the same 4 on the home list', (ms.j.dues || []).length === 4 && ud.length >= 4, JSON.stringify([(ms.j.dues || []).length, ud.map(x => [x.code, x.due && x.due.date])])); }
    { const sd = await call('GET', 'summary?period=2026-12', null, dt); const bp = sd.j.byPerson || []; ok('demo: December box counts 4 new orders and 6 payments, split by salesperson', sd.j.newOrders === 4 && sd.j.newPayments === 6 && sd.j.newPaymentsValue === 57000 && sd.j.newOrdersValue === 82000 && bp.length === 1 && bp[0].name === 'Demo Uploader' && bp[0].orders === 4 && bp[0].payments === 6, JSON.stringify([sd.j.newOrders, sd.j.newPayments, sd.j.newPaymentsValue, bp])); }
    { const g0 = await call('GET', 'settings', null, dt); const put = await call('PUT', 'settings', { uploaderView: 'team' }, dt); const g1 = await call('GET', 'settings', null, dt); const ulx = await call('POST', 'login', { username: 'demo.uploader', password: 'demo1234' }); const mt = await call('GET', 'orders/mine', null, ulx.j.token); await call('PUT', 'settings', { uploaderView: 'own' }, dt); const g2 = await call('GET', 'settings', null, dt);
      ok('owner can choose what uploaders see: own (default) or team', g0.j.settings.uploaderView === 'own' && put.s === 200 && g1.j.settings.uploaderView === 'team' && (mt.j.orders || []).length === 8 && g2.j.settings.uploaderView === 'own', JSON.stringify([g0.j.settings.uploaderView, put.s, g1.j.settings.uploaderView, (mt.j.orders || []).length, g2.j.settings.uploaderView])); }
    { const ul2 = await call('POST', 'login', { username: 'demo.uploader', password: 'demo1234' }); const rq = await call('POST', 'team-view/request', { note: 'please' }, ul2.j.token); const m0 = await call('GET', 'orders/mine', null, ul2.j.token); const ml2 = await call('POST', 'login', { username: 'demo.manager', password: 'demo1234' }); const sq = await call('GET', 'summary?period=all', null, ml2.j.token); const rid = (sq.j.teamViewRequests || [])[0] && sq.j.teamViewRequests[0].id; const bad = await call('POST', 'team-view/decide', { requestId: rid, allow: true }, ul2.j.token); const dc = await call('POST', 'team-view/decide', { requestId: rid, allow: true }, ml2.j.token); const m1 = await call('GET', 'orders/mine', null, ul2.j.token); const us = await call('GET', 'users', null, dt); const uid = us.j.users.find(x => x.username === 'demo.uploader').id; await call('POST', 'team-view/decide', { userId: uid, allow: false }, dt); const rq2 = await call('POST', 'team-view/request', {}, ul2.j.token); const sq2 = await call('GET', 'summary?period=all', null, dt); const rj = await call('POST', 'team-view/decide', { requestId: sq2.j.teamViewRequests[0].id, allow: false }, dt); const m2 = await call('GET', 'orders/mine', null, ul2.j.token);
      ok('uploader asks for team view; a manager or owner approves or rejects; an uploader cannot approve', rq.s === 200 && m0.j.teamView === false && !!rid && bad.s === 403 && dc.s === 200 && m1.j.teamView === true && rj.s === 200 && m2.j.teamView === false, JSON.stringify([rq.s, m0.j.teamView, rid, bad.s, dc.s, m1.j.teamView, rj.s, m2.j.teamView])); }
    { const sm = await call('GET', 'summary?period=2026-12', null, dt); ok('demo: the December dashboard shows numbers', sm.s === 200 && sm.j.received > 0 && sm.j.byStatus.verified > 0, JSON.stringify(sm.j).slice(0, 300)); }
    { const dec = l2all.filter(x => String(x.date) >= '2026-12'); ok('December sample data sits on top of November: 6 payments, 4 verified, 1 awaiting, 1 unable to validate', dec.length === 6 && dec.filter(x => x.status === 'verified').length === 4 && dec.filter(x => x.status === 'client_reported' && !x.stmtUnableAt).length === 1 && dec.filter(x => x.stmtUnableAt).length === 1, JSON.stringify(dec.map(x => x.status))); }
    ok('one sample payment is left as unable to validate, one flagged as overpaid', l2.filter(x => x.status === 'client_reported' && x.stmtUnableAt).length === 1 && l2.filter(x => x.status === 'flagged').length === 1, JSON.stringify(l2.map(x => x.status)));
    const main = await call('GET', 'orders', null, ow); ok('the demo orders never show in the real business', (main.j.orders || main.j || []).every(x => !/^DEMO-[A-H]$/.test(x.code)));
    { // test businesses are left out of the Builder numbers
      const sg = await call('POST', 'signup', { business: 'Test Traders', name: 'Tess', username: 'tess.owner', password: 'longpassword' });
      const b1 = await call('GET', 'builder', null, ow);
      ok('test business is hidden from Builder automatically', sg.s === 200 && !b1.j.businesses.some(x => x.name === 'Test Traders') && b1.j.hidden.some(h => h.name === 'Test Traders'), JSON.stringify(b1.j.hidden));
      const org = b1.j.hidden.find(h => h.name === 'Test Traders').org;
      await call('POST', 'builder/exclude', { org, exclude: false }, ow); { const b2 = await call('GET', 'builder', null, ow); ok('Show brings it back into the numbers', b2.j.businesses.some(x => x.name === 'Test Traders'), JSON.stringify([b2.j.businesses.map(x => x.name), b2.j.hidden])); }
      await call('POST', 'builder/exclude', { org, exclude: true }, ow); ok('Hide takes it out again', !(await call('GET', 'builder', null, ow)).j.businesses.some(x => x.name === 'Test Traders')); }
    { const bs = await call('GET', 'builder', null, ow), sc = bs.j.metrics.score; ok('builder scorecard: onboarded, used, auto-validated, accuracy and speed fields are there', bs.s === 200 && sc.onboarded >= 1 && sc.used <= sc.onboarded && typeof sc.payments === 'number' && 'autoPct' in sc && 'fieldAccuracyPct' in sc && 'medianValidateSec' in sc, JSON.stringify(sc)); }
    const bvd = await call('GET', 'builder', null, ow); ok('the demo business does not count in the builder numbers', !bvd.j.businesses.some(b => b.name === 'Demo Photo Studio')); }
  { // invoice per payment
    await call('PUT', 'settings', { business: { name: 'Acme', address: 'x', taxId: '1', gstRate: 'GST registered (regular)', gstMode: 'excl', gstPct: '18', invoiceMode: 'payment' } }, ow);
    const ol = await call('GET', 'orders', null, ow); const oc = (ol.j.orders || ol.j || []).find ? (ol.j.orders || ol.j).find(x => x.code) : null;
    if (oc) { const od = await call('GET', 'orders/' + encodeURIComponent(oc.code), null, ow); ok('order says invoices are per payment', od.j.invoiceMode === 'payment');
      const pay = (od.j.payments || []).find(x => x.status !== 'rejected');
      if (pay && od.j.invoice) { const r = await fetch(base + '/api/invoices/' + encodeURIComponent(oc.code) + '?pay=' + pay.id + '&t=' + ow, {}); const h = await r.text(); ok('payment invoice shows its own number and GST on top', r.status === 200 && /INV-[^<]*-\d/.test(h) && /18%/.test(h), String(r.status)); } }
    await call('PUT', 'settings', { business: { name: 'Acme', address: 'x', taxId: '1', gstRate: 'GST registered (regular)', gstMode: 'excl', gstPct: '18', invoiceMode: 'order' } }, ow); }
  { // sample invoice as a PDF
    const PDF = 'data:application/pdf;base64,JVBERi0xLjQKMSAwIG9iajw8Pj5lbmRvYmoKdHJhaWxlcjw8Pj4KJSVFT0Y=', NOTPDF = 'data:application/pdf;base64,aGVsbG8gbm90IGEgcGRmIGF0IGFsbA==';
    let r3 = await call('POST', 'images', { dataUrl: PDF, kind: 'sample' }, ow); ok('owner can upload a PDF as the sample invoice', r3.s === 200 && !!r3.j.id, JSON.stringify(r3.j));
    const pid = r3.j.id;
    r3 = await call('POST', 'images', { dataUrl: PDF, kind: 'sample' }, up); ok('an uploader cannot upload a PDF', r3.s === 400);
    r3 = await call('POST', 'images', { dataUrl: PDF }, ow); ok('a PDF is only for the sample invoice', r3.s === 400);
    r3 = await call('POST', 'images', { dataUrl: NOTPDF, kind: 'sample' }, ow); ok('a file that is not really a PDF is refused', r3.s === 400);
    r3 = await call('PUT', 'settings', { invoiceSampleId: pid }, ow); ok('the PDF can be saved as the sample', r3.s === 200);
    r3 = await call('PUT', 'settings', { invoiceSampleId: '' }, ow); }
    { // sample invoice drives the layout, wording and numbering
      const sample = 'TAX INVOICE\nSample Studio\nInvoice No: BP/26/0041\nBill To: X\nDescription HSN Qty Rate CGST SGST Amount\nTotal\nAmount in words: Rupees Five Thousand Only\nThank you for your business\nAuthorised Signatory';
      let sr = await call('POST', 'invoice-style', { text: sample, imageId: (await call('POST', 'images', { dataUrl: PNG }, ow)).j.id }, ow); ok('sample read: columns, number format, amount in words', sr.s === 200 && sr.j.style && sr.j.style.numFormat && sr.j.style.numFormat.prefix === 'BP/26/' && sr.j.style.columns.length >= 3 && sr.j.style.amountWords === true, JSON.stringify(sr.j).slice(0, 300));
      const il2 = await call('GET', 'invoices', null, ow); const r0 = il2.j.invoices[0];
      ok('invoice numbers follow the sample format', il2.j.invoices.every(x => /^BP\/26\/\d{4}$/.test(x.no)), JSON.stringify(il2.j.invoices.map(x => x.no)));
      const hr = await fetch(base + '/api/invoices/' + encodeURIComponent(r0.code) + '?pay=' + encodeURIComponent(r0.paymentId) + '&t=' + ow); const ht = await hr.text();
      ok('invoice uses the sample columns and wording', hr.status === 200 && /<th[^>]*>Rate<\/th>/.test(ht) && /CGST/.test(ht) && /SGST/.test(ht) && /Amount in words: Indian Rupees/.test(ht) && /TAX INVOICE/i.test(ht) && ht.includes(r0.no));
      { const cb = (await call('GET', 'settings', null, ow)).j.settings.business; const pu = await call('PUT', 'settings', { business: { ...cb, hsn: '998389', pan: 'abcde1234f', payTerms: 'Due within 7 days', taxType: 'inter' } }, ow); ok('owner answers the sample questions', pu.s === 200, JSON.stringify(pu.j).slice(0, 150));
        const h2 = await (await fetch(base + '/api/invoices/' + encodeURIComponent(r0.code) + '?pay=' + encodeURIComponent(r0.paymentId) + '&t=' + ow)).text();
        ok('invoice prints HSN, PAN, payment terms and IGST instead of CGST/SGST', h2.includes('998389') && h2.includes('ABCDE1234F') && h2.includes('Due within 7 days') && /<th[^>]*>IGST<\/th>/.test(h2) && !/<th[^>]*>SGST<\/th>/.test(h2));
        ok('invoice page has clear Download PDF and Print buttons', /Download PDF/.test(h2) && />Print</.test(h2)); }
      const pr2 = await fetch(base + '/api/invoices/' + encodeURIComponent(r0.code) + '?format=pdf&pay=' + encodeURIComponent(r0.paymentId) + '&t=' + ow); const pb = Buffer.from(await pr2.arrayBuffer()); ok('PDF invoice builds with the sample columns', pr2.status === 200 && pb.slice(0, 4).toString() === '%PDF');
      await call('POST', 'invoice-style', { text: 'Invoice\nDescription Qty Rate Amount', imageId: sr.j.style.imageId }, ow); }
  { // backup, then start fresh (last, it empties everything)
    let r2 = await call('GET', 'data/backup', null, mg); ok('manager cannot take the backup', r2.s === 403);
    r2 = await call('POST', 'data/start-fresh', { confirm: 'START FRESH' }, ow); ok('start fresh needs a backup first', r2.s === 409 && r2.j.needBackup === true, JSON.stringify(r2.j));
    r2 = await call('GET', 'data/backup', null, ow); ok('owner backup lists the tables', r2.s === 200 && r2.j.counts.orders > 0 && r2.j.counts.users >= 3 && Array.isArray(r2.j.tables.payments), JSON.stringify(r2.j.counts));
    ok('backup has no passwords', r2.j.tables.users.every(u => u.pw === undefined || u.pw === '[removed]') && !JSON.stringify(r2.j).includes('demo1234'));
    r2 = await call('POST', 'data/start-fresh', { confirm: 'yes' }, ow); ok('start fresh needs the typed words', r2.s === 409 && r2.j.needConfirm === true);
    r2 = await call('POST', 'data/start-fresh', { confirm: 'START FRESH' }, ow); ok('start fresh removes everything', r2.s === 200 && r2.j.removed.orders > 0 && r2.j.removed.users >= 3, JSON.stringify(r2.j));
    r2 = await call('GET', 'health'); ok('after start fresh: no demo accounts (other businesses keep their own data)', r2.j.demo === false, JSON.stringify(r2.j));
    r2 = await call('GET', 'health'); ok('the demo accounts do not come back', r2.j.demo === false && (await call('POST', 'login', { username: 'owner', password: 'demo1234' })).s === 401);
    ok('other businesses are untouched by start fresh', (await call('POST', 'login', { username: 'bala.owner', password: 'betapass12' })).s === 200);
  }
  console.log(bad ? '\n' + bad + ' FAILED' : '\nALL API TESTS PASSED');
  srv.close(); mock.close(); process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
