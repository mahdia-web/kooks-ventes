import * as XLSX from 'xlsx';
import * as fs from 'fs';

// Reproduit la logique de mapping de /api/import/route.ts
const buf = fs.readFileSync('upload/ventes-1795508581301.xlsx');
const wb = XLSX.read(buf, { type: 'buffer' });
const sheet = wb.Sheets[wb.SheetNames[0]];

// Détecte la ligne d'en-tête (comme l'import)
let headerRowIdx = 0;
{
  const testRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { raw: false, defval: null });
  const headers = Object.keys(testRows[0]);
  console.log('Headers (test):', headers);
}

const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { raw: false, defval: null, range: headerRowIdx });
const headers = Object.keys(rows[0]);
console.log('Headers:', headers);

const normalize = (s: string) =>
  s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[''`]/g, '').trim();

const usedCols = new Set<string>();
const findCol = (patterns: string[]): string | null => {
  for (const p of patterns) {
    const pl = normalize(p);
    const found = headers.find((h) => {
      if (usedCols.has(h)) return false;
      const hl = normalize(h);
      return hl === pl || hl.includes(pl);
    });
    if (found) {
      usedCols.add(found);
      return found;
    }
  }
  return null;
};

const auto = {
  taux: findCol(['% MARGE COMMERCIALE', 'MARGE COMMERCIALE', 'TAUX']),
  commission: findCol(['MONTANT COMMISSION', 'COMMISSION']),
  bl: findCol(['NUMERO BL', 'N° BL', 'NUMERO', 'N BL', 'BON DE LIVRAISON', 'BL', 'RÉFÉRENCE', 'REFERENCE', 'REF']),
  agent: findCol(['COMMERCIAL', 'AGENT', 'REPRESENTANT', 'VENDEUR']),
  reference: findCol(['RÉFÉRENCE', 'REFERENCE', 'REF']),
  type: findCol(['TYPE', 'CANAL', 'CIRCUIT']),
  enseigne: findCol(['ENSEIGNE', 'CLIENT', 'MAGASIN']),
  date: findCol(['DATE']),
  ht: findCol(['MONTANT HT', 'CA HT', 'MT HT', 'HT']),
  ttc: findCol(['MONTANT TTC', 'CA TTC', 'MT TTC', 'TTC']),
  mois: null as string | null,
  annee: null as string | null,
};
console.log('Mapping:', auto);

// Pour la ligne AUCHAN MANDELIEU (BL 26000623), montre les valeurs
for (let i = 0; i < rows.length; i++) {
  if (String(rows[i]['Référence']) === '26000623') {
    console.log(`\nLigne ${i} (BL 26000623):`);
    console.log('  agent raw:', rows[i][auto.agent]);
    console.log('  ht raw:', rows[i][auto.ht]);
    console.log('  ttc raw:', rows[i][auto.ttc]);
    console.log('  enseigne raw:', rows[i][auto.enseigne]);
    console.log('  date raw:', rows[i][auto.date]);
    console.log('  bl raw:', rows[i][auto.bl]);
    console.log('  taux raw:', rows[i][auto.taux]);
    break;
  }
}
