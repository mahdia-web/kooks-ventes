import csv
import re
from collections import defaultdict, Counter

# Parse le CSV: skip l'entete (21 lignes) jusqu'a la ligne d'en-tete de donnees
rows = []
with open('/tmp/ops-utf8.csv', encoding='utf-8', newline='') as f:
    lines = f.readlines()

# Trouve la ligne d'en-tete "Statut;Date;Valeur;Libelle..."
header_idx = None
for i, line in enumerate(lines):
    if line.startswith('Statut;Date;Valeur;'):
        header_idx = i
        break
print(f'Ligne en-tete: {header_idx}')

# Parse depuis header_idx+1 jusqu'a la fin (skip lignes de pied)
reader = csv.DictReader(lines[header_idx:], delimiter=';')
for r in reader:
    if not r.get('Date') or not r.get('Libellé'):
        continue
    try:
        debit = float(r['Débit'].replace(',', '.').replace(' ', '')) if r.get('Débit') else 0
    except:
        debit = 0
    if debit == 0:
        continue
    # Parse date DD/MM/YYYY -> mois
    m = re.match(r'(\d{2})/(\d{2})/(\d{4})', r['Date'].strip())
    if not m:
        continue
    day, month, year = int(m.group(1)), int(m.group(2)), int(m.group(3))
    rows.append({
        'date': r['Date'].strip(),
        'day': day, 'month': month, 'year': year,
        'libelle': r['Libellé'].strip(),
        'debit': debit,
    })

print(f'\n{len(rows)} operations de debit parsees')
print(f'Total debit: {sum(r["debit"] for r in rows):.2f} EUR')
print(f'\nPar mois:')
by_month = defaultdict(lambda: {'n':0, 'sum':0})
for r in rows:
    k = f'{r["year"]}-{r["month"]:02d}'
    by_month[k]['n'] += 1
    by_month[k]['sum'] += r['debit']
for k in sorted(by_month):
    print(f'  {k}: {by_month[k]["n"]} ops, {by_month[k]["sum"]:.2f} EUR')

# Categorisation heuristique par mots-cles dans le libelle
def categorize(lib):
    l = lib.upper()
    # SALAIRES
    if 'SALAIRE' in l or 'SALAIRE NET' in l or 'PAIE' in l or 'FICHES DE PAIE' in l:
        return 'Salaires'
    if 'CHARGES SOCIALES' in l or 'URSSAF' in l or 'POLE EMPLOI' in l or 'RETRAITE' in l or 'PREVOYANCE' in l or 'MUTUELLE' in l or 'ARCCO' in l or 'AGIRC' in l or 'CNSS' in l:
        return 'Charges sociales'
    # TAXES / IMPOTS
    if 'TVA' in l or 'IMPOT' in l or 'TAXE' in l or 'DGFiP' in l or 'CFE' in l or 'CVAE' in l:
        return 'Taxes & impots'
    # TRANSPORT
    if 'CHRONOFRESH' in l or 'CHRONO FRESH' in l or 'SAMADA' in l or 'ECOLISE' in l or 'STEF' in l or 'TRANSPORT' in l:
        return 'Transport'
    # ENERGIE / LOYER
    if 'EDF' in l or 'ENGIE' in l or 'GAZ' in l or 'ELECTRIC' in l:
        return 'Energie'
    if 'LOYER' in l:
        return 'Loyer'
    # ASSURANCE
    if 'ASSURANCE' in l or 'AXA' in l or 'MAAF' in l or 'MATMUT' in l:
        return 'Assurance'
    # BANQUE
    if 'FRAIS BANCAIRE' in l or 'COTISATION' in l or 'COMMISSION' in l and 'BANQUE' in l:
        return 'Frais bancaires'
    # TELECOM
    if 'ORANGE' in l or 'SFR' in l or 'BOUYGUES' in l or 'FREE' in l or 'TELECOM' in l:
        return 'Telecom'
    # CARTE BANCAIRE (achats divers)
    if 'FACTURE CARTE' in l or 'CARTE' in l and '4974' in l:
        # Sous-categoriser par commerçant
        if 'COSTCO' in l: return 'Achats Costco (CB)'
        if 'LAPOSTE' in l or 'LA POSTE' in l: return 'Frais postaux (CB)'
        if 'FACEBK' in l or 'FACEBOOK' in l: return 'Marketing Facebook (CB)'
        if 'CIRAGAN' in l: return 'Restaurant/CB'
        if 'CARREFOUR' in l: return 'Achats Carrefour (CB)'
        if 'AUCHAN' in l: return 'Achats Auchan (CB)'
        if 'INTERMARCHE' in l: return 'Achats Intermarche (CB)'
        return 'Achats carte bancaire (autre)'
    # PRELEVEMENTS FOURNISSEURS
    if 'PRLV' in l or 'PRELEVEMENT' in l:
        return 'Prelevement fournisseur'
    if 'VIR' in l and 'SEPA' in l:
        return 'Virement fournisseur'
    if 'CHEQUE' in l:
        return 'Remise cheque'
    return 'Autre / a classer'

