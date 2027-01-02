"""Visual corroboration and independent Lean-led event construction."""
from __future__ import annotations

from bisect import bisect_left
from collections import Counter
from copy import deepcopy
import cv2
import numpy as np

from .geometry import eligible, flash, follows, ordinary, review_pair
from .geometry import Probe


def motion_fraction(x,y):
    return 1-cv2.mean(cv2.inRange(cv2.absdiff(x,y),(0,0,0),(8,8,8)))[0]/255


class Scan:
    """Retain at most four neighboring images, even for a large selection."""

    def __init__(self, one, refs, scale, neural):
        self.start=one["selection"]["start_frame"]
        self.last=one["selection"]["end_frame"]
        self.events=one["boundaries"]
        self.refs=refs
        self.unit=scale
        self.candidates={}
        self.requested=set()
        self.drops={}
        self.notes=[]
        self.dp=Counter()
        self.probe=Probe(self.start)
        self.paths={}
        cuts=one['cuts']
        for n,event in enumerate(self.events):
            t=event['frame']
            if not ordinary(event):
                continue
            if (n and t-cuts[n-1]<=5) or (n+1<len(cuts) and cuts[n+1]-t<=5):
                self.dp['close_edge_preserved']+=1
                continue
            ev=event['evidence']
            if eligible(event) or abs(ev.get('luma_shift',0))>=45:
                self.candidates[t]=event
                self.requested.update(range(t-2,t+2))
        self.pics={}
        self.neural=neural
        self.signal=np.zeros((len(refs),5),np.float32) if neural else None
        self.previous=None
        self.prev_native=None
        self.possible_motion={}
        self.native_events=set(cuts)

    def add(self,k,image):
        delta = int(self.refs[k-self.start]["effective_pts"]) - int(self.refs[0]["effective_pts"])
        self.probe.push(k, float(delta*self.unit), image)
        if self.neural:
            # Compact clarity and change statistics are used for support only.
            reduced=cv2.resize(image,(48,30),interpolation=cv2.INTER_AREA)
            lum=cv2.cvtColor(reduced,cv2.COLOR_BGR2GRAY)
            mean,stdev=cv2.meanStdDev(lum)
            self.signal[k-self.start,0:2]=mean[0,0],stdev[0,0]
            if self.previous is not None:
                diff=cv2.absdiff(reduced,self.previous)
                self.signal[k-self.start,2]=sum(cv2.mean(diff)[:3])/3
                self.signal[k-self.start,3]=motion_fraction(reduced,self.previous)
                self.signal[k-self.start,4]=1.-cv2.mean(cv2.inRange(diff,(0,0,0),(33,33,33)))[0]/255
            j=k-self.start
            if (j>=2 and k not in self.native_events and _hard_jump(self.signal,j)
                    and abs(self.signal[j,0]-self.signal[j-1,0])<15
                    and 0<self.elapsed(k-1,k)<=125):
                # A candidate may originate exclusively in the model. Its
                # probability is not available until right context arrives.
                # Retain only registration evidence, never the frame window.
                hint=review_pair(self.prev_native,image)
                if follows(hint):
                    self.possible_motion[k]=hint
            self.prev_native=image.copy()
            self.previous=reduced
        if k in self.requested:
            self.pics[k]=image.copy()
        if k-1 in self.candidates:
            self.inspect(k-1)
        self.pics.pop(k-3,None)

    def finish(self):
        if self.last-1 in self.candidates:
            self.inspect(self.last-1)
        self.pics.clear()
        self.prev_native=None
        updated=self.probe.supplement(self.events)
        self.dp['additional_proposals']=len(updated)-len(self.events)
        return [e for e in updated if e['frame'] not in self.drops]

    def elapsed(self,i,j):
        return float((int(self.refs[j-self.start]['effective_pts'])-
                      int(self.refs[i-self.start]['effective_pts']))*self.unit)

    def inspect(self,t):
        event=self.candidates[t]
        a,b=self.pics[t-1],self.pics[t]
        after=self.pics.get(t+1)
        before=self.pics.get(t-2)
        dt=self.elapsed(t-1,t)
        # A tied PTS says nothing about elapsed motion but the two slots
        # still carry separate spatial evidence. Never use time derivatives.
        if not 0<=dt<=125 or dt==0 and not eligible(event):
            self.dp['uncertain_time_preserved']+=1
            return
        proof=None
        reason=None
        if eligible(event):
            self.dp['grid_checks']+=1
            proof=review_pair(a,b)
            if dt==0 and (not proof or not proof.get('contour_confirmed')
                          or proof.get('grid',{}).get('restored_min',0)<.04):
                self.dp['uncertain_time_preserved']+=1
                return
            if ('distributed_replacement' in event['reasons']
                    and not (proof and proof.get('contour_confirmed') and proof.get('grid',{}).get('restored_min',0)>.033)):
                self.dp['intentional_change_preserved']+=1
                return
            if follows(proof):
                if proof.get('moving_patch'):
                    if (before is not None and after is not None and 0<self.elapsed(t-2,t-1)<=125
                            and 0<self.elapsed(t,t+1)<=125 and
                            min(motion_fraction(before,a),motion_fraction(b,after))>.002):
                        reason='foreground_relocation'
                else:
                    reason='background_translation'
        elif abs(event['evidence'].get('luma_shift',0))>=45:
            for i,pair in ((t,(a,b,after)),(t-1,(before,a,b))):
                if any(pic is None for pic in pair): continue
                if not 0<self.elapsed(i-1,i)<=125 or not 0<self.elapsed(i,i+1)<=125:continue
                self.dp['exposure_checks']+=1
                proof=flash(*pair)
                if proof:
                    reason='exposure_return'
                    break
        if reason:
            self.drops[t]=dict(frame=t,reason=reason,measurement=proof)
        elif proof:
            self.notes.append(dict(frame=t,reason='weak_motion_evidence',measurement=proof))

    def diagnostics(self):
        return dict(checks=dict(self.dp),removed=list(self.drops.values()),review=self.notes,
                    accepted_by={str(k):v for k,v in sorted(self.paths.items())})


