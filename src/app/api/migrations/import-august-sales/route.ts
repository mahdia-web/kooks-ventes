import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { isKooksAgent } from '@/lib/dashboard-service';
import { resolveCanonicalName } from '@/lib/normalize-enseigne';

export const maxDuration = 60;

/**
 * POST /api/migrations/import-august-sales
 *
 * Met à jour les ventes d'août 2026 à partir de l'export Excel pré-ERP
 * (upload/export.xls = "Liste des factures" août 2026, 197 factures).
 *
 * Contexte: à l'époque l'ERP n'était pas encore en place, l'export vient d'un
 * autre logiciel. La base actuelle ne contient que 164 ventes (88 439 € HT) — il
 * en manque 33 (~8 575 € HT). On remplace entièrement les ventes d'août par les
 * 197 du fichier (97 014 € HT).
 *
 * Format JSON reçu (le fichier .xls n'est pas accessible sur Vercel, il est parsé
 * côté agent puis envoyé ici):
 *   { ventes: [{ blNumber, date, day, month, year, client, amountHT, amountTTC, numero, etat }] }
 *
 * Stratégie:
 *   1. Supprime toutes les Sale existantes d'août 2026 (year=2026, month=8).
 *   2. Pour chaque vente du fichier:
 *      - Résout l'agent via la table Enseigne (resolveCanonicalName + Enseigne.agent)
 *      - Détermine le type (Direct/Centrale) via isCoop sur le nom du client
 *      - Calcule la commission = amountHT × rate (rate depuis la table Agent)
 *      - Insère avec deduplicationKey = blNumber|agent
 *   3. Idempotent: re-exécutable (supprime puis recrée).
 *
 * Source de vérité agent = table Enseigne (comme fix-oct-2026-sales). Le fichier
 * export n'a pas de colonne "Commercial", donc on se fie entièrement à l'enseigne.
 */

interface IncomingVente {
  numero: string;
  blNumber: string;
  date: string;
  day: number; month: number; year: number;
  client: string;
  reference?: string;
  amountHT: number;
  amountTTC: number;
  etat?: string;
}

function isCoop(name: string): boolean {
  const n = name.toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[''`]/g, '');
  const tokens = ['SCAPEST', 'SCAOUEST', 'SCACHAP', 'SCADIF', 'SCAPNOR', 'SCAPDR', 'SCARA', 'ALDOUEST', 'OTERA', 'COOPERATIVE', 'CENTRA APPROVI', 'FRANPRIX', 'MONOPRIX EXPLOITATION', 'SUPPLY CHAIN', 'LECASUD', 'SCOP'];
  return tokens.some(t => n.includes(t));
}

export async function POST(req: Request) {
  console.log('[import-august-sales] Starting');
  try {
    const body = await req.json().catch(() => ({}));
    const ventes: IncomingVente[] = Array.isArray(body) ? body : body.ventes;
    if (!Array.isArray(ventes) || ventes.length === 0) {
      return NextResponse.json({ ok: false, error: 'Body JSON attendu: { ventes: [...] }' }, { status: 400 });
    }
    console.log(`[import-august-sales] ${ventes.length} ventes reçues`);

    // Charge les tables de référence
    const allEnseignes = await db.enseigne.findMany();
    const enseigneNames = allEnseignes.map(e => e.name);
    const enseigneAgentMap = new Map<string, string>();
    const enseigneTypeMap = new Map<string, string>();
    for (const e of allEnseignes) {
      enseigneAgentMap.set(e.name, e.agent);
      if (e.type) enseigneTypeMap.set(e.name, e.type);
    }

    const agents = await db.agent.findMany();
    const agentRateMap = new Map<string, { directRate: number; centraleRate: number }>();
    for (const a of agents) {
      agentRateMap.set(a.name, { directRate: a.defaultDirectRate, centraleRate: a.defaultCentraleRate });
    }

    // 1. Supprime les ventes d'août 2026 existantes
    const deleted = await db.sale.deleteMany({ where: { year: 2026, month: 8 } });
    console.log(`[import-august-sales] ${deleted.count} ventes existantes supprimées`);

    // 2. Insère les nouvelles ventes
    let inserted = 0;
    let errors = 0;
    let unmatchedEnseignes = new Set<string>();
    let byAgent: Record<string, { n: number; ht: number }> = {};
    let byType: Record<string, { n: number; ht: number }> = {};

    for (const v of ventes) {
      try {
        const clientStr = (v.client ?? '').trim();
        const blNumber = (v.blNumber ?? '').trim();
        if (!blNumber || !clientStr) continue;

        // Date
        const date = new Date(v.year, v.month - 1, v.day);

        // Résolution agent via table Enseigne
        const { canonicalName, matchedExisting } = resolveCanonicalName(clientStr, enseigneNames);
        let agent = "KOOK'S";
        let enseigneForSale = clientStr;
        if (matchedExisting) {
          const a = enseigneAgentMap.get(matchedExisting);
          if (a) agent = a;
          enseigneForSale = matchedExisting; // nom canonique
        } else {
          unmatchedEnseignes.add(clientStr.slice(0, 40));
        }

        // Type: priorité à la table Enseigne, fallback isCoop
        let type = 'Direct';
        if (matchedExisting && enseigneTypeMap.has(matchedExisting)) {
          type = enseigneTypeMap.get(matchedExisting)!;
        } else {
          type = isCoop(clientStr) ? 'Centrale' : 'Direct';
        }

        // Commission
        let rate = 0;
        if (!isKooksAgent(agent)) {
          const r = agentRateMap.get(agent);
          if (r) rate = type === 'Direct' ? r.directRate : r.centraleRate;
        }
        const commission = (v.amountHT ?? 0) * rate;

        const deduplicationKey = `${blNumber}|${agent}`;
        await db.sale.create({
          data: {
            blNumber,
            deduplicationKey,
            date,
            enseigne: enseigneForSale,
            type,
            agent,
            amountHT: v.amountHT,
            amountTTC: v.amountTTC,
            rate,
            commission,
            month: 8,
            year: 2026,
          },
        });
        inserted++;
        byAgent[agent] = byAgent[agent] || { n: 0, ht: 0 };
        byAgent[agent].n++; byAgent[agent].ht += v.amountHT;
        byType[type] = byType[type] || { n: 0, ht: 0 };
        byType[type].n++; byType[type].ht += v.amountHT;
      } catch (e) {
        console.error(`[import-august-sales] Erreur sur ${v.blNumber}:`, e);
        errors++;
      }
    }

    console.log(`[import-august-sales] ${inserted} ventes insérées, ${errors} erreurs`);

    return NextResponse.json({
      ok: true,
      fichier: 'export.xls (Liste des factures août 2026)',
      ventesRecues: ventes.length,
      anciennesVentesSupprimees: deleted.count,
      ventesInserees: inserted,
      erreurs: errors,
      totalHT: ventes.reduce((s, v) => s + (v.amountHT || 0), 0),
      totalTTC: ventes.reduce((s, v) => s + (v.amountTTC || 0), 0),
      repartitionParAgent: byAgent,
      repartitionParType: byType,
      enseignesNonMatchees: Array.from(unmatchedEnseignes),
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[import-august-sales] ERREUR:', msg);
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
