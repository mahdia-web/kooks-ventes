import json
with open('scripts/ca-temps-reel-nov.json') as f: new = json.load(f)
with open('scripts/ca-temps-reel-nov-OLD.json') as f: old = json.load(f)

new_by_ref = {s['ref']: s for s in new['sales'] if s.get('ref')}
old_by_ref = {s['ref']: s for s in old['sales'] if s.get('ref')}

print(f'ANCIEN: {len(old["sales"])} ventes, CA HT={old["total_ht"]:.2f}')
print(f'NOUVEAU: {len(new["sales"])} ventes, CA HT={new["total_ht"]:.2f}')
print(f'Ecart CA: {new["total_ht"]-old["total_ht"]:+.2f}')
print()

added = set(new_by_ref) - set(old_by_ref)
removed = set(old_by_ref) - set(new_by_ref)
common = set(new_by_ref) & set(old_by_ref)

print(f'BL ajoutes ({len(added)}):')
for r in sorted(added):
    s = new_by_ref[r]
    print(f'  {r}  {s["client"][:40]:<40} {s["commercial"] or "(KOOK\'S)":<18} HT={s["ht"]:.2f}')

print(f'\nBL supprimes ({len(removed)}):')
for r in sorted(removed):
    s = old_by_ref[r]
    print(f'  {r}  {s["client"][:40]:<40} {s["commercial"] or "(KOOK\'S)":<18} HT={s["ht"]:.2f}')

# Modifies (HT, commercial ou client change)
modified = []
for r in common:
    o, n = old_by_ref[r], new_by_ref[r]
    if abs(o['ht']-n['ht'])>0.01 or o['commercial']!=n['commercial'] or o['client']!=n['client']:
        modified.append((r, o, n))
print(f'\nBL modifies ({len(modified)}):')
for r,o,n in modified:
    changes=[]
    if abs(o['ht']-n['ht'])>0.01: changes.append(f'HT {o["ht"]:.2f}->{n["ht"]:.2f}')
    if o['commercial']!=n['commercial']: changes.append(f'comm {o["commercial"] or "(KOOK\'S)"}->{n["commercial"] or "(KOOK\'S)"}')
    if o['client']!=n['client']: changes.append(f'client change')
    print(f'  {r}  {n["client"][:35]:<35} {", ".join(changes)}')
