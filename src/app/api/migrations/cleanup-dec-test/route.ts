import { NextResponse } from 'next/server';
import { db } from '@/lib/db';

/**
 * POST /api/migrations/cleanup-dec-test
 * Supprime les ventes de test de décembre 2026 (importées par erreur lors du
 * test du format temps réel). À usage unique, puis à supprimer.
 */
export async function POST() {
  const r = await db.sale.deleteMany({ where: { year: 2026, month: 12 } });
  return NextResponse.json({ ok: true, deleted: r.count });
}
