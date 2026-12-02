"""Parse export.xls (format BIFF .xls) et genere un JSON des ventes d'aout 2026
a envoyer a la migration /api/migrations/import-august-sales.

Colonnes du fichier: Etat, Numero, Date, Client, Reference, Montant HT,
Montant TTC, Regle, Reste du.

Le Numero = facture (FAC00008577), la Reference = BL (BDL00008424).
On envoie le BL comme cle (blNumber) car c'est ce qui est en base.
"""

import xlrd
import json
import re

FILE = '/home/z/my-project/upload/export.xls'
wb = xlrd.open_workbook(FILE)
ws = wb.sheet_by_index(0)
print(f'Feuille: {ws.name}, {ws.nrows} lignes, {ws.ncols} colonnes')

ventes = []
total_ht = 0.0
total_ttc = 0.0
nums_seen = set()
bl_seen = set()

for i in range(1, ws.nrows):
    etat = str(ws.cell_value(i, 0)).strip()
    numero = str(ws.cell_value(i, 1)).strip()       # FAC00008577
    date_str = str(ws.cell_value(i, 2)).strip()      # 03/08/2026
    client = str(ws.cell_value(i, 3)).strip()        # nom du client
    reference = str(ws.cell_value(i, 4)).strip()     # Ref. a BDL00008424
    ht = float(ws.cell_value(i, 5) or 0)
    ttc = float(ws.cell_value(i, 6) or 0)
    # colonnes 7 (Regle) et 8 (Reste du) non utilisees pour l import

    if not numero or numero.upper() == 'TOTAL':
        continue

    # Extrait le numero de BL depuis "Ref. a BDL00008424"
    m = re.search(r'(BDL\d+)', reference)
    bl_number = m.group(1) if m else numero  # fallback sur le num de facture

    # Parse la date DD/MM/YYYY
    m2 = re.match(r'(\d{2})/(\d{2})/(\d{4})', date_str)
    if not m2:
        print(f'  WARN: date non parsable ligne {i+1}: {date_str}')
        continue
    day, month, year = int(m2.group(1)), int(m2.group(2)), int(m2.group(3))

    ventes.append({
        'numero': numero,
        'blNumber': bl_number,
        'date': date_str,
        'day': day, 'month': month, 'year': year,
        'client': client,
        'reference': reference,
        'amountHT': round(ht, 2),
        'amountTTC': round(ttc, 2),
        'etat': etat,
    })
    total_ht += ht
    total_ttc += ttc
    nums_seen.add(numero)
    bl_seen.add(bl_number)

print(f'\n{len(ventes)} ventes parsees')
print(f'Numeros uniques: {len(nums_seen)}')
print(f'BL uniques: {len(bl_seen)}')
print(f'Total HT: {total_ht:.2f} EUR')
print(f'Total TTC: {total_ttc:.2f} EUR')

# Verifie doublons de BL
from collections import Counter
bl_counts = Counter(v['blNumber'] for v in ventes)
doublons = {bl: n for bl, n in bl_counts.items() if n > 1}
if doublons:
    print(f'\nATTENTION: {len(doublons)} BL en doublon:')
    for bl, n in doublons.items():
        print(f'  {bl}: {n}x')
        for v in ventes:
            if v['blNumber'] == bl:
                print(f'    {v["numero"]} {v["date"]} {v["client"][:30]} HT={v["amountHT"]}')

# Sauvegarde le JSON
out = '/home/z/my-project/scripts/august-sales.json'
with open(out, 'w', encoding='utf-8') as f:
    json.dump({'ventes': ventes}, f, ensure_ascii=False, indent=1)
print(f'\nJSON sauvegarde: {out} ({len(json.dumps({"ventes": ventes}))} octets)')

# Apercu
print('\n=== Apercu (5 premieres + 5 dernieres) ===')
for v in ventes[:5]:
    print(f'  {v["date"]} {v["blNumber"]} {v["client"][:30]:<30} HT={v["amountHT"]:>8.2f}')
print('  ...')
for v in ventes[-5:]:
    print(f'  {v["date"]} {v["blNumber"]} {v["client"][:30]:<30} HT={v["amountHT"]:>8.2f}')
