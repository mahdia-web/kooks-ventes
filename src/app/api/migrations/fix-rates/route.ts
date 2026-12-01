import { NextResponse } from 'next/server';
import { db } from '@/lib/db';

export const maxDuration = 60;

/**
 * POST /api/migrations/fix-rates
 *
 * Recalcule le taux de commission de TOUTES les ventes d'après l'agent de leur
 * enseigne et leur type (Direct/Centrale), puis recalcule la commission.
 * Force la mise à jour même quand l'agent est déjà bon mais le rate est faux
 * (ex: RENOUEST Direct à 5% au lieu de 7%).
 *
 * Une passe SQL bulk par combinaison (agent, type) pour éviter le timeout.
 */
export async function POST() {
  console.log('[fix-rates] Starting');

  const agents = await db.agent.findMany({ where: { isActive: true } });
  const validAgentNames = new Set(agents.map((a) => a.name));
  const rateMap = new Map(agents.map((a) => [a.name, { direct: a.defaultDirectRate, centrale: a.defaultCentraleRate }]));
  const kooks = agents.find((a) => /kook/i.test(a.name));
  const fallback = kooks?.name ?? "KOOK'S";

  // Charge enseignes + corrige agent corrompu
  const allEnseignes = await db.enseigne.findMany({ select: { id: true, name: true, agent: true } });
  const enseigneAgentMap = new Map<string, string>();
  for (const e of allEnseignes) {
    if (validAgentNames.has(e.agent)) enseigneAgentMap.set(e.name, e.agent);
    else {
      await db.enseigne.update({ where: { id: e.id }, data: { agent: fallback } });
      enseigneAgentMap.set(e.name, fallback);
    }
  }

  const sales = await db.sale.findMany({ select: { id: true, enseigne: true, type: true, amountHT: true, agent: true, rate: true, commission: true } });
  console.log(`[fix-rates] ${sales.length} ventes`);

  // Groupe par (agent cible, type) -> liste d'ids + rate cible
  const groups = new Map<string, { ids: string[]; agent: string; rate: number }>();
  let toFix = 0;
  for (const s of sales) {
    const agent = enseigneAgentMap.get(s.enseigne) ?? fallback;
    const defaults = rateMap.get(agent) ?? { direct: 0.07, centrale: 0.05 };
    const newRate = s.type === 'Centrale' ? defaults.centrale : defaults.direct;
    // FORCE la mise à jour si rate ou agent diffère (pas de seuil)
    if (s.agent === agent && Math.abs(s.rate - newRate) < 0.0001) continue;
    toFix++;
    const key = `${agent}|${s.type}`;
    const grp = groups.get(key) ?? { ids: [], agent, rate: newRate };
    grp.ids.push(s.id);
    groups.set(key, grp);
  }
  console.log(`[fix-rates] ${toFix} ventes à corriger sur ${groups.size} groupes`);

  // Passe 1: updateMany par groupe (agent + rate)
  let updated = 0;
  for (const [, grp] of groups) {
    const r = await db.sale.updateMany({
      where: { id: { in: grp.ids } },
      data: { agent: grp.agent, rate: grp.rate },
    });
    updated += r.count;
  }

  // Passe 2: recalcul commission via SQL bulk (commission = amountHT * rate)
  const allIds: string[] = [];
  for (const [, grp] of groups) allIds.push(...grp.ids);
  let commUpdated = 0;
  for (let i = 0; i < allIds.length; i += 500) {
    const chunk = allIds.slice(i, i + 500);
    const idsCsv = chunk.map((id) => `'${id.replace(/'/g, "''")}'`).join(',');
    const sql = `UPDATE "Sale" SET commission = "amountHT" * "rate" WHERE id IN (${idsCsv})`;
    const res = await db.$executeRawUnsafe(sql);
    commUpdated += Number(res) || chunk.length;
  }

  console.log(`[fix-rates] Done: ${updated} ventes (agent+rate), ${commUpdated} commission recalculée`);
  return NextResponse.json({ ok: true, ventesTotal: sales.length, ventesCorrigees: updated, commissionRecalculee: commUpdated });
}
