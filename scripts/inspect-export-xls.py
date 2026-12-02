"""Inspecte export.xls: feuilles, structure, colonnes, echantillon."""
import sys
try:
    import openpyxl
except ImportError:
    import subprocess
    subprocess.check_call([sys.executable, '-m', 'pip', 'install', '-q', 'openpyxl', 'xlrd'])
    import openpyxl

try:
    import xlrd
    HAS_XLRD = True
except ImportError:
    HAS_XLRD = False

FILE = '/home/z/my-project/upload/export.xls'

# Les .xls (CDFV2) sont l'ancien format BIFF -> xlrd
# Mais certains fichiers .xls sont en fait du xlsx renomme -> openpyxl
wb = None
engine = None
try:
    wb = openpyxl.load_workbook(FILE, read_only=True, data_only=True)
    engine = 'openpyxl'
except Exception as e:
    print(f'openpyxl a echoue: {e}')
    if HAS_XLRD:
        wb = xlrd.open_workbook(FILE)
        engine = 'xlrd'

if wb is None:
    print('ERREUR: impossible d ouvrir le fichier')
    sys.exit(1)

print(f'Moteur: {engine}')
if engine == 'openpyxl':
    print(f'Feuilles: {wb.sheetnames}')
    for sn in wb.sheetnames:
        ws = wb[sn]
        print(f'\n=== Feuille: {sn} (dims={ws.dimensions}) ===')
        rows = list(ws.iter_rows(values_only=True))
        print(f'{len(rows)} lignes')
        # Affiche les 15 premieres lignes
        for i, r in enumerate(rows[:15]):
            # Tronque les cellules longues
            cells = [str(c)[:25] if c is not None else '' for c in r]
            print(f'  L{i+1}: {cells}')
        if len(rows) > 15:
            print(f'  ... ({len(rows)-15} lignes de plus)')
            for i, r in enumerate(rows[-3:], len(rows)-2):
                cells = [str(c)[:25] if c is not None else '' for c in r]
                print(f'  L{i}: {cells}')
else:  # xlrd
    print(f'Feuilles: {wb.sheet_names()}')
    for sn in wb.sheet_names():
        ws = wb.sheet_by_name(sn)
        print(f'\n=== Feuille: {sn} ({ws.nrows} lignes, {ws.ncols} cols) ===')
        for i in range(min(15, ws.nrows)):
            cells = [str(ws.cell_value(i, j))[:25] for j in range(min(ws.ncols, 15))]
            print(f'  L{i+1}: {cells}')
        if ws.nrows > 15:
            print(f'  ... ({ws.nrows-15} lignes de plus)')
            for i in range(max(15, ws.nrows-3), ws.nrows):
                cells = [str(ws.cell_value(i, j))[:25] for j in range(min(ws.ncols, 15))]
                print(f'  L{i+1}: {cells}')
