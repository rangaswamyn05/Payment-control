'use strict';
// Reads the text of a UPI / bank payment screenshot (as returned by an OCR service)
// and pulls out the fields. Layouts differ a lot between apps, so every field is
// optional and the person always confirms the values before saving.

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = n => String(n).padStart(2, '0');
const toNum = s => Number(String(s).replace(/,/g, ''));
const MON = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const TIME = '(?:[\\s,]*(?:at\\s*)?(\\d{1,2})[:.](\\d{2})(?::\\d{2})?\\s*([ap])\\.?m\\.?)?';
const TIME24 = '(?:[\\s,]*(?:at\\s*)?(\\d{1,2}):(\\d{2})(?::\\d{2})?)?';

function mk(y, mo, d, h, mi, ap) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  let time = null;
  if (h != null && h !== '') {
    let hh = Number(h);
    if (ap) { ap = ap.toLowerCase(); if (ap === 'p' && hh < 12) hh += 12; if (ap === 'a' && hh === 12) hh = 0; }
    if (hh > 23 || Number(mi) > 59) return { date: `${y}-${pad(mo)}-${pad(d)}`, time: null };
    time = `${pad(hh)}:${pad(mi)}`;
  }
  return { date: `${y}-${pad(mo)}-${pad(d)}`, time };
}

