import json,subprocess,concurrent.futures
def get(url):
 return json.loads(subprocess.check_output(['curl','--max-time','30','--retry','2','-fsSL',url]))
def card(i):
 try:
  d=get('https://api.tcgdex.net/v2/en/cards/'+i)
  return {k:d.get(k) for k in ['id','image','localId','name','pricing','legal']} | {'set':d['set']['name']}
 except Exception as e: print(e)
with concurrent.futures.ThreadPoolExecutor(4) as pool:
 cards=list(filter(None,pool.map(card,'sv03.5-173 sv03.5-199 sv03.5-166 swsh7-215 sv08-238 sv04.5-232 sv03.5-200 sv03.5-198 swsh7-218 sv03.5-170 sv03.5-168 sv03.5-167 sv03.5-203 sv03.5-201 sv03.5-202 sv03.5-171 sv03.5-172 sv03.5-169'.split())))
print(len(cards))
json.dump(cards,open('src/seed.json','w'))
json.dump(get('https://api.frankfurter.dev/v1/latest?base=AUD&symbols=USD,EUR'),open('src/fx.json','w'))
