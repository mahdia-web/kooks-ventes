import { NextRequest, NextResponse } from 'next/server';
import * as XLSX from 'xlsx';
import { db } from '@/lib/db';
import { setCurrentPeriod } from '@/lib/dashboard-service';
import { normalizeEnseigne, similarityScore } from '@/lib/normalize-enseigne';

// Augmente le timeout Vercel à 60s (au lieu de 10s par défaut)
export const maxDuration = 60;

// POST /api/import
// Body: multipart/form-data avec champs "file" (Excel), "forceType", "forceAgent", "replaceDuplicates", "detectOnly"
export async function POST(req: NextRequest) {
  console.log('=== POST /api/import ===');
  try {
    const formData = await req.formData();
    const file = formData.get('file');
    const mappingRaw = formData.get('mapping') as string | null;
    const detectOnly = formData.get('detectOnly') === 'true';
    const forceType = (formData.get('forceType') as string | null) ?? 'auto';
    const forceAgent = (formData.get('forceAgent') as string | null) ?? '';
    const forceMonth = (formData.get('forceMonth') as string | null) ?? '';
    const forceYear = (formData.get('forceYear') as string | null) ?? '';
    const replaceDuplicates = formData.get('replaceDuplicates') === 'true';

    if (!file || !(file instanceof File)) {
      return NextResponse.json(
        { ok: false, error: 'Aucun fichier reçu.' },
        { status: 400 }
      );
    }

    // === Détection du format "CA temps réel" (sans colonne DATE) ===
    // Les exports temps réel (ex: ca-temps-reel-2026-11-01_2026-11-30.xlsx) n'ont
    // pas de colonne date : la période est encodée dans le nom du fichier, sous la
    // forme YYYY-MM-DD_YYYY-MM-DD. On l'extrait pour servir de date par défaut à
    // toutes les lignes (le 15 du mois, milieu de période).
    const fileName = file.name;
    const periodMatch = fileName.match(/(\d{4})-(\d{2})-\d{2}[_-]\d{4}-(\d{2})-\d{2}/);
    let inferredYear = 0;
    let inferredMonth = 0;
    if (periodMatch) {
      inferredYear = parseInt(periodMatch[1], 10);
      inferredMonth = parseInt(periodMatch[2], 10);
      // Vérifie la cohérence : début et fin de période doivent être le même mois
      if (parseInt(periodMatch[3], 10) !== inferredMonth) {
        // Période à cheval sur 2 mois : on prend le mois de début
      }
    }
    const overrideYear = forceYear ? parseInt(forceYear, 10) : inferredYear;
    const overrideMonth = forceMonth ? parseInt(forceMonth, 10) : inferredMonth;
    const hasDateOverride = overrideYear > 0 && overrideMonth > 0;

    console.log(`Fichier reçu : ${file.name} (${file.size} octets) detectOnly=${detectOnly} forceType=${forceType} forceAgent=${forceAgent} replaceDuplicates=${replaceDuplicates} dateOverride=${hasDateOverride ? `${overrideYear}-${overrideMonth}` : 'aucun'}`);

    let buffer: ArrayBuffer;
    try {
      buffer = await file.arrayBuffer();
    } catch {
      return NextResponse.json(
        { ok: false, error: 'Impossible de lire le fichier. Vérifiez qu\'il n\'est pas corrompu.' },
        { status: 400 }
      );
    }

    let workbook: XLSX.WorkBook;
    try {
      workbook = XLSX.read(buffer, { type: 'array', cellDates: true });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return NextResponse.json(
        { ok: false, error: `Format Excel non reconnu : ${msg}` },
        { status: 400 }
      );
    }

    console.log(`Feuilles détectées : ${workbook.SheetNames.join(', ')}`);

    // Cherche la feuille VENTES, sinon une feuille contenant "vente", sinon la 1ère
    let sheetName: string = workbook.SheetNames[0] ?? '';
    if (workbook.SheetNames.includes('VENTES')) {
      sheetName = 'VENTES';
    } else {
      const venteSheet = workbook.SheetNames.find((n) => /vente/i.test(n));
      if (venteSheet) sheetName = venteSheet;
    }
    console.log(`Feuille utilisée : ${sheetName}`);

    const sheet = workbook.Sheets[sheetName];

    // Détecte où sont les en-têtes (scanne 5 premières lignes)
    let headerRowIdx = 0;
    let headers: string[] = [];
    for (let tryRow = 0; tryRow < 5; tryRow++) {
      try {
        const testRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, {
          raw: false,
          defval: null,
          range: tryRow,
        });
        if (testRows.length === 0) continue;
        const testHeaders = Object.keys(testRows[0]).map((h) => h.toLowerCase());
        const hasDate = testHeaders.some((h) => h.includes('date'));
        const hasOther = testHeaders.some((h) =>
          h.includes('enseigne') || h.includes('client') || h.includes('montant') || h.includes('ca') || h.includes('ht')
        );
        if (hasDate && hasOther) {
          headerRowIdx = tryRow;
          headers = Object.keys(testRows[0]);
          break;
        }
      } catch {
        continue;
      }
    }

    if (headers.length === 0) {
      const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, {
        raw: false,
        defval: null,
      });
      if (rows.length === 0) {
        return NextResponse.json(
          { ok: false, error: `La feuille "${sheetName}" ne contient aucune donnée.` },
          { status: 400 }
        );
      }
      headers = Object.keys(rows[0]);
    }

    console.log(`En-têtes détectés (ligne ${headerRowIdx + 1}) : ${headers.join(', ')}`);

    // Lit les lignes en raw=false (texte) pour bien gérer les décimales françaises (436,16 vs 43616)
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, {
      raw: false,
      defval: null,
      range: headerRowIdx,
    });

    // Helper de normalisation (gère les accents et apostrophes)
    const normalize = (s: string) =>
      s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[''`]/g, '').trim();

    // Auto-détection des colonnes (avec unicité)
    const usedCols = new Set<string>();
    const findCol = (patterns: string[]): string | null => {
      // Passe 1 : égalité exacte (prioritaire pour éviter les faux positifs,
      // ex: "Commercial" ne doit pas matcher "Marge commerciale").
      for (const p of patterns) {
        const pl = normalize(p);
        const found = headers.find((h) => {
          if (usedCols.has(h)) return false;
          return normalize(h) === pl;
        });
        if (found) {
          usedCols.add(found);
          return found;
        }
      }
      // Passe 2 : inclusion (plus permissive)
      for (const p of patterns) {
        const pl = normalize(p);
        const found = headers.find((h) => {
          if (usedCols.has(h)) return false;
          return normalize(h).includes(pl);
        });
        if (found) {
          usedCols.add(found);
          return found;
        }
      }
      return null;
    };

    // Ordre important : du plus spécifique au moins spécifique pour éviter les conflits.
    // NB: "Marge commerciale" contient "commercial" → l'égalité exacte (passe 1) fait
    // que "Commercial" ne matcherait QUE la colonne "Commercial", pas "Marge commerciale".
    const auto = {
      taux: findCol(['% MARGE COMMERCIALE','MARGE COMMERCIALE','TAUX']),
      commission: findCol(['MONTANT COMMISSION','COMMISSION']),
      bl: findCol(['NUMERO BL','N° BL','NUMERO','N BL','BON DE LIVRAISON','BL','RÉFÉRENCE','REFERENCE','REF']),
      agent: findCol(['COMMERCIAL','AGENT','REPRESENTANT','VENDEUR']),
      reference: findCol(['RÉFÉRENCE','REFERENCE','REF']),
      type: findCol(['TYPE','CANAL','CIRCUIT']),
      enseigne: findCol(['ENSEIGNE','CLIENT','MAGASIN']),
      date: findCol(['DATE']),
      ht: findCol(['MONTANT HT','CA HT','MT HT','HT']),
      ttc: findCol(['MONTANT TTC','CA TTC','MT TTC','TTC']),
      // Ne pas détecter MOIS/ANNEE : on utilise toujours la date parsée
      mois: null as string | null,
      annee: null as string | null,
    };

    let mapping: typeof auto;
    if (mappingRaw) {
      try {
        const p = JSON.parse(mappingRaw);
        mapping = {
          taux: p.taux ?? auto.taux,
          commission: p.commission ?? auto.commission,
          bl: p.bl ?? auto.bl,
          agent: p.agent ?? auto.agent,
          reference: p.reference ?? auto.reference,
          type: p.type ?? auto.type,
          enseigne: p.enseigne ?? auto.enseigne,
          date: p.date ?? auto.date,
          ht: p.ht ?? auto.ht,
          ttc: p.ttc ?? auto.ttc,
          mois: null, // forcé : on n'utilise jamais de colonnes MOIS/ANNEE
          annee: null,
        };
        console.log('Mapping utilisateur + auto-détection :', mapping);
      } catch {
        return NextResponse.json(
          { ok: false, error: 'Mapping invalide (JSON malformé).' },
          { status: 400 }
        );
      }
    } else {
      mapping = auto;
      console.log('Mapping auto-détecté :', mapping);
    }

    // Validation
    // La colonne DATE est obligatoire SAUF pour le format "CA temps réel" où la
    // période est encodée dans le nom du fichier (ex: ca-temps-reel-2026-11-01_...).
    // Dans ce cas, hasDateOverride=true et on utilise le 15 du mois comme date.
    if (!mapping.date && !hasDateOverride) {
      return NextResponse.json(
        { ok: false, error: `Colonne "DATE" introuvable. Colonnes détectées : ${headers.join(', ')}. Astuce : pour un fichier sans date (format CA temps réel), nommez-le ca-temps-reel-AAAA-MM-01_AAAA-MM-30.xlsx ou passez forceMonth/forceYear.`, detectedColumns: headers, mapping },
        { status: 400 }
      );
    }
    if (!mapping.ht && !mapping.ttc) {
      return NextResponse.json(
        { ok: false, error: `Aucune colonne de montant (HT ou TTC) détectée. Colonnes : ${headers.join(', ')}`, detectedColumns: headers, mapping },
        { status: 400 }
      );
    }
    if (!mapping.enseigne) {
      return NextResponse.json(
        { ok: false, error: `Aucune colonne "ENSEIGNE" ou "CLIENT" détectée. Colonnes : ${headers.join(', ')}`, detectedColumns: headers, mapping },
        { status: 400 }
      );
    }

    // Charge les données existantes — optimisé: ne charge que les clés
    // de déduplication (pas toutes les ventes) et les enseignes existantes
    console.log('Chargement des clés existantes...');
    const existingKeys = new Set(
      (await db.sale.findMany({ select: { deduplicationKey: true }, orderBy: { date: 'desc' } })).map((s) => s.deduplicationKey)
    );
    console.log(`Clés en base: ${existingKeys.size}`);
    const existingEnseignes = await db.enseigne.findMany({ select: { name: true, type: true, agent: true } });
    const enseigneTypeMap = new Map(existingEnseignes.map((e) => [e.name, e.type]));
    const enseigneAgentMap = new Map(existingEnseignes.map((e) => [e.name, e.agent]));

    // === Détection intelligente des doublons d'enseignes ===
    // Pour chaque nom entrant, on résout le nom canonique à utiliser en
    // comparant avec les enseignes déjà en base (match exact / normalisé / similaire).
    // - Si un match est trouvé : on utilise le nom canonique existant (pas de création de doublon)
    // - Si aucun match : on crée une nouvelle enseigne avec le nom entrant
    // Les substitutions sont enregistrées pour reporting dans la réponse.
    const existingNames = existingEnseignes.map((e) => e.name);
    // Pré-calcule les formes normalisées des enseignes existantes pour gagner du temps
    const existingNormMap = new Map<string, string>(); // normalized → original name
    for (const name of existingNames) {
      const n = normalizeEnseigne(name);
      if (n && !existingNormMap.has(n)) existingNormMap.set(n, name);
    }
    const canonicalResolutions = new Map<string, { incoming: string; canonical: string; confidence: number; status: string }>();
    let duplicateDetectedCount = 0;
    const resolveIncoming = (incoming: string): string => {
      if (!incoming?.trim()) return incoming;
      const trimmed = incoming.trim();
      // Cache
      if (canonicalResolutions.has(trimmed)) {
        return canonicalResolutions.get(trimmed)!.canonical;
      }
      const lower = trimmed.toLowerCase();
      // 1. Exact case-insensitive
      const exact = existingNames.find((n) => n.toLowerCase() === lower);
      if (exact) {
        canonicalResolutions.set(trimmed, { incoming: trimmed, canonical: exact, confidence: 1, status: 'exact' });
        return exact;
      }
      // 2. Normalized match
      const incomingNorm = normalizeEnseigne(trimmed);
      if (incomingNorm) {
        const normMatch = existingNormMap.get(incomingNorm);
        if (normMatch) {
          canonicalResolutions.set(trimmed, { incoming: trimmed, canonical: normMatch, confidence: 0.95, status: 'normalized' });
          duplicateDetectedCount++;
          return normMatch;
        }
      }
      // 3. Similar match (seuil 0.85)
      let bestMatch: string | null = null;
      let bestScore = 0;
      for (const n of existingNames) {
        const score = similarityScore(trimmed, n);
        if (score > bestScore) { bestScore = score; bestMatch = n; }
      }
      if (bestMatch && bestScore >= 0.85) {
        canonicalResolutions.set(trimmed, { incoming: trimmed, canonical: bestMatch, confidence: bestScore, status: 'similar' });
        duplicateDetectedCount++;
        return bestMatch;
      }
      // 4. Nouveau
      canonicalResolutions.set(trimmed, { incoming: trimmed, canonical: trimmed, confidence: 0, status: 'new' });
      return trimmed;
    };
    const allAgents = await db.agent.findMany({ where: { isActive: true } });
    const activeAgents = allAgents.map((a) => ({ name: a.name }));
    // Set des noms d'agents valides (pour filtrer les valeurs corrompues comme un montant
    // qui aurait pollué la colonne Commercial ou le champ Enseigne.agent).
    const activeAgentNames = new Set(allAgents.map((a) => a.name));
    // Récupère les taux par agent (pour KOOK'S = 0% / 0%)
    const agentRateMap = new Map<string, { direct: number; centrale: number }>(
      allAgents.map((a) => [a.name, { direct: a.defaultDirectRate, centrale: a.defaultCentraleRate }])
    );
    // Trouve l'agent KOOK'S (fallback par défaut pour les ventes sans commercial)
    const kooksAgent = allAgents.find((a) => /kook/i.test(a.name));
    const fallbackAgent = kooksAgent?.name ?? 'KOOK\'S';
    console.log(`Clés déjà en base : ${existingKeys.size}, enseignes : ${existingEnseignes.length}, agents actifs : ${activeAgents.length}, fallback : ${fallbackAgent}`);

    const toInsert: Array<{
      blNumber: string | null;
      deduplicationKey: string;
      date: Date;
      enseigne: string;
      type: string;
      agent: string;
      amountHT: number;
      amountTTC: number;
      rate: number;
      commission: number;
      month: number;
      year: number;
    }> = [];
    const newEnseignes = new Map<string, { name: string; type: string; agent: string }>();
    let skippedNoDate = 0, skippedNoAmount = 0, skippedDuplicate = 0, skippedInvalid = 0;
    // Log détaillé des ventes skippées comme doublons — aide au debug
    // si l'utilisateur ne retrouve pas une vente après import
    const skippedDuplicatesLog: Array<{
      row: number; date: string; enseigne: string; agent: string;
      amountHT: number; blNumber: string | null; reason: string;
    }> = [];
    const errors: string[] = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const dateRaw = mapping.date ? row[mapping.date] : null;
      const blRaw = mapping.bl ? row[mapping.bl] : null;
      const enseigneRaw = mapping.enseigne ? row[mapping.enseigne] : null;
      const typeRaw = mapping.type ? row[mapping.type] : null;
      const agentRaw = mapping.agent ? row[mapping.agent] : null;
      const htRaw = mapping.ht ? row[mapping.ht] : null;
      const ttcRaw = mapping.ttc ? row[mapping.ttc] : null;
      const tauxRaw = mapping.taux ? row[mapping.taux] : null;
      const commissionRaw = mapping.commission ? row[mapping.commission] : null;

      const toStr = (v: unknown): string => (v ? String(v).trim() : '');
      const toNum = (v: unknown): number => {
        if (typeof v === 'number') return v;
        if (typeof v === 'string') {
          // Gère les formats français : "1 234,56 €" → 1234.56
          const cleaned = v.replace(/\s/g, '').replace(/€/g, '').replace(',', '.');
          const n = parseFloat(cleaned);
          return isNaN(n) ? 0 : n;
        }
        return 0;
      };

      // Parsing date : gère Date, nombre (Excel serial), string (DD/MM/YYYY ou ISO)
      // Pour le format "CA temps réel" sans colonne date, on utilise le 15 du mois
      // déduit du nom du fichier (overrideYear/overrideMonth) comme date par défaut.
      let date: Date | null = null;
      if (dateRaw instanceof Date) {
        date = dateRaw;
      } else if (typeof dateRaw === 'number') {
        const epoch = new Date(Date.UTC(1899, 11, 30));
        date = new Date(epoch.getTime() + dateRaw * 86400000);
      } else if (typeof dateRaw === 'string' && dateRaw.trim()) {
        const t = dateRaw.trim();
        // Format DD/MM/YYYY ou DD-MM-YYYY
        const m = t.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/);
        if (m) {
          const d = parseInt(m[1], 10);
          const mo = parseInt(m[2], 10);
          let y = parseInt(m[3], 10);
          if (y < 100) y += 2000;
          date = new Date(y, mo - 1, d);
        } else {
          const p = new Date(t);
          if (!isNaN(p.getTime())) date = p;
        }
      }
      // Fallback : pas de date dans la ligne -> date par défaut du mois (format CA temps réel)
      if ((!date || isNaN(date.getTime())) && hasDateOverride) {
        date = new Date(overrideYear, overrideMonth - 1, 15);
      }

      const enseigneRaw2 = toStr(enseigneRaw);
      // Filtre la ligne de pied de tableau (TOTAL/Totaux/Somme) AVANT les checks
      // de date/montant : sinon elle est comptée à tort comme "sans date" dans
      // les observations, ce qui effraie l'utilisateur pour rien.
      // NB: le format "CA temps réel" génère des sous-totaux "Total ALDOUEST",
      // "Total SOCIETE COOP..." (avec le nom du client derrière) et met
      // "N livraison(s)" dans la colonne BL. On filtre donc:
      //   - enseigne commençant par "total" / "totaux" / "somme" / "grand total"
      //   - BL contenant "livraison(s)" (sous-total du format temps réel)
      const blRawStr = toStr(blRaw);
      const isTotalRow = !enseigneRaw2
        || /^(total|totaux|somme|grand total)(\s|$)/i.test(enseigneRaw2)
        || /livraison\(s\)/i.test(blRawStr);
      if (isTotalRow) {
        continue; // ligne de total = pas une vente, on l'ignore sans la signaler
      }
      // Ligne totalement vide (ni date, ni client, ni montant) = ligne vide de l'Excel
      const isEmptyRow = !toStr(dateRaw) && !enseigneRaw2
        && !toStr(htRaw) && !toStr(ttcRaw) && !toStr(blRaw);
      if (isEmptyRow) {
        continue; // ligne vide = pas une vente, on l'ignore sans la signaler
      }

      if (!date || isNaN(date.getTime()) || date.getFullYear() < 2020) {
        skippedNoDate++;
        continue;
      }

      // === Résolution intelligente du nom canonique ===
      // Si le nom entrant correspond à un client déjà en base (par normalisation ou similarité),
      // on utilise le nom canonique existant — éviter la création de doublons à l'import.
      const enseigne = resolveIncoming(enseigneRaw2);

      const amountHT = toNum(htRaw);
      const amountTTC = toNum(ttcRaw);
      // Si HT absent mais TTC présent : estimer HT = TTC / 1.056 (TVA 5.6% alimentaire)
      const finalHT = amountHT || (amountTTC ? amountTTC / 1.056 : 0);
      // Une vente avec un montant HT de 0 est une donnée RÉELLE (avoir compensé,
      // échange, gratuit) : on l'importe (montant 0) au lieu de la signaler comme
      // "sans montant". On ne signale QUE les lignes où ni HT ni TTC ne sont
      // renseignés (cellules vides) = vraie donnée manquante.
      if (finalHT === 0 && !htRaw && !ttcRaw) {
        skippedNoAmount++;
        continue;
      }

      // === Détection du type Centrale/Direct ===
      // La règle isCentrale (mots-clés) PRIME sur le type en base, car certaines
      // enseignes coopératives étaient mal typées 'Direct' en base (ex: SOCIETE
      // COOPERATIVE D'APPROVISIONNEMENT PARIS-EST -> Centrale 5%, pas Direct 7%).
      // NB: normalize() supprime les apostrophes (D'APPRO -> dappro), d'où les
      // mots-clés sans apostrophe. "otera" matche aussi bien "otera" que "otera bethune".
      const ne = normalize(enseigne);
      const isCentrale = [
        'otera', 'scapest', 'scachap', 'scaouest', 'aldouest',
        'centra approvi', 'cooperative approvisionnement', 'cooperative dapprovi',
        'societe cooperative dapprovi',
        'scadif', 'scapnor', 'socara', 'lecasud', 'cooperative u',
      ].some((p) => ne.includes(p));

      let type = '';
      if (forceType && forceType !== 'auto') {
        type = forceType;
      } else if (isCentrale) {
        // La règle métier prime : un nom de coopérative/centrale d'achat -> Centrale.
        type = 'Centrale';
      } else if (enseigneTypeMap.has(enseigne)) {
        type = enseigneTypeMap.get(enseigne)!;
      } else {
        type = toStr(typeRaw) || 'Direct';
      }

      // === Détection de l'agent ===
      // Priorité :
      //   1. forceAgent (passé manuellement à l'import)
      //   2. colonne "Commercial" du fichier (si renseignée ET valide)
      //   3. agent de l'enseigne déjà en base (rattachement du client à son commercial)
      //   4. extraction "via XXX" / nom d'agent dans la référence
      //   5. fallback KOOK'S (ventes maison sans commercial)
      // Un agent "valide" = nom d'agent actif en base (exclut les valeurs corrompues
      // comme un montant qui aurait pollué la colonne Commercial ou la table Enseigne).
      const isValidAgentName = (a: string): boolean => {
        if (!a || !a.trim()) return false;
        // Refuse les valeurs numériques (ex: "575.36", "-138.8") = bug mapping
        if (/^-?\d/.test(a.trim())) return false;
        return activeAgentNames.has(a.trim());
      };
      const fileAgent = toStr(agentRaw);
      let agent = (forceAgent && forceAgent.trim()) || '';
      if (!agent && isValidAgentName(fileAgent)) agent = fileAgent.trim();
      if (!agent) {
        const existingAgent = enseigneAgentMap.get(enseigne);
        if (isValidAgentName(existingAgent)) agent = existingAgent!;
      }
      if (!agent && mapping.reference) {
        const ref = toStr(row[mapping.reference]);
        // Cherche "via XXX" ou "par XXX" dans la référence
        const m2 = ref.match(/\b(?:via|par)\s+([A-Z][A-Z\s&]{2,30})/);
        if (m2) {
          const cand = m2[1].trim().split(/\s+(?:À|A|ET|DE|POUR)\s+/)[0].trim();
          if (isValidAgentName(cand)) agent = cand;
        }
        // Cherche le nom d'un agent actif dans la référence
        if (!agent) {
          const ru = ref.toUpperCase();
          for (const a of activeAgents) {
            if (ru.includes(a.name.toUpperCase())) {
              agent = a.name;
              break;
            }
          }
        }
      }
      if (!agent) agent = fallbackAgent;

      // === Taux de commission ===
      // Règle Kooks : utilise les taux de l'agent (defaultDirectRate / defaultCentraleRate)
      // - CAP FRAIS & BROCARD : 7% Direct, 5% Centrale
      // - KOOK'S : 0% (ventes maison sans commercial)
      const explicitRate = toNum(tauxRaw);
      const agentDefaults = agentRateMap.get(agent);
      const defaultRate = type === 'Centrale'
        ? (agentDefaults?.centrale ?? 0.05)
        : (agentDefaults?.direct ?? 0.07);
      const rate = explicitRate > 0
        ? (explicitRate > 1 ? explicitRate / 100 : explicitRate)
        : defaultRate;

      // === Montant commission ===
      const explicitCommission = toNum(commissionRaw);
      const commission = explicitCommission > 0 ? explicitCommission : finalHT * rate;

      // BL optionnel
      const blNumber = blRaw ? toStr(blRaw) : null;

      // deduplicationKey : BL seul si présent (un numéro de BL est unique par définition,
      // quelle que soit la valeur de l'agent — l'agent peut être mal détecté ou varier
      // entre deux imports du même fichier). Sans BL, on inclut date+enseigne+type+HT.
      // NB: on n'inclut PLUS l'agent dans la clé pour éviter qu'un même BL soit importé
      // en double si l'agent est détecté différemment (ex: mapping agent='Marge
      // commerciale' qui mettait le montant HT comme agent).
      const deduplicationKey = blNumber
        ? blNumber
        : `${date.toISOString().split('T')[0]}|${enseigne}|${type}|${finalHT.toFixed(2)}`;

      // Vérifie doublons
      if (!replaceDuplicates && existingKeys.has(deduplicationKey)) {
        skippedDuplicate++;
        // Garde une trace pour debug (max 20 entrées pour éviter réponse trop grosse)
        if (skippedDuplicatesLog.length < 20) {
          skippedDuplicatesLog.push({
            row: i + 1,
            date: date.toISOString().split('T')[0],
            enseigne,
            agent,
            amountHT: finalHT,
            blNumber,
            reason: 'deduplicationKey collision (BL+agent existe déjà)',
          });
        }
        continue;
      }
      if (toInsert.some((v) => v.deduplicationKey === deduplicationKey)) {
        skippedDuplicate++;
        if (skippedDuplicatesLog.length < 20) {
          skippedDuplicatesLog.push({
            row: i + 1,
            date: date.toISOString().split('T')[0],
            enseigne,
            agent,
            amountHT: finalHT,
            blNumber,
            reason: 'doublon interne au fichier (même BL+agent que ligne précédente)',
          });
        }
        continue;
      }

      toInsert.push({
        blNumber,
        deduplicationKey,
        date,
        enseigne,
        type,
        agent,
        amountHT: finalHT,
        amountTTC: amountTTC || finalHT * 1.056,
        rate,
        commission,
        // TOUJOURS utiliser la date parsée (jamais de colonnes MOIS/ANNEE)
        month: date.getMonth() + 1,
        year: date.getFullYear(),
      });

      if (!newEnseignes.has(enseigne)) {
        newEnseignes.set(enseigne, { name: enseigne, type, agent });
      } else {
        // Si l'enseigne est déjà dans newEnseignes, met à jour l'agent si la nouvelle vente
        // a un agent plus spécifique (forceAgent ou colonne agent du fichier)
        const existing = newEnseignes.get(enseigne)!;
        // Si la nouvelle vente a un agent (forceAgent ou agentRaw) et l'existant est le fallback, on prend le nouveau
        if ((forceAgent?.trim() || toStr(agentRaw)) && existing.agent === fallbackAgent) {
          existing.agent = agent;
          existing.type = type;
        }
      }
    }

    // Met à jour les enseignes EXISTANTES dont l'agent a changé
    // (utile quand on importe un fichier de KOOK'S : les enseignes déjà en base
    //  sous CAP FRAIS ou BROCARD mais ayant des ventes KOOK'S doivent être réaffectées)
    let enseignesUpdated = 0;
    for (const [name, newData] of newEnseignes.entries()) {
      const existingAgent = enseigneAgentMap.get(name);
      // Met à jour l'agent uniquement si l'agent calculé pour cette vente est un
      // vrai nom d'agent valide ET différent de l'agent existant. On n'écrase JAMAIS :
      //   - un agent existant valide par le fallback KOOK'S (sinon un client rattaché à
      //     SEBASTIEN GASNIER perdrait son commercial si la colonne Commercial est vide)
      //   - un agent existant valide par une valeur corrompue (montant, etc.)
      const newAgentIsValid = activeAgentNames.has(newData.agent);
      const existingAgentIsValid = existingAgent ? activeAgentNames.has(existingAgent) : false;
      const shouldUpdateAgent =
        newAgentIsValid &&
        (!existingAgent || !existingAgentIsValid || (forceAgent?.trim() && existingAgent !== newData.agent));
      if (shouldUpdateAgent) {
        try {
          await db.enseigne.update({
            where: { name },
            data: { agent: newData.agent, type: newData.type },
          });
          enseignesUpdated++;
        } catch {
          // L'enseigne n'existe pas encore, elle sera créée plus bas
        }
      }
    }
    if (enseignesUpdated > 0) {
      console.log(`Enseignes existantes mises à jour (agent réaffecté) : ${enseignesUpdated}`);
    }

    console.log(`Pré-import : ${toInsert.length} à insérer, doublons=${skippedDuplicate}, sans date=${skippedNoDate}, sans montant=${skippedNoAmount}, invalides=${skippedInvalid}`);

    // Mode détection : on renvoie juste le mapping + un aperçu
    if (detectOnly) {
      return NextResponse.json({
        ok: true,
        detectedColumns: headers,
        detectedMapping: mapping,
        preview: {
          totalRows: rows.length,
          validRows: toInsert.length,
          duplicates: skippedDuplicate,
          noDate: skippedNoDate,
          noAmount: skippedNoAmount,
          invalid: skippedInvalid,
          sample: toInsert.slice(0, 3).map((v) => ({
            date: v.date.toISOString().split('T')[0],
            enseigne: v.enseigne,
            type: v.type,
            agent: v.agent,
            amountHT: v.amountHT,
          })),
        },
      });
    }

    // Insertion en lots (batch) pour éviter le timeout Vercel
    // Batch plus gros (500) = moins de round-trips DB = plus rapide
    let inserted = 0, updated = 0;
    const BATCH_SIZE = 500;

    if (!replaceDuplicates) {
      // Mode simple : batch insert avec skipDuplicates (très rapide)
      console.log(`Insertion de ${toInsert.length} ventes en batches de ${BATCH_SIZE}...`);
      for (let i = 0; i < toInsert.length; i += BATCH_SIZE) {
        const batch = toInsert.slice(i, i + BATCH_SIZE);
        try {
          const result = await db.sale.createMany({
            data: batch,
            skipDuplicates: true,
          });
          inserted += result.count;
          console.log(`  Batch ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(toInsert.length / BATCH_SIZE)}: ${result.count} insérées`);
        } catch (e) {
          console.error(`  Batch ${Math.floor(i / BATCH_SIZE) + 1} échoué, fallback 1-par-1:`, e instanceof Error ? e.message : String(e));
          // Si le batch échoue, essaie un par un (plus lent mais resilient)
          for (const v of batch) {
            try { await db.sale.create({ data: v }); inserted++; } catch {}
          }
        }
      }
    } else {
      // Mode replaceDuplicates : un par un (nécessite update)
      console.log(`Mode replaceDuplicates: ${toInsert.length} ventes à traiter...`);
      for (const v of toInsert) {
        try {
          if (replaceDuplicates && existingKeys.has(v.deduplicationKey)) {
            const { deduplicationKey, ...ud } = v;
            await db.sale.updateMany({ where: { deduplicationKey: v.deduplicationKey }, data: ud });
            updated++;
          } else {
            await db.sale.create({ data: v });
            inserted++;
          }
        } catch {
          // Doublon : ignore
        }
      }
    }

    // Nouvelles enseignes — batch insert avec skipDuplicates (très rapide)
    const newEnseignesList = Array.from(newEnseignes.values());
    if (newEnseignesList.length > 0) {
      console.log(`Création de ${newEnseignesList.length} nouvelles enseignes...`);
      try {
        const ensResult = await db.enseigne.createMany({
          data: newEnseignesList,
          skipDuplicates: true,
        });
        console.log(`  ${ensResult.count} enseignes créées`);
      } catch (e) {
        console.error('Erreur création enseignes en batch, fallback 1-par-1:', e instanceof Error ? e.message : String(e));
        for (const e of newEnseignesList) {
          try { await db.enseigne.create({ data: e }); } catch {}
        }
      }
    }

    // Met à jour la période courante si on a importé
    if (inserted > 0 || updated > 0) {
      const nd = toInsert.reduce((max, v) => v.date > max ? v.date : max, toInsert[0].date);
      const dbLatest = await db.sale.findFirst({ orderBy: { date: 'desc' }, select: { date: true } });
      const ol = dbLatest && dbLatest.date > nd ? dbLatest.date : nd;
      await setCurrentPeriod(ol.getFullYear(), ol.getMonth() + 1);
      console.log(`Période mise à jour : ${ol.getMonth() + 1}/${ol.getFullYear()}`);
    }

    const totalSkipped = skippedNoDate + skippedNoAmount + skippedDuplicate + skippedInvalid;
    const detail = [
      `${inserted} nouvelle(s)`,
      updated > 0 ? `${updated} MAJ` : null,
      (!replaceDuplicates && skippedDuplicate > 0) ? `${skippedDuplicate} doublon(s)` : null,
      skippedNoDate > 0 ? `${skippedNoDate} sans date` : null,
      skippedNoAmount > 0 ? `${skippedNoAmount} sans montant` : null,
      skippedInvalid > 0 ? `${skippedInvalid} invalide(s)` : null,
    ].filter(Boolean).join(', ');

    console.log(`Import terminé : ${detail}`);

    return NextResponse.json({
      ok: true,
      result: { inserted, updated, skipped: totalSkipped, total: toInsert.length },
      detail,
      detectedMapping: mapping,
      detectedColumns: headers,
      totals: {
        commission: toInsert.reduce((s, v) => s + v.commission, 0),
        caHT: toInsert.reduce((s, v) => s + v.amountHT, 0),
      },
      // Résumé de la détection intelligente des doublons d'enseignes
      duplicateDetection: {
        totalResolved: canonicalResolutions.size,
        duplicatesResolved: duplicateDetectedCount,
        newClients: Array.from(canonicalResolutions.values()).filter((r) => r.status === 'new').length,
        substitutions: Array.from(canonicalResolutions.values())
          .filter((r) => r.status !== 'exact' && r.status !== 'new')
          .map((r) => ({
            incoming: r.incoming,
            canonical: r.canonical,
            confidence: r.confidence,
            method: r.status,
          })),
      },
      // Log détaillé des ventes skippées comme doublons — aide l'utilisateur
      // à comprendre pourquoi une vente attendue n'apparaît pas après import.
      // Surtout utile pour les cas "je ne retrouve pas la vente de AUCHAN MANDELIEU".
      skippedDuplicatesLog: skippedDuplicatesLog.length > 0 ? skippedDuplicatesLog : undefined,
    });
  } catch (e) {
    console.error('Erreur non gérée /api/import:', e);
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : 'Erreur serveur inattendue' },
      { status: 500 }
    );
  }
}

// GET /api/import/detect?file=... : non utilisé (le mapping est détecté dans le POST)
export async function GET(req: NextRequest) {
  return NextResponse.json({
    ok: true,
    message: 'Utilisez POST pour importer un fichier.',
  });
}
