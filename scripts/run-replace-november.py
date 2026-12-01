#!/usr/bin/env python3
"""Envoie les ventes temps réel novembre (depuis ca-temps-reel-nov.json) à
l'API /api/migrations/replace-november-ca pour remplacer le CA de novembre."""

import json
import urllib.request
import sys

with open('/home/z/my-project/scripts/ca-temps-reel-nov.json') as f:
    data = json.load(f)

sales = data['sales']
print(f'Envoi de {len(sales)} ventes, CA HT total = {data["total_ht"]:.2f}')

payload = json.dumps({'sales': sales}).encode('utf-8')
print(f'Taille payload: {len(payload)} octets')

url = 'https://venteskooks.vercel.app/api/migrations/replace-november-ca?cb=' + str(__import__('time').time_ns())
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
