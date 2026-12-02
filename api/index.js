'use strict';
// One serverless function handles every /api/* route (keeps us inside Vercel's free function limit).
const crypto = require('crypto');
const db = require('./_lib/db');
const A = require('./_lib/auth');
const { parseUpi, parseSchedule, parseInvoiceStyle } = require('./_lib/parse');
const { appendRow } = require('./_lib/connectors');
const { dispatch, dispatchOrder, validateUrl, sheetIdFromLink, prepareSheet, sheetsConfig, catalog, pickCols, PAY_COLS, ORD_COLS, PAY_DEFAULT, ORD_DEFAULT, payRow, API_FIELDS, API_DEFAULT } = require('./_lib/connectors');

const RANK = { uploader: 1, manager: 2, owner: 3 };
const VERIFIED = ['verified', 'cash_confirmed'];
const UNVERIFIED = ['client_reported', 'cash_pending'];
const MODES = ['upi', 'transfer', 'cheque', 'card', 'cash'];
const r2 = n => Math.round(Number(n) * 100) / 100;
const lc = s => String(s || '').trim().toLowerCase();

class HttpErr extends Error { constructor(code, msg, extra) { super(msg); this.code = code; this.extra = extra; } }
function send(res, code, obj) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') { try { return JSON.parse(req.body || '{}'); } catch (e) { throw new HttpErr(400, 'Bad request'); } }
    if (Buffer.isBuffer(req.body)) { try { return JSON.parse(req.body.toString() || '{}'); } catch (e) { throw new HttpErr(400, 'Bad request'); } }
    return req.body;
  }
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > 6e6) throw new HttpErr(413, 'File too large'); chunks.push(c); }
  const s = Buffer.concat(chunks).toString();
  if (!s) return {};
  try { return JSON.parse(s); } catch (e) { throw new HttpErr(400, 'Bad request'); }
}

// The builder is ONE person: the first owner account of the original business. A second owner added later is not the builder.
const isBuilder = async u => { if (u.role !== 'owner' || (u.orgId || 'main') !== 'main') return false; const o = (await db.allGlobal('users')).filter(x => x.role === 'owner' && (x.orgId || 'main') === 'main').sort((p, q) => String(p.created).localeCompare(String(q.created)) || String(p.id).localeCompare(String(q.id)))[0]; return !!o && o.id === u.id; };
const pubUser = u => ({ id: u.id, name: u.name, username: u.username, role: u.role, active: u.active !== false, teamView: u.teamView === true });
const pubUserB = async u => ({ ...pubUser(u), ...((await isBuilder(u)) ? { builder: true } : {}) });

async function audit(me, action, entity, entityId, detail) {
  try { await db.insert('audit', { at: new Date().toISOString(), by: me ? me.name + ' (' + me.role + ')' : 'system', byId: me ? me.id : null, action, entity, entityId, detail: String(detail || '').slice(0, 400) }); } catch (e) { /* never block the action */ }
}

// ---------- seed / setup ----------
async function ensureSeed() {
  const users = await db.all('users');
  if (users.length || process.env.NO_DEMO === '1' || ((await db.get('settings', 'main')) || {}).noDemo) return;
  const mk = (name, username, role) => db.insert('users', { name, username, role, active: true, pw: A.hashPassword('demo1234'), demo: true });
  await mk('Demo Owner', 'owner', 'owner');
  await mk('Demo Manager', 'manager', 'manager');
  await mk('Demo Uploader', 'uploader', 'uploader');
  const o = (code, customer, total) => db.insert('orders', { code, customer, total, status: 'open', note: 'Demo order', demo: true, createdBy: 'system' });
  await o('DEMO-1001', 'Demo client A', 100000);
  await o('DEMO-1002', 'Demo client B', 60000);
  await o('DEMO-1003', 'Demo client C', 45000);
}

// ---------- a ready-made demo business for reviewers ----------
// Sample data only: amounts, dates and transaction IDs come from 12 real payment-app screenshots; the client names are made up.
// Everything is created once, on the first demo sign-in, inside its own private business.
const DEMO_ORG = 'org_demo';
const DEMO_ORDERS = [
  { code: 'DEMO-A', customer: 'Demo client A (wedding shoot)', total: 20000, phone: '9000000001', pays: [
    ['2026-11-19', 5000, '319528516136', 'acbceb49'], ['2026-11-22', 2000, '319731456048', 'd09c8201'], ['2026-11-24', 4000, '468434730966', '0f6c53ce']] },
  { code: 'DEMO-B', customer: 'Demo client B (corporate event)', total: 15000, phone: '9000000002', pays: [
    ['2026-11-20T19:45', 2000, 'T2611201945059984134495', 'a0b66d1e'], ['2026-11-21T09:33', 2000, 'T2611210932581721202362', '890571ed'], ['2026-11-22T09:12', 1000, '632645158678', '28e4ea26'], ['2026-11-23T17:35', 5000, '111267979197', '25d9e307']] },
  { code: 'DEMO-C', customer: 'Demo client C (product shoot)', total: 12000, phone: '9000000003', pays: [
    ['2026-11-22', 9000, '618686080368', 'c198e431'], ['2026-11-23T20:01', 2000, '632739967036', '1166ac8c']] },
  { code: 'DEMO-D', customer: 'Demo client D (family portraits)', total: 10000, phone: '9000000004', pays: [
    ['2026-11-24T22:03', 2000, '111279719729', '751d51ca'], ['2026-11-25', 4000, '632933077307', '3fac7928'], ['2026-11-26', 4500, '133371160070', '81ff5425']] },
];
// Invoices are on in the sample business: one invoice per validated payment, so reviewers see them appear after the sample statement is checked.
const DEMO_UNMATCHED = '111267979197';
async function demoInvoices() {
  const st = await getSettings(), b = st.business || {};
  if (b.noInvoice || b.invoiceAns !== 'yes' || b.invoiceMode !== 'payment') await saveSettings({ business: { ...b, noInvoice: false, invoiceAns: 'yes', invoiceMode: 'payment', contact: b.contact || 'demo@paymentcontrol.app' } });
  // The sample payments start already checked against the sample statement (10 matched, 1 not found, 1 over-paid)
  for (const p of await db.all('payments')) {
    if (!p.demo || p.demoKeep || p.status !== 'client_reported' || p.stmtUnableAt) continue;
    if (p.txnId === DEMO_UNMATCHED) await db.update('payments', p.id, { stmtUnableAt: '2026-11-27T09:00:00.000Z', stmtReason: 'a credit of the same amount exists but its transaction or reference number does not match' });
    else await db.update('payments', p.id, { status: 'verified', reason: '', verifyMethod: 'statement', accountId: 'acc_demo', accountProof: 'Account ending 4321', verifiedBy: 'Bank statement', verifiedAt: '2026-11-27T09:00:00.000Z', verifyNote: 'Matched on amount, reference number, date with the sample bank statement.' });
  }
  const have = new Set((await db.all('invoices')).map(i => i.orderCode));
  for (const o of DEMO_ORDERS.concat(DEMO_DEC)) if (!have.has(o.code) && (await db.all('orders')).some(x => x.code === o.code)) await db.insert('invoices', { orderCode: o.code, no: 'INV-' + o.code, generatedBy: 'Demo' });
}
// December sample data, added on top of November (nothing is removed). Made-up names and numbers only.
const DEMO_DEC = [
  { code: 'DEMO-E', customer: 'Demo client E (pre-wedding shoot)', total: 25000, phone: '9000000005', pays: [['2026-12-01T09:20', 10000, 'T2612010920115544332211', 'ok'], ['2026-12-01T11:05', 8000, '612345098701', 'ok']] },
  { code: 'DEMO-F', customer: 'Demo client F (baby shoot)', total: 18000, phone: '9000000006', pays: [['2026-12-01T10:10', 18000, 'T2612011010227788990011', 'ok']] },
  { code: 'DEMO-G', customer: 'Demo client G (brand shoot)', total: 30000, phone: '9000000007', pays: [['2026-12-01T09:45', 12000, '612345098702', 'ok'], ['2026-12-01T12:30', 6000, 'T2612011230334455667788', 'wait']] },
  { code: 'DEMO-H', customer: 'Demo client H (engagement shoot)', total: 9000, phone: '9000000008', pays: [['2026-12-01T12:50', 3000, '612345098703', 'unable']] }
];
async function demoDecember() {
  const up = (await db.all('users')).find(u => u.username === 'demo.uploader');
  if (!up) return;
  const have = new Set((await db.all('orders')).map(o => o.code));
  for (const o of DEMO_DEC) {
    if (have.has(o.code)) continue;
    await db.insert('orders', { code: o.code, customer: o.customer, total: o.total, status: 'open', note: 'Sample order', phone: o.phone, createdBy: up.name, createdById: up.id, demo: true, created: o.pays[0][0].slice(0, 10) + 'T09:00:00.000Z' });
    let seq = 0;
    for (const [when, amount, txnId, kind] of o.pays) {
      seq++;
      const state = kind === 'ok' ? { status: 'verified', reason: '', verifyMethod: 'statement', accountId: 'acc_demo', accountProof: 'Account ending 4321', verifiedBy: 'Bank statement', verifiedAt: '2026-12-01T13:00:00.000Z', verifyNote: 'Matched on amount, reference number, date with the sample bank statement.' }
        : kind === 'unable' ? { status: 'client_reported', reason: '', demoKeep: true, stmtUnableAt: '2026-12-01T13:00:00.000Z', stmtReason: 'a credit of the same amount exists but its transaction or reference number does not match' }
        : { status: 'client_reported', reason: '', demoKeep: true };
      await db.insert('payments', { orderCode: o.code, mode: 'upi', amount, date: when, txnId, seq, seqReason: '', payer: o.customer.split(' (')[0], payee: 'Demo Photo Studio', imageId: '', note: '', ...state, approval: '', createdBy: up.id, createdByName: up.name, ocr: 'high', attention: false, demo: true, created: when.slice(0, 10) + 'T' + when.slice(11) + ':00.000Z' });
    }
  }
}
// Sample next-payment dates that always sit in the coming week (tomorrow, in 2, 4 and 6 days), refreshed whenever they have passed.
const DEMO_DUE = { 'DEMO-E': 1, 'DEMO-C': 2, 'DEMO-G': 4, 'DEMO-A': 6 };
async function demoDue() {
  const today = todayIST();
  for (const o of await db.all('orders')) {
    const n = DEMO_DUE[o.code];
    if (n == null || (Array.isArray(o.schedule) && o.schedule.length)) continue;
    if (o.nextDue && o.nextDue >= today) continue;
    await db.update('orders', o.id, { nextDue: new Date(Date.parse(today + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10) });
  }
}
async function ensureDemoOrg() {
  if ((await db.allGlobal('users')).some(u => u.username === 'demo.owner')) { db.setOrg(DEMO_ORG); await demoDecember(); await demoDue(); await demoInvoices(); return; }
  db.setOrg(DEMO_ORG);
  const fs = require('fs'), path = require('path');
  await db.insert('settings', { id: 'main', businessName: 'Demo Photo Studio', noDemo: true, demoOrg: true, onboarded: true,
    business: { name: 'Demo Photo Studio', address: '12 Demo Road, Bengaluru', taxNA: true, gstRate: 'Not registered', noInvoice: false, invoiceAns: 'yes', invoiceMode: 'payment', contact: 'demo@paymentcontrol.app', kind: 'Service', industry: 'Photography' },
    accounts: [{ id: 'acc_demo', name: 'Demo Photo Studio', bank: 'Demo Bank', last4: '4321', upi: [] }] });
  const mk = (name, username, role) => db.insert('users', { name, username, role, active: true, pw: A.hashPassword('demo1234'), demo: true });
  await mk('Demo Owner', 'demo.owner', 'owner'); await mk('Demo Manager', 'demo.manager', 'manager');
  const up = await mk('Demo Uploader', 'demo.uploader', 'uploader');
  for (const o of DEMO_ORDERS) {
    await db.insert('orders', { code: o.code, customer: o.customer, total: o.total, status: 'open', note: 'Sample order', phone: o.phone, createdBy: up.name, createdById: up.id, demo: true, created: o.pays[0][0].slice(0, 10) + 'T09:00:00.000Z' });
    let seq = 0, paid = 0;
    for (const [when, amount, txnId, file] of o.pays) {
      seq++; paid += amount;
      let imageId = '';
      try { const b64 = fs.readFileSync(path.join(__dirname, '_lib', 'demo', file + '.jpg')).toString('base64'); imageId = (await db.insert('images', { dataUrl: 'data:image/jpeg;base64,' + b64, createdBy: up.id })).id; } catch (e) { /* the sample works without the picture */ }
      const over = paid > o.total + 0.005;
      await db.insert('payments', { orderCode: o.code, mode: 'upi', amount, date: when, txnId, seq, seqReason: '', payer: o.customer.split(' (')[0], payee: 'Demo Photo Studio', imageId, note: '', ...(over ? { status: 'flagged', reason: 'overpayment' } : txnId === DEMO_UNMATCHED ? { status: 'client_reported', reason: '', stmtUnableAt: '2026-11-27T09:00:00.000Z', stmtReason: 'a credit of the same amount exists but its transaction or reference number does not match' } : { status: 'verified', reason: '', verifyMethod: 'statement', accountId: 'acc_demo', accountProof: 'Account ending 4321', verifiedBy: 'Bank statement', verifiedAt: '2026-11-27T09:00:00.000Z', verifyNote: 'Matched on amount, reference number, date with the sample bank statement.' }), approval: '', createdBy: up.id, createdByName: up.name, ocr: 'high', attention: over, demo: true, created: when.slice(0, 10) + 'T10:00:00.000Z' });
    }
  }
  await demoDecember();
  await demoDue();
  await demoInvoices();
}


// ---------- free trial and plans ----------
// New businesses get a 15-day free trial. After it ends, and until the owner subscribes, nothing can be added or changed (everything can still be read, so no data is ever locked away).
// The original business and the demo are exempt. There is no payment gateway yet: the owner asks to subscribe and the builder switches the plan on after payment is received.
const TRIAL_DAYS = 15;
const PLANS = { basic: { name: 'Basic', month: 1000, year: 8000 }, api: { name: 'With API integration', month: 1200, year: 10000 } };
async function billingOf(u) {
  if (!u.orgId || u.orgId === 'main' || u.orgId === DEMO_ORG || u.demo) return { state: 'exempt' };
  const s = await db.get('settings', 'main');
  let start = s && s.trialStart;
  if (!start) { start = new Date().toISOString(); if (s) await db.update('settings', 'main', { trialStart: start }); else await db.insert('settings', { id: 'main', trialStart: start }); }
  const request = (s && s.subRequest) || null;
  const sub = s && s.subscription;
  if (sub && sub.active && (!sub.until || +new Date(sub.until) > Date.now())) return { state: 'subscribed', plan: sub.plan || '', term: sub.term || '', until: sub.until || '', request };
  if (sub && sub.active && sub.until) return { state: 'expired', daysLeft: 0, renewal: true, plan: sub.plan || '', term: sub.term || '', until: sub.until, request };
  const end = new Date(+new Date(start) + TRIAL_DAYS * 864e5), left = Math.ceil((end - Date.now()) / 864e5);
  return { state: left > 0 ? 'trial' : 'expired', daysLeft: Math.max(0, left), trialEnds: end.toISOString(), request };
}

async function authed(req, url, min) {
  let tok = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!tok && url) tok = url.searchParams.get('t') || '';
  const p = A.verifyToken(tok);
  if (!p) throw new HttpErr(401, 'Please sign in again');
  const u = await db.get('users', p.uid);
  if (!u || u.active === false) throw new HttpErr(401, 'This account is not active');
  if (RANK[u.role] < RANK[min]) throw new HttpErr(403, 'Your role cannot do this');
  db.setOrg(u.orgId);
  if (req.method && req.method !== 'GET' && req.method !== 'HEAD' && !(url && /\/billing\b/.test(url.pathname))) {
    const bl = await billingOf(u);
    if (bl.state === 'expired') throw new HttpErr(402, 'Your 15-day free trial has ended. Subscribe to keep adding and changing things. Everything you entered is safe and can still be viewed.');
  }
  // A demo user who stays signed in (no new login) still gets the December sample data, once per server instance.
  if (u.orgId === DEMO_ORG && !global.__demoDecDone) { global.__demoDecDone = true; try { await demoDecember(); await demoDue(); await demoInvoices(); } catch (e) { global.__demoDecDone = false; } }
  return u;
}

// ---------- calculations ----------
const isSystem = p => p.status === 'verified' && p.verifyMethod === 'statement';
const isManual = p => p.status === 'cash_confirmed' || (p.status === 'verified' && p.verifyMethod !== 'statement');
function sums(pays) {
  const s = { verified: 0, unverified: 0, flagged: 0, validated: 0, manual: 0 };
  for (const p of pays) {
    if (VERIFIED.includes(p.status)) s.verified += p.amount;
    else if (UNVERIFIED.includes(p.status)) s.unverified += p.amount;
    else if (p.status === 'flagged') s.flagged += p.amount;
    if (isSystem(p)) s.validated += p.amount; else if (isManual(p)) s.manual += p.amount;
  }
  for (const k of Object.keys(s)) s[k] = r2(s[k]);
  return s;
}

const digits = x => String(x || '').replace(/\D/g, '');
// Indian mobile number: exactly 10 digits, with an optional +91 or 0 in front. Returns the 10 digits or ''.
const tenDigits = x => { let d = digits(x); if (d.length === 12 && d.startsWith('91')) d = d.slice(2); else if (d.length === 11 && d.startsWith('0')) d = d.slice(1); return d.length === 10 ? d : ''; };
const NOTE_MANUAL = 'Manually validated, not system validated';
const NOTE_PROVIDE = 'Upload a statement to validate this payment';
const NOTE_UNABLE = 'Unable to validate with the statements provided. Upload another statement, or a manager can review it manually.';
function unitsOf(u) { const n = Number(String(u == null ? '' : u).replace(/,/g, '')); return Number.isFinite(n) && n > 0 && n <= 1e7 ? Math.round(n * 1000) / 1000 : 0; }
function acctLabel(p, accs) {
  if (p.mode === 'cash') return 'Cash';
  const a = (accs || []).find(x => x.id === p.accountId);
  return a ? 'Received in ' + (a.bank ? a.bank + ' ' : '') + a.name + ' ····' + a.last4 : '';
}
function payNote(p) {
  if (isSystem(p)) return 'Validated against the bank statement';
  if (p.mode === 'cash' && isManual(p)) return 'Cash: validated manually by the owner. No bank statement can match cash';
  if (isManual(p)) return NOTE_MANUAL;
  if (p.status === 'client_reported') return p.stmtUnableAt ? 'Unable to validate: ' + (p.stmtReason || 'not found in the statement provided') + '. Upload another statement, or a manager can review it manually.' : NOTE_PROVIDE;
  if (p.status === 'cash_pending') return 'Waiting for the owner to approve cash';
  return '';
}

