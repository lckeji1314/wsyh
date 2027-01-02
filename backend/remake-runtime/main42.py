# WSYH host subset of integration 5.1. Offline CLI and unrelated routes removed.
"""Pre-integration only. All measurements remain evidence, never an approval."""
from guard import *
from engine.common.serialization import digest,write_json,file_digest
from engine.common.errors import check_cancel
from shared import require
from pathlib import Path
import json
def protected(fn,*args,**kw):
    try:return fn(*args,**kw)
    except (ValueError,KeyError,TypeError,OSError,RuntimeError,ImportError,AttributeError,IndexError,ArithmeticError) as ex:
        if isinstance(ex,InterruptedError) or getattr(ex,'code','') in ('CANCELLED','TIMEOUT'):raise
        return {'status':'error','code':getattr(ex,'code',type(ex).__name__),'detail':str(ex)[:176]}
def inspect_side(path,dest,one,rows,clock,sel,pairs,audit,cfg,job,info):
    from business import export
    from cuts43 import verify
    info["cut_verification_abc"]=verify(dest,one,rows)
    from vision42 import measure
    check_cancel(job.cancelled,'r42')
    current=dict(cfg,vision42_trial=cfg['trial'],source_path=path,index_sha256=sha(dest/'01/frames.bin'))
    p=dest/'proposals.json'
    side='reference' if dest.name=='input' else 'rendered'
    auto=load(p) if p.is_file() else None
    explicit=None if auto else cfg['options'].get('targets')
    which=dest/('vision42-'+str(time.time_ns()))
    t=time.monotonic()
    details=protected(measure,one,rows,clock,sel,pairs,current,which,side=side,automatic=auto,
                      supplied=explicit,cancel=job.cancelled)
    info['vision42']={k:v for k,v in details.items() if k in
        ('status','code','detail','02','03','04_05','proof_digest','host_status','host_code','host_decoder_calls','host_elapsed_s')}
    info['vision42'].update(folder=which.name,wall_s=time.monotonic()-t)
    if info['cut_verification_abc'] is not None:
        info['vision42']['source43']=info['cut_verification_abc']
    if details['status']=='error':write_json(dest/'vision42_error.json',details)
    if cfg['host_plan']:
        from sampling51 import run
        result=run(export,one,rows,details,dest,which,clock,sel,cfg['limit'],job.cancelled)
        result.update(shot_source=info['cut_verification_abc'])
        info['vision42']['host_status']='verified51' if result.get('safe_samples') else 'withheld'
        if details['status']=='error':
            result.update(status='error',code='UNTRUSTED_HOST_DATA',source_plan_eligible=False)
        require(not result.get('submission_eligible'),'CANNOT_SUBMIT')
        write_json(dest/'business.json',result)
        info['business']={k:result.get(k) for k in ('status','code','blockers','source_plan_eligible','submission_eligible','sample_receipt','safe_samples','sampling_status','sampling_scope','sample_issues','affected')}
        info['business'].update(file='business.json',sha256=sha(dest/'business.json'),limit=cfg['limit'])
    check_cancel(job.cancelled,'r42')
def identity(one,rows,frames):
    h=hashlib.sha256()
    for row,(i,im) in zip(rows,frames,strict=True):
        require(row['source_frame']==i and not im.flags.writeable,'CANDIDATE_RASTER')
        h.update(f'{i}:{im.shape}:{im.dtype}:'.encode('ascii'))
        h.update(memoryview(im).cast('B'))
    return dict(result_digest=digest(one),index_digest=digest(rows),pixel_digest=h.hexdigest())
