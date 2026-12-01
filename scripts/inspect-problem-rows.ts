import * as XLSX from 'xlsx';
import * as fs from 'fs';

const buf = fs.readFileSync('upload/ventes-1795508581301.xlsx');
const wb = XLSX.read(buf, { type: 'buffer' });
const sheet = wb.Sheets[wb.SheetNames[0]];
const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { raw: false, defval: null });

console.log('=== Lignes sans date ===');
for (let i = 0; i < rows.length; i++) {
  const d = rows[i]['Date'];
  if (!d || String(d).trim() === '') {
    console.log(`Ligne ${i} (row index):`, JSON.stringify(rows[i]).slice(0, 700));
  }
}

console.log('\n=== Lignes sans montant HT (0 ou vide) ===');
for (let i = 0; i < rows.length; i++) {
  const v = rows[i]['Montant HT'];
  const n = v ? parseFloat(String(v).replace(/\s/g, '').replace(',', '.')) : 0;
  if (!v || n === 0) {
    console.log(`Ligne ${i}: Date=${rows[i]['Date']} Client=${rows[i]['Client']} Montant HT=${v} Ref=${rows[i]['Référence']}`);
  }
}

console.log('\n=== Lignes avec Montant HT negatif ===');
for (let i = 0; i < rows.length; i++) {
  const v = rows[i]['Montant HT'];
  const n = v ? parseFloat(String(v).replace(/\s/g, '').replace(',', '.')) : 0;
  if (n < 0) {
    console.log(`Ligne ${i}: Date=${rows[i]['Date']} Client=${rows[i]['Client']} Montant HT=${v} Ref=${rows[i]['Référence']}`);
  }
}

// Toutes les dates distinctes
const dates = new Set<string>();
for (const r of rows) { const d = r['Date']; if (d) dates.add(String(d)); }
console.log('\n=== Dates distinctes ===');
console.log(Array.from(dates).sort().join(', '));
