import { NextResponse } from 'next/server';
import { db } from '@/lib/db';

export const maxDuration = 60;

/**
 * POST /api/migrations/reassign-agents
 *
 * Re-affecte les ventes à leur commercial d'après le rattachement de l'enseigne
 * (table Enseigne.agent), et recalcule le taux de commission et le montant de
 * commission en conséquence.
 *
 * Contexte: le bug de mapping agent='Marge commerciale' avait corrompu le champ
 * Enseigne.agent (52 enseignes avec un montant comme agent) ET l'agent des ventes
 * (229 ventes sur KOOK'S au lieu de leur vrai commercial). La correction de
 * l'import (commit précédent) empêche le bug de se reproduire, mais les données
 * existantes doivent être re-affectées.
 *
 * Étapes:
 *   1. Corrige les enseignes dont l'agent n'est pas un nom d'agent valide -> KOOK'S.
 *   2. Pour chaque vente, prend l'agent de son enseigne en base (maintenant valide),
 *      recalcule rate (selon type Direct/Centrale + defaults de l'agent) et
 *      commission = amountHT * rate.
 *
 * Cette route est idempotente: on peut la relancer après avoir réaffecté
 * manuellement des clients via l'UI Enseignes pour propager le changement aux
 * ventes existantes.
 */
export async function POST() {
  console.log('[reassign-agents] Starting');

  // 1. Charge les agents et leurs taux.
  const agents = await db.agent.findMany({ where: { isActive: true } });
  const validAgentNames = new Set(agents.map((a) => a.name));
  const kooks = agents.find((a) => /kook/i.test(a.name));
  const fallback = kooks?.name ?? "KOOK'S";
  const rateMap = new Map(agents.map((a) => [a.name, { direct: a.defaultDirectRate, centrale: a.defaultCentraleRate }]));
  console.log(`[reassign-agents] ${agents.length} agents actifs, fallback=${fallback}`);

  // 2. Corrige les enseignes dont l'agent est corrompu (pas un nom d'agent valide).
  const allEnseignes = await db.enseigne.findMany({ select: { id: true, name: true, agent: true, type: true } });
  let enseignesFixed = 0;
  const enseigneAgentMap = new Map<string, string>(); // name -> agent (valide)
  for (const e of allEnseignes) {
    if (validAgentNames.has(e.agent)) {
      enseigneAgentMap.set(e.name, e.agent);
    } else {
      // Agent corrompu ou vide -> KOOK'S (valeur sûre, 0% de commission).
      await db.enseigne.update({ where: { id: e.id }, data: { agent: fallback } });
      enseigneAgentMap.set(e.name, fallback);
      enseignesFixed++;
    }
  }
  console.log(`[reassign-agents] ${enseignesFixed} enseignes corrompues corrigées -> ${fallback}`);

  // 3. Re-affecte chaque vente d'après l'agent de son enseigne.
  // Optimisation: on groupe par (enseigne) car toutes les ventes d'une même
  // enseigne ont le même agent + type (rate). On fait un updateMany par enseigne
  // (1 requête DB au lieu de N updates individuels = évite le timeout Vercel).
  const sales = await db.sale.findMany({ select: { id: true, enseigne: true, type: true, amountHT: true, agent: true, rate: true, commission: true } });
  console.log(`[reassign-agents] ${sales.length} ventes à examiner`);

  // Pour chaque enseigne: liste des ventes + agent cible + rate cible.
  const byEnseigne = new Map<string, { ids: string[]; agent: string; rate: number; changed: number }>();
  let totalChanged = 0, unchanged = 0, skipped = 0;

  for (const s of sales) {
    const newAgent = enseigneAgentMap.get(s.enseigne);
    if (!newAgent) { skipped++; continue; }
    const defaults = rateMap.get(newAgent) ?? { direct: 0.07, centrale: 0.05 };
    const newRate = s.type === 'Centrale' ? defaults.centrale : defaults.direct;
    const newCommission = s.amountHT * newRate;
    const changed = s.agent !== newAgent || Math.abs(s.rate - newRate) > 0.0001 || Math.abs(s.commission - newCommission) > 0.01;
    if (!changed) { unchanged++; continue; }
    const grp = byEnseigne.get(s.enseigne) ?? { ids: [], agent: newAgent, rate: newRate, changed: 0 };
    grp.ids.push(s.id);
    grp.changed++;
    byEnseigne.set(s.enseigne, grp);
    totalChanged++;
  }

  console.log(`[reassign-agents] ${totalChanged} ventes à mettre à jour sur ${byEnseigne.size} enseignes, ${unchanged} inchangées, ${skipped} sans enseigne`);

  // Passe 1: updateMany par enseigne pour fixer agent + rate (1 requête par enseigne).
  let updatedAgentRate = 0;
  for (const [, grp] of byEnseigne) {
    // Commission = amountHT * rate doit être recalculée individuellement (amountHT
    // varie par vente). On le fait en passe 2. Ici on fixe agent + rate en lot.
    // NB: on ne peut pas set commission dans updateMany car elle dépend du amountHT
    // propre à chaque ligne. On met donc commission=0 ici et on recalcule en passe 2.
    const r = await db.sale.updateMany({
      where: { id: { in: grp.ids } },
      data: { agent: grp.agent, rate: grp.rate },
    });
    updatedAgentRate += r.count;
  }

  // Passe 2: recalcul de la commission en une seule requête SQL (commission = amountHT * rate)
  // pour toutes les ventes dont l'agent ou le rate vient de changer. Une seule requête
  // par chunk de 500 au lieu de N updates individuels = fini le timeout Vercel.
  const allChangedIds: string[] = [];
  for (const [, grp] of byEnseigne) allChangedIds.push(...grp.ids);
  let updatedCommission = 0;
  if (allChangedIds.length > 0) {
    for (let i = 0; i < allChangedIds.length; i += 500) {
      const chunk = allChangedIds.slice(i, i + 500);
      // Échappe les guillemets simples des CUID et construit la liste IN.
      const idsCsv = chunk.map((id) => `'${id.replace(/'/g, "''")}'`).join(',');
      const sql = `UPDATE "Sale" SET commission = "amountHT" * "rate" WHERE id IN (${idsCsv})`;
      const res = await db.$executeRawUnsafe(sql);
      updatedCommission += Number(res) || chunk.length;
    }
  }

  console.log(`[reassign-agents] Done: agent+rate mis à jour sur ${updatedAgentRate} ventes, commission recalculée sur ${updatedCommission} ventes`);

  return NextResponse.json({
    ok: true,
    enseignesTotal: allEnseignes.length,
    enseignesCorrompuesCorrigees: enseignesFixed,
    ventesTotal: sales.length,
    ventesMisesAJour: updatedCommission,
    ventesInchangees: unchanged,
    ventesSansEnseigne: skipped,
  });
}

