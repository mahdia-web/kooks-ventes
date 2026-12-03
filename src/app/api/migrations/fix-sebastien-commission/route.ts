import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { isKooksAgent } from '@/lib/dashboard-service';

export const maxDuration = 60;

/**
 * POST /api/migrations/fix-sebastien-commission
 *
 * Corrige les commissions de SEBASTIEN GASNIER. Certaines ventes (notamment
 * CARREFOUR HYPERMARCHES LINGOSTIERE) ont été importées avec rate=0 et
 * commission=0 au lieu du taux de l'agent (7% Direct, 5% Centrale).
 *
 * Recalcule rate + commission pour TOUTES les ventes de SEBASTIEN GASNIER:
 *   - rate = type === 'Centrale' ? defaultCentraleRate : defaultDirectRate
 *   - commission = amountHT × rate
 *   - Saute les ventes dont l'enseigne a un commissionRate personnalisé (surcharge).
 *
 * Idempotent: re-exécutable.
 */
export async function POST() {
  console.log('[fix-sebastien-commission] Starting');
  try {
    const AGENT_NAME = 'SEBASTIEN GASNIER';

    const agent = await db.agent.findUnique({ where: { name: AGENT_NAME } });
    if (!agent) {
      return NextResponse.json({ ok: false, error: `Agent ${AGENT_NAME} introuvable` }, { status: 404 });
    }
    console.log(`[fix-sebastien-commission] Agent: direct=${agent.defaultDirectRate} centrale=${agent.defaultCentraleRate}`);

    // Enseignes de l'agent avec commissionRate personnalisé (à sauter)
    const enseignes = await db.enseigne.findMany({
      where: { agent: AGENT_NAME },
      select: { name: true, commissionRate: true },
    });
    const customRateEnseignes = new Set(
      enseignes.filter(e => e.commissionRate !== null && e.commissionRate !== undefined).map(e => e.name)
    );
    console.log(`[fix-sebastien-commission] ${customRateEnseignes.size} enseigne(s) avec taux personnalisé (ignorées)`);

    // Toutes les ventes de l'agent
    const sales = await db.sale.findMany({
      where: { agent: AGENT_NAME },
      select: { id: true, enseigne: true, type: true, amountHT: true, rate: true, commission: true },
    });
    console.log(`[fix-sebastien-commission] ${sales.length} ventes à examiner`);

    let updated = 0;
    let skipped = 0;
    let unchanged = 0;
    const details: Array<{ id: string; enseigne: string; type: string; ht: number; oldRate: number; newRate: number; oldComm: number; newComm: number }> = [];

    for (const sale of sales) {
      if (isKooksAgent(AGENT_NAME)) {
        // Ne devrait jamais arriver pour SEBASTIEN, mais par sécurité
        skipped++;
        continue;
      }
      if (customRateEnseignes.has(sale.enseigne)) {
        skipped++;
        continue;
      }
      const newRate = sale.type === 'Centrale' ? agent.defaultCentraleRate : agent.defaultDirectRate;
      const newCommission = sale.amountHT * newRate;

      if (Math.abs((sale.rate ?? 0) - newRate) < 0.0001 && Math.abs((sale.commission ?? 0) - newCommission) < 0.01) {
        unchanged++;
        continue;
      }

      await db.sale.update({
        where: { id: sale.id },
        data: { rate: newRate, commission: newCommission },
      });
      updated++;
      details.push({
        id: sale.id,
        enseigne: sale.enseigne,
        type: sale.type,
        ht: sale.amountHT,
        oldRate: sale.rate ?? 0,
        newRate,
        oldComm: sale.commission ?? 0,
        newComm: newCommission,
      });
    }

    console.log(`[fix-sebastien-commission] ${updated} mises à jour, ${unchanged} inchangées, ${skipped} ignorées`);

    return NextResponse.json({
      ok: true,
      agent: AGENT_NAME,
      taux: { direct: agent.defaultDirectRate, centrale: agent.defaultCentraleRate },
      ventesExaminees: sales.length,
      ventesMisesAJour: updated,
      ventesInchangees: unchanged,
      ventesIgnorees: skipped,
      details,
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[fix-sebastien-commission] ERREUR:', msg);
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
