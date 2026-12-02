import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { getSalairesBase, isSalairesCat, nbMoisPeriode } from '@/lib/salaires-base';

// Les totaux salaires (affectés/retirés) changent au toggle : ne jamais cacher.
export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * GET /api/products/marge-estimee/charges-summary?startDate=JJ/MM/AAAA&endDate=JJ/MM/AAAA
 *
 * Retourne les charges de la période agrégées par catégorie, avec pour chaque
 * catégorie: montant total TTC, allocationMethod dominante, et nombre de lignes.
 *
 * Utilisé par la grille tarifaire pour permettre à l'utilisateur de reclasser
 * une catégorie en DIRECT/INDIRECT et déclencher un recalcul de la marge.
 *
 * SALAIRES: on affiche les salaires RÉELS du/des mois sélectionné(s), regroupés
 * par bénéficiaire (vendor), avec le flag excludedFromMargin de chaque ligne.
 * Si un mois de la période n'a pas encore de salaire importé (mois futur ou non
 * soldé), on complète avec la base mensuelle (dernier montant connu) pour ce
 * mois manquant — afin que l'aperçu ne tombe pas à 0 sur un mois pas encore payé.
 * La projection × nbMois ne s'applique PLUS à une base figée: le total affiché
 * est la somme réelle des lignes du mois sélectionné (+ complément mois manquants).
 */
