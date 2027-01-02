"""Independent visual proposals. Only cuts43 can issue a derived timeline after corroboration."""
from guard import *
from engine.common.serialization import digest,write_json
def consume(dest,one,rows,cancel):
    home=BR/'m01/r41'
    file=home/'exchange_v41/manifest.json'
    if not file.exists():return dict(status='unavailable',reason='NO_CANDIDATE_INSTALLED')
    def verify():
        md=load(file)
        if md['schema_version']!='wsyh.exchange.v41' or md['status']!='ready':
            raise ValueError('M01_UNPUBLISHED')
        for d,section in ((home,'sources'),(ROOT,'base_sources')):
            for k,h in md[section].items():
                p=d/k
                if p.resolve()!=p or not p.is_relative_to(d) or sha(p)!=h:raise ValueError('M01_CHANGED')
        return sha(file)
    stamp=verify()
    if not (dest/'01/shared.bgr').exists():return dict(status='unavailable',reason='NO_VERIFIED_RASTER')
    sys.path.insert(0,str(home))
    try:from wsyh_m01_r41 import analyze_capture
    finally:sys.path.pop(0)
    raw=analyze_capture(dest/'01',mode='visual',fallback='error',cancel=cancel)
    b=raw['binding']
    if verify()!=stamp or b['source_id']!=one['sha256'] or b['parent']!=FROZEN or b['mode']!='visual' or digest(rows)!=b['index_digest'] or digest(one)!=b['result_digest'] or digest(b)!=raw['cache_key']:
        raise ValueError('M01_BINDING')
    write_json(dest/'candidate01.json',raw)
    return dict(status='review',version=raw['version'],mode='visual',used_as_parent=False,file='candidate01.json',
        candidate_sha=b['implementation'],manifest=stamp,removed=sorted(set(one['cuts'])-set(raw['cuts'])),
        added=sorted(set(raw['cuts'])-set(one['cuts'])))
