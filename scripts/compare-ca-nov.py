import urllib.request, json

# Charge CA temps reel
with open('/home/z/my-project/scripts/ca-temps-reel-nov.json') as f:
    tr = json.load(f)
tr_sales = tr['sales']
print(f'CA temps reel: {len(tr_sales)} ventes, {tr["total_ht"]:.2f} HT')

# Index par reference BL
tr_by_ref = {}
for s in tr_sales:
    ref = s.get('ref', '').strip()
    if ref:
        tr_by_ref[ref] = s

# CA actuel novembre en base
url = 'https://venteskooks.vercel.app/api/sales?year=2026&month=11&cb=cmp1'
db_sales = json.load(urllib.request.urlopen(url, timeout=60)).get('data') or []
print(f'CA actuel base: {len(db_sales)} ventes, {sum(s.get("amountHT",0) for s in db_sales):.2f} HT')

# Match par BL number
db_by_bl = {}
for s in db_sales:
    bl = (s.get('blNumber') or '').strip()
    if bl:
        db_by_bl[bl] = s

matched = 0
unmatched_tr = []  # ventes temps reel sans BL en base
unmatched_db = []  # ventes base sans BL dans temps reel
comm_mismatch = []
ht_mismatch = []

for ref, trs in tr_by_ref.items():
    if ref in db_by_bl:
        matched += 1
        dbs = db_by_bl[ref]
        # Compare agent et HT
        tr_agent = trs['commercial'] or "KOOK'S"
        db_agent = dbs.get('agent', '')
        if tr_agent != db_agent:
            comm_mismatch.append((ref, trs['client'], db_agent, tr_agent, dbs.get('amountHT'), trs['ht']))
        if abs(dbs.get('amountHT',0) - trs['ht']) > 0.5:
            ht_mismatch.append((ref, trs['client'], dbs.get('amountHT'), trs['ht']))
    else:
        unmatched_tr.append((ref, trs['client'], trs['commercial'], trs['ht']))

for bl, dbs in db_by_bl.items():
    if bl not in tr_by_ref:
        unmatched_db.append((bl, dbs.get('enseigne'), dbs.get('agent'), dbs.get('amountHT')))

print(f'\nMatch par BL: {matched}/{len(tr_by_ref)}')
print(f'Ventes temps reel sans BL en base: {len(unmatched_tr)} (HT={sum(x[3] for x in unmatched_tr):.2f})')
print(f'Ventes base sans BL dans temps reel: {len(unmatched_db)} (HT={sum(x[3] for x in unmatched_db):.2f})')
print(f'Mismatch commercial: {len(comm_mismatch)}')
print(f'Mismatch HT: {len(ht_mismatch)}')

print('\n=== Ventes temps reel SANS BL en base (a ajouter) ===')
for r,c,co,ht in unmatched_tr[:20]:
    print(f'  {r} {c[:40]:<40} {co or "(KOOK\'S)":<20} HT={ht:.2f}')

print('\n=== Ventes base SANS BL dans temps reel (a supprimer) ===')
for b,c,a,ht in unmatched_db[:20]:
    print(f'  {b} {c[:40]:<40} {a:<20} HT={ht:.2f}')

print('\n=== Mismatch commercial (base -> temps reel) ===')
for r,c,dba,tra,dbh,trh in comm_mismatch[:25]:
    print(f'  {r} {c[:35]:<35} base={dba} -> tr={tra}  HT base={dbh:.2f} tr={trh:.2f}')

print('\n=== Mismatch HT ===')
for r,c,dbh,trh in ht_mismatch[:15]:
    print(f'  {r} {c[:35]:<35} base={dbh:.2f} tr={trh:.2f} ecart={trh-dbh:+.2f}')
