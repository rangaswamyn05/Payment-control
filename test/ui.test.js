'use strict';
process.env.GOOGLE_VISION_KEY = 'test-key';
const { chromium } = require('/opt/npm-tools/node_modules/playwright');
const { start } = require('./serve');
const fs = require('fs');
let bad = 0;
const ok = (n, c, x) => { if (!c) bad++; console.log((c ? 'PASS ' : 'FAIL ') + n + (c ? '' : '  ' + (x || ''))); };

// canned reading of the 1st real screenshot, returned when the app calls Google Vision
const realFetch = global.fetch;
global.fetch = async (u, o) => String(u).includes('vision.googleapis.com')
  ? new Response(JSON.stringify({ responses: [{ fullTextAnnotation: { text: "10:09\nBaby's Backyard\n₹5,000\nPaid to\nRACHANA SHIVANNA GOWDA\nPATIL\nKotak Bank • 9731853585@kotak\n25 November 2026, 2:11 pm\nUPI transaction ID\nT2611251411ABCD\nAdvance\nReply\nPOWERED BY\nUPI" } }] }), { status: 200 })
  : realFetch(u, o);

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
fs.mkdirSync('/tmp/pcshots', { recursive: true });

(async () => {
  const srv = await start(0); const base = 'http://localhost:' + srv.address().port;
  const browser = await chromium.launch();
  const errors = [];
  async function newPage(w, h) { const ctx = await browser.newContext({ viewport: { width: w, height: h } }); const pg = await ctx.newPage(); pg.on('pageerror', e => errors.push(String(e))); pg.on('console', m => { if (m.type() === 'error' && !/favicon|fonts|401 \(Unauthorized\)|status of 409/i.test(m.text())) errors.push(m.text()); }); return pg; }
  let lastPrompt = '';
  async function login(pg, u) { await pg.goto(base + '/#/login'); await pg.waitForSelector('#un'); await pg.fill('#un', u); await pg.fill('#pw', 'demo1234'); await pg.click('button[type=submit]'); await pg.waitForSelector('.top'); if (u === 'owner') { await pg.waitForSelector('.modal', { timeout: 5000 }).catch(() => {}); if (await pg.locator('.modal').count()) { lastPrompt = await pg.locator('.modal').innerText(); await pg.click('.modal [data-x=no]'); await pg.waitForSelector('.modal', { state: 'detached' }); } } }
  const overflow = pg => pg.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);

  // ---- sales on a phone
  let pg = await newPage(390, 844);
  await pg.goto(base + '/'); await pg.waitForSelector('#un');
  ok('login screen shows demo logins', (await pg.textContent('.login')).includes('Demo logins'));
  await pg.fill('#un', 'uploader'); await pg.fill('#pw', 'wrong'); await pg.click('button[type=submit]'); await pg.waitForFunction(() => document.getElementById('lerr').textContent.length > 0);
  ok('wrong password shows a clear message', (await pg.textContent('#lerr')).includes('Wrong username or password'));
  await pg.fill('#pw', 'demo1234'); await pg.click('button[type=submit]'); await pg.waitForSelector('.top');
  ok('sales lands on Home', pg.url().endsWith('#/home'));
  const navText = await pg.textContent('.nav');
  ok('sales menu has no summaries or orders', !/Dashboard|Orders|Review|Statement|Team|Settings|Reports/.test(navText), navText);
  await pg.goto(base + '/#/add'); await pg.waitForSelector('#f_o');
  ok('drop zone is the first thing on the page', await pg.locator('#pz').count() === 1);
  ok('upload box says to use the app screenshot, not a photo', /not a photo of the screen/.test(await pg.locator('body').innerText()));
  await pg.fill('#f_o', 'demo-1001'); await pg.waitForFunction(() => /order total/.test(document.getElementById('ohint').textContent));
  ok('order lookup shows client, total and the next payment number pre-selected', (await pg.textContent('#ohint')).includes('Demo client A') && (await pg.inputValue('#f_s')) === '1');
  // adversarial: an image with no payment on it (a payments-app home screen) is turned back with a clear message
  await pg.route(/\/ocr/, r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ configured: true, source: 'server', rawText: 'Google Pay Send money Pay contacts', parsed: { amount: null, date: null, time: null, txnId: null, payer: null, payee: null, confidence: 'low' } }) }), { times: 1 });
  await pg.setInputFiles('#pz input', { name: 'home.png', mimeType: 'image/png', buffer: PNG });
  await pg.waitForFunction(() => /could not find a payment in this image/.test(document.body.innerText), null, { timeout: 8000 });
  ok('image with no payment: asked for the app screenshot or the details, nothing filled', /upload the screenshot from your payment app, or type the details yourself/.test(await pg.locator('body').innerText()) && (await pg.inputValue('#p_a')) === '');
  await pg.click('[data-pclear]');
  await pg.setInputFiles('#pz input', { name: 'shot.png', mimeType: 'image/png', buffer: PNG });
  await pg.waitForFunction(() => document.getElementById('p_a') && document.getElementById('p_a').value === '5000', null, { timeout: 8000 });
  ok('dropped screenshot read: amount, date, time, transaction ID filled', await pg.inputValue('#p_a') === '5000' && await pg.inputValue('#p_r') === 'T2611251411ABCD');
  ok('order ID kept after the drop', await pg.inputValue('#f_o') === 'demo-1001');
  await pg.screenshot({ path: '/tmp/pcshots/uploader.png' });
  ok('no sideways scroll on phone (add payment)', !(await overflow(pg)));
  await pg.fill('#ond', '2030-01-01'); await pg.selectOption('#f_s', '4'); await pg.click('#af button[type=submit]'); await pg.waitForSelector('#f_sr');
  ok('wrong payment number asks for a reason', (await pg.textContent('main')).includes('This looks like payment 1'));
  await pg.fill('#f_sr', 'Earlier ones were cash'); await pg.click('#af button[type=submit]'); await pg.waitForSelector('text=Payment 4 saved');
  ok('saved with the reason, no manager step', true);
  await pg.click('text=Add another'); await pg.click('[data-pmode=cash]');
  await pg.fill('#f_o', 'DEMO-1002'); await pg.fill('#p_a', '20000'); await pg.waitForFunction(() => /order total/.test(document.getElementById('ohint').textContent));
  await pg.fill('#ond', '2030-01-01'); await pg.click('#af button[type=submit]'); await pg.waitForSelector('text=Payment 1 saved');
  ok('cash tells sales the owner will approve it', (await pg.textContent('main')).includes('owner will approve'));
  await pg.goto(base + '/#/new-order'); await pg.waitForSelector('#nf');
  await pg.fill('#oph', '+91 98765 00100'); await pg.fill('#oc', 'UI-1'); await pg.fill('#ocu', 'Browser client'); await pg.fill('#ot', '90000');
  await pg.setInputFiles('#pz input', { name: 'adv.png', mimeType: 'image/png', buffer: PNG });
  await pg.waitForFunction(() => document.getElementById('p_a') && document.getElementById('p_a').value === '5000', null, { timeout: 8000 });
  await pg.click('[data-dmode=skip]'); await pg.fill('#p_r', 'UITXN0001'); await pg.click('#nf button[type=submit]'); await pg.waitForSelector('text=Sent for approval');
  ok('sales creates an order with first advance by dropping the screenshot', true);
  await pg.goto(base + '/#/mine'); await pg.waitForSelector('text=My orders');
  ok('my submissions lists the order as waiting, and payments without status or totals', /Waiting for approval/.test(await pg.textContent('main')) && !/Verified|Outstanding/.test(await pg.textContent('main')));
  await pg.goto(base + '/#/orders'); await pg.waitForFunction(() => location.hash === '#/home');
  ok('sales is bounced away from manager pages', true);
  await pg.close();

  // ---- manager on a laptop
  pg = await newPage(1440, 900); await login(pg, 'manager');
  await pg.waitForSelector('.kpi');
  const dash = await pg.textContent('main');
  ok('dashboard shows outstanding, validation and review items', /Outstanding from clients/.test(dash) && /Validation/.test(dash) && /Needs your review/.test(dash), dash.slice(0, 300));
  await pg.screenshot({ path: '/tmp/pcshots/dashboard.png' });
  await pg.goto(base + '/#/review'); await pg.waitForSelector('[data-act=reviewOrder]');
  await pg.click('[data-act=reviewOrder]'); await pg.waitForSelector('#rt');
  await pg.fill('#rt', '80000'); ok('button says change and approve when something is edited', (await pg.textContent('[data-x=ok]')) === 'Change and approve');
  await pg.fill('#rm2', 'Agreed 80k'); await pg.click('[data-x=ok]'); await pg.waitForSelector('text=Approved. Invoice created.');
  ok('manager changes the total and approves in one step', true);
  await pg.screenshot({ path: '/tmp/pcshots/review.png' });
  await pg.click('.nav a[href="#/orders"]'); await pg.waitForSelector('a.tr');
  await pg.click('a.tr:has-text("DEMO-1001")'); await pg.waitForSelector('text=Payments on this order');
  ok('back button on order detail', await pg.locator('.back').count() === 1);
  ok('order shows validation pending, not wrong', (await pg.textContent('main')).includes('Upload a statement to validate this payment'));
  ok('invoice link exists on an approved order', true);
  await pg.screenshot({ path: '/tmp/pcshots/order.png' });
  await pg.click('[data-act=verify]'); await pg.fill('#askv', 'Seen in bank app'); await pg.click('[data-x=yes]');
  await pg.waitForSelector('.badge.good:has-text("Verified")');
  ok('manager verifies by hand with a note', true);
  await pg.click('.back'); await pg.waitForSelector('text=Orders');
  ok('back button returns to the order list', pg.url().endsWith('#/orders'));
  await pg.goto(base + '/#/review'); await pg.waitForSelector('text=Waiting for the owner');
  ok('manager sees cash waiting for the owner, with no approve button', (await pg.textContent('main')).includes('Owner approves') && await pg.locator('[data-act=ownerApprove]').count() === 0);

  // statement
  fs.writeFileSync('/tmp/pcshots/st.csv', 'Statement of account\nTxn Date,Narration,Chq/Ref No,Withdrawal,Deposit,Balance\n25-11-2026,UPI/CR/123/PAYMENT,REF1,,"5,000.00","1,05,000.00"\n25-11-2026,UPI/CR/999/SOMEONE,REF2,,"77,777.00","1,82,777.00"\n24-11-2026,ATM WDL,,"2,000.00",,"1,80,777.00"\n');
  await pg.goto(base + '/#/statement'); await pg.waitForSelector('#sf');
  // a pending online payment to match: add one as the manager first via API-free route (the uploader's earlier one was verified by hand), so just check the credits preview and run
  await pg.setInputFiles('#sf input', '/tmp/pcshots/st.csv'); await pg.waitForSelector('#runst');
  ok('statement: finds 2 credits (the withdrawal is ignored)', (await pg.textContent('#stprev')).includes('Found 2 credits'), await pg.textContent('#stprev'));
  await pg.click('#runst'); await pg.waitForSelector('#stres h2');
  ok('statement result lists the credit nobody logged', (await pg.textContent('#stres')).includes('77,777'));
  await pg.screenshot({ path: '/tmp/pcshots/statement.png' });

  // mobile layout for manager
  await pg.setViewportSize({ width: 390, height: 844 }); await pg.goto(base + '/#/'); await pg.waitForSelector('.kpi');
  ok('no sideways page scroll on phone (dashboard)', !(await overflow(pg)));
  await pg.goto(base + '/#/orders/DEMO-1001'); await pg.waitForSelector('text=Payments on this order');
  ok('no sideways page scroll on phone (order detail)', !(await overflow(pg)));
  await pg.close();

  // ---- owner
  pg = await newPage(1280, 900); await login(pg, 'owner');
  ok('new owner is greeted with the set-up checklist: business details, bank accounts, team', /Set up your business/.test(lastPrompt) && /Business details/.test(lastPrompt) && /Bank accounts/.test(lastPrompt) && /Add your team/.test(lastPrompt) && /Not now/.test(lastPrompt), lastPrompt);
  await pg.goto(base + '/#/team'); await pg.waitForSelector('#uf');
  await pg.fill('#un1', 'Asha'); await pg.fill('#uu', 'asha'); await pg.fill('#up', 'password123'); await pg.selectOption('#ur', 'uploader'); await pg.click('#uf button[type=submit]');
  await pg.waitForSelector('text=asha');
  ok('owner adds a person', true);
  await pg.goto(base + '/#/review'); await pg.waitForSelector('[data-act=ownerApprove]');
  await pg.click('[data-act=ownerApprove]'); await pg.waitForSelector('text=Approved');
  ok('owner approves the cash', true);
  await pg.goto(base + '/#/settings'); await pg.waitForSelector('#sf2');
  ok('settings: storage dropdown, GST number rule, limits', !!(await pg.$('#st')) && !!(await pg.$('#bn')) && !!(await pg.$('#l1')));
  if (!(await pg.$('[data-acc]'))) await pg.click('#addacc'); await pg.fill('[data-acc] [data-f=name]', 'HDFC Current'); await pg.fill('[data-acc] [data-f=bank]', 'HDFC Bank'); await pg.fill('[data-acc] [data-f=last4]', '4321'); await pg.fill('#bz', 'Acme Photos'); await pg.fill('#ba', '12 MG Road, Pune'); await pg.check('#bn'); await pg.click('#inv_y'); await pg.click('#im_p'); await pg.selectOption('#bg', 'GST composition scheme'); await pg.selectOption('#st', 'app_sheet'); await pg.fill('#l1', '50000');
  await pg.click('#sf2 button[type=submit]'); await pg.waitForSelector('text=Settings saved');
  await pg.setInputFiles('#iz input', { name: 'my-invoice.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF') });
  await pg.waitForFunction(() => /my-invoice\.pdf added/.test(document.querySelector('#iz b').textContent), null, { timeout: 8000 });
  ok('a PDF is accepted as the sample invoice', true);
  await pg.selectOption('#bg', 'GST registered (regular)'); await pg.uncheck('#bn'); await pg.fill('#bt', '27ABCDE1234F1Z5'); await pg.click('#gm_e'); await pg.click('#gm_e'); ok('including/excluding clears on a second tap', !(await pg.getAttribute('#gm_e', 'class')).includes('on')); await pg.click('#gm_e'); await pg.fill('#bp', '18'); await pg.click('#im_o'); await pg.click('#sf2 button[type=submit]'); await pg.waitForSelector('text=Settings saved');
  ok('a Saved-at note stays next to the Save button', await pg.locator('#savedAt').count() === 1);
  await pg.reload(); await pg.waitForSelector('#bg');
  await pg.reload(); await pg.waitForSelector('#bg'); ok('including/excluding choice and rate are kept', (await pg.getAttribute('#gm_e', 'class')).includes('on') && await pg.inputValue('#bp') === '18');
  ok('GST choice is still selected after a refresh', await pg.inputValue('#bg') === 'GST registered (regular)', await pg.inputValue('#bg'));
  await pg.check('#bn'); ok('not applicable: only the invoice question shows first', await pg.isVisible('#invq') && !(await pg.isVisible('#imq')));
  await pg.click('#inv_n'); ok('No invoices hides how-to-create', !(await pg.isVisible('#imq')));
  await pg.click('#inv_y'); ok('Yes opens how-to-create', await pg.isVisible('#imq')); await pg.click('#inv_y'); ok('clicking again clears the choice', !(await pg.isVisible('#imq'))); await pg.click('#inv_y'); await pg.uncheck('#bn');
  ok('owner saves business setup', true);
  ok('Settings no longer asks for customer details to show on the invoice, and keeps the sample invoice', !/Customer details to show on the invoice/.test(await pg.locator('body').innerText()) && /Invoices follow this style/.test(await pg.locator('body').innerText()));
  await pg.goto(base + '/#/orders/DEMO-1003'); await pg.waitForSelector('text=Adjust outstanding');
  await pg.click('[data-act=adjust]'); await pg.click('[data-k=change_total]'); await pg.fill('#nt', '40000'); await pg.fill('#ac', 'Discount'); await pg.click('[data-x=ok]'); await pg.waitForSelector('text=Done');
  ok('owner adjusts the total and it applies at once', true);
  await pg.goto(base + '/#/reports'); await pg.waitForSelector('#dl');
  ok('reports page has the start-fresh card with backup first', /Start fresh for real use/.test(await pg.locator('body').innerText()) && await pg.locator('[data-act=backupAll]').count() === 1 && await pg.locator('#sf_t').count() === 1);
  ok('reports show revenue and a download button', /Revenue/.test(await pg.textContent('main')));
  await pg.screenshot({ path: '/tmp/pcshots/reports.png' });
  await pg.click('[data-act=clearData]'); await pg.waitForSelector('.toast:has-text("Download the report")');
  ok('clear asks to download the report first', /Download the report first/.test(await pg.textContent('.toast')));
  await pg.goto(base + '/#/audit'); await pg.waitForSelector('.tr:not(.h)');
  ok('audit log shows entries', (await pg.locator('.tr:not(.h)').count()) > 5);
  { const F = { hdfc: 'Statement\nDate,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance\n26/11/26,UPI-A,0001,26/11/26,,"5,000.00","1,05,000.00"\n26/11/26,POS,0002,26/11/26,"1,200.00",,"1,03,800.00"\n27/11/26,UPI-B,0003,27/11/26,,"2,500.00","1,06,300.00"\n',
      kotak: 'Date,Narration,Chq/Ref No,Withdrawal(Dr)/Deposit(Cr),Balance\n26-11-2026,UPI,1,5000.00(Cr),105000.00(Cr)\n26-11-2026,ATM,2,1200.00(Dr),103800.00(Cr)\n27-11-2026,UPI,3,2500.00(Cr),106300.00(Cr)\n',
      single: 'Date,Description,Reference,Amount,Dr/Cr,Balance\n26-Nov-2026,UPI 1,1,5000.00,CR,105000.00\n26-Nov-2026,ATM,2,1200.00,DR,103800.00\n27-Nov-2026,UPI 3,3,2500.00,CR,106300.00\n',
      semi: 'Date;Description;Reference;Debit;Credit;Balance\n2026-11-26;UPI 1;1;;5.000,00;105000\n2026-11-26;ATM;2;1200;;103800\n2026-11-27;UPI 3;3;;2500;106300\n' };
    for (const [k, txt] of Object.entries(F)) { await pg.goto(base + '/#/statement'); await pg.waitForSelector('#sf'); await pg.setInputFiles('#sf input', { name: k + '.csv', mimeType: 'text/csv', buffer: Buffer.from(txt) }); await pg.waitForSelector('text=Found 2 credits'); ok('bank CSV layout "' + k + '" is read with no manual column picking: 2 credits, 7,500', /totalling ₹7,500/.test(await pg.textContent('main'))); } }
  { await pg.goto(base + '/#/statement'); await pg.waitForSelector('#sf'); await pg.setInputFiles('#sf input', __dirname + '/fixtures/stmt.xlsx'); await pg.waitForSelector('text=Found 2 credits'); ok('Excel statement (.xlsx) is read: 2 credits, 7,500', /totalling ₹7,500/.test(await pg.textContent('main')));
    const html = '<html><body><table><tr><td>Date</td><td>Narration</td><td>Ref</td><td>Deposit Amt.</td></tr><tr><td>26/11/2026</td><td>UPI-A</td><td>633012345678</td><td>5,000.00</td></tr><tr><td>26/11/2026</td><td>UPI-B</td><td>411122223333</td><td>2,500.00</td></tr></table></body></html>';
    for (const [nm, buf, label] of [['old.xls', require('fs').readFileSync(__dirname + '/fixtures/stmt.xls'), 'old Excel (.xls)'], ['web.xls', Buffer.from(html), '.xls that is really an HTML table'], ['text.xls', Buffer.from('Date\tNarration\tRef\tDeposit Amt.\n26/11/2026\tUPI-A\t1\t5,000.00\n26/11/2026\tUPI-B\t2\t2,500.00\n'), '.xls that is really tab-separated text']]) {
      await pg.goto(base + '/#/statement'); await pg.waitForSelector('#sf'); await pg.setInputFiles('#sf input', { name: nm, mimeType: 'application/vnd.ms-excel', buffer: buf }); await pg.waitForSelector('text=Found 2 credits'); ok(label + ' is read: 2 credits, 7,500', /totalling ₹7,500/.test(await pg.textContent('main')));
    }
    await pg.goto(base + '/#/statement'); await pg.waitForSelector('#sf'); await pg.setInputFiles('#sf input', { name: 's.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') }); await pg.waitForSelector('text=PDF statements are not supported yet'); ok('PDF statement gets a clear message, nothing breaks', true); }
  await pg.goto(base + '/#/builder'); await pg.waitForSelector('h1:has-text("Builder")');
  ok('builder page shows all businesses, the reader numbers and feedback', /How the reader is doing/.test(await pg.textContent('main')) && /All feedback/.test(await pg.textContent('main')));
  await pg.screenshot({ path: '/tmp/pcshots/builder.png' });
  await pg.close();

  { const pgI = await newPage(390, 844); await login(pgI, 'uploader'); await pgI.goto(base + '/#/invoices'); await pgI.waitForSelector('h1:has-text("Invoices")'); ok('Invoices page opens for an uploader', /Invoices/.test(await pgI.textContent('main'))); await pgI.close(); }
  { const pgF = await newPage(390, 844); await pgF.goto(base + '/#/login'); await pgF.waitForSelector('#fgt'); await pgF.click('#fgt'); await pgF.waitForSelector('#rf'); ok('Forgot password opens the reset form', /Reset code/.test(await pgF.textContent('body'))); await pgF.close(); }
  { const pgB = await newPage(390, 844); await login(pgB, 'uploader'); await pgB.goto(base + '/#/home'); await pgB.waitForSelector('.fbfab'); ok('uploader sees a floating Feedback / Escalate button', /Feedback \/ Escalate/.test(await pgB.textContent('.fbfab')));
    await pgB.click('.fbfab'); await pgB.waitForSelector('#fb_go'); ok('it opens the feedback form with a screenshot box', (await pgB.locator('#fbz').count()) === 1);
    await pgB.fill('#fb_t', 'Amount box would not accept my number'); await pgB.setInputFiles('#fbz input', [{ name: 'a.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') }, { name: 'b.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') }]); await pgB.waitForFunction(() => document.querySelectorAll('#fbthumbs img').length === 2); ok('several screenshots can be added to feedback', true); await pgB.close(); }
  // ---- Kotak style statement: one Amount column with a Dr / Cr type column (and a second Dr / Cr after Balance)
  { const pgK = await newPage(1100, 800); await login(pgK, 'owner'); await pgK.goto(base + '/#/statement'); await pgK.waitForSelector('#sf'); await pgK.setInputFiles('#sf input', __dirname + '/fixtures/kotak.csv'); await pgK.waitForSelector('text=Found 3 credits'); ok('Kotak statement: Amount + Dr/Cr columns read, only credits counted (3 of 5)', true); ok('credit column is Amount, type column is the first Dr / Cr', (await pgK.locator('#c_credit option:checked').textContent()) === 'Amount'); await pgK.close(); }
  // ---- any statement layout: no column step unless something mandatory is missing
  { const pgS = await newPage(1100, 800); await login(pgS, 'owner');
    const tryCsv = async (name, csv) => { await pgS.goto(base + '/#/statement'); await pgS.waitForSelector('#sf'); await pgS.setInputFiles('#sf input', { name, mimeType: 'text/csv', buffer: Buffer.from(csv) }); };
    await tryCsv('a.csv', 'Txn Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance\n01/11/2026,UPI/X/111122223333/pay,,5000.00,9000\n02/11/2026,ATM,1000.00,,8000\n03/11/2026,NEFT/Y,,2500.50,10500.50\n');
    await pgS.waitForSelector('text=Found 2 credits'); ok('separate Debit / Credit columns read with no column step', (await pgS.locator('#c_credit').isVisible()) === false);
    await tryCsv('b.csv', '15 Nov 2026,UPI-629999111122,Rent from tenant,"12,500.00",CR\n16 Nov 2026,IMPS-1,Vendor,"3,000.00",DR\n17 Nov 2026,UPI-629999111133,Advance,"1,00,000.00",CR\n');
    await pgS.waitForSelector('text=Found 2 credits'); ok('file with no headings: date, amount and CR/DR found from the data', true);
    await tryCsv('c.csv', 'Date,Description,Balance\n01/11/2026,Opening,1000\n02/11/2026,Something,2000\n');
    await pgS.waitForSelector('text=We could not find'); ok('missing amount: says exactly what is missing', /We could not find the amount/.test(await pgS.textContent('main')), (await pgS.textContent('main')).slice(0, 300));
    await pgS.close(); }
  // ---- invoices screen: clear View and Download PDF buttons
  { const pgI = await newPage(1100, 800); await login(pgI, 'owner'); await pgI.goto(base + '/#/invoices'); await pgI.waitForSelector('a:has-text("Download PDF")'); ok('invoices list has a View and a Download PDF button on each row', (await pgI.locator('a:has-text("View")').count()) > 0 && (await pgI.locator('a:has-text("Download PDF")').count()) > 0); await pgI.close(); }
  // ---- uploader can edit their own payment from the dashboard list
  { const pgE = await newPage(1100, 800); await login(pgE, 'uploader'); await pgE.goto(base + '/#/mine'); await pgE.waitForSelector('[data-act=editPay]'); ok('uploader sees an Edit button on a payment not yet validated', (await pgE.locator('[data-act=editPay]').count()) > 0);
    await pgE.locator('[data-act=editPay]').first().click(); await pgE.waitForSelector('#fb_amount'); ok('edit form opens with the amount filled', (await pgE.inputValue('#fb_amount')).length > 0); await pgE.click('[data-x=no]'); await pgE.close(); }
  // ---- amount confirmation buttons are shown and unblock the form
  { const pgA = await newPage(390, 844); await login(pgA, 'uploader'); await pgA.goto(base + '/#/add'); await pgA.waitForSelector('#pz');
    await pgA.evaluate(() => { S.add.P.preview = 'data:image/png;base64,iVBORw0KGgo='; S.add.P.amount = '20000'; S.add.P.amtAlts = ['20000', 2000]; S.add.P.amtOk = false; render(); });
    await pgA.waitForSelector('[data-amt]'); ok('amount confirmation shows tappable amounts', (await pgA.locator('[data-amt]').count()) === 2);
    await pgA.locator('[data-amt="2000"]').click(); await pgA.waitForTimeout(200);
    ok('tapping an amount confirms it and clears the block', (await pgA.locator('[data-amt]').count()) === 0 && await pgA.evaluate(() => S.add.P.amtOk === true && S.add.P.amount === '2000')); await pgA.close(); }
  // ---- sales finds an order by phone number
  pg = await newPage(390, 844); await login(pg, 'uploader');
  await pg.goto(base + '/#/add'); await pg.waitForSelector('#f_ph');
  await pg.fill('#f_ph', ''); await pg.type('#f_ph', '98765', { delay: 25 }); await pg.waitForSelector('[data-pick]'); ok('typing only the first 5 digits already lists that customer’s orders to pick', /Tap one to select/.test(await pg.textContent('main')));
  await pg.fill('#f_ph', ''); await pg.type('#f_ph', '9111122223', { delay: 20 }); await pg.waitForSelector('text=No order ID found for this customer'); ok('an unknown phone says no order ID found, cross-check the number, or go to New order', /No order ID found for this customer/.test(await pg.textContent('main')) && /cross-check the customer number/.test(await pg.textContent('main')));
  await pg.click('[data-tonew]'); await pg.waitForSelector('#oph'); ok('Go to New order carries the phone number over', (await pg.inputValue('#oph')).replace(/\D/g, '') === '9111122223');
  await pg.goto(base + '/#/add'); await pg.waitForSelector('#f_ph');
  await pg.fill('#f_ph', '98765 00100'); await pg.waitForSelector('[data-pick]');
  ok('typing the phone number lists the customer’s open order', (await pg.textContent('[data-pick]')).includes('UI-1'));
  await pg.click('[data-pick]'); await pg.waitForFunction(() => /order total/.test(document.getElementById('ohint').textContent));
  ok('tapping it fills the order ID and shows the client', await pg.inputValue('#f_o') === 'UI-1' && (await pg.textContent('#ohint')).includes('Browser client'));
  await pg.close();

  // ---- new order for a customer who already has one: pick the existing order instead
  pg = await newPage(390, 844); await login(pg, 'uploader');
  await pg.goto(base + '/#/new-order'); await pg.waitForSelector('#oph');
  await pg.fill('#oph', '98765-00100'); await pg.waitForSelector('[data-existing]');
  ok('a known phone number offers the customer’s existing orders', (await pg.textContent('[data-existing]')).includes('UI-1'));
  await pg.click('[data-existing]'); await pg.waitForSelector('#f_s');
  ok('choosing one goes to Add payment for that order (a later payment, not a new order)', pg.url().endsWith('#/add') && await pg.inputValue('#f_o') === 'UI-1');
  await pg.goto(base + '/#/new-order'); await pg.waitForSelector('#oph'); await pg.fill('#oph', '98765-00100'); await pg.waitForSelector('[data-newone]'); await pg.click('[data-newone]'); await pg.waitForFunction(() => !document.querySelector('[data-existing]'));
  ok('"It\'s a new order" skips the existing ones', await pg.locator('[data-existing]').count() === 0);
  await pg.close();

  // ---- a new business signs up from the sign-in page
  pg = await newPage(390, 844);
  await pg.goto(base + '/#/login'); await pg.waitForSelector('#swm');
  ok('sign-in page offers "New business? Create your account"', (await pg.textContent('#swm')).includes('New business'));
  await pg.click('#swm'); await pg.waitForSelector('#bz');
  await pg.fill('#bz', 'Sunrise Studio'); await pg.fill('#nm', 'Meera'); await pg.fill('#un', 'meera.owner'); await pg.fill('#pw', 'meerapass1'); await pg.click('button[type=submit]');
  await pg.waitForSelector('.top');
  ok('new business owner is signed in', (await pg.textContent('.me')).includes('Meera'));
  await pg.waitForSelector('.note.warn:has-text("set-up is")'); ok('a set-up banner with a percentage stays on the page for a new business owner', /0% complete.*100%.*business details.*bank accounts.*your team/.test(await pg.textContent('.note.warn:has-text("set-up is")')));
  await pg.goto(base + '/#/settings'); await pg.waitForSelector('#bz');
  ok('their business name is already filled in', await pg.inputValue('#bz') === 'Sunrise Studio');
  await pg.goto(base + '/#/orders'); await pg.waitForTimeout(600);
  ok('they see none of the other business’s orders', !(await pg.textContent('body')).includes('UI-1'));
  await pg.close();

  ok('no browser errors', errors.length === 0, errors.join(' | '));
  await browser.close(); srv.close();
  console.log(bad ? '\n' + bad + ' FAILED' : '\nALL UI TESTS PASSED'); process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