cats = defaultdict(lambda: {'n':0, 'sum':0, 'samples':[]})
for r in rows:
    c = categorize(r['libelle'])
    cats[c]['n'] += 1
    cats[c]['sum'] += r['debit']
    if len(cats[c]['samples']) < 2:
        cats[c]['samples'].append(r['libelle'][:80])

print(f'\n=== CATEGORISATION HEURISTIQUE ===')
for c, v in sorted(cats.items(), key=lambda x: -x[1]['sum']):
    print(f'\n{c}: {v["n"]} ops, {v["sum"]:.2f} EUR')
    for s in v['samples']:
        print(f'  ex: {s}')

# Focus SALAIRES
print(f'\n\n=== DETAIL SALAIRES (toutes ops) ===')
salaires = [r for r in rows if 'SALAIRE' in r['libelle'].upper() or 'PAIE' in r['libelle'].upper() or 'FICHE' in r['libelle'].upper()]
for r in salaires:
    print(f'  {r["date"]}  {r["debit"]:>10.2f}  {r["libelle"][:90]}')
print(f'\nTotal salaires: {sum(r["debit"] for r in salaires):.2f} EUR ({len(salaires)} ops)')

print('\n\n========= DETAIL SALAIRES (extraction beneficiaire) =========')
import re
sal_detail = []
for r in rows:
    l = r['libelle']
    if 'SALAIRE' in l.upper() or ('PAIE' in l.upper() and 'K FACT' in l.upper()):
        # Extrait le beneficiaire apres /BEN
        m = re.search(r'/BEN ([^/]+?)(?:/|$)', l)
        ben = m.group(1).strip() if m else '?'
        # Exrait le mois (NOV 26, OCT 26...)
        m2 = re.search(r'SALAIRE\s+([A-ZÉ]{3,4}\s*\d{2})', l, re.I)
        mois = m2.group(1).strip() if m2 else '?'
        sal_detail.append({'date': r['date'], 'mois': mois, 'benef': ben, 'montant': r['debit'], 'lib': l[:100]})

# Groupe par beneficiaire
from collections import defaultdict
by_ben = defaultdict(list)
for s in sal_detail:
    by_ben[s['benef']].append(s)
print(f'\n{len(sal_detail)} virements salaires, total {sum(s["montant"] for s in sal_detail):.2f} EUR')
print(f'{len(by_ben)} beneficiaires distincts\n')
for ben in sorted(by_ben):
    ops = by_ben[ben]
    total = sum(o['montant'] for o in ops)
    mois = ', '.join(sorted(set(o['mois'] for o in ops)))
    print(f'  {ben:<35} {len(ops)} vir  {total:>9.2f} EUR  mois: {mois}')

print('\n\n========= AUTRES VIREMENTS K FACT (hors salaires) =========')
kfact_vir = [r for r in rows if 'VIR SEPA EMIS' in r['libelle'] and 'K FACT' in r['libelle'] and 'SALAIRE' not in r['libelle'].upper()]
print(f'{len(kfact_vir)} virements K FACT hors salaires, total {sum(r["debit"] for r in kfact_vir):.2f} EUR')
# Groupe par motif
motifs = defaultdict(lambda: {'n':0,'sum':0,'samples':[]})
for r in kfact_vir:
    m = re.search(r'/MOTIF K FACT\s*-\s*([^/]+?)(?:/|$)', r['libelle'])
    mot = m.group(1).strip() if m else '?'
    motifs[mot]['n'] += 1
    motifs[mot]['sum'] += r['debit']
    if len(motifs[mot]['samples']) < 2: motifs[mot]['samples'].append(r['libelle'][:90])
for mot, v in sorted(motifs.items(), key=lambda x:-x[1]['sum']):
    print(f'\n  {mot}: {v["n"]} vir, {v["sum"]:.2f} EUR')
    for s in v['samples']: print(f'    ex: {s}')

print('\n\n========= PRETS (echeances) =========')
prets = [r for r in rows if 'ECHEANCE PRET' in r['libelle'].upper()]
for r in prets:
    print(f'  {r["date"]}  {r["debit"]:>10.2f}  {r["libelle"][:80]}')
print(f'Total prets: {sum(r["debit"] for r in prets):.2f} EUR ({len(prets)} ops)')
