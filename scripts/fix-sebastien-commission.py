"""Recalcule les commissions SEBASTIEN GASNIER via PATCH agent (propagation).
La route PATCH /api/agents/[id] recalcule rate+commission de toutes les ventes
de l agent qui n ont pas de commissionRate personnalise sur l enseigne."""
import json, urllib.request, time

CB = str(time.time_ns())
BASE = 'https://venteskooks.vercel.app'

# 1. Recupere l ID de l agent SEBASTIEN GASNIER
j = json.load(urllib.request.urlopen(f'{BASE}/api/agents?cb={CB}', timeout=60))
agents = j.get('data') or j.get('agents') or j
seb_id = None
for a in agents:
    if 'SEBASTIEN' in (a.get('name') or '').upper():
        seb_id = a.get('id')
        print(f"Agent: {a.get('name')} id={seb_id} direct={a.get('defaultDirectRate')} centrale={a.get('defaultCentraleRate')}")
        break

if not seb_id:
    print('Agent SEBASTIEN GASNIER introuvable')
    raise SystemExit(1)

# 2. PATCH avec les memes taux pour declencher la propagation
# La route propage si directChanged || centraleChanged. On envoie une valeur
# legerement differente puis la bonne pour forcer le recalcul.
print()
print('=== PATCH 1: force recalcul (direct=0.0701 temporaire) ===')
payload = json.dumps({'defaultDirectRate': 0.0701, 'defaultCentraleRate': 0.05}).encode()
req = urllib.request.Request(
    f'{BASE}/api/agents/{seb_id}?cb={CB}',
    data=payload, headers={'Content-Type': 'application/json'}, method='PATCH'
)
try:
    with urllib.request.urlopen(req, timeout=60) as r:
        res = json.loads(r.read().decode())
        print('  ok=', res.get('ok'))
except urllib.error.HTTPError as e:
    print('  HTTP', e.code, e.read().decode()[:300])

print()
print('=== PATCH 2: remet le bon taux (direct=0.07) ===')
payload = json.dumps({'defaultDirectRate': 0.07, 'defaultCentraleRate': 0.05}).encode()
req = urllib.request.Request(
    f'{BASE}/api/agents/{seb_id}?cb={CB}',
    data=payload, headers={'Content-Type': 'application/json'}, method='PATCH'
)
try:
    with urllib.request.urlopen(req, timeout=60) as r:
        res = json.loads(r.read().decode())
        print('  ok=', res.get('ok'))
        d = res.get('data') or {}
        print(f"  Agent final: direct={d.get('defaultDirectRate')} centrale={d.get('defaultCentraleRate')}")
except urllib.error.HTTPError as e:
    print('  HTTP', e.code, e.read().decode()[:300])

# 3. Verification: ventes SEBASTIEN apres recalcul
print()
print('=== Ventes SEBASTIEN GASNIER apres recalcul ===')
import time as _t
_t.sleep(2)
for m in [10, 11]:
    j = json.load(urllib.request.urlopen(f'{BASE}/api/sales?year=2026&month={m}&cb={CB}', timeout=90))
    d = j.get('data') or j.get('sales') or []
    seb = [s for s in d if 'SEBASTIEN' in (s.get('agent') or '')]
    print(f'--- {m}/2026: {len(seb)} ventes ---')
    for s in seb:
        print(f"  {s.get('date','')[:10]} {(s.get('enseigne') or '')[:35]:<35} "
              f"HT={s.get('amountHT',0):>8.2f} type={s.get('type')} "
              f"rate={s.get('rate',0)*100:.1f}% comm={s.get('commission',0):>7.2f}")
    tot_ht = sum(s.get('amountHT',0) for s in seb)
    tot_comm = sum(s.get('commission',0) for s in seb)
    print(f"  TOTAL: HT={tot_ht:.2f} commission={tot_comm:.2f} taux_eff={tot_comm/tot_ht*100 if tot_ht else 0:.2f}%")
