// Extrait le mapping client -> commercial depuis le fichier ventes Excel
// (colonne "Commercial" renseignee pour 47 lignes) et l'affiche en JSON.
import * as XLSX from 'xlsx';
import * as fs from 'fs';

const buf = fs.readFileSync('upload/ventes-1795508581301.xlsx');
const wb = XLSX.read(buf, { type: 'buffer' });
const sheet = wb.Sheets[wb.SheetNames[0]];
const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { raw: false, defval: null });

const headers = Object.keys(rows[0]);
const clientCol = headers.find(h => h.trim().toLowerCase() === 'client');
const commCol = headers.find(h => h.trim().toLowerCase() === 'commercial');
console.log('Client col:', clientCol, '| Commercial col:', commCol);

// Mapping: client -> commercial (le commercial le plus frequent pour ce client)
const clientAgents = new Map<string, Map<string, number>>();
for (const r of rows) {
  const client = r[clientCol] ? String(r[clientCol]).trim() : '';
  const comm = r[commCol] ? String(r[commCol]).trim() : '';
  if (!client || !comm) continue;
  if (/^(total|totaux|somme)$/i.test(client)) continue;
  if (!clientAgents.has(client)) clientAgents.set(client, new Map());
  const m = clientAgents.get(client)!;
  m.set(comm, (m.get(comm) ?? 0) + 1);
}

const mapping: Record<string, string> = {};
for (const [client, counts] of clientAgents.entries()) {
  // Prend le commercial le plus frequent
  let best = '', bestN = 0;
  for (const [c, n] of counts.entries()) {
    if (n > bestN) { best = c; bestN = n; }
  }
  if (best) mapping[client] = best;
}

console.log(`\n${Object.keys(mapping).length} clients mappes:`);
for (const [c, a] of Object.entries(mapping).sort((x, y) => x[1].localeCompare(y[1]))) {
  console.log(`  ${a} <- ${c}`);
}

// Sauvegarde le mapping pour la migration
fs.writeFileSync('/home/z/my-project/scripts/client-agent-mapping.json', JSON.stringify(mapping, null, 2));
console.log('\nMapping sauvegarde dans scripts/client-agent-mapping.json');
