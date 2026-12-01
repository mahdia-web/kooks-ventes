import { NextResponse } from 'next/server';
import { db } from '@/lib/db';

export const maxDuration = 60;

/**
 * POST /api/migrations/fix-agent-numeric
 *
 * Corrige les ventes dont le champ `agent` contient un nombre au lieu d'un nom
 * d'agent. Contexte: le bug de mapping agent='Marge commerciale' faisait que
 * l'agent prenait la valeur de la marge commerciale (= un montant HT).
 *
 * Règle: tout agent qui n'est pas un nom d'agent valide (KOOK'S, CAP FRAIS,
 * BROCARD, SEBASTIEN GASNIER) est remplacé par "KOOK'S" (agent fallback — la
 * colonne "Commercial" de l'ERP est vide pour ces ventes). Comme KOOK'S = 0%
 * de commission (ventes maison), on recalcule rate=0 et commission=0 pour
 * ces ventes (sinon la commission restait à 5-7% calculée avec l'ancien agent
 * numérique, faussant les bilans par commercial).
 */
export async function POST() {
  console.log('[fix-agent-numeric] Starting');

  // Récupère tous les agents distincts pour voir l'ampleur.
  const all = await db.sale.findMany({
    select: { id: true, agent: true, amountHT: true, rate: true, commission: true },
  });
  console.log(`[fix-agent-numeric] ${all.length} ventes chargées`);

  // Agents valides connus (préservés tels quels).
  const validAgents = new Set(["KOOK'S", 'CAP FRAIS', 'BROCARD', 'SEBASTIEN GASNIER']);

  const toUpdate: { id: string }[] = [];
  let numericCount = 0;
  let otherCount = 0;
  for (const s of all) {
    if (validAgents.has(s.agent)) continue;
    // Agent non valide (numérique ou valeur aberrante) -> KOOK'S
    toUpdate.push({ id: s.id });
    if (s.agent && /^-?\d/.test(s.agent.trim())) numericCount++;
    else otherCount++;
  }

  console.log(`[fix-agent-numeric] ${numericCount} agents numériques, ${otherCount} autres -> KOOK'S (rate=0, commission=0)`);

  // Met à jour: agent=KOOK'S, rate=0, commission=0 (KOOK'S = pas de commission).
  const BATCH = 200;
  let updated = 0;
  for (let i = 0; i < toUpdate.length; i += BATCH) {
    const batch = toUpdate.slice(i, i + BATCH);
    for (const u of batch) {
      await db.sale.update({
        where: { id: u.id },
        data: { agent: "KOOK'S", rate: 0, commission: 0 },
      });
      updated++;
    }
  }

  console.log(`[fix-agent-numeric] Done: ${updated} ventes mises à jour`);

  return NextResponse.json({
    ok: true,
    totalVentes: all.length,
    agentsNumeriques: numericCount,
    autresCorriges: otherCount,
    misAJour: updated,
  });
}