/**
 * GET /api/migrations/reassign-agents
 * Aperçu: combien de ventes/enseignes seraient affectées, sans modifier.
 */
export async function GET() {
  const agents = await db.agent.findMany({ where: { isActive: true } });
  const validAgentNames = new Set(agents.map((a) => a.name));
  const kooks = agents.find((a) => /kook/i.test(a.name));
  const fallback = kooks?.name ?? "KOOK'S";

  const allEnseignes = await db.enseigne.findMany({ select: { name: true, agent: true } });
  const enseigneAgentMap = new Map<string, string>();
  let corrupt = 0;
  for (const e of allEnseignes) {
    if (validAgentNames.has(e.agent)) enseigneAgentMap.set(e.name, e.agent);
    else { enseigneAgentMap.set(e.name, fallback); corrupt++; }
  }

  const sales = await db.sale.findMany({ select: { enseigne: true, type: true, agent: true } });
  let wouldChange = 0;
  const byAgentBefore: Record<string, number> = {};
  const byAgentAfter: Record<string, number> = {};
  for (const s of sales) {
    byAgentBefore[s.agent] = (byAgentBefore[s.agent] ?? 0) + 1;
    const na = enseigneAgentMap.get(s.enseigne) ?? s.agent;
    byAgentAfter[na] = (byAgentAfter[na] ?? 0) + 1;
    if (na !== s.agent) wouldChange++;
  }

  return NextResponse.json({
    ok: true,
    enseignesTotal: allEnseignes.length,
    enseignesCorrompues: corrupt,
    ventesTotal: sales.length,
    ventesAReaffecter: wouldChange,
    repartitionAvant: byAgentBefore,
    repartitionApres: byAgentAfter,
  });
}
