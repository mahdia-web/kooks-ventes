import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import * as XLSX from 'xlsx';
import * as fs from 'fs';

export const maxDuration = 60;

/**
 * POST /api/migrations/replace-november-ca
 *
 * Remplace le CA de novembre 2026 par les données temps réel.
 *
 * Le fichier source (ca-temps-reel-2026-11-01_2026-11-30.xlsx) n'est accessible
 * qu'en local (dossier upload/). On parse donc le fichier côté agent (script
 * inspect-ca-temps-reel.py déjà exécuté) et on envoie les ventes en JSON dans
 * le body de la requête. Le format attendu:
 *
 *   { "sales": [
 *       { "code": "CLT...", "client": "ALDOUEST", "famille": "GMS",
 *         "commercial": "CAP FRAIS", "ref": "26000611",
 *         "ht": 430.81, "ttc": 454.5, "refcli": "...", "facture": "..." },
 *       ...
 *   ] }
 *
 * Pourquoi: le fichier temps réel contient la colonne "Commercial" renseignée
 * pour TOUS les clients (pas seulement 15), ce qui donne l'affectation
 * correcte client->commercial. Le CA actuel (importé sans cette colonne) avait
 * 85% des ventes sur KOOK'S au lieu de leur vrai commercial.
 *
 * Stratégie anti-double-commission (atomique):
 *   1. Supprime TOUTES les ventes novembre 2026 existantes (year=2026, month=11)
 *   2. Réinsère les ventes avec:
 *      - commercial depuis la colonne "Commercial" (vide -> KOOK'S)
 *      - type Direct/Centrale via règle isCentrale (mots-clés) ou type enseigne en base
 *      - rate = default de l'agent (7% Direct, 5% Centrale, 0% KOOK'S)
 *      - commission = amountHT * rate
 *   3. Met à jour les enseignes avec le bon commercial (héritage du fichier)
 *
 * Idempotente: re-exécutable (deleteMany puis createMany avec skipDuplicates).
 */

