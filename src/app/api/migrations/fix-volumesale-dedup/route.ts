import { NextResponse } from 'next/server';
import { db } from '@/lib/db';

export const maxDuration = 60;

/**
 * POST /api/migrations/fix-volumesale-dedup
 *
 * Nettoie les doublons de la table VolumeSale. VolumeSale n'ayant pas de
 * contrainte @unique, les imports successifs ont injecté des lignes en
 * double (même date+enseigne+label+qty+pu). Cette migration supprime les
 * doublons en gardant la ligne la plus ancienne de chaque groupe.
 *
 * Impact: aligne le CA VolumeSale (utilisé par marge-estimee pour la
 * répartition parfum×format) sur le CA réel Sale (source officielle).
 */
export async function POST() {
  console.log('[fix-volumesale-dedup] Starting cleanup');

  const all = await db.volumeSale.findMany({
    select: { id: true, date: true, enseigne: true, productLabel: true, quantity: true, unitPrice: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });
  console.log(`[fix-volumesale-dedup] ${all.length} lignes chargées`);

  // Groupe par clé (date+enseigne+label+qty+pu) ; garde la 1ère (plus ancienne).
  const keep = new Map<string, string>(); // key -> id à garder
  const deleteIds: string[] = [];

  for (const v of all) {
    const key = `${v.date.toISOString().slice(0, 10)}|${v.enseigne}|${v.productLabel}|${v.quantity}|${v.unitPrice ?? 0}`;
    if (!keep.has(key)) {
      keep.set(key, v.id);
    } else {
      deleteIds.push(v.id);
    }
  }

  console.log(`[fix-volumesale-dedup] ${keep.size} lignes uniques, ${deleteIds.length} doublons à supprimer`);

  // Supprime les doublons par lots.
  const BATCH = 500;
  let deleted = 0;
  for (let i = 0; i < deleteIds.length; i += BATCH) {
    const batch = deleteIds.slice(i, i + BATCH);
    const r = await db.volumeSale.deleteMany({ where: { id: { in: batch } } });
    deleted += r.count;
  }

  console.log(`[fix-volumesale-dedup] Done: ${deleted} supprimés, ${keep.size} restantes`);

  return NextResponse.json({
    ok: true,
    initial: all.length,
    doublonsSupprimes: deleted,
    lignesRestantes: keep.size,
  });
}
