"""Verifie le commissionRate de l enseigne CARREFOUR HYPERMARCHES LINGOSTIERE
et le recompute des ventes SEBASTIEN GASNIER."""
import json, urllib.request, time

CB = str(time.time_ns())
BASE = 'https://venteskooks.vercel.app'

# 1. Liste enseignes (endpoint enseignes)
print('=== Enseignes SEBASTIEN GASNIER (commissionRate) ===')
try:
    j = json.load(urllib.request.urlopen(f'{BASE}/api/enseignes?cb={CB}', timeout=60))
    d = j.get('data') or j.get('enseignes') or j
    if isinstance(d, list):
        for e in d:
            if (e.get('agent') or '') == 'SEBASTIEN GASNIER':
                print(f"  {e.get('name','')[:45]:<45} type={e.get('type')} "
                      f"commissionRate={e.get('commissionRate')} active={e.get('isActive')}")
    else:
        print('format enseignes:', str(j)[:300])
except Exception as ex:
    print('Erreur enseignes:', ex)

# 2. Recupere l ID de l agent SEBASTIEN GASNIER
print()
print('=== Agent SEBASTIEN GASNIER ===')
j = json.load(urllib.request.urlopen(f'{BASE}/api/agents?cb={CB}', timeout=60))
agents = j.get('data') or j.get('agents') or j
if isinstance(agents, list):
    for a in agents:
        if 'SEBASTIEN' in (a.get('name') or '').upper():
            print(f"  id={a.get('id')} direct={a.get('defaultDirectRate')} centrale={a.get('defaultCentraleRate')}")
            seb_id = a.get('id')
else:
    print('format agents:', str(j)[:300])
    seb_id = None

if seb_id:
    # 3. Re-PUT l agent avec les memes taux pour declencher la propagation (agents/[id])
    print()
    print('=== Re-propagation des taux (PUT agent avec direct=0.07) ===')
    payload = json.dumps({'defaultDirectRate': 0.07, 'defaultCentraleRate': 0.05}).encode()
    req = urllib.request.Request(
        f'{BASE}/api/agents/{seb_id}?cb={CB}',
        data=payload,
        headers={'Content-Type': 'application/json'},
        method='PUT'
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            res = json.loads(r.read().decode())
            print('  Reponse:', json.dumps(res, ensure_ascii=False)[:300])
    except urllib.error.HTTPError as e:
        print('  HTTP', e.code, e.read().decode()[:300])
