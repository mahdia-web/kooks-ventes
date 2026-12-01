import urllib.request, json, re

CB = 'cb1'
url = f'https://venteskooks.vercel.app/api/sales?year=2026&month=11&{CB}'
sales = json.load(urllib.request.urlopen(url, timeout=60)).get('data') or []

# Ventes KOOK'S
kooks = [x for x in sales if x.get('agent') == "KOOK'S"]
kw = re.compile(r"LECLERC|O.TERA|OTERA|INTERMARCH|HYPER U|SUPER U|U EXPRESS| SCA|COOP|SOCIETE COOP|CARREFOUR|AUCHAN|CORA|MONOPRIX|COSTCO", re.I)
matches = [x for x in kooks if kw.search(x.get('enseigne', ''))]
print(f"{len(matches)} ventes KOOK'S avec mot-cle reseau (sur {len(kooks)} KOOK'S total)")
print()

agg = {}
for x in matches:
    n = x.get('enseigne', '')
    agg.setdefault(n, {'n': 0, 'ht': 0})
    agg[n]['n'] += 1
    agg[n]['ht'] += x.get('amountHT', 0)

print(f"{'Enseigne (KOOK\'S - reseau detecte)':<62} {'n':>4} {'HT':>10}")
tot = 0
for n, v in sorted(agg.items(), key=lambda x: -x[1]['ht']):
    print(f"{n[:61]:<62} {v['n']:>4} {v['ht']:>10.2f}")
    tot += v['ht']
print(f"{'TOTAL suspect':<62} {'':>4} {tot:>10.2f}")
