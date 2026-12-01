import * as XLSX from 'xlsx';
import * as fs from 'fs';

const files = [
  'upload/ventes-1795508581301.xlsx',
];

for (const f of files) {
  console.log(`\n=== ${f} ===`);
  try {
    const buf = fs.readFileSync(f);
    const wb = XLSX.read(buf, { type: 'buffer' });
    console.log('Sheets:', wb.SheetNames);
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { raw: false, defval: null });
    if (rows.length === 0) { console.log('  (vide)'); continue; }
    const headers = Object.keys(rows[0]);
    console.log('Headers:', headers);
    console.log('Nb lignes:', rows.length);
    for (let i = 0; i < Math.min(5, rows.length); i++) {
      console.log(`  Ligne ${i}:`, JSON.stringify(rows[i]).slice(0, 600));
    }
    // Lignes sans date / sans montant
    let noDate = 0, noAmount = 0;
    const dateCol = headers.find(h => /date/i.test(h));
    console.log('Colonne date:', dateCol);
    const htCol = headers.find(h => /ht/i.test(h) && !/total ac/i.test(h));
    console.log('Colonne HT:', htCol);
    for (const r of rows) {
      if (dateCol && (!r[dateCol] || String(r[dateCol]).trim() === '')) noDate++;
      if (htCol) {
        const v = r[htCol];
        if (!v || parseFloat(String(v).replace(/\s/g, '').replace(',', '.')) === 0) noAmount++;
      }
    }
    console.log(`Lignes sans date: ${noDate}, sans montant(0 ou vide): ${noAmount}`);
    // Somme HT
    if (htCol) {
      const sum = rows.reduce((s, r) => s + (parseFloat(String(r[htCol]).replace(/\s/g, '').replace(',', '.')) || 0), 0);
      console.log(`Somme ${htCol}: ${sum.toFixed(2)}`);
    }
  } catch (e) {
    console.log('  Erreur:', (e as Error).message);
  }
}