const todayIST = () => new Date(Date.now() + 19800000).toISOString().slice(0, 10);
const isDay = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(d + 'T00:00:00Z'));
// Optional payment plan on an order: either a full instalment schedule or just the next due date.
function parseDue(body, total) {
  const out = {};
  if (Array.isArray(body.schedule) && body.schedule.length) {
    if (body.schedule.length > 24) throw new HttpErr(400, 'Up to 24 instalments');
    const rows = body.schedule.map(r => ({ date: String((r && r.date) || ''), amount: r2(r && r.amount) }));
    if (rows.some(r => !isDay(r.date) || !(r.amount > 0))) throw new HttpErr(400, 'Each instalment needs a date and an amount');
    if (r2(rows.reduce((s, r) => s + r.amount, 0)) > total + 0.005) throw new HttpErr(400, 'The instalments add up to more than the order total');
    out.schedule = rows.sort((a, b) => a.date.localeCompare(b.date));
  } else if (body.nextDue) {
    if (!isDay(String(body.nextDue))) throw new HttpErr(400, 'Enter the next payment due date');
    out.nextDue = String(body.nextDue);
  }
  return out;
}
// What the salesperson should chase next: first instalment not yet covered, or the single due date.
function dueInfo(o, collected, outstanding) {
  if (!(outstanding > 0.005)) return null;
  let date = '', amount = outstanding;
  if (Array.isArray(o.schedule) && o.schedule.length) {
    let cum = o.scheduleBase || 0;
    for (const r of o.schedule) { cum = r2(cum + r.amount); if (cum > collected + 0.005) { date = r.date; amount = r2(cum - collected); break; } }
  } else if (o.nextDue) date = o.nextDue;
  return date ? { date, amount, overdue: date < todayIST() } : null;
}
// ----- AI triage of feedback and escalations (needs OPENROUTER_API_KEY, free Qwen model, or ANTHROPIC_API_KEY; without a key notes simply stay "received")
const AI_SYS = 'You are the support assistant inside "Payment Control", a payment tracking app for small businesses in India. Roles: uploader, manager, owner. Payments are reported by screenshot, validated by bank statement upload (Validated by system) or by hand (Validated manually); cash needs the owner approval. A user sent feedback or reported a problem. Read the message, any screenshots and the conversation so far. Choose one verdict: "resolved" if you can fully explain the cause and give clear steps the user can follow inside the app (you cannot change code or data yourself); "needs_info" if you need one specific answer from the user; "needs_human" if it needs the builder (a real bug, a missing feature, or anything you are not sure about). Never invent app features. Answer with JSON only: {"verdict":"resolved|needs_info|needs_human","reply":"short plain-English message to the user","summary":"one line for the builder"}';
async function aiTriage(r) {
  const orKey = process.env.OPENROUTER_API_KEY, anKey = process.env.ANTHROPIC_API_KEY;
  if (!orKey && !anKey) return null;
  try {
    const imgs = [];
    for (const id of [...(r.imageIds || []), r.flowImageId].filter(Boolean).slice(0, 4)) {
      const img = await db.get('images', id); const m = img && /^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/s.exec(img.dataUrl || '');
      if (m) imgs.push({ type: m[1], data: m[2] });
    }
    const thread = (r.thread || []).map(x => (x.from === 'ai' ? 'Assistant: ' : 'User: ') + x.text).join('\n');
    const text = `Kind: ${r.label || r.type}\nMessage: ${r.text || '(screenshot only)'}${r.manualSteps ? '\nManual steps today: ' + r.manualSteps : ''}${thread ? '\nConversation so far:\n' + thread : ''}`;
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 40000);
    let out = '';
    if (orKey) {
      const content = [...imgs.map(x => ({ type: 'image_url', image_url: { url: `data:${x.type};base64,${x.data}` } })), { type: 'text', text }];
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', signal: ctl.signal, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + orKey, 'X-Title': 'Payment Control' }, body: JSON.stringify({ model: process.env.AI_MODEL || 'qwen/qwen3.8-27b:free', max_tokens: 1500, messages: [{ role: 'system', content: AI_SYS }, { role: 'user', content }] }) });
      if (!res.ok) return null;
      out = (((await res.json()).choices || [])[0] || {}).message?.content || '';
    } else {
      const content = [...imgs.map(x => ({ type: 'image', source: { type: 'base64', media_type: x.type, data: x.data } })), { type: 'text', text }];
      const res = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', signal: ctl.signal, headers: { 'content-type': 'application/json', 'x-api-key': anKey, 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model: process.env.AI_MODEL || 'claude-sonnet-5-5', max_tokens: 600, system: AI_SYS, messages: [{ role: 'user', content }] }) });
      if (!res.ok) return null;
      out = (((await res.json()).content || []).find(x => x.type === 'text') || {}).text || '';
    }
    clearTimeout(timer);
    const o = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
    if (!['resolved', 'needs_info', 'needs_human'].includes(o.verdict)) return null;
    return { verdict: o.verdict, reply: String(o.reply || '').slice(0, 1200), summary: String(o.summary || '').slice(0, 300) };
  } catch (e) { return null; }
}
async function applyTriage(r) {
  const a = await aiTriage(r);
  if (!a) return;
  const status = a.verdict === 'resolved' ? 'resolved' : a.verdict === 'needs_info' ? 'needs_you' : 'with_builder';
  await db.update('requests', r.id, { status, reply: a.reply, aiSummary: a.summary, aiAt: new Date().toISOString(), thread: [...(r.thread || []), { from: 'ai', text: a.reply, at: new Date().toISOString() }] });
}

function orderView(o, allPays) {
  const pays = allPays.filter(p => p.orderCode === o.code);
  const s = sums(pays);
  const live = pays.filter(p => p.status !== 'rejected');
  const claimed = r2(s.verified + s.unverified);
  const waiting = live.filter(p => p.status === 'client_reported');
  let validation = 'none';
  if (waiting.length) validation = waiting.some(p => p.stmtUnableAt) ? 'unable' : 'pending';
  else if (live.some(p => p.status === 'cash_pending')) validation = 'owner';
  else if (claimed > 0) validation = s.manual > 0 ? 'manual' : 'validated';
  return {
    id: o.id, code: o.code, customer: o.customer, total: o.total, status: o.status, note: o.note || '', created: o.created, demo: !!o.demo,
    customerExtra: o.customerExtra || {}, item: o.item || '', units: o.units || 0, phone: o.phone || '', reviewReason: o.reviewReason || '', createdBy: o.createdBy || '', rejectReason: o.rejectReason || '', modifications: o.modifications || [],
    verified: s.verified, awaiting: s.unverified, flagged: s.flagged,
    collected: claimed, validated: s.validated, manual: s.manual, notValidated: s.unverified, validation,
    validationNote: validation === 'unable' ? NOTE_UNABLE : validation === 'pending' ? NOTE_PROVIDE : validation === 'owner' ? 'Cash waiting for owner approval' : validation === 'manual' ? NOTE_MANUAL : '',
    outstanding: r2(Math.max(0, o.total - claimed)),
    outstandingVerified: r2(Math.max(0, o.total - s.verified)),
    payments: live.length,
    pendingCash: pays.filter(p => p.status === 'cash_pending').length,
    pendingOwner: live.filter(p => p.approval === 'pending_owner').length,
    flaggedCount: pays.filter(p => p.status === 'flagged').length,
  };
}

const withOrder = (p, orders) => { const o = orders.find(x => x.code === p.orderCode); return { ...p, customer: o ? o.customer : '', validationNote: payNote(p) }; };

function normDate(d) {
  d = String(d || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(d)) return null;
  const t = Date.parse(d.length === 10 ? d + 'T00:00' : d);
  if (isNaN(t)) return null;
  if (t > Date.now() + 36 * 3600 * 1000) return 'future';
  return d;
}

const STORAGE = ['app', 'app_sheet', 'app_api', 'all'];
// Supporting checks reported on every statement match (they never block a match).
function matchChecks(p, row) {
  const d = Math.abs(Math.floor(Date.parse(String(row.date).slice(0, 10) + 'T00:00:00Z') / 86400000) - Math.floor(Date.parse(String(p.date).slice(0, 10) + 'T00:00:00Z') / 86400000));
  const dt = isNaN(d) ? 'Date not compared.' : d === 0 ? 'Date: same day.' : d === 1 ? 'Date: 1 day apart (normal for late-night or holiday credits).' : 'Date: ' + d + ' days apart, please look.';
  const hay = (String(row.ref || '') + ' ' + String(row.desc || '')).toLowerCase();
  const words = [p.orderCode, ...String(p.note || '').split(/[^\w-]+/), ...String(p.payer || '').split(/\s+/)].map(x => String(x || '').trim().toLowerCase()).filter(x => x.length >= 4);
  const hit = words.find(w => hay.includes(w));
  const rm = !words.length ? 'Remarks: none to compare.' : hit ? 'Remarks agree ("' + hit + '" is in the bank narration).' : 'Remarks: not found in the bank narration.';
  return dt + ' ' + rm;
}

async function getSettings() {
  const s = (await db.get('settings', 'main')) || { id: 'main' };
  return {
    id: 'main', businessName: s.businessName || '', managerEmails: s.managerEmails || [],
    connectors: { api: { enabled: false, url: '', key: '', ...((s.connectors && s.connectors.api) || {}), fields: pickCols(s.connectors && s.connectors.api && s.connectors.api.fields, API_FIELDS, API_DEFAULT) }, extra: (s.connectors && Array.isArray(s.connectors.extra) ? s.connectors.extra : []).slice(0, 5) },
    storage: STORAGE.includes(s.storage) ? s.storage : 'app',
    orderIdMode: s.orderIdMode === 'auto' ? 'auto' : 'own',
    uploaderView: s.uploaderView === 'team' ? 'team' : 'own',
    pricing: { has: s.pricing && (s.pricing.has === 'yes' || s.pricing.has === 'no') ? s.pricing.has : '', prices: ((s.pricing && Array.isArray(s.pricing.prices)) ? s.pricing.prices : []).filter(x => x && Number(x.price) > 0).slice(0, 12).map(x => ({ name: String(x.name || '').slice(0, 40), price: r2(x.price) })), reviewEvery: !!(s.pricing && s.pricing.reviewEvery) },
    business: { name: '', taxId: '', taxNA: false, noInvoice: false, invoiceAns: '', invoiceMode: '', address: '', contact: '', gstRate: '', gstMode: '', gstPct: '', kind: '', industry: '', hsn: '', pan: '', payTerms: '', taxType: '', ...(s.business || {}) },
    customerFields: Array.isArray(s.customerFields) ? s.customerFields.filter(f => f && f.label && !/use\s*sample|sample\s*below/i.test(f.label)) : [],
    limits: { singlePayment: 0, collectionThreshold: 0, ...(s.limits || {}) },
    sheet: { id: String((s.sheet && s.sheet.id) || '').slice(0, 80), cols: { payments: pickCols(s.sheet && s.sheet.cols && s.sheet.cols.payments, PAY_COLS, PAY_DEFAULT), orders: pickCols(s.sheet && s.sheet.cols && s.sheet.cols.orders, ORD_COLS, ORD_DEFAULT) } },
    accounts: (Array.isArray(s.accounts) ? s.accounts : []).slice(0, 10).map(a => ({ id: String(a.id || ''), name: String(a.name || ''), bank: String(a.bank || ''), last4: String(a.last4 || ''), upi: (Array.isArray(a.upi) ? a.upi : []).map(x => String(x).trim().toLowerCase()).filter(x => /^[\w.\-]{2,}@[a-z]{2,}$/.test(x)).slice(0, 5) })).filter(a => a.id && a.name && /^\d{4}$/.test(a.last4)),
    onboarded: !!s.onboarded, invoiceStyle: s.invoiceStyle || null, invoiceSampleId: s.invoiceSampleId || '', lastExportAt: s.lastExportAt || '', lastExportById: s.lastExportById || '',
  };
}
const teamView = async me => RANK[me.role] < RANK.manager && (me.teamView === true || (await getSettings()).uploaderView === 'team');
async function saveSettings(next) { if (await db.get('settings', 'main')) await db.update('settings', 'main', next); else await db.insert('settings', next); }

async function notify(to, text, orderCode) { try { await db.insert('notifications', { to, text: String(text).slice(0, 300), orderCode: orderCode || '', read: false }); } catch (e) { /* never block */ } }
const mine = (n, me) => n.to === 'user:' + me.id || (n.to === 'role:owner' && me.role === 'owner') || (n.to === 'role:manager' && RANK[me.role] >= RANK.manager);
const inr = n => '₹' + Number(n).toLocaleString('en-IN');

async function runConnectors(event, payment, order, me) {
  try {
    const settings = await getSettings();
    const results = await dispatch(event, payment, order, settings);
    for (const r of results) await audit(me, 'connector_' + (r.ok ? 'ok' : 'failed'), 'payment', payment.id, `${r.connector} ${event} ${r.status || r.error || ''}`);
    return results;
  } catch (e) { return []; }
}

// ---------- payment entry (shared by new order and add payment) ----------
async function addPayment(me, order, body, opts = {}) {
  const settings = await getSettings();
  const mode = lc(body.mode);
  if (!MODES.includes(mode)) throw new HttpErr(400, 'Choose UPI, bank transfer, cheque, card or Razorpay, or cash');
  const amount = r2(body.amount);
  if (!(amount > 0) || amount > 1e9) throw new HttpErr(400, 'Enter the amount');
  if ((mode === 'upi' || mode === 'transfer') && !String(body.date || '').trim()) throw new HttpErr(400, 'Enter the payment date.');
  const date = normDate(body.date);
  if (!date) throw new HttpErr(400, 'Enter the payment date');
  if (date === 'future') throw new HttpErr(400, 'That date is in the future');
  const txnId = String(body.txnId || '').trim().slice(0, 40);
  const refNo = String(body.refNo || '').trim().slice(0, 40);
  const isMgr = RANK[me.role] >= RANK.manager;
  if (mode !== 'cash') {
    if (!txnId && !(refNo && mode !== 'cheque' && mode !== 'card')) throw new HttpErr(400, (mode === 'cheque' ? 'No cheque number. Add a photo that shows the cheque number, or type it in.' : mode === 'card' ? 'No payment ID. Add the receipt screenshot that shows the payment ID, or type it in.' : 'Enter the Transaction ID or the Reference number (one of the two is needed). Add a screenshot that shows it, or type it in.'), { needTxn: true });
    if (!body.imageId && !isMgr) throw new HttpErr(400, 'Attach the payment screenshot');
  }
  if (body.imageId && !(await db.get('images', body.imageId))) throw new HttpErr(400, 'Screenshot not found, please attach it again');
  const all = (await db.all('payments')).filter(p => p.status !== 'rejected');
  if ((txnId || refNo) && mode !== 'cash') {
    const ids = [txnId, refNo].filter(Boolean).map(lc);
    const d = all.find(p => [p.txnId, p.refNo].some(x => x && ids.includes(lc(x))));
    if (d) throw new HttpErr(409, `This payment is already recorded (order ${d.orderCode}).`, { duplicate: true });
  }
  const mineP = all.filter(p => p.orderCode === order.code);
  const expected = mineP.length + 1;
  const seq = opts.first ? 1 : (Number(body.seq) > 0 ? Math.floor(Number(body.seq)) : expected);
  let seqReason = '';
  if (seq !== expected) {
    seqReason = String(body.seqReason || '').trim().slice(0, 200);
    if (seqReason.length < 3) throw new HttpErr(409, `This looks like payment ${expected} for this order, but you picked ${seq}. Write why, or pick ${expected}.`, { needReason: true, expected });
  }
  let status = mode === 'cash' ? 'cash_pending' : 'client_reported';
  let reason = '', approval = '';
  if (mode === 'cash') {
    if (me.role === 'owner') status = 'cash_confirmed';
    else approval = 'pending_owner';
  } else if (isMgr && me.role !== 'owner') approval = 'pending_owner';
  const lim = Number(settings.limits.singlePayment) || 0;
  const notices = [];
  if (lim > 0 && amount > lim && me.role !== 'owner') { approval = 'pending_owner'; notices.push(`This payment is above ${inr(lim)}. The owner will approve it.`); }
  // Pattern break: an entry far above the business's usual payments, or the same amount again on the same order the same day, goes to the manager and owner for review.
  let unusual = '';
  if (all.length >= 5) { const avg = all.reduce((t, p) => t + p.amount, 0) / all.length; if (amount >= 3 * avg) unusual = `Much larger than usual (${inr(amount)}; the usual payment is about ${inr(Math.round(avg))})`; }
  if (!unusual && mineP.some(p => p.amount === amount && String(p.date || '').slice(0, 10) === String(date || '').slice(0, 10))) unusual = 'The same amount was already entered on this order the same day';
  if (unusual && me.role !== 'owner') { approval = 'pending_owner'; notices.push('This entry looks unusual, so the manager and owner will review it.'); }
  const already = r2(mineP.reduce((s, p) => s + p.amount, 0));
  if (order.total && already + amount > order.total + 0.005) { status = 'flagged'; reason = 'overpayment'; notices.push('This is more than the order total. A manager will review it.'); }
  const th = Number(settings.limits.collectionThreshold) || 0;
  if (th > 0 && already + amount > th) notices.push('Please talk to your manager or owner first. This entry is saved and flagged for them.');
  const p = await db.insert('payments', {
    orderCode: order.code, mode, amount, date, txnId, refNo, seq, seqReason, payer: String(body.payer || '').trim().slice(0, 80), payee: String(body.payee || '').trim().slice(0, 80),
    imageId: body.imageId || '', note: String(body.note || '').slice(0, 200), status, reason, approval,
    createdBy: me.id, createdByName: me.name, ocr: body.ocr ? String(body.ocr).slice(0, 20) : '',
    readMs: Number(body.readMs) > 0 && Number(body.readMs) < 600000 ? Math.round(Number(body.readMs)) : 0,
    edited: Array.isArray(body.edited) ? body.edited.filter(x => ['amount', 'date', 'time', 'txnId', 'refNo', 'payer', 'payee'].includes(x)).slice(0, 7) : [],
    amtConfirm: body.amtConfirm === true,
    unusual: me.role !== 'owner' ? unusual : '',
    attention: notices.length > 0 && !notices[0].startsWith('This payment is above') ? true : !!(lim > 0 && amount > lim),
  });
  await audit(me, 'payment_added', 'payment', p.id, `${order.code} #${seq} ${mode} ${amount} ${status}${seqReason ? '. Out of order: ' + seqReason : ''}`);
  if (unusual && me.role !== 'owner') await notify('role:manager', `${me.name} entered an unusual payment of ${inr(amount)} on ${order.code}: ${unusual}. Please review it.`, order.code);
  if (approval === 'pending_owner') await notify('role:owner', `${me.name} entered ${inr(amount)} (${mode}) on ${order.code}. It needs your approval.`, order.code);
  if (status === 'flagged') await notify('role:manager', `${order.code}: ${inr(amount)} is more than the order total. Please review.`, order.code);
  if (th > 0 && already + amount > th) await notify('role:manager', `${order.code}: collections passed ${inr(th)} (${inr(already + amount)}). Entered by ${me.name}.`, order.code);
  if (!opts.first) await runConnectors('created', p, order, me);
  return { p, notice: notices.join(' '), notices };
}

// Invoices must never depend on a single code path: any approved order, or any order with a system-validated payment, gets its invoice record.
async function ensureInvoices(me) {
  try {
    const settings = await getSettings(); if (settings.business && settings.business.noInvoice) return;
    let [orders, invs, pays] = await Promise.all([db.all('orders'), db.all('invoices'), db.all('payments')]);
    for (const o of orders) if (o.status === 'pending' && !o.reviewReason && pays.some(p => p.orderCode === o.code && VERIFIED.includes(p.status) && p.status !== 'rejected')) await approveOnValidation(me, o.code);
    orders = await db.all('orders'); invs = await db.all('invoices');
    const have = new Set(invs.map(i => i.orderCode));
    const nf = (settings.invoiceStyle || {}).numFormat;
    if (nf && (settings.business || {}).invoiceMode !== 'order') {
      const vp = pays.filter(p => VERIFIED.includes(p.status) && p.status !== 'rejected');
      let last = Math.max(nf.last || 0, ...vp.map(p => { const x = p.invoiceNo && String(p.invoiceNo).startsWith(nf.prefix) ? Number(String(p.invoiceNo).slice(nf.prefix.length)) : 0; return isFinite(x) ? x : 0; }));
      for (const p of vp.filter(x => !x.invoiceNo).sort((x, y) => String(x.verifiedAt || x.created || '').localeCompare(String(y.verifiedAt || y.created || '')))) { last++; await db.update('payments', p.id, { invoiceNo: nf.prefix + String(last).padStart(nf.width, '0') }); }
    }
    for (const o of orders) { if (have.has(o.code) || !['open', 'closed'].includes(o.status)) continue; await db.insert('invoices', { orderCode: o.code, no: 'INV-' + o.code, generatedBy: o.approvedBy || 'System' }); have.add(o.code); }
    invs = await db.all('invoices');
    if (nf && (settings.business || {}).invoiceMode === 'order') {
      let last = Math.max(nf.last || 0, ...invs.map(x => x.styledNo ? Number(String(x.no).slice(nf.prefix.length)) || 0 : 0));
      for (const x of invs.filter(y => !y.styledNo).sort((a, b2) => String(a.created || '').localeCompare(String(b2.created || '')))) { last++; await db.update('invoices', x.id, { no: nf.prefix + String(last).padStart(nf.width, '0'), styledNo: true }); }
    }
  } catch (e) { /* never block the page */ }
}
async function afterApprove(me, o, settings) {
  const exists = (await db.all('invoices')).find(i => i.orderCode === o.code);
  if (!exists && !(settings.business && settings.business.noInvoice)) await db.insert('invoices', { orderCode: o.code, no: 'INV-' + o.code, generatedBy: me.name });
  await audit(me, 'invoice_generated', 'order', o.code, 'INV-' + o.code);
  try { await dispatchOrder('order_approved', o, settings); } catch (e) { /* never block */ }
  for (const p of (await db.all('payments')).filter(x => x.orderCode === o.code && x.status !== 'rejected')) await runConnectors('created', p, o, me);
}

