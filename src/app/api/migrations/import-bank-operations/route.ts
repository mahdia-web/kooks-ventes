import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import * as fs from 'fs';

export const maxDuration = 60;

/**
 * POST /api/migrations/import-bank-operations
 *
 * Importe les opérations de débit bancaire (export LCL compte chèque *7120*)
 * d'août à novembre 2026, en les reclassant dans les catégories de charges
 * existantes (alignées sur le PCG et les libellés de K FACTORY).
 *
 * Source: upload/OPERATIONS_20261202Aoute à Novembre.csv (ISO-8859-1, ;)
 *
 * Stratégie anti-double-comptabilité:
 *   - Les salaires + charges sociales (39 opérations, 60 393 €) REMPLACENT le
 *     calcul salarial incomplet en base (seulement 2 lignes en octobre). On
 *     supprime d'abord les anciennes lignes "Salaires & charges sociales"
 *     d'août-nov, puis on insère le détail bancaire. excludedFromMargin=false.
 *   - Les autres opérations (transport, énergie, achats, virements fournisseurs)
 *     sont AJOUTÉES avec excludedFromMargin=true: elles servent au suivi des
 *     règlements réels (délais de paiement) sans doubler la marge, car ces
 *     dépenses sont déjà comptabilisées via les exports K FACTORY (achats
 *     matières, etc.).
 *   - Les échéances de prêt (20 ops, 46 506 €) ne sont PAS importées: c'est un
 *     mouvement de trésorerie (remboursement d'emprunt), pas une charge.
 *
 * Reclassage par libellé bancaire (l'export n'a pas de compte comptable):
 *   - "SALAIRE" + "/BEN XXX" -> Salaires & charges sociales (détail bénéficiaire)
 *   - URSSAF/AG2R/CEP/PRÉVOYANCE -> Salaires & charges sociales
 *   - CHRONOFRESH/SAMADA/ECOLISE/STEF -> Transport sur ventes
 *   - EDF/TOTALENERGIES -> Énergie — Eau & électricité
 *   - AXA -> Primes d'assurance
 *   - ORANGE/FREE -> Téléphone / Télécom
 *   - DGFiP/IMPOT -> Autres impôts & taxes
 *   - FACEBK/HIGHCO -> Marketing & publicité
 *   - COSTCO/CARREFOUR/AUCHAN (CB) -> Achats (sous-catégorie)
 *   - VIR SEPA K FACT - FOURNISSEUR -> catégorie selon fournisseur (aligné K FACT)
 *
 * Idempotente: deduplicationKey = hash(date|montant|catégorie|libellé court).
 */

interface BankOp {
  date: string;           // DD/MM/YYYY
  day: number; month: number; year: number;
  libelle: string;
  debit: number;
}

function parseDate(s: string): { day: number; month: number; year: number; date: Date } | null {
  const m = s.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return null;
  const day = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const year = parseInt(m[3], 10);
  return { day, month, year, date: new Date(year, month - 1, day) };
}

/** Convertit une opération reçue en JSON (du script local) en BankOp validée. */
function normalizeIncomingOp(r: Record<string, unknown>): BankOp | null {
  const dateStr = String(r.date ?? '').trim();
  const libelle = String(r.libelle ?? '').trim();
  const debitNum = typeof r.debit === 'number' ? r.debit : parseFloat(String(r.debit ?? '0').replace(',', '.'));
  if (!dateStr || !libelle || !debitNum || isNaN(debitNum)) return null;
  const d = parseDate(dateStr);
  if (!d) return null;
  return {
    date: dateStr,
    day: d.day, month: d.month, year: d.year,
    libelle,
    debit: Math.round(debitNum * 100) / 100,
  };
}

