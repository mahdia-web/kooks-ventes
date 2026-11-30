import { NextResponse } from 'next/server';
import { db } from '@/lib/db';

/**
 * GET /api/migrations/diag-marge?year=2026&month=10
 *
 * Route de DIAGNOSTIC temporaire : compare les tables Sale et VolumeSale pour
 * identifier l'écart de CA entre la route marge-estimee (VolumeSale) et les
 * imports réels (Sale). À supprimer après résolution.
 */
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const year = parseInt(searchParams.get('year') ?? '2026', 10);
  const month = parseInt(searchParams.get('month') ?? '10', 10);

  // 1. Table Sale (BL importés) — CA agrégé par BL
  const sales = await db.sale.findMany({
    where: { year, month },
    select: { id: true, blNumber: true, date: true, enseigne: true, amountHT: true, amountTTC: true },
  });
  const saleTotalHT = sales.reduce((s, x) => s + x.amountHT, 0);
  const saleTotalTTC = sales.reduce((s, x) => s + x.amountTTC, 0);

  // 2. Table VolumeSale (détail produit) — CA = quantity × unitPrice
  const volumeSales = await db.volumeSale.findMany({
    where: { year, month },
    select: { id: true, date: true, enseigne: true, productLabel: true, quantity: true, unitPrice: true, factureRef: true },
  });
  const vsTotalHT = volumeSales.reduce((s, x) => s + (x.quantity * (x.unitPrice ?? 0)), 0);
  const vsWithoutPU = volumeSales.filter(x => x.unitPrice == null || x.unitPrice === 0).length;

  // 3. VolumeSale groupé par enseigne (pour repérer les écarts par client)
  const vsByEnseigne = new Map<string, { ca: number; lines: number; qty: number }>();
  for (const v of volumeSales) {
    const cur = vsByEnseigne.get(v.enseigne) ?? { ca: 0, lines: 0, qty: 0 };
    cur.ca += v.quantity * (v.unitPrice ?? 0);
    cur.lines += 1;
    cur.qty += v.quantity;
    vsByEnseigne.set(v.enseigne, cur);
  }

  // 4. Sale groupé par enseigne
  const saleByEnseigne = new Map<string, { ca: number; lines: number }>();
  for (const s of sales) {
    const cur = saleByEnseigne.get(s.enseigne) ?? { ca: 0, lines: 0 };
    cur.ca += s.amountHT;
    cur.lines += 1;
    saleByEnseigne.set(s.enseigne, cur);
  }

  // 5. Écart par enseigne (les 15 plus gros écarts)
  const allEnseignes = new Set([...vsByEnseigne.keys(), ...saleByEnseigne.keys()]);
  const ecarts = Array.from(allEnseignes).map(e => {
    const vs = vsByEnseigne.get(e) ?? { ca: 0, lines: 0, qty: 0 };
    const sl = saleByEnseigne.get(e) ?? { ca: 0, lines: 0 };
    return { enseigne: e, caVS: vs.ca, caSale: sl.ca, ecart: vs.ca - sl.ca, linesVS: vs.lines, linesSale: sl.lines };
  }).sort((a, b) => Math.abs(b.ecart) - Math.abs(a.ecart)).slice(0, 15);

  // 6. VolumeSale avec PU null/zero (peuvent fausser le calcul)
  const vsNoPU = volumeSales.filter(x => x.unitPrice == null || x.unitPrice === 0).slice(0, 10).map(x => ({
    enseigne: x.enseigne, label: x.productLabel, qty: x.quantity, pu: x.unitPrice, facture: x.factureRef,
  }));

  // 7. Doublons VolumeSale potentiels (même enseigne + même label + même qty + même pu)
  const dupKey = new Map<string, number>();
  for (const v of volumeSales) {
    const k = `${v.enseigne}|${v.productLabel}|${v.quantity}|${v.unitPrice ?? 0}`;
    dupKey.set(k, (dupKey.get(k) ?? 0) + 1);
  }
  const doublons = Array.from(dupKey.entries()).filter(([, n]) => n > 1).slice(0, 10);

  // 7b. Détail des doublons : pour le 1er groupe, montre les dates exactes
  //     (pour comprendre pourquoi la migration par date ne les détecte pas).
  const premierDoublonKey = doublons[0]?.[0];
  const doublonDetail = premierDoublonKey
    ? volumeSales
        .filter(v => `${v.enseigne}|${v.productLabel}|${v.quantity}|${v.unitPrice ?? 0}` === premierDoublonKey)
        .map(v => ({ id: v.id, date: v.date, enseigne: v.enseigne, label: v.productLabel, qty: v.quantity, pu: v.unitPrice }))
    : [];

  return NextResponse.json({
    ok: true,
    periode: { year, month },
    sale: { lignes: sales.length, totalHT: saleTotalHT, totalTTC: saleTotalTTC },
    volumeSale: {
      lignes: volumeSales.length,
      totalHT: vsTotalHT,
      lignesSansPU: vsWithoutPU,
      totalQty: volumeSales.reduce((s, x) => s + x.quantity, 0),
    },
    ecartGlobal: { ht: vsTotalHT - saleTotalHT, pct: saleTotalHT > 0 ? ((vsTotalHT - saleTotalHT) / saleTotalHT) * 100 : 0 },
    ecartsParEnseigne: ecarts,
    volumeSansPU: vsNoPU,
    doublonsPotentiels: doublons.map(([k, n]) => ({ key: k, count: n })),
    doublonDetail,
  });
}