def raw_peaks(track, start):
    """Per-frame Lean decisions. Never join neighboring cut slots."""
    output=[]
    n=len(track)
    i=1
    while i<n:
        if track[i,1]>=.70:
            output.append(dict(frame=i+start,type='hard',score=round(float(track[i,1]),7),
                      reasons=['lean_hard'],evidence={}))
            i+=1
            continue
        if track[i,2]>=.80:
            stop=i+1
            while stop<n and track[stop,2]>=.8:
                stop+=1
            t=(i+stop-1)//2
            output.append(dict(frame=t+start,type='gradual',score=round(float(track[t,2]),7),
                     reasons=['lean_fade'],evidence=dict(start_frame=i+start,end_frame=stop-1+start)))
            i=stop
            continue
        i+=1
    return output


def hybrid(track, scan, candidates):
    return merge(raw_peaks(track,scan.start),track,scan,candidates)


def _hard_jump(s,k):
    # Independent of the scalar confidence assigned by the old worker.
    return bool(s[k,2]>=14. and s[k,3]>=.28 and s[k,4]>=.16)


def _brief(s,k):
    # For one missing side of a one-frame shot require two real jumps,
    # a distinct visible middle and no near-uniform light excursion.
    if not 0<k<len(s)-1:return False
    return bool(s[k,1]>=6 and 24<s[k,0]<233 and
                _hard_jump(s,k) and _hard_jump(s,k+1) and
                min(s[k,2],s[k+1,2])>=.40*max(s[k,2],s[k+1,2]))


def _extra(e,scan,track,short):
    i=e['frame']
    k=i-scan.start
    v=e.get('evidence',{})
    tags=e.get('reasons',[])
    if i in short:return 'compensated_short'
    if 'distributed_texture_change' in tags:return 'texture_evidence'
    if e['type']=='gradual':
        if 'persistent_full_field_replacement' in tags:return 'spanning_change'
        a,b=v.get('start_frame',i),v.get('end_frame',i)
        if scan.start<=a<i<=b<scan.last and scan.elapsed(a,b)>0:
            return 'measured_gradual'
        return None
    if 'blank_bridge' in tags and 'uncertain_frames' in v:
        return 'blank_interval'
    if i in getattr(getattr(scan, 'probe', None), 'changes', ()):
        return 'confirmed_appearance_change'
    if not _hard_jump(scan.signal,k):
        return None
    where=track[max(0,k-1):k+2,1]
    if max(where)>=.23 and v.get('energy',0)>.25:
        return 'subthreshold_visual_agreement'
    # A silent model may miss short edits or very strong stylized changes.
    # Neither an absent baseline nor a high score alone establishes a cut.
    if (v.get('spatial_coverage',0)>=.60 and v.get('energy',0)>=.62
            and v.get('histogram_delta',0)>=.35 and scan.signal[k,4]>.48):
        return 'distributed_color_change'
    if ('spatial_rearrangement' in tags and v.get('changed_fraction',0)>.78
         and v.get('luma_correlation',1)<.33 and v.get('baseline',1)<.11
         and v.get('histogram_delta',1)<.10):
        return 'structural_discontinuity'
    return None


