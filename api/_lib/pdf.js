'use strict';
// Minimal PDF writer: A4 pages, built-in Helvetica (no font files, no packages).
const W = { // Helvetica widths (1/1000 em), chars 32..126
  r: [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584],
  b: [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584],
};
// Standard fonts have no rupee sign, so it is written as "Rs."; other symbols are simplified.
const clean = s => String(s == null ? '' : s).replace(/₹/g, 'Rs. ').replace(/[×✕]/g, 'x').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...').replace(/\s+/g, ' ').replace(/[^\x20-\x7E]/g, '?').trim();
const esc = s => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
const width = (s, size, bold) => { const t = bold ? W.b : W.r; let w = 0; for (const c of s) w += t[c.charCodeAt(0) - 32] || 556; return w * size / 1000; };

function doc() {
  const pages = []; let cur = null;
  const api = {
    page() { cur = []; pages.push(cur); return api; },
    text(x, y, str, size = 10, opt = {}) { // y from the top of the page
      const s = clean(str); if (!s) return; const w = width(s, size, opt.bold);
      const px = opt.align === 'right' ? x - w : opt.align === 'center' ? x - w / 2 : x;
      const col = opt.color || [0, 0, 0];
      cur.push(`BT ${col.join(' ')} rg /${opt.bold ? 'F2' : 'F1'} ${size} Tf ${px.toFixed(2)} ${(842 - y).toFixed(2)} Td (${esc(s)}) Tj ET`);
    },
    line(x1, y, x2, wd = 0.6, gray = 0.8) { cur.push(`${gray} G ${wd} w ${x1} ${(842 - y).toFixed(2)} m ${x2} ${(842 - y).toFixed(2)} l S`); },
    wrap(str, size, maxW, bold) { // split a long line into lines that fit
      const words = clean(str).split(' ').filter(Boolean), out = []; let line = '';
      for (const w of words) { const t = line ? line + ' ' + w : w; if (width(t, size, bold) <= maxW || !line) line = t; else { out.push(line); line = w; } }
      if (line) out.push(line); return out;
    },
    width,
    build() {
      const objs = []; const add = s => { objs.push(s); return objs.length; };
      add('<< /Type /Catalog /Pages 2 0 R >>'); add('PLACEHOLDER');
      const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'), f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
      const kids = [];
      for (const p of pages) {
        const body = p.join('\n'), cid = add(`<< /Length ${Buffer.byteLength(body, 'latin1')} >>\nstream\n${body}\nendstream`);
        kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${cid} 0 R >>`));
      }
      objs[1] = `<< /Type /Pages /Kids [${kids.map(k => k + ' 0 R').join(' ')}] /Count ${kids.length} >>`;
      let out = '%PDF-1.4\n'; const off = [];
      objs.forEach((o, i) => { off.push(Buffer.byteLength(out, 'latin1')); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
      const xref = Buffer.byteLength(out, 'latin1');
      out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + off.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('') + `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
      return Buffer.from(out, 'latin1');
    },
  };
  return api;
}
module.exports = { doc, clean };