function parseDate(text) {
  let m;
  // 22 Nov, 12:13 PM   (no year on the screen: this year, or last year if that would be in the future)
  m = new RegExp('(?:^|[^\\d])(\\d{1,2})(?:st|nd|rd|th)?[\\s\\-]+' + MON + '[a-z]*\\s*,\\s*(\\d{1,2})[:.](\\d{2})\\s*([ap])\\.?m\\b', 'i').exec(text);
  if (m) {
    const now = new Date(); let y = now.getFullYear();
    const r0 = mk(y, MONTHS[m[2].slice(0, 3).toLowerCase()], +m[1], m[3], m[4], m[5]);
    if (r0 && new Date(r0.date + 'T00:00:00') - now > 2 * 86400000) return mk(y - 1, MONTHS[m[2].slice(0, 3).toLowerCase()], +m[1], m[3], m[4], m[5]);
    return r0;
  }
  // Paid at 5:35PM, 23 Nov '26 IST   (time first, two-digit year after an apostrophe)
  m = new RegExp('(\\d{1,2})[:.](\\d{2})\\s*([ap])\\.?m\\.?[\\s,]+(?:on\\s+)?(\\d{1,2})(?:st|nd|rd|th)?[\\s\\-\\/,]+' + MON + '[a-z]*[\\s\\-\\/,]*[\'\u2018\u2019]\\s?(\\d{2})(?!\\d)', 'i').exec(text);
  if (m) return mk(2000 + +m[6], MONTHS[m[5].slice(0, 3).toLowerCase()], +m[4], m[1], m[2], m[3]);
  m = new RegExp('(\\d{1,2})(?:st|nd|rd|th)?[\\s\\-\\/,]+' + MON + '[a-z]*[\\s\\-\\/,]*[\'\u2018\u2019]\\s?(\\d{2})(?!\\d)' + TIME, 'i').exec(text);
  if (m) return mk(2000 + +m[3], MONTHS[m[2].slice(0, 3).toLowerCase()], +m[1], m[4], m[5], m[6]);
  // 09:33 am on 21 Nov 2026   (time first)
  m = new RegExp('(\\d{1,2})[:.](\\d{2})\\s*([ap])\\.?m\\.?[\\s,]+(?:on\\s+)?(\\d{1,2})(?:st|nd|rd|th)?[\\s\\-\\/,]+' + MON + '[a-z]*[\\s\\-\\/,]+(\\d{4})', 'i').exec(text);
  if (m) return mk(+m[6], MONTHS[m[5].slice(0, 3).toLowerCase()], +m[4], m[1], m[2], m[3]);
  // 25 November 2026, 2:11 pm   /  24 Nov 2026 at 10:03 PM
  m = new RegExp('(\\d{1,2})(?:st|nd|rd|th)?[\\s\\-\\/,]+' + MON + '[a-z]*[\\s\\-\\/,]+(\\d{4})' + TIME, 'i').exec(text);
  if (m) return mk(+m[3], MONTHS[m[2].slice(0, 3).toLowerCase()], +m[1], m[4], m[5], m[6]);
  // 25 Nov 2026, 14:11
  m = new RegExp('(\\d{1,2})(?:st|nd|rd|th)?[\\s\\-\\/,]+' + MON + '[a-z]*[\\s\\-\\/,]+(\\d{4})' + TIME24, 'i').exec(text);
  if (m) return mk(+m[3], MONTHS[m[2].slice(0, 3).toLowerCase()], +m[1], m[4], m[5]);
  // Nov 24, 2026, 10:03 PM
  m = new RegExp(MON + '[a-z]*\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})' + TIME, 'i').exec(text);
  if (m) return mk(+m[3], MONTHS[m[1].slice(0, 3).toLowerCase()], +m[2], m[4], m[5], m[6]);
  // 24/11/2026 10:03 PM   (day first, as used in India)
  m = new RegExp('(\\d{1,2})[\\/\\-.](\\d{1,2})[\\/\\-.](\\d{4})' + TIME, 'i').exec(text);
  if (m) return mk(+m[3], +m[2], +m[1], m[4], m[5], m[6]);
  m = new RegExp('(\\d{1,2})[\\/\\-.](\\d{1,2})[\\/\\-.](\\d{4})' + TIME24, 'i').exec(text);
  if (m) return mk(+m[3], +m[2], +m[1], m[4], m[5]);
  // 2026-11-24 22:03
  m = /(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(text);
  if (m) return mk(+m[1], +m[2], +m[3], m[4], m[5]);
  return null;
}

function findAmounts(text) {
  const out = [];
  const re = /(?:₹|\u20B9|Rs\.?|INR)\s*([0-9][0-9,]*(?:\.\d{1,2})?)/gi;
  let m;
  while ((m = re.exec(text))) { const n = toNum(m[1]); if (n > 0) out.push(n); }
  if (out.length) return out;
  out.unsure = true; // no rupee sign found: the number may carry a misread sign (₹5,000 read as 25,000)
  { const pm = /\bPaid\s+([0-9][0-9,]*(?:\.\d{1,2})?)(?![0-9,.])(?![ \t]*(?:to|at|via|on)\b)/i.exec(text); if (pm && toNum(pm[1]) > 0) { out.push(toNum(pm[1])); return out; } }
  // OCR sometimes drops the rupee sign: use a line that is only a number
  for (const l of text.split(/\n/)) {
    const mm = /^\s*\+?\s*([0-9][0-9,]*(?:\.\d{1,2})?)\s*[&@©®✓✔●○◎]*\s*$/.exec(l); // a trailing badge (a tick read as &) is allowed
    if (mm && mm[1].replace(/[,.]/g, '').length <= 9) { const n = toNum(mm[1]); if (n > 0) out.push(n); }
  }
  if (out.length) return out;
  // the rupee sign is often read as a stray symbol or letter (% ¥ € Z = ?): accept that in front of a lone amount
  for (const l of text.split(/\n/)) {
    const mm = /^\s*[+\-]?\s*(?:[^\w\s.,]|[zZ])\s*([0-9][0-9,]*(?:\.\d{1,2})?)\s*[^\w\s]*\s*$/.exec(l);
    if (mm && mm[1].replace(/[,.]/g, '').length <= 9) { const n = toNum(mm[1]); if (n > 0) out.push(n); }
  }
  if (out.length) return out;
  // the misread sign and the amount sit on a line with other words ("%2,000 Split Expense")
  for (const l of text.split(/\n/)) {
    const mm = /(?:^|\s)[%¥€]\s?([0-9][0-9,]*(?:\.\d{1,2})?)(?=\s|$)/.exec(l);
    if (mm && mm[1].replace(/[,.]/g, '').length <= 9) { const n = toNum(mm[1]); if (n > 0) out.push(n); }
  }
  return out;
}

const STOP = /^(completed|success|successful|failed|pending|powered|unified|bank|paid|sent|credited|debited|status|date|remarks|transaction|reply|advance|to|from|upi|details|reference|ref|payment)\b/i;

function lineAfter(lines, re) {
  for (let i = 0; i < lines.length; i++) {
    if (!re.test(lines[i])) continue;
    const same = lines[i].replace(re, '').replace(/^[\s:\-]+/, '').trim();
    const out = [];
    if (same && /^[A-Za-z][A-Za-z .'&\-]{2,}$/.test(same)) out.push(same);
    for (let j = i + 1; j < lines.length && out.length < 3; j++) {
      const l = lines[j].trim().replace(/[\s_%₹=]*[0-9][0-9,]*(?:\.\d{1,2})?\s*$/, '').replace(/[_\s]+$/, '');
      if (!l) continue;
      if (/^[A-Za-z][A-Za-z .'&\-]{2,}$/.test(l) && !STOP.test(l) && !/\bbank\b/i.test(l)) out.push(l); else break;
    }
    const s = out.join(' ').trim();
    if (s) return s;
  }
  return null;
}

function cleanSender(l) {
  return l.replace(/\s*\([^)]*\)\s*$/, '').replace(/\s+with\s+.*$/i, '').replace(/[•·.*x]{2,}\s*\d*\s*$/i, '').replace(/\s+\d{2,}$/, '').trim();
}

function parseUpi(raw) {
  const text = String(raw || '').replace(/\r/g, '').replace(/[\u200e\u200f]/g, '');
  const flat = text.replace(/\n+/g, ' ').replace(/\s+/g, ' ');
  const lines = text.split('\n').map(s => s.trim()).filter(Boolean);
  const out = { amount: null, date: null, time: null, txnId: null, payer: null, payee: null, payeeVpa: null, direction: null, mode: 'upi', status: null, note: null };

  const amts = findAmounts(text);
  if (amts.length) out.amount = amts[0];
  if (amts.length && amts.unsure) { out.amountUnsure = true; const st = String(out.amount); if (st.length > 1 && st[0] === '2' && Number(st.slice(1)) > 0) out.altAmount = Number(st.slice(1)); }
  out.candidates = [...new Set(amts)].slice(0, 5);
  { const pm = /(?:^|[^\d])(?:\+?91[\s-]?)?([6-9]\d{4}[\s-]?\d{5})(?!\d)/.exec(text.replace(/\S*@\S*/g, ' ').replace(/XXXX\d+/gi, '')); if (pm) out.phone = pm[1].replace(/\D/g, ''); }

  // Remark / comment the payer typed, and an order ID written in it ("Order DEMO-1001", "Advance for ORD-45")
  {
    for (let i = 0; i < lines.length && !out.note; i++) {
      const m = /^(?:payment\s+)?(remarks?|note|message|comment|description|narration)\s*[:\-]?\s*(.*)$/i.exec(lines[i]);
      if (m) { const v = (m[2] || lines[i + 1] || '').trim(); if (v && !/^(remarks?|note|message|comment)$/i.test(v)) out.note = v.slice(0, 120); }
    }
    const pool = (out.note ? out.note + '\n' : '') + text;
    const om = /\border\s*(?:id|no\.?|number|#)?\s*[:#\-]?\s*([A-Za-z]{0,6}-?\d{2,10}(?:-\d{1,6})?)/i.exec(pool) || (out.note ? /(?:^|[\s#])([A-Za-z]{2,6}-\d{2,10})(?=$|[\s.,])/.exec(out.note) : null);
    if (om) out.orderHint = om[1].toUpperCase();
  }

  const d = parseDate(flat);
  if (d) { out.date = d.date; out.time = d.time; }

  // Transaction / reference id (needs a digit so words such as "Completed" are not taken)
  const idRes = [
    /\bUPI\s*(?:Transaction|Txn)\s*(?:ID|No\.?)\s*[:\-]?\s*(\d{10,16})(?!\d)/i,
    /(?:UPI\s*)?(?:Transaction|Txn|Trans\.?|\bTr\.?)\s*(?:ID|No\.?|Ref(?:erence)?(?:\s*(?:No\.?|ID))?)\s*[:\-]?\s*([A-Za-z0-9]{8,25})/i,
    /\bUTR\s*(?:No\.?|Number)?\s*[:\-]?\s*([A-Za-z0-9]{8,25})/i,
    /UPI\s*Ref(?:erence)?(?:\s*(?:No\.?|ID|Number))?\s*[:\-]?\s*([A-Za-z0-9]{8,25})/i,
    /\bRef(?:erence)?[.,]?\s*(?:No\.?|ID|Number)\s*[:\-]?\s*([A-Za-z0-9]{8,25})/i,
    /\b(?:RRN|Order\s*ID|Receipt\s*(?:No\.?|ID)|Payment\s*(?:ID|Ref(?:erence)?)|Bank\s*Ref(?:erence)?(?:\s*(?:No\.?|ID))?|Txn\s*Ref(?:erence)?(?:\s*No\.?)?|Transfer\s*(?:ID|Ref(?:erence)?))\s*[:\-]?\s*([A-Za-z0-9]{8,25})/i,
  ];
  { const sp = /\bRef(?:erence)?[.,]?\s*(?:No\.?|ID|Number)\s*[:\-]?\s*(\d{3,6}(?:\s\d{3,6}){1,4})(?!\d)/i.exec(flat); if (sp && sp[1].replace(/\s/g, '').length >= 10) out.txnId = sp[1].replace(/\s/g, ''); }
  for (const re of idRes) {
    if (out.txnId) break;
    const g = new RegExp(re.source, 'gi'); let m;
    while ((m = g.exec(flat))) { if (/\d/.test(m[1])) { out.txnId = m[1]; break; } }
    if (out.txnId) break;
  }

  // No label found (some apps print the number with no caption): a PhonePe-style T-number, or a lone 12-digit UPI reference (spaces between groups are fine)
  if (!out.txnId) { const t = /(?<![A-Za-z0-9])T\d{18,24}(?!\d)/.exec(flat); if (t) out.txnId = t[0]; }
  if (!out.txnId) {
    const amtD = out.amount ? String(out.amount).replace(/\D/g, '') : '-';
    const okId = d => !/^20\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])/.test(d) && d.replace(/^0+/, '') !== amtD && !/^[6-9]\d{9}$/.test(d) && !/^91[6-9]\d{9}$/.test(d);
    const runs = [...flat.matchAll(/(?<![\dA-Za-z])(\d{10,22}|\d{4} \d{4} \d{4})(?!\d)/g)].map(m => m[1].replace(/\s/g, '')).filter(okId);
    const pick = runs.find(d => d.length === 12) || runs.find(d => d.length >= 10 && d.length <= 22);
    if (pick) out.txnId = pick;
  }

  // Reference number, read on its own (UTR, RRN, UPI Ref, Ref No, Bank reference) so it is kept next to the transaction ID
  {
    const refRes = [
      /\b(?:UPI\s*)?(?:Ref(?:erence)?\.?\s*(?:No\.?|ID|Number)?|UTR(?:\s*(?:No\.?|Number))?|RRN|Bank\s*Ref(?:erence)?(?:\s*(?:No\.?|ID))?|Txn\s*Ref(?:erence)?(?:\s*No\.?)?|Transaction\s*Ref(?:erence)?(?:\s*(?:No\.?|ID))?)\s*[:\-]?\s*(\d{3,6}(?:\s\d{3,6}){1,4}|[A-Za-z0-9]{8,25})/gi,
    ];
    for (const re of refRes) { let m; while ((m = re.exec(flat))) { const v = m[1].replace(/\s/g, ''); if (/\d/.test(v) && v.length >= 8) { out.refNo = v; break; } } }
    if (!out.refNo) { const rr = /UPI\s*\/\s*[^\/]+?\s*\/\s*[A-Za-z]{3,8}\s*\/\s*(\d{8,})/i.exec(flat); if (rr) out.refNo = rr[1]; }
    if (out.refNo && !out.txnId) out.txnId = out.refNo;
  }

  // Bank remark line: UPI/NAME/BANK/123456789012/...
  const rem = /UPI\s*\/\s*([^\/]+?)\s*\/\s*([A-Za-z]{3,8})\s*\/\s*(\d{8,})/i.exec(flat.replace(/\bRemarks?\b\s*:?/gi, ' '));
  if (rem) { out.payer = rem[1].trim(); if (!out.txnId) out.txnId = rem[3]; }

  const vpa = /([A-Za-z0-9._\-]{3,}@[A-Za-z]{2,})/.exec(flat);
  if (vpa) out.payeeVpa = vpa[1];

  const payee = lineAfter(lines, /^(?:paid\s+to|sent\s+to|to)\b/i);
  if (payee) out.payee = payee;
  // a "Payment Successful" card: the receiver's name sits just above their masked UPI ID, with no "Paid to" label
  if (!out.payee && /payment\s+successful/i.test(flat)) {
    const vi = lines.findIndex(l => /@[A-Za-z]{2,}/.test(l));
    if (vi > 0) {
      const nm = [];
      for (let j = vi - 1; j >= 0 && nm.length < 3; j--) { if (/^[A-Za-z][A-Za-z .'&\-]{2,}$/.test(lines[j]) && !STOP.test(lines[j]) && !/successful|payment|november|\bat\b/i.test(lines[j])) nm.unshift(lines[j]); else break; }
      if (nm.length) { out.payee = nm.join(' '); out.paidCard = true; }
    }
  }

  // "Sent from NAME with BANK ••26" / "From NAME"
  for (let i = 0; i < lines.length && !out.payer; i++) {
    if (/^(?:sent\s+from|paid\s+by|from)\b/i.test(lines[i])) {
      const rest = lines[i].replace(/^(?:sent\s+from|paid\s+by|from)\b[\s:\-]*/i, '').trim();
      const cand = rest || lines[i + 1] || '';
      const c = cleanSender(cand);
      if (c && /^[A-Za-z][A-Za-z .'&\-]{2,}$/.test(c) && !STOP.test(c) && !/transaction|\bid\b/i.test(c)) out.payer = c;
    }
  }

  // Paytm card: the sender's name sits just above "HDFC Bank - 4189"
  if (!out.payer) {
    const bi = lines.findIndex(l => /\bbank\s*[-\u2013]\s*\d{4}\s*$/i.test(l));
    if (bi > 0 && /^[A-Za-z][A-Za-z .'&\-]{2,}$/.test(lines[bi - 1]) && !STOP.test(lines[bi - 1])) out.payer = lines[bi - 1];
  }

  if (/\bcredited\b|received\s+from|money\s+received/i.test(flat)) out.direction = 'credit';
  else if (/paid\s+to|sent\s+to|debited/i.test(flat) || out.paidCard) out.direction = 'debit';

  if (/\b(success(?:ful)?|completed|paid)\b/i.test(flat)) out.status = 'success';
  else if (/\b(failed|declined|pending)\b/i.test(flat)) out.status = (/\bfailed|declined\b/i.test(flat)) ? 'failed' : 'pending';

  if (/\b(neft|imps|rtgs)\b/i.test(flat) && !/\bupi\b/i.test(flat)) out.mode = 'transfer';

  let score = 0;
  if (out.amount) score += 2;
  if (out.date) score += 1;
  if (out.txnId) score += 1;
  if (out.payee || out.payer) score += 1;
  out.confidence = score >= 4 ? 'high' : score >= 3 ? 'medium' : 'low';
  return out;
}


// A quotation or Excel screenshot listing instalments: rows of a due date and an amount.
function parseSchedule(text) {
  const MONRE = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)';
  const strip = l => l
    .replace(/\d{4}-\d{2}-\d{2}/g, ' ')
    .replace(/\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{4}/g, ' ')
    .replace(new RegExp('\\d{1,2}(?:st|nd|rd|th)?[\\s\\-\\/,]+' + MONRE + '[a-z]*[\\s\\-\\/,]+\\d{4}', 'ig'), ' ')
    .replace(new RegExp(MONRE + '[a-z]*\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}', 'ig'), ' ');
  const amountIn = l => {
    let found = 0, m; const re = /(₹|₹|Rs\.?|INR)?\s*([0-9][0-9,]*(?:\.\d{1,2})?)/gi;
    while ((m = re.exec(strip(l)))) { const n = toNum(m[2]); if (n > 0 && (m[1] || n >= 100)) found = n; }
    return found;
  };
  const lines = String(text || '').split(/\n/).map(l => l.trim()).filter(Boolean);
  const rows = [];
  for (const l of lines) { const d = parseDate(l); const a = d ? amountIn(l) : 0; if (d && a) rows.push({ date: d.date, amount: a }); }
  if (rows.length) return rows;
  // columns read one after another: all the dates, then all the amounts
  const dates = lines.map(l => parseDate(l)).filter(Boolean).map(d => d.date);
  const amts = lines.filter(l => !parseDate(l)).map(l => amountIn(l)).filter(n => n > 0);
  return dates.length && dates.length === amts.length ? dates.map((date, i) => ({ date, amount: amts[i] })) : [];
}

// Reads the words of a sample invoice and returns how it is laid out, so ours can follow it.
function parseInvoiceStyle(text) {
  const lines = String(text || '').split(/\r?\n/).map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 200);
  const st = { title: '', billTo: '', invoiceNo: '', date: '', columns: [], footer: [], missing: [], taxInvoice: false };
  for (const l of lines.slice(0, 15)) { if (/^(tax invoice|proforma invoice|invoice|bill of supply|cash memo|cash bill|receipt)\b/i.test(l)) { st.title = l.replace(/[:\-–]+$/, '').slice(0, 40); break; } }
  st.taxInvoice = /tax invoice/i.test(text) || /\bgstin\b/i.test(text);
  for (const l of lines) { const m = /^(bill(?:ed)? to|sold to|customer(?: name)?|buyer|invoice to)\s*:?/i.exec(l); if (m) { st.billTo = m[1].slice(0, 30); break; } }
  { const m = /(invoice\s*(?:no|number|#)\.?|inv\.? no\.?)/i.exec(text); if (m) st.invoiceNo = m[1].slice(0, 30); }
  { const m = /^(invoice date|date of issue|dated|date)\b/im.exec(text); if (m) st.date = m[1].slice(0, 30); }
  const HEAD = /(description of goods|description|particulars|item|product|service|hsn\/sac|hsn|sac|quantity|qty|rate|price|unit price|taxable value|taxable|cgst|sgst|igst|gst|tax|discount|amount|total)/ig;
  let best = [];
  for (const l of lines) { const hits = [...l.matchAll(HEAD)].map(m => m[1]); if (hits.length >= 3 && hits.length > best.length && l.length < 140) best = hits; }
  st.columns = best.map(x => x.replace(/\b\w/g, c => c.toUpperCase())).filter((x, i, a) => a.indexOf(x) === i).slice(0, 8);
  { const m = /(?:invoice\s*(?:no|number|#)\.?|inv\.? no\.?)\s*[:\-]?\s*([A-Za-z0-9\/\-_.]*\d)/i.exec(text);
    if (m) { const tok = m[1], dm = /(\d+)$/.exec(tok); if (dm) st.numFormat = { prefix: tok.slice(0, tok.length - dm[1].length).slice(0, 20), width: dm[1].length, last: Number(dm[1]), example: tok.slice(0, 30) }; } }
  st.taxSplit = /\bcgst\b/i.test(text) && /\bsgst\b/i.test(text) ? 'cgst-sgst' : /\bigst\b/i.test(text) ? 'igst' : '';
  st.amountWords = /amount\s*(chargeable\s*)?\(?in words\)?|rupees\s.*only/i.test(text);
  st.paidLabel = (/\b(amount paid|paid|advance received|received)\b/i.exec(text) || [''])[0].slice(0, 30);
  st.balanceLabel = (/\b(balance due|balance|amount due|due)\b/i.exec(text) || [''])[0].slice(0, 30);
  st.headerLines = lines.slice(0, 8).filter(l => !/^(tax invoice|invoice|proforma invoice|original for recipient|duplicate)/i.test(l) && l.length <= 80).slice(0, 4);
  const has = re => re.test(text);
  if (has(/\b(hsn|sac)\b/i)) st.missing.push('HSN or SAC code');
  if (has(/\b(cgst|sgst|igst|utgst)\b/i)) st.missing.push('CGST and SGST (or IGST) split');
  if (has(/place of supply/i)) st.missing.push('Place of supply');
  if (has(/\bpan\b/i)) st.missing.push('PAN');
  if (has(/e-?mail/i)) st.missing.push('Customer email');
  if (has(/(bill(?:ed)? to|ship(?:ped)? to|buyer)[\s\S]{0,60}(address|road|street|nagar|pin)/i)) st.missing.push('Customer address');
  if (has(/due date|payment terms/i)) st.missing.push('Due date or payment terms');
  const FOOT = /(thank|terms|conditions|signature|authori[sz]ed|computer generated|bank|a\/c|account no|ifsc|declaration|subject to|jurisdiction|e\.? ?& ?o\.? ?e)/i;
  st.footer = lines.slice(-12).filter(l => FOOT.test(l) && l.length <= 140).slice(-4);
  return st;
}
module.exports = { parseUpi, parseDate, findAmounts, parseSchedule, parseInvoiceStyle };
