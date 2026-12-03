"""Verifie pourquoi la propagation saute les ventes CARREFOUR LINGOSTIERE.
Hypothese: le nom enseigne sur la vente ne matche pas exactement le nom en base."""
import json, urllib.request, time

CB = str(time.time_ns())
BASE = 'https://venteskooks.vercel.app'

# 1. Nom exact de l enseigne sur les ventes CARREFOUR
j = json.load(urllib.request.urlopen(f'{BASE}/api/sales?year=2026&month=11&cb={CB}', timeout=90))
d = j.get('data') or j.get('sales') or []
carrefour_noms = set()
for s in d:
    if 'SEBASTIEN' in (s.get('agent') or '') and 'CARREFOUR' in (s.get('enseigne') or '').upper():
        carrefour_noms.add(s.get('enseigne'))
        print(f"Vente: enseigne='{s.get('enseigne')}' (len={len(s.get('enseigne') or '')})")
        print(f"       id={s.get('id')}")
        print(f"       bl={s.get('blNumber')} HT={s.get('amountHT')} rate={s.get('rate')}")

# 2. Nom exact en base (table Enseigne)
print()
print('=== Noms en base (table Enseigne) contenant CARREFOUR ===')
j2 = json.load(urllib.request.urlopen(f'{BASE}/api/enseignes?cb={CB}', timeout=60))
ens = j2.get('data') or j2.get('enseignes') or j2
for e in ens:
    n = e.get('name') or ''
    if 'CARREFOUR' in n.upper():
        print(f"  Base: name='{n}' (len={len(n)}) commissionRate={e.get('commissionRate')} agent={e.get('agent')}")

# 3. Compare byte a byte
print()
print('=== Comparaison byte-a-byte ===')
for cn in carrefour_noms:
    for e in ens:
        n = e.get('name') or ''
        if 'LINGOSTIERE' in n.upper():
            print(f"Vente : {cn!r}")
            print(f"Base  : {n!r}")
            print(f"Equal : {cn == n}")
            print(f"Vente bytes: {cn.encode('utf-8')}")
            print(f"Base bytes : {n.encode('utf-8')}")
