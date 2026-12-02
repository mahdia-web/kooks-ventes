"""Parse le CSV bancaire (ISO-8859-1) et génère le JSON des opérations
à envoyer à l'API /api/migrations/import-bank-operations."""

import csv
import re
import json
from collections import defaultdict

# Lit en ISO-8859-1 et convertit
with open('upload/OPERATIONS_20261202Aoute à Novembre.csv', encoding='latin-1', newline='') as f:
    text = f.read()

lines = text.split('\n')
# Trouve la ligne d'en-tête
header_idx = next(i for i, l in enumerate(lines) if l.startswith('Statut;Date;Valeur;'))
reader = csv.DictReader(lines[header_idx:], delimiter=';')

ops = []
for r in reader:
    if not r.get('Date') or not r.get('Libellé'):
        continue
    debit_str = (r.get('Débit') or '').strip()
    if not debit_str:
        continue
    try:
        debit = float(debit_str.replace('\xa0', '').replace(' ', '').replace(',', '.'))
    except ValueError:
        continue
    if debit == 0:
        continue
    m = re.match(r'(\d{2})/(\d{2})/(\d{4})', r['Date'].strip())
    if not m:
        continue
    ops.append({
        'date': r['Date'].strip(),
        'day': int(m.group(1)),
        'month': int(m.group(2)),
        'year': int(m.group(3)),
        'libelle': r['Libellé'].strip(),
        'debit': round(debit, 2),
    })

print(f'{len(ops)} opérations parsées, total {sum(o["debit"] for o in ops):.2f} €')

# Sauvegarde le JSON pour l'envoi à l'API
with open('/home/z/my-project/scripts/bank-ops-aug-nov.json', 'w', encoding='utf-8') as f:
    json.dump({'operations': ops}, f, ensure_ascii=False, indent=1)

print(f'JSON sauvegardé: scripts/bank-ops-aug-nov.json ({len(json.dumps({"operations": ops}))} octets)')

# Aperçu du reclassage (réplique la logique TS pour validation locale)
def normalize(s):
    return s.upper().encode('ascii', 'ignore').decode().replace("'", ' ').replace('\u2019', ' ')

