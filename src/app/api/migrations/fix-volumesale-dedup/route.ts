import { NextResponse } from 'next/server';
import { db } from '@/lib/db';

export const maxDuration = 60;

/**
 * POST /api/migrations/fix-volumesale-dedup
 *
 * Nettoie les doublons de la table VolumeSale et ajoute la deduplicationKey.
 *
 * Étapes :
 *   1. Charge toutes les lignes VolumeSale.
 *   2. Pour chaque groupe (date+enseigne+label+qty+pu), garde la plus ancienne
 *      (createdAt minimal) et supprime les autres (doublons).
 *   3. Calcule la deduplicationKey pour chaque ligne restante.
 *   4. Met à jour les lignes en base (update Many par id).
 *
 * NB : la contrainte @unique sur deduplicationKey sera appliquée au prochain
 * `prisma db push` / déploiement. En attendant, cette route nettoie les données
 * existantes pour que l'application de la contrainte ne échoue pas.
 */
export async function POST() {
  console.log('[fix-volumesale-dedup] Starting cleanup');

  const all = await db.volumeSale.findMany({
    select: { id: true, date: true, enseigne: true, productLabel: true, quantity: true, unitPrice: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });
  console.log(`[fix-volumesale-dedup] ${all.length} lignes chargées`);

  // Groupe par clé de déduplication ; garde la 1ère (plus ancienne) de chaque groupe.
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

  // Calcule la deduplicationKey pour les lignes restantes et met à jour.
  const remaining = await db.volumeSale.findMany({
    select: { id: true, date: true, enseigne: true, productLabel: true, quantity: true, unitPrice: true },
  });
  let updated = 0;
  for (const v of remaining) {
    const deduplicationKey = `${v.date.toISOString().slice(0, 10)}|${v.enseigne}|${v.productLabel}|${v.quantity}|${v.unitPrice ?? 0}`;
    await db.volumeSale.update({ where: { id: v.id }, data: { deduplicationKey } });
    updated++;
  }

  console.log(`[fix-volumesale-dedup] Done: ${deleted} supprimés, ${updated} mis à jour`);

  return NextResponse.json({
    ok: true,
    initial: all.length,
    doublonsSupprimes: deleted,
    lignesRestantes: remaining.length,
    lignesMisesAJour: updated,
  });
}
