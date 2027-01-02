"""Source checks for immutable 01 records and a single forward BGR reader."""
from __future__ import annotations

from fractions import Fraction
from hashlib import sha256
from math import isfinite
from pathlib import Path
import json
import re

from .identity import ENGINE, fingerprint, sha

_TICK = re.compile(r'-?(0|[1-9][0-9]{0,39})')
_HASH = re.compile(r'[0-9a-f]{64}')


def check(ok, reason):
    if not ok:
        raise ValueError(reason)


def guard(cancel):
    if cancel is not None and cancel():
        raise InterruptedError("M01_CANCELLED")


def integer(v):
    if type(v) is int:
        return v
    if isinstance(v, str) and _TICK.fullmatch(v):
        return int(v)
    raise ValueError('M01_BAD_TICK')


def finite(v):
    return type(v) in (float,int) and isfinite(v)


def validate(one, refs, cancel=None):
    guard(cancel)
    check(one['status']=='ok' and one.get('frame_exact') is True, "M01_INCOMPLETE_PARENT")
    versions = one['versions']
    check((versions['engine'], versions['algorithm'], versions['implementation']) ==
          ('0.1.3','01.15',ENGINE),'M01_PARENT_ID')
    check(isinstance(one['sha256'],str) and _HASH.fullmatch(one['sha256']), 'M01_SOURCE_ID')
    meta, selection = one['media'], one['selection']
    check(type(meta["stream_index"]) is int and meta["stream_index"]>=0, "M01_VIDEO_STREAM")
    for key in ("width","height"):
        check(type(meta[key]) is int and meta[key]>0, "M01_DIMENSIONS")
    if meta.get("source_id") is not None:
        check(meta["source_id"] == one["sha256"], "M01_PARENT_SOURCE")
    a,b = selection['start_frame'], selection['end_frame']
    timeline = one['timeline']
    check(type(a) is type(b) is int and 0<=a<b<=timeline['frames'] and b-a==len(refs)
          and one['stats']['frames']==len(refs), "M01_INTERVAL")
    check(one['settings']['mode']=='d2' and type(one['settings']['long_edge']) is int
          and 64<=one['settings']['long_edge']<=768, "M01_PARENT_MODE")
    tb = timeline['time_base']
    check(isinstance(tb,str) and re.fullmatch(r'[1-9][0-9]*/[1-9][0-9]*',tb)
          and meta['time_base']==tb, 'M01_TIME_BASE')
    scale = Fraction(tb)*1000
    origin = Fraction(integer(timeline['origin_us']),1000)
    check(integer(meta.get("container_start_us") or 0)==int(origin*1000), "M01_ORIGIN")
    check(all(finite(selection[k]) for k in ("start_ms","end_ms","duration_ms"))
          and selection["end_ms"]>=selection["start_ms"] and selection["duration_ms"]>=0
          and abs(selection["end_ms"]-selection["start_ms"]-selection["duration_ms"])<=.000002,
          "M01_SELECTION_CLOCK")
    # A sub-microsecond residual is possible at either end. A frame
    # selection can start or end inside a group of equal PTS. Its final
    # display slot may therefore have zero duration.
    check(selection['start_ms'] <= refs[0]['source_ms'] + .000002
          and refs[-1]['source_ms'] <= selection['end_ms'] + .000002
          and float(integer(timeline['end_tick'])*scale-origin)+.000002 >= selection['end_ms'],
          'M01_SELECTION_OUTSIDE_CLOCK')
    previous = None
    repeated = 0
    for j,r in enumerate(refs):
        if not j%128:
            guard(cancel)
        check(type(r['source_frame']) is int and r['source_frame']==a+j
              and type(r['clip_frame']) is int and r['clip_frame']==j, "M01_SLOT_ORDER")
        check(r['time_base']==tb and r.get('stream_index',meta["stream_index"])==meta["stream_index"],
              'M01_CLOCK_CHANGED')
        tick = integer(r['effective_pts'])
        if r["pts"] is None:
            if r.get('best_effort') is not None:
                check(r['timestamp_source']=='best_effort' and integer(r['best_effort'])==tick,
                      'M01_ESTIMATED_PTS')
            else:
                check(r['timestamp_source']=='previous_duration','M01_ABSENT_PTS')
                if j:
                    duration=integer(refs[j-1]['duration_ticks'])
                    check(duration>0 and tick==previous+duration,'M01_ESTIMATED_PTS')
        else:
            check(integer(r['pts'])==tick and r['timestamp_source']=='pts', "M01_PTS_CHANGED")
        check(previous is None or tick>=previous, "M01_NON_MONOTONIC")
        repeated += tick==previous
        previous=tick
        stamp = float(tick*scale-origin)
        check(finite(r['source_ms']) and finite(r['clip_ms']) and
              abs(round(stamp,6)-r['source_ms'])<=.0000011 and
              abs(r['source_ms']-selection['start_ms']-r['clip_ms'])<=.000002,
              "M01_FRAME_CLOCK")
    check(integer(refs[0]['effective_pts']) >= integer(timeline['first_pts'])
          and integer(refs[-1]['effective_pts']) < integer(timeline['end_tick'])
          and (a!=0 or integer(refs[0]['effective_pts'])==integer(timeline['first_pts'])),
          "M01_RANGE_CLOCK")
    cuts,hard,events = one['cuts'],one['hard_cuts'],one['boundaries']
    check(all(type(i) is int and a<i<b for i in cuts+hard)
          and cuts==sorted(set(cuts)) and cuts==[e['frame'] for e in events]
          and hard==[e['frame'] for e in events if e['type']=='hard'], "M01_EVENT_PARTITION")
    for e in events:
        i=e['frame']
        r=refs[i-a]
        check(type(i) is int and e['type'] in ('hard','gradual') and
              isinstance(e.get('evidence'),dict) and isinstance(e.get('reasons'),list)
              and finite(e['score']) and 0<=e['score']<=1 and
              e.get('pts')==r['pts'] and e.get('source_ms')==r['source_ms'] and
              e.get('clip_ms')==r['clip_ms'] and
              ('effective_pts' not in e or integer(e['effective_pts'])==integer(r['effective_pts'])),
              "M01_BOUNDARY_CLOCK")
    edges=[a,*cuts,b]
    check([(x['start_frame'],x['end_frame']) for x in one['shots']]==list(zip(edges,edges[1:])),
          "M01_SHOT_GAP")
    if a==0 and b==timeline['frames']:
        check(repeated==timeline.get('duplicate_pts',repeated),'M01_DUPLICATE_CLOCK')
    return a,b,scale,repeated


