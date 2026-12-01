// Simule la logique de /api/import/route.ts (detectOnly) sur le fichier ventes
// pour vérifier qu'il n'y a plus de faux positifs d'observations.
import * as XLSX from 'xlsx';
import * as fs from 'fs';

const buf = fs.readFileSync('upload/ventes-1795508581301.xlsx');
const wb = XLSX.read(buf, { type: 'buffer' });
const sheet = wb.Sheets[wb.SheetNames[0]];

// Détecte la ligne d'en-tête (comme l'import)
let headerRowIdx = 0;
const testRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { raw: false, defval: null });
const headers = Object.keys(testRows[0]);

const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { raw: false, defval: null, range: headerRowIdx });

const normalize = (s: string) =>
  s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[''`]/g, '').trim();

const usedCols = new Set<string>();
const findCol = (patterns: string[]): string | null => {
  for (const p of patterns) {
    const pl = normalize(p);
    const found = headers.find((h) => { if (usedCols.has(h)) return false; return normalize(h) === pl; });
    if (found) { usedCols.add(found); return found; }
  }
  for (const p of patterns) {
    const pl = normalize(p);
    const found = headers.find((h) => { if (usedCols.has(h)) return false; return normalize(h).includes(pl); });
    if (found) { usedCols.add(found); return found; }
  }
  return null;
};

const mapping = {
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
};
console.log('Mapping:', mapping);
console.log('agent =', mapping.agent, '(doit etre "Commercial", pas "Marge commerciale")');

const toStr = (v: unknown): string => (v ? String(v).trim() : '');
const toNum = (v: unknown): number => {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const cleaned = v.replace(/\s/g, '').replace(/€/g, '').replace(',', '.');
    const n = parseFloat(cleaned);
    return isNaN(n) ? 0 : n;
  }
  return 0;
};

let skippedNoDate = 0, skippedNoAmount = 0, skippedInvalid = 0, valid = 0, totalRow = 0, emptyRow = 0;
let agentNumeric = 0;

for (const row of rows) {
  const dateRaw = mapping.date ? row[mapping.date] : null;
  const blRaw = mapping.bl ? row[mapping.bl] : null;
  const enseigneRaw = mapping.enseigne ? row[mapping.enseigne] : null;
  const agentRaw = mapping.agent ? row[mapping.agent] : null;
  const htRaw = mapping.ht ? row[mapping.ht] : null;
  const ttcRaw = mapping.ttc ? row[mapping.ttc] : null;

  // Parsing date
  let date: Date | null = null;
  if (dateRaw instanceof Date) date = dateRaw;
  else if (typeof dateRaw === 'number') { const e = new Date(Date.UTC(1899, 11, 30)); date = new Date(e.getTime() + dateRaw * 86400000); }
  else if (typeof dateRaw === 'string' && dateRaw.trim()) {
    const t = dateRaw.trim();
    const m = t.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/);
    if (m) { const d = parseInt(m[1], 10); const mo = parseInt(m[2], 10); let y = parseInt(m[3], 10); if (y < 100) y += 2000; date = new Date(y, mo - 1, d); }
    else { const p = new Date(t); if (!isNaN(p.getTime())) date = p; }
  }

  const enseigneRaw2 = toStr(enseigneRaw);
  // Filtre TOTAL avant check date
  if (!enseigneRaw2 || /^(total|totaux|somme|grand total)$/i.test(enseigneRaw2)) { totalRow++; continue; }
  const isEmptyRow = !toStr(dateRaw) && !enseigneRaw2 && !toStr(htRaw) && !toStr(ttcRaw) && !toStr(blRaw);
  if (isEmptyRow) { emptyRow++; continue; }

  if (!date || isNaN(date.getTime()) || date.getFullYear() < 2020) { skippedNoDate++; continue; }

  const amountHT = toNum(htRaw);
  const amountTTC = toNum(ttcRaw);
  const finalHT = amountHT || (amountTTC ? amountTTC / 1.056 : 0);
  if (finalHT === 0 && !htRaw && !ttcRaw) { skippedNoAmount++; continue; }

  // Agent check
  const agent = toStr(agentRaw) || "KOOK'S";
  if (agent && /^-?\d/.test(agent)) agentNumeric++;

  valid++;
}

console.log('\n=== RESULTAT (simulation import) ===');
console.log(`Total lignes Excel: ${rows.length}`);
console.log(`Lignes TOTAL filtrees: ${totalRow}`);
console.log(`Lignes vides filtrees: ${emptyRow}`);
console.log(`Valides (a importer): ${valid}`);
console.log(`Sans date (signalees): ${skippedNoDate}`);
console.log(`Sans montant (signalees): ${skippedNoAmount}`);
console.log(`Invalides: ${skippedInvalid}`);
console.log(`Agent numerique (aurait ete bug): ${agentNumeric}`);
console.log('\nObservations qui s afficheraient:');
const obs: string[] = [];
if (skippedNoDate > 0) obs.push(`${skippedNoDate} sans date`);
if (skippedNoAmount > 0) obs.push(`${skippedNoAmount} sans montant`);
if (skippedInvalid > 0) obs.push(`${skippedInvalid} invalides`);
console.log(obs.length ? '  ' + obs.join(', ') : '  (aucune - propre)');