// An order closes by itself once every rupee of it is validated or approved and nothing is flagged or waiting.
// A payment proven by the bank statement also approves its order (if it was waiting) and creates the invoice.
async function approveOnValidation(me, code) {
  try {
    const o = (await db.all('orders')).find(x => x.code === code);
    if (!o || o.status !== 'pending' || o.reviewReason) return;
    const settings = await getSettings(), at = new Date().toISOString();
    const n = await db.update('orders', o.id, { status: 'open', approvedBy: 'Bank statement', approvedAt: at });
    await audit(me, 'order_auto_approved', 'order', o.code, 'Payment validated on the bank statement');
    if (o.createdById) await notify('user:' + o.createdById, `${o.code} was approved: the payment was validated on the bank statement.`, o.code);
    await afterApprove(me, n, settings);
  } catch (e) { /* approval is a convenience, never block validation */ }
}
async function autoClose(me, code) {
  try {
    const o = (await db.all('orders')).find(x => x.code === code);
    if (!o || o.status !== 'open') return;
    const v = orderView(o, await db.all('payments'));
    if (v.outstanding > 0.005 || v.outstandingVerified > 0.005 || v.flaggedCount || v.pendingCash) return;
    await db.update('orders', o.id, { status: 'closed', closedAt: new Date().toISOString(), closedBy: 'auto' });
    await audit(me, 'order_auto_closed', 'order', o.code, 'Fully paid and validated');
    if (o.createdById) await notify('user:' + o.createdById, `${o.code} is fully paid and validated. The order is closed.`, o.code);
  } catch (e) { /* closing is a convenience, never block a payment */ }
}
async function applyAdjust(me, o, r, settings) {
  const at = new Date().toISOString();
  let n;
  if (r.kind === 'close_offline') {
    await db.insert('payments', { orderCode: o.code, mode: 'cash', amount: r.amount, date: at.slice(0, 16), txnId: '', seq: 0, status: 'cash_confirmed', approval: '', note: 'Received offline (adjustment): ' + r.comment, adjust: true, createdBy: r.byId || me.id, createdByName: r.by || me.name });
    n = await db.update('orders', o.id, { status: 'closed', closedAt: at });
    await audit(me, 'adjust_close_offline', 'order', o.code, `${r.amount} offline. ${r.comment}`);
  } else if (r.kind === 'change_plan') {
    n = await db.update('orders', o.id, { schedule: r.schedule, scheduleBase: r.base || 0, nextDue: '', planImageId: r.planImageId || o.planImageId || '', modifications: [...(o.modifications || []), { field: 'payment plan', from: (o.schedule && o.schedule.length) ? 'earlier plan' : 'none', to: r.schedule.map(x => x.date + ' ' + inr(x.amount)).join(', '), by: me.name, at, comment: r.comment }] });
    await audit(me, 'adjust_plan', 'order', o.code, r.comment);
  } else {
    n = await db.update('orders', o.id, { total: r.newTotal, modifications: [...(o.modifications || []), { field: 'total', from: o.total, to: r.newTotal, by: me.name, at, comment: r.comment }] });
    await audit(me, 'adjust_total', 'order', o.code, `${o.total} -> ${r.newTotal}. ${r.comment}`);
  }
  if (r.byId && r.byId !== me.id) await notify('user:' + r.byId, `Your change to ${o.code} was approved.`, o.code);
  return n;
}


