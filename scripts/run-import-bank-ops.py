#!/usr/bin/env python3
"""Envoie les opérations bancaires (depuis bank-ops-aug-nov.json) à l'API
/api/migrations/import-bank-operations pour reclassage + import."""

import json
import urllib.request
import sys
import time

with open('/home/z/my-project/scripts/bank-ops-aug-nov.json') as f:
    data = json.load(f)

ops = data['operations']
print(f'Envoi de {len(ops)} opérations, total {sum(o["debit"] for o in ops):.2f} €')

payload = json.dumps({'operations': ops}).encode('utf-8')
print(f'Taille payload: {len(payload)} octets')

url = 'https://venteskooks.vercel.app/api/migrations/import-bank-operations?cb=' + str(time.time_ns())
req = urllib.request.Request(
    url,
    data=payload,
    headers={'Content-Type': 'application/json'},
    method='POST',
)
try:
    with urllib.request.urlopen(req, timeout=120) as resp:
        result = json.loads(resp.read().decode('utf-8'))
        print('\n=== RESULTAT ===')
        print(json.dumps(result, indent=2, ensure_ascii=False))
except urllib.error.HTTPError as e:
    print(f'HTTP {e.code}')
    print(e.read().decode('utf-8'))
    sys.exit(1)