def merge(raw,track,scan,candidates):
    parent={e['frame']:e for e in candidates}
    ordered=sorted(parent)
    protected=set()
    for a,b in zip(ordered,ordered[1:]):
        if b-a<=5 and parent[a]['type']==parent[b]['type']=='hard':
            protected.update((a,b))
    accepted={}
    details=scan.paths
    s=scan.signal
    model_hard={e['frame'] for e in raw if e['type']=='hard'}
    for e in raw:
        i=e['frame']
        k=i-scan.start
        motion=getattr(scan,'possible_motion',{}).get(i)
        if (motion and e['type']=='hard' and i not in parent and 1<k<len(s)-1
                and i-1 not in model_hard and i+1 not in model_hard
                and i-1 not in parent and i+1 not in parent
                and 0<scan.elapsed(i,i+1)<=125 and 0<scan.elapsed(i-2,i-1)<=125
                and .002<min(s[k-1,3],s[k+1,3]) and max(s[k-1,3],s[k+1,3])<.45):
            scan.notes.append(dict(frame=i,reason='registered_motion_at_model_peak',measurement=motion))
            scan.dp['model_motion_veto']+=1
            continue
        if i in scan.drops:
            scan.notes.append(dict(frame=i,reason='corroborated_continuity'))
            continue
        old=parent.get(i)
        if old is not None:
            if e['type']==old['type']:
                details[i]='confirmed_model'
                winner=e
                if e['type']=='gradual':
                    winner=old
            elif i in protected or old['type']=='gradual' and not _hard_jump(s,k):
                winner=old
                details[i]='visual_type_protection'
            else:
                winner=e
                details[i]='model_type'
            entry=deepcopy(winner)
            entry['evidence']['agreed_type']=e['type']==old['type']
            entry['evidence']['visual_reasons']=old['reasons']
            accepted[i]=entry
            continue
        if e['type']=='gradual':
            a,b=e['evidence']['start_frame'],e['evidence']['end_frame']
            loc=bisect_left(ordered,a-1)
            if b<=a or scan.elapsed(a,b)<=0 or loc<len(ordered) and ordered[loc]<=b+1:
                scan.notes.append(dict(frame=i,reason='fade_collision_or_inadequate_support'))
                continue
            if max(s[a-scan.start:b-scan.start+1,2])<2.6:
                scan.notes.append(dict(frame=i,reason='negligible_change'))
                continue
        else:
            close=next((q for q in (i-1,i+1) if q in parent and parent[q]['type']=='hard'),None)
            rescue=close is not None and _brief(s,min(i,close)-scan.start)
            if close is not None and not rescue:
                scan.notes.append(dict(frame=i,reason='ambiguous_neighbor'))
                continue
            if not _hard_jump(s,k) or (min(s[k-1,1],s[k,1])<3 and not rescue):
                scan.notes.append(dict(frame=i,reason='weak_or_uniform_image'))
                continue
            if rescue:
                protected.add(close)
                details[i]='model_short_completion'
        accepted[i]=e
        details.setdefault(i,'model_only')
    for i in ordered:
        if i in accepted:continue
        path=_extra(parent[i],scan,track,protected)
        if path:
            accepted[i]=parent[i]
            details[i]=path
        else:
            scan.notes.append(dict(frame=i,reason='unconfirmed_parent'))
    scan.dp.update(lean_proposals=len(raw),protected_short=len(protected))
    scan.dp.update(Counter(details.values()))
    return [accepted[i]for i in sorted(accepted)]
