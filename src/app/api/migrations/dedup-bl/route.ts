import { NextResponse } from 'next/server';
import { db } from '@/lib/db';

export const maxDuration = 60;

/**
 * POST /api/migrations/dedup-bl
 *
 * Supprime les doublons de la table Sale basés sur le numéro de BL (blNumber).
 * Garde la ligne la plus ancienne (createdAt minimal) de chaque BL et supprime
 * les autres. Les BL sans numéro (null) ne sont pas touchés.
 *
 * Contexte: le bug de mapping agent='Marge commerciale' + deduplicationKey
 * incluant l'agent a laissé passer des doublons (même BL, agent différent).
 */
export async function POST() {
  console.log('[dedup-bl] Starting cleanup');

  // Récupère toutes les ventes avec BL, triées par date de création (ancien d'abord).
  const sales = await db.sale.findMany({
    where: { blNumber: { not: null } },
    select: { id: true, blNumber: true, createdAt: true, amountHT: true, agent: true },
    orderBy: { createdAt: 'asc' },
  });
  console.log(`[dedup-bl] ${sales.length} ventes avec BL chargées`);

  const keep = new Map<string, string>(); // blNumber -> id à garder
  const deleteIds: string[] = [];

  for (const s of sales) {
    if (!s.blNumber) continue;
    if (!keep.has(s.blNumber)) {
      keep.set(s.blNumber, s.id);
    } else {
      deleteIds.push(s.id);
    }
  }

  console.log(`[dedup-bl] ${keep.size} BL uniques, ${deleteIds.length} doublons à supprimer`);

  // Supprime par lots.
  const BATCH = 500;
  let deleted = 0;
  for (let i = 0; i < deleteIds.length; i += BATCH) {
    const batch = deleteIds.slice(i, i + BATCH);
    const r = await db.sale.deleteMany({ where: { id: { in: batch } } });
    deleted += r.count;
  }

  console.log(`[dedup-bl] Done: ${deleted} supprimés, ${keep.size} BL uniques restants`);

  return NextResponse.json({
    ok: true,
    ventesAvecBL: sales.length,
    blUniques: keep.size,
    doublonsSupprimes: deleted,
  });
}

/**
 * GET /api/migrations/dedup-bl
 * Liste les doublons BL sans les supprimer (aperçu).
 */
export async function GET() {
  const sales = await db.sale.findMany({
    where: { blNumber: { not: null } },
    select: { id: true, blNumber: true, date: true, enseigne: true, amountHT: true, agent: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });

  const groups = new Map<string, typeof sales>();
  for (const s of sales) {
    if (!s.blNumber) continue;
    const arr = groups.get(s.blNumber) ?? [];
    arr.push(s);
    groups.set(s.blNumber, arr);
  }

  const doublons = Array.from(groups.entries())
    .filter(([, arr]) => arr.length > 1)
    .map(([bl, arr]) => ({
      blNumber: bl,
      count: arr.length,
      totalHT: arr.reduce((s, x) => s + x.amountHT, 0),
      lignes: arr.map(x => ({
        id: x.id, date: x.date.toISOString().split('T')[0],
        enseigne: x.enseigne, amountHT: x.amountHT, agent: x.agent,
      })),
    }));

  return NextResponse.json({
    ok: true,
    ventesAvecBL: sales.length,
    blUniques: groups.size,
    nbGroupesDoublons: doublons.length,
    doublons: doublons.slice(0, 50),
  });
}
