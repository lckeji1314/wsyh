"""Separate immutable media-clock and derived shot producers. All ranges are display slots."""
from guard import BASE,BR,FROZEN,sha,load,save
from engine.common.serialization import digest,file_digest,write_json
from engine.common.errors import check_cancel
from fractions import Fraction
from pathlib import Path
from copy import deepcopy
import sys,shutil
V='01.41.0-rc4'
PORTABLE='3e33d470b86d3e104f16b09d7c4cb104d2c39a6f84c72e68f9cdcf5e96f9cd5c'
READY='768ba0ad28d2ab74f196caf347de8652f82a10cc22850f5f0335f31f17c269c3'
def need(v,s):
    if not v:raise ValueError('R43_'+s)
def binding(one,rows,proposal,cap,receipt):
    b=proposal['binding'];m=one['media'];sel=one['selection'];lo=sel['start_frame'];hi=sel['end_frame']
    need(one['versions']['implementation']==FROZEN and b['parent']==FROZEN and b['versions']==one['versions'] and
         proposal['version']==b['version']==V and b['implementation']==PORTABLE and b['model'] is None and
         b['mode']==proposal['mode']=='visual' and proposal['status']=='ok' and not proposal['diagnostics']['fallback'],'VERSION')
    need(one['sha256']==b['source_id']==m['source_id']==cap['identity']['source'] and b['stream_index']==m['stream_index']
         and b['selection']==sel and b['time_base']==m['time_base'] and b['display_size_wh']==[m['width'],m['height']]
         and b['analysis_size_wh']==list(cap['shape'][1::-1]) and b['frames']==hi-lo==len(rows),'SOURCE')
    need(b['inputs']==dict(cap['hashes'],**{'capture.json':receipt}) and b['pixel_sha256']==cap['hashes']['shared.bgr']
         and b['result_digest']==digest(one) and b['index_digest']==digest(rows) and proposal['cache_key']==digest(b),'CLOCK')
    events=proposal['boundaries'];cuts=proposal['cuts']
    need(sorted(set(cuts))==cuts==[e['frame'] for e in events] and proposal['hard_cuts']==[e['frame'] for e in events if e['type']=='hard']
      and proposal['shot_ranges']==[[l,r]for l,r in zip([lo]+cuts,cuts+[hi])],'ORDER')
    for e in events:
        i=e['frame']
        need(type(i) is int and lo<i<hi and e['type'] in ('hard','gradual','unknown') and
             all(e[k]==rows[i-lo][k] for k in ('source_frame','pts','effective_pts','time_base','timestamp_source','clip_frame')),'EVENT_CLOCK')
    return dict(version=V,implementation=PORTABLE,ready_manifest=READY,selection=sel,stream_index=m['stream_index'],
        source_id=m['source_id'],time_base=m['time_base'],parent_result=digest(one),parent_capture=receipt,ordered_index=digest(rows),
        pixels=b['ordered_bgr_sha256'],proposal=digest(proposal),events=digest(events),mode='visual',adapter=sha(Path(__file__)))
def check_edits(one,rows,proposal,pairs,job):
    old=set(one['cuts']);new=set(proposal['cuts']);removed=old-new;added=new-old
    prior={x['frame']:x['type']for x in one['boundaries']}
    need(all(q['type']==prior[q['frame']] for q in proposal['boundaries'] if q['frame'] in old),'RECLASSIFICATION_REVIEW')
    d=proposal['diagnostics']
    need(not d['review'] or not (removed or added),'REVIEW_PENDING')
    proof=[];bad=set()
    if removed:
        from wsyh_m01_r41.geometry import review_pair
        decisions={r['frame']:r for r in d['removed']}
        need(set(decisions)==removed,'DELETE_SET')
        last=None
        for i,im in pairs('verify translated boundaries against signed source'):
            check_cancel(job.cancelled,'recheck_cut')
            if i in removed:
                z=decisions[i];e=review_pair(last,im)
                need(z['reason']=='background_translation' and e and digest(e)==digest(z['measurement']),'DELETE_NOT_CORROBORATED')
                proof.append(dict(frame=i,operation='merge',witness=e))
            last=im.copy() if i+1 in removed else None
    if added:
        # Independent A discovery on the real unmodified parent. Do not seed it with candidate hints.
        from vision42.pins import modules,runtime
        from main42 import identity
        b=identity(one,rows,pairs('independent transition binding'))
        with modules(runtime(False)) as api:
            res=api['plan02'].reconcile(one,iter(rows),pairs('independent transition observation'),binding=b,
                           core_size=96,overlap=48,discover=True,cancel=job.cancelled)
        found=res['report']['discovery_candidates']
        for e in proposal['boundaries']:
            i=e['frame']
            if i not in added:continue
            support=[f for f in found if f['start_frame']<=i<f['end_frame_exclusive'] and f.get('type')=='wipe']
            need(e['type']=='gradual' and len(support)==1 and 'persistent_full_field_replacement' in e.get('reasons',[]),'ADDITION_UNCORROBORATED')
            f=support[0]; start=min(f['start_frame'],e['evidence']['start_frame'])
            end=max(f['end_frame_exclusive'],e['evidence']['end_frame'])
            bad.update(range(start,end))
            proof.append(dict(frame=i,operation='gradual_partition',witness=f,exclude=[start,end],parent_probe=digest(res)))
    need({e['frame'] for e in proof}==added|removed,'UNVERIFIED_BOUNDARY')
    return proof,bad
