"""Offline plan projection. The A42 document is kept intact and never signed again as A42."""
from fractions import Fraction as Q
from pathlib import Path
from copy import deepcopy
from engine.common.serialization import digest,file_digest,write_json
from engine.common.errors import check_cancel
from guard import load
from timing51 import adjust,anchors,right,need

class Unsafe(ValueError):
    def __init__(self,code,ranges):
        self.ranges=ranges
        super().__init__(code)
def spans(one):
    return [[s['start_frame'],s['end_frame']] for s in one['shots']]
def verify_parent(one,refs,details,root,folder,clock,sel):
    proof=details['expected']
    raw=load(folder/'clock.json');z=load(folder/'A42.json');rep=z['report']
    need(details['host_status']=='measured' and details['02']['receipt']==proof['reconciliation_digest']==digest(z)
       and file_digest(folder/'A42.json')==details['02']['sha256'] and rep['source_id']==one['sha256']
       and rep['stream_index']==one['media']['stream_index'] and rep['time_base']==one['timeline']['time_base']
       and rep['break_frames']==one['cuts'] and proof['result_digest']==rep['result_digest']==digest(one)
       and proof['pixel_digest']==rep['pixel_digest'] and proof['index_digest']==rep['index_digest']==digest(refs),'UNTRUSTED_SOURCE')
    need(digest(raw['clock'])==proof['clock_digest']==raw['clock_digest'] and raw['index_sha256']==proof['index_sha256']
       ==file_digest(clock.index.path) and digest(raw['full_pts'])==raw['full_pts_digest']==proof['full_pts_digest']
       and len(clock.index)==len(raw['full_pts']) and sel.to_dict()==one['selection'] and
       all(x.pts is not None and int(t)==x.pts for x,t in zip(clock.index,raw['full_pts'],strict=True)),'UNTRUSTED_CLOCK')
    if 'order_digest'in proof:
        need(digest(raw['clock']['order_proof'])==proof['order_digest'],'ORDER_CHANGED')
    path=root/'01';cap=load(path/'capture.json')
    edge=right(one,path,cap)
    need(Q(edge['end_ms'])==sel.end_us/1000,'END_CLOCK_CONFLICT')
    extra=set()
    if 'cut_producer' in one:
        doc=load(root/'segmentation43.json')
        need(digest(doc)==one['segmentation_digest'] and doc['binding']['endpoint']==edge,'BAD_SHOT_SOURCE')
        extra.update(doc['excluded_slots'])
    for l,r in rep['exclude_frames']:extra.update(range(l,r))
    extra.update(r['source_frame'] for r in rep['edge_risks'])
    for e in rep['rejected_candidates']:
        if e['evidence'].get('rejection')=='same_scene_flash':extra.update(range(e['start_frame'],e['end_frame_exclusive']))
    return dict(blocked=extra,edge=edge,scope=digest(proof),source=details['proof_digest'],
        original_plan=digest(details['plan']),transition_digest=digest(rep),index=digest(refs),result=digest(one))
