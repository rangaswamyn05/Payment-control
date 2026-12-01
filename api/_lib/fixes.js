'use strict';
// What was done about each piece of feedback, matched by its text. Applied once when the builder opens the Builder page.
module.exports = [
  { match: /after payments are validated still showing invoice error/i, at: '2026-11-30T10:27:00+05:30', commits: ['bb27213', 'cf8ad65', 'd82edec'], note: 'The invoice link now finds the order from the payment itself, creates a missing invoice record, and uses a link that works on the live site.' },
  { match: /unable to upload bank statement/i, at: '2026-11-30T10:16:00+05:30', commits: ['d455b24', '774c4de'], note: 'Kotak statements (an Amount column plus a Dr/Cr column) were reading the Dr/Cr column as the credit. Fixed, and any statement layout is now detected from its headings and data.' },
  { match: /did not read amount from the screenshot/i, at: '2026-11-30T21:28:00-05:00', commits: ['fde8e5a'], note: 'Amounts shown with a misread rupee sign or a badge (a tick read as &) are now read and offered for confirmation. Re-test on the live site is pending.' },
  { match: /screenshot was cleared but amount was not read/i, at: '2026-11-30T21:28:00-05:00', commits: ['fde8e5a'], note: 'Same reading fix: amounts with a misread rupee sign or badge are now read and offered for confirmation. Re-test on the live site is pending.' },
  { match: /ability to edit payments for users/i, at: '2026-11-30T09:40:00+05:30', commits: ['5d6f337'], note: 'Users can now edit their own payments and pending orders until they are validated or approved.' },
  { match: /use sample below/i, at: '2026-11-30T09:07:00+05:30', commits: ['8f4d055', 'dbcfef6'], note: 'A leftover "Use sample below" customer field is no longer shown on New order, orders or invoices.' },
];