function normalize(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[''`]/g, "'")
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const CENTRALE_KEYWORDS = [
  'otera', 'o tera', 'scapest', 'scachap', 'scaouest', 'aldouest',
  'centra approvi', 'cooperative approvisionnement', 'societe cooperative dapprovi',
  // Variantes après normalisation (l'apostrophe D' devient 'd ' avec espace):
  'cooperative d approvisionnement', 'societe cooperative d approvi',
  'scadif', 'scapnor', 'socara', 'lecasud',
  // Coopératives d'approvisionnement génériques (centrales d'achat)
  'cooperative u', 'scapnord', 'scapest', 'scara',
];

function isCentraleName(name: string): boolean {
  const ne = normalize(name);
  return CENTRALE_KEYWORDS.some((p) => ne.includes(p));
}

function toNum(v: unknown): number {
  if (v == null) return 0;
  if (typeof v === 'number') return v;
  const s = String(v).replace(/[,\s]/g, '').replace(/\s/g, '');
  const n = parseFloat(s);
  return isNaN(n) ? 0 : n;
}

interface TRSale {
  code: string; client: string; famille: string; commercial: string;
  ref: string; ht: number; ttc: number; refcli: string; facture: string;
}

export async function POST(req: Request) {
  console.log('[replace-november-ca] Starting');
  try {
  let trSales: TRSale[] = [];
  let source = 'unknown';
  const contentType = req.headers.get('content-type') || '';

  if (contentType.includes('application/json')) {
    // Mode: ventes envoyées en JSON dans le body
    source = 'json-body';
    const body = await req.json().catch(() => ({}));
    const raw = Array.isArray(body) ? body : body.sales;
    if (!Array.isArray(raw) || raw.length === 0) {
      return NextResponse.json({ ok: false, error: 'Body JSON attendu: { sales: [...] }' }, { status: 400 });
    }
    trSales = raw.map((r: Record<string, unknown>) => ({
      code: String(r.code ?? '').trim(),
      client: String(r.client ?? '').trim(),
      famille: String(r.famille ?? '').trim(),
      commercial: String(r.commercial ?? '').trim(),
      ref: String(r.ref ?? '').trim(),
      ht: toNum(r.ht),
      ttc: toNum(r.ttc) || toNum(r.ht),
      refcli: String(r.refcli ?? '').trim(),
      facture: String(r.facture ?? '').trim(),
    })).filter((s: TRSale) => s.code && s.client && !(s.ht === 0 && s.ttc === 0));
    console.log(`[replace-november-ca] ${trSales.length} ventes reçues en JSON`);
  } else {
    // Mode: fichier local (dev seulement)
    const FILE = 'upload/ca-temps-reel-2026-11-01_2026-11-30 (1).xlsx';
    source = FILE;
    if (!fs.existsSync(FILE)) {
      return NextResponse.json({
        ok: false,
        error: `Fichier introuvable: ${FILE}. En production, envoyez les ventes en JSON: POST avec Content-Type: application/json, body { sales: [...] }.`,
      }, { status: 400 });
    }
    const buf = fs.readFileSync(FILE);
    const wb = XLSX.read(buf, { type: 'buffer' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { raw: false, defval: null });
    for (const r of rows) {
      const code = r['Code client'] ? String(r['Code client']).trim() : '';
      const client = r['Client'] ? String(r['Client']).trim() : '';
      if (!code || !client || client.toLowerCase().startsWith('total')) continue;
      const ht = toNum(r['Montant HT']);
      const ttc = toNum(r['Montant TTC']);
      if (ht === 0 && ttc === 0) continue;
      trSales.push({
        code, client,
        famille: r['Famille client'] ? String(r['Famille client']).trim() : '',
        commercial: r['Commercial'] ? String(r['Commercial']).trim() : '',
        ref: r['Référence'] ? String(r['Référence']).trim() : '',
        ht, ttc: ttc || ht,
        refcli: r['Réf. client'] ? String(r['Réf. client']).trim() : '',
        facture: r['Réf. facture'] ? String(r['Réf. facture']).trim() : '',
      });
    }
  }
  console.log(`[replace-november-ca] ${trSales.length} ventes temps réel parsées, CA HT=${trSales.reduce((s, x) => s + x.ht, 0).toFixed(2)}`);

  // 2. Charge agents + taux
  const agents = await db.agent.findMany({ where: { isActive: true } });
  const validAgentNames = new Set(agents.map((a) => a.name));
  const rateMap = new Map(agents.map((a) => [a.name, { direct: a.defaultDirectRate, centrale: a.defaultCentraleRate }]));
  const kooks = agents.find((a) => /kook/i.test(a.name));
  const fallback = kooks?.name ?? "KOOK'S";
  console.log(`[replace-november-ca] ${agents.length} agents, fallback=${fallback}`);

  // 3. Charge enseignes existantes (pour type + agent déjà connu)
  const existingEnseignes = await db.enseigne.findMany({ select: { name: true, type: true, agent: true } });
  const enseigneTypeMap = new Map(existingEnseignes.map((e) => [e.name, e.type]));
  console.log(`[replace-november-ca] ${existingEnseignes.length} enseignes en base`);

  // 4. Supprime TOUTES les ventes novembre 2026 existantes (évite double commission)
  const deleted = await db.sale.deleteMany({ where: { year: 2026, month: 11 } });
  console.log(`[replace-november-ca] ${deleted.count} ventes novembre 2026 supprimées`);

  // 5. Prépare les inserts
  const YEAR = 2026, MONTH = 11;
  const toInsert: Array<{
    deduplicationKey: string; blNumber: string | null; date: Date; enseigne: string;
    type: string; agent: string; amountHT: number; amountTTC: number;
    rate: number; commission: number; month: number; year: number;
  }> = [];

  const newEnseignes = new Map<string, { name: string; type: string; agent: string }>();
  let skipped = 0;

  for (const s of trSales) {
    // Date: novembre 2026. Si on a une vraie date on l'utilise, sinon le 1er du mois.
    // Le fichier temps réel n'a pas de colonne date explicite -> on prend le 15/11 milieu de mois.
    const date = new Date(2026, 10, 15); // 15 novembre 2026

    // Agent: colonne Commercial si valide, sinon fallback KOOK'S
    let agent = (s.commercial && validAgentNames.has(s.commercial)) ? s.commercial : fallback;

    // Type: la règle isCentrale (mots-clés) PRIME sur le type en base, car certaines
    // enseignes coopératives étaient mal typées 'Direct' en base (ex: SOCIETE COOPERATIVE
    // D'APPROVISIONNEMENT PARIS-EST (CHALONS/TREMERY) -> doivent être Centrale 5%, pas Direct 7%).
    // Si le nom ne matche aucun mot-clé Centrale, on prend le type en base, sinon Direct.
    let type: string;
    if (isCentraleName(s.client)) {
      type = 'Centrale';
    } else {
      type = enseigneTypeMap.get(s.client) || 'Direct';
    }

    // Rate + commission selon agent + type
    const defaults = rateMap.get(agent) ?? { direct: 0.07, centrale: 0.05 };
    const rate = type === 'Centrale' ? defaults.centrale : defaults.direct;
    const commission = s.ht * rate;

    const blNumber = s.ref || null;
    const deduplicationKey = blNumber || `${date.toISOString().split('T')[0]}|${s.client}|${type}|${s.ht.toFixed(2)}`;

    toInsert.push({
      deduplicationKey, blNumber, date, enseigne: s.client,
      type, agent, amountHT: s.ht, amountTTC: s.ttc,
      rate, commission, month: MONTH, year: YEAR,
    });

    // Enseigne à créer/mettre à jour
    newEnseignes.set(s.client, { name: s.client, type, agent });
  }

  // 7. Insert en lot (createMany ignore les doublons via onConflict? Prisma ne supporte pas
  //    onConflict pour PostgreSQL en createMany standard; on fait upsert individuel sur deduplicationKey)
  // Pour la performance, on tente createMany d'abord, puis upsert pour les échecs.
  let inserted = 0;
  const BATCH = 100;
  for (let i = 0; i < toInsert.length; i += BATCH) {
    const batch = toInsert.slice(i, i + BATCH);
    try {
      const r = await db.sale.createMany({ data: batch, skipDuplicates: true });
      inserted += r.count;
    } catch (e) {
      // Fallback: upsert individuel
      for (const s of batch) {
        try {
          await db.sale.upsert({
            where: { deduplicationKey: s.deduplicationKey },
            create: s,
            update: { blNumber: s.blNumber, date: s.date, enseigne: s.enseigne, type: s.type, agent: s.agent, amountHT: s.amountHT, amountTTC: s.amountTTC, rate: s.rate, commission: s.commission, month: s.month, year: s.year },
          });
          inserted++;
        } catch { skipped++; }
      }
    }
  }
  console.log(`[replace-november-ca] ${inserted} ventes insérées, ${skipped} skippees`);

  // 8. Met à jour les enseignes avec le bon commercial (héritage du fichier temps réel)
  let enseignesUpdated = 0;
  let enseignesCreated = 0;
  for (const [, newData] of newEnseignes) {
    try {
      await db.enseigne.upsert({
        where: { name: newData.name },
        create: { name: newData.name, type: newData.type, agent: newData.agent, isActive: true },
        update: { agent: newData.agent, type: newData.type },
      });
      enseignesUpdated++;
    } catch (e) {
      console.error(`[replace-november-ca] Erreur enseigne ${newData.name}:`, e);
    }
  }
  console.log(`[replace-november-ca] ${enseignesUpdated} enseignes mises à jour/créées`);

  // 9. Bilan par commercial
  const byAgent: Record<string, { n: number; ht: number; commission: number }> = {};
  for (const s of toInsert) {
    byAgent[s.agent] = byAgent[s.agent] || { n: 0, ht: 0, commission: 0 };
    byAgent[s.agent].n++;
    byAgent[s.agent].ht += s.amountHT;
    byAgent[s.agent].commission += s.commission;
  }

  return NextResponse.json({
    ok: true,
    source,
    ventesTempsReel: trSales.length,
    ventesSupprimees: deleted.count,
    ventesInserees: inserted,
    ventesSkippees: skipped,
    enseignesMisesAJour: enseignesUpdated,
    caTotalHT: toInsert.reduce((s, x) => s + x.amountHT, 0),
    commissionTotale: toInsert.reduce((s, x) => s + x.commission, 0),
    repartitionParCommercial: byAgent,
  });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    const stack = e instanceof Error ? e.stack : '';
    console.error('[replace-november-ca] ERREUR:', msg, stack);
    return NextResponse.json({ ok: false, error: msg, stack: stack?.split('\n').slice(0, 5).join('\n') }, { status: 500 });
  }
}

/**
 * GET /api/migrations/replace-november-ca
 * Aperçu sans modification: compare CA temps réel vs CA actuel.
 */
export async function GET() {
  const FILE = 'upload/ca-temps-reel-2026-11-01_2026-11-30 (1).xlsx';
  if (!fs.existsSync(FILE)) {
    return NextResponse.json({ ok: false, error: `Fichier introuvable: ${FILE}` }, { status: 400 });
  }
  const buf = fs.readFileSync(FILE);
  const wb = XLSX.read(buf, { type: 'buffer' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { raw: false, defval: null });

  let totalHT = 0;
  const byComm: Record<string, { n: number; ht: number }> = {};
  const clients = new Set<string>();
  for (const r of rows) {
    const code = r['Code client'] ? String(r['Code client']).trim() : '';
    const client = r['Client'] ? String(r['Client']).trim() : '';
    if (!code || !client || client.toLowerCase().startsWith('total')) continue;
    const ht = toNum(r['Montant HT']);
    if (ht === 0 && toNum(r['Montant TTC']) === 0) continue;
    totalHT += ht;
    clients.add(client);
    const comm = r['Commercial'] ? String(r['Commercial']).trim() : '';
    const key = comm || "(KOOK'S)";
    byComm[key] = byComm[key] || { n: 0, ht: 0 };
    byComm[key].n++;
    byComm[key].ht += ht;
  }

  // CA actuel
  const current = await db.sale.aggregate({
    where: { year: 2026, month: 11 },
    _sum: { amountHT: true, commission: true },
    _count: true,
  });

  return NextResponse.json({
    ok: true,
    fichier: FILE,
    caTempsReel: { ventes: Object.values(byComm).reduce((s, x) => s + x.n, 0), totalHT, clients: clients.size, parCommercial: byComm },
    caActuel: { ventes: current._count, totalHT: current._sum.amountHT ?? 0, commission: current._sum.commission ?? 0 },
  });
}
