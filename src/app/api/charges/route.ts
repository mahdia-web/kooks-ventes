import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { isChargeDirecte } from '@/lib/compte-comptable';
import { getSalairesBase, nbMoisPeriode, isSalairesCat } from '@/lib/salaires-base';

// Cette route lit des données qui changent après un toggle/édition de salaire :
// ne jamais la cacher côté Vercel/CDN.
export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * GET /api/charges?category=Transport&startDate=01/01/2026&endDate=31/12/2026&enseigne=XXX&vendor=YYY
 *
 * Renvoie:
 *   - data: toutes les charges filtrées (triées par date desc)
 *   - topVendors: top 15 fournisseurs par total HT
 *   - topCategories: top catégories (avec pct)
 *   - categories: liste distincte (pour dropdown filtre)
 *   - vendors: liste distincte (pour dropdown filtre fournisseur)
 *   - enseignes: liste distincte (pour dropdown filtre client)
 *   - previousPeriod: KPIs période précédente (même durée, juste avant)
 *       → pour calculer la variation (vs période précédente)
 *   - marginPreview: CA total + marge brute sur la même période
 *       (récupéré depuis la table Sale)
 */
export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const category = searchParams.get('category');
    const enseigne = searchParams.get('enseigne');
    const vendorParam = searchParams.get('vendor');
    const startDateStr = searchParams.get('startDate');
    const endDateStr = searchParams.get('endDate');

    const where: Record<string, unknown> = {};
    if (category && category !== 'all') where.category = category;
    if (enseigne && enseigne !== 'all') {
      const names = enseigne.split('|').filter(Boolean);
      if (names.length === 1) where.enseigne = names[0];
      else where.enseigne = { in: names };
    }
    if (vendorParam && vendorParam !== 'all') {
      where.vendor = { contains: vendorParam };
    }

    let currentStart: Date | null = null;
    let currentEnd: Date | null = null;
    let prevStart: Date | null = null;
    let prevEnd: Date | null = null;

    if (startDateStr && endDateStr) {
      const m1 = startDateStr.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
      const m2 = endDateStr.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
      if (m1 && m2) {
        currentStart = new Date(parseInt(m1[3]), parseInt(m1[2]) - 1, parseInt(m1[1]));
        currentEnd = new Date(parseInt(m2[3]), parseInt(m2[2]) - 1, parseInt(m2[1]));
        currentEnd.setHours(23, 59, 59);
        where.date = { gte: currentStart, lte: currentEnd };

        // Période précédente = même durée juste avant
        const durationMs = currentEnd.getTime() - currentStart.getTime();
        prevEnd = new Date(currentStart.getTime() - 1); // la veille du début
        prevStart = new Date(prevEnd.getTime() - durationMs);
      }
    }

    const charges = await db.charge.findMany({
      where,
      orderBy: { date: 'desc' },
    });

    // Charges retenues pour les KPIs / tops / comparaisons = celles qui comptent
    // dans la marge (excludedFromMargin=false). Les opérations bancaires de suivi
    // (règlements fournisseurs, achats CB...) sont en excludedFromMargin=true pour
    // éviter la double comptabilité avec les exports K FACTORY : on ne doit PAS les
    // inclure dans totalHT, topVendors, topCategories ni la comparaison période
    // précédente. Elles restent visibles dans le tableau (data) pour le suivi.
    const marginCharges = charges.filter(c => !c.excludedFromMargin);

    // Top 15 fournisseurs (par total HT) — basé sur les charges de marge uniquement
    const vendorMap = new Map<string, { totalHT: number; count: number; category: string; amountTTC: number; }>();
    for (const c of marginCharges) {
      const name = (c.vendor ?? '').trim() || '(sans fournisseur)';
      const cur = vendorMap.get(name) ?? { totalHT: 0, count: 0, category: c.category, amountTTC: 0 };
      cur.totalHT += c.amountHT;
      cur.amountTTC += c.amountTTC;
      cur.count += 1;
      vendorMap.set(name, cur);
    }
    const totalHTAll = marginCharges.reduce((s, c) => s + c.amountHT, 0);
    const totalTTCAll = marginCharges.reduce((s, c) => s + c.amountTTC, 0);
    const topVendors = Array.from(vendorMap.entries())
      .map(([vendor, d]) => ({
        vendor,
        totalHT: d.totalHT,
        totalTTC: d.amountTTC,
        count: d.count,
        category: d.category,
        pct: totalTTCAll > 0 ? (d.amountTTC / totalTTCAll) * 100 : 0,
      }))
      .sort((a, b) => b.totalTTC - a.totalTTC)
      .slice(0, 15);

    // Top catégories (avec pct, count et nb de fournisseurs) — TTC (ce qu'on paie réellement).
    // isDirecte indique si la catégorie est liée à la production/vente (directe)
    // ou de structure (indirecte).
    const categoryMap = new Map<string, { total: number; count: number; vendors: Set<string> }>();
    for (const c of marginCharges) {
      const cur = categoryMap.get(c.category) ?? { total: 0, count: 0, vendors: new Set<string>() };
      cur.total += c.amountTTC;
      cur.count += 1;
      if (c.vendor) cur.vendors.add(c.vendor);
      categoryMap.set(c.category, cur);
    }
    const topCategories = Array.from(categoryMap.entries())
      .map(([category, d]) => ({
        category,
        total: d.total,
        count: d.count,
        nbVendors: d.vendors.size,
        pct: totalTTCAll > 0 ? (d.total / totalTTCAll) * 100 : 0,
        isDirecte: isChargeDirecte(category),
      }))
      .sort((a, b) => b.total - a.total);

    // Période précédente: KPIs pour calcul variation
    let previousPeriod: {
      totalHT: number;
      totalTTC: number;
      nbCharges: number;
      directHT: number;
      variationHT: number;
      variationPct: number;
      variationTTC: number;
      variationNb: number;
    } | null = null;

    if (prevStart && prevEnd) {
      const prevCharges = await db.charge.findMany({
        where: { date: { gte: prevStart, lte: prevEnd } },
        select: { amountHT: true, amountTTC: true, allocationMethod: true, excludedFromMargin: true },
      });
      // N'inclut que les charges de marge (excludedFromMargin=false) pour une
      // comparaison cohérente avec la période courante.
      const prevMargin = prevCharges.filter(c => !c.excludedFromMargin);
      const prevTotalHT = prevMargin.reduce((s, c) => s + c.amountHT, 0);
      const prevTotalTTC = prevMargin.reduce((s, c) => s + c.amountTTC, 0);
      const prevDirect = prevMargin
        .filter((c) => c.allocationMethod === 'DIRECT')
        .reduce((s, c) => s + c.amountHT, 0);
      previousPeriod = {
        totalHT: prevTotalHT,
        totalTTC: prevTotalTTC,
        nbCharges: prevMargin.length,
        directHT: prevDirect,
        variationHT: totalHTAll - prevTotalHT,
        variationPct: prevTotalHT > 0 ? ((totalHTAll - prevTotalHT) / prevTotalHT) * 100 : 0,
        variationTTC: totalTTCAll - prevTotalTTC,
        variationNb: marginCharges.length - prevMargin.length,
      };
    }

    // Aperçu marge: CA + charges + marge sur la période
    let marginPreview: {
      caHT: number;
      chargesHT: number;
      chargesTTC: number;
      margeBrute: number;
      margePct: number;
      nbVentes: number;
    } | null = null;

    if (currentStart && currentEnd) {
      const sales = await db.sale.findMany({
        where: { date: { gte: currentStart, lte: currentEnd } },
        select: { amountHT: true },
      });
      const caHT = sales.reduce((s, s2) => s + s2.amountHT, 0);
      // Pour l'aperçu marge, on n'inclut que les charges effectivement affectées
      // (excludedFromMargin=false).
      //
      // SALAIRES: logique hybride pour suivre l'évolution réelle (augmentations,
      // licenciements) tout en évitant les trous:
      //  - On sépare les charges de marge en hors-salaires + salaires de la période.
      //  - Les salaires RÉELS de la période (virements bancaires importés) sont
      //    utilisés tels quels: ils reflètent la masse salariale du mois.
      //  - La base projetée (dernier montant connu × nbMois) ne sert qu'à combler
      //    les mois SANS salaires importés (période future ou mois non encore payé),
      //    pour que l'aperçu ne tombe pas à 0 sur un mois pas encore soldé.
      const marginInPeriod = marginCharges; // déjà filtré excludedFromMargin + période
      const salairesPeriode = marginInPeriod.filter(c => isSalairesCat(c.category));
      const chargesHorsSalaires = marginInPeriod.filter(c => !isSalairesCat(c.category));

      const salairesBase = await getSalairesBase();
      const nbMonths = nbMoisPeriode(currentStart, currentEnd);
      const salairesBaseHTMois = salairesBase
        .filter(s => !s.excludedFromMargin)
        .reduce((s, l) => s + l.amountHT, 0);
      const salairesBaseTTCMois = salairesBase
        .filter(s => !s.excludedFromMargin)
        .reduce((s, l) => s + l.amountTTC, 0);

      // Salaires réels de la période (HT/TTC). Si la période couvre N mois mais
      // qu'on n'a des salaires que sur M mois, on complète les (N-M) mois manquants
      // avec la base mensuelle projetée.
      const salairesReelsHT = salairesPeriode.reduce((s, c) => s + c.amountHT, 0);
      const salairesReelsTTC = salairesPeriode.reduce((s, c) => s + c.amountTTC, 0);
      // Nombre de mois couverts par les salaires réels (approx: nb de dates distinctes).
      const moisAvecSalaires = new Set(salairesPeriode.map(c => `${c.year}-${c.month}`)).size;
      const moisManquants = Math.max(0, nbMonths - moisAvecSalaires);
      const salairesHTIncluded = salairesReelsHT + salairesBaseHTMois * moisManquants;
      const salairesTTCIncluded = salairesReelsTTC + salairesBaseTTCMois * moisManquants;

      const chargesHT = chargesHorsSalaires
        .reduce((s, c) => s + c.amountHT, 0) + salairesHTIncluded;
      const chargesTTC = chargesHorsSalaires
        .reduce((s, c) => s + c.amountTTC, 0) + salairesTTCIncluded;
      marginPreview = {
        caHT,
        chargesHT,
        chargesTTC,
        margeBrute: caHT - chargesHT,
        margePct: caHT > 0 ? ((caHT - chargesHT) / caHT) * 100 : 0,
        nbVentes: sales.length,
      };
    }

    // Série mensuelle: charges par mois (sur la période filtrée) — HT + TTC.
    // N'inclut que les charges de marge (excludedFromMargin=false) pour que le
    // graphique ne soit pas gonflé par les opérations bancaires de suivi.
    const monthlyMap = new Map<string, { year: number; month: number; totalHT: number; totalTTC: number; count: number }>();
    for (const c of marginCharges) {
      const key = `${c.year}-${c.month}`;
      const m = monthlyMap.get(key) ?? { year: c.year, month: c.month, totalHT: 0, totalTTC: 0, count: 0 };
      m.totalHT += c.amountHT;
      m.totalTTC += c.amountTTC;
      m.count += 1;
      monthlyMap.set(key, m);
    }
    const monthlySeries = Array.from(monthlyMap.values())
      .sort((a, b) => (a.year - b.year) || (a.month - b.month))
      .map(m => ({
        ...m,
        label: `${String(m.month).padStart(2, '0')}/${m.year}`,
      }));

    // Catégories / Fournisseurs / Enseignes distinctes (pour dropdowns)
    const [allCategories, allVendors, allEnseignes] = await Promise.all([
      db.charge.findMany({ select: { category: true }, distinct: ['category'], orderBy: { category: 'asc' } }),
      db.charge.findMany({
        select: { vendor: true },
        distinct: ['vendor'],
        where: { vendor: { not: null } },
        orderBy: { vendor: 'asc' },
      }),
      db.charge.findMany({
        select: { enseigne: true },
        distinct: ['enseigne'],
        where: { enseigne: { not: null } },
        orderBy: { enseigne: 'asc' },
      }),
    ]);

    return NextResponse.json({
      ok: true,
      data: charges,
      topVendors,
      topCategories,
      monthlySeries,
      categories: allCategories.map((c) => c.category),
      vendors: allVendors.map((v) => v.vendor).filter(Boolean),
      enseignes: allEnseignes.map((e) => e.enseigne).filter(Boolean),
      previousPeriod,
      marginPreview,
      period: currentStart && currentEnd
        ? { start: currentStart.toISOString().split('T')[0], end: currentEnd.toISOString().split('T')[0] }
        : null,
    }, {
      headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' },
    });
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : 'Erreur' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/charges — crée une charge manuellement
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { date, category, subLabel, vendor, amountHT, amountTTC, enseigne, allocationMethod } = body;

    if (!date || !category || amountHT == null) {
      return NextResponse.json(
        { ok: false, error: 'Champs requis: date, category, amountHT' },
        { status: 400 }
      );
    }

    const d = new Date(date);
    if (isNaN(d.getTime())) {
      return NextResponse.json({ ok: false, error: 'Date invalide' }, { status: 400 });
    }

    const finalHT = parseFloat(amountHT);
    const finalTTC = amountTTC ? parseFloat(amountTTC) : finalHT;

    const deduplicationKey = `MANUAL|${d.toISOString().split('T')[0]}|${category}|${finalHT.toFixed(2)}|${subLabel ?? ''}|${vendor ?? ''}`;

    const charge = await db.charge.create({
      data: {
        date: d,
        month: d.getMonth() + 1,
        year: d.getFullYear(),
        category,
        subLabel: subLabel ?? null,
        vendor: vendor ?? null,
        amountHT: finalHT,
        amountTTC: finalTTC,
        enseigne: enseigne || null,
        allocationMethod: allocationMethod || ((enseigne || isChargeDirecte(category)) ? 'DIRECT' : 'GLOBAL'),
        source: 'MANUAL',
        deduplicationKey,
      },
    });

    return NextResponse.json({ ok: true, data: charge });
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : 'Erreur' },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/charges?id=XXX — supprime une charge
 * (utilise query string car le body n'est pas standard pour DELETE)
 */
export async function DELETE(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get('id');
    if (!id) {
      return NextResponse.json({ ok: false, error: 'ID requis' }, { status: 400 });
    }
    await db.charge.delete({ where: { id } });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : 'Erreur' },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/charges?id=<chargeId>
 * Body: { category?: string, allocationMethod?: 'DIRECT'|'GLOBAL', ... }
 *
 * Permet de corriger manuellement la catégorie d'une charge (override) et
 * recalcule allocationMethod si la catégorie change.
 */
export async function PATCH(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get('id');
    if (!id) {
      return NextResponse.json({ ok: false, error: 'ID requis' }, { status: 400 });
    }
    const body = await req.json();
    const { category, allocationMethod } = body as { category?: string; allocationMethod?: string };

    const data: Record<string, unknown> = {};
    if (category && category.trim()) {
      data.category = category.trim();
      // Recalcule allocationMethod selon la nouvelle catégorie, sauf si
      // l'appelant impose explicitement allocationMethod.
      if (!allocationMethod) {
        data.allocationMethod = isChargeDirecte(category.trim()) ? 'DIRECT' : 'GLOBAL';
      }
    }
    if (allocationMethod && ['DIRECT', 'GLOBAL', 'PROPORTIONAL'].includes(allocationMethod)) {
      data.allocationMethod = allocationMethod;
    }
    if (body.enseigne !== undefined) data.enseigne = body.enseigne || null;
    // Édition du montant (utile pour ajuster manuellement les salaires saisie par saisie).
    if (body.amountHT !== undefined) {
      const ht = parseFloat(body.amountHT);
      if (!isNaN(ht)) data.amountHT = ht;
    }
    if (body.amountTTC !== undefined) {
      const ttc = parseFloat(body.amountTTC);
      if (!isNaN(ttc)) data.amountTTC = ttc;
    } else if (body.amountHT !== undefined && !isNaN(parseFloat(body.amountHT))) {
      // Si seul amountHT est fourni, on aligne amountTTC (charges sans TVA, ex: salaires).
      data.amountTTC = parseFloat(body.amountHT);
    }
    if (body.subLabel !== undefined) data.subLabel = body.subLabel || null;
    if (body.date !== undefined) {
      const d = new Date(body.date);
      if (!isNaN(d.getTime())) {
        data.date = d;
        data.month = d.getMonth() + 1;
        data.year = d.getFullYear();
      }
    }

    if (Object.keys(data).length === 0) {
      return NextResponse.json({ ok: false, error: 'Rien à modifier' }, { status: 400 });
    }

    const updated = await db.charge.update({ where: { id }, data });
    return NextResponse.json({ ok: true, charge: updated });
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : 'Erreur' },
      { status: 500 },
    );
  }
}
