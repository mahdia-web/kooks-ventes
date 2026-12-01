// Inspecte les en-têtes des fichiers Excel récents pour comprendre
// pourquoi l'agent est mal détecté (contient des montants).
import * as XLSX from 'xlsx';
import * as fs from 'fs';

const files = [
  'upload/export-1795434544738.xlsx',
  'upload/export-1795100361416.xlsx',
  'upload/export-1794823746264.xlsx',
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
    // 3 premieres lignes
    for (let i = 0; i < Math.min(3, rows.length); i++) {
      console.log(`  Ligne ${i}:`, JSON.stringify(rows[i]).slice(0, 400));
    }
    // Somme des montants
    const htCols = headers.filter(h => /ht/i.test(h));
    const ttcCols = headers.filter(h => /ttc/i.test(h));
    for (const c of [...htCols, ...ttcCols]) {
      const sum = rows.reduce((s, r) => s + (parseFloat(String(r[c]).replace(/\s/g,'').replace(',','.')) || 0), 0);
      console.log(`  Somme ${c}: ${sum.toFixed(2)}`);
    }
  } catch (e) {
    console.log('  Erreur:', (e as Error).message);
  }
}
