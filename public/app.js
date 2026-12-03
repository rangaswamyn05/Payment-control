'use strict';
/* Profitline: single-page app. No build step, no dependencies. */
const $app = document.getElementById('app');
const S = { tok: localStorage.getItem('pc_tok') || '', user: null, health: null, add: null, badge: 0 };
const RANK = { uploader: 1, manager: 2, owner: 3 };
const ICON = { shield: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 20h18"/><path d="M4 15l5-5 4 3 7-8"/><circle cx="20" cy="5" r="1.4" fill="#fff"/></svg>', back: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>', img: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#0B6E66" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="9" r="1.6"/><path d="M21 15l-5-5L5 21"/></svg>' };

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const inr = n => '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fdate(d) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(d || '');
  if (!m) return d || '';
  let s = `${+m[3]} ${MON[+m[2] - 1]} ${m[1]}`;
  if (m[4]) { let h = +m[4]; const ap = h >= 12 ? 'pm' : 'am'; h = h % 12 || 12; s += `, ${h}:${m[5]} ${ap}`; }
  return s;
}
const MODE = { upi: 'UPI', transfer: 'Bank transfer', cheque: 'Cheque', card: 'Card / Razorpay', cash: 'Cash' };
const STATUS = {
  client_reported: ['Validation pending', 'warn'], verified: ['Verified', 'good'], cash_pending: ['Cash: owner to approve', 'warn'],
  cash_confirmed: ['Cash approved', 'good'], flagged: ['Flagged', 'bad'], rejected: ['Rejected', ''],
};
const REASON = { possible_duplicate: 'Possible duplicate', overpayment: 'More than order total' };
function statusBadge(p) {
  const [t, c] = STATUS[p.status] || [p.status, ''];
  const extra = p.status === 'flagged' ? ': ' + (REASON[p.reason] || p.reason || '') : '';
  return `<span class="badge ${c}">${esc(t + extra)}</span>`;
}
function orderBadge(o) {
  if (o.status === 'pending') return '<span class="badge">Pending approval</span>';
  if (o.status === 'rejected') return '<span class="badge">Rejected</span>';
  if (o.status === 'closed') return '<span class="badge">Closed</span>';
  if (o.flaggedCount) return '<span class="badge bad">Flagged</span>';
  if (o.pendingCash) return '<span class="badge warn">Cash: owner to approve</span>';
  if (o.awaiting) return '<span class="badge warn">Validation pending</span>';
  if (o.outstandingVerified === 0) return '<span class="badge good">Ready to close</span>';
  return '<span class="badge">Open</span>';
}

