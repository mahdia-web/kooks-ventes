import { NextResponse } from 'next/server';
import { db } from '@/lib/db';

/**
 * GET /api/migrations/debug-renouest
 * Inspecte la vente RENOUEST directement en DB pour comprendre pourquoi
 * les migrations ne corrigent pas son rate.
 */
export async function GET() {
  // Charge la vente directement
  const sales = await db.sale.findMany({
    where: { enseigne: { contains: 'RENOUEST' } },
    select: { id: true, enseigne: true, type: true, agent: true, rate: true, commission: true, amountHT: true, blNumber: true },
  });

  // Charge l'agent CAP FRAIS
  const cap = await db.agent.findFirst({ where: { name: 'CAP FRAIS' } });

  // Charge l'enseigne RENOUEST
  const ens = await db.enseigne.findFirst({ where: { name: { contains: 'RENOUEST' } } });

  return NextResponse.json({
    ventes: sales.map(s => ({ ...s, type_type: typeof s.type, rate_type: typeof s.rate })),
    agent_cap_frais: cap,
    enseigne_renouest: ens,
  });
}
