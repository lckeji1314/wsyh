"""WSYH R4.1 optional 01 sidecar. Does not alter the source job, shots or cache."""
from __future__ import annotations

from copy import deepcopy
import hashlib
import json
from pathlib import Path
import sys

from .identity import ENGINE, LOADED, MODES, SCHEMA, VERSION, fingerprint, sources, verify_engine
from .contract import accepted_hashes, check, folder_source, guard, validate


def _wire(item):
    return (json.dumps(item, ensure_ascii=False, allow_nan=False, separators=(',',':'))+'\n').encode('utf8')


def _shape(one):
    meta=one['media']
    w,h=meta['width'],meta['height']
    size=max(w,h)
    edge=min(one['settings']['long_edge'],size,max(meta.get('raw_width',w),meta.get('raw_height',h)))
    return tuple(max(1,(v*edge+size//2)//size) for v in (h,w))+(3,)


def _records(one, refs, hashes):
    file_hashes=accepted_hashes(hashes)
    one_hash=hashlib.sha256(_wire(one)).hexdigest()
    clock=hashlib.sha256()
    for r in refs:
        clock.update(_wire(r))
    result={'result.json':one_hash,'frame_index.jsonl':clock.hexdigest()}
    check(all(k not in file_hashes or file_hashes[k]==v for k,v in result.items()),
          'M01_INPUT_DIGEST_MISMATCH')
    return file_hashes,result


def _read_track(one,refs,pixels,mode,runner,scale,cancel):
    import cv2
    import numpy as np
    from .decision import Scan
    scan=Scan(one,refs,scale,mode=='hybrid') if mode in ('visual','hybrid') else None
    shape=_shape(one)
    count=0
    reader=iter(pixels)
    content=hashlib.sha256()
    ordered=hashlib.sha256()
    for ref in refs:
        guard(cancel)
        item=next(reader,None)
        check(item is not None,'M01_MISSING_SLOT')
        frame,image=item
        check(type(frame) is int and frame==ref['source_frame'],'M01_PIXEL_ORDER')
        check(isinstance(image,np.ndarray) and image.dtype==np.uint8 and image.shape==shape
              and image.flags.c_contiguous and not image.flags.writeable, 'M01_PIXEL_LAYOUT')
        raw=memoryview(image).cast('B')
        content.update(raw)
        ordered.update(f'{frame}:{image.shape}:{image.dtype}:'.encode('ascii'))
        ordered.update(raw)
        if runner:runner.push(image)
        if scan:scan.add(frame,image)
        count+=1
    extra=object()
    check(next(reader,extra) is extra,'M01_EXTRA_SLOT')
    guard(cancel)
    return content.hexdigest(),ordered.hexdigest(),count,scan


def _model(weights, mode, fallback):
    check(weights is None and mode in ("baseline","visual"), "M01_MODE_NOT_PACKAGED")
    return mode,None,None


def analyze(one, refs, pixels, *, mode='visual', hashes=None, weights=None, fallback='error', cancel=None):
    """Measure a full, continuous 01 selection from one read-only forward BGR stream.

    Hashes refer to the frozen compact JSON files, including their final LF.
    No model fallback is attempted on a corrupt graph, partial inference, bad
    frame, clock mismatch or cancellation. Model omissions are explicit.
    """
    check(mode in MODES and fallback in ('error','visual','baseline'),'M01_CONFIGURATION')
    guard(cancel)
    verify_engine()
    code=sources()
    check(LOADED==code,'M01_RELOAD_REQUIRED')
    from .decision import hybrid,raw_peaks
    a,b,unit,repeats=validate(one,refs,cancel)
    supplied,encoded=_records(one,refs,hashes)
    active,runner,warning=_model(weights,mode,fallback)
    pixels_hash,ordered,count,scan=_read_track(one,refs,pixels,active,runner,unit,cancel)
    check(supplied.get('shared.bgr',pixels_hash)==pixels_hash, 'M01_PIXELS_DIGEST')
    check(count==b-a,'M01_TRUNCATED')
    draft=scan.finish() if scan else one['boundaries']
    evidence={}
    if runner:
        track=runner.finish()
        check(len(track)==count,'M01_MODEL_ROWS')
        evidence=dict(probabilities_sha256=hashlib.sha256(memoryview(track).cast('B')).hexdigest(),
                      rows=len(track),format='float32 little endian N x 3',
                      peaks=[{'frame':i+a,'cut':round(float(row[1]),7),'fade':round(float(row[2]),7)}
                             for i,row in enumerate(track) if i and (row[1]>=.7 or row[2]>=.8)])
        draft=hybrid(track,scan,draft) if active=='hybrid' else raw_peaks(track,a)
    guard(cancel)
    boundaries=deepcopy(draft)
    cuts=[]
    for event in boundaries:
        i=event['frame']
        check(type(i) is int and a<i<b and (not cuts or i>cuts[-1]), 'M01_INVALID_EVENT')
        ref=refs[i-a]
        event.update({key:ref[key] for key in ('source_frame','pts','effective_pts','time_base',
                       'timestamp_source','source_ms','clip_frame','clip_ms')})
        if runner:
            event['evidence']['lean']=[round(float(v),7) for v in track[i-a]]
        cuts.append(i)
    hard=[e['frame'] for e in boundaries if e['type']=='hard']
    sequence=[a,*cuts,b]
    spans=[[x,y] for x,y in zip(sequence,sequence[1:])]
    shape=_shape(one)
    versions=one['versions']
    import cv2, numpy as np
    runtime=dict(python=sys.version.split()[0],opencv=cv2.__version__,numpy=np.__version__)
    binding=dict(source_id=one['sha256'],stream_index=one['media']['stream_index'],
                 time_base=one['timeline']['time_base'],selection=deepcopy(one['selection']),
                 display_size_wh=[one['media']['width'],one['media']['height']],
                 analysis_size_wh=[shape[1],shape[0]],coordinates='upright analysis BGR24 pixel centers',
                 versions=deepcopy(versions),parent=ENGINE,inputs=supplied,encoded=encoded,
                 result_digest=fingerprint(one),index_digest=fingerprint(refs),
                 pixel_sha256=pixels_hash,ordered_bgr_sha256=ordered,frames=count,
                 first_pts=refs[0]['pts'],last_pts=refs[-1]['pts'],
                 version=VERSION,implementation=fingerprint(code),runtime=runtime,
                 fallback_context=warning,
                 model=runner.identity if runner else None,requested=mode,mode=active,fallback=fallback)
    diagnostics=scan.diagnostics() if scan else {}
    diagnostics.update(duplicate_pts=repeats,additional_decodes=0,track=evidence,
                       authority='01 input clock',fallback=warning)
    check(code==sources() and (supplied,encoded)==_records(one,refs,hashes), 'M01_CHANGED_DURING_RUN')
    guard(cancel)
    return dict(schema_version=SCHEMA,status='ok',version=VERSION,mode=active,
                binding=binding,cache_key=fingerprint(binding),selection=deepcopy(one['selection']),
                cuts=cuts,hard_cuts=hard,boundaries=boundaries,shot_ranges=spans,diagnostics=diagnostics,
                quality='review_required',acceptance_eligible=False)


def analyze_capture(folder, *, mode='visual', weights=None, fallback='error', cancel=None):
    """Read one signed, complete capture directory. Never decode the original file."""
    one,refs,pixels,hashes=folder_source(folder,cancel)
    try:
        return analyze(one,refs,pixels,mode=mode,hashes=hashes,weights=weights,fallback=fallback,cancel=cancel)
    finally:
        pixels.close()
