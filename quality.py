"""Local CSV audit. No dependency on GLM, pandas, or the project's Python imports."""
import csv
import json
import math
from pathlib import Path
import statistics
import sys

def scan(cfg):
    files,keys,columns=cfg['files'],cfg['keys'],cfg['columns']
    time=cfg.get('time')
    if not (1<=len(files)<=8 and 1<=len(keys)<=8 and 1<=len(columns)<=12):
        raise ValueError('Invalid dimensions')
    fields=set(keys+columns+([time] if time else []))
    if not all(isinstance(v,str) and 0<len(v)<=80 for v in fields):
        raise ValueError('Invalid column')
    root=Path.cwd().resolve()
    stages=[]
    flags=[]
    budget=128*1024**2
    values={c:[] for c in columns}
    bad={c:0 for c in columns}
    missing={c:0 for c in columns}
    for i,name in enumerate(files):
        p=Path(name)
        if p.anchor or '..' in p.parts or ':' in name or p.suffix.lower()!='.csv':
            raise ValueError('Only relative CSV paths are supported')
        target=root
        for segment in p.parts:
            target=target/segment
            if target.is_symlink() or target.is_junction():
                raise ValueError('Links are not supported')
        if not target.resolve().is_relative_to(root) or not target.is_file():
            raise ValueError('File outside scope')
        budget-=target.stat().st_size
        if budget<0: raise ValueError('CSV total exceeds 128 MiB')
        seen=set()
        n=dupes=nullkeys=0
        lo=hi=None
        with target.open(encoding='utf-8-sig',newline='') as f:
            r=csv.DictReader(f,strict=True)
            header=r.fieldnames or []
            needed=fields if i==len(files)-1 else set(keys)|({time} if time else set())
            if len(header)!=len(set(header)) or not needed.issubset(header):
                raise ValueError('Missing or duplicate CSV fields')
            for row in r:
                n+=1
                if n>500000 or None in row or None in row.values():
                    raise ValueError('Row limit or inconsistent CSV width')
                key=tuple(row[k].strip() for k in keys)
                if not all(key): nullkeys+=1
                elif key in seen: dupes+=1
                else: seen.add(key)
                if time and (stamp:=row[time].strip()):
                    if len(stamp)>40: raise ValueError('Invalid time length')
                    lo=min(lo or stamp,stamp)
                    hi=max(hi or stamp,stamp)
                if i!=len(files)-1: continue
                for c in columns:
                    s=row[c].strip()
                    if s.lower() in ('','nan','na','n/a','null','none'):
                        missing[c]+=1
                        continue
                    try: x=float(s)
                    except ValueError: x=math.nan
                    if math.isfinite(x): values[c].append(x)
                    else: bad[c]+=1
        prev=stages[-1]['rows'] if stages else None
        stages.append(dict(step=i+1,rows=n,delta=n-prev if prev is not None else None,
                           change_pct=round(100*(n-prev)/prev,5) if prev else None,
                           unique=len(seen),duplicates=dupes,null_keys=nullkeys,time_range=[lo,hi]))
        if not n or dupes or nullkeys:flags.append('step_%s_key_or_empty'%(i+1))
    stats={}
    for c,x in values.items():
        x.sort()
        def quant(q):
            k=q*(len(x)-1)
            return x[int(k)]+(x[math.ceil(k)]-x[int(k)])*(k-int(k))
        if not x or bad[c] or missing[c]:flags.append(c)
        stats[c]=dict(n=len(x),missing=missing[c],missing_pct=100*missing[c]/n if n else None,
                      invalid=bad[c],mean=statistics.fmean(x) if x else None,
                      sd=statistics.stdev(x) if len(x)>1 else None)
        if x:stats[c].update(min=x[0],p1=quant(.01),p50=quant(.5),p99=quant(.99),max=x[-1])
    return dict(flags=flags,stages=stages,stats=stats)

if __name__=='__main__':
    try:print(json.dumps(scan(json.load(sys.stdin)),ensure_ascii=False,allow_nan=False,separators=(',',':')))
    except Exception as exc:
        print(str(exc)[:300],file=sys.stderr)
        sys.exit(1)
