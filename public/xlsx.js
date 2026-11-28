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
  if (typeof window !== "undefined") window.xlsxSheets = async file => parse(await file.arrayBuffer());
  if (typeof module !== 'undefined') module.exports = { parse };
})();