export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const startDateStr = searchParams.get('startDate');
    const endDateStr = searchParams.get('endDate');

    if (!startDateStr || !endDateStr) {
      return NextResponse.json({ ok: false, error: 'startDate et endDate requis (JJ/MM/AAAA)' }, { status: 400 });
    }
    const m1 = startDateStr.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    const m2 = endDateStr.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (!m1 || !m2) {
      return NextResponse.json({ ok: false, error: 'Format date invalide (JJ/MM/AAAA)' }, { status: 400 });
    }
    const start = new Date(parseInt(m1[3]), parseInt(m1[2]) - 1, parseInt(m1[1]));
    const end = new Date(parseInt(m2[3]), parseInt(m2[2]) - 1, parseInt(m2[1]), 23, 59, 59);

    const charges = await db.charge.findMany({
      where: { date: { gte: start, lte: end } },
      select: {
        id: true, category: true, subLabel: true, vendor: true, date: true,
        amountTTC: true, amountHT: true, vatRate: true,
        allocationMethod: true, enseigne: true, excludedFromMargin: true,
      },
    });

    // Ne conserve que les charges de marge (excludedFromMargin=false). Les
    // opérations bancaires de suivi (règlements fournisseurs) sont exclues pour
    // ne pas gonfler les totaux par catégorie (elles doublonnent avec K FACTORY).
    const marginCharges = charges.filter(c => !c.excludedFromMargin);

    // Agrège par catégorie (hors salaires — gérés séparément ci-dessous)
    const byCat = new Map<string, { amountTTC: number; amountHT: number; count: number; direct: number; indirect: number; proportional: number; enseignes: Set<string> }>();
    for (const c of marginCharges) {
      if (isSalairesCat(c.category)) continue; // salaires traités à part
      const cat = c.category || '(sans catégorie)';
      const cur = byCat.get(cat) ?? { amountTTC: 0, amountHT: 0, count: 0, direct: 0, indirect: 0, proportional: 0, enseignes: new Set<string>() };
      cur.amountTTC += c.amountTTC;
      cur.amountHT += c.amountHT;
      cur.count++;
      if (c.allocationMethod === 'DIRECT') cur.direct++;
      else if (c.allocationMethod === 'PROPORTIONAL') cur.proportional++;
      else cur.indirect++;
      if (c.enseigne) cur.enseignes.add(c.enseigne);
      byCat.set(cat, cur);
    }

    // Détermine l'allocation dominante par catégorie
    const result = Array.from(byCat.entries()).map(([category, v]) => {
      let dominant: 'DIRECT' | 'GLOBAL' | 'PROPORTIONAL' = 'GLOBAL';
      if (v.direct >= v.indirect && v.direct >= v.proportional && v.direct > 0) dominant = 'DIRECT';
      else if (v.proportional > v.indirect && v.proportional > 0) dominant = 'PROPORTIONAL';
      return {
        category,
        amountTTC: v.amountTTC,
        amountHT: v.amountHT,
        count: v.count,
        allocationMethod: dominant,
        directCount: v.direct,
        indirectCount: v.indirect,
        proportionalCount: v.proportional,
        enseignes: Array.from(v.enseignes).slice(0, 3),
      };
    }).sort((a, b) => b.amountTTC - a.amountTTC);

    // === SALAIRES: lignes réelles du/des mois sélectionné(s) + complément mois manquants ===
    const nbMonths = nbMoisPeriode(start, end);

    // Salaires réels de la période: on prend TOUTES les lignes salaires (incluses
    // ET exclues via excludedFromMargin) pour pouvoir afficher les lignes retirées
    // en barré. marginCharges (ci-dessus) ne contient que les incluses, donc on
    // repart de `charges` non filtré.
    const salairesPeriode = charges.filter(c => isSalairesCat(c.category));

    // Regroupe par bénéficiaire (vendor) pour l'affichage d'une ligne par personne.
    // Si un bénéficiaire a plusieurs versements dans la période (ex: 2 mois), on
    // les somme sur sa ligne. Le flag excludedFromMargin vient de la ligne la
    // plus récente du bénéficiaire (cohérent avec getSalairesBase).
    type SalaireLine = {
      id: string;
      category: string;
      subLabel: string | null;
      vendor: string | null;
      date: string;
      amountTTC: number;
      amountHT: number;
      excludedFromMargin: boolean;
      isBase: boolean; // true si ligne de complément (mois manquant), false si réelle
      nbMoisReels: number; // nb de mois réellement couverts par cette ligne
    };
    const salaireMap = new Map<string, SalaireLine>();
    for (const c of salairesPeriode) {
      const key = ((c.vendor ?? '').trim()) || (c.subLabel ?? c.category);
      const cur = salaireMap.get(key);
      if (cur) {
        cur.amountTTC += c.amountTTC;
        cur.amountHT += c.amountHT;
        cur.nbMoisReels += 1;
        // excludedFromMargin = ligne la plus récente
        if (c.date.getTime() > new Date(cur.date).getTime()) {
          cur.excludedFromMargin = c.excludedFromMargin;
          cur.date = c.date.toISOString();
        }
      } else {
        salaireMap.set(key, {
          id: c.id,
          category: c.category,
          subLabel: c.subLabel,
          vendor: c.vendor,
          date: c.date.toISOString(),
          amountTTC: c.amountTTC,
          amountHT: c.amountHT,
          excludedFromMargin: c.excludedFromMargin,
          isBase: false,
          nbMoisReels: 1,
        });
      }
    }

    // Mois couverts par les salaires réels (pour le complément)
    const moisAvecSalaires = new Set(
      salairesPeriode.map(c => `${c.date.getFullYear()}-${c.date.getMonth() + 1}`)
    );
    const moisManquants = Math.max(0, nbMonths - moisAvecSalaires.size);

    // Complément: si des mois n'ont pas de salaires importés, on ajoute une ligne
    // "Base (mois à venir)" = base mensuelle × mois manquants, pour que l'aperçu
    // ne tombe pas à 0 sur un mois non encore soldé.
    const salairesBase = await getSalairesBase();
    const baseIncludedTTC = salairesBase
      .filter(s => !s.excludedFromMargin)
      .reduce((s, l) => s + l.amountTTC, 0);
    const baseExcludedTTC = salairesBase
      .filter(s => s.excludedFromMargin)
      .reduce((s, l) => s + l.amountTTC, 0);

    const salaireLines: SalaireLine[] = Array.from(salaireMap.values())
      .sort((a, b) => b.amountTTC - a.amountTTC);

    // Ajoute une ligne de complément si nécessaire
    if (moisManquants > 0 && (baseIncludedTTC + baseExcludedTTC) > 0) {
      salaireLines.push({
        id: 'BASE_COMPLEMENT',
        category: 'Salaires & charges sociales',
        subLabel: moisManquants === 1 ? 'Mois à venir (base estimée)' : `${moisManquants} mois à venir (base estimée)`,
        vendor: null,
        date: end.toISOString(),
        amountTTC: (baseIncludedTTC + baseExcludedTTC) * moisManquants,
        amountHT: (baseIncludedTTC + baseExcludedTTC) * moisManquants, // approx HT=TTC pour le complément
        excludedFromMargin: false,
        isBase: true,
        nbMoisReels: 0,
      });
    }

    // Totaux = somme réelle des lignes (incluses/exclues)
    const salairesIncludedTTC = salaireLines
      .filter(l => !l.excludedFromMargin)
      .reduce((s, l) => s + l.amountTTC, 0);
    const salairesExcludedTTC = salaireLines
      .filter(l => l.excludedFromMargin)
      .reduce((s, l) => s + l.amountTTC, 0);

    return NextResponse.json({
      ok: true,
      charges: result,
      total: result.reduce((s, r) => s + r.amountTTC, 0),
      // Détail des lignes de salaires: RÉELLES du mois sélectionné (+ complément
      // mois manquants). amountTTC = total de la ligne sur la période (pas une
      // base mensuelle figée). Le toggle excludedFromMargin est respecté.
      salaireLines,
      salairesIncludedTTC,
      salairesExcludedTTC,
      salairesTotalTTC: salairesIncludedTTC + salairesExcludedTTC,
      // Nombre de mois couverts par la période (affichage informatif).
      salairesMoisCount: nbMonths,
      // Indique si des mois manquent (pour l'affichage du complément).
      moisManquants,
    });
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : 'Erreur' },
      { status: 500 }
    );
  }
}
