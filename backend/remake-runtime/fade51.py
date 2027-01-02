"""Combine two independently verified fade limbs using existing 01 and A42 checks."""
from fractions import Fraction as Q
from engine.common.serialization import digest
from engine.common.errors import check_cancel
from engine.detection.gradual import dark_hold_frame,protected_cut,_plateau_side,MAX_RADIUS
from engine.detection.features import describe,difference
from timing51 import ms,need
def scan(one,rows,pairs,job,prop):
    from main42 import identity
    from vision42.pins import modules,runtime
    if one['cuts']!=prop['cuts']:return []
    lo=one['selection']['start_frame'];hi=one['selection']['end_frame']
    # Avoid a second reconciliation pass on clips without an extreme dark interval.
    import cv2
    if not any(dark_hold_frame(describe(rows[k-lo]['source_ms'],img)) for k,img in pairs('black support preflight')
               if cv2.mean(cv2.cvtColor(img,cv2.COLOR_BGR2GRAY))[0]<24):
        return []
    candidates=[]
    # A42 evaluates both sides independently on the original clock, with no hints.
    # No new cut is considered from a black pixel or a single dip alone.
    if any('two_sided_fade' in q['reasons'] or 'two_sided_plateau' in q['reasons'] for q in prop['boundaries']):
        for q in prop['boundaries']:
            if not set(q['reasons'])&{'two_sided_fade','two_sided_plateau'}:continue
            item=q['evidence'];first,end=item['plateau']
            candidates.append((first,end,dict(kind='retained_01',event=q)))
    # Skip the extra window pass when the only evidence is a previously resolved gradual.
    if not candidates or len(prop['hard_cuts'])>1:
        pin=identity(one,rows,pairs('A42 two-sided transition binding'))
        with modules(runtime(False)) as mod:
            result=mod['plan02'].reconcile(one,iter(rows),pairs('A42 black hold corroboration'),binding=pin,
                core_size=96,overlap=48,discover=True,cancel=job.cancelled)
        a=result['report'];u=result['audit']
        need(a['source_id']==one['sha256'] and a['break_frames']==one['cuts'] and
             u['source_binding']==pin and u['report_digest']==digest(a) and not u['projection_conflicts'],'TRANSITION_SOURCE')
        obs=sorted(a['transitions']+a['discovery_candidates'],key=lambda e:e['start_frame'])
        for before,after in zip(obs,obs[1:]):
            if (before['type'],after['type'])!=('fade_out','fade_in'):continue
            if not all(e['evidence'].get('via')=='black' and e['evidence'].get('stable_flanks') and
                e['evidence'].get('monotone') and e['evidence'].get('rising') for e in (before,after)):continue
            first=before['evidence']['new_anchor']
            end=after['evidence']['old_anchor']+1
            if first<end:
                candidates.append((first,end,dict(kind='paired_a42',evidence=[before,after],receipt=digest(result))))
    if not candidates:return []
    def at(i):return ms(one,rows[i-lo]['effective_pts'])
    candidates=sorted(candidates,key=lambda v:v[0])
    # The same lower bound on dark support as in frozen 01 preserves a long hold.
    candidates=[q for q in candidates if lo<q[0]<q[1]<hi and at(q[1]-1)-at(q[0])<500]
    if not candidates:return []
    output=[];seen=set()
    from collections import deque
    previous=deque(maxlen=MAX_RADIUS);active=[];j=0
    for i,image in pairs('verify 01 plateau flanks'):
        check_cancel(job.cancelled,'fade51')
        while j<len(candidates) and i==candidates[j][0]:
            l,r,desc=candidates[j];j+=1
            active.append((l,r,desc,dict(previous)))
        if active or (j<len(candidates) and i>=candidates[j][0]-MAX_RADIUS):
            pic=describe(float(at(i)),image)
            previous.append((i,pic))
            for l,r,desc,pics in list(active):
                pics[i]=pic
                if i<min(hi-1,r-1+MAX_RADIUS):continue
                active.pop(0)
                if (l,r) in seen or not all(dark_hold_frame(pics[k]) for k in range(l,r)):continue
                left=_plateau_side(pics,l,-1);right=_plateau_side(pics,r-1,1)
                if not left or not right:continue
                a0,a1=left[0],right[0]
                diff=difference(pics[a0],pics[a1])
                if diff.energy<.35 or diff.area<.38 or diff.correlation>.78:continue
                events=[e for e in prop['boundaries'] if a0<e['frame']<=a1]
                if any(protected_cut(e)for e in events):continue
                if desc['kind']=='retained_01':
                    if len(events)!=1 or events[0]!=desc['event']:continue
                    cut=events[0]['frame']
                else:
                    if any(e['frame'] not in (l,r) or e['type']!='hard' or e['reasons']!=['abrupt_change'] for e in events):continue
                    if any(e['evidence'].get('isolated_step') for e in desc['evidence']):continue
                    cut=min(range(l,r),key=lambda k:(abs(2*at(k)-at(l)-at(r-1)),k))
                seen.add((l,r))
                output.append(dict(**desc,hold=[l,r],interval=[a0+1,a1],frame=cut,prior=[x['frame'] for x in events],
                    fit=[left[1],right[1]],pts=rows[cut-lo]['pts'],time_base=one['timeline']['time_base'],review=True))
    return output
def apply(one,rows,proposal,decisions):
    events=list(proposal['boundaries']);lo=one['selection']['start_frame'];hi=one['selection']['end_frame']
    for d in decisions:
        if d['kind']=='retained_01':continue
        i=d['frame'];q=rows[i-lo];l,r=d['hold'];a,b=d['interval']
        need(lo<a<=l<=i<r<=b<hi and q['pts']==d['pts'] and d['time_base']==q['time_base'] and
              [x['frame']for x in events if a<=x['frame']<=b]==d['prior'] and all(j in (l,r)for j in d['prior']),'INVALID_FADE')
        events=[e for e in events if e['frame']not in d['prior']]
        events.append(dict(frame=i,type='gradual',reasons=['paired_black_fade'],score=None,
            evidence=dict(start_frame=a,end_frame=b,plateau=[l,r],parent_review=digest(d)),**{k:q[k]for k in
                ('source_frame','pts','effective_pts','time_base','timestamp_source','clip_frame','source_ms','clip_ms')}))
        events.sort(key=lambda v:v['frame'])
    cuts=[e['frame']for e in events]
    return dict(proposal,cuts=cuts,boundaries=events,hard_cuts=[e['frame']for e in events if e['type']=='hard'],
         shot_ranges=[[a,b]for a,b in zip([lo]+cuts,cuts+[hi])])