def issue(one,rows,prop,key,proof,bad):
    from timing51 import adjust,anchors
    from fade51 import apply
    prop=apply(one,rows,prop,key['fades'])
    times=adjust(one,rows,key['endpoint'])
    originals={(q['start_frame'],q['end_frame']):q for q in one['shots']}
    scope=digest(dict(binding=key,decisions=proof,blocked=sorted(bad)))
    lo=one['selection']['start_frame']
    def timeat(i):return rows[i-lo]['source_ms'] if i-lo<len(rows) else one['selection']['end_ms']
    shots=[]
    for j,(l,r) in enumerate(prop['shot_ranges'],1):
        f,m,t=anchors(l,r,times,times[r],bad)
        original=originals.get((l,r),{})
        rep=original.get('representative')
        same=type(rep) is int and l<=rep<r and rep not in bad
        if not same:rep=m
        shots.append(dict(index=j,shot_id=f'{one["sha256"][:16]}-{one["media"]["stream_index"]}-{l}-{r}',
            start_frame=l,end_frame=r,start_ms=timeat(l),end_ms=timeat(r),clip_start_ms=round(timeat(l)-timeat(lo),6),
            clip_end_ms=round(timeat(r)-timeat(lo),6),confidence=None,confidence_basis='review_only',
            first=f,middle=m,last=t,representative=rep,samples=[],quality=deepcopy(original['quality']) if same and 'quality' in original else {'status':'unscored_clean_anchor'},representative_basis='parent_quality' if same else 'clean_time_anchor'))
    versions=dict(engine='wsyh.integration',algorithm='01.visual.5.1',implementation=key['revision'],visual_parent=V,visual_sha256=PORTABLE)
    native=dict(schema_version='wsyh.shots.51',versions=versions,
        clock_versions=one['versions'],binding=key,namespace=scope,decisions=proof,excluded_slots=sorted(bad),shots=shots,
        cuts=prop['cuts'],hard_cuts=prop['hard_cuts'],boundaries=prop['boundaries'],approval=False)
    # Legacy consumers have a media-clock header named versions. Its scope is deliberately
    # restricted to the authenticated parent clock. Shot authorship is distinct in every projection.
    view={k:deepcopy(one[k]) for k in ('status','sha256','media','timeline','selection','mapping','frame_exact','warnings',
          'settings','decode_route','frame_index','versions')}
    view['versions'].update(scope='media_clock_only',shot_producer=native['versions'],segmentation_digest=digest(native))
    view.update(schema_version='wsyh.clock_projection.43',versions_scope='media_clock_only',
        cut_producer=native['versions'],segmentation_digest=digest(native),namespace=scope,approval=False,
        shots=shots,cuts=native['cuts'],hard_cuts=native['hard_cuts'],boundaries=native['boundaries'],
        opening=dict(status='undetermined'),images={},confidence_type='unscored')
    return native,view
def revision():
    return digest({n:sha(Path(__file__).with_name(n))for n in ['cuts43.py','timing51.py','fade51.py']})
