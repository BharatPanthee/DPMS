"""Validate this document package using Python 3 standard library.

Run: python3 docs/v4.1/validate_docs.py from repository root (or any cwd).
Checks documentation and independent arithmetic fixtures, not a DPMS implementation.
"""
from pathlib import Path
from decimal import Decimal, ROUND_HALF_UP
from urllib.parse import unquote, urlsplit
import json
import random
import re

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
failures = []
checks = []

def check(condition, label):
    if not condition:
        failures.append(label)

def heading_anchor(text):
    text = re.sub(r'[`*_]', '', text).strip().lower()
    text = re.sub(r'[^\w\- ]', '', text)
    return text.replace(' ', '-')

registry = json.loads((HERE/'traceability.json').read_text())
source_stories = set()
source_texts = []
for path in (ROOT/'docs/product').glob('phase-*.md'):
    source_texts.append(path.read_text())
    source_stories.update(re.findall(r'^#### (US-P\d-\d{3}):', source_texts[-1], re.M))
for pattern, expected_count, namespace in [
    (r'^## (PRD-P\d-\d+):', 19, 'PRD'),
    (r'^### (EPIC-P\d-\d+):', 32, 'Epic'),
    (r'^#### (US-P\d-\d{3}):', 66, 'story'),
]:
    ids = re.findall(pattern, '\n'.join(source_texts), re.M)
    check(len(ids) == len(set(ids)) == expected_count,
          f'{expected_count} unique V4 {namespace} identifiers')
checks.append('V4 source identifiers: 19 PRDs, 32 Epics and 66 stories, each unique within its namespace')
mapped = [s['source_story'] for s in registry['stories']]
check(len(mapped) == len(set(mapped)) == 66, '66 unique source story mappings')
check(set(mapped) == source_stories, 'Source-story coverage exactly matches original headings')
requirements = set(re.findall(r'^### (FR-[A-Z]+-\d+) —', (HERE/'FRD.md').read_text(), re.M))
check(len(requirements) == 34, '34 functional requirement groups')
check(requirements == {r['id'] for r in registry['requirements']}, 'Requirement registry equals FRD')
suites = set(re.findall(r'^\| (AT-[A-Z]+-\d+) \|', (HERE/'DELIVERY-AND-VERIFICATION.md').read_text(), re.M))
check(suites == {r.replace('FR-', 'AT-', 1) for r in requirements}, 'One acceptance suite per requirement')
covered=set()
for story in registry['stories']:
    check(set(story['requirements']) <= requirements, story['source_story']+' valid requirement IDs')
    check(set(story['suites']) <= suites, story['source_story']+' valid suite IDs')
    check(story['suites'] == [r.replace('FR-', 'AT-', 1) for r in story['requirements']], story['source_story']+' suite mapping')
    check(bool(story['releases']) and set(story['releases']) <= {'R0','R1','R2','R3'}, story['source_story']+' releases')
    covered.update(story['requirements'])
check(covered == requirements, 'Every V4.1 requirement linked to source story')
checks.append('66/66 V4 stories; 34/34 FR groups; 34/34 acceptance suites; no duplicate or orphan mappings')

# Verify the human-readable story table independently against every registry field.
table_rows = [line for line in (HERE/'TRACEABILITY.md').read_text().splitlines()
              if re.match(r'^\|\s*US-', line)]
expected_rows = {}
for story in registry['stories']:
    expected_rows[story['source_story']] = [
        story['source_story'] + ' — ' + story['source_title'],
        ', '.join(story['requirements']) + '; Acceptance suites: ' + ', '.join(story['suites']),
        ', '.join(story['releases']), story['disposition'],
    ]
table_ids = []
for row in table_rows:
    cells = [cell.strip() for cell in row.strip('|').split('|')]
    sid = cells[0].split(' — ', 1)[0]
    table_ids.append(sid)
    check(sid in expected_rows, f'TRACEABILITY.md known story: {sid}')
    check(cells == expected_rows.get(sid), f'TRACEABILITY.md row matches registry: {sid}')
check(len(table_ids) == len(set(table_ids)) == 66 and set(table_ids) == set(expected_rows),
      'TRACEABILITY.md has exactly one row per registry story')
checks.append('66 Markdown story rows match JSON titles, requirements, full acceptance-suite IDs, releases and dispositions')

