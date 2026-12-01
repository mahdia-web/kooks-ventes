import * as XLSX from 'xlsx';
import * as fs from 'fs';

const files = fs.readdirSync('upload').filter(f => /\.xlsx$/.test(f));
for (const f of files) {
  try {
    const buf = fs.readFileSync('upload/' + f);
    const wb = XLSX.read(buf, { type: 'buffer' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { raw: false, defval: null });
    if (!rows.length) continue;
    const headers = Object.keys(rows[0]);
    const dateCol = headers.find(h => /^(date|date d.*exp)/i.test(h.trim()));
    const htCol = headers.find(h => /^(montant ht|total ht|ca ht)$/i.test(h.trim())) || headers.find(h => /ht/i.test(h));
    if (!dateCol || !htCol) continue;
    const dates = new Set<string>();
    let sum = 0, n = 0;
    for (const r of rows) {
      const d = r[dateCol];
      if (d && String(d).trim()) dates.add(String(d).slice(0, 10));
      const v = r[htCol];
      if (v) {
        const x = parseFloat(String(v).replace(/\s/g, '').replace(',', '.'));
        if (!isNaN(x)) { sum += x; n++; }
      }
    }
    const ds = Array.from(dates).sort();
    if (ds.length > 0 && (ds[0].includes('2026-1') || ds[0].includes('/11/') || ds[0].includes('/12/'))) {
      console.log(`${f}: ${n} lignes, somme ${htCol}=${sum.toFixed(2)}, dates ${ds[0]}..${ds[ds.length - 1]} (${ds.length} dates)`);
    }
  } catch (e) { /* ignore */ }
}