def project(dest,one,rows,pairs,audit,job):
    from candidate01 import consume
    from main42 import identity
    parent=dest/'clock';src=parent/'01';out=dest/'01'
    cap=load(src/'capture.json');stamp=sha(src/'capture.json')
    source=digest(one)
    name='frozen';active=one
    try:
        installed=load(BR/'m01/r41/exchange_v41/manifest.json')
        need(installed['derived_from']['exchange_v41_sha256']==READY and installed['version']==V and installed['status']=='ready','UNPUBLISHED')
        info=consume(parent,one,rows,job.cancelled)
        need(info.get('file'),'NO_CAPTURE')
        prop=load(parent/info['file'])
        key=binding(one,rows,prop,cap,stamp)
        need(identity(one,rows,pairs('verify candidate clock and raster'))['pixel_digest']==key['pixels'],'WRONG_PIXELS')
        proof,bad=check_edits(one,rows,prop,pairs,job)
        from timing51 import right
        from fade51 import scan
        key.update(endpoint=right(one,src,cap),revision=revision())
        key['fades']=scan(one,rows,pairs,job,prop)
        for d in key['fades']:bad.update(range(*d['interval']))
        native,view=issue(one,rows,prop,key,proof,bad)
        rec=dict(applied=True,status='review',reason=None,namespace=native['namespace'],version=native['versions']['algorithm'],clock=FROZEN,
             producer=key['revision'],visual_producer=PORTABLE,visual_version=V,parent_result=source,candidate_digest=digest(prop),segmentation=digest(native),
             projection=digest(view),removed=sorted(set(one['cuts'])-set(native['cuts'])),added=sorted(set(native['cuts'])-set(one['cuts'])),anchors_recomputed=True,cache_hit=False)
        active=view;name='derived'
    except (ValueError,KeyError,TypeError,IndexError,ArithmeticError) as e:
        check_cancel(job.cancelled,'candidate')
        rec=dict(applied=False,version='01.15',clock=FROZEN,status='fallback',reason=str(e)[:180],parent_result=source,cache_hit=False)
    rec['cache_identity']=digest([name,source,rec])
    # The side and clock namespace are never reused across a change, including on resume.
    lock=dest/'cut43.json'
    if lock.exists():need(load(lock)==rec,'STALE_SEGMENTATION')
    else:write_json(lock,rec)
    if rec['applied']:
        target=dest/'segmentation43.json'
        if target.exists():need(load(target)==native,'STALE_OUTPUT')
        else:write_json(target,native)
    out.mkdir(exist_ok=True)
    for k,h in cap['hashes'].items():
        if k=='result.json' and rec['applied']:continue
        p=out/k
        if not p.exists():
            with (src/k).open('rb') as a,p.open('xb') as b:
                while buf:=a.read(1048576):
                    check_cancel(job.cancelled,'project');b.write(buf)
        need(file_digest(p,job.cancelled)==h,'STALE_STAGE')
    if rec['applied']:
        write_json(out/'result.json',active)
        cap.update(schema_version='wsyh.clock_capture.43',cut_producer=native['versions'],parent_capture=stamp,cut_receipt=digest(rec))
        cap['identity']['shot_namespace']=rec['namespace']
        cap['hashes']['result.json']=sha(out/'result.json')
    write_json(out/'capture.json',cap)
    audit.update(clock_result=audit['result'],result=cap['hashes']['result.json'])
    if rec['applied']:verify(dest,active,rows)
    return active,rec
def verify(dest,one,rows):
    if one.get('schema_version')!='wsyh.clock_projection.43':
        need('cut_producer' not in one and not (dest/'segmentation43.json').exists(),'MISSING_DERIVATION')
        return None
    src=dest/'clock/01'
    original=load(src/'result.json');prop=load(dest/'clock/candidate01.json')
    cap=load(src/'capture.json');native=load(dest/'segmentation43.json');rec=load(dest/'cut43.json')
    key=binding(original,rows,prop,cap,sha(src/'capture.json'))
    from timing51 import right
    key.update(endpoint=right(original,src,cap),revision=revision(),fades=native['binding']['fades'])
    need(key==native['binding'] and cap['hashes']['result.json']==sha(src/'result.json') and cap['hashes']['frame_index.jsonl']==sha(dest/'01/frame_index.jsonl'),'PARENT_CHANGED')
    need(sha(src/'frames.bin')==cap['hashes']['frames.bin']==sha(dest/'01/frames.bin') and
         sha(src/'frame_index.jsonl')==cap['hashes']['frame_index.jsonl'],'BAD_CLOCK')
    need({q['frame'] for q in native['decisions']}==set(original['cuts'])^set(prop['cuts']),'BOUNDARIES_CHANGED')
    expected,projection=issue(original,rows,prop,key,native['decisions'],set(native['excluded_slots']))
    need(expected==native and projection==one and digest(native)==rec['segmentation'] and digest(one)==rec['projection']
         and digest(rec)==load(dest/'01/capture.json')['cut_receipt'] and rec['applied'],'DERIVATION_CHANGED')
    return dict(version=native['versions']['algorithm'],namespace=rec['namespace'],projection=rec['projection'],segmentation=rec['segmentation'],parent=rec['parent_result'])