def rebuild(one,refs,original,e,context,cancel=None):
    need(context['original_plan']==digest(original)==e['plan_digest'] and context['result']==digest(one)
         and context['index']==digest(refs) and digest(e['receipt'])==context['scope'] and
         e['transition_digest']==context['transition_digest'],'PLAN_SOURCE_CHANGED')
    shift=e['presentation_offset_ms'];lo=one['selection']['start_frame']
    times=adjust(one,refs,context['edge']);bad=context['blocked']
    plan=deepcopy(original);pieces=[];empty=[];changes=[]
    # Duration belongs to the video selection; an audio tail or a rounded container is not a frame.
    plan['durationMs']=round(times[one['selection']['end_frame']])-shift
    for n,(shot,row) in enumerate(zip(one['shots'],plan['shots'],strict=True)):
        check_cancel(cancel,'select51')
        l,r=shot['start_frame'],shot['end_frame']
        row.update(startMs=round(times[l])-shift if n else 0,endMs=round(times[r])-shift)
        if row['endMs']<=row['startMs']:raise Unsafe('UNREPRESENTABLE_SHOT_MS',[[l,r]])
        valid=[k for k in range(l,r) if k not in bad]
        if not valid:empty.append([l,r]);continue
        roles=anchors(l,r,times,times[r],bad)
        initial=[i for i,_ in row['frames']]
        used=set(roles);others=[]
        # Preserve existing opportunities only. Cap by the original budget as well as exact duration.
        cap=max(0,min(len(initial)-3,(row['endMs']-row['startMs']-1)//5000,
                          int((times[r]-times[l]-Q(1,1000000))//5000)))
        for k in initial[3:]:
            if len(others)>=cap:break
            if k not in used and k not in bad and abs(times[k]-times[roles[1]])>1000:
                used.add(k);others.append(k)
        samples=[];slots=[]
        for i in roles+sorted(others):
            t=round(times[i]);q=refs[i-lo]
            if not (row['startMs']<=t-shift<row['endMs']):
                raise Unsafe('UNREPRESENTABLE_SHOT_MS',[[l,r]])
            need(l<=i<r and i not in bad and q['source_frame']==i and q['pts'] is not None and
                int(q['pts'])==int(q['effective_pts']),'DIRTY_OR_STALE_SLOT')
            samples.append(dict(source_frame=i,pts=q['pts'],effective_pts=q['effective_pts'],time_base=q['time_base'],
                  source_ms=t,clip_ms=t-shift,exact_ms=str(times[i])))
            slots.append([i,t-shift])
        row['frames']=slots
        if initial!=[i for i,t in slots]:
            changes.append(dict(shot=n+1,span=[l,r],before=initial,after=[i for i,t in slots],dirty=sorted(bad.intersection(initial))))
        pieces.append(dict(shot_id=shot['shot_id'],source_range=[l,r],end_ms_exact=str(times[r]),samples=samples,
                representative=shot.get('representative') if shot.get('representative') in valid else roles[1],
                representative_fallback=shot.get('representative') not in valid))
    if empty:raise Unsafe('NO_CLEAN_SAMPLE',empty)
    receipt=dict(schema_version='wsyh.sample.51',algorithm='5.1',implementation=file_digest(Path(__file__)),
        source_id=one['sha256'],stream_index=one['media']['stream_index'],time_base=one['timeline']['time_base'],
        selection=one['selection'],parent={k:v for k,v in context.items() if k!='blocked'},blocked=sorted(bad),
        changes=changes,shots=pieces,plan_digest=digest(plan),source_evidence=digest(e),approval=False)
    return plan,receipt
def run(export,one,refs,details,root,folder,clock,sel,limit,cancel):
    def reject(code,affected):
        return dict(status='review' if code in ('NO_CLEAN_SAMPLE','UNREPRESENTABLE_SHOT_MS') else 'error',code=code,
            plan=None,remakeFrames=None,RemakeMediaAnalysis=None,VideoQualityInput=None,
            submission_eligible=False,source_plan_eligible=False,safe_samples=False,affected=affected,blockers=[code])
    try:
        context=verify_parent(one,refs,details,root,folder,clock,sel)
        d=export(one,refs,details,limit=limit,cancel=cancel,resample=context)
        if d.get('status')=='error':return reject(d['code'],spans(one))
        ticket=d['sampling51']
        need(ticket['plan_digest']==digest(d['plan']) and
             not set(d['remakeFrames']['decoder_indices']).intersection(context['blocked']),'UNSAFE_PLAN')
        write_json(root/'sampling51.json',ticket)
        d['safe_samples']=True
        d['sampling_status']='review' if d['code']=='A42_REVIEW' else 'measured'
        d['sampling_scope']='selection' if d['code']=='SELECTION_ONLY' else 'full'
        d['sample_issues']=details['evidence'].get('review_intervals',[])
        d['sample_receipt']=file_digest(root/'sampling51.json')
        d['review_required']=not d['source_plan_eligible']
        d['resource_binding_required']=True
        return d
    except Unsafe as e:return reject(str(e),e.ranges)
    except (KeyError,IndexError,TypeError,ValueError,ArithmeticError,OSError) as e:
        if isinstance(e,InterruptedError):raise
        return reject(str(e)[:96] if isinstance(e,ValueError) else 'UNTRUSTED_HOST_DATA',spans(one))