link_count=0
mdfiles=list(HERE.glob('*.md'))+[ROOT/'README.md']
for path in mdfiles:
    text=path.read_text()
    headings=re.findall(r'^#{1,6} (.+)$',text,re.M)
    check(len(headings)==len(set(headings)), f'Unique headings in {path.name}')
    check(text.count('```') % 2 == 0, f'Balanced code fences in {path.name}')
    check(not re.search(r'\b(?:TODO|TBD|FIXME)\b',text),f'No unresolved author placeholders in {path.name}')
    for target in re.findall(r'\[[^\]]+\]\(([^)]+)\)',text):
        if urlsplit(target).scheme: continue
        link_count+=1
        filepart,_,anchor=target.partition('#')
        linked=(path.parent/unquote(filepart)).resolve() if filepart else path
        check(linked.exists(),f'Link target exists: {path.name} -> {target}')
        if anchor and linked.exists() and linked.suffix=='.md':
            anchors={heading_anchor(h) for h in re.findall(r'^#{1,6} (.+)$',linked.read_text(),re.M)}
            check(unquote(anchor) in anchors,f'Anchor exists: {path.name} -> {target}')
checks.append(f'{link_count} canonical local links; heading uniqueness, fences and placeholders checked')

D=Decimal
def money(x): return x.quantize(D('0.01'),rounding=ROUND_HALF_UP)
def percent_target(c,l,r): return money(max(D(0),c-l)*r)
fixtures=json.loads((HERE/'financial-fixtures.json').read_text())
count=0
for f in fixtures['percentage']:
    target=percent_target(D(f['collections']),D(f['lab_cost']),D(f['rate']))
    if f.get('mode')=='completion' and not f.get('complete'):target=D(0)
    check(target==D(f['target']),f['name']+' target')
    check(target-D(f['previous'])==D(f['delta']),f['name']+' delta')
    count+=1
for f in fixtures['fixed_fee']:
    target=money(D(f['fee'])*min(D(1),max(D(0),D(f['collections'])/D(f['basis'])))) if f['performed'] else D(0)
    check(target==D(f['target']),f['name']);count+=1
for f in fixtures['clinic_discount']:
    n=D(f['gross'])-D(f['discount'])
    fraction=min(D(1),max(D(0),D(f['collections'])/n))
    target=percent_target(D(f['collections'])+D(f['discount'])*fraction,D(f['lab_cost']),D(f['rate']))
    check(target==D(f['target']),f['name']);count+=1
for f in fixtures['allocation']:
    due=D(f['invoice'])-D(f['credit_note'])-D(f['allocated'])
    credit=D(f['receipt'])-D(f['refund'])-D(f['allocated'])
    check(due==D(f['due']) and credit==D(f['available_credit']),f['name']);count+=1
f=fixtures['cash_drawer']
expected=D(f['opening'])+D(f['receipts'])-D(f['refunds'])-D(f['expenses'])-D(f['pay_out'])
check(expected==D(f['expected']) and D(f['count'])-expected==D(f['variance']),'Cash drawer fixture');count+=1
f=fixtures['bank_settlement']
check(D(f['gross'])-D(f['fee'])-D(f['refunds'])==D(f['expected_net']),'Bank settlement fixture');count+=1
checks.append(f'{count} independent Decimal financial fixtures passed')

# Compare the V4 cost-delta rule to the intended cumulative entitlement.
v4_adjustment=money(-(D(3500)-D(4500))*D('.4'))
v41_adjustment=percent_target(D(1000),D(3500),D('.4'))-percent_target(D(1000),D(4500),D('.4'))
check(v4_adjustment==D(400) and v41_adjustment==D(0),'V4 partial-collection counterexample reproduced')

# Exercise telescoping accrual under independent collection/cost fact sequences,
# rounded cumulatively; do not claim these checks validate production concurrency.
rng=random.Random(4101)
for case in range(1000):
    ledger=D(0)
    for _ in range(20):
        c=D(rng.randrange(0,2000001))/100
        l=D(rng.randrange(0,1000001))/100
        rate=D(rng.randrange(0,10001))/10000
        target=percent_target(c,l,rate)
        delta=target-ledger
        ledger+=delta
        check(ledger==target and target>=0,'Cumulative commission conservation '+str(case))
checks.append('1,000 deterministic 20-event arithmetic sequences; cumulative accrual conservation; V4 counterexample reproduced')

valid={n for n in range(100) if (1<=n//10<=4 and 1<=n%10<=8) or (5<=n//10<=8 and 1<=n%10<=5)}
expected={q*10+p for q in range(1,5) for p in range(1,9)}|{q*10+p for q in range(5,9) for p in range(1,6)}
check(valid==expected and len(valid)==52 and not({19,20,29,49,59}&valid),'Exactly 52 valid FDI values')
checks.append('FDI domain enumerated: 32 permanent + 20 primary teeth, invalid interval values rejected')

if failures:
    print('\n'.join('FAIL: '+f for f in failures))
    raise SystemExit(1)
print('\n'.join('PASS: '+c for c in checks))
print('LIMIT: No DPMS application, PostgreSQL migration, provider, clinical or compliance certification was tested.')
