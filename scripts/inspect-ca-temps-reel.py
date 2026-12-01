import openpyxl
import json
from collections import Counter, defaultdict

wb = openpyxl.load_workbook('upload/ca-temps-reel-2026-11-01_2026-11-30 (1).xlsx', read_only=True, data_only=True)
ws = wb['Sheet1']
rows = list(ws.iter_rows(values_only=True))

headers = [str(h).strip() if h else '' for h in rows[0]]
print('Headers:', headers)
# Indices
idx = {h.lower(): i for i, h in enumerate(headers)}
print('idx:', idx)

# Parse: skip "Total XXX" rows (sous-totaux par client)
code_col = idx['code client']
client_col = idx['client']
famille_col = idx['famille client']
comm_col = idx['commercial']
ref_col = idx['référence']
ht_col = idx['montant ht']
ttc_col = idx['montant ttc']
refcli_col = idx['réf. client']
fact_col = idx['réf. facture']

sales = []
by_comm = Counter()
by_client_comm = defaultdict(Counter)
total_ht = 0.0
skipped = 0

for r in rows[1:]:
    code = r[code_col] if code_col < len(r) else None
    client = str(r[client_col]).strip() if client_col < len(r) and r[client_col] else ''
    comm = str(r[comm_col]).strip() if comm_col < len(r) and r[comm_col] else ''
    ref = str(r[ref_col]).strip() if ref_col < len(r) and r[ref_col] else ''
    ht = r[ht_col] if ht_col < len(r) else None
    ttc = r[ttc_col] if ttc_col < len(r) else None

    # Skip sous-totaux "Total XXX" et lignes vides
    if not code or not ht or str(client).lower().startswith('total'):
        skipped += 1
        continue
    try:
        ht_f = float(str(ht).replace(',', '.').replace(' ', ''))
        ttc_f = float(str(ttc).replace(',', '.').replace(' ', '')) if ttc else ht_f
    except:
        continue

    sales.append({
        'code': str(code).strip(),
        'client': client,
        'famille': str(r[famille_col]).strip() if famille_col < len(r) and r[famille_col] else '',
        'commercial': comm,
        'ref': ref,
        'ht': ht_f,
        'ttc': ttc_f,
        'refcli': str(r[refcli_col]).strip() if refcli_col < len(r) and r[refcli_col] else '',
        'facture': str(r[fact_col]).strip() if fact_col < len(r) and r[fact_col] else '',
    })
    by_comm[comm] += 1
    by_client_comm[client][comm] += 1
    total_ht += ht_f

print(f'\n{len(sales)} ventes valides, {skipped} lignes skippees (sous-totaux/vides)')
print(f'CA HT total: {total_ht:.2f}')
print(f'\nRepartition par commercial:')
for c, n in by_comm.most_common():
    ht_c = sum(s['ht'] for s in sales if s['commercial'] == c)
    print(f'  {c!r}: {n} ventes, CA HT = {ht_c:.2f}')

print(f'\nClients distincts: {len(by_client_comm)}')
# Mapping client -> commercial (le plus frequent)
mapping = {}
for client, counts in by_client_comm.items():
    mapping[client] = counts.most_common(1)[0][0]

# Sauvegarde
with open('/home/z/my-project/scripts/ca-temps-reel-nov.json', 'w') as f:
    json.dump({'sales': sales, 'mapping': mapping, 'total_ht': total_ht}, f, ensure_ascii=False, indent=2)
print(f'\nMapping client->commercial ({len(mapping)} clients) sauvegarde dans scripts/ca-temps-reel-nov.json')

# Affiche le mapping complet
print('\n=== MAPPING CLIENT -> COMMERCIAL ===')
for client in sorted(mapping):
    print(f'  {mapping[client]:<20} <- {client}')
