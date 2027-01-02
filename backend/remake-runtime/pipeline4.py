# WSYH host subset of integration 5.1. Offline CLI and unrelated routes removed.
"""R4 development assembly. All output goes under an exclusive run directory."""
from shared import *
import main42

from engine.common.jobs import Job
import traceback
from collections import Counter

def compact(item):
    return {k:v for k,v in item.items() if k not in ('data','binding','c_binding','request','receipt')}

def windows(folder,one,rows,clock,sel,pairs,job,cfg,lock):
    import vision
    modules=set(cfg['modules'])
    n=cfg['window']
    side=cfg['overlap']
    a,b=sel.frames.start,sel.frames.end
    records=[]
    raster=hashlib.sha256()
    masks={'exclude_frames':set(),'exclude_pair_end_frames':set(one['cuts'])}
    conflicts=[]
    cuts=[]
    previous={}
    reused=0
    raw={}
    total=0
    folder.mkdir(exist_ok=True)
    ident=digest([digest(one),digest(rows),cfg,lock])
    for core,sub,imgs in chunks(rows,pairs('A/B/C windows'),n,side):
        for row,image in zip(sub,imgs):
            i=row['source_frame']
            if core[0]<=i<core[1]:
                raster.update(f'{i}:{image.shape}:{image.dtype}:'.encode('ascii'))
                raster.update(memoryview(image).cast('B'))
        path=folder/('%09d.json'%core[0])
        left,right=sub[0]['source_frame'],sub[-1]['source_frame']+1
        opts={**cfg['options'],'clock':clock,'selection':sel,'cancel':job.cancelled}
        signature=digest([ident,core,digest(sub),[hashlib.sha256(im).hexdigest() for im in imgs]])
        proof=path.with_suffix('.proof')
        if proof.exists():
            check=load(proof)
            require(check['input']==signature and check['file']==sha(path),'STALE_WINDOW')
            raw=load(path)
            reused+=1
        else:
            raw=vision.measure(one,sub,imgs,core,modules,opts)
            write_json(path,raw)
            save(proof,dict(input=signature,file=sha(path)))
        check_cancel(job.cancelled,'window')
        total+=core[1]-core[0]
        rec=dict(core=core,context=[left,right],file=path.name,sha256=sha(path),modules={k:compact(v) for k,v in raw.items()})
        records.append(rec)
        data=raw.get('02',{}).get('data')
        if data:
            cuts.extend(k for k in data['break_frames'] if core[0]<=k<core[1])
            current={}
            for key in masks:
                selected={k for l,r in data[key] for k in range(l,r)}
                current[key]=selected
                masks[key].update(k for k in selected if core[0]<=k<core[1])
                if key in previous:
                    delta=[k for k in sorted(selected^previous[key]) if left<k<previous['right']-1]
                    if delta:
                        conflicts.append(dict(window=core,key=key,frames=delta))
                        masks[key].update(delta)
            current['right']=right
            previous=current
        else:previous={}
        print('core',*core,flush=True)
    require(total==b-a and records[0]['core'][0]==a and records[-1]['core'][1]==b and
            all(x['core'][1]==y['core'][0] for x,y in zip(records,records[1:])),'CORE_SEAM')
    diff=Counter(one['cuts'])-Counter(cuts)
    excess=Counter(cuts)-Counter(one['cuts'])
    audit=dict(analysis_size_wh=list(imgs[0].shape[1::-1]),pixel_digest=raster.hexdigest(),frames=total,windows=len(records),reused=reused,seams=len(records)-1,missing_slots=0,duplicate_slots=0,
        missing_cuts=list(diff.elements()),duplicate_or_extra_cuts=list(excess.elements()),mask_conflicts=conflicts,
        masks={k:sorted(x) for k,x in masks.items()},records=records)
    write_json(folder/'windows.json',audit)
    summary={}
    for k in raw:
        parts=[r['modules'][k] for r in records]
        states=Counter(x['status'] for x in parts)
        versions=sorted({x['version'] for x in parts if x.get('version')})
        require(len(versions)<=1,'MIXED_ALGORITHMS')
        reasons=sorted({x['code'] for x in parts if x.get('code')})
        state='error' if states['error'] else next(iter(states)) if len(states)==1 else 'partial'
        if k=='02' and (diff or excess or conflicts):
            state='error' if diff or excess else 'partial'
            reasons.append('CUT_ACCOUNTING' if diff or excess else 'MASK_CONFLICT')
        summary[k]=dict(status=state,code=','.join(reasons) or None,version=versions[0] if versions else None,
                        windows=dict(states),file='vision/windows.json',ranges=[x['core'] for x in parts if x['status'] in ('measured','partial')])
    return summary,raw if len(records)==1 else {},{k:v for k,v in audit.items() if k!='records'}