def reclassify(libelle):
    l = normalize(libelle)
    if 'ECHEANCE PRET' in l:
        return {'category': '', 'skip': True}
    if 'SALAIRE' in l and 'K FACT' in l:
        m = re.search(r'/BEN ([^/]+?)(?:/|$)', libelle)
        ben = m.group(1).strip() if m else 'Bénéficiaire'
        m2 = re.search(r'SALAIRE\s+([A-ZÉ]{3,4}\s*\d{2})', libelle, re.I)
        mois = m2.group(1).strip() if m2 else ''
        return {'category': 'Salaires & charges sociales', 'vendor': ben, 'subLabel': f'Salaire {mois} {ben}'.strip(), 'excludedFromMargin': False, 'isSalary': True, 'skip': False}
    if re.search(r'URSSAF|AG2R|REUNICA|CEP TRESO|PREVOYANCE|MUTUELLE|POLE EMPLOI|RETRAITE|ARCCO|AGIRC|GIE AG2R', l):
        m = re.search(r'PRLV SEPA ([^ ]+(?: [^ ]+)?(?: [^ ]+)?) ECH', libelle)
        org = m.group(1).strip() if m else 'Organisme social'
        return {'category': 'Salaires & charges sociales', 'vendor': org, 'subLabel': f'Charges sociales {org}', 'excludedFromMargin': False, 'isSalary': False, 'skip': False}
    if re.search(r'CHRONOFRESH|SAMADA|ECOLISE|STEF|TRANSPORT', l):
        vendor = 'CHRONOFRESH' if 'CHRONOFRESH' in l else 'SAMADA' if 'SAMADA' in l else 'ECOLISE' if 'ECOLISE' in l else 'STEF' if 'STEF' in l else 'Transporteur'
        return {'category': 'Transport sur ventes', 'vendor': vendor, 'subLabel': f'Règlement {vendor}', 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
    if re.search(r'EDF|TOTALENERGIES|ENGIE|GAZ|ELECTRIC', l):
        vendor = 'TOTALENERGIES' if 'TOTALENERGIES' in l else 'EDF'
        return {'category': 'Énergie — Eau & électricité', 'vendor': vendor, 'subLabel': f'Électricité {vendor}', 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
    if re.search(r'AXA|ASSURANCE|MAAF|MATMUT', l):
        return {'category': "Primes d'assurance", 'vendor': 'AXA', 'subLabel': "Prime d'assurance", 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
    if re.search(r'ORANGE|SFR|BOUYGUES|FREE|TELECOM', l):
        vendor = 'FREE' if 'FREE' in l else 'ORANGE'
        return {'category': 'Télécommunications & hébergement', 'vendor': vendor, 'subLabel': f'Abonnement {vendor}', 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
    if re.search(r'DGFIP|IMPOT|TVA|TAXE|CFE|CVAE', l):
        return {'category': 'Autres impôts & taxes', 'vendor': 'DGFiP', 'subLabel': 'Impôt/taxe', 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
    if re.search(r'FACEBK|FACEBOOK|HIGHCO', l):
        vendor = 'FACEBOOK' if 'FACEBK' in l or 'FACEBOOK' in l else 'HIGHCODATA'
        return {'category': 'Marketing & publicité', 'vendor': vendor, 'subLabel': f'Marketing {vendor}', 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
    if re.search(r'FACTURE CARTE|CARTE.*4974', l):
        if 'COSTCO' in l: return {'category': 'Achats matières premières', 'vendor': 'COSTCO FRANCE', 'subLabel': 'Achat Costco (CB)', 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
        if 'CARREFOUR' in l: return {'category': 'Achats matières premières', 'vendor': 'CARREFOUR', 'subLabel': 'Achat Carrefour (CB)', 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
        if 'AUCHAN' in l: return {'category': 'Achats matières premières', 'vendor': 'AUCHAN', 'subLabel': 'Achat Auchan (CB)', 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
        if 'INTERMARCHE' in l: return {'category': 'Achats matières premières', 'vendor': 'INTERMARCHE', 'subLabel': 'Achat Intermarché (CB)', 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
        if 'LAPOSTE' in l or 'LA POSTE' in l: return {'category': 'Frais postaux', 'vendor': 'LA POSTE', 'subLabel': 'Frais postaux (CB)', 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
        if 'UBER' in l or 'EATS' in l: return {'category': 'Repas & restauration', 'vendor': 'UBER EATS', 'subLabel': 'Repas (CB)', 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
        if 'CIRAGAN' in l: return {'category': 'Repas & restauration', 'vendor': 'CIRAGAN', 'subLabel': 'Repas (CB)', 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
        if 'GANDI' in l: return {'category': 'Logiciels & abonnements (immobilisation)', 'vendor': 'GANDI', 'subLabel': 'Hébergement domaine (CB)', 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
        return {'category': 'Divers services', 'vendor': 'CARTE BANCAIRE', 'subLabel': f'Achat CB {libelle[:40]}', 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
    if 'VIR SEPA EMIS' in l and 'K FACT' in l:
        m = re.search(r'/MOTIF K FACT\s*-\s*([A-Z]+)', libelle)
        code = m.group(1).strip() if m else 'FOURNISSEUR'
        fmap = {
            'BONCOLAC': ('Achats matières premières', 'BONCOLAC'),
            'FLECHARD': ('Achats matières premières', 'FLECHARD'),
            'STG': ('Transport sur ventes', 'STG'),
            'SERTIC': ('Sous-traitance', 'SERTIC'),
            'ELLIPSON': ('Honoraires juridiques & comptables', 'ELLIPSON'),
            'INEXTENSO': ('Honoraires juridiques & comptables', 'INEXTENSO'),
            'CABINET': ('Honoraires juridiques & comptables', 'CABINET BLONDIEAU'),
            'HIGHCO': ('Marketing & publicité', 'HIGHCODATA'),
            'SUP': ('Marketing & publicité', 'SUP DE PUB'),
            'ECOLISE': ('Transport sur ventes', 'ECOLISE'),
            'SAMADA': ('Transport sur ventes', 'SAMADA'),
            'CARTONDUL': ('Emballages & conditionnements', 'CARTONDUL'),
            'SCAPNOR': ('Achats matières premières', 'SCAPNOR'),
            'LECASUD': ('Achats matières premières', 'LECASUD'),
            'MDC': ('Achats matières premières', 'MOULINS DE CHARS'),
            'BARRY': ('Achats matières premières', 'BARRY'),
            'SUPPLYFRESH': ('Achats matières premières', 'SUPPLYFRESH'),
            'SIDELY': ('Achats matières premières', 'SIDELY'),
            'ARKOSE': ('Études & prestations de services', 'ARKOSE'),
            'JAMYSO': ('Études & prestations de services', 'JAMYSO'),
            'SALSIFY': ('Études & prestations de services', 'SALSIFY'),
            'ATGP': ('Études & prestations de services', 'ATGP'),
            'FPMS': ('Études & prestations de services', 'FPMS'),
            'EXP': ('Transport sur ventes', 'EXP AIR'),
            'PMO': ('Achats matières premières', 'PMO'),
            'MANDAT': ('Déplacements & missions', 'NOTE DE FRAIS'),
            'REMB': ('Déplacements & missions', 'REMBOURSEMENT'),
            'RI': ('Déplacements & missions', 'REMBOURSEMENT'),
            'ARN': ('Déplacements & missions', 'REMBOURSEMENT ARN'),
            'IK': ('Déplacements & missions', 'INDEMNITÉS KILOMÉTRIQUES'),
            'AVANCE': ('Déplacements & missions', 'AVANCE DE FRAIS'),
            'ALS': ('Divers services', 'ALS'),
            'NOUGAT': ('Honoraires juridiques & comptables', 'NOUGAT CHABERT'),
            'DK': ('Honoraires juridiques & comptables', 'DK PARTNERS'),
            'BROCARD': ('Honoraires', 'AGENCE BROCARD'),
            'CAP': ('Honoraires', 'CAP FRAIS'),
        }
        cat, vendor = fmap.get(code, ('Divers services', code))
        return {'category': cat, 'vendor': vendor, 'subLabel': f'Règlement {vendor}', 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
    if 'PRLV SEPA' in l:
        m = re.search(r'PRLV SEPA ([^ ]+(?: [^ ]+)?(?: [^ ]+)?(?: [^ ]+)?) ECH', libelle)
        vendor = m.group(1).strip() if m else 'FOURNISSEUR PRLV'
        return {'category': 'Divers services', 'vendor': vendor, 'subLabel': f'Prélèvement {vendor}', 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
    if 'CHEQUE' in l:
        return {'category': 'Divers services', 'vendor': 'CHÈQUE', 'subLabel': libelle[:50], 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
    if re.search(r'FRAIS BANCAIRE|COTISATION', l):
        return {'category': 'Frais bancaires & financiers', 'vendor': 'LCL', 'subLabel': 'Frais bancaires', 'excludedFromMargin': True, 'isSalary': False, 'skip': False}
    return {'category': 'Divers services', 'vendor': 'BANQUE LCL', 'subLabel': libelle[:50], 'excludedFromMargin': True, 'isSalary': False, 'skip': False}

# Valide le reclassage
print('\n=== RECAPITULATIF RECLASSAGE ===')
by_cat = defaultdict(lambda: {'n':0, 'ht':0, 'margin_excl':0})
prets = 0
for op in ops:
    r = reclassify(op['libelle'])
    if r['skip']:
        prets += 1
        continue
    by_cat[r['category']]['n'] += 1
    by_cat[r['category']]['ht'] += op['debit']
    if r['excludedFromMargin']:
        by_cat[r['category']]['margin_excl'] += op['debit']

print(f'{"Catégorie":<42} {"N":>4} {"Montant":>11} {"Excl marge":>11}')
total_in = 0
total_excl = 0
for cat, v in sorted(by_cat.items(), key=lambda x: -x[1]['ht']):
    print(f'{cat:<42} {v["n"]:>4} {v["ht"]:>11.2f} {v["margin_excl"]:>11.2f}')
    total_in += v['ht']
    total_excl += v['margin_excl']
print(f'{"TOTAL":<42} {sum(v["n"] for v in by_cat.values()):>4} {total_in:>11.2f} {total_excl:>11.2f}')
print(f'\nPrêts ignorés: {prets}')
print(f'Dans la marge (salaires + charges sociales): {total_in - total_excl:.2f}')
print(f'Hors marge (suivi règlements): {total_excl:.2f}')