// Columns, in the sample's own order and words, filled from what we know about the payment.
function styledCols(sty, b) {
  b = b || {};
  const out = [], seen = new Set(), add = (k, h, r) => { if (!seen.has(k)) { seen.add(k); out.push({ k, h, r: !!r }); } };
  for (const c of sty.columns || []) { const x = String(c).toLowerCase();
    if (/descr|particular|item|product|service/.test(x)) add('desc', c);
    else if (/hsn|sac/.test(x)) add('hsn', c);
    else if (/qty|quantity/.test(x)) add('qty', c, 1);
    else if (/rate|price/.test(x)) add('rate', c, 1);
    else if (/taxable/.test(x)) add('net', c, 1);
    else if (/cgst/.test(x)) { if (b.taxType === 'inter') add('igst', 'IGST', 1); else add('cgst', c, 1); }
    else if (/sgst|utgst/.test(x)) { if (b.taxType !== 'inter') add('sgst', c, 1); }
    else if (/igst/.test(x)) add('igst', c, 1);
    else if (/^(gst|tax)$/.test(x)) add('gst', c, 1);
    else if (/amount|total/.test(x)) add('amt', c, 1); }
  if (!seen.has('desc')) out.unshift({ k: 'desc', h: 'Description', r: false });
  if (!seen.has('amt')) add('amt', 'Amount', 1);
  return out;
}
function styledRow(cols, o, p, s, b) {
  const d = (o.item ? o.item + ' - ' : 'Payment against order ' + o.code + ' - ') + String(p.date || '').slice(0, 10) + ' (' + p.mode + ')';
  const half = r2(s.gst / 2), v = { desc: d, qty: '1', rate: inr(s.net), net: inr(s.net), cgst: s.gst ? inr(half) : '-', sgst: s.gst ? inr(r2(s.gst - half)) : '-', igst: s.gst ? inr(s.gst) : '-', hsn: (b && b.hsn) || '-', gst: s.gst ? inr(s.gst) : '-', amt: inr(s.tot) };
  return cols.map(c => v[c.k]);
}
function styledTotals(cols, sp) {
  const t = { net: r2(sp.reduce((a, x) => a + x.net, 0)), gst: r2(sp.reduce((a, x) => a + x.gst, 0)), tot: r2(sp.reduce((a, x) => a + x.tot, 0)) };
  return cols.map((c, i) => i === 0 ? 'Total' : c.k === 'net' ? inr(t.net) : c.k === 'amt' ? inr(t.tot) : c.k === 'gst' || c.k === 'igst' ? inr(t.gst) : c.k === 'cgst' ? inr(r2(t.gst / 2)) : c.k === 'sgst' ? inr(r2(t.gst - r2(t.gst / 2))) : '');
}
function inWords(n) {
  n = Math.round(n); if (!(n >= 0) || n > 999999999) return '';
  const a = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'], b = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const two = x => x < 20 ? a[x] : b[Math.floor(x / 10)] + (x % 10 ? ' ' + a[x % 10] : '');
  const three = x => (x >= 100 ? a[Math.floor(x / 100)] + ' Hundred' + (x % 100 ? ' ' : '') : '') + (x % 100 ? two(x % 100) : '');
  if (n === 0) return 'Zero';
  const parts = [[10000000, 'Crore'], [100000, 'Lakh'], [1000, 'Thousand']]; let out = '';
  for (const [u, nm] of parts) { const q = Math.floor(n / u); if (q) { out += (out ? ' ' : '') + (q < 100 ? two(q) : three(q)) + ' ' + nm; n %= u; } }
  if (n) out += (out ? ' ' : '') + three(n);
  return out;
}
const wordsLine = amt => 'Amount in words: Indian Rupees ' + inWords(amt) + ' Only';
function esc(x) { return String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function invoiceHtml(o, v, inv, settings, pays, single) {
  const b = settings.business, sty = settings.invoiceStyle || {};
  const gm = b.gstRate === 'GST registered (regular)' ? b.gstMode : '', gr = Number(b.gstPct) || 0, split = p => { const r = gr; if (gm === 'incl') { const g = r2(p.amount * r / (100 + r)); return { net: r2(p.amount - g), gst: g, tot: p.amount }; } if (gm === 'excl') { const g = r2(p.amount * r / 100); return { net: p.amount, gst: g, tot: r2(p.amount + g) }; } return { net: p.amount, gst: 0, tot: p.amount }; };
  const live = pays.filter(p => p.status !== 'rejected'), sp = live.map(split);
  const rows = live.map((p, i) => `<tr><td>${esc(String(p.date || '').slice(0, 10))}</td><td>${esc(p.mode)}</td><td class="r">${esc(inr(sp[i].net))}</td><td class="r">${gm ? esc(inr(sp[i].gst)) + ' <span style="color:#667">(' + esc(String(gr)) + '%)</span>' : '-'}</td><td class="r">${esc(inr(sp[i].tot))}</td></tr>`).join('');
  const tn = r2(sp.reduce((a, x) => a + x.net, 0)), tg = r2(sp.reduce((a, x) => a + x.gst, 0)), tt = r2(sp.reduce((a, x) => a + x.tot, 0));
  const extra = settings.customerFields.map(f => `<div>${esc(f.label)}: ${esc((o.customerExtra || {})[f.key] || '')}</div>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(inv.no)}</title><style>body{font:15px system-ui,sans-serif;max-width:720px;margin:32px auto;padding:0 20px;color:#111}h1{font-size:22px;margin:0}table{width:100%;border-collapse:collapse;margin:14px 0}td,th{padding:8px;border-bottom:1px solid #ddd;text-align:left}.r{text-align:right}.big{font-size:18px;font-weight:700}@media print{.np{display:none}}</style></head><body>
<div style="display:flex;justify-content:space-between"><div><h1>${esc(b.name || settings.businessName || 'Invoice')}</h1><div>${esc(b.address)}</div><div>${esc(b.contact)}</div><div>${b.taxNA ? '' : 'GST / Tax no: ' + esc(b.taxId)}</div>${b.pan ? '<div>PAN: ' + esc(b.pan) + '</div>' : ''}</div><div style="text-align:right"><div class="big">${esc(sty.title || 'Invoice')} ${esc(inv.no)}</div><div>${esc(String(inv.created || '').slice(0, 10))}</div></div></div>
<hr><div><b>${esc(sty.billTo ? sty.billTo.replace(/^./, c => c.toUpperCase()) : 'Bill to')}:</b> ${esc(o.customer)}</div>${extra}<div>Phone: ${esc(o.phone || '')}</div><div>Order: ${esc(o.code)}</div>${o.item ? `<div>Product / service: <b>${esc(o.item)}</b>${o.units ? ' &times; ' + esc(String(o.units)) + ' unit' + (o.units === 1 ? '' : 's') : ''}</div>` : ''}
${(sty.columns || []).length >= 3 ? (() => { const sc = styledCols(sty, b); return `<table><tr>${sc.map(c => `<th class="${c.r ? 'r' : ''}">${esc(c.h)}</th>`).join('')}</tr>${live.map((p, i) => `<tr>${styledRow(sc, o, p, sp[i], b).map((x, j) => `<td class="${sc[j].r ? 'r' : ''}">${esc(x)}</td>`).join('')}</tr>`).join('')}<tr>${styledTotals(sc, sp).map((x, j) => `<td class="${sc[j].r ? 'r' : ''}"><b>${esc(x)}</b></td>`).join('')}</tr></table>${sty.amountWords ? `<div style="font-size:13px">${esc(wordsLine(tt))}</div>` : ''}`; })() : `<table><tr><th>Date</th><th>Mode</th><th class="r">Amount before GST</th><th class="r">GST</th><th class="r">Total</th></tr>${rows}<tr><td colspan="2"><b>Total</b></td><td class="r"><b>${esc(inr(tn))}</b></td><td class="r"><b>${esc(inr(tg))}</b></td><td class="r"><b>${esc(inr(tt))}</b></td></tr></table>`}
<table><tr><td>Order total</td><td class="r big">${esc(inr(o.total))}</td></tr><tr><td>${single ? 'Paid up to this payment' : (sty.paidLabel ? sty.paidLabel.replace(/^./, c => c.toUpperCase()) + ' so far' : 'Paid so far')}</td><td class="r">${esc(inr(v.collected))}</td></tr><tr><td>Balance</td><td class="r big">${esc(inr(v.outstanding))}</td></tr></table>
${[...(b.payTerms ? ['Payment terms: ' + b.payTerms] : []), ...(sty.footer || [])].map(l => `<div style="color:#444;font-size:13px;margin-top:4px">${esc(l)}</div>`).join('')}
<p class="np" style="display:flex;gap:10px;flex-wrap:wrap"><a href="" id="dl" style="background:#1a56db;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600">Download PDF</a><button onclick="print()" style="padding:10px 18px;border-radius:8px;border:1px solid #bbb;background:#fff;font-weight:600;cursor:pointer">Print</button></p><script>document.getElementById('dl').href=location.pathname+location.search.replace(/[?&]format=pdf/,'')+(location.search?'&':'?')+'format=pdf'</script></body></html>`;
}

// Same invoice as invoiceHtml, drawn as a real PDF file (A4, built-in Helvetica; the rupee sign prints as "Rs.").
function invoicePdf(o, v, inv, settings, pays, single) {
  const { doc } = require('./_lib/pdf');
  const b = settings.business, sty = settings.invoiceStyle || {};
  const gm = b.gstRate === 'GST registered (regular)' ? b.gstMode : '', gr = Number(b.gstPct) || 0;
  const split = p => { if (gm === 'incl') { const g = r2(p.amount * gr / (100 + gr)); return { net: r2(p.amount - g), gst: g, tot: p.amount }; } if (gm === 'excl') { const g = r2(p.amount * gr / 100); return { net: p.amount, gst: g, tot: r2(p.amount + g) }; } return { net: p.amount, gst: 0, tot: p.amount }; };
  const live = pays.filter(p => p.status !== 'rejected'), sp = live.map(split);
  const tn = r2(sp.reduce((a, x) => a + x.net, 0)), tg = r2(sp.reduce((a, x) => a + x.gst, 0)), tt = r2(sp.reduce((a, x) => a + x.tot, 0));
  const d = doc().page(), L = 40, R = 555, GREY = [0.35, 0.37, 0.4];
  let y = 56;
  const put = (t, size = 10, opt = {}) => { d.text(L, y, t, size, opt); y += size + 5; };
  const wrapPut = (t, size = 10, opt = {}) => { for (const ln of d.wrap(t, size, 330, opt.bold)) put(ln, size, opt); };
  const hdrY = y;
  wrapPut(b.name || settings.businessName || 'Invoice', 18, { bold: true });
  if (b.address) wrapPut(b.address, 10); if (b.contact) wrapPut(b.contact, 10);
  if (b.taxId && !b.taxNA) put('GST / Tax no: ' + b.taxId, 10);
  if (b.pan) put('PAN: ' + b.pan, 10);
  d.text(R, hdrY + 4, (sty.title || 'Invoice') + ' ' + inv.no, 14, { bold: true, align: 'right' });
  d.text(R, hdrY + 24, String(inv.created || '').slice(0, 10), 10, { align: 'right', color: GREY });
  y = Math.max(y, hdrY + 44) + 6; d.line(L, y, R); y += 18;
  put((sty.billTo ? sty.billTo.replace(/^./, c => c.toUpperCase()) : 'Bill to') + ': ' + (o.customer || ''), 11, { bold: true });
  for (const f of (settings.customerFields || [])) put(f.label + ': ' + ((o.customerExtra || {})[f.key] || ''), 10);
  put('Phone: ' + (o.phone || ''), 10); put('Order: ' + o.code, 10);
  if (o.item) put('Product / service: ' + o.item + (o.units ? ' x ' + o.units + ' unit' + (o.units === 1 ? '' : 's') : ''), 10, { bold: true });
  y += 8;
  if ((sty.columns || []).length >= 3) {
    const sc = styledCols(sty, b), n = sc.length, descW = n <= 3 ? 250 : n === 4 ? 200 : 160, rest = (R - L - descW) / Math.max(1, n - 1);
    const xs = sc.map((c, i) => i === 0 ? L : (L + descW + rest * i)), cell = (i, t, size, o2) => { const c = sc[i]; if (c.r) d.text(i === 0 ? L : L + descW + rest * i, y, t, size, { ...o2, align: 'right' }); else d.text(xs[i], y, i === 0 && size === 10 ? (d.wrap(t, size, descW - 8)[0] || '') : t, size, o2); };
    const hd = () => { d.line(L, y - 12, R, 0.8, 0.5); sc.forEach((c, i) => { if (c.r) d.text(L + descW + rest * (i + 1) - 4, y, c.h, 8, { bold: true, align: 'right' }); else d.text(xs[i], y, c.h, 8, { bold: true }); }); y += 8; d.line(L, y, R, 0.8, 0.5); y += 14; };
    const rw = (vals, bold) => sc.forEach((c, i) => { const t = String(vals[i] == null ? '' : vals[i]); if (c.r) d.text(L + descW + rest * (i + 1) - 4, y, t, 9, { bold, align: 'right' }); else d.text(xs[i], y, (d.wrap(t, 9, descW - 8, bold)[0] || ''), 9, { bold }); });
    hd();
    live.forEach((p, i) => { if (y > 760) { d.page(); y = 56; hd(); } rw(styledRow(sc, o, p, sp[i], b)); y += 8; d.line(L, y, R, 0.4, 0.88); y += 14; });
    if (y > 700) { d.page(); y = 56; }
    rw(styledTotals(sc, sp), true); y += 22;
    if (sty.amountWords) { for (const ln of d.wrap(wordsLine(tt), 9, R - L)) { d.text(L, y, ln, 9); y += 13; } y += 8; }
  } else {
  const cols = gm ? [L, 150, 360, 450, R] : [L, 200, 0, 0, R];
    const head = () => { d.line(L, y - 12, R, 0.8, 0.5); d.text(cols[0], y, 'Date', 9, { bold: true }); d.text(cols[1], y, 'Mode', 9, { bold: true }); if (gm) { d.text(cols[2], y, 'Amount before GST', 9, { bold: true, align: 'right' }); d.text(cols[3], y, 'GST', 9, { bold: true, align: 'right' }); } d.text(cols[4], y, 'Total', 9, { bold: true, align: 'right' }); y += 8; d.line(L, y, R, 0.8, 0.5); y += 16; };
    head();
    live.forEach((p, i) => {
      if (y > 760) { d.page(); y = 56; head(); }
      d.text(cols[0], y, String(p.date || '').slice(0, 10), 10); d.text(cols[1], y, p.mode, 10);
      if (gm) { d.text(cols[2], y, inr(sp[i].net), 10, { align: 'right' }); d.text(cols[3], y, inr(sp[i].gst) + ' (' + gr + '%)', 10, { align: 'right' }); }
      d.text(cols[4], y, inr(sp[i].tot), 10, { align: 'right' }); y += 8; d.line(L, y, R, 0.4, 0.88); y += 14;
    });
    if (y > 700) { d.page(); y = 56; }
    d.text(cols[0], y, 'Total', 10, { bold: true });
    if (gm) { d.text(cols[2], y, inr(tn), 10, { bold: true, align: 'right' }); d.text(cols[3], y, inr(tg), 10, { bold: true, align: 'right' }); }
    d.text(cols[4], y, inr(tt), 10, { bold: true, align: 'right' }); y += 30;
  }
  const kv = (k, val, big) => { d.text(L, y, k, big ? 12 : 10, { bold: big }); d.text(R, y, val, big ? 14 : 10, { bold: big, align: 'right' }); y += big ? 24 : 20; };
  kv('Order total', inr(o.total), true); kv(single ? 'Paid up to this payment' : 'Paid so far', inr(v.collected)); kv('Balance', inr(v.outstanding), true);
  y += 6; for (const l of [...(b.payTerms ? ['Payment terms: ' + b.payTerms] : []), ...(sty.footer || [])]) for (const ln of d.wrap(l, 9, R - L)) { d.text(L, y, ln, 9, { color: GREY }); y += 13; }
  return d.build();
}

// ---------- rate limit (best effort, per server instance) ----------
const fails = global.__pcfails || (global.__pcfails = new Map());
function tooMany(key) { const a = (fails.get(key) || []).filter(t => Date.now() - t < 10 * 60 * 1000); fails.set(key, a); return a.length >= 10; }

// ---------- routes ----------
async function route(req, res) {
  const url = new URL(req.url, 'http://x');
  let path = url.pathname;
  if (!path.startsWith('/api/') || path === '/api/index') path = '/api/' + (url.searchParams.get('p') || '');
  const seg = path.replace(/^\/api\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const m = req.method;
  const [a, b, c] = seg;

  if (a === 'health' && m === 'GET') {
    let users;
    try { await ensureSeed(); users = await db.all('users'); }
    catch (e) { return send(res, 503, { ok: false, error: 'Database problem: ' + String(e.message || e).replace(/eyJ[\w.-]+/g, '[key]').slice(0, 200) }); }
    return send(res, 200, { ok: true, db: db.kind, ocr: !!process.env.GOOGLE_VISION_KEY, needsSetup: users.length === 0, demo: users.some(u => u.demo && !u.orgId), secretSet: A.secretIsSet, resetSet: (process.env.RESET_CODE || '').length >= 12 });
  }

  if (a === 'setup' && m === 'POST') {
    const users = await db.all('users');
    if (users.length) throw new HttpErr(403, 'Setup is already done');
    const body = await readBody(req);
    if (!body.name || !body.username || String(body.password || '').length < 8) throw new HttpErr(400, 'Enter a name, a username and a password of at least 8 characters');
    const u = await db.insert('users', { name: String(body.name).trim(), username: lc(body.username), role: 'owner', active: true, pw: A.hashPassword(body.password) });
    await audit(u, 'setup', 'user', u.id, 'First owner created');
    return send(res, 200, { token: A.sign({ uid: u.id }), user: pubUser(u) });
  }

  if (a === 'signup' && m === 'POST') { // a new business creates its own private space
    const body = await readBody(req);
    const key = 'signup|' + (req.headers['x-forwarded-for'] || '');
    if (tooMany(key)) throw new HttpErr(429, 'Too many sign-ups from here. Try again later.');
    const biz = String(body.business || '').trim().slice(0, 80), username = lc(body.username);
    if (!biz) throw new HttpErr(400, 'Enter your business name');
    if (!String(body.name || '').trim() || !/^[a-z0-9._-]{3,30}$/.test(username)) throw new HttpErr(400, 'Enter your name and a username (3 to 30 letters or numbers)');
    if (String(body.password || '').length < 8) throw new HttpErr(400, 'Password must be at least 8 characters');
    if ((await db.allGlobal('users')).some(x => x.username === username)) throw new HttpErr(409, 'That username is taken. Please choose another.');
    if (!fails.has(key)) fails.set(key, []); fails.get(key).push(Date.now());
    const org = 'org_' + crypto.randomBytes(6).toString('hex');
    db.setOrg(org);
    await db.insert('settings', { id: 'main', businessName: biz, business: { name: biz }, noDemo: true, trialStart: new Date().toISOString() });
    const u = await db.insert('users', { name: String(body.name).trim(), username, role: 'owner', active: true, pw: A.hashPassword(body.password) });
    await audit(u, 'signup', 'user', u.id, 'New business: ' + biz);
    return send(res, 200, { token: A.sign({ uid: u.id }), user: pubUser(u) });
  }

  if (a === 'login' && m === 'POST') {
    await ensureSeed();
    const body = await readBody(req);
    const uname = lc(body.username);
    if (uname === 'demo.owner' || uname === 'demo.manager' || uname === 'demo.uploader') await ensureDemoOrg();
    const key = uname + '|' + (req.headers['x-forwarded-for'] || '');
    if (tooMany(key)) throw new HttpErr(429, 'Too many attempts. Try again in a few minutes.');
    const u = (await db.all('users')).find(x => x.username === uname && x.active !== false);
    if (!u || !A.verifyPassword(body.password, u.pw)) { fails.get(key).push(Date.now()); throw new HttpErr(401, 'Wrong username or password'); }
    db.setOrg(u.orgId);
    await audit(u, 'login', 'user', u.id, '');
    return send(res, 200, { token: A.sign({ uid: u.id }), user: await pubUserB(u) });
  }

  if (a === 'reset-password' && b === 'find' && m === 'POST') {
    const body = await readBody(req), code = process.env.RESET_CODE || '';
    if (code.length < 12) throw new HttpErr(400, 'Password reset is not switched on yet. The person who runs the app adds a RESET_CODE (12 or more characters) in Vercel, then it works.');
    const key = 'reset|' + (req.headers['x-forwarded-for'] || '');
    if (tooMany(key)) throw new HttpErr(429, 'Too many attempts. Try again in a few minutes.');
    const a1 = Buffer.from(String(body.code || '')), b1 = Buffer.from(code);
    if (!(a1.length === b1.length && require('crypto').timingSafeEqual(a1, b1))) { if (!fails.has(key)) fails.set(key, []); fails.get(key).push(Date.now()); throw new HttpErr(401, 'The reset code is wrong'); }
    const us = (await db.allGlobal('users')).filter(u => u.role === 'owner' && u.active !== false && !u.demo);
    return send(res, 200, { owners: us.map(u => ({ name: u.name, username: u.username })) });
  }
  if (a === 'reset-password' && !b && m === 'POST') {
    const body = await readBody(req), code = process.env.RESET_CODE || '';
    if (code.length < 12) throw new HttpErr(400, 'Password reset is not switched on yet. The person who runs the app adds a RESET_CODE (12 or more characters) in Vercel, then it works.');
    const key = 'reset|' + (req.headers['x-forwarded-for'] || '');
    if (tooMany(key)) throw new HttpErr(429, 'Too many attempts. Try again in a few minutes.');
    const uname = lc(body.username), pw = String(body.password || '');
    const u = (await db.all('users')).find(x => x.username === uname && x.active !== false && !x.demo);
    const a1 = Buffer.from(String(body.code || '')), b1 = Buffer.from(code);
    const okCode = a1.length === b1.length && require('crypto').timingSafeEqual(a1, b1);
    if (!u || !okCode) { if (!fails.has(key)) fails.set(key, []); fails.get(key).push(Date.now()); throw new HttpErr(401, 'The username or reset code is wrong'); }
    if (pw.length < 8) throw new HttpErr(400, 'Password must be at least 8 characters');
    db.setOrg(u.orgId);
    await db.update('users', u.id, { pw: A.hashPassword(pw) });
    await audit(u, 'password_reset', 'user', u.id, 'Reset with the app reset code');
    return send(res, 200, { token: A.sign({ uid: u.id }), user: await pubUserB(u) });
  }

  if (a === 'me' && m === 'GET') { const me = await authed(req, url, 'uploader'); return send(res, 200, { user: await pubUserB(me) }); }

  // ----- free trial and subscription
  if (a === 'billing' && !b && m === 'GET') {
    const me = await authed(req, url, 'uploader');
    return send(res, 200, { billing: await billingOf(me), plans: PLANS, trialDays: TRIAL_DAYS, online: !!(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) });
  }
  // Online payment through Razorpay (works once RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are set in Vercel; until then the subscribe request is used)
  if (a === 'billing' && b === 'checkout' && m === 'POST') {
    const me = await authed(req, url, 'owner');
    const kid = process.env.RAZORPAY_KEY_ID || '', ksec = process.env.RAZORPAY_KEY_SECRET || '';
    if (!kid || !ksec) throw new HttpErr(400, 'Online payment is not switched on yet. Use "Ask us to switch it on" instead.');
    const body = await readBody(req), plan = PLANS[body.plan] ? body.plan : '', term = body.term === 'year' ? 'year' : body.term === 'month' ? 'month' : '';
    if (!plan || !term) throw new HttpErr(400, 'Choose a plan and monthly or yearly');
    const bl = await billingOf(me);
    if (bl.state === 'exempt') throw new HttpErr(400, 'This business does not need a plan');
    const amount = PLANS[plan][term] * 100;
    const r = await fetch('https://api.razorpay.com/v1/orders', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from(kid + ':' + ksec).toString('base64') }, body: JSON.stringify({ amount, currency: 'INR', receipt: ('pl_' + me.orgId + '_' + Date.now()).slice(0, 40), notes: { org: String(me.orgId), plan, term } }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.id) throw new HttpErr(502, 'Could not start the payment. Please try again.');
    await db.update('settings', 'main', { pendingOrder: { id: j.id, plan, term, amount, at: new Date().toISOString() } });
    return send(res, 200, { keyId: kid, orderId: j.id, amount, currency: 'INR', name: 'Profit Line', description: PLANS[plan].name + ', ' + term + 'ly', prefill: { name: me.name } });
  }
  if (a === 'billing' && b === 'verify' && m === 'POST') {
    const me = await authed(req, url, 'owner');
    const ksec = process.env.RAZORPAY_KEY_SECRET || '';
    if (!ksec) throw new HttpErr(400, 'Online payment is not switched on yet');
    const body = await readBody(req), s = (await db.get('settings', 'main')) || {}, po = s.pendingOrder;
    if (!po || !body.razorpay_order_id || po.id !== String(body.razorpay_order_id)) throw new HttpErr(400, 'This payment does not match your open order');
    const good = crypto.createHmac('sha256', ksec).update(po.id + '|' + String(body.razorpay_payment_id || '')).digest('hex');
    const given = Buffer.from(String(body.razorpay_signature || '')), want = Buffer.from(good);
    if (!(given.length === want.length && crypto.timingSafeEqual(given, want))) throw new HttpErr(400, 'The payment could not be confirmed');
    const days = po.term === 'year' ? 365 : 31, now = Date.now();
    const base = s.subscription && s.subscription.active && s.subscription.until && new Date(s.subscription.until) > now ? +new Date(s.subscription.until) : now;
    await db.update('settings', 'main', { subscription: { active: true, plan: po.plan, term: po.term, since: new Date(now).toISOString(), until: new Date(base + days * 864e5).toISOString(), paymentId: String(body.razorpay_payment_id), via: 'razorpay' }, pendingOrder: null });
    await audit(me, 'subscribed_online', 'billing', 'main', PLANS[po.plan].name + ', ' + po.term + 'ly, Rs ' + po.amount / 100 + ', payment ' + body.razorpay_payment_id);
    return send(res, 200, { ok: true, billing: await billingOf(me) });
  }
  if (a === 'billing' && b === 'subscribe' && m === 'POST') {
    const me = await authed(req, url, 'owner');
    const body = await readBody(req), plan = PLANS[body.plan] ? body.plan : '', term = body.term === 'year' ? 'year' : body.term === 'month' ? 'month' : '';
    if (!plan || !term) throw new HttpErr(400, 'Choose a plan and monthly or yearly');
    const bl = await billingOf(me);
    if (bl.state === 'exempt') throw new HttpErr(400, 'This business does not need a plan');
    if (bl.state === 'subscribed') throw new HttpErr(400, 'You are already subscribed');
    await db.update('settings', 'main', { subRequest: { plan, term, at: new Date().toISOString(), by: me.name, byUsername: me.username } });
    await audit(me, 'subscribe_requested', 'billing', 'main', PLANS[plan].name + ', ' + term + 'ly');
    return send(res, 200, { ok: true, billing: await billingOf(me) });
  }

  // ----- users (owner)
  if (a === 'team-view') {
    if (b === 'request' && m === 'POST') {
      const me = await authed(req, url, 'uploader');
      if (RANK[me.role] >= RANK.manager || me.teamView === true) return send(res, 200, { ok: true });
      const body = await readBody(req);
      const open = (await db.all('requests')).find(r => r.kind === 'team_view' && r.byId === me.id && r.status === 'pending');
      if (!open) {
        await db.insert('requests', { kind: 'team_view', status: 'pending', by: me.name, byId: me.id, comment: String(body.note || '').slice(0, 200) });
        await notify('role:owner', `${me.name} asks to see the whole team's orders and numbers. Approve or reject it on the Dashboard.`);
        await notify('role:manager', `${me.name} asks to see the whole team's orders and numbers. Approve or reject it on the Dashboard.`);
        await audit(me, 'team_view_requested', 'user', me.id, '');
      }
      return send(res, 200, { ok: true });
    }
    if (b === 'decide' && m === 'POST') {
      const me = await authed(req, url, 'manager');
      const body = await readBody(req);
      const rq = body.requestId ? await db.get('requests', String(body.requestId)) : null;
      const u = await db.get('users', String(rq ? rq.byId : body.userId || ''));
      if (!u) throw new HttpErr(404, 'User not found');
      if (!rq && me.role !== 'owner') throw new HttpErr(403, 'Only the owner can change this directly');
      await db.update('users', u.id, { teamView: !!body.allow });
      if (rq) await db.update('requests', rq.id, { status: body.allow ? 'approved' : 'rejected', decidedBy: me.name, decidedAt: new Date().toISOString() });
      await notify('user:' + u.id, body.allow ? `${me.name} allowed you to see the whole team's orders and numbers.` : `${me.name} did not approve your team view request.`);
      await audit(me, body.allow ? 'team_view_allowed' : 'team_view_rejected', 'user', u.id, u.username);
      return send(res, 200, { ok: true });
    }
  }
  if (a === 'users') {
    const me = await authed(req, url, 'owner');
    if (!b && m === 'GET') return send(res, 200, { users: (await db.all('users')).map(pubUser) });
    if (!b && m === 'POST') {
      const body = await readBody(req);
      const username = lc(body.username);
      if (!body.name || !/^[a-z0-9._-]{3,30}$/.test(username)) throw new HttpErr(400, 'Name and a username (3 to 30 letters or numbers) are required');
      if (String(body.password || '').length < 8) throw new HttpErr(400, 'Password must be at least 8 characters');
      if (!RANK[body.role]) throw new HttpErr(400, 'Choose a role');
      if ((await db.allGlobal('users')).some(x => x.username === username)) throw new HttpErr(409, 'That username is taken');
      const u = await db.insert('users', { name: String(body.name).trim(), username, role: body.role, active: true, pw: A.hashPassword(body.password) });
      await audit(me, 'user_created', 'user', u.id, `${u.username} as ${u.role}`);
      return send(res, 200, { user: pubUser(u) });
    }
    if (b && m === 'PATCH') {
      const u = await db.get('users', b);
      if (!u) throw new HttpErr(404, 'User not found');
      const body = await readBody(req);
      const patch = {};
      if (body.role) { if (!RANK[body.role]) throw new HttpErr(400, 'Bad role'); patch.role = body.role; }
      if (typeof body.active === 'boolean') patch.active = body.active;
      if (body.password) { if (String(body.password).length < 8) throw new HttpErr(400, 'Password must be at least 8 characters'); patch.pw = A.hashPassword(body.password); }
      const owners = (await db.all('users')).filter(x => x.role === 'owner' && x.active !== false);
      if (u.role === 'owner' && owners.length === 1 && (patch.active === false || (patch.role && patch.role !== 'owner'))) throw new HttpErr(400, 'There must be at least one active owner');
      const n = await db.update('users', b, patch);
      await audit(me, 'user_updated', 'user', b, Object.keys(patch).filter(k => k !== 'pw').join(', ') + (patch.pw ? ' password reset' : ''));
      return send(res, 200, { user: pubUser(n) });
    }
  }

  // ----- settings
  if (a === 'settings' && !b) {
    if (m === 'GET') {
      const me = await authed(req, url, 'uploader');
      const s = await getSettings();
      const api = s.connectors.api;
      const base = { pricing: s.pricing, uploaderView: s.uploaderView === 'team' ? 'team' : 'own', businessName: s.businessName, onboarded: s.onboarded, orderIdMode: s.orderIdMode, customerFields: s.customerFields, business: { name: s.business.name, taxNA: s.business.taxNA } };
      if (RANK[me.role] < RANK.manager) return send(res, 200, { settings: base });
      return send(res, 200, { settings: { ...base, managerEmails: s.managerEmails, storage: s.storage, business: s.business, limits: s.limits, accounts: s.accounts, sheet: me.role === 'owner' ? { id: s.sheet.id, cols: s.sheet.cols } : {}, sheetCatalog: me.role === 'owner' ? catalog() : null, sheetEmail: me.role === 'owner' ? (process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '') : '', sheetReady: !!sheetsConfig('x'), lastExportAt: s.lastExportAt, connectors: { api: { enabled: !!api.enabled, url: me.role === 'owner' ? api.url || '' : '', keySet: !!api.key, fields: api.fields }, apiCatalog: me.role === 'owner' ? API_FIELDS.map(f => ({ k: f[0], label: f[1] })) : [], extra: me.role === 'owner' ? s.connectors.extra.map(x => ({ id: x.id, name: x.name, url: x.url, keySet: !!x.key, fields: pickCols(x.fields, API_FIELDS, API_DEFAULT) })) : [] } } });
    }
    if (m === 'PUT') {
      const me = await authed(req, url, 'owner');
      const body = await readBody(req);
      const cur = await getSettings();
      const curApi = cur.connectors.api;
      const inApi = (body.connectors && body.connectors.api) || {};
      if (inApi.url) { const bad = validateUrl(inApi.url); if (bad) throw new HttpErr(400, bad); }
      const bz = body.business || cur.business;
      const biz = { name: String(bz.name || '').slice(0, 80), taxNA: !!bz.taxNA, noInvoice: !!bz.taxNA && !!bz.noInvoice, invoiceAns: bz.taxNA && (bz.invoiceAns === 'yes' || bz.invoiceAns === 'no') ? bz.invoiceAns : '', invoiceMode: bz.invoiceMode === 'order' || bz.invoiceMode === 'payment' ? bz.invoiceMode : '', taxId: String(bz.taxId || '').trim().slice(0, 30), address: String(bz.address || '').slice(0, 200), contact: String(bz.contact || '').slice(0, 120), gstRate: String(bz.gstRate || '').slice(0, 40), gstMode: bz.gstMode === 'incl' || bz.gstMode === 'excl' ? bz.gstMode : '', gstPct: bz.gstPct !== undefined && bz.gstPct !== '' && Number(bz.gstPct) >= 0 && Number(bz.gstPct) <= 100 ? String(Number(bz.gstPct)) : '', kind: String(bz.kind || '').slice(0, 40), industry: String(bz.industry || '').slice(0, 40), hsn: String(bz.hsn || '').trim().slice(0, 12), pan: String(bz.pan || '').trim().toUpperCase().slice(0, 12), payTerms: String(bz.payTerms || '').trim().slice(0, 120), taxType: bz.taxType === 'inter' || bz.taxType === 'intra' ? bz.taxType : '' };
      if (body.onboarded && Array.isArray(body.accounts) && !body.accounts.some(x => x && String(x.name || '').trim() && String(x.bank || '').trim() && /^\d{4}$/.test(String(x.last4 || '').trim()))) throw new HttpErr(400, 'Add at least one business bank account (name, bank and last 4 digits)');
      if (body.onboarded && !biz.taxNA && !biz.taxId) throw new HttpErr(400, 'Enter your GST or tax number, or tick that GST or tax is not applicable to your business');
      const cf = (Array.isArray(body.customerFields) ? body.customerFields : cur.customerFields).slice(0, 6).map(f => ({ label: String(f.label || '').trim().slice(0, 30) })).filter(f => f.label).map((f, i) => ({ label: f.label, key: 'f' + i + '_' + f.label.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 12) }));
      const lm = body.limits || cur.limits;
      const next = {
        id: 'main', businessName: String(body.businessName !== undefined ? body.businessName : cur.businessName || biz.name).slice(0, 80),
        managerEmails: (Array.isArray(body.managerEmails) ? body.managerEmails : cur.managerEmails).map(x => String(x).trim()).filter(x => /^\S+@\S+\.\S+$/.test(x)).slice(0, 5),
        connectors: { extra: (Array.isArray(body.extraSystems) ? body.extraSystems : cur.connectors.extra).slice(0, 5).map(x => { const old = cur.connectors.extra.find(o => o.id === x.id) || {}; const u = String(x.url || '').trim(); if (u) { const bad = validateUrl(u); if (bad) throw new HttpErr(400, bad + ' (' + String(x.name || u).slice(0, 30) + ')'); } return { fields: pickCols(x.fields !== undefined ? x.fields : old.fields, API_FIELDS, API_DEFAULT), id: String(x.id || '').replace(/[^\w]/g, '').slice(0, 20) || 'sys_' + Math.random().toString(36).slice(2, 8), name: String(x.name || '').trim().slice(0, 40), url: u, key: x.key ? String(x.key) : old.key || '' }; }).filter(x => x.url), api: { fields: pickCols(inApi.fields !== undefined ? inApi.fields : curApi.fields, API_FIELDS, API_DEFAULT), enabled: !!inApi.enabled, url: inApi.url !== undefined ? String(inApi.url).trim() : curApi.url || '', key: inApi.key ? String(inApi.key) : curApi.key || '' } },
        storage: STORAGE.includes(body.storage) ? body.storage : cur.storage,
        pricing: (() => { const pi = body.pricing; if (!pi) return cur.pricing; const has = pi.has === 'yes' || pi.has === 'no' ? pi.has : ''; return { has, prices: has === 'yes' ? (Array.isArray(pi.prices) ? pi.prices : []).filter(x => x && Number(x.price) > 0).slice(0, 12).map(x => ({ name: String(x.name || '').trim().slice(0, 40), price: r2(x.price) })) : [], reviewEvery: has === 'no' && pi.reviewEvery === true }; })(),
        uploaderView: body.uploaderView === 'team' || body.uploaderView === 'own' ? body.uploaderView : (cur.uploaderView || 'own'),
        orderIdMode: body.orderIdMode === 'auto' || body.orderIdMode === 'own' ? body.orderIdMode : cur.orderIdMode,
        business: biz, customerFields: cf,
        sheet: { id: body.sheetLink !== undefined ? (String(body.sheetLink).trim() ? (sheetIdFromLink(body.sheetLink) || (() => { throw new HttpErr(400, 'That is not a Google Sheet link'); })()) : '') : cur.sheet.id, cols: body.sheetCols ? { payments: pickCols(body.sheetCols.payments, PAY_COLS, PAY_DEFAULT), orders: pickCols(body.sheetCols.orders, ORD_COLS, ORD_DEFAULT) } : cur.sheet.cols },
        accounts: (() => { const inp = Array.isArray(body.accounts) ? body.accounts : cur.accounts; return inp.slice(0, 10).map(a => { const last4 = String(a.last4 || '').replace(/\D/g, ''); if (String(a.name || '').trim() && !/^\d{4}$/.test(last4)) throw new HttpErr(400, 'Enter the last 4 digits of the account number for ' + String(a.name).trim()); return { id: String(a.id || '').replace(/[^\w]/g, '').slice(0, 20) || 'acc_' + Math.random().toString(36).slice(2, 8), name: String(a.name || '').trim().slice(0, 40), bank: String(a.bank || '').trim().slice(0, 40), last4, upi: (Array.isArray(a.upi) ? a.upi : String(a.upi || '').split(/[,\s]+/)).map(x => String(x).trim().toLowerCase()).filter(x => /^[\w.\-]{2,}@[a-z]{2,}$/.test(x)).slice(0, 5) }; }).filter(a => a.name); })(),
        limits: { singlePayment: Math.max(0, r2(lm.singlePayment) || 0), collectionThreshold: Math.max(0, r2(lm.collectionThreshold) || 0) },
        onboarded: body.onboarded !== undefined ? !!body.onboarded : cur.onboarded, invoiceSampleId: body.invoiceSampleId !== undefined ? String(body.invoiceSampleId).slice(0, 40) : cur.invoiceSampleId, lastExportAt: cur.lastExportAt, lastExportById: cur.lastExportById,
      };
      await saveSettings(next);
      await audit(me, 'settings_updated', 'settings', 'main', `storage ${next.storage}; limits ${next.limits.singlePayment}/${next.limits.collectionThreshold}`);
      return send(res, 200, { ok: true });
    }
  }
  if (a === 'settings') {
    if (b === 'test-sheet' && m === 'POST') {
      const me = await authed(req, url, 'owner');
      const s = await getSettings();
      if (!s.sheet.id) throw new HttpErr(400, 'Save the Google Sheet link first');
      const pr = await prepareSheet(s.sheet.id, s.sheet.cols);
      if (!pr.ok) return send(res, 200, { ok: false, error: pr.error });
      const r = await appendRow('Payments', payRow(s.sheet.cols.payments, { id: 'TEST', amount: 1, mode: 'upi', date: '', txnId: 'TEST', status: 'test', payer: 'Test', createdByName: me.name }, { code: 'TEST', customer: 'Test customer', phone: '', total: 1 }, 'test'), s.sheet.id);
      await audit(me, 'sheet_test', 'settings', 'main', JSON.stringify(r || {}));
      return send(res, 200, { ok: !!(r && r.ok), error: r && r.ok ? '' : 'Google did not accept the row' });
    }
    if (b === 'test-api' && m === 'POST') {
      const me = await authed(req, url, 'owner');
      const s = await getSettings();
      const api = s.connectors.api;
      if (!api || !api.url) throw new HttpErr(400, 'Save the API URL first');
      const bad = validateUrl(api.url); if (bad) throw new HttpErr(400, bad);
      const r = await dispatch('test', { id: 'test', amount: 1, mode: 'upi', date: new Date().toISOString().slice(0, 16), txnId: 'TEST', status: 'client_reported' }, { code: 'TEST' }, { connectors: { api: { ...api, enabled: true }, extra: s.connectors.extra } });
      await audit(me, 'api_test', 'settings', 'main', JSON.stringify(r[0] || {}));
      return send(res, 200, { result: r[0] || null, results: r });
    }
  }

  // ----- images
  if (a === 'images') {
    if (!b && m === 'POST') {
      const me = await authed(req, url, 'uploader');
      const body = await readBody(req);
      const du = String(body.dataUrl || '');
      if (body.kind === 'sample' && me.role === 'owner' && du.startsWith('data:application/pdf;base64,')) {
        const pm = /^data:application\/pdf;base64,([A-Za-z0-9+/=]+)$/.exec(du);
        if (!pm || Buffer.from(pm[1].slice(0, 12), 'base64').toString('latin1').slice(0, 4) !== '%PDF') throw new HttpErr(400, 'That does not look like a PDF');
        if (pm[1].length > 4.2e6) throw new HttpErr(413, 'That PDF is too large');
        const pdf = await db.insert('images', { dataUrl: du, createdBy: me.id, sample: true });
        return send(res, 200, { id: pdf.id });
      }
      const mt = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(du);
      if (!mt) throw new HttpErr(400, 'Please choose a photo or screenshot (JPG, PNG or WebP)');
      if (mt[2].length > 4.2e6) throw new HttpErr(413, 'That image is too large');
      const img = await db.insert('images', { dataUrl: body.dataUrl, createdBy: me.id });
      return send(res, 200, { id: img.id });
    }
    if (b && m === 'GET') {
      const me = await authed(req, url, 'uploader');
      const img = await db.get('images', b);
      if (!img || (RANK[me.role] < RANK.manager && img.createdBy !== me.id)) throw new HttpErr(404, 'Not found');
      const mt = /^data:((?:image\/[a-z]+)|application\/pdf);base64,(.*)$/.exec(img.dataUrl);
      if (mt[1] === 'application/pdf') { res.setHeader('Content-Security-Policy', 'sandbox'); res.setHeader('X-Content-Type-Options', 'nosniff'); }
      res.statusCode = 200; res.setHeader('Content-Type', mt[1]); res.setHeader('Cache-Control', 'private, max-age=3600');
      return res.end(Buffer.from(mt[2], 'base64'));
    }
  }

  // ----- screenshot reading
  if (a === 'ocr' && m === 'POST') {
    const me = await authed(req, url, 'uploader');
    const body = await readBody(req);
    // which existing orders does the screenshot mention (order ID in the remark, or the customer's phone)?
    const mentions = async (parsed, text) => {
      if (!parsed || body.kind === 'plan') return parsed;
      try {
        const orders = await db.all('orders');
        const hay = ' ' + String(text).toUpperCase().replace(/[^A-Z0-9-]+/g, ' ') + ' ';
        const hit = new Set(orders.filter(o => o.code && hay.includes(' ' + String(o.code).toUpperCase() + ' ')).map(o => o.code));
        if (parsed.orderHint) orders.filter(o => String(o.code).toUpperCase() === parsed.orderHint).forEach(o => hit.add(o.code));
        if (parsed.phone) orders.filter(o => o.phone && digits(o.phone).endsWith(parsed.phone.slice(-10))).forEach(o => hit.add(o.code));
        parsed.orderMatches = [...hit].slice(0, 5);
      } catch (e) { /* hints only */ }
      return parsed;
    };
    if (typeof body.text === 'string' && body.text.trim()) { // text already read in the browser (no key needed)
      const t = body.text.slice(0, 20000);
      return send(res, 200, { configured: true, source: 'browser', rawText: t.slice(0, 1500), parsed: body.kind === 'plan' ? { schedule: parseSchedule(t) } : await mentions(parseUpi(t), t) });
    }
    const img = await db.get('images', body.imageId);
    if (!img || (RANK[me.role] < RANK.manager && img.createdBy !== me.id)) throw new HttpErr(404, 'Image not found');
    if (!process.env.GOOGLE_VISION_KEY) return send(res, 200, { configured: false });
    const b64 = img.dataUrl.split(',')[1];
    const r = await fetch('https://vision.googleapis.com/v1/images:annotate?key=' + encodeURIComponent(process.env.GOOGLE_VISION_KEY), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requests: [{ image: { content: b64 }, features: [{ type: 'TEXT_DETECTION', maxResults: 1 }] }] }),
    });
    if (!r.ok) return send(res, 200, { configured: true, error: 'Reading failed (' + r.status + '). Enter the details by hand.' });
    const j = await r.json();
    const resp = (j.responses || [])[0] || {};
    const text = (resp.fullTextAnnotation && resp.fullTextAnnotation.text) || (resp.textAnnotations && resp.textAnnotations[0] && resp.textAnnotations[0].description) || '';
    if (!text) return send(res, 200, { configured: true, error: 'No text found in the image. Enter the details by hand.' });
    return send(res, 200, { configured: true, rawText: text.slice(0, 1500), parsed: body.kind === 'plan' ? { schedule: parseSchedule(text) } : await mentions(parseUpi(text), text) });
  }

  // ----- read the sample invoice (owner): words -> layout to follow
  if (a === 'invoice-style' && m === 'POST') {
    const me = await authed(req, url, 'owner');
    const body = await readBody(req);
    const cur = await getSettings();
    const img = await db.get('images', body.imageId || cur.invoiceSampleId);
    if (!img) throw new HttpErr(404, 'Sample invoice not found');
    let text = typeof body.text === 'string' ? body.text.slice(0, 20000) : '';
    if (!text) {
      if (!process.env.GOOGLE_VISION_KEY) return send(res, 200, { configured: false });
      const m0 = /^data:([\w/+.-]+);base64,/.exec(img.dataUrl || ''), b64 = String(img.dataUrl || '').split(',')[1], pdf = m0 && m0[1] === 'application/pdf';
      const key = encodeURIComponent(process.env.GOOGLE_VISION_KEY);
      const r = pdf
        ? await fetch('https://vision.googleapis.com/v1/files:annotate?key=' + key, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requests: [{ inputConfig: { content: b64, mimeType: 'application/pdf' }, features: [{ type: 'DOCUMENT_TEXT_DETECTION' }], pages: [1, 2] }] }) })
        : await fetch('https://vision.googleapis.com/v1/images:annotate?key=' + key, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requests: [{ image: { content: b64 }, features: [{ type: 'DOCUMENT_TEXT_DETECTION' }] }] }) });
      if (!r.ok) return send(res, 200, { configured: true, error: 'Could not read the sample (' + r.status + '). Invoices will use the standard layout.' });
      const j = await r.json();
      const resp = pdf ? ((j.responses || [])[0] || {}).responses || [] : j.responses || [];
      text = resp.map(x => (x.fullTextAnnotation && x.fullTextAnnotation.text) || '').join('\n');
    }
    if (!text.trim()) return send(res, 200, { configured: true, error: 'No text found in the sample. Invoices will use the standard layout.' });
    const style = { ...parseInvoiceStyle(text), imageId: img.id, readAt: new Date().toISOString() };
    await saveSettings({ invoiceStyle: style });
    await audit(me, 'invoice_style_read', 'settings', 'invoice', style.title || 'sample read');
    return send(res, 200, { configured: true, style });
  }

  // ----- orders
  if (a === 'orders') {
    if (b === 'lookup' && c && m === 'GET') {
      await authed(req, url, 'uploader');
      const o = (await db.all('orders')).find(x => lc(x.code) === lc(c));
      if (!o) throw new HttpErr(404, 'No order with that ID');
      const n = (await db.all('payments')).filter(p => p.orderCode === o.code && p.status !== 'rejected').length;
      return send(res, 200, { code: o.code, customer: o.customer, item: o.item || '', units: o.units || 0, total: o.total, closed: o.status === 'closed', pending: o.status === 'pending', rejected: o.status === 'rejected', nextPayment: n + 1, hasPlan: !!(o.schedule && o.schedule.length), outstanding: orderView(o, await db.all('payments')).outstanding });
    }
    if (b === 'by-phone' && c && m === 'GET') {
      await authed(req, url, 'uploader');
      const d = digits(c);
      if (d.length < 4) return send(res, 200, { orders: [] });
      // As the number is typed, match any order whose phone contains those digits; once all 10 are in, match the last 10 exactly.
      const hit = o => { const od = digits(o.phone || ''); return od && (d.length >= 10 ? od.endsWith(d.slice(-10)) : od.includes(d)); };
      const list = (await db.all('orders')).filter(o => o.status !== 'rejected' && hit(o)).slice(-30);
      return send(res, 200, { orders: list.map(o => ({ code: o.code, customer: o.customer, total: o.total, status: o.status })) });
    }
    if (b === 'mine' && m === 'GET') {
      const me = await authed(req, url, 'uploader'); await ensureInvoices(me);
      const tv = await teamView(me);
      const list = (await db.all('orders')).filter(o => tv || o.createdById === me.id).reverse();
      const allPays = await db.all('payments');
      const invs = new Set((await db.all('invoices')).map(i => i.orderCode)), imode = ((await getSettings()).business || {}).invoiceMode || 'payment';
      const mk = todayIST().slice(0, 7), mineMonth = { key: mk, ordersValue: r2(list.filter(o => o.status !== 'rejected' && String(o.created || '').startsWith(mk)).reduce((a, o) => a + (o.total || 0), 0)), orders: list.filter(o => o.status !== 'rejected' && String(o.created || '').startsWith(mk)).length, payments: allPays.filter(p => (tv || p.createdBy === me.id) && p.status !== 'rejected' && String(p.date || '').startsWith(mk)).length, value: r2(allPays.filter(p => (tv || p.createdBy === me.id) && p.status !== 'rejected' && String(p.date || '').startsWith(mk)).reduce((a, p) => a + p.amount, 0)) };
      return send(res, 200, { invoiceMode: imode, teamView: tv, month: mineMonth, orders: list.map(o => { const v = orderView(o, allPays); const invoice = invs.has(o.code); return { invoice, collected: v.collected, outstanding: v.outstanding, due: dueInfo(o, v.collected, v.outstanding), code: o.code, customer: o.customer, total: o.total, status: o.status, rejectReason: o.rejectReason || '', customerExtra: o.customerExtra || {}, modifications: o.modifications || [], canEdit: o.status === 'pending' }; }) });
    }
    if (c === 'edit' && m === 'POST') {
      const me = await authed(req, url, 'uploader');
      const o = (await db.all('orders')).find(x => lc(x.code) === lc(b));
      if (!o) throw new HttpErr(404, 'Order not found');
      if (o.createdById !== me.id && RANK[me.role] < RANK.manager) throw new HttpErr(403, 'You can only edit orders you created');
      if (o.status !== 'pending' && RANK[me.role] < RANK.manager) throw new HttpErr(403, 'This order is approved, so it is locked. Ask your manager to adjust it.');
      if (o.status === 'closed') throw new HttpErr(409, 'This order is closed');
      const body = await readBody(req), patch = {}, ch = [];
      if (body.customer !== undefined) { const v = String(body.customer).trim().slice(0, 80); if (!v) throw new HttpErr(400, 'Enter the client name'); if (v !== o.customer) { patch.customer = v; ch.push(`client: ${o.customer} -> ${v}`); } }
      if (body.total !== undefined) { const t = r2(body.total); if (!(t > 0)) throw new HttpErr(400, 'Enter a valid total'); if (t !== o.total) { patch.total = t; ch.push(`total: ${o.total} -> ${t}`); } }
      if (body.note !== undefined && String(body.note).slice(0, 200) !== (o.note || '')) { patch.note = String(body.note).slice(0, 200); ch.push('note changed'); }
      if (!ch.length) return send(res, 200, { ok: true, changed: false });
      await db.update('orders', o.id, { ...patch, editLog: [...(o.editLog || []), { by: me.name, at: new Date().toISOString(), changes: ch.join('; ') }].slice(-20) });
      await audit(me, 'order_edited', 'order', o.code, ch.join('; '));
      if (o.status === 'pending') await notify('role:manager', `${me.name} corrected order ${o.code} (${ch.join('; ').slice(0, 120)}). It is still waiting for approval.`, o.code);
      return send(res, 200, { ok: true, changed: true });
    }
    const resubmitting = c === 'resubmit' && m === 'POST';
    const me = await authed(req, url, (!b && m === 'POST') || resubmitting ? 'uploader' : 'manager');
    let orders = await db.all('orders');
    const settings = await getSettings();
    if (!b && m === 'GET') {
      let pays = await db.all('payments');
      // catch-up: an order still waiting although the bank statement already proved one of its payments
      const stale = orders.filter(o => o.status === 'pending' && pays.some(p => p.orderCode === o.code && p.status === 'verified' && p.verifyMethod === 'statement'));
      if (stale.length) { for (const o of stale) await approveOnValidation(me, o.code); pays = await db.all('payments'); orders = await db.all('orders'); }
      return send(res, 200, { orders: orders.map(o => orderView(o, pays)).reverse() });
    }
    const readExtra = (inp, old) => {
      const out = { ...(old || {}) };
      for (const f of settings.customerFields) {
        const v = inp && inp[f.key] !== undefined ? String(inp[f.key]).trim().slice(0, 120) : (out[f.key] || '');
        if (!v) throw new HttpErr(400, `Enter ${f.label.toLowerCase()}`);
        out[f.key] = v;
      }
      return out;
    };
    if (!b && m === 'POST') {
      const body = await readBody(req);
      const total = r2(body.total);
      if (!(total > 0)) throw new HttpErr(400, 'Enter the order total');
      if (!String(body.customer || '').trim()) throw new HttpErr(400, 'Enter the client name');
      let code = settings.orderIdMode === 'auto' ? '' : String(body.code || '').trim();
      if (!code) {
        if (settings.orderIdMode !== 'auto') throw new HttpErr(400, 'Enter the order ID');
        const n = orders.map(o => /^ORD-(\d+)$/.exec(o.code)).filter(Boolean).map(x => +x[1]); code = 'ORD-' + ((n.length ? Math.max(...n) : 1000) + 1);
      }
      const phoneDigits = tenDigits(body.phone);
      if (!phoneDigits) throw new HttpErr(400, 'Enter the customer’s 10-digit phone number', { badPhone: true });
      const same = orders.filter(o => o.phone && digits(o.phone).slice(-10) === phoneDigits.slice(-10) && o.status !== 'rejected');
      if (same.length && body.confirmSamePhone !== true) throw new HttpErr(409, `This phone number already has ${same.length === 1 ? 'order ' + same[0].code : same.length + ' orders'}. Is it the same customer?`, { samePhone: same.slice(0, 5).map(o => ({ code: o.code, customer: o.customer, status: o.status })) });
      if (!/^[A-Za-z0-9._-]{2,24}$/.test(code)) throw new HttpErr(400, 'Order ID can use letters, numbers, dot, dash and underscore');
      if (orders.some(o => lc(o.code) === lc(code))) throw new HttpErr(409, 'That order ID already exists. To add a payment to it, use Add payment.');
      const customerExtra = readExtra(body.customerExtra, {});
      const isMgr = RANK[me.role] >= RANK.manager;
      if (!body.firstPayment && !isMgr) throw new HttpErr(400, 'Add the first advance payment screenshot with the order');
      const pr = settings.pricing || {}, stdMin = pr.has === 'yes' && (pr.prices || []).length ? Math.min(...pr.prices.map(x => x.price)) : 0;
      const reviewReason = stdMin && total < stdMin ? `Below your standard value of ${inr(stdMin)}` : (pr.has === 'no' && pr.reviewEvery ? 'Every new order is reviewed' : '');
      const needsReview = !!reviewReason && me.role !== 'owner';
      const due = parseDue(body, total);
      const firstAmt = body.firstPayment ? r2(body.firstPayment.amount) : 0;
      if (!due.schedule && !due.nextDue && body.skipDue !== true && r2(total - firstAmt) > 0.005) throw new HttpErr(400, 'Add the payment plan (a screenshot with the dates and amounts) or the next payment due date', { needDue: true });
      let first = null;
      if (body.firstPayment) first = await addPayment(me, { code, status: 'pending' }, { ...body.firstPayment, seq: 1 }, { first: true });
      const o = await db.insert('orders', { code, customer: String(body.customer).trim().slice(0, 80), total, status: isMgr && !needsReview ? 'open' : 'pending', reviewReason: needsReview ? reviewReason : '', note: String(body.note || '').slice(0, 200), item: String(body.item || '').trim().slice(0, 80), units: unitsOf(body.units), createdBy: me.name, createdById: me.id, customerExtra, phone: String(body.phone).trim().slice(0, 20), ...due, planImageId: body.planImageId && (await db.get('images', String(body.planImageId))) ? String(body.planImageId) : '' });
      await audit(me, 'order_created', 'order', o.code, `${o.customer}, total ${o.total}${o.status === 'pending' ? ', waiting for approval' : ''}`);
      if (o.status === 'open') await afterApprove(me, o, settings);
      else { await notify('role:manager', `New order ${o.code} (${o.customer}, ${inr(o.total)}) is waiting for approval${o.reviewReason ? ': ' + o.reviewReason : ''}.`, o.code); if (o.reviewReason) await notify('role:owner', `New order ${o.code} (${inr(o.total)}) needs review: ${o.reviewReason}.`, o.code); }
      return send(res, 200, { order: isMgr ? orderView(o, first ? [first.p] : []) : { code: o.code, customer: o.customer, status: 'pending' }, notice: first && first.notice });
    }
    const o = orders.find(x => lc(x.code) === lc(b));
    if (!o) throw new HttpErr(404, 'Order not found');
    const pays = await db.all('payments');
    if (!c && m === 'GET') {
      const mineP = pays.filter(p => p.orderCode === o.code); const accsList = (await getSettings()).accounts;
      return send(res, 200, { order: orderView(o, pays), payments: mineP.reverse().map(p => ({ ...p, validationNote: payNote(p), account: acctLabel(p, accsList) })), invoice: !!(await db.all('invoices')).find(i => i.orderCode === o.code), invoiceMode: (settings.business && settings.business.invoiceMode) || 'payment' });
    }
    if (resubmitting) {
      if (o.status !== 'rejected') throw new HttpErr(400, 'Only a rejected order can be sent again');
      if (o.createdById !== me.id && RANK[me.role] < RANK.manager) throw new HttpErr(403, 'This is not your order');
      const body = await readBody(req);
      const patch = { status: 'pending', rejectReason: '' };
      if (body.customer !== undefined) { if (!String(body.customer).trim()) throw new HttpErr(400, 'Enter the client name'); patch.customer = String(body.customer).trim().slice(0, 80); }
      if (body.total !== undefined) { const t = r2(body.total); if (!(t > 0)) throw new HttpErr(400, 'Enter a valid total'); patch.total = t; }
      patch.customerExtra = readExtra(body.customerExtra, o.customerExtra);
      if (body.item !== undefined) patch.item = String(body.item).trim().slice(0, 80);
      if (body.units !== undefined) patch.units = unitsOf(body.units);
      const n = await db.update('orders', o.id, patch);
      await audit(me, 'order_resubmitted', 'order', o.code, '');
      await notify('role:manager', `Order ${o.code} was corrected and sent again for approval.`, o.code);
      return send(res, 200, { order: { code: n.code, status: n.status } });
    }
    if (!c && m === 'PATCH') {
      const body = await readBody(req);
      if (me.role !== 'owner' && o.status !== 'pending') throw new HttpErr(403, 'This order is locked after approval. Use Adjust: a manager’s change goes to the owner.');
      const patch = {};
      if (body.customer !== undefined) patch.customer = String(body.customer).trim().slice(0, 80);
      if (body.note !== undefined) patch.note = String(body.note).slice(0, 200);
      if (body.total !== undefined) { const t = r2(body.total); if (!(t > 0)) throw new HttpErr(400, 'Enter a valid total'); if (t !== o.total) patch.total = t; }
      const n = await db.update('orders', o.id, patch);
      await audit(me, 'order_updated', 'order', o.code, Object.entries(patch).map(([k, v]) => `${k}: ${o[k]} -> ${v}`).join('; '));
      return send(res, 200, { order: orderView(n, pays) });
    }
    if (c === 'close' && m === 'POST') {
      const body = await readBody(req);
      const v = orderView(o, pays);
      const blockers = [];
      if (v.outstandingVerified > 0) blockers.push(`₹${v.outstandingVerified} is not yet verified`);
      if (v.flaggedCount) blockers.push(`${v.flaggedCount} flagged payment(s) need review`);
      if (v.pendingCash) blockers.push(`${v.pendingCash} cash entr${v.pendingCash > 1 ? 'ies' : 'y'} to approve`);
      if (blockers.length) {
        if (!(body.override && me.role === 'owner' && String(body.reason || '').trim().length >= 5)) throw new HttpErr(409, 'Cannot close: ' + blockers.join('; '), { blockers, canOverride: me.role === 'owner' });
        await audit(me, 'order_closed_override', 'order', o.code, 'Reason: ' + body.reason + '. ' + blockers.join('; '));
      } else await audit(me, 'order_closed', 'order', o.code, '');
      const n = await db.update('orders', o.id, { status: 'closed', closedAt: new Date().toISOString() });
      return send(res, 200, { order: orderView(n, pays) });
    }
    if (c === 'approve' && m === 'POST') {
      if (o.status !== 'pending') throw new HttpErr(400, 'This order is not waiting for approval');
      const body = await readBody(req);
      const mods = [], at = new Date().toISOString();
      const patch = { status: 'open', approvedBy: me.name, approvedAt: at };
      if (body.customer !== undefined && String(body.customer).trim() && String(body.customer).trim() !== o.customer) { patch.customer = String(body.customer).trim().slice(0, 80); mods.push({ field: 'client name', from: o.customer, to: patch.customer }); }
      if (body.total !== undefined && r2(body.total) !== o.total) { const t = r2(body.total); if (!(t > 0)) throw new HttpErr(400, 'Enter a valid total'); patch.total = t; mods.push({ field: 'total', from: o.total, to: t }); }
      if (body.customerExtra) { const ex = { ...(o.customerExtra || {}) }; for (const f of settings.customerFields) { const v = body.customerExtra[f.key]; if (v !== undefined && String(v).trim() && String(v).trim() !== ex[f.key]) { mods.push({ field: f.label.toLowerCase(), from: ex[f.key] || '', to: String(v).trim() }); ex[f.key] = String(v).trim().slice(0, 120); } } patch.customerExtra = ex; }
      if (mods.length) patch.modifications = [...(o.modifications || []), ...mods.map(x => ({ ...x, by: me.name, at, comment: String(body.comment || '').slice(0, 200) }))];
      const n = await db.update('orders', o.id, patch);
      await audit(me, mods.length ? 'order_modified_approved' : 'order_approved', 'order', o.code, mods.map(x => `${x.field}: ${x.from} -> ${x.to}`).join('; ') || `total ${n.total}`);
      if (o.createdById) await notify('user:' + o.createdById, mods.length ? `${o.code} was modified: ${mods.map(x => `${x.field} from ${x.from} to ${x.to}`).join(', ')}. It is approved now.` : `${o.code} was approved.`, o.code);
      await afterApprove(me, n, settings);
      return send(res, 200, { order: orderView(n, pays) });
    }
    if (c === 'reject' && m === 'POST') {
      if (o.status !== 'pending') throw new HttpErr(400, 'This order is not waiting for approval');
      const body = await readBody(req);
      if (!String(body.reason || '').trim()) throw new HttpErr(400, 'Give a reason for rejecting');
      const n = await db.update('orders', o.id, { status: 'rejected', rejectedBy: me.name, rejectReason: String(body.reason).slice(0, 200) });
      await audit(me, 'order_rejected', 'order', o.code, String(body.reason).slice(0, 200));
      if (o.createdById) await notify('user:' + o.createdById, `${o.code} was sent back: ${String(body.reason).slice(0, 120)}. Please fix it and send it again.`, o.code);
      return send(res, 200, { order: orderView(n, pays) });
    }
    if (c === 'adjust' && m === 'POST') {
      if (o.status !== 'open') throw new HttpErr(400, 'Only an open order can be adjusted');
      const body = await readBody(req);
      const v = orderView(o, pays);
      const kind = body.kind;
      const comment = String(body.comment || '').trim();
      if (comment.length < 3) throw new HttpErr(400, 'Add a comment explaining the change');
      const reqd = { orderCode: o.code, kind, comment: comment.slice(0, 200), by: me.name, byId: me.id, status: 'pending' };
      if (kind === 'close_offline') {
        if (!(v.outstanding > 0)) throw new HttpErr(400, 'Nothing is outstanding on this order');
        if (r2(body.amount) !== v.outstanding) throw new HttpErr(400, `The offline amount must equal the outstanding amount (${inr(v.outstanding)})`);
        reqd.amount = v.outstanding;
      } else if (kind === 'change_total') {
        const t = r2(body.newTotal);
        if (!(t > 0)) throw new HttpErr(400, 'Enter the new total');
        if (t < v.collected) throw new HttpErr(400, `The new total cannot be below what is collected (${inr(v.collected)})`);
        if (t === o.total) throw new HttpErr(400, 'That is the same total');
        reqd.newTotal = t; reqd.oldTotal = o.total;
      } else throw new HttpErr(400, 'Choose close with an offline amount, or change the total');
      if (me.role === 'owner') {
        const n = await applyAdjust(me, o, reqd, settings);
        return send(res, 200, { applied: true, order: orderView(n, await db.all('payments')) });
      }
      const r = await db.insert('requests', reqd);
      await audit(me, 'adjust_requested', 'order', o.code, `${kind} ${reqd.amount || reqd.newTotal}. ${comment}`);
      await notify('role:owner', `${me.name} asks to ${kind === 'close_offline' ? `close ${o.code} with ${inr(reqd.amount)} received offline` : `change ${o.code} total from ${inr(o.total)} to ${inr(reqd.newTotal)}`}: "${comment.slice(0, 100)}"`, o.code);
      return send(res, 200, { requested: true, id: r.id });
    }
    if (c === 'reopen' && m === 'POST') {
      const n = await db.update('orders', o.id, { status: 'open' });
      await audit(me, 'order_reopened', 'order', o.code, '');
      return send(res, 200, { order: orderView(n, pays) });
    }
  }

  // ----- payments
  if (a === 'payments') {
    if (b === 'mine' && m === 'GET') {
      const me = await authed(req, url, 'uploader'); await ensureInvoices(me);
      const tv2 = await teamView(me);
      const mineP = (await db.all('payments')).filter(p => tv2 || p.createdBy === me.id).reverse();
      const invs = new Set((await db.all('invoices')).map(i => i.orderCode)), imode = ((await getSettings()).business || {}).invoiceMode || 'payment';
      return send(res, 200, { invoiceMode: imode, payments: mineP.map(p => ({ txnId: p.txnId || '', refNo: p.refNo || '', payer: p.payer || '', note: p.note || '', canEdit: !['verified', 'cash_confirmed', 'rejected'].includes(p.status) && !p.deleted && !(p.deleteRequest && p.deleteRequest.status === 'pending'), invoice: invs.has(p.orderCode), id: p.id, orderCode: p.orderCode, amount: p.amount, mode: p.mode, date: p.date, created: p.created, seq: p.seq, status: p.status, deleted: !!p.deleted, deleteReq: p.deleteRequest ? { status: p.deleteRequest.status, note: p.deleteRequest.note || '' } : null, reason: p.reason || '', validationNote: RANK[me.role] >= RANK.manager ? payNote(p) : payNote(p).replace(NOTE_PROVIDE, 'Waiting for the bank statement check').replace(/^Unable to validate: .*$/, 'Could not be matched on the bank statement yet. A manager will review it.') })) });
    }
    if (!b && m === 'POST') {
      const me = await authed(req, url, 'uploader');
      const body = await readBody(req);
      const order = (await db.all('orders')).find(o => lc(o.code) === lc(body.orderCode));
      if (!order) throw new HttpErr(400, 'No order with that ID. Check the order ID.');
      if (order.status === 'closed') throw new HttpErr(400, 'That order is closed.');
      if (order.status === 'rejected') throw new HttpErr(400, 'That order was sent back. Fix it and send it again first.');
      const v0 = orderView(order, await db.all('payments'));
      const hasPlan = !!(order.schedule && order.schedule.length);
      if (!hasPlan && !body.nextDue && body.skipDue !== true && !(Array.isArray(body.schedule) && body.schedule.length) && r2(order.total - v0.collected - r2(body.amount)) > 0.005) throw new HttpErr(400, 'Add the next payment due date', { needDue: true });
      const newDue = body.nextDue && !(order.schedule && order.schedule.length) && (order.createdById === me.id || RANK[me.role] >= RANK.manager) ? parseDue({ nextDue: body.nextDue }, order.total) : null;
      const { p, notice } = await addPayment(me, order, body);
      if (newDue) await db.update('orders', order.id, newDue);
      let planNote = '';
      if (Array.isArray(body.schedule) && body.schedule.length && !hasPlan) {
        if (body.schedule.length > 24) throw new HttpErr(400, 'Up to 24 instalments');
        const rows = body.schedule.map(r => ({ date: String((r && r.date) || ''), amount: r2(r && r.amount) }));
        if (rows.some(r => !isDay(r.date) || !(r.amount > 0))) throw new HttpErr(400, 'Each instalment needs a date and an amount');
        rows.sort((x, y) => x.date.localeCompare(y.date));
        const base = r2(v0.collected + r2(body.amount)), outAfter = r2(order.total - base), sum = r2(rows.reduce((t, r) => t + r.amount, 0));
        const planImageId = body.planImageId && (await db.get('images', body.planImageId)) ? String(body.planImageId) : '';
        if (Math.abs(sum - outAfter) < 0.005) {
          await applyAdjust(me, order, { kind: 'change_plan', schedule: rows, base, planImageId, comment: 'Payment plan added with a payment', byId: me.id, by: me.name }, await getSettings());
          planNote = 'Payment plan saved.';
        } else {
          const reason = `Plan adds up to ${inr(sum)} but ${inr(outAfter)} is due on ${order.code}. Does not match the order setup.`;
          const rq = await db.insert('requests', { orderCode: order.code, kind: 'change_plan', comment: reason, by: me.name, byId: me.id, status: 'pending', schedule: rows, base, planImageId, outstanding: outAfter, planTotal: sum });
          await audit(me, 'plan_change_requested', 'order', order.code, reason);
          await notify('role:owner', `${me.name} sent a payment plan for ${order.code} that does not match: ${reason}`, order.code);
          await notify('role:manager', `${me.name} sent a payment plan for ${order.code} that does not match: ${reason}`, order.code);
          planNote = 'The plan does not match what is due (' + inr(sum) + ' planned, ' + inr(outAfter) + ' due). It was sent to a manager or the owner to approve.';
        }
      }
      return send(res, 200, { planNote, payment: { id: p.id, orderCode: p.orderCode, amount: p.amount, mode: p.mode, seq: p.seq, flagged: p.status === 'flagged', needsOwner: p.approval === 'pending_owner' }, notice: [notice, planNote].filter(Boolean).join(' ') });
    }
    if (b && b !== 'mine' && c === 'edit' && m === 'POST') {
      const me = await authed(req, url, 'uploader');
      const body = await readBody(req);
      const p = await db.get('payments', b);
      if (!p) throw new HttpErr(404, 'Payment not found');
      if (p.createdBy !== me.id && RANK[me.role] < RANK.manager) throw new HttpErr(403, 'You can only edit payments you added');
      if (['verified', 'cash_confirmed'].includes(p.status)) throw new HttpErr(409, 'This payment is already validated, so it is locked. Ask to delete it and add it again.');
      if (p.status === 'rejected') throw new HttpErr(409, 'This payment was removed');
      if (p.deleteRequest && p.deleteRequest.status === 'pending') throw new HttpErr(409, 'A delete request is waiting for approval');
      const patch = {}, ch = [];
      const set = (k, v) => { if (String(p[k] || '') !== String(v)) { patch[k] = v; ch.push(`${k}: ${p[k] || '-'} -> ${v || '-'}`); } };
      if (body.amount !== undefined) { const a = r2(body.amount); if (!(a > 0) || a > 1e9) throw new HttpErr(400, 'Enter the amount'); if (a !== p.amount) { patch.amount = a; ch.push(`amount: ${p.amount} -> ${a}`); } }
      if (body.date !== undefined) { const d = normDate(body.date); if (!d) throw new HttpErr(400, 'Enter the payment date'); if (d === 'future') throw new HttpErr(400, 'That date is in the future'); set('date', d); }
      if (body.txnId !== undefined) set('txnId', String(body.txnId).trim().slice(0, 40));
      if (body.refNo !== undefined) set('refNo', String(body.refNo).trim().slice(0, 40));
      if (body.payer !== undefined) set('payer', String(body.payer).trim().slice(0, 80));
      if (body.note !== undefined) set('note', String(body.note).slice(0, 200));
      if (p.mode !== 'cash') {
        const t = patch.txnId !== undefined ? patch.txnId : p.txnId, r = patch.refNo !== undefined ? patch.refNo : p.refNo;
        if (!t && !(r && p.mode !== 'cheque' && p.mode !== 'card')) throw new HttpErr(400, 'Add the transaction ID or reference number');
        const ids = [t, r].filter(Boolean).map(lc);
        const d = (await db.all('payments')).find(x => x.id !== p.id && x.status !== 'rejected' && [x.txnId, x.refNo].some(y => y && ids.includes(lc(y))));
        if (d) throw new HttpErr(409, `This number is already recorded (order ${d.orderCode}).`, { duplicate: true });
      }
      if (!ch.length) return send(res, 200, { ok: true, changed: false });
      const edits = [...(p.editLog || []), { by: me.name, at: new Date().toISOString(), changes: ch.join('; ') }].slice(-20);
      const fresh = await db.update('payments', p.id, { ...patch, editLog: edits, userEdited: true, stmtUnableAt: '', stmtReason: '' });
      await audit(me, 'payment_edited', 'payment', p.id, `${p.orderCode}. ${ch.join('; ')}`);
      if (p.createdBy !== me.id) await notify('user:' + p.createdBy, `${p.orderCode}: ${me.name} corrected your ${inr(p.amount)} entry.`, p.orderCode);
      else { await notify('role:manager', `${me.name} corrected a payment on ${p.orderCode} (${ch.join('; ').slice(0, 120)}).`, p.orderCode); }
      return send(res, 200, { ok: true, changed: true });
    }
    if (b && b !== 'mine' && c === 'delete-request' && m === 'POST') {
      const me = await authed(req, url, 'uploader');
      const body = await readBody(req);
      const p = await db.get('payments', b);
      if (!p) throw new HttpErr(404, 'Payment not found');
      if (p.createdBy !== me.id && RANK[me.role] < RANK.manager) throw new HttpErr(403, 'You can only ask to delete payments you added');
      if (p.status === 'rejected') throw new HttpErr(409, 'This payment is already removed');
      if (p.deleteRequest && p.deleteRequest.status === 'pending') throw new HttpErr(409, 'A delete request is already waiting for approval');
      const reason = String(body.reason || '').trim();
      if (reason.length < 3) throw new HttpErr(400, 'Give a reason');
      await db.update('payments', p.id, { deleteRequest: { status: 'pending', by: me.name, byId: me.id, at: new Date().toISOString(), reason: reason.slice(0, 200) } });
      await audit(me, 'payment_delete_requested', 'payment', p.id, `${p.orderCode} ${p.amount}. ${reason.slice(0, 200)}`);
      const txt = `${me.name} asked to delete the ${inr(p.amount)} payment on ${p.orderCode} (${reason.slice(0, 80)}). Approve or keep it.`;
      await notify('role:manager', txt, p.orderCode); await notify('role:owner', txt, p.orderCode);
      return send(res, 200, { ok: true });
    }
    const me = await authed(req, url, 'manager');
    const orders = await db.all('orders');
    if (!b && m === 'GET') {
      let list = await db.all('payments');
      const st = url.searchParams.get('status'), oc = url.searchParams.get('order'), mo = url.searchParams.get('month');
      if (st === 'delete') list = list.filter(p => p.deleteRequest && p.deleteRequest.status === 'pending' && p.status !== 'rejected');
      else if (st === 'owner') list = list.filter(p => p.approval === 'pending_owner' && p.status !== 'rejected');
      else if (st) list = list.filter(p => p.status === st);
      if (oc) list = list.filter(p => lc(p.orderCode) === lc(oc));
      if (mo) list = list.filter(p => (p.date || '').startsWith(mo));
      return send(res, 200, { payments: list.reverse().map(p => withOrder(p, orders)) });
    }
    const p = await db.get('payments', b);
    if (!p) throw new HttpErr(404, 'Payment not found');
    const order = orders.find(o => o.code === p.orderCode);
    const body = ['confirm-cash', 'approve', 'verify', 'release', 'reject', 'flag', 'delete-approve', 'delete-decline'].includes(c) ? await readBody(req) : {};
    const done = async (patch, action, detail, event) => {
      const n = await db.update('payments', p.id, patch);
      await audit(me, action, 'payment', p.id, `${p.orderCode} ${p.amount}. ${detail || ''}`);
      await runConnectors(event || action, n, order || { code: p.orderCode }, me);
      await autoClose(me, p.orderCode);
      if (p.createdBy && p.createdBy !== me.id && ['payment_rejected', 'owner_approved'].includes(action)) await notify('user:' + p.createdBy, `${p.orderCode}: your ${inr(p.amount)} entry was ${action === 'owner_approved' ? 'approved' : 'rejected: ' + String(detail || '').slice(0, 80)}.`, p.orderCode);
      return send(res, 200, { payment: n });
    };
    if ((c === 'confirm-cash' || c === 'approve') && m === 'POST') {
      if (me.role !== 'owner') throw new HttpErr(403, 'Only the owner can approve this');
      if (p.status === 'cash_pending') return done({ status: 'cash_confirmed', approval: '', confirmedBy: me.name, confirmedById: me.id, confirmedAt: new Date().toISOString(), confirmNote: String(body.note || '').slice(0, 200) }, 'owner_approved', 'cash ' + (body.note || ''), 'cash_confirmed');
      if (p.approval === 'pending_owner') return done({ approval: '', approvedBy: me.name }, 'owner_approved', body.note, 'owner_approved');
      throw new HttpErr(409, 'Nothing to approve on this entry');
    }
    if (c === 'delete-approve' && m === 'POST') {
      const dr = p.deleteRequest;
      if (!dr || dr.status !== 'pending') throw new HttpErr(409, 'No delete request on this payment');
      if (dr.byId === me.id) throw new HttpErr(403, 'You asked for this delete, so someone else must approve it');
      await db.update('payments', p.id, { deleteRequest: { ...dr, status: 'approved', decidedBy: me.name, decidedAt: new Date().toISOString() } });
      await notify('user:' + dr.byId, `${p.orderCode}: your ${inr(p.amount)} payment was deleted (approved by ${me.name}).`, p.orderCode);
      return done({ status: 'rejected', deleted: true, rejectReason: 'Deleted on request: ' + dr.reason, approval: '' }, 'payment_deleted', dr.reason, 'rejected');
    }
    if (c === 'delete-decline' && m === 'POST') {
      const dr = p.deleteRequest;
      if (!dr || dr.status !== 'pending') throw new HttpErr(409, 'No delete request on this payment');
      const note = String(body.reason || '').trim().slice(0, 200);
      await db.update('payments', p.id, { deleteRequest: { ...dr, status: 'declined', decidedBy: me.name, decidedAt: new Date().toISOString(), note } });
      await audit(me, 'payment_delete_declined', 'payment', p.id, `${p.orderCode} ${p.amount}. ${note}`);
      await notify('user:' + dr.byId, `${p.orderCode}: your request to delete the ${inr(p.amount)} payment was declined${note ? ': ' + note : ''}.`, p.orderCode);
      return send(res, 200, { ok: true });
    }
    if (c === 'verify' && m === 'POST') {
      if (p.status !== 'client_reported') throw new HttpErr(409, 'This payment is not waiting for verification');
      if (p.createdBy === me.id) throw new HttpErr(403, 'You logged this entry, so someone else must verify it');
      if (String(body.note || '').trim().length < 5) throw new HttpErr(400, 'Write how you checked it (at least a few words)');
      return done({ status: 'verified', verifyMethod: 'manual', verifiedBy: me.name, verifiedAt: new Date().toISOString(), verifyNote: String(body.note).slice(0, 200) }, 'payment_verified_manual', body.note, 'verified');
    }
    if (c === 'release' && m === 'POST') {
      if (p.status !== 'flagged') throw new HttpErr(409, 'This payment is not flagged');
      const back = p.mode === 'cash' ? (p.approval === 'pending_owner' || me.role !== 'owner' ? 'cash_pending' : 'cash_confirmed') : 'client_reported';
      return done({ status: back, reason: '' }, 'flag_released', body.note, 'released');
    }
    if (c === 'reject' && m === 'POST') {
      if (String(body.reason || '').trim().length < 3) throw new HttpErr(400, 'Give a reason');
      return done({ status: 'rejected', rejectReason: String(body.reason).slice(0, 200) }, 'payment_rejected', body.reason, 'rejected');
    }
    if (c === 'flag' && m === 'POST') {
      if (String(body.reason || '').trim().length < 3) throw new HttpErr(400, 'Give a reason');
      return done({ status: 'flagged', reason: String(body.reason).slice(0, 80) }, 'payment_flagged', body.reason, 'flagged');
    }
  }

  // ----- notifications
  if (a === 'notifications') {
    const me = await authed(req, url, 'uploader');
    if (!b && m === 'GET') {
      const list = (await db.all('notifications')).filter(n => mine(n, me)).reverse().slice(0, 50);
      const isRead = n => (n.readBy || []).includes(me.id);
      return send(res, 200, { notifications: list.map(n => ({ id: n.id, text: n.text, orderCode: n.orderCode, created: n.created, read: isRead(n) })), unread: list.filter(n => !isRead(n)).length });
    }
    if (b === 'read' && m === 'POST') {
      for (const n of (await db.all('notifications')).filter(x => mine(x, me) && !(x.readBy || []).includes(me.id))) await db.update('notifications', n.id, { readBy: [...(n.readBy || []), me.id] });
      return send(res, 200, { ok: true });
    }
  }

  // ----- adjustment requests (owner decides)
  if (a === 'ideas') {
    const me = await authed(req, url, 'uploader');
    const all = (await db.all('requests')).filter(r => r.kind === 'idea');
    if (!b && m === 'GET') return send(res, 200, { ideas: (me.role === 'owner' ? all : all.filter(r => r.byId === me.id)).reverse().map(r => ({ id: r.id, type: r.type, text: r.text, manualSteps: r.manualSteps || '', flowImageId: r.flowImageId || '', imageIds: r.imageIds || [], rating: r.rating || '', by: r.by, status: r.status, reply: r.reply || '', mine: r.byId === me.id, created: r.created })) });
    if (!b && m === 'POST') {
      const body = await readBody(req);
      const type = body.type === 'problem' ? 'problem' : 'feedback';
      if (type === 'problem' && RANK[me.role] < RANK.manager) throw new HttpErr(403, 'Only owners and managers can send a business problem');
      const text = String(body.text || '').trim().slice(0, 2000);
      const rating = body.rating === 'up' || body.rating === 'down' ? body.rating : '';
      const imageIds = []; for (const x of (Array.isArray(body.imageIds) ? body.imageIds : []).slice(0, 8)) if (x && (await db.get('images', String(x)))) imageIds.push(String(x));
      if (text.length < 5 && !body.flowImageId && !imageIds.length && !rating) throw new HttpErr(400, 'Write a few words, or upload your flow');
      const flowImageId = body.flowImageId && (await db.get('images', String(body.flowImageId))) ? String(body.flowImageId) : '';
      const kindLabel = ['idea', 'broken', 'confusing', 'praise'].includes(body.label) ? body.label : '';
      const r = await db.insert('requests', { kind: 'idea', type, label: kindLabel, rating, text, manualSteps: String(body.manualSteps || '').trim().slice(0, 2000), flowImageId, imageIds, by: me.name, byId: me.id, byRole: me.role, status: 'received', reply: '' });
      await audit(me, type === 'problem' ? 'business_problem_sent' : 'feedback_sent', 'idea', r.id, text.slice(0, 80));
      if (kindLabel !== 'praise' && (text.length >= 5 || imageIds.length || flowImageId)) await applyTriage(r);
      return send(res, 200, { ok: true, id: r.id });
    }
    if (b && c === 'answer' && m === 'POST') {
      const r = (await db.all('requests')).find(x => x.id === b && x.kind === 'idea');
      if (!r || r.byId !== me.id) throw new HttpErr(404, 'Not found');
      const body = await readBody(req), txt = String(body.text || '').trim().slice(0, 1500);
      if (txt.length < 2) throw new HttpErr(400, 'Write your answer first');
      const upd = await db.update('requests', r.id, { status: 'received', thread: [...(r.thread || []), { from: 'user', text: txt, at: new Date().toISOString() }] });
      await applyTriage({ ...r, ...(upd || {}), thread: [...(r.thread || []), { from: 'user', text: txt }] });
      return send(res, 200, { ok: true });
    }
  }
  if (a === 'requests') {
    const me = await authed(req, url, 'manager');
    if (!b && m === 'GET') return send(res, 200, { requests: (await db.all('requests')).filter(r => r.status === 'pending' && r.kind !== 'team_view').reverse() });
    const r = await db.get('requests', b);
    if (!r || r.status !== 'pending') throw new HttpErr(404, 'Request not found');
    if (me.role !== 'owner' && r.kind !== 'change_plan') throw new HttpErr(403, 'Only the owner can decide this');
    const o = (await db.all('orders')).find(x => x.code === r.orderCode);
    if (c === 'approve' && m === 'POST') {
      if (!o || o.status !== 'open') throw new HttpErr(400, 'That order is no longer open');
      await applyAdjust(me, o, r, await getSettings());
      await db.update('requests', r.id, { status: 'approved', decidedBy: me.name });
      return send(res, 200, { ok: true });
    }
    if (c === 'reject' && m === 'POST') {
      await db.update('requests', r.id, { status: 'rejected', decidedBy: me.name });
      await audit(me, 'adjust_rejected', 'order', r.orderCode, r.comment);
      if (r.byId) await notify('user:' + r.byId, `Your change to ${r.orderCode} was not approved.`, r.orderCode);
      return send(res, 200, { ok: true });
    }
  }

  // ----- invoices
  if (a === 'invoices' && !b && m === 'GET') {
    const me = await authed(req, url, 'uploader');
    await ensureInvoices(me);
    const [orders, invs, pays, st] = await Promise.all([db.all('orders'), db.all('invoices'), db.all('payments'), getSettings()]);
    const imode = (st.business || {}).invoiceMode || 'payment', mgr = RANK[me.role] >= RANK.manager, rows = [], tv3 = st.uploaderView === 'team' || me.teamView === true;
    for (const inv of invs) {
      const o = orders.find(x => x.code === inv.orderCode); if (!o) continue;
      const op = pays.filter(p => p.orderCode === o.code && p.status !== 'rejected');
      if (!mgr && !tv3 && o.createdById !== me.id && !op.some(p => p.createdBy === me.id)) continue;
      if (imode === 'order') { const v = orderView(o, pays); rows.push({ no: inv.no, code: o.code, customer: o.customer, amount: v.collected, date: String(inv.created || o.created || '').slice(0, 10), paymentId: '' }); }
      else for (const p of op.filter(x => VERIFIED.includes(x.status))) rows.push({ no: p.invoiceNo || (inv.no + '-' + (p.seq || 1)), code: o.code, customer: o.customer, amount: p.amount, date: String(p.date || '').slice(0, 10), mode: p.mode, paymentId: p.id });
    }
    rows.sort((x, y) => (y.date || '').localeCompare(x.date || ''));
    return send(res, 200, { invoiceMode: imode, enabled: !(st.business && st.business.noInvoice), invoices: rows });
  }
  if (a === 'invoices' && b && m === 'GET') {
    const me = await authed(req, url, 'uploader');
    await ensureInvoices(me);
    const pid = url.searchParams.get('pay') || url.searchParams.getAll('p').find(x => /^pay_/.test(x)) || null, same = (x, y) => lc(String(x || '').trim()) === lc(String(y || '').trim());
    const pay1 = pid ? await db.get('payments', pid) : null;
    const allOrders = await db.all('orders');
    const o = (pay1 && allOrders.find(x => same(x.code, pay1.orderCode))) || allOrders.find(x => same(x.code, b));
    if (!o) throw new HttpErr(404, 'No invoice for this order yet');
    let inv = (await db.all('invoices')).find(i => same(i.orderCode, o.code));
    if (!inv && !((await getSettings()).business || {}).noInvoice && ['open', 'closed'].includes(o.status)) inv = await db.insert('invoices', { orderCode: o.code, no: 'INV-' + o.code, generatedBy: o.approvedBy || 'System' });
    if (!inv) throw new HttpErr(404, 'No invoice for this order yet');
    const pays = (await db.all('payments')).filter(p => same(p.orderCode, o.code));
    if (RANK[me.role] < RANK.manager && !(await teamView(me)) && o.createdById !== me.id && !pays.some(p => p.createdBy === me.id)) throw new HttpErr(403, 'You can only open invoices for orders you worked on');
    const st = await getSettings(), one = pid ? pays.find(x => x.id === pid && VERIFIED.includes(x.status)) : null;
    if (pid && !one) throw new HttpErr(404, pay1 ? `This payment is "${pay1.status}", not validated yet. Its invoice is created once the payment is validated.` : 'Payment not found');
    let args;
    if (one) { const upto = pays.filter(x => x.status !== 'rejected' && (x.seq || 0) <= (one.seq || 0)); args = [o, orderView(o, upto), { ...inv, no: one.invoiceNo || (inv.no + '-' + (one.seq || 1)) }, st, [one], true]; }
    else args = [o, orderView(o, pays), inv, st, pays];
    res.statusCode = 200;
    if (url.searchParams.get('format') === 'pdf') {
      const buf = invoicePdf(...args);
      res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', `attachment; filename="${String(args[2].no).replace(/[^\w.-]/g, '_')}.pdf"`); res.setHeader('Content-Length', buf.length);
      return res.end(buf);
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.end(invoiceHtml(...args));
  }

  // ----- reports (owner)
  if (a === 'reports' && m === 'GET') {
    const me = await authed(req, url, 'owner');
    const rawP = url.searchParams.get('period') || 'all';
    const per = /^\d{4}(-\d{2})?$/.test(rawP) || rawP === 'all' ? rawP : 'all';
    const pays = await db.all('payments');
    const rows = (await db.all('orders')).filter(o => o.status !== 'pending' && o.status !== 'rejected' && (per === 'all' || (o.created || '').startsWith(per))).map(o => orderView(o, pays));
    const t = f => r2(rows.reduce((s, o) => s + f(o), 0));
    const out = { period: per, orders: rows.length, revenue: t(o => o.total), collected: t(o => o.collected), outstanding: t(o => o.outstanding), validated: t(o => o.validated), manual: t(o => o.manual), notValidated: t(o => o.notValidated) };
    if (url.searchParams.get('csv') === '1') {
      const q = x => '"' + String(x == null ? '' : x).replace(/"/g, '""').replace(/^([=+\-@])/, "'$1") + '"';
      const head = ['Order', 'Client', 'Status', 'Total', 'Collected', 'Outstanding', 'Validated', 'Manually validated', 'Not validated'];
      const lines = [head.map(q).join(',')].concat(rows.map(o => [o.code, o.customer, o.status, o.total, o.collected, o.outstanding, o.validated, o.manual, o.notValidated].map(q).join(',')));
      await db.update('settings', 'main', { lastExportAt: new Date().toISOString(), lastExportById: me.id }).catch(() => {});
      if (!(await db.get('settings', 'main'))) await db.insert('settings', { id: 'main', lastExportAt: new Date().toISOString(), lastExportById: me.id });
      await audit(me, 'report_downloaded', 'report', per, `${rows.length} orders`);
      res.statusCode = 200; res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="report-${per}.csv"`);
      return res.end(lines.join('\n'));
    }
    return send(res, 200, { report: out, orders: rows });
  }

  // ----- clear data (owner): closed orders' invoice files and screenshots only
  if (a === 'data' && b === 'clear' && m === 'POST') {
    const me = await authed(req, url, 'owner');
    const body = await readBody(req);
    const st = await getSettings();
    const fresh = st.lastExportAt && Date.now() - Date.parse(st.lastExportAt) < 30 * 60 * 1000;
    if (!fresh) throw new HttpErr(409, 'Download the report first. Then you can clear.', { needDownload: true });
    if (body.confirm !== true) throw new HttpErr(409, 'This cannot be undone. Confirm to clear invoice files and screenshots of closed orders. Order records and totals stay.', { needConfirm: true });
    const closed = new Set((await db.all('orders')).filter(o => o.status === 'closed').map(o => o.code));
    let inv = 0, img = 0;
    for (const i of await db.all('invoices')) if (closed.has(i.orderCode)) { await db.remove('invoices', i.id); inv++; }
    for (const p of await db.all('payments')) if (closed.has(p.orderCode) && p.imageId) { await db.remove('images', p.imageId); await db.update('payments', p.id, { imageId: '', imageCleared: true }); img++; }
    await audit(me, 'data_cleared', 'data', 'closed', `${inv} invoice files, ${img} screenshots`);
    return send(res, 200, { invoices: inv, screenshots: img });
  }

  // ----- backup (owner): everything in one file, kept as evidence. Passwords, keys and screenshot files are left out.
  if (a === 'data' && b === 'backup' && m === 'GET') {
    const me = await authed(req, url, 'owner');
    const trim = v => typeof v === 'string' ? (v.length > 20000 ? '[file left out of the backup]' : v) : Array.isArray(v) ? v.map(trim) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, /^(pw|key|secret)$/i.test(k) ? '[removed]' : trim(x)])) : v;
    const tables = {};
    for (const t of ['users', 'orders', 'payments', 'audit', 'notifications', 'requests', 'invoices', 'images', 'settings']) tables[t] = (await db.all(t)).map(trim);
    const counts = Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.length]));
    await db.update('settings', 'main', { lastBackupAt: new Date().toISOString() }).catch(() => {});
    if (!(await db.get('settings', 'main'))) await db.insert('settings', { id: 'main', lastBackupAt: new Date().toISOString() });
    await audit(me, 'backup_downloaded', 'data', 'all', Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', '));
    return send(res, 200, { app: 'Profitline', exportedAt: new Date().toISOString(), exportedBy: me.name, counts, tables });
  }

  // ----- start fresh (owner): removes every order, payment, request, file and login. Settings stay. Needs a backup in the last 30 minutes.
  if (a === 'data' && b === 'start-fresh' && m === 'POST') {
    const me = await authed(req, url, 'owner');
    const body = await readBody(req);
    const st = (await db.get('settings', 'main')) || {};
    if (!(st.lastBackupAt && Date.now() - Date.parse(st.lastBackupAt) < 30 * 60 * 1000)) throw new HttpErr(409, 'Download the backup first. Then you can start fresh.', { needBackup: true });
    if (body.confirm !== 'START FRESH') throw new HttpErr(409, 'Type START FRESH to confirm. This removes every order, payment, request and login, and cannot be undone.', { needConfirm: true });
    const gone = {};
    for (const t of ['orders', 'payments', 'audit', 'notifications', 'requests', 'invoices', 'images', 'users']) { let n = 0; for (const r of await db.all(t)) { await db.remove(t, r.id); n++; } gone[t] = n; }
    await db.update('settings', 'main', { noDemo: true }).catch(() => {});
    await audit(null, 'started_fresh', 'data', 'all', Object.entries(gone).map(([k, v]) => `${k} ${v}`).join(', ') + '. Done by ' + me.name);
    return send(res, 200, { removed: gone });
  }

  // ----- summary
  if (a === 'summary' && m === 'GET') {
    await authed(req, url, 'manager');
    const rawP = url.searchParams.get('period') || url.searchParams.get('month') || '';
    const month = /^\d{4}-\d{2}(-\d{2})?$/.test(rawP) || /^\d{4}$/.test(rawP) || rawP === 'all' ? rawP : new Date().toISOString().slice(0, 7);
    const orders = await db.all('orders');
    const pays = await db.all('payments');
    const views = orders.map(o => orderView(o, pays));
    const open = views.filter(o => o.status === 'open');
    const acctSel = url.searchParams.get('account') || 'all';
    const inAcct = p => acctSel === 'all' || (acctSel === 'cash' ? p.mode === 'cash' : acctSel === 'unmatched' ? (p.mode !== 'cash' && !p.accountId) : p.accountId === acctSel);
    const inMonth = pays.filter(p => (month === 'all' || (p.date || '').startsWith(month)) && p.status !== 'rejected' && inAcct(p));
    const cnt = inMonth.filter(p => p.status !== 'flagged');
    const sum = f => r2(inMonth.filter(f).reduce((s, p) => s + p.amount, 0));
    const live = pays.filter(p => p.status !== 'rejected' && inAcct(p));
    return send(res, 200, {
      month, account: acctSel, accounts: (await getSettings()).accounts,
      outstanding: r2(open.reduce((s, o) => s + o.outstanding, 0)),
      outstandingVerifiedOnly: r2(open.reduce((s, o) => s + o.outstandingVerified, 0)),
      pendingOrders: views.filter(o => o.status === 'pending').length,
      openOrders: open.length, closedOrders: views.length - open.length,
      awaiting: r2(live.filter(p => UNVERIFIED.includes(p.status) && p.mode !== 'cash').reduce((s, p) => s + p.amount, 0)),
      newOrders: orders.filter(o => o.status !== 'rejected' && (month === 'all' || String(o.created || '').startsWith(month))).length,
      newPayments: inMonth.length,
      newOrdersValue: r2(orders.filter(o => o.status !== 'rejected' && (month === 'all' || String(o.created || '').startsWith(month))).reduce((a, o) => a + (o.total || 0), 0)),
      newPaymentsValue: r2(inMonth.reduce((a, p) => a + p.amount, 0)),
      teamViewRequests: (await db.all('requests')).filter(r => r.kind === 'team_view' && r.status === 'pending').map(r => ({ id: r.id, by: r.by, note: r.comment || '' })),
      byPerson: (() => { const per = {}, get = (id, nm) => per[id || nm || '?'] || (per[id || nm || '?'] = { name: nm || 'Unknown', orders: 0, payments: 0, value: 0 }); for (const o of orders) if (o.status !== 'rejected' && (month === 'all' || String(o.created || '').startsWith(month))) get(o.createdById, o.createdBy).orders++; for (const p of inMonth) { const x = get(p.createdBy, p.createdByName); x.payments++; x.value = r2(x.value + p.amount); } return Object.values(per).sort((a, b) => b.value - a.value || b.orders - a.orders); })(),
      received: r2(cnt.reduce((s, p) => s + p.amount, 0)),
      receivedCash: r2(cnt.filter(p => p.mode === 'cash').reduce((s, p) => s + p.amount, 0)),
      receivedOnline: r2(cnt.filter(p => p.mode !== 'cash').reduce((s, p) => s + p.amount, 0)),
      byStatus: { verified: sum(p => VERIFIED.includes(p.status)), awaiting: sum(p => UNVERIFIED.includes(p.status)), flagged: sum(p => p.status === 'flagged') },
      flaggedCount: live.filter(p => p.status === 'flagged').length,
      ownerPending: live.filter(p => p.approval === 'pending_owner' || p.status === 'cash_pending').length,
      adjustRequests: (await db.all('requests')).filter(r => r.status === 'pending' && r.kind !== 'team_view').length,
      deleteRequests: (await db.all('payments')).filter(p => p.deleteRequest && p.deleteRequest.status === 'pending' && p.status !== 'rejected').length,
      validatedTotal: sums(cnt).validated, manualTotal: sums(cnt).manual, notValidatedTotal: sums(cnt).unverified,
      cashPendingCount: live.filter(p => p.status === 'cash_pending').length,
      cashPendingAmount: r2(live.filter(p => p.status === 'cash_pending').reduce((s, p) => s + p.amount, 0)),
      dues: (() => { const today = todayIST(), wk = new Date(Date.parse(today + 'T00:00:00Z') + 7 * 86400000).toISOString().slice(0, 10); const out = []; for (const v of open) { const raw = orders.find(x => x.code === v.code); const d = raw && dueInfo(raw, v.collected, v.outstanding); if (!d) continue; const tm = new Date(Date.parse(today + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10); const bucket = d.date < today ? 'overdue' : d.date === today ? 'today' : d.date === tm ? 'tomorrow' : d.date <= wk ? 'week' : ''; if (bucket) out.push({ code: v.code, customer: v.customer, phone: v.phone || '', date: d.date, amount: d.amount, bucket }); } return out.sort((a, b) => a.date.localeCompare(b.date)); })(),
      top: open.filter(o => o.outstanding > 0).sort((x, y) => y.outstanding - x.outstanding).slice(0, 8),
    });
  }

  // ----- bank statement matching
  if (a === 'statement' && m === 'POST') {
    const stT0 = Date.now();
    const me = await authed(req, url, 'manager');
    const body = await readBody(req);
    const rows = (Array.isArray(body.rows) ? body.rows : []).map(r => ({ date: String(r.date || '').slice(0, 10), time: /^\d{1,2}:\d{2}$/.test(String(r.time || '')) ? String(r.time).padStart(5, '0') : '', amount: r2(r.amount), ref: String(r.ref || '').slice(0, 120), desc: String(r.desc || '').slice(0, 200) })).filter(r => /^\d{4}-\d{2}-\d{2}$/.test(r.date) && r.amount > 0);
    if (!rows.length) throw new HttpErr(400, 'No credits found in that statement');
    // Whose account is this? The owner lists the business accounts in Settings; each statement must be for one of them.
    const stSettings = await getSettings(); let acct = null, acctProof = '';
    if (stSettings.accounts.length) {
      acct = stSettings.accounts.find(x => x.id === body.accountId) || (stSettings.accounts.length === 1 ? stSettings.accounts[0] : null);
      if (!acct) throw new HttpErr(400, 'Choose which business account this statement is for', { needAccount: true });
      const head = String(body.headText || '').slice(0, 6000), low = head.toLowerCase();
      const shows = [...head.matchAll(/(?:a\/c|acct|account)[^\n\d]{0,30}((?:[\dXx*•\-\s]){6,24})/gi)].map(m => m[1].replace(/\D/g, '')).filter(d => d.length >= 4);
      const endsRight = new RegExp('(?:^|\\D)[\\dXx*•]{0,20}' + acct.last4 + '(?!\\d)').test(head);
      const words = t => String(t || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3);
      const nameShown = words(acct.name).length > 0 && words(acct.name).every(w => low.includes(w));
      const bankShown = words(acct.bank).length > 0 && words(acct.bank).every(w => low.includes(w));
      if (shows.length && !shows.some(d => d.endsWith(acct.last4)) && !endsRight) throw new HttpErr(409, `This statement shows a different account (ending ${shows[0].slice(-4)}), not ${acct.name} ending ${acct.last4}. It may be a personal or another account. Nothing was marked validated.`, { wrongAccount: true });
      const missing = [!endsRight && 'last 4 digits', !nameShown && 'account name', !bankShown && 'bank name'].filter(Boolean);
      if (!missing.length) acctProof = 'last 4 digits, account name and bank all shown on the statement';
      else if (body.confirmed === true) acctProof = 'confirmed by ' + me.name + ' (the file does not show: ' + missing.join(', ') + ')';
      else throw new HttpErr(409, `The statement does not show the ${missing.join(', ')} of ${acct.name} ending ${acct.last4}. If you are sure it is that account, tick the box to confirm.`, { needConfirm: true, missing });
    }
    if (rows.length > 5000) throw new HttpErr(400, 'Statement is too large. Upload one month at a time.');
    const dates = rows.map(r => r.date).sort();
    const from = dates[0], to = dates[dates.length - 1];
    const day = d => Math.floor(Date.parse(d.slice(0, 10) + 'T00:00:00Z') / 86400000);
    const pays = (await db.all('payments')).filter(p => p.mode !== 'cash' && p.mode !== 'card' && p.status === 'client_reported');
    const used = new Set();
    const allOrders = await db.all('orders');
    const matched = [], flagged = [];
    // A payment is validated only when the bank credit agrees on ALL of: amount, transaction/reference number, date (within a day) and, when both show a time, the time (within 30 minutes).
    const inRange = p => p.date.slice(0, 10) >= from && p.date.slice(0, 10) <= to;
    const mins = t => { const m = /^(\d{1,2}):(\d{2})/.exec(t || ''); return m ? +m[1] * 60 + +m[2] : null; };
    const payTime = p => (p.date.length > 10 ? p.date.slice(11, 16) : '');
    const refHit = (r, p) => [p.txnId, p.refNo].some(x => x && (r.ref + ' ' + r.desc).toLowerCase().includes(String(x).toLowerCase()));
    const dateOk = (r, p) => Math.abs(day(r.date) - day(p.date)) <= 1;
    const timeOk = (r, p) => { const a = mins(r.time), c = mins(payTime(p)); return a === null || c === null || Math.abs(a - c) <= 30; };
    const sorted = [...pays].filter(inRange);
    for (const p of sorted) {
      const i = rows.findIndex((r, k) => !used.has(k) && Math.abs(r.amount - p.amount) < 0.005 && refHit(r, p) && dateOk(r, p) && timeOk(r, p));
      if (i >= 0) { used.add(i); p._m = { i, how: 'amount, reference number, date' + (mins(rows[i].time) !== null && mins(payTime(p)) !== null ? ' and time' : '') }; }
    }
    for (const p of sorted) {
      if (p._m) {
        await db.update('payments', p.id, { ...(acct ? { accountId: acct.id } : {}), status: 'verified', reason: '', verifyMethod: 'statement', stmtUnableAt: '', stmtMatchMs: Date.now() - stT0, verifiedBy: me.name, verifiedAt: new Date().toISOString(), accountProof: acctProof, verifyNote: 'Matched on ' + p._m.how + ' with statement credit dated ' + rows[p._m.i].date + '. ' + matchChecks(p, rows[p._m.i]) });
        await audit(me, 'payment_verified_statement', 'payment', p.id, `${p.orderCode} ${p.amount} matched on ${p._m.how}`);
        matched.push({ id: p.id, orderCode: p.orderCode, amount: p.amount, how: p._m.how });
        await runConnectors('verified', { ...p, status: 'verified' }, allOrders.find(o => o.code === p.orderCode) || { code: p.orderCode }, me);
        await approveOnValidation(me, p.orderCode);
        await autoClose(me, p.orderCode);
      } else if (p.status === 'client_reported') {
        const sameId = p.txnId ? rows.find(r => refHit(r, p)) : null;
        const sameAmt = rows.find(r => Math.abs(r.amount - p.amount) < 0.005);
        const why = sameId && Math.abs(sameId.amount - p.amount) >= 0.005 ? `the bank credit with this transaction ID is ${inr(sameId.amount)}, not ${inr(p.amount)}`
          : sameId && !dateOk(sameId, p) ? `the transaction ID and amount match, but the bank date (${sameId.date}) differs from the payment date (${p.date.slice(0, 10)}) by more than a day`
          : sameId && !timeOk(sameId, p) ? `the transaction ID, amount and date match, but the time differs (bank ${sameId.time}, payment ${payTime(p)})`
          : sameAmt && p.txnId ? 'a credit of the same amount exists but its transaction or reference number does not match'
          : sameAmt ? 'a credit of the same amount exists but there is no transaction ID to match it with'
          : 'no credit of this amount in the statement';
        await db.update('payments', p.id, { stmtUnableAt: new Date().toISOString(), stmtReason: why });
        await audit(me, 'payment_unable_to_validate', 'payment', p.id, `${p.orderCode} ${p.amount} not found in statement ${from} to ${to}`);
        flagged.push({ id: p.id, orderCode: p.orderCode, amount: p.amount, reason: why });
      }
    }
    const unmatchedCredits = rows.filter((r, i) => !used.has(i));
    await audit(me, 'statement_checked', 'statement', from + ' to ' + to, `${rows.length} credits, ${matched.length} matched, ${flagged.length} flagged, ${unmatchedCredits.length} credits without a payment record`);
    return send(res, 200, { range: { from, to }, credits: rows.length, matched, flagged, untouched: pays.length - sorted.length, unmatchedCredits: unmatchedCredits.slice(0, 200) });
  }


  // ----- builder view: every business's feedback and usage in one place (only the person who built the app)
  if (a === 'builder' && b === 'exclude' && m === 'POST') {
    const me = await authed(req, url, 'owner');
    if (!(await isBuilder(me))) throw new HttpErr(403, 'Only the builder can do this');
    const body = await readBody(req), org = String(body.org || '');
    if (!org || org === 'main') throw new HttpErr(400, 'Pick another business');
    const row = (await db.allGlobal('settings')).find(st => st.id === 'main_' + org);
    if (!row) throw new HttpErr(404, 'Business not found');
    db.setOrg(org); await saveSettings({ excludedFromBuilder: !!body.exclude }); db.setOrg(me.orgId);
    return send(res, 200, { ok: true });
  }
  if (a === 'builder' && b === 'subscription' && m === 'POST') {
    const me = await authed(req, url, 'owner');
    if (!(await isBuilder(me))) throw new HttpErr(403, 'Only the builder can do this');
    const body = await readBody(req), org = String(body.org || '');
    if (!org || org === 'main' || org === DEMO_ORG) throw new HttpErr(400, 'Pick another business');
    const row = (await db.allGlobal('settings')).find(st => st.id === 'main_' + org);
    if (!row) throw new HttpErr(404, 'Business not found');
    db.setOrg(org);
    const rq = row.subRequest || {};
    const plan = PLANS[body.plan] ? body.plan : (rq.plan || 'basic'), term = body.term === 'year' ? 'year' : body.term === 'month' ? 'month' : (rq.term || 'month');
    await db.update('settings', 'main', { subscription: body.active === false ? { active: false } : { active: true, plan, term, since: new Date().toISOString() } });
    db.setOrg(me.orgId);
    await audit(me, body.active === false ? 'subscription_off' : 'subscription_on', 'billing', org, '');
    return send(res, 200, { ok: true });
  }
  if (a === 'builder' && !b && m === 'GET') {
    const me = await authed(req, url, 'owner');
    if (!(await isBuilder(me))) throw new HttpErr(403, 'Only the builder can see this');
    const [users0, orders0, pays0, reqs0, sets0] = await Promise.all(['users', 'orders', 'payments', 'requests', 'settings'].map(t => db.allGlobal(t)));
    const orgOf = r => r.orgId || 'main';
    { // record what was done about each note (api/_lib/fixes.js), once
      const FIXES = require('./_lib/fixes'), keep = db.curOrg();
      for (const r of reqs0) {
        if (r.kind !== 'idea' || r.fixNote) continue;
        const f = FIXES.find(x => x.match.test(r.text || ''));
        if (!f) continue;
        const patch = { status: 'resolved', fixNote: f.note, fixCommits: f.commits, fixedAt: new Date(f.at).toISOString() };
        try { db.setOrg(orgOf(r)); await db.update('requests', r.id, patch); Object.assign(r, patch); } catch (e) { /* leave it; try again next time */ }
      }
      db.setOrg(keep);
    }
    const isTestName = st => /\btest\b/i.test(((st.business && st.business.name) || st.businessName || ''));
    const hiddenSets = sets0.filter(st => !st.demoOrg && st.id !== 'main' && (st.excludedFromBuilder === true || (st.excludedFromBuilder !== false && isTestName(st))));
    const hiddenList = hiddenSets.map(st => ({ org: String(st.id).replace(/^main_/, ''), name: (st.business && st.business.name) || st.businessName || '(no name)' }));
    const demoOrgs = new Set([...sets0.filter(st => st.demoOrg).map(st => String(st.id).replace(/^main_/, '')), ...hiddenList.map(h => h.org)]);
    const skipDemo = rows => rows.filter(r => !demoOrgs.has(orgOf(r)));
    const users = skipDemo(users0), orders = skipDemo(orders0), pays = skipDemo(pays0), reqs = skipDemo(reqs0), sets = sets0.filter(st => !st.demoOrg && !demoOrgs.has(st.id === 'main' ? 'main' : String(st.id).replace(/^main_/, '')));
    const nameOf = {}; for (const st of sets) { const o = st.id === 'main' ? 'main' : String(st.id).replace(/^main_/, ''); nameOf[o] = (st.business && st.business.name) || st.businessName || ''; }
    const orgs = [...new Set([...users.map(orgOf), ...sets.map(st => st.id === 'main' ? 'main' : String(st.id).replace(/^main_/, ''))])];
    const median = a => { const x = a.filter(n => n > 0).sort((p, q) => p - q); return x.length ? x[Math.floor(x.length / 2)] : 0; };
    const businesses = orgs.map(o => {
      const st = sets.find(x => (x.id === 'main' ? 'main' : String(x.id).replace(/^main_/, '')) === o) || {}, b = st.business || {};
      const us = users.filter(u => orgOf(u) === o), ps = pays.filter(p => orgOf(p) === o);
      const last = [...ps.map(p => p.created), ...us.map(u => u.created)].filter(Boolean).sort().pop() || '';
      const sub = o === 'main' || o === DEMO_ORG ? null : { active: !!(st.subscription && st.subscription.active), plan: (st.subscription && st.subscription.plan) || '', request: st.subRequest || null, trialStart: st.trialStart || '' };
      return { org: o, sub, name: nameOf[o] || '(no name)', kind: b.kind || '', industry: b.industry || '', team: us.length, orders: orders.filter(x => orgOf(x) === o).length, payments: ps.length, signedUp: (us.find(u => u.role === 'owner') || us[0] || {}).created || '', lastActive: last, feedback: reqs.filter(r => r.kind === 'idea' && orgOf(r) === o).length, ...(() => {
        const sh = ps.filter(p => p.status !== 'rejected' && p.mode !== 'cash'), rd = sh.filter(p => p.imageId), ed = rd.reduce((n, p) => n + (p.edited || []).length, 0), av = sh.filter(p => p.verifyMethod === 'statement' && p.status === 'verified').length;
        const acc = rd.length ? Math.round((1 - ed / (rd.length * 6)) * 1000) / 10 : null, auto = sh.length ? Math.round(av * 1000 / sh.length) / 10 : null;
        const level = sh.length < 5 || acc === null ? 'none' : acc >= 90 && auto >= 70 ? 'good' : acc >= 75 && auto >= 40 ? 'ok' : 'low';
        return { accuracy: acc, autoPct: auto, shots: sh.length, level };
      })() };
    });
    const real = pays.filter(p => p.imageId && p.mode !== 'cash'), timed = real.filter(p => p.readMs > 0);
    const judged = pays.filter(p => p.mode !== 'cash' && (p.verifyMethod === 'statement' || p.stmtUnableAt));
    const pct = (n, d) => d ? Math.round(n * 1000 / d) / 10 : null;
    const live = pays.filter(p => p.status !== 'rejected'), shot = live.filter(p => p.mode !== 'cash'), autoV = shot.filter(p => p.verifyMethod === 'statement' && p.status === 'verified');
    const usedOrgs = orgs.filter(o => orders.some(x => orgOf(x) === o) && live.some(p => orgOf(p) === o));
    const vh = autoV.filter(p => p.stmtMatchMs >= 0).map(p => p.stmtMatchMs / 1000);
    const editN = real.reduce((n, p) => n + (p.edited || []).length, 0);
    const score = {
      onboarded: orgs.length, used: usedOrgs.length, payments: live.length, screenshotPayments: shot.length, autoValidated: autoV.length,
      autoPct: shot.length ? Math.round(autoV.length * 1000 / shot.length) / 10 : null,
      fieldAccuracyPct: real.length ? Math.round((1 - editN / (real.length * 6)) * 1000) / 10 : null,
      fullyCorrectPct: real.length ? Math.round(real.filter(p => !(p.edited || []).length).length * 1000 / real.length) / 10 : null,
      medianValidateSec: vh.length ? Math.round(median(vh.map(h => h + 0.0001)) * 10) / 10 : null, validateN: vh.length,
    };
    const metrics = {
      score, screenshots: real.length, timed: timed.length, medianReadSec: Math.round(median(timed.map(p => p.readMs)) / 100) / 10,
      readsConfident: real.filter(p => p.ocr === 'high').length, readsLow: real.filter(p => p.ocr === 'low').length,
      editedPct: pct(real.filter(p => (p.edited || []).length).length, real.length), amountConfirmPct: pct(real.filter(p => p.amtConfirm).length, real.length),
      fieldEdits: ['amount', 'date', 'txnId', 'refNo', 'payer', 'payee'].map(f => ({ field: f, n: real.filter(p => (p.edited || []).includes(f)).length })),
      statementChecked: judged.length, statementMatched: judged.filter(p => p.verifyMethod === 'statement').length, statementMatchPct: pct(judged.filter(p => p.verifyMethod === 'statement').length, judged.length),
    };
    const fb = reqs.filter(r => r.kind === 'idea').reverse().map(r => ({ id: r.id, business: nameOf[orgOf(r)] || '(no name)', by: r.by, role: r.byRole || '', type: r.type, label: r.label || '', rating: r.rating || '', flowImageId: r.flowImageId || '', text: r.text, manualSteps: r.manualSteps || '', imageIds: r.imageIds || [], reply: r.reply || '', aiSummary: r.aiSummary || '', aiAt: r.aiAt || '', fixNote: r.fixNote || '', fixedAt: r.fixedAt || '', created: r.created, status: r.status }));
    return send(res, 200, { businesses, hidden: hiddenList, metrics, feedback: fb, ups: fb.filter(f => f.rating === 'up').length, downs: fb.filter(f => f.rating === 'down').length });
  }

  // ----- audit log
  if (a === 'audit' && m === 'GET') {
    await authed(req, url, 'manager');
    const lim = Math.min(500, Number(url.searchParams.get('limit')) || 100);
    return send(res, 200, { audit: (await db.all('audit')).reverse().slice(0, lim) });
  }

  throw new HttpErr(404, 'Not found');
}

module.exports = (req, res) => db.run(async () => {
  try { await route(req, res); }
  catch (e) {
    if (e instanceof HttpErr) return send(res, e.code, { error: e.message, ...(e.extra || {}) });
    console.error(e);
    return send(res, 500, { error: 'Something went wrong. Please try again.' });
  }
});
module.exports.route = route;