def load_unique(raw):
    def unique(pairs):
        item=dict(pairs)
        check(len(item)==len(pairs),"M01_DUPLICATE_KEY")
        return item
    def invalid(token):
        raise ValueError("M01_NONFINITE")
    return json.loads(raw, object_pairs_hook=unique, parse_constant=invalid)


def accepted_hashes(raw):
    result = {}
    aliases = {'result':'result.json','index':'frame_index.jsonl','raw_sha256':'shared.bgr',
               'result_sha256':'result.json','index_sha256':'frame_index.jsonl',
               'pixel_sha256':'shared.bgr','raw':'shared.bgr'}
    for k,v in (raw or {}).items():
        key = aliases.get(k,k)
        check(key in ('result.json','frame_index.jsonl','shared.bgr','capture.json','frames.bin'),
              "M01_HASH_KIND")
        check(key not in result and isinstance(v,str) and _HASH.fullmatch(v),"M01_INVALID_HASH")
        result[key]=v
    return result


def folder_source(folder,cancel):
    folder=Path(folder).absolute()
    check(folder.resolve(strict=True)==folder,'M01_CAPTURE_DIRECTORY')
    def file(k):
        p=folder/k
        check(p.resolve(strict=True)==p and p.is_file(),'M01_CAPTURE_FILE')
        return p
    cap=file('capture.json')
    cap_body=cap.read_bytes()
    digest=sha256(cap_body).hexdigest()
    marker=load_unique(cap_body)
    check(marker['identity']['engine']==ENGINE,'M01_CAPTURE_ENGINE')
    hashes=accepted_hashes(marker['hashes'])
    check(all(k in hashes for k in ('result.json','frame_index.jsonl','shared.bgr')),
          'M01_MISSING_PIXELS')
    result=file('result.json').read_bytes()
    check(sha256(result).hexdigest()==hashes['result.json'],'M01_RESULT_DIGEST')
    one=load_unique(result)
    check(marker['identity']['source']==one['sha256'] and
          all(marker['meta'][k]==one['media'][k] for k in ('stream_index','width','height','time_base')),
          'M01_CAPTURE_SOURCE')
    params=marker['identity']['settings']
    check(all(params.get(k, one['settings'][k])==one['settings'][k] for k in ('long_edge','decode')),
          "M01_CAPTURE_SETTINGS")
    for name in ('start_frame','end_frame','stream_index'):
        if params.get(name) is not None:
            check(params[name]==(one['media'] if name=='stream_index' else one['selection'])[name],
                  'M01_CAPTURE_SELECTION')
    for name in ('start_ms','end_ms'):
        if params.get(name) is not None:
            check(abs(float(Fraction(str(params[name])))-one['selection'][name])<.000002,
                  'M01_CAPTURE_SELECTION')
    index=file('frame_index.jsonl')
    hasher=sha256()
    refs=[]
    with index.open('rb') as f:
        for line in f:
            if not len(refs)%128:guard(cancel)
            hasher.update(line)
            refs.append(load_unique(line))
    check(hasher.hexdigest()==hashes['frame_index.jsonl'],'M01_INDEX_DIGEST')
    shape=marker['shape']
    check(isinstance(shape,list) and len(shape)==3 and shape[2]==3
          and all(type(i) is int and 0<i<=768 for i in shape),'M01_RASTER_SHAPE')
    path=file('shared.bgr')
    def stamp():
        st=path.stat()
        return st.st_dev,st.st_ino,st.st_size,st.st_mtime_ns,st.st_ctime_ns
    first_stamp=stamp()
    n=shape[0]*shape[1]*3
    check(path.stat().st_size==len(refs)*n, 'M01_TRUNCATED_PIXELS')
    if 'frames.bin' in hashes:
        check(sha(file('frames.bin'))==hashes['frames.bin'],'M01_BINARY_INDEX_DIGEST')
    hashes['capture.json']=digest
    def pixels():
        import numpy as np
        with path.open('rb') as f:
            for row in refs:
                guard(cancel)
                body=f.read(n)
                check(len(body)==n,'M01_MISSING_PIXELS')
                yield row['source_frame'],np.frombuffer(body,np.uint8).reshape(shape)
            check(not f.read(1),'M01_EXTRA_PIXELS')
        check(first_stamp==stamp() and sha(cap)==digest and sha(index)==hashes['frame_index.jsonl']
              and ('frames.bin' not in hashes or sha(file('frames.bin'))==hashes['frames.bin'])
              and sha(file('result.json'))==hashes['result.json'], 'M01_CHANGED_CAPTURE')
    return one,refs,pixels(),hashes