function normalize(s: string): string {
  return s.toUpperCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[''`]/g, ' ');
}

/**
 * Reclassage: retourne { category, vendor, subLabel, excludedFromMargin, isSalary }
 */
function reclassify(libelle: string): {
  category: string;
  vendor: string;
  subLabel: string;
  excludedFromMargin: boolean;
  isSalary: boolean;
  skip: boolean;  // true = ne pas importer (ex: prêt)
} {
  const l = normalize(libelle);

  // === Prêt = hors charges (trésorerie) ===
  if (/ECHEANCE PRET/.test(l)) {
    return { category: '', vendor: '', subLabel: '', excludedFromMargin: true, isSalary: false, skip: true };
  }

  // === Salaires (virements K FACT - SALAIRE) ===
  if (/SALAIRE/.test(l) && /K FACT/.test(l)) {
    const m = libelle.match(/\/BEN ([^/]+?)(?:\/|$)/);
    const ben = m ? m[1].trim() : 'Bénéficiaire';
    const m2 = libelle.match(/SALAIRE\s+([A-ZÉÉ]{3,4}\s*\d{2})/i);
    const mois = m2 ? m2[1].trim() : '';
    return {
      category: 'Salaires & charges sociales',
      vendor: ben,
      subLabel: `Salaire ${mois} ${ben}`.trim(),
      excludedFromMargin: false,
      isSalary: true,
      skip: false,
    };
  }

  // === Charges sociales ===
  if (/URSSAF|AG2R|REUNICA|CEP TRESO SANTE|PREVOYANCE|MUTUELLE|POLE EMPLOI|PÔLE EMPLOI|RETRAITE|ARCCO|AGIRC|CNSS|GIE AG2R/.test(l)) {
    // Capture le nom de l'organisme entre "PRLV SEPA" et "ECH/"
    const m = libelle.match(/PRLV SEPA (.+?) ECH/);
    let org = m ? m[1].trim() : 'Organisme social';
    // Simplifie les noms longs: "URSSAF D ILE DE FRANCE" -> "URSSAF", "GIE AG2R REUNICA" -> "AG2R REUNICA"
    if (/URSSAF/.test(org)) org = 'URSSAF';
    else if (/GIE AG2R|AG2R/.test(org)) org = 'AG2R REUNICA';
    else if (/CEP TRESO|CEP/.test(org)) org = 'CEP PRÉVOYANCE';
    return {
      category: 'Salaires & charges sociales',
      vendor: org,
      subLabel: `Charges sociales ${org}`,
      excludedFromMargin: false,
      isSalary: false,
      skip: false,
    };
  }

  // === Transport ===
  if (/CHRONOFRESH|CHRONO FRESH|SAMADA|ECOLISE|STEF INTERNATIONAL|STEF |TRANSPORT/.test(l)) {
    let vendor = 'Transporteur';
    if (/CHRONOFRESH/.test(l)) vendor = 'CHRONOFRESH';
    else if (/SAMADA/.test(l)) vendor = 'SAMADA';
    else if (/ECOLISE/.test(l)) vendor = 'ECOLISE';
    else if (/STEF/.test(l)) vendor = 'STEF INTERNATIONAL';
    return { category: 'Transport sur ventes', vendor, subLabel: `Règlement ${vendor}`, excludedFromMargin: true, isSalary: false, skip: false };
  }

  // === Énergie ===
  if (/EDF|TOTALENERGIES|ENGIE|GAZ|ELECTRIC/.test(l)) {
    let vendor = 'EDF';
    if (/TOTALENERGIES/.test(l)) vendor = 'TOTALENERGIES';
    else if (/ENGIE/.test(l)) vendor = 'ENGIE';
    return { category: 'Énergie — Eau & électricité', vendor, subLabel: `Électricité/énergie ${vendor}`, excludedFromMargin: true, isSalary: false, skip: false };
  }

  // === Assurance ===
  if (/AXA|ASSURANCE|MAAF|MATMUT/.test(l)) {
    return { category: "Primes d'assurance", vendor: 'AXA', subLabel: "Prime d'assurance", excludedFromMargin: true, isSalary: false, skip: false };
  }

  // === Télécom ===
  if (/ORANGE|SFR|BOUYGUES|FREE|TELECOM/.test(l)) {
    let vendor = 'ORANGE';
    if (/FREE/.test(l)) vendor = 'FREE';
    else if (/SFR/.test(l)) vendor = 'SFR';
    return { category: 'Télécommunications & hébergement', vendor, subLabel: `Abonnement ${vendor}`, excludedFromMargin: true, isSalary: false, skip: false };
  }

  // === Taxes & impôts ===
  if (/DGFIP|IMPOT|TVA|TAXE|CFE|CVAE/.test(l)) {
    return { category: 'Autres impôts & taxes', vendor: 'DGFiP', subLabel: 'Impôt/taxe', excludedFromMargin: true, isSalary: false, skip: false };
  }

  // === Marketing (Facebook CB, HIGHCO) ===
  if (/FACEBK|FACEBOOK|HIGHCO|HIGHCODATA/.test(l)) {
    let vendor = 'HIGHCODATA';
    if (/FACEBK|FACEBOOK/.test(l)) vendor = 'FACEBOOK';
    return { category: 'Marketing & publicité', vendor, subLabel: `Marketing ${vendor}`, excludedFromMargin: true, isSalary: false, skip: false };
  }

  // === Achats carte bancaire (commerçants) ===
  if (/FACTURE CARTE|CARTE.*4974/.test(l)) {
    if (/COSTCO/.test(l)) return { category: 'Achats matières premières', vendor: 'COSTCO FRANCE', subLabel: 'Achat Costco (CB)', excludedFromMargin: true, isSalary: false, skip: false };
    if (/CARREFOUR/.test(l)) return { category: 'Achats matières premières', vendor: 'CARREFOUR', subLabel: 'Achat Carrefour (CB)', excludedFromMargin: true, isSalary: false, skip: false };
    if (/AUCHAN/.test(l)) return { category: 'Achats matières premières', vendor: 'AUCHAN', subLabel: 'Achat Auchan (CB)', excludedFromMargin: true, isSalary: false, skip: false };
    if (/INTERMARCHE/.test(l)) return { category: 'Achats matières premières', vendor: 'INTERMARCHE', subLabel: 'Achat Intermarché (CB)', excludedFromMargin: true, isSalary: false, skip: false };
    if (/LAPOSTE|LA POSTE/.test(l)) return { category: 'Frais postaux', vendor: 'LA POSTE', subLabel: 'Frais postaux (CB)', excludedFromMargin: true, isSalary: false, skip: false };
    if (/UBER|EATS/.test(l)) return { category: 'Repas & restauration', vendor: 'UBER EATS', subLabel: 'Repas (CB)', excludedFromMargin: true, isSalary: false, skip: false };
    if (/CIRAGAN|RESTAURANT/.test(l)) return { category: 'Repas & restauration', vendor: 'CIRAGAN', subLabel: 'Repas (CB)', excludedFromMargin: true, isSalary: false, skip: false };
    if (/GANDI/.test(l)) return { category: 'Logiciels & abonnements (immobilisation)', vendor: 'GANDI', subLabel: 'Hébergement domaine (CB)', excludedFromMargin: true, isSalary: false, skip: false };
    // Autre CB
    return { category: 'Divers services', vendor: 'CARTE BANCAIRE', subLabel: `Achat CB ${libelle.slice(0, 40)}`, excludedFromMargin: true, isSalary: false, skip: false };
  }

  // === Virements K FACT - règlements fournisseurs ===
  if (/VIR SEPA EMIS.*K FACT/.test(l)) {
    // Extraction du motif pour identifier le fournisseur
    const m = libelle.match(/\/MOTIF K FACT\s*-\s*([A-Z]+)/);
    const code = m ? m[1].trim() : 'FOURNISSEUR';
    // Mapping code -> catégorie alignée sur K FACTORY
    const fournisseurMap: Record<string, { category: string; vendor: string }> = {
      BONCOLAC: { category: 'Achats matières premières', vendor: 'BONCOLAC' },
      FLECHARD: { category: 'Achats matières premières', vendor: 'FLECHARD' },
      STG: { category: 'Transport sur ventes', vendor: 'STG' },
      SERTIC: { category: 'Sous-traitance', vendor: 'SERTIC' },
      ELLIPSON: { category: 'Honoraires juridiques & comptables', vendor: 'ELLIPSON' },
      INEXTENSO: { category: 'Honoraires juridiques & comptables', vendor: 'INEXTENSO' },
      CABINET: { category: 'Honoraires juridiques & comptables', vendor: 'CABINET BLONDIEAU' },
      HIGHCO: { category: 'Marketing & publicité', vendor: 'HIGHCODATA' },
      SUP: { category: 'Marketing & publicité', vendor: 'SUP DE PUB' },
      ECOLISE: { category: 'Transport sur ventes', vendor: 'ECOLISE' },
      SAMADA: { category: 'Transport sur ventes', vendor: 'SAMADA' },
      CARTONDUL: { category: 'Emballages & conditionnements', vendor: 'CARTONDUL' },
      SCAPNOR: { category: 'Achats matières premières', vendor: 'SCAPNOR' },
      LECASUD: { category: 'Achats matières premières', vendor: 'LECASUD' },
      MDC: { category: 'Achats matières premières', vendor: 'MOULINS DE CHARS' },
      BARRY: { category: 'Achats matières premières', vendor: 'BARRY' },
      SUPPLYFRESH: { category: 'Achats matières premières', vendor: 'SUPPLYFRESH' },
      SIDELY: { category: 'Achats matières premières', vendor: 'SIDELY' },
      ARKOSE: { category: 'Études & prestations de services', vendor: 'ARKOSE' },
      JAMYSO: { category: 'Études & prestations de services', vendor: 'JAMYSO' },
      SALSIFY: { category: 'Études & prestations de services', vendor: 'SALSIFY' },
      ATGP: { category: 'Études & prestations de services', vendor: 'ATGP' },
      FPMS: { category: 'Études & prestations de services', vendor: 'FPMS' },
      EXP: { category: 'Transport sur ventes', vendor: 'EXP AIR' },
      PMO: { category: 'Achats matières premières', vendor: 'PMO' },
      // Notes de frais / remboursements employés
      MANDAT: { category: 'Déplacements & missions', vendor: 'NOTE DE FRAIS' },
      REMB: { category: 'Déplacements & missions', vendor: 'REMBOURSEMENT' },
      RI: { category: 'Déplacements & missions', vendor: 'REMBOURSEMENT' },
      ARN: { category: 'Déplacements & missions', vendor: 'REMBOURSEMENT ARN' },
      IK: { category: 'Déplacements & missions', vendor: 'INDEMNITÉS KILOMÉTRIQUES' },
      AVANCE: { category: 'Déplacements & missions', vendor: 'AVANCE DE FRAIS' },
      ALS: { category: 'Divers services', vendor: 'ALS' },
      NOUGAT: { category: 'Honoraires juridiques & comptables', vendor: 'NOUGAT CHABERT' },
      DK: { category: 'Honoraires juridiques & comptables', vendor: 'DK PARTNERS' },
      BROCARD: { category: 'Honoraires', vendor: 'AGENCE BROCARD' },
      CAP: { category: 'Honoraires', vendor: 'CAP FRAIS' },
    };
    const info = fournisseurMap[code] || { category: 'Divers services', vendor: code };
    return {
      category: info.category,
      vendor: info.vendor,
      subLabel: `Règlement ${info.vendor}`,
      excludedFromMargin: true,
      isSalary: false,
      skip: false,
    };
  }

  // === Prélèvements fournisseurs divers (GoCardless, etc.) ===
  if (/PRLV SEPA/.test(l)) {
    const m = libelle.match(/PRLV SEPA ([^ ]+(?: [^ ]+)?(?: [^ ]+)?(?: [^ ]+)?) ECH/);
    const vendor = m ? m[1].trim() : 'FOURNISSEUR PRLV';
    return { category: 'Divers services', vendor, subLabel: `Prélèvement ${vendor}`, excludedFromMargin: true, isSalary: false, skip: false };
  }

  // === Chèques ===
  if (/CHEQUE/.test(l)) {
    return { category: 'Divers services', vendor: 'CHÈQUE', subLabel: libelle.slice(0, 50), excludedFromMargin: true, isSalary: false, skip: false };
  }

  // === Frais bancaires ===
  if (/FRAIS BANCAIRE|COTISATION|COMMISSION BANQUE/.test(l)) {
    return { category: 'Frais bancaires & financiers', vendor: 'LCL', subLabel: 'Frais bancaires', excludedFromMargin: true, isSalary: false, skip: false };
  }

  // === Fallback: divers services ===
  return { category: 'Divers services', vendor: 'BANQUE LCL', subLabel: libelle.slice(0, 50), excludedFromMargin: true, isSalary: false, skip: false };
}

function parseCsv(filePath: string): BankOp[] {
  // Lit en ISO-8859-1 (export LCL) et convertit en UTF-8
  const buf = fs.readFileSync(filePath);
  const text = buf.toString('latin1');
  const lines = text.split(/\r?\n/);

  // Trouve la ligne d'en-tête "Statut;Date;Valeur;Libellé..."
  let headerIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('Statut;Date;Valeur;')) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx < 0) throw new Error('Ligne d\'en-tête "Statut;Date;Valeur;..." introuvable');

  const headers = lines[headerIdx].split(';');
  const idx = {
    date: headers.indexOf('Date'),
    libelle: headers.indexOf('Libellé'),
    debit: headers.indexOf('Débit'),
  };

  const ops: BankOp[] = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const cols = line.split(';');
    const dateStr = cols[idx.date]?.trim() || '';
    const libelle = cols[idx.libelle]?.trim() || '';
    const debitStr = cols[idx.debit]?.trim() || '';
    if (!dateStr || !libelle || !debitStr) continue;
    const d = parseDate(dateStr);
    if (!d) continue;
    const debit = parseFloat(debitStr.replace(/\s/g, '').replace(',', '.'));
    if (isNaN(debit) || debit === 0) continue;
    ops.push({ date: dateStr, day: d.day, month: d.month, year: d.year, libelle, debit });
  }
  return ops;
}

export async function POST(req: Request) {
  console.log('[import-bank-operations] Starting');
  try {
    let ops: BankOp[] = [];
    let source = 'unknown';
    const contentType = req.headers.get('content-type') || '';

    if (contentType.includes('application/json')) {
      // Mode production: opérations envoyées en JSON (le fichier CSV n'est pas
      // accessible sur Vercel — il est parsé côté agent puis envoyé ici).
      source = 'json-body';
      const body = await req.json().catch(() => ({}));
      const raw = Array.isArray(body) ? body : body.operations;
      if (!Array.isArray(raw) || raw.length === 0) {
        return NextResponse.json({ ok: false, error: 'Body JSON attendu: { operations: [...] }' }, { status: 400 });
      }
      for (const r of raw) {
        const op = normalizeIncomingOp(r as Record<string, unknown>);
        if (op) ops.push(op);
      }
      console.log(`[import-bank-operations] ${ops.length} opérations reçues en JSON`);
    } else {
      // Mode dev: fichier local
      const FILE = 'upload/OPERATIONS_20261202Aoute à Novembre.csv';
      source = FILE;
      if (!fs.existsSync(FILE)) {
        return NextResponse.json({
          ok: false,
          error: `Fichier introuvable: ${FILE}. En production, envoyez les opérations en JSON: POST Content-Type: application/json, body { operations: [...] }.`,
        }, { status: 400 });
      }
      ops = parseCsv(FILE);
    }

    console.log(`[import-bank-operations] ${ops.length} opérations de débit parsées, total ${ops.reduce((s, o) => s + o.debit, 0).toFixed(2)} €`);

    // 1. Supprime les anciennes lignes "Salaires & charges sociales" d'août-nov 2026
    //    (seulement 2 lignes en base, calcul incomplet -> on remplace par le détail bancaire)
    const deletedSalaries = await db.charge.deleteMany({
      where: {
        year: 2026,
        month: { in: [8, 9, 10, 11] },
        category: 'Salaires & charges sociales',
      },
    });
    console.log(`[import-bank-operations] ${deletedSalaries.count} anciennes lignes salaires supprimées`);

    // 2. Reclasse et prépare les inserts
    const toInsert: Array<{
      deduplicationKey: string;
      date: Date;
      month: number;
      year: number;
      category: string;
      subLabel: string;
      vendor: string;
      amountHT: number;
      amountTTC: number;
      allocationMethod: string;
      source: string;
      filePath: string;
      excludedFromMargin: boolean;
    }> = [];

    let skippedPrets = 0;
    let salariesCount = 0;
    let salariesTotal = 0;
    let otherCount = 0;
    let otherTotal = 0;
    const byCategory: Record<string, { n: number; ht: number }> = {};

    for (const op of ops) {
      const r = reclassify(op.libelle);
      if (r.skip) {
        skippedPrets++;
        continue;
      }

      const deduplicationKey = `BANK|${op.date}|${op.debit.toFixed(2)}|${r.category}|${(r.vendor || '').slice(0, 30)}`;

      toInsert.push({
        deduplicationKey,
        date: new Date(op.year, op.month - 1, op.day),
        month: op.month,
        year: op.year,
        category: r.category,
        subLabel: r.subLabel,
        vendor: r.vendor,
        amountHT: op.debit,   // Montant bancaire = TTC (pas de HT distinct sur un export bancaire)
        amountTTC: op.debit,
        allocationMethod: 'GLOBAL',
        source: 'IMPORT',
        filePath: 'OPERATIONS_20261202Aoute à Novembre.csv',
        excludedFromMargin: r.excludedFromMargin,
      });

      if (r.isSalary || r.category === 'Salaires & charges sociales') {
        salariesCount++;
        salariesTotal += op.debit;
      } else {
        otherCount++;
        otherTotal += op.debit;
      }
      byCategory[r.category] = byCategory[r.category] || { n: 0, ht: 0 };
      byCategory[r.category].n++;
      byCategory[r.category].ht += op.debit;
    }

    console.log(`[import-bank-operations] ${toInsert.length} charges à insérer (${salariesCount} salaires, ${otherCount} autres, ${skippedPrets} prêts ignorés)`);

    // 3. Insert en lot (skipDuplicates pour idempotence)
    const BATCH = 100;
    let inserted = 0;
    let skippedDup = 0;
    for (let i = 0; i < toInsert.length; i += BATCH) {
      const batch = toInsert.slice(i, i + BATCH);
      try {
        const r = await db.charge.createMany({ data: batch, skipDuplicates: true });
        inserted += r.count;
        skippedDup += batch.length - r.count;
      } catch (e) {
        console.error(`[import-bank-operations] Erreur batch ${i}:`, e);
      }
    }
    console.log(`[import-bank-operations] ${inserted} charges insérées, ${skippedDup} doublons ignorés`);

    return NextResponse.json({
      ok: true,
      source,
      operationsParsees: ops.length,
      totalDebit: ops.reduce((s, o) => s + o.debit, 0),
      salariesDetail: {
        count: salariesCount,
        total: salariesTotal,
        anciennesLignesSupprimees: deletedSalaries.count,
      },
      autresCharges: {
        count: otherCount,
        total: otherTotal,
        excludedFromMargin: true,
      },
      pretsIgnores: skippedPrets,
      chargesInserees: inserted,
      doublonsIgnores: skippedDup,
      repartitionParCategorie: byCategory,
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[import-bank-operations] ERREUR:', msg);
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}

/**
 * GET /api/migrations/import-bank-operations
 * Aperçu sans modification: montre le reclassage qui serait appliqué.
 */
export async function GET() {
  try {
    const FILE = 'upload/OPERATIONS_20261202Aoute à Novembre.csv';
    if (!fs.existsSync(FILE)) {
      return NextResponse.json({ ok: false, error: `Fichier introuvable: ${FILE}` }, { status: 400 });
    }
    const ops = parseCsv(FILE);
    const preview: Array<{
      date: string; month: number; libelle: string; debit: number;
      category: string; vendor: string; subLabel: string;
      excludedFromMargin: boolean; skip: boolean;
    }> = [];
    const byCat: Record<string, { n: number; ht: number }> = {};
    let prets = 0;
    for (const op of ops) {
      const r = reclassify(op.libelle);
      preview.push({
        date: op.date, month: op.month, libelle: op.libelle.slice(0, 80), debit: op.debit,
        category: r.category, vendor: r.vendor, subLabel: r.subLabel,
        excludedFromMargin: r.excludedFromMargin, skip: r.skip,
      });
      if (r.skip) { prets++; continue; }
      byCat[r.category] = byCat[r.category] || { n: 0, ht: 0 };
      byCat[r.category].n++;
      byCat[r.category].ht += op.debit;
    }
    return NextResponse.json({
      ok: true,
      operations: ops.length,
      totalDebit: ops.reduce((s, o) => s + o.debit, 0),
      pretsIgnores: prets,
      repartitionParCategorie: byCat,
      apercu: preview.slice(0, 30),
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
