// Reads an Excel (.xlsx) file in the browser with no library: a zip of XML files.
(function () {
  const u16 = (b, o) => b[o] | (b[o + 1] << 8), u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  async function inflate(raw) {
    const ds = new DecompressionStream('deflate-raw'), w = ds.writable.getWriter(); w.write(raw); w.close();
    return new Uint8Array(await new Response(ds.readable).arrayBuffer());
  }
  async function unzip(buf) {
    const b = new Uint8Array(buf); let e = -1;
    for (let i = b.length - 22; i >= Math.max(0, b.length - 70000); i--) if (b[i] === 0x50 && b[i + 1] === 0x4b && b[i + 2] === 5 && b[i + 3] === 6) { e = i; break; }
    if (e < 0) throw new Error('Not an Excel file');
    const n = u16(b, e + 10); let p = u32(b, e + 16); const files = {};
    for (let k = 0; k < n; k++) {
      if (u32(b, p) !== 0x02014b50) break;
      const method = u16(b, p + 10), csize = u32(b, p + 20), nl = u16(b, p + 28), xl = u16(b, p + 30), cl = u16(b, p + 32), lo = u32(b, p + 42);
      const name = new TextDecoder().decode(b.subarray(p + 46, p + 46 + nl));
      files[name] = { method, csize, lo }; p += 46 + nl + xl + cl;
    }
    const get = async name => {
      const f = files[name]; if (!f) return null;
      const o = f.lo, start = o + 30 + u16(b, o + 26) + u16(b, o + 28), raw = b.subarray(start, start + f.csize);
      const out = f.method === 0 ? raw : await inflate(raw);
      return new TextDecoder().decode(out);
    };
    return { names: Object.keys(files), get };
  }
  const unesc = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (m, d) => String.fromCharCode(+d)).replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCharCode(parseInt(h, 16))).replace(/&amp;/g, '&');
  const colNo = ref => { const m = /^([A-Z]+)/.exec(ref); let n = 0; for (const ch of m[1]) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
  const p2 = n => String(n).padStart(2, '0');
  function serial(v) { // Excel serial day (1900 system) to "YYYY-MM-DD" or "YYYY-MM-DD HH:MM"
    const ms = Math.round((v - 25569) * 86400000), d = new Date(ms), t = Math.round((v % 1) * 1440);
    const day = `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
    return v % 1 > 0.0003 ? `${day} ${p2(Math.floor(t / 60) % 24)}:${p2(t % 60)}` : day;
  }
  async function parse(buf) {
    const z = await unzip(buf);
    const sst = [], sx = await z.get('xl/sharedStrings.xml');
    if (sx) for (const m of sx.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) sst.push(unesc([...m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(x => x[1]).join('')));
    const dateXf = new Set(), st = await z.get('xl/styles.xml');
    if (st) {
      const custom = {}; for (const m of st.matchAll(/<numFmt\b[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g)) custom[m[1]] = m[2];
      const isDate = id => (id >= 14 && id <= 22) || (id >= 45 && id <= 47) || (custom[id] && /[dmyhs]/i.test(custom[id].replace(/\[[^\]]*\]|"[^"]*"|\\./g, '')) && !/^(0|#)/.test(custom[id]));
      const cx = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(st);
      if (cx) [...cx[1].matchAll(/<xf\b[^>]*?numFmtId="(\d+)"/g)].forEach((m, i) => { if (isDate(+m[1])) dateXf.add(i); });
    }
    const wb = await z.get('xl/workbook.xml') || '', names = [...wb.matchAll(/<sheet\b[^>]*name="([^"]*)"/g)].map(m => unesc(m[1]));
    const sheetFiles = z.names.filter(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort((a, b) => parseInt(a.match(/(\d+)\.xml/)[1]) - parseInt(b.match(/(\d+)\.xml/)[1]));
    const sheets = [];
    for (let si = 0; si < sheetFiles.length; si++) {
      const xml = await z.get(sheetFiles[si]), rows = [];
      for (const rm of xml.matchAll(/<row\b[^>]*?(?<!\/)>([\s\S]*?)<\/row>/g)) {
        const row = [];
        for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const at = cm[1], inner = cm[2] || '', ref = /\br="([A-Z]+\d+)"/.exec(at); if (!ref) continue;
          const t = (/\bt="(\w+)"/.exec(at) || [])[1], s = (/\bs="(\d+)"/.exec(at) || [])[1];
          const vm = /<v>([\s\S]*?)<\/v>/.exec(inner); let val = '';
          if (t === 'inlineStr') val = unesc([...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(x => x[1]).join(''));
          else if (vm) { const raw = vm[1]; val = t === 's' ? (sst[+raw] || '') : t === 'str' || t === 'e' ? unesc(raw) : t === 'b' ? raw : (s !== undefined && dateXf.has(+s) && isFinite(+raw) ? serial(+raw) : String(+raw)); }
          row[colNo(ref[1])] = val;
        }
        const full = Array.from(row, v => v === undefined ? '' : v);
        if (full.some(x => String(x).trim())) rows.push(full);
      }
      sheets.push({ name: names[si] || 'Sheet' + (si + 1), rows });
    }
    return sheets;
  }

  // ---- old Excel (.xls, BIFF8 inside an OLE2 container) ----
  function cfbStream(buf) {
    const b = new Uint8Array(buf), sig = [0xD0, 0xCF, 0x11, 0xE0];
    if (!sig.every((x, i) => b[i] === x)) throw new Error('Not an Excel file');
    const ss = 1 << u16(b, 0x1E), ms = 1 << u16(b, 0x20), nFat = u32(b, 0x2C), dirStart = u32(b, 0x30), cutoff = u32(b, 0x38), mfStart = u32(b, 0x3C), nDif = u32(b, 0x48);
    let difat = []; for (let i = 0; i < 109; i++) { const v = u32(b, 0x4C + i * 4); if (v < 0xFFFFFFFA) difat.push(v); }
    let ds = u32(b, 0x44);
    for (let k = 0; k < nDif && ds < 0xFFFFFFFA; k++) { const o = 512 + ds * ss; for (let i = 0; i < ss / 4 - 1; i++) { const v = u32(b, o + i * 4); if (v < 0xFFFFFFFA) difat.push(v); } ds = u32(b, o + ss - 4); }
    const sec = n => b.subarray(512 + n * ss, 512 + (n + 1) * ss);
    const fat = []; for (const d of difat.slice(0, nFat)) { const x = sec(d); for (let i = 0; i < ss; i += 4) fat.push(u32(x, i)); }
    const chain = (start, f) => { const out = []; let n = start, g = 0; while (n < 0xFFFFFFFA && g++ < 1e6) { out.push(n); n = f[n]; } return out; };
    const cat = (parts, size) => { const o = new Uint8Array(parts.length * (parts[0] ? parts[0].length : 0)); let p = 0; for (const x of parts) { o.set(x, p); p += x.length; } return o.subarray(0, size); };
    const dir = cat(chain(dirStart, fat).map(sec), 1e9), ents = [];
    for (let i = 0; i + 128 <= dir.length; i += 128) { const nl = u16(dir, i + 64); const name = new TextDecoder('utf-16le').decode(dir.subarray(i, i + Math.max(0, nl - 2))); ents.push({ name, type: dir[i + 66], start: u32(dir, i + 116), size: u32(dir, i + 120) }); }
    const root = ents[0], wbk = ents.find(e => e.type === 2 && /^(Workbook|Book)$/i.test(e.name));
    if (!wbk) throw new Error('No workbook in this file');
    if (wbk.size >= cutoff) return cat(chain(wbk.start, fat).map(sec), wbk.size);
    const mini = cat(chain(root.start, fat).map(sec), root.size), mfat = []; for (const n of chain(mfStart, fat)) { const x = sec(n); for (let i = 0; i < ss; i += 4) mfat.push(u32(x, i)); }
    return cat(chain(wbk.start, mfat).map(n => mini.subarray(n * ms, (n + 1) * ms)), wbk.size);
  }
  const f64 = (b, o) => new DataView(b.buffer, b.byteOffset + o, 8).getFloat64(0, true);
  function rk(v) { let x; if (v & 2) x = v >> 2; else { const t = new DataView(new ArrayBuffer(8)); t.setUint32(4, (v & 0xFFFFFFFC) >>> 0, true); x = t.getFloat64(0, true); } return v & 1 ? x / 100 : x; }
  function parseXls(buf) {
    const b = cfbStream(buf), recs = [];
    for (let p = 0; p + 4 <= b.length;) { const id = u16(b, p), len = u16(b, p + 2); recs.push({ id, d: b.subarray(p + 4, p + 4 + len) }); p += 4 + len; }
    const sst = [], fmts = {}, xfs = []; let d1904 = false;
    const str16 = (d, o, n, wide) => wide ? new TextDecoder('utf-16le').decode(d.subarray(o, o + n * 2)) : Array.from(d.subarray(o, o + n), c => String.fromCharCode(c)).join('');
    // shared strings (may continue across CONTINUE records)
    const si = recs.findIndex(r => r.id === 0xFC);
    if (si >= 0) {
      const segs = [recs[si].d]; for (let k = si + 1; recs[k] && recs[k].id === 0x3C; k++) segs.push(recs[k].d);
      const uniq = u32(segs[0], 4); let sg = 0, pos = 8;
      const need = () => { while (sg < segs.length && pos >= segs[sg].length) { sg++; pos = 0; return true; } return false; };
      for (let i = 0; i < uniq && sg < segs.length; i++) {
        if (pos >= segs[sg].length) { sg++; pos = 0; if (sg >= segs.length) break; }
        let d = segs[sg]; const cch = u16(d, pos), fl = d[pos + 2]; pos += 3; let runs = 0, ext = 0;
        if (fl & 8) { runs = u16(d, pos); pos += 2; } if (fl & 4) { ext = u32(d, pos); pos += 4; }
        let wide = !!(fl & 1), out = '', left = cch;
        while (left > 0) {
          d = segs[sg]; if (pos >= d.length) { sg++; pos = 0; d = segs[sg]; if (!d) break; wide = !!(d[0] & 1); pos = 1; d = segs[sg]; }
          const avail = Math.floor((d.length - pos) / (wide ? 2 : 1)), take = Math.min(avail, left);
          out += str16(d, pos, take, wide); pos += take * (wide ? 2 : 1); left -= take;
        }
        let skip = runs * 4 + ext; while (skip > 0 && sg < segs.length) { const a = Math.min(skip, segs[sg].length - pos); pos += a; skip -= a; if (skip > 0) { sg++; pos = 0; } }
        sst.push(out);
      }
      void need;
    }
    for (const r of recs) { if (r.id === 0x41E) { const id = u16(r.d, 0), n = u16(r.d, 2), fl = r.d[4]; fmts[id] = str16(r.d, 5, n, !!(fl & 1)); } else if (r.id === 0xE0) xfs.push(u16(r.d, 2)); else if (r.id === 0x22) d1904 = !!u16(r.d, 0); }
    const isDate = id => (id >= 14 && id <= 22) || (id >= 45 && id <= 47) || (fmts[id] && /[dmyhs]/i.test(fmts[id].replace(/\[[^\]]*\]|"[^"]*"|\\./g, '')) && !/^(0|#)/.test(fmts[id]));
    const sheets = []; let cur = null, lastF = null;
    const put = (r, c, v) => { cur.rows[r] = cur.rows[r] || []; cur.rows[r][c] = v; };
    const num = (xf, v) => isDate(xfs[xf]) && isFinite(v) ? serial(d1904 ? v + 1462 : v) : String(v);
    let depth = 0;
    for (const { id, d } of recs) {
      if (id === 0x809) { depth++; if (depth > 1 || u16(d, 2) === 0x10) cur = { name: 'Sheet' + (sheets.length + 1), rows: [] }; else cur = null; continue; }
      if (id === 0x0A) { if (cur) { cur.rows = cur.rows.filter(Boolean).map(r => Array.from(r, v => v === undefined ? '' : v)).filter(r => r.some(x => String(x).trim())); sheets.push(cur); cur = null; } depth = Math.max(0, depth - 1); continue; }
      if (!cur) continue;
      if (id === 0xFD) put(u16(d, 0), u16(d, 2), sst[u32(d, 6)] || '');
      else if (id === 0x203) put(u16(d, 0), u16(d, 2), num(u16(d, 4), f64(d, 6)));
      else if (id === 0x27E) put(u16(d, 0), u16(d, 2), num(u16(d, 4), rk(u32(d, 6))));
      else if (id === 0xBD) { const r = u16(d, 0), c0 = u16(d, 2), c1 = u16(d, d.length - 2); for (let c = c0; c <= c1; c++) { const o = 4 + (c - c0) * 6; put(r, c, num(u16(d, o), rk(u32(d, o + 2)))); } }
      else if (id === 0x204) { const n = u16(d, 6), fl = d[8]; put(u16(d, 0), u16(d, 2), str16(d, 9, n, !!(fl & 1))); }
      else if (id === 0x06) { lastF = null; if (u16(d, 12) === 0xFFFF && d[6] === 0) lastF = [u16(d, 0), u16(d, 2)]; else if (u16(d, 12) !== 0xFFFF) put(u16(d, 0), u16(d, 2), num(u16(d, 4), f64(d, 6))); }
      else if (id === 0x207 && lastF) { const n = u16(d, 0), fl = d[2]; put(lastF[0], lastF[1], str16(d, 3, n, !!(fl & 1))); lastF = null; }
    }
    return sheets;
  }
  // bank "xls" downloads are often really an HTML table or plain text
  function htmlTable(txt) {
    const un = t => unesc(t.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim());
    const rows = [...txt.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(m => [...m[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(c => un(c[1]))).filter(r => r.some(x => x));
    return [{ name: 'Sheet1', rows }];
  }
  async function readAny(file) {
    const buf = await file.arrayBuffer(), b = new Uint8Array(buf, 0, Math.min(8, buf.byteLength));
    if (b[0] === 0x50 && b[1] === 0x4B) return parse(buf);
    if (b[0] === 0xD0 && b[1] === 0xCF) return parseXls(buf);
    const txt = new TextDecoder().decode(buf);
    if (/<table\b/i.test(txt)) return htmlTable(txt);
    return null; // plain text or CSV saved with an Excel name: caller reads it as text
  }
  if (typeof window !== "undefined") window.xlsxSheets = readAny;
  if (typeof module !== 'undefined') module.exports = { parse, parseXls, htmlTable };
})();