// ---------- api / ui helpers ----------
async function api(method, path, body) {
  const r = await fetch('/api/' + path, { method, headers: { 'Content-Type': 'application/json', ...(S.tok ? { Authorization: 'Bearer ' + S.tok } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let j = {}; try { j = await r.json(); } catch (e) { /* not json */ }
  if (r.status === 401 && S.tok && path !== 'login') { logout(); S.loginMsg = 'Your session ended, so nothing was lost or saved. Please sign in again and repeat the last step.'; render(); throw new Error(j.error || 'Please sign in again'); }
  if (r.status === 402) S.billingAt = 0;
  if (!r.ok) { const e = new Error(j.error || 'Something went wrong'); e.data = j; e.status = r.status; throw e; }
  return j;
}
let toastT;
function toast(msg, bad) {
  document.querySelectorAll('.toast').forEach(t => t.remove());
  const t = document.createElement('div'); t.className = 'toast' + (bad ? ' bad' : ''); t.setAttribute('role', 'status'); t.textContent = msg; document.body.appendChild(t);
  clearTimeout(toastT); toastT = setTimeout(() => t.remove(), bad ? 6000 : 3500);
}
function modal(html) {
  const ov = document.createElement('div'); ov.className = 'ov'; ov.innerHTML = `<div class="modal" role="dialog" aria-modal="true">${html}</div>`;
  const close = () => { ov.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = e => { if (e.key === 'Escape') { close(); ov._resolve && ov._resolve(null); } };
  document.addEventListener('keydown', onKey);
  ov.addEventListener('click', e => { if (e.target === ov) { close(); ov._resolve && ov._resolve(null); } });
  document.body.appendChild(ov);
  return { ov, close };
}
function ask({ title, label, text, ok = 'Confirm', danger, required = true, minLen = 3 }) {
  return new Promise(resolve => {
    const { ov, close } = modal(`<h2>${esc(title)}</h2>${text ? `<p class="muted">${esc(text)}</p>` : ''}<div class="field"><label for="askv">${esc(label)}</label><textarea id="askv" class="in" rows="3"></textarea><div class="err" id="askerr" style="min-height:18px"></div></div><div style="display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap"><button class="btn" data-x="no">Cancel</button><button class="btn ${danger ? 'd' : 'p'}" data-x="yes">${esc(ok)}</button></div>`);
    ov._resolve = resolve;
    const ta = ov.querySelector('#askv'); ta.focus();
    ov.addEventListener('click', e => {
      const x = e.target.closest('[data-x]'); if (!x) return;
      if (x.dataset.x === 'no') { close(); return resolve(null); }
      const v = ta.value.trim();
      if (required && v.length < minLen) { ov.querySelector('#askerr').textContent = 'Please write a few words.'; return; }
      close(); resolve(v);
    });
  });
}
function confirmBox({ title, text, ok = 'Confirm', danger }) {
  return new Promise(resolve => {
    const { ov, close } = modal(`<h2>${esc(title)}</h2><p class="muted">${esc(text)}</p><div style="display:flex;gap:10px;justify-content:flex-end"><button class="btn" data-x="no">Cancel</button><button class="btn ${danger ? 'd' : 'p'}" data-x="yes">${esc(ok)}</button></div>`);
    ov._resolve = resolve;
    ov.addEventListener('click', e => { const x = e.target.closest('[data-x]'); if (!x) return; close(); resolve(x.dataset.x === 'yes'); });
  });
}
const imgUrl = id => `/api/images/${encodeURIComponent(id)}?t=${encodeURIComponent(S.tok)}`;

function logout() { S.setupAt = 0; S.billing = null; S.billingAt = 0; S.subShown = false; S.tok = ''; S.user = null; S.savedAt = ''; S.setupChecked = false; S.setupDone = false; S.setupSteps = null; try { sessionStorage.removeItem('pc_setup_seen'); } catch (e) { /* ignore */ } localStorage.removeItem('pc_tok'); S.add = null; location.hash = '#/login'; render(); }
const go = h => { location.hash = h; };
const goReplace = h => { location.replace(h); }; // swaps the current history entry, so Back never returns to a page that only redirects
function backBtn(fallback) { return `<button class="back" data-act="back" data-fallback="${fallback || '#/'}">${ICON.back}Back</button>`; }

function shell(active, inner) {
  const u = S.user; const mgr = RANK[u.role] >= RANK.manager;
  const items = [];
  if (mgr) items.push(['#/', 'Dashboard'], ['#/orders', 'Orders'], ['#/payments', 'Payments'], ['#/review', 'Review' + (S.badge ? `<span class="pill">${S.badge}</span>` : '')], ['#/statement', 'Statement']);
  if (!mgr) items.push(['#/home', 'Home', 'Your orders: what is collected, what is outstanding and who to chase next.'], ['#/new-order', 'New order', 'Start here for a new customer booking: phone number, order total and the first advance screenshot.']);
  items.push(['#/add', 'Add payment', 'For a later instalment on an order that already exists.'], ['#/mine', mgr ? 'My entries' : 'My submissions', mgr ? 'Payments you entered yourself, with their status.' : 'The orders and payments you have sent in, with their status.'], ['#/inbox', 'Inbox' + (S.unread ? `<span class="pill">${S.unread}</span>` : ''), 'Updates for you: approvals, changes asked for and alerts.']);
  items.push(['#/invoices', 'Invoices', 'Every invoice, to view or download as a PDF.']);
  if (mgr) items.push(['#/audit', 'Audit log']);
  if (u.role === 'owner') items.push(['#/reports', 'Reports'], ['#/team', 'Team'], ['#/settings', 'Settings']);
  items.push(['#/help', 'Help', 'Step-by-step guide: what to enter in each field.']);
  if (u.builder) items.push(['#/builder', 'Builder', 'Every business\'s feedback and usage numbers, in one place. Only you see this.']);
  if (mgr) items.push(['#/feedback', 'Feedback / Escalate', 'Give feedback, or escalate an issue with a screenshot. AI reviews it first.']);
  if (mgr) items.push(['#/box', 'Fix my business', 'Describe a business problem or upload your flow, and we come back with a solution.']);
  const lnk = ([h, t, hint]) => `<a href="${h}" class="${active === h ? 'on' : ''}${h === '#/box' ? ' hl' : h === '#/feedback' ? ' hl fb' : ''}"${hint ? ` data-tip="${hint}"` : ''}>${h === '#/box' || h === '#/feedback' ? '✨ ' : ''}${t}</a>`;
  const isFx = h => h === '#/box' || h === '#/feedback';
  const nav = items.filter(i => !isFx(i[0])).map(lnk).join(''), fxs = items.filter(i => isFx(i[0])).map(lnk).join('');
  return `<header class="top"><div class="brand"><div class="logo">${ICON.shield}</div><span>Profitline</span></div><button type="button" class="burger" data-act="menu" aria-label="Menu" aria-expanded="false" aria-controls="mainnav"><i></i><i></i><i></i></button><nav class="nav" id="mainnav" aria-label="Main">${nav}</nav><div class="rt"><div class="me"><div style="text-align:right"><div style="font-weight:600">${esc(u.name)}</div><div class="muted" style="font-size:12px;text-transform:capitalize">${esc(u.role)} · <a href="#/login" data-act="logout" style="text-decoration:underline">Sign out</a></div></div><div class="av">${esc(u.name[0] || '?')}</div></div><div class="fxs">${fxs}</div></div></header>${!mgr && active !== '#/box' ? '<a href="#/box" class="fbfab" aria-label="Send feedback or escalate an issue">💬 Feedback / Escalate</a>' : ''}${S.health && S.health.db === 'memory' ? '<div class="note warn" style="border-radius:0;text-align:center">Demo storage: data is not saved permanently until the database is connected.</div>' : ''}${trialBanner()}${setupBanner()}<main class="wrap">${inner}</main>`;
}

// ---------- views ----------
function viewForgot() {
  return { html: `<div class="login"><div style="display:flex;align-items:center;gap:12px"><div class="logo" style="width:48px;height:48px;border-radius:12px;flex:0 0 auto">${ICON.shield.replace('width="18" height="18"', 'width="28" height="28"')}</div><h1 style="margin-top:14px">Reset password</h1><p class="muted" style="margin-bottom:14px">Enter your username, the reset code from the person who runs this app, and a new password.</p>
  <form class="card" id="rf" autocomplete="off"><div class="field"><label for="ru">Username</label><input id="ru" class="in" autocapitalize="none" spellcheck="false"></div>
  <div class="field"><label for="rc">Reset code</label><input id="rc" type="password" class="in" autocomplete="off"></div>
  <div class="field"><label for="rp">New password <span class="opt">(at least 8 characters)</span></label><input id="rp" type="password" class="in" autocomplete="new-password"></div>
  <div class="err" id="rerr" style="min-height:18px;margin-bottom:6px"></div><button class="btn p" style="width:100%" type="submit">Set new password</button></form>
  <p style="text-align:center;margin-top:12px;font-size:14px"><a href="#/login" id="rfind" style="text-decoration:underline">I do not know my username</a></p><div id="rlist" class="muted" style="font-size:14px;margin-top:6px;text-align:center"></div>
  <p style="text-align:center;margin-top:14px;font-size:14px"><a href="#/login" id="rback" style="text-decoration:underline">Back to sign in</a></p></div>`,
    after() {
      document.getElementById('rfind').addEventListener('click', async e => { e.preventDefault(); const l = document.getElementById('rlist'), err = document.getElementById('rerr'); err.textContent = ''; l.textContent = ''; try { const r = await api('POST', 'reset-password/find', { code: document.getElementById('rc').value }); l.innerHTML = r.owners.length ? 'Owner usernames:<br>' + r.owners.map(o => '<b>' + esc(o.username) + '</b> (' + esc(o.name) + ')').join('<br>') : 'No owner accounts found.'; } catch (ex) { err.textContent = ex.message === 'The reset code is wrong' ? 'Type the reset code above first, then tap this.' : ex.message; } });
      document.getElementById('rback').addEventListener('click', e => { e.preventDefault(); S.forgot = false; render(); });
      document.getElementById('rf').addEventListener('submit', async e => {
        e.preventDefault(); const err = document.getElementById('rerr'); err.textContent = '';
        try { const r = await api('POST', 'reset-password', { username: document.getElementById('ru').value, code: document.getElementById('rc').value, password: document.getElementById('rp').value }); S.forgot = false; S.tok = r.token; S.user = r.user; localStorage.setItem('pc_tok', S.tok); goReplace(RANK[S.user.role] >= RANK.manager ? '#/' : '#/home'); render(); } catch (ex) { err.textContent = ex.message; }
      });
    } };
}
function viewLogin() {
  if (S.forgot) return viewForgot();
  const demo = S.health && S.health.demo;
  const first = S.health && S.health.needsSetup, su = !!S.signup && !first, setup = first || su;
  return { html: `<div class="login"><div style="display:flex;align-items:center;gap:12px;margin-bottom:6px"><div class="logo" style="width:48px;height:48px;border-radius:12px;flex:0 0 auto">${ICON.shield.replace('width="18" height="18"', 'width="28" height="28"')}</div><h1 style="margin:0">Profitline</h1></div><p class="muted tag" style="margin:4px 0 20px;white-space:nowrap">Avoid fraud. Ensure money stays inside the business.</p>${S.loginMsg ? '<div class="note warn" role="alert" style="margin:0 0 14px">' + esc(S.loginMsg) + '</div>' : ''}
  ${setup ? rolesCard() : ''}<form class="card" id="lf" autocomplete="on">${setup ? '<h2 style="margin-bottom:12px">' + (su ? 'Create your business account' : 'Create the owner account') + '</h2>' + (su ? '<div class="field"><label for="bz">Business name</label><input id="bz" class="in" autocomplete="organization"></div>' : '') + '<div class="field"><label for="nm">Your name</label><input id="nm" class="in" autocomplete="name"></div>' : ''}
  <div class="field"><label for="un">Username</label><input id="un" class="in" autocomplete="username" autocapitalize="none" spellcheck="false"></div>
  <div class="field"><label for="pw">Password${setup ? ' <span class="opt">(at least 8 characters)</span>' : ''}</label><input id="pw" type="password" class="in" autocomplete="${setup ? 'new-password' : 'current-password'}"></div>
  <div class="err" id="lerr" style="min-height:18px;margin-bottom:6px"></div><button class="btn p" style="width:100%" type="submit">${setup ? 'Start your free trial' : 'Sign in'}</button>${su ? '<p class="muted" style="text-align:center;margin:10px 0 0;font-size:13px">3 days free. No card needed.</p>' : ''}</form>
  ${setup ? '' : '<p style="text-align:center;margin-top:12px;font-size:14px"><a href="#/login" id="fgt" style="text-decoration:underline">Forgot password?</a></p>'}
  ${first ? '' : `<p style="text-align:center;margin-top:14px;font-size:14px"><a href="#/login" id="swm" style="text-decoration:underline">${su ? 'Already have an account? Sign in' : 'New business? Start your free trial'}</a></p>`}
  ${demo ? '<div class="note" style="margin-top:16px"><b>Demo logins</b><div style="margin-top:4px">Usernames: owner, manager, uploader. Password: demo1234</div></div>' : ''}
  <p class="muted" style="font-size:13px;margin-top:16px">Uploaders add payments. Managers see balances and confirm cash. Owners manage people and settings.</p></div>`,
    after() {
      const f = document.getElementById('lf');
      const fg = document.getElementById('fgt'); if (fg) fg.addEventListener('click', e => { e.preventDefault(); S.forgot = true; render(); });
      const sw = document.getElementById('swm'); if (sw) sw.addEventListener('click', e => { e.preventDefault(); S.signup = !S.signup; render(); });
      f.addEventListener('submit', async e => {
        e.preventDefault();
        const err = document.getElementById('lerr'); err.textContent = '';
        try {
          const r = su
            ? await api('POST', 'signup', { business: document.getElementById('bz').value, name: document.getElementById('nm').value, username: document.getElementById('un').value, password: document.getElementById('pw').value })
            : setup
            ? await api('POST', 'setup', { name: document.getElementById('nm').value, username: document.getElementById('un').value, password: document.getElementById('pw').value })
            : await api('POST', 'login', { username: document.getElementById('un').value, password: document.getElementById('pw').value });
          S.signup = false; S.tok = r.token; S.user = r.user; localStorage.setItem('pc_tok', S.tok);
          goReplace(RANK[S.user.role] >= RANK.manager ? '#/' : '#/home'); render();
        } catch (ex) { err.textContent = ex.message; }
      });
    } };
}

const periodName = m => m === 'all' ? 'all time' : /^\d{4}$/.test(m) ? m : /^\d{4}-\d{2}-\d{2}$/.test(m) ? new Date(m + 'T12:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : monthName(m);
const monthName = m => { const x = /^(\d{4})-(\d{2})$/.exec(m); return x ? ['January','February','March','April','May','June','July','August','September','October','November','December'][+x[2]-1] + ' ' + x[1] : m; };
async function viewDashboard(month) {
  if (!month) { try { month = localStorage.getItem('pl_period') || ''; } catch (e) { month = ''; } }
  month = month || new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 7); // the current month, in the user's own time zone
  const q = m => 'summary?period=' + m + (S.acct && S.acct !== 'all' ? '&account=' + encodeURIComponent(S.acct) : '');
  let s = await api('GET', q(month));
  const kind = month === 'all' ? 'all' : /^\d{4}$/.test(month) ? 'year' : /^\d{4}-\d{2}-\d{2}$/.test(month) ? 'day' : 'month';
  const yr = (month === 'all' ? new Date().toISOString().slice(0, 4) : month.slice(0, 4));
  const yrs = []; for (let y = +new Date().toISOString().slice(0, 4); y >= 2020; y--) yrs.push(y);
  S.badge = s.flaggedCount + s.ownerPending + s.pendingOrders + s.adjustRequests;
  const tot = s.byStatus.verified + s.byStatus.awaiting + s.byStatus.flagged;
  const pc = v => tot ? Math.round(v * 100 / tot) : 0;
  const rows = s.top.map(o => `<a class="tr" href="#/orders/${encodeURIComponent(o.code)}"><div class="c1"><b>${esc(o.code)}</b><div class="muted" style="font-size:13px">${esc(o.customer)}</div></div><div class="c r">${inr(o.total)}</div><div class="c r">${inr(o.verified)}</div><div class="c r"><b>${inr(o.outstanding)}</b></div><div class="c">${orderBadge(o)}</div></a>`).join('');
  return { active: '#/', html: `<div class="head"><div><h1>Dashboard</h1><div class="muted">Every payment, matched to an order and checked against the bank.</div></div><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">${s.accounts && s.accounts.length ? `<select id="ac" class="in" style="width:auto;min-height:44px" aria-label="Bank account"><option value="all"${(S.acct || 'all') === 'all' ? ' selected' : ''}>All accounts</option>${s.accounts.map(a => `<option value="${esc(a.id)}"${S.acct === a.id ? ' selected' : ''}>${esc(a.name)} ····${esc(a.last4)}</option>`).join('')}<option value="cash"${S.acct === 'cash' ? ' selected' : ''}>Cash only</option><option value="unmatched"${S.acct === 'unmatched' ? ' selected' : ''}>Online, not yet matched to an account</option></select>` : ''}<select id="pk" class="in" style="width:auto;min-height:44px" aria-label="View by"><option value="day"${kind === 'day' ? ' selected' : ''}>Date</option><option value="month"${kind === 'month' ? ' selected' : ''}>Month</option><option value="year"${kind === 'year' ? ' selected' : ''}>Year</option><option value="all"${kind === 'all' ? ' selected' : ''}>Overall</option></select> ${kind === 'day' ? `<input id="dy" type="date" class="in" style="width:auto;min-height:44px" value="${esc(s.month)}" aria-label="Date">` : ''}${kind === 'month' ? `<input id="mo" type="month" class="in" style="width:auto;min-height:44px" value="${esc(s.month)}" aria-label="Month">` : kind === 'year' ? `<select id="yr" class="in" style="width:auto;min-height:44px" aria-label="Year">${yrs.map(y => `<option${String(y) === month ? ' selected' : ''}>${y}</option>`).join('')}</select>` : ''}</div></div>
  ${(() => { const d = s.dues || [], n = k => d.filter(x => x.bucket === k), sum = k => n(k).reduce((a, x) => a + x.amount, 0), chip = (k, t, cls) => `<span class="badge ${cls}">${t} ${n(k).length}${n(k).length ? ' · ' + inr(sum(k)) : ''}</span>`, show = d.slice(0, 4), row = x => `<a class="tr" href="#/orders/${encodeURIComponent(x.code)}" style="min-width:0;padding:6px 0;font-size:13px"><div class="c1"><b>${esc(x.code)}</b> <span class="muted">${esc(x.customer)}</span></div><div class="c" style="flex:.7">${esc(fdate(x.date))}</div><div class="c r"><b>${inr(x.amount)}</b></div></a>`; return `<div class="card" style="margin-bottom:12px;padding:12px 16px"><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><b>Payments due</b>${chip('overdue', 'Overdue', 'bad')}${chip('today', 'Today', 'warn')}${chip('tomorrow', 'Tomorrow', '')}${chip('week', 'Next 7 days', '')}</div>${show.length ? `<div class="tbl" style="margin-top:6px">${show.map(row).join('')}</div>${d.length > 4 ? `<div class="muted" style="font-size:12px">+ ${d.length - 4} more on the Orders page</div>` : ''}` : ''}</div>`; })()}
  ${(s.teamViewRequests || []).length ? `<div class="card" style="margin-bottom:12px;padding:12px 16px"><b>Team view requests</b>${s.teamViewRequests.map(r => `<div style="display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap;padding:8px 0;border-top:1px solid var(--line)"><span><b>${esc(r.by)}</b> asks to see the whole team's orders and numbers${r.note ? ' · ' + esc(r.note) : ''}</span><span style="display:flex;gap:6px"><button class="btn s p" data-act="tvDecide" data-id="${r.id}" data-allow="1">Approve</button><button class="btn s d" data-act="tvDecide" data-id="${r.id}" data-allow="0">Reject</button></span></div>`).join('')}</div>` : ''}
  <div style="margin-bottom:12px">${(() => { const parts = [[s.flaggedCount, 'flagged'], [s.cashPendingCount, 'cash to confirm'], [Math.max(0, s.ownerPending - s.cashPendingCount), 'to approve'], [s.pendingOrders, 'new order' + (s.pendingOrders === 1 ? '' : 's') + ' to approve'], [s.adjustRequests, 'change request' + (s.adjustRequests === 1 ? '' : 's')]].filter(x => x[0] > 0); const n = s.flaggedCount + s.ownerPending + s.pendingOrders; return `<a href="#/review" class="badge ${n ? 'warn' : 'good'}" style="font-size:13px;padding:7px 12px;text-decoration:none">${n ? 'Needs your review · ' + n + ' · ' + parts.map(x => x[0] + ' ' + x[1]).join(' · ') : 'Nothing needs your review'}</a>`; })()}</div>
  <div class="row" style="margin-bottom:16px">
   <div class="card kpi"><div class="l">Outstanding from clients</div><div class="v">${inr(s.outstanding)}</div><div class="muted">across ${s.openOrders} open order${s.openOrders === 1 ? '' : 's'}</div></div>
   <div class="card kpi"><div class="l">Arrived in the business</div><div class="v">${inr(s.validatedTotal + s.manualTotal)}</div><div style="display:flex;flex-direction:column;gap:6px;margin-top:8px;font-size:13px"><div style="display:flex;justify-content:space-between;gap:10px"><span class="muted"><span class="dot" style="background:#12B76A"></span>Validated by system</span><b>${inr(s.validatedTotal)}</b></div><div style="display:flex;justify-content:space-between;gap:10px"><span class="muted"><span class="dot" style="background:#7A5AF8"></span>Validated manually</span><b>${inr(s.manualTotal)}</b></div></div></div>
   <div class="card kpi"><div class="l">Awaiting validation</div><div class="v">${inr(s.notValidatedTotal)}</div><div class="muted">not yet validated</div>${s.notValidatedTotal > 0 ? '<a class="btn s p" href="#/statement" style="margin-top:8px">⬆ Upload statement</a>' : ''}</div>
   <div class="card kpi act"><div class="l">Activity${s.month === 'all' ? ' overall' : ' in ' + esc(periodName(s.month))}</div><div style="display:flex;flex-direction:column;gap:6px;margin-top:6px;font-size:14px">${[['New orders', s.newOrders], ['Payments (incl. advances)', s.newPayments], ['Total value', inr(s.newPaymentsValue)], ['Average value per payment', inr(s.newPayments ? Math.round(s.newPaymentsValue / s.newPayments) : 0)], ['Average value per order', inr(s.newOrders ? Math.round(s.newOrdersValue / s.newOrders) : 0)]].map(x => `<div style="display:flex;justify-content:space-between;gap:10px"><span class="muted" style="white-space:nowrap">${x[0]}</span><b style="white-space:nowrap">${x[1]}</b></div>`).join('')}</div><button type="button" class="btn s" data-act="split" style="margin-top:10px">${S.split ? 'Hide' : 'By uploader'}</button>${S.split ? `<div style="margin-top:10px;font-size:13px">${(s.byPerson || []).map(x => `<div style="display:flex;justify-content:space-between;gap:8px;padding:5px 0;border-top:1px solid var(--line)"><b>${esc(x.name)}</b><span class="muted">${x.orders} order${x.orders === 1 ? '' : 's'} · ${x.payments} payment${x.payments === 1 ? '' : 's'} · ${inr(x.value)}</span></div>`).join('') || '<span class="muted">No activity</span>'}</div>` : ''}</div>
   <div class="card kpi"><div class="l">Received${s.month === 'all' ? ' overall' : ' in ' + esc(periodName(s.month))}</div><div class="v">${inr(s.received)}</div><div class="muted">Online ${inr(s.receivedOnline)} · Cash ${inr(s.receivedCash)}</div></div>
</div>
  <div class="grid2"><div class="card a"><div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px"><h2>Largest outstanding balances</h2><a href="#/orders" style="color:var(--acc);font-weight:600">View all orders</a></div>
   ${rows ? `<div class="tbl"><div class="tr h"><div class="c1">Order</div><div class="c r">Total</div><div class="c r">Verified</div><div class="c r">Outstanding</div><div class="c">Status</div></div>${rows}</div>` : '<p class="muted">No open orders with a balance. Create an order to start.</p>'}</div>
   <div class="card b"><h2 style="margin-bottom:14px">${s.month === 'all' ? 'Overall' : esc(periodName(s.month))} by status</h2><div class="bar" aria-hidden="true"><i style="width:${pc(s.validatedTotal)}%;background:#12B76A"></i><i style="width:${pc(s.manualTotal)}%;background:#7A5AF8"></i><i style="width:${pc(s.byStatus.awaiting)}%;background:#F79009"></i><i style="width:${pc(s.byStatus.flagged)}%;background:#D92D20"></i></div>
   <div style="margin-top:16px;display:flex;flex-direction:column;gap:10px"><div style="display:flex;justify-content:space-between"><span><span class="dot" style="background:#12B76A"></span>Validated by system</span><b>${inr(s.validatedTotal)}</b></div><div style="display:flex;justify-content:space-between"><span><span class="dot" style="background:#7A5AF8"></span>Validated manually</span><b>${inr(s.manualTotal)}</b></div><div style="display:flex;justify-content:space-between"><span><span class="dot" style="background:#F79009"></span>Awaiting validation</span><b>${inr(s.byStatus.awaiting)}</b></div><div style="display:flex;justify-content:space-between"><span><span class="dot" style="background:#D92D20"></span>Needs your review</span><b>${inr(s.byStatus.flagged)}</b></div></div>
   <div class="muted" style="border-top:1px solid var(--line);margin-top:18px;padding-top:14px;font-size:13px">Cash needs the owner's approval. <a href="#/statement" style="color:var(--acc);font-weight:600">Upload a bank statement</a> to validate the amounts waiting.</div></div></div>`,
    after() {
      const set = v => { S.month = v; try { localStorage.setItem('pl_period', v); } catch (e) { /* remembering the choice is a convenience */ } $app.style.opacity = '.45'; $app.style.pointerEvents = 'none'; render(); };
      const ac = document.getElementById('ac'); if (ac) ac.addEventListener('change', e => { S.acct = e.target.value; render(); });
      document.getElementById('pk').addEventListener('change', e => { const k = e.target.value; set(k === 'all' ? 'all' : k === 'year' ? yr : k === 'day' ? new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 7)); });
      const dy = document.getElementById('dy'); if (dy) dy.addEventListener('change', e => { if (e.target.value) set(e.target.value); });
      const mo = document.getElementById('mo'); if (mo) mo.addEventListener('change', e => { if (e.target.value) set(e.target.value); });
      const ys = document.getElementById('yr'); if (ys) ys.addEventListener('change', e => set(e.target.value));
    } };
}

async function viewOrders() {
  const { orders } = await api('GET', 'orders');
  const list = q => orders.filter(o => !q || (o.code + ' ' + o.customer).toLowerCase().includes(q.toLowerCase()));
  const draw = q => list(q).map(o => `<a class="tr" href="#/orders/${encodeURIComponent(o.code)}"><div class="c1"><b>${esc(o.code)}</b>${o.demo ? ' <span class="badge">Demo</span>' : ''}<div class="muted" style="font-size:13px">${esc(o.customer)}</div></div><div class="c r">${inr(o.total)}</div><div class="c r">${inr(o.verified)}</div><div class="c r">${inr(o.awaiting)}</div><div class="c r"><b>${inr(o.outstanding)}</b></div><div class="c">${orderBadge(o)}</div></a>`).join('') || '<p class="muted" style="padding:12px 0">No orders match.</p>';
  return { active: '#/orders', html: `<div class="head"><div><h1>Orders</h1><div class="muted">${orders.length} order${orders.length === 1 ? '' : 's'}</div></div><button class="btn p" data-act="newOrder">New order</button></div>
  <div class="card" id="newbox" style="display:none;margin-bottom:16px"><h2 style="margin-bottom:12px">New order</h2><form id="nf"><div class="row"><div class="field" style="flex:1 1 160px"><label for="oc">Order ID <span class="opt">(blank = automatic)</span></label><input id="oc" class="in" autocapitalize="characters"></div><div class="field" style="flex:2 1 220px"><label for="ocu">Client name</label><input id="ocu" class="in" required></div><div class="field" style="flex:1 1 160px"><label for="ot">Order total (₹)</label><input id="ot" class="in" inputmode="decimal" required></div></div><div class="err" id="nerr" style="min-height:18px"></div><button class="btn p" type="submit">Create order</button></form></div>
  <div class="card"><div class="field"><label for="q" class="muted">Search</label><input id="q" class="in" placeholder="Order ID or client name" style="max-width:360px"></div><div class="tbl"><div class="tr h"><div class="c1">Order</div><div class="c r">Total</div><div class="c r">Verified</div><div class="c r">Awaiting</div><div class="c r">Outstanding</div><div class="c">Status</div></div><div id="ol">${draw('')}</div></div></div>`,
    after() {
      document.getElementById('q').addEventListener('input', e => { document.getElementById('ol').innerHTML = draw(e.target.value); });
      document.getElementById('nf').addEventListener('submit', async e => {
        e.preventDefault(); const er = document.getElementById('nerr'); er.textContent = '';
        try { const r = await api('POST', 'orders', { code: document.getElementById('oc').value, customer: document.getElementById('ocu').value, total: document.getElementById('ot').value.replace(/,/g, '') }); toast('Order ' + r.order.code + ' created'); go('#/orders/' + encodeURIComponent(r.order.code)); } catch (ex) { er.textContent = ex.message; }
      });
    } };
}

async function viewPayments() {
  const st = S.pfilter || '';
  const { payments } = await api('GET', 'payments' + (st ? '?status=' + st : ''));
  const rows = payments.map(p => `<a class="tr" href="#/orders/${encodeURIComponent(p.orderCode)}" style="min-width:760px"><div class="c" style="flex:1.2">${esc(fdate(p.date))}</div><div class="c1"><b>${esc(p.orderCode)}</b><div class="muted" style="font-size:13px">${esc(p.customer)}</div></div><div class="c">${esc(MODE[p.mode] || p.mode)}</div><div class="c r"><b>${inr(p.amount)}</b></div><div class="c" style="color:var(--muted);word-break:break-all">${esc(p.txnId || '')}</div><div class="c">${esc(p.createdByName || '')}</div><div class="c">${statusBadge(p)}</div></a>`).join('');
  const opts = [['', 'All'], ['client_reported', 'Validation pending'], ['verified', 'Verified'], ['owner', 'Waiting for the owner'], ['cash_confirmed', 'Cash approved'], ['flagged', 'Flagged'], ['rejected', 'Rejected']].map(([v, t]) => `<option value="${v}" ${v === st ? 'selected' : ''}>${t}</option>`).join('');
  return { active: '#/payments', html: `<div class="head"><div><h1>Payments</h1><div class="muted">${payments.length} shown</div>${S.user.role !== 'uploader' && payments.some(p => p.status === 'client_reported') ? '<a class="btn s p" href="#/statement" style="margin-top:8px">⬆ Upload statement to validate the pending ones</a>' : ''}</div><div><label for="pf" class="muted" style="display:inline;margin-right:8px">Show</label><select id="pf" class="in" style="width:auto">${opts}</select></div></div><div class="card"><div class="tbl"><div class="tr h" style="min-width:760px"><div class="c" style="flex:1.2">Date</div><div class="c1">Order</div><div class="c">Mode</div><div class="c r">Amount</div><div class="c">Reference</div><div class="c">Logged by</div><div class="c">Status</div></div>${rows || '<p class="muted" style="padding:12px 0">Nothing here.</p>'}</div></div>`,
    after() { document.getElementById('pf').addEventListener('change', e => { S.pfilter = e.target.value; render(); }); } };
}

// ---------- statement ----------
function parseCSV(t, d) {
  const rows = []; let row = [], f = '', q = false;
  t = t.replace(/^﻿/, '');
  if (!d) { const h = t.split(/\r?\n/).slice(0, 30).join('\n'); const n = c => (h.match(new RegExp(c === '\t' ? '\t' : '\\' + c, 'g')) || []).length; d = n('\t') > n(',') && n('\t') > n(';') ? '\t' : n(';') > n(',') ? ';' : ','; }
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === d) { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && t[i + 1] === '\n') i++; row.push(f); f = ''; if (row.some(x => x.trim())) rows.push(row); row = []; }
    else f += c;
  }
  row.push(f); if (row.some(x => x.trim())) rows.push(row);
  return rows;
}
function stDate(s) {
  s = String(s || '').trim(); let m;
  if ((m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s))) return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = /^(\d{1,2})[\/\-. ](\d{1,2})[\/\-. ](\d{2,4})/.exec(s))) { const y = m[3].length === 2 ? '20' + m[3] : m[3]; return `${y}-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`; }
  if ((m = /^(\d{1,2})[\/\-. ]([A-Za-z]{3})[a-z]*[\/\-. ,]+(\d{2,4})/.exec(s))) { const mo = MON.findIndex(x => x.toLowerCase() === m[2].toLowerCase()); if (mo >= 0) { const y = m[3].length === 2 ? '20' + m[3] : m[3]; return `${y}-${String(mo + 1).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`; } }
  if ((m = /^(\d{4})[\/. ](\d{1,2})[\/. ](\d{1,2})/.exec(s))) return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  if ((m = /^([A-Za-z]{3})[a-z]*[\/\-. ]+(\d{1,2})(?:st|nd|rd|th)?[,\/\-. ]+(\d{2,4})/.exec(s))) { const mo = MON.findIndex(x => x.toLowerCase() === m[1].toLowerCase()); if (mo >= 0) { const y = m[3].length === 2 ? '20' + m[3] : m[3]; return `${y}-${String(mo + 1).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`; } }
  if (/^\d{5}(\.\d+)?$/.test(s) && +s > 40000 && +s < 70000) { const dt = new Date(Date.UTC(1899, 11, 30) + Math.floor(+s) * 86400000); return dt.toISOString().slice(0, 10); }
  return '';
}
const stNum = s => { s = String(s || '').trim(); if (/^[\d.]+,\d{2}$/.test(s) && /\.\d{3}/.test(s) || /^\d+,\d{2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.'); const n = Number(String(s || '').replace(/\((cr|dr)\)/gi, '').replace(/[,₹\s]|Cr|Dr|INR/gi, '').replace(/^\((.*)\)$/, '-$1')); return isFinite(n) ? n : 0; };
function guessCols(head) {
  const find = (re, not) => head.findIndex(h => re.test(h) && !(not && not.test(h)));
  const typeRe = /cr\s*\/\s*dr|dr\s*\/\s*cr|credit\s*\/\s*debit|debit\s*\/\s*credit|^\s*(dr|cr|txn|transaction)?\s*type\s*$/i;
  const type = find(typeRe);
  const isType = h => typeRe.test(h);
  const bal = /balance|\bbal\b/i;
  let date = find(/(txn|tran|transaction|posting)\w*\s*date|^date$|^date\b/i); if (date < 0) date = find(/date|\bdt\b/i);
  let credit = head.findIndex((h, i) => !isType(h) && /credit|deposit|\bcr\b|received|money in/i.test(h) && !/debit|withdraw/i.test(h) && !bal.test(h));
  if (credit < 0) credit = head.findIndex((h, i) => !isType(h) && /(withdraw|debit).*(deposit|credit)|(deposit|credit).*(withdraw|debit)/i.test(h));
  if (credit < 0) credit = head.findIndex((h, i) => !isType(h) && /amount|\bamt\b/i.test(h) && !bal.test(h) && !/debit|withdraw/i.test(h));
  return { date, desc: find(/narration|description|particulars|remarks|details/i), ref: find(/ref|chq|cheque|utr|transaction id|txn id|\btxn\b/i, /date/i), credit, debit: find(/debit|withdraw|\bdr\b/i, typeRe), amount: -1, type, time: find(/^\s*(txn |tran |transaction )?time\s*$/i) };
}

function refineCols(head, data, c) {
  const sample = data.slice(0, 300), n = head.length;
  const col = i => sample.map(r => String((r && r[i]) || '').trim()).filter(Boolean);
  const ratio = (i, f) => { const v = col(i); return v.length ? v.filter(f).length / v.length : 0; };
  const isNum = x => /^[\(\-]?[\d,]+(\.\d+)?\)?(\s*\(?(cr|dr)\)?\.?)?$/i.test(x.replace(/[₹\s]|INR|Rs\.?/gi, '')) && /\d/.test(x);
  const isDate = x => !!stDate(x);
  const isType = x => /^(cr|dr|c|d|credit|debit)\.?$/i.test(x);
  const balRe = /balance|\bbal\b/i;
  if (c.date < 0 || ratio(c.date, isDate) < 0.5) { let best = -1, br = 0.5; for (let i = 0; i < n; i++) { const r = ratio(i, isDate); if (r > br) { br = r; best = i; } } if (best >= 0) c.date = best; }
  if (c.type < 0 || ratio(c.type, isType) < 0.8) { c.type = -1; for (let i = 0; i < n; i++) if (ratio(i, isType) >= 0.8 && col(i).length >= 3) { c.type = i; break; } }
  const okCredit = i => i >= 0 && col(i).filter(x => isNum(x) && stNum(x) > 0).length > 0;
  if (!okCredit(c.credit) || c.credit === c.type) {
    c.credit = -1;
    const numeric = []; for (let i = 0; i < n; i++) if (i !== c.date && i !== c.type && ratio(i, isNum) >= 0.6 && !balRe.test(head[i] || '') && !/ref|chq|cheque|utr|value\s*date|sl\.?\s*no|s\.?\s*no|serial/i.test(head[i] || '')) numeric.push(i);
    if (c.type >= 0) { const left = numeric.filter(i => i < c.type); c.credit = left.length ? left[left.length - 1] : (numeric[0] ?? -1); }
    else if (numeric.length) c.credit = numeric[0];
  }
  if (c.ref < 0) { let best = -1, bc = 0; for (let i = 0; i < n; i++) { if (i === c.date || i === c.credit) continue; const k = col(i).filter(x => /\d{9,}/.test(x)).length; if (k > bc) { bc = k; best = i; } } if (best >= 0) c.ref = best; }
  if (c.desc < 0) { let best = -1, bl = 12; for (let i = 0; i < n; i++) { if ([c.date, c.credit, c.ref, c.type].includes(i)) continue; const v = col(i); const avg = v.length ? v.reduce((a, x) => a + x.length, 0) / v.length : 0; if (avg > bl && ratio(i, isNum) < 0.3) { bl = avg; best = i; } } if (best >= 0) c.desc = best; }
  return c;
}
function findHeader(rows) {
  const dateRe = /date|\bdt\b/i, amtRe = /credit|deposit|amount|\bamt\b|\bcr\b|received|money\s*in|paid\s*in/i;
  let hi = rows.findIndex(r => r.some(x => dateRe.test(x)) && r.some(x => amtRe.test(x)));
  if (hi >= 0) return { hi, head: rows[hi].map(x => x.trim()), data: rows.slice(hi + 1) };
  const first = rows.findIndex(r => r.some(x => stDate(x)) && r.some(x => /\d/.test(x) && stNum(x) !== 0 && !stDate(x)));
  if (first < 0) return null;
  const prev = first > 0 ? rows[first - 1] : null, w = Math.max(...rows.slice(first, first + 20).map(r => r.length));
  const head = prev && prev.filter(x => x.trim()).length >= 2 ? prev.map(x => x.trim()) : Array.from({ length: w }, () => '');
  return { hi: first - 1, head, data: rows.slice(first) };
}
async function viewStatement() {
  S.st = S.st || null; let accts = []; try { accts = ((await api('GET', 'settings')).settings.accounts) || []; } catch (e) {}
  return { active: '#/statement', html: `<div class="head"><div><h1>Bank statement check</h1><div class="muted">Drop a statement (CSV). Each online payment is matched by transaction ID and marked validated. Anything not found stays pending, never marked wrong.</div></div></div>
  <div class="card"><div class="drop" id="sf" tabindex="0" role="button" aria-label="Drop the statement"><div class="di">⬇</div><div><b>Drop the bank statement here</b><div class="muted" style="font-size:13px">Excel or CSV file, or tap to choose</div></div><input type="file" accept=".xlsx,.xlsm,.xls,.pdf,.csv,text/csv,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden></div><div class="muted" style="font-size:13px">Download the statement from your bank as Excel (.xlsx) or CSV and upload it here. PDF is not supported yet.</div>${accts.length ? `<div class="field" style="margin-top:14px"><label for="sa">Which business account is this statement for?</label><select id="sa" class="in">${accts.length > 1 ? '<option value="">Choose…</option>' : ''}${accts.map(a => `<option value="${esc(a.id)}">${esc(a.name)} ····${esc(a.last4)}</option>`).join('')}</select><div class="muted" style="font-size:13px;margin-top:4px">The statement must show this account, or it is refused. A personal or another account never validates payments.</div></div>` : '<div class="note warn" style="margin-top:14px">No business bank account is set up. Ask the owner to add one in Settings so statements can be checked as yours.</div>'}<div id="stbody"></div></div>`,
    after() {
      const body = document.getElementById('stbody');
      const z = document.getElementById('sf'), zi = z.querySelector('input');
      z.addEventListener('click', () => zi.click()); zi.addEventListener('change', () => { if (zi.files[0]) load(zi.files[0]); });
      DROP.cur = f => load(f);
      async function load(f) {
        let rows;
        if (/\.pdf$/i.test(f.name)) { body.innerHTML = '<div class="note bad" style="margin-top:14px">PDF statements are not supported yet. Download the statement from your bank as Excel or CSV and upload that.</div>'; return; }
        let sheets = null;
        if (/\.xls[xm]?$/i.test(f.name)) {
          try { sheets = await window.xlsxSheets(f); } catch (e) { body.innerHTML = '<div class="note bad" style="margin-top:14px">Could not open this Excel file. Save it as CSV and upload that.</div>'; return; }
        }
        if (sheets) {
          const isHead = r => r.some(c => /date|\bdt\b/i.test(c)) && r.some(c => /credit|deposit|amount|\bamt\b|\bcr\b|received|money\s*in|paid\s*in/i.test(c));
          const sh = sheets.find(x => x.rows.some(isHead)) || sheets[0]; rows = sh ? sh.rows : [];
          S.stHead = rows.slice(0, 25).map(r => r.join(',')).join('\n');
        } else { const txt = await f.text(); S.stHead = txt.split(/\r?\n/).slice(0, 25).join('\n'); rows = parseCSV(txt); }
        const fh = findHeader(rows);
        if (!fh) { body.innerHTML = '<div class="note bad" style="margin-top:14px"><b>This file has no transactions we can read.</b> We looked for a date and an amount on each row and found none. Please upload the statement as it comes from your bank (CSV or Excel), with the transaction rows included.</div>'; return; }
        const head = fh.head.map((h, i) => h || 'Column ' + (i + 1)), data = fh.data; S.st = { head, data, cols: refineCols(head, data, guessCols(fh.head)) };
        const sel = (k, label, req) => `<div class="field" style="flex:1 1 180px"><label for="c_${k}">${label}${req ? ' <span style="color:#d33">*</span>' : ''}</label><select id="c_${k}" class="in" data-col="${k}"><option value="-1">${req ? 'Choose the column' : 'None'}</option>${head.map((h, i) => `<option value="${i}" ${S.st.cols[k] === i ? 'selected' : ''}>${esc(h)}</option>`).join('')}</select></div>`;
        const miss = []; if (S.st.cols.date < 0) miss.push('the <b>transaction date</b>'); if (S.st.cols.credit < 0) miss.push('the <b>amount</b> (money received / credit)');
        const wire = () => body.querySelectorAll('select[data-col]').forEach(x => x.addEventListener('change', () => { S.st.cols[x.dataset.col] = +x.value; if (S.st.cols.date >= 0 && S.st.cols.credit >= 0) prev(); }));
        if (miss.length) {
          body.innerHTML = `<div class="note warn" style="margin-top:14px"><b>We could not find ${miss.join(' or ')} in this file.</b> Please upload the statement as downloaded from your bank, with the date and amount columns included. If they are in the file under another name, choose them below. Columns in your file: ${esc(head.join(', '))}.</div><div class="row" style="margin-top:10px">${S.st.cols.date < 0 ? sel('date', 'Which column is the transaction date?', 1) : ''}${S.st.cols.credit < 0 ? sel('credit', 'Which column is the amount received?', 1) : ''}</div><div id="stprev"></div>`;
          wire();
        } else {
          body.innerHTML = `<div id="stprev"></div><div style="margin-top:10px"><a href="#" id="stchg" class="muted" style="font-size:13px">Something looks wrong? Change how the columns are read</a></div><div id="stcols" hidden><div class="row" style="margin-top:8px">${sel('date', 'Date', 1)}${sel('credit', 'Amount received', 1)}${sel('ref', 'Reference', 0)}${sel('desc', 'Narration', 0)}${sel('type', 'Credit or debit marker', 0)}</div></div>`;
          document.getElementById('stchg').addEventListener('click', ev => { ev.preventDefault(); document.getElementById('stcols').hidden = false; ev.target.hidden = true; });
          wire();
        }
        prev();
      }
      function credits() {
        const c = S.st.cols, out = [];
        for (const r of S.st.data) {
          const date = stDate(r[c.date]); if (!date) continue;
          const cell = c.credit >= 0 ? String(r[c.credit] || '') : '';
          let amt = c.credit >= 0 ? stNum(cell) : 0;
          if (/\(?\bdr\b\)?\.?\s*$/i.test(cell.trim())) amt = 0;
          if (c.type >= 0 && /^\s*(dr|d|debit)\b/i.test(r[c.type] || '')) amt = 0;
          if (amt < 0) amt = 0;
          const tm = ((c.time >= 0 ? String(r[c.time] || '') : '') + ' ' + String(r[c.date] || '')).match(/(\d{1,2}):(\d{2})/);
          if (amt > 0) out.push({ date, time: tm ? tm[1].padStart(2, '0') + ':' + tm[2] : '', amount: amt, ref: c.ref >= 0 ? (r[c.ref] || '').trim() : '', desc: c.desc >= 0 ? (r[c.desc] || '').trim() : '' });
        }
        return out;
      }
      function prev() {
        if (S.st.cols.date < 0 || S.st.cols.credit < 0) return;
        const cr = credits(); const box = document.getElementById('stprev');
        if (!cr.length) { const c = S.st.cols, withDate = S.st.data.filter(r => stDate(r[c.date])).length, withAmt = S.st.data.filter(r => c.credit >= 0 && stNum(r[c.credit]) > 0).length; box.innerHTML = `<div class="note warn" style="margin-top:14px"><b>No credits found with these columns.</b> The file has ${S.st.data.length} rows: ${withDate} with a readable date, ${withAmt} with an amount in the chosen credit column. ${withDate === 0 ? 'Pick the Date column that holds the transaction date.' : withAmt === 0 ? 'Pick the column that holds the money received (credit / deposit). If your bank has one Amount column and a Credit/Debit column, choose Amount as the credit and the other as the type.' : 'Credits are rows where the type is not Debit.'}</div>`; return; }
        const ds = cr.map(x => x.date).sort();
        box.innerHTML = `<div class="note" style="margin:16px 0 12px">Found <b>${cr.length}</b> credits from <b>${esc(fdate(ds[0]))}</b> to <b>${esc(fdate(ds[ds.length - 1]))}</b>, totalling <b>${inr(cr.reduce((s, x) => s + x.amount, 0))}</b>.</div><button class="btn p" id="runst">Check payments against this statement</button><div id="stres"></div>`;
        document.getElementById('runst').addEventListener('click', async ev => {
          ev.target.disabled = true; ev.target.textContent = 'Checking…';
          try {
            const saEl = document.getElementById('sa'); let r;
            try { r = await api('POST', 'statement', { rows: cr, accountId: saEl ? saEl.value : '', headText: S.stHead || '', confirmed: !!S.stOk }); }
            catch (ex) {
              ev.target.disabled = false; ev.target.textContent = 'Check payments against this statement';
              const box = document.getElementById('stres');
              if (ex.data && ex.data.needConfirm) { box.innerHTML = `<div class="note warn" style="margin-top:14px">${esc(ex.message)}<label style="display:block;margin-top:8px;font-weight:400"><input type="checkbox" id="stok" style="width:18px;height:18px;vertical-align:-3px;margin-right:8px">Yes, this is that business account's statement</label></div>`; document.getElementById('stok').addEventListener('change', e => { S.stOk = e.target.checked; }); }
              else box.innerHTML = `<div class="note bad" style="margin-top:14px">${esc(ex.message)}</div>`;
              return;
            }
            document.getElementById('stres').innerHTML = `<div style="margin-top:18px"><h2>Result</h2><div class="row" style="margin:10px 0"><div class="card kpi"><div class="l">Validated</div><div class="v" style="color:var(--good)">${r.matched.length}</div><div class="muted">matched to a bank credit</div></div><div class="card kpi"><div class="l">Still pending</div><div class="v">${r.flagged.length}</div><div class="muted">unable to validate with this statement. Upload another statement or review manually.</div></div><div class="card kpi"><div class="l">Credits with no payment record</div><div class="v">${r.unmatchedCredits.length}</div><div class="muted">money in the bank nobody logged</div></div></div>
            ${r.flagged.length ? `<h2 style="margin:12px 0 6px">Unable to validate, and why</h2><div class="tbl">${r.flagged.map(f => `<div class="tr" style="min-width:520px"><div class="c1"><b>${esc(f.orderCode)}</b></div><div class="c r">${inr(f.amount)}</div><div class="c" style="flex:3">${esc(f.reason || '')}</div></div>`).join('')}</div>` : ''}
            ${r.unmatchedCredits.length ? `<h2 style="margin:12px 0 6px">Bank credits with no payment record</h2><div class="tbl"><div class="tr h" style="min-width:560px"><div class="c">Date</div><div class="c r">Amount</div><div class="c1">Narration</div></div>${r.unmatchedCredits.map(x => `<div class="tr" style="min-width:560px"><div class="c">${esc(fdate(x.date))}</div><div class="c r"><b>${inr(x.amount)}</b></div><div class="c1 muted">${esc(x.desc || x.ref)}</div></div>`).join('')}</div>` : ''}
            ${r.untouched ? `<p class="muted">${r.untouched} payment(s) fall outside this statement's dates and were left unchanged.</p>` : ''}<p><a href="#/review" style="color:var(--acc);font-weight:600">Go to Review</a></p>${rateBox()}</div>`; wireRate('After checking a bank statement (' + r.matched.length + ' validated).');
            toast('Statement checked');
          } catch (ex) { toast(ex.message, true); }
          ev.target.disabled = false; ev.target.textContent = 'Check payments against this statement';
        });
      }
    } };
}

async function viewAudit() {
  const { audit } = await api('GET', 'audit?limit=300');
  const rows = audit.map(a => `<div class="tr" style="min-width:700px"><div class="c" style="flex:1.3">${esc(new Date(a.at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }))}</div><div class="c" style="flex:1.4">${esc(a.by)}</div><div class="c" style="flex:1.4"><b>${esc(a.action.replace(/_/g, ' '))}</b></div><div class="c1 muted">${esc(a.entityId || '')} ${esc(a.detail || '')}</div></div>`).join('');
  return { active: '#/audit', html: `<div class="head"><div><h1>Audit log</h1><div class="muted">Every change, with who made it and when. Newest first.</div></div></div><div class="card"><div class="tbl"><div class="tr h" style="min-width:700px"><div class="c" style="flex:1.3">When</div><div class="c" style="flex:1.4">Who</div><div class="c" style="flex:1.4">Action</div><div class="c1">Details</div></div>${rows}</div></div>` };
}

async function viewBuilder() {
  const d = await api('GET', 'builder'), m = d.metrics, n = x => (x === null || x === undefined ? 'n/a' : x);
  const dt = t => t ? new Date(t).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '';
  const tile = (big, small) => `<div class="card" style="padding:14px;flex:1;min-width:150px"><div style="font-size:24px;font-weight:700">${big}</div><div class="muted" style="font-size:13px">${small}</div></div>`;
  const sym = b => { const col = { good: '#2E7D32', ok: '#E0A100', low: '#C62828', none: '#B8C2CC' }[b.level], bar = v => `<span style="display:inline-block;width:34px;height:6px;background:#E6ECF1;border-radius:3px;vertical-align:middle"><span style="display:block;height:6px;width:${v === null ? 0 : Math.round(v * 0.34)}px;background:${col};border-radius:3px"></span></span>`;
    return `<span title="${b.level === 'none' ? 'Not enough payments yet (needs 5 screenshot payments)' : 'Accuracy ' + b.accuracy + '%, validated by statement ' + b.autoPct + '%'}" style="white-space:nowrap"><span style="display:inline-block;width:11px;height:11px;border-radius:50%;background:${col};vertical-align:middle;margin-right:6px"></span>${bar(b.accuracy)} ${bar(b.autoPct)}<div class="muted" style="font-size:11px">${b.level === 'none' ? 'too early' : 'read ' + b.accuracy + '% · checked ' + b.autoPct + '%'}</div></span>`; };
  const biz = d.businesses.map(b => `<div class="tr" style="min-width:820px"><div class="c" style="flex:1.6"><b>${esc(b.name)}</b><div class="muted" style="font-size:12px">${esc([b.kind, b.industry].filter(Boolean).join(' · '))}</div></div><div class="c">${b.team}</div><div class="c">${b.orders}</div><div class="c">${b.payments}</div><div class="c">${b.feedback}</div><div class="c">${dt(b.signedUp)}</div><div class="c">${dt(b.lastActive)}</div><div class="c" style="flex:1.5">${sym(b)}${b.sub ? `<div style="font-size:11px;margin-top:4px">${b.sub.active ? 'Subscribed (' + esc(b.sub.plan) + ')' : b.sub.request ? '<b>Asked to subscribe: ' + esc(b.sub.request.plan) + ', ' + esc(b.sub.request.term) + 'ly</b>' : 'Free trial'} <a href="#/builder" data-act="bSub" data-org="${esc(b.org)}" data-on="${b.sub.active ? '0' : '1'}" style="text-decoration:underline">${b.sub.active ? 'Switch off' : 'Switch on'}</a></div>` : ''}${b.org === 'main' ? '' : ` <a href="#/builder" data-act="bHide" data-org="${esc(b.org)}" style="font-size:11px;color:#6B7785;text-decoration:underline">Hide</a>`}</div></div>`).join('');
  const hid = (d.hidden || []).length ? `<div class="muted" style="font-size:12px;margin-top:8px">Hidden from the numbers (test businesses): ${d.hidden.map(h => esc(h.name) + ' <a href="#/builder" data-act="bShow" data-org="' + esc(h.org) + '" style="text-decoration:underline">Show</a>').join(' · ')}</div>` : '';
  const fb = d.feedback.map(f => `<div style="border-top:1px solid #EEF2F6;padding:10px 0"><div style="font-size:13px" class="muted"><b style="color:#1B2733">${esc(f.business)}</b> · ${esc(f.by)} · ${dt(f.created)} ${f.rating === 'up' ? '👍' : f.rating === 'down' ? '👎' : ''} ${f.type === 'problem' ? '· business problem' : ''} ${f.label ? '· ' + esc(f.label) : ''} · <b>${({ resolved: f.fixNote ? 'Fixed' : 'Solved by AI', needs_you: 'Waiting for their answer', with_builder: 'Needs the builder' })[f.status] || 'Received'}</b></div><div>${esc(f.text)}</div>${f.fixNote ? `<div class="note" style="margin-top:6px;font-size:13px;background:#ECFDF3;border-color:#ABEFC6"><b>Fixed</b> · ${dt(f.fixedAt)}<div>${esc(f.fixNote)}</div></div>` : ''}${f.aiAt ? `<div class="note" style="margin-top:6px;font-size:13px"><b>${({ resolved: 'AI reviewed and solved', needs_you: 'AI reviewed, waiting for their answer', with_builder: 'AI reviewed, needs you' })[f.status] || 'AI reviewed'}</b> · ${dt(f.aiAt)}${f.aiSummary ? `<div><b>Issue found:</b> ${esc(f.aiSummary)}</div>` : ''}${f.reply ? `<div><b>${f.status === 'needs_you' ? 'Question asked' : 'Solution given'}:</b> ${esc(f.reply)}</div>` : ''}</div>` : `<div class="muted" style="font-size:13px;margin-top:4px">Not reviewed by AI yet</div>`}${f.flowImageId ? `<div><a href="${imgUrl(f.flowImageId)}" target="_blank" rel="noopener" style="color:var(--acc);font-weight:600;font-size:13px">Screenshot</a></div>` : ''}${shotThumbs(f.imageIds)}${f.manualSteps ? `<div class="muted" style="font-size:13px">Their steps today: ${esc(f.manualSteps)}</div>` : ''}</div>`).join('') || '<div class="muted">No feedback yet.</div>';
  const edits = m.fieldEdits.map(e => `${esc(e.field)} ${e.n}`).join(' · ');
  return { active: '#/builder', html: `<div class="head"><div><h1>Builder</h1><div class="muted">All businesses together. Numbers come from real use, so they mean more as more businesses use the app.</div></div></div>
  <div class="card" style="margin-bottom:14px"><h2 style="margin-bottom:2px">Scorecard from real use</h2><div class="muted" style="font-size:13px;margin-bottom:6px">Real businesses only, the demo is left out. Nothing here is estimated. Each number says what it means.</div>
  ${(() => { const pc2 = (v, a, b) => v === null ? 'n/a' : v + '%'; const g = (title, tiles) => `<h3 style="margin:14px 0 8px;font-size:14px">${title}</h3><div style="display:flex;gap:12px;flex-wrap:wrap">${tiles.join('')}</div>`, k = (big, label, mean) => `<div class="card" style="padding:14px;flex:1;min-width:170px"><div style="font-size:24px;font-weight:700">${big}</div><div style="font-weight:600;font-size:13px">${label}</div><div class="muted" style="font-size:12px">${mean}</div></div>`; return g('Using the app', [k(m.score.onboarded, 'Businesses', 'signed up and set up'), k(m.score.used + ' of ' + m.score.onboarded, 'Actually using it', 'at least one order and one payment'), k(m.score.payments, 'Payments recorded', 'across all real businesses')]) + g('Reading screenshots', [k(pc2(m.score.fullyCorrectPct), 'Read fully right', 'no field needed fixing (' + m.screenshots + ' screenshots)'), k(pc2(m.score.fieldAccuracyPct), 'Field accuracy', 'fields the uploader did not have to correct'), k(m.timed ? m.medianReadSec + ' s' : 'n/a', 'Time to read one', 'median, from upload to fields filled')]) + g('Validation', [k(pc2(m.score.autoPct), 'Validated by system', m.score.autoValidated + ' of ' + m.score.screenshotPayments + ' screenshot payments were matched on a bank statement'), k(pc2(m.statementMatchPct), 'Found on the statement', m.statementMatched + ' of ' + m.statementChecked + ' payments checked against an uploaded statement'), k(m.score.medianValidateSec === null ? 'n/a' : m.score.medianValidateSec + ' s', 'Time to validate', 'median, from statement upload to payment validated (' + m.score.validateN + ' payments). Shows after the next statement upload')]) + g('Feedback', [k(d.feedback.length, 'Feedback and escalations', 'notes from all businesses'), k(d.ups + ' 👍 / ' + d.downs + ' 👎', 'Thumbs', 'overall rating of the app')]); })()}
  <div class="muted" style="font-size:12px;margin-top:10px">Fields fixed by hand: ${edits}. Payments entered before timing existed have no timing.</div></div>
  <div class="card" style="margin-bottom:14px"><h2 style="margin-bottom:8px">Businesses</h2><div class="tbl"><div class="tr h" style="min-width:820px"><div class="c" style="flex:1.6">Business</div><div class="c">Team</div><div class="c">Orders</div><div class="c">Payments</div><div class="c">Feedback</div><div class="c">Signed up</div><div class="c">Last active</div><div class="c" style="flex:1.5">Doing well?</div></div>${biz}</div><div class="muted" style="font-size:12px;margin-top:8px">Dot: green means readings are at least 90% right and at least 70% of screenshot payments are validated by statement. Amber is at least 75% and 40%. Red is below that. Grey means fewer than 5 screenshot payments so far. The two small bars are reading accuracy and validated share.</div>${hid}</div>
  <div class="card"><h2 style="margin-bottom:4px">All feedback and escalations</h2>${fb}</div>` };
}

// Who can do what. Shown on the Team page and on first-time setup.
function rolesCard(compact) {
  const r = (t, line) => `<div style="border-top:1px solid #EEF2F6;padding:10px 0"><b>${t}</b><div style="font-size:14px;margin-top:2px">${line}</div></div>`;
  return `<div class="card" style="margin:0 0 16px;text-align:left"><h2 style="margin-bottom:4px">Who can do what</h2><div class="muted" style="font-size:13px">Three roles. Every payment is checked by the system or a second person, never only by the one who added it.</div>
  ${r('Uploader', 'Adds payments.')}
  ${r('Manager', 'Sees balances and confirms cash.')}
  ${r('Owner', 'Manages people and settings.')}</div>`;
}

async function viewSubscribe() {
  const d = await api('GET', 'billing'); S.billing = d.billing;
  const online = !!d.online, bl = d.billing, owner = S.user.role === 'owner', P = d.plans, inr = n => '₹' + n.toLocaleString('en-IN');
  const status = bl.state === 'subscribed' ? `<div class="note good"><b>You are subscribed</b>${bl.plan && P[bl.plan] ? ': ' + esc(P[bl.plan].name) + ', billed ' + esc(bl.term) + 'ly' : ''}.${bl.until ? ' Paid until ' + new Date(bl.until).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' }) + '.' : ''}</div>`
    : bl.state === 'exempt' ? '<div class="note">This business does not need a plan.</div>'
    : bl.state === 'trial' ? `<div class="note warn"><b>Free trial: ${bl.daysLeft} day${bl.daysLeft === 1 ? '' : 's'} left.</b> Ends ${new Date(bl.trialEnds).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })}. Subscribe any time to carry on without a break.</div>`
    : `<div class="note bad"><b>${bl.renewal ? 'Your plan has ended.' : 'Your free trial has ended.'}</b> You can still view everything. ${bl.renewal ? 'Renew' : 'Subscribe'} to add and change things again.</div>`;
  const asked = bl.request && bl.state !== 'subscribed' ? `<div class="note good">Request received: ${esc((P[bl.request.plan] || {}).name || '')}, ${esc(bl.request.term)}ly. We will contact you with payment details and switch your plan on.</div>` : '';
  const card = (k) => `<div class="card"><h2 style="margin-bottom:4px">${esc(P[k].name)}</h2><div class="muted" style="margin-bottom:12px">${k === 'api' ? 'Everything in Basic, plus sync with your other business systems.' : 'Orders, payments, bank checks, invoices and roles.'}</div>
    <div style="font-size:26px;font-weight:700">${inr(P[k].month)} <span class="muted" style="font-size:14px;font-weight:400">a month</span></div>
    <div style="margin:4px 0 14px"><b>${inr(P[k].year)}</b> <span class="muted">a year</span></div>
    ${owner && bl.state !== 'exempt' && !(bl.state === 'subscribed' && !bl.until) ? `<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn p" data-act="${online ? 'pay' : 'subscribe'}" data-plan="${k}" data-term="month">${online ? 'Pay ' + inr(P[k].month) + ' monthly' : 'Subscribe monthly'}</button><button class="btn" data-act="${online ? 'pay' : 'subscribe'}" data-plan="${k}" data-term="year">${online ? 'Pay ' + inr(P[k].year) + ' yearly' : 'Subscribe yearly'}</button></div>` : ''}</div>`;
  return { active: '#/subscribe', html: `<div class="head"><div><h1>Plan</h1><div class="muted">${d.trialDays}-day free trial for every new business, then pick a plan.</div></div></div>${status}${asked}<div class="grid2" style="margin-top:12px">${card('basic')}${card('api')}</div>${owner ? '' : '<p class="muted" style="margin-top:12px">Only the owner can subscribe.</p>'}` };
}

function viewHelp(tab) {
  const T = [
    ['setup', 'Set up business', 'Owner, once. Where: Settings. Fields marked * are required before the team can start.',
      [['Business name *', 'Your trading name'], ['Kind of business', 'Sole proprietor, Partnership, Private limited company, LLP or Other'], ['Industry', 'Pick the closest one'], ['GST *', 'GST registered (regular), GST composition scheme, or Not registered'], ['GST or tax number *', 'Your number. If none applies, tick "GST or tax is not applicable to my business"'], ['Do you still want to create invoices? *', 'Yes, create invoices, or No invoices'], ['How should invoices be created? *', 'One invoice per order, or one per payment / transaction'], ['Business address *', 'Printed on every invoice'], ['Phone and email on the invoice', 'Optional'], ['Sample invoice', 'Optional. Upload one so invoices follow your style'], ['Amounts including or excluding GST *', 'Asked when you upload a sample invoice. Choose to match it'], ['GST rate (%) *', 'Your rate, for example 18'], ['Business bank accounts *', 'Select + Add a bank account. Add every account customers pay into. Only the last 4 digits are kept. A statement is accepted only if it matches one of them'], ['Does your business have standard pricing?', 'Yes: orders below your lowest standard price are held for review. No: choose whether to review every new order'], ['Standard prices', 'One per line: name, price. For example: Wedding package, 150000'], ['What can uploaders (sales) see?', 'Only their own orders and payments, or the whole team\'s'], ['How are orders numbered?', 'Uploader types their own order IDs, or Profitline creates them'], ['Storage', 'Profitline only, plus Google Sheet, plus your own system (API), or all three'], ['Owner approval above (₹)', 'Entries above this go to the owner. Limits flag, they never block'], ['Alert when an order collects more than (₹)', 'You are notified when an order collects more than this']],
      'Then open Team to add your people.'],
    ['order', 'New order', 'Uploader, Manager or Owner. Where: New order. Use it for a new customer; the first advance screenshot starts it.',
      [['Payment type', 'UPI, Bank transfer, Cheque, Cash or Card / Razorpay'], ['Screenshot', 'Drop the screenshot from the payment app, not a photo of the screen. Amount, transaction ID, date and phone number are read for you. Check every value'], ['Customer phone number', '10-digit mobile number'], ['Client name', 'As on the invoice'], ['Order ID', 'Your own order ID, or leave blank if Profitline numbers orders'], ['Total order value (₹)', 'The full agreed amount, not just this payment'], ['Product or service', 'Shown on the invoice, for example Wedding album'], ['Number of units', 'For example 2'], ['When will the customer pay the rest?', 'A complete payment plan (upload the quotation or Excel with dates), only the next payment date, or Skip']],
      'Select Submit for validation. A manager approves the order, which locks the total and creates the invoice.'],
    ['payment', 'Add payment', 'Uploader, Manager or Owner. Where: Add payment. Use it for a later instalment on an order that already exists.',
      [['Payment type', 'UPI, Bank transfer, Cheque, Cash or Card / Razorpay'], ['Screenshot', 'Drop it first. Amount, transaction ID, date and any order ID are read for you. Check them'], ['Customer phone number', '10-digit mobile number'], ['Order ID', 'The order this payment belongs to']],
      'Select Submit for validation. Cash is typed by hand and stays "to confirm" until a different person confirms it. The same transaction ID twice is refused. You can edit your own payment until it is validated.'],
    ['statement', 'Bank statement', 'Manager or Owner. Before you start: the owner has added the business bank account in Settings.',
      [['1. Download', 'The month\'s statement from your bank as Excel (.xlsx) or CSV. PDF is not supported yet'], ['2. Upload', 'Open Statement and drop the file'], ['3. Match', 'Each online payment is matched by transaction ID and marked validated'], ['4. Pending', 'Anything not found stays pending, never marked wrong. See Review, then Validation pending'], ['5. Invoices', 'Validated payments create their invoice. Open Invoices to view it or download the PDF']],
      'Credits on the statement with no payment record are listed so nothing is missed.'],
    ['team', 'Team and access', 'Owner. Where: Team. Fields for Add a person:',
      [['Name', 'Their full name'], ['Username', 'What they sign in with'], ['Password', 'At least 8 characters'], ['Role', 'Uploader, Manager or Owner'], ['Who can do what', 'Uploader: adds payments, sees own entries by default. Manager: sees all balances and orders, approves orders, confirms cash, reviews flagged entries, uploads statements. Owner: everything a manager does, plus people, settings and the Sheet or API connection'], ['Built-in checks', 'No one verifies their own entry. Every action is in the audit log']],
      'Stuck? Use the Feedback / Escalate button.']
  ];
  const cur = T.find(x => x[0] === tab) || T[0];
  const tabs = T.map(x => `<a href="#/help/${x[0]}" class="btn s${x[0] === cur[0] ? ' p' : ''}" style="margin:0 6px 6px 0">${esc(x[1])}</a>`).join('');
  const rows = cur[3].map(r => `<tr><td style="padding:10px 12px 10px 0;vertical-align:top;font-weight:600;width:34%;border-top:1px solid #e5e7eb">${esc(r[0])}</td><td style="padding:10px 0;vertical-align:top;border-top:1px solid #e5e7eb">${esc(r[1])}</td></tr>`).join('');
  return { active: '#/help', html: `<div class="head"><div><h1>Help</h1><div class="muted">What to enter in each field. Pick a topic.</div></div></div>
  <div style="margin-bottom:10px">${tabs}</div>
  <div class="card"><h2 style="margin-bottom:6px">${esc(cur[1])}</h2><div class="muted" style="margin-bottom:10px">${esc(cur[2])}</div><table style="width:100%;border-collapse:collapse"><tbody>${rows}</tbody></table><p style="margin-top:14px">${esc(cur[4])}</p></div>` };
}

async function viewTeam() {
  const { users } = await api('GET', 'users');
  const rows = users.map(u => `<div class="tr" style="min-width:560px"><div class="c1"><b>${esc(u.name)}</b><div class="muted" style="font-size:13px">${esc(u.username)}</div></div><div class="c" style="text-transform:capitalize">${esc(u.role)}</div><div class="c">${u.active ? '<span class="badge good">Active</span>' : '<span class="badge">Disabled</span>'}</div><div class="c1" style="display:flex;gap:6px;flex-wrap:wrap"><button class="btn s" data-act="userReset" data-id="${u.id}">Reset password</button>${u.role === 'uploader' ? `<button class="btn s" data-act="teamView" data-id="${u.id}" data-on="${u.teamView ? 1 : 0}">${u.teamView ? 'Team view: on' : 'Allow team view'}</button>` : ''}${u.id === S.user.id ? '' : `<button class="btn s ${u.active ? 'd' : ''}" data-act="userToggle" data-id="${u.id}" data-active="${u.active ? 1 : 0}">${u.active ? 'Disable' : 'Enable'}</button>`}</div></div>`).join('');
  return { active: '#/team', html: `<div class="head"><div><h1>Team</h1><div class="muted">Uploaders add payments. Managers see balances and confirm cash. Owners manage people and settings.</div></div></div>
  ${rolesCard()}<div class="grid2"><div class="card a"><div class="tbl"><div class="tr h" style="min-width:560px"><div class="c1">Person</div><div class="c">Role</div><div class="c">Status</div><div class="c1"></div></div>${rows}</div></div>
  <div class="card b"><h2 style="margin-bottom:12px">Add a person</h2><form id="uf"><div class="field"><label for="un1">Name</label><input id="un1" class="in" required></div><div class="field"><label for="uu">Username</label><input id="uu" class="in" autocapitalize="none" required></div><div class="field"><label for="up">Password <span class="opt">(at least 8 characters)</span></label><input id="up" type="password" class="in" autocomplete="new-password" required></div><div class="field"><label for="ur">Role</label><select id="ur" class="in"><option value="uploader">Uploader</option><option value="manager">Manager</option><option value="owner">Owner</option></select></div><div class="err" id="uerr" style="min-height:18px"></div><button class="btn p" type="submit">Add person</button></form></div></div>`,
    after() {
      document.getElementById('uf').addEventListener('submit', async e => {
        e.preventDefault(); const er = document.getElementById('uerr'); er.textContent = '';
        try { await api('POST', 'users', { name: document.getElementById('un1').value, username: document.getElementById('uu').value, password: document.getElementById('up').value, role: document.getElementById('ur').value }); toast('Person added'); render(); } catch (ex) { er.textContent = ex.message; }
      });
    } };
}

// ---------- actions ----------
const ACT = {
  menu(el) { const h = el.closest('header'); const o = h.classList.toggle('open'); el.setAttribute('aria-expanded', o ? 'true' : 'false'); },
  logout() { logout(); },
  split() { S.split = !S.split; render(); },
  async teamView(el) { const on = el.dataset.on === '1'; try { await api('POST', 'team-view/decide', { userId: el.dataset.id, allow: !on }); toast(on ? 'Team view turned off' : 'Team view allowed'); render(); } catch (ex) { toast(ex.message, true); } },
  async tvDecide(el) { try { await api('POST', 'team-view/decide', { requestId: el.dataset.id, allow: el.dataset.allow === '1' }); toast(el.dataset.allow === '1' ? 'Approved' : 'Rejected'); render(); } catch (ex) { toast(ex.message, true); } },
  async askTeamView() { const note = await ask({ title: 'Team view', label: 'Message to your manager and owner (optional)', text: 'You do not have access to the team view. Send a request, and your manager or owner can approve or reject it.', ok: 'Send request', required: false }); if (note === null || note === undefined || note === false) return; try { await api('POST', 'team-view/request', { note }); toast('Request sent'); } catch (ex) { toast(ex.message, true); } },
  back(el) { if (history.length > 1) history.back(); else go(el.dataset.fallback || '#/'); },
  newOrder() { const b = document.getElementById('newbox'); b.style.display = b.style.display === 'none' ? 'block' : 'none'; if (b.style.display === 'block') document.getElementById('oc').focus(); },
  async confirmCash(el) { const note = await ask({ title: 'Confirm cash received', label: 'Note (optional)', text: 'Confirm only if you have seen or received this cash.', ok: 'Confirm', required: false }); if (note === null) return; try { await api('POST', `payments/${el.dataset.id}/confirm-cash`, { note }); toast('Cash confirmed'); render(); } catch (ex) { toast(ex.message, true); } },
  async verify(el) { const note = await ask({ title: 'Verify by hand', label: 'How did you check it?', text: 'For example: seen in the bank app. Prefer uploading the bank statement.', ok: 'Mark verified', minLen: 5 }); if (!note) return; try { await api('POST', `payments/${el.dataset.id}/verify`, { note }); toast('Marked verified'); render(); } catch (ex) { toast(ex.message, true); } },
  async release(el) { try { await api('POST', `payments/${el.dataset.id}/release`, {}); toast('Kept: it now counts as awaiting verification'); render(); } catch (ex) { toast(ex.message, true); } },
  async reject(el) { const reason = await ask({ title: 'Reject this payment', label: 'Reason', ok: 'Reject', danger: true }); if (!reason) return; try { await api('POST', `payments/${el.dataset.id}/reject`, { reason }); toast('Payment rejected'); render(); } catch (ex) { toast(ex.message, true); } },
  showImg(el) { const { ov, close } = modal(`<img alt="Payment screenshot" src="${imgUrl(el.dataset.id)}"><div style="text-align:right;margin-top:12px"><button class="btn" data-x="1">Close</button></div>`); ov.addEventListener('click', e => { if (e.target.closest('[data-x]')) close(); }); },
  async closeOrder(el) {
    const code = el.dataset.code;
    try { const ok = await confirmBox({ title: 'Close ' + code + '?', text: 'This order is fully verified. Closing stops further payments being added.', ok: 'Close order' }); if (!ok) return; await api('POST', `orders/${encodeURIComponent(code)}/close`, {}); toast('Order closed'); render(); }
    catch (ex) {
      if (ex.status === 409 && ex.data && ex.data.canOverride) { const reason = await ask({ title: 'Close anyway?', text: ex.message + '. As owner you can close it with a written reason, which is recorded in the audit log.', label: 'Reason', ok: 'Close anyway', danger: true, minLen: 5 }); if (!reason) return; try { await api('POST', `orders/${encodeURIComponent(code)}/close`, { override: true, reason }); toast('Order closed'); render(); } catch (e2) { toast(e2.message, true); } }
      else toast(ex.message, true);
    }
  },
  async reopen(el) { try { await api('POST', `orders/${encodeURIComponent(el.dataset.code)}/reopen`, {}); toast('Order reopened'); render(); } catch (ex) { toast(ex.message, true); } },
  async editTotal(el) { const v = await ask({ title: 'Change order total', label: 'New total (₹)', text: 'The change is recorded in the audit log.', ok: 'Save', minLen: 1 }); if (!v) return; try { await api('PATCH', `orders/${encodeURIComponent(el.dataset.code)}`, { total: v.replace(/,/g, '') }); toast('Total updated'); render(); } catch (ex) { toast(ex.message, true); } },
  async rejectOrder(el) { const reason = await ask({ title: 'Reject this order', label: 'Reason', ok: 'Reject', danger: true }); if (!reason) return; try { await api('POST', `orders/${encodeURIComponent(el.dataset.code)}/reject`, { reason }); toast('Order rejected'); render(); } catch (ex) { toast(ex.message, true); } },
  async userToggle(el) { try { await api('PATCH', 'users/' + el.dataset.id, { active: el.dataset.active !== '1' }); render(); } catch (ex) { toast(ex.message, true); } },
  async bHide(el) { try { await api('POST', 'builder/exclude', { org: el.dataset.org, exclude: true }); render(); } catch (ex) { toast(ex.message, true); } },
  async bSub(el) { try { await api('POST', 'builder/subscription', { org: el.dataset.org, active: el.dataset.on === '1' }); render(); } catch (ex) { toast(ex.message, true); } },
  async pay(el) {
    try {
      const o = await api('POST', 'billing/checkout', { plan: el.dataset.plan, term: el.dataset.term });
      if (!window.Razorpay) await new Promise((ok, no) => { const s = document.createElement('script'); s.src = 'https://checkout.razorpay.com/v1/checkout.js'; s.onload = ok; s.onerror = () => no(new Error('Could not load the payment window. Check your connection.')); document.head.appendChild(s); });
      new window.Razorpay({ key: o.keyId, amount: o.amount, currency: o.currency, name: o.name, description: o.description, order_id: o.orderId, prefill: o.prefill, theme: { color: '#0F766E' },
        handler: async r => { try { const v = await api('POST', 'billing/verify', r); S.billing = v.billing; toast('Payment received. Your plan is on.'); render(); } catch (ex) { toast(ex.message, true); } } }).open();
    } catch (ex) { toast(ex.message, true); }
  },
  async subscribe(el) { try { const r = await api('POST', 'billing/subscribe', { plan: el.dataset.plan, term: el.dataset.term }); S.billing = r.billing; toast('Request sent. We will contact you with payment details.'); render(); } catch (ex) { toast(ex.message, true); } },
  async bShow(el) { try { await api('POST', 'builder/exclude', { org: el.dataset.org, exclude: false }); render(); } catch (ex) { toast(ex.message, true); } },
  async userReset(el) { const pw = await ask({ title: 'Reset password', label: 'New password (at least 8 characters)', ok: 'Reset', minLen: 8 }); if (!pw) return; try { await api('PATCH', 'users/' + el.dataset.id, { password: pw }); toast('Password reset'); } catch (ex) { toast(ex.message, true); } },
  async testSheet() { try { const r = await api('POST', 'settings/test-sheet'); toast(r.ok ? 'Test row added to your sheet' : (r.error || 'Could not add a row'), !r.ok); } catch (ex) { toast(ex.message, true); } },
  async testApi() { try { const r = await api('POST', 'settings/test-api'); const x = r.result; toast(x && x.ok ? 'Your system answered (' + x.status + ')' : 'Your system did not accept the call: ' + (x ? (x.status || x.error) : 'no result'), !(x && x.ok)); } catch (ex) { toast(ex.message, true); } },
};
document.addEventListener('click', e => { const t = e.target.closest('[data-act]'); if (t && ACT[t.dataset.act]) { if (t.tagName === 'A') { if (t.dataset.act === 'logout') e.preventDefault(); } ACT[t.dataset.act](t, e); } });

// ---------- router ----------
let rid = 0;
async function render() {
  const my = ++rid;
  const parts = (location.hash.replace(/^#\/?/, '') || '').split('/').filter(Boolean).map(decodeURIComponent);
  if (!S.health) { try { S.health = await api('GET', 'health'); } catch (e) { $app.innerHTML = `<div class="login"><div class="note bad">${esc(e.data && e.data.error ? e.data.error : 'Cannot reach the server. Please try again.')}</div></div>`; return; } }
  if (!S.tok) { const v = viewLogin(); $app.innerHTML = v.html; v.after(); return; }
  if (!S.user) { try { S.user = (await api('GET', 'me')).user; } catch (e) { return; } }
  const mgr = RANK[S.user.role] >= RANK.manager, owner = S.user.role === 'owner';
  const [a, b] = parts;
  let v;
  try {
    if (!a) { if (!mgr) return goReplace('#/home'); v = await viewDashboard(S.month); }
    else if (a === 'login') { return goReplace(mgr ? '#/' : '#/home'); }
    else if (a === 'home' && !mgr) v = await viewHome();
    else if (a === 'add') v = viewAdd();
    else if (a === 'new-order') v = await viewNewOrder();
    else if (a === 'mine') v = await viewMine();
    else if (a === 'invoices') v = await viewInvoices();
    else if (a === 'inbox') v = await viewInbox();
    else if (a === 'help') v = viewHelp(b);
    else if (a === 'subscribe') v = await viewSubscribe();
    else if (a === 'box') v = await viewBox();
    else if (a === 'feedback') v = await viewBox('feedback');
    else if (a === 'fix' && b) v = await viewFix(b);
    else if (!mgr) return goReplace('#/home');
    else if (a === 'orders') v = b ? await viewOrder(b) : await viewOrders();
    else if (a === 'payments') v = await viewPayments();
    else if (a === 'review') v = await viewReview();
    else if (a === 'statement') v = await viewStatement();
    else if (a === 'audit') v = await viewAudit();
    else if (a === 'builder' && S.user.builder) v = await viewBuilder();
    else if (a === 'team' && owner) v = await viewTeam();
    else if (a === 'settings' && owner) v = await viewSettings();
    else if (a === 'reports' && owner) v = await viewReports();
    else return goReplace('#/');
  } catch (ex) { if (my !== rid) return; v = { active: '', html: `<div class="note bad">${esc(ex.message)}</div><p><a class="btn" href="#/">Back to start</a></p>` }; }
  if (my !== rid || !S.user) return;
  if (!S.badgeLoaded) { S.badgeLoaded = true; loadBadges(); }
  if (!S.billingAt || Date.now() - S.billingAt > 60000) { // refresh in the background; redraw only when the trial state changed
    S.billingAt = Date.now();
    api('GET', 'billing').then(r => { const o = S.billing, n = r.billing; S.billing = n; if (!o || o.state !== n.state || o.daysLeft !== n.daysLeft) render(); }).catch(() => { /* the banner is a convenience */ });
  }
  if (S.billing && S.billing.state === 'expired' && S.user.role === 'owner' && !S.subShown && location.hash !== '#/subscribe') { S.subShown = true; return goReplace('#/subscribe'); }
  if (S.lastHash !== location.hash) S.setupAt = 0; // a new screen: re-check the set-up steps
  if (S.user.role === 'owner' && !S.setupDone && (!S.setupAt || Date.now() - S.setupAt > 60000)) { // set-up banner: refresh in the background so screens do not wait for it
    S.setupAt = Date.now();
    setupSteps().then(n => { const o = JSON.stringify((S.setupSteps || []).map(x => x.done)); S.setupSteps = n; if (n.every(x => x.done)) S.setupDone = true; if (o !== JSON.stringify(n.map(x => x.done))) render(); }).catch(() => { /* banner is a convenience */ });
  }
  if (my !== rid) return;
  $app.style.opacity = ''; $app.style.pointerEvents = '';
  $app.innerHTML = shell(v.active, v.html);
  if (S.lastHash !== location.hash) { window.scrollTo(0, 0); S.lastHash = location.hash; }
  if (v.after) v.after();
  document.title = 'Profitline';
  setupPrompt();
}
// First sign-in for the owner: a short "Set up your business" checklist, shown until the basics are filled in
async function setupSteps() {
  const [stR, usR] = await Promise.all([api('GET', 'settings'), api('GET', 'users')]), st = stR.settings, us = usR.users;
  const b = st.business || {};
  return [
    { done: !!((b.name || st.businessName) && b.address && b.gstRate && (b.taxId || b.taxNA) && (b.gstRate !== 'GST registered (regular)' || (b.gstMode && b.gstPct !== ''))), t: 'Business details', d: 'Name, address and GST or tax number (they print on invoices)', go: '#/settings' },
    { done: (st.accounts || []).length > 0, t: 'Bank accounts', d: 'Where your payments arrive, so bank statements can be matched', go: '#/settings' },
    { done: us.some(u => u.role !== 'owner' && u.active !== false), t: 'Add your team', d: 'Add the uploaders and managers who will use the app', go: '#/team' }
  ];
}
// A banner that stays on every page until the owner has finished the three set-up steps.
function trialBanner() {
  const b = S.billing; if (!b || !S.user || (b.state !== 'trial' && b.state !== 'expired')) return '';
  const owner = S.user.role === 'owner';
  if (b.state === 'expired') return `<div class="note bad" style="border-radius:0;text-align:center"><b>${b.renewal ? 'Your plan has ended.' : 'Your 3-day free trial has ended.'}</b> You can view everything, but adding and changing are paused. ${owner ? '<a class="btn s p" href="#/subscribe" style="margin-left:8px">Subscribe</a>' : 'Ask the owner to subscribe.'}</div>`;
  if (b.daysLeft > 5 && !owner) return '';
  return `<div class="note" style="border-radius:0;text-align:center;background:#EAF6F3">Free trial: <b>${b.daysLeft} day${b.daysLeft === 1 ? '' : 's'} left.</b> ${owner ? '<a class="btn s" href="#/subscribe" style="margin-left:8px">See plans and subscribe</a>' : ''}</div>`;
}
function setupBanner() {
  const st = S.setupSteps; if (!st || S.setupDone || !S.user || S.user.role !== 'owner') return '';
  const left = st.filter(x => !x.done); if (!left.length) return '';
  const pct = Math.round(100 * (st.length - left.length) / st.length);
  return `<div class="note warn" style="border-radius:0;display:flex;gap:14px;align-items:center;justify-content:center;flex-wrap:wrap;text-align:left"><span><b>Your business set-up is ${pct}% complete.</b> Get to 100% to start using the app. Still to do: ${left.map(x => esc(x.t.toLowerCase())).join(', ')}.</span><span aria-hidden="true" style="display:inline-block;width:120px;height:8px;border-radius:4px;background:#E3E6EA;overflow:hidden"><span style="display:block;height:100%;width:${pct}%;background:var(--acc,#0A7)"></span></span><a class="btn s p" href="${left[0].go}">Next: ${esc(left[0].t.toLowerCase())}</a><a class="btn s" href="#/help/setup">Help: what to enter</a></div>`;
}
async function setupPrompt() {
  if (S.setupChecked || !S.user || S.user.role !== 'owner') return;
  S.setupChecked = true;
  try { if (sessionStorage.getItem('pc_setup_seen') === '1') return; } catch (e) { /* storage blocked: show it */ }
  try {
    const steps = S.setupSteps || await setupSteps();
    if (steps.every(x => x.done)) return;
    try { sessionStorage.setItem('pc_setup_seen', '1'); } catch (e) { /* ignore */ }
    const nx = steps.findIndex(x => !x.done);
    const { ov, close } = modal(`<h2>Set up your business</h2><p class="muted">Three quick steps before your team starts. You can come back to any of them later.</p>
      <div style="display:flex;flex-direction:column;gap:10px;margin:14px 0">${steps.map((x, i) => `<a href="${x.go}" data-x="go" style="display:flex;gap:12px;align-items:flex-start;text-decoration:none;color:inherit;padding:10px 12px;border:1px solid var(--line,#e3e6ea);border-radius:10px"><span aria-hidden="true" style="font-weight:700;color:${x.done ? 'var(--acc)' : 'var(--mut,#667)'}">${x.done ? '✓' : (i + 1)}</span><span><b>${esc(x.t)}</b>${x.done ? ' <span class="muted">(done)</span>' : ''}<div class="muted" style="font-size:13px">${esc(x.d)}</div></span></a>`).join('')}</div>
      <div style="display:flex;gap:10px;justify-content:flex-end"><a class="btn" href="#/help/setup" data-x="go">Help: what to enter</a><button class="btn" data-x="no">Not now</button><a class="btn p" href="${steps[nx].go}" data-x="go">Start with: ${esc(steps[nx].t)}</a></div>`);
    ov.addEventListener('click', e => { const x = e.target.closest('[data-x]'); if (x) close(); });
  } catch (e) { /* the prompt is a convenience: never block the app */ }
}
window.addEventListener('hashchange', () => { S.badgeLoaded = false; render(); });
render();
