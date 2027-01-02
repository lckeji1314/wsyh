"""Separate visible corruption from proof that a camera trajectory can continue."""
from fractions import Fraction

import cv2
import numpy as np

from engine.detection.motion_guard import assess_motion
from . import rea_math


def isolated_peak(w,b,diff):
    """A single discontinuity can start a run when the new shot is busier."""
    if b<3 or b+2>=len(diff) or w.delta(b-1,b)<=0:
        return False
    neighbors=diff[b-2:b]+diff[b+1:b+3]
    if diff[b]<max(15.,3*max(neighbors)):
        return False
    if overlap(w.gray[b-1],w.gray[b]) is not None:
        return False
    aligned=assess_motion(w.frames[b-1].bgr,w.frames[b].bgr)
    return not aligned["reliable"] and aligned["local_change"]>.35


def weak_flank_step(w,run,b,diff,extreme):
    """Test a two-step group for ordinary motion next to a registered jump.

    Keep a true intermediate blend ambiguous even if its weight is tiny.
    Correlated colour changes in the same direction are evidence of a blend.
    """
    a,z=run.left,run.right
    if (z-a!=2 or not run.stable or w.delta(a,a+1)<=0 or w.delta(a+1,z)<=0
            or diff[b]<8*diff[a+1 if b==z else z]
            or any(extreme(g) for g in w.gray[a:z+1]) or not isolated_peak(w,b,diff)):
        return False
    u,m,v=(f.bgr.astype(np.float32) for f in w.frames[a:z+1])
    side=m-u if b==z else v-m
    jump=v-m if b==z else m-u
    norm=float(np.sqrt(np.mean(side*side)*np.mean(jump*jump)))
    return norm==0 or abs(float(np.mean(side*jump)))<.25*norm


def contact_span(w,a,z,direction):
    """Refine only a proved wipe with opposite edge occupancy in its interior.

    Trim at most one unsettled endpoint on each side. Neither the average
    changed area nor motion of a small object proves a front hit a border.
    """
    def orient(i):
        p=w.frames[i].bgr
        if direction in ("down","up"):
            p=p.transpose(1,0,2)
        return p[:,::-1] if direction in ("up","left") else p
    if z-a<4 or direction not in ("up","down","left","right"):
        return a,z
    u,v=orient(a),orient(z)
    def share(i,idx):
        m=orient(i)[:,idx]
        old=cv2.absdiff(m,u[:,idx]).mean(axis=1)
        new=cv2.absdiff(m,v[:,idx]).mean(axis=1)
        return float((old+8<new).mean()),float((new+8<old).mean())
    def mixed(i):
        return share(i,0)[1]>.65 and share(i,-1)[0]>.65
    left=(share(a+1,0)[0]>.8 and share(a+1,0)[1]<.05 and mixed(a+2))
    right=(share(z-1,-1)[1]>.8 and share(z-1,-1)[0]<.05 and mixed(z-2))
    return (a+int(left),z-int(right)) if z-a-int(left)-int(right)>=3 else (a,z)


def truncated_plates(w,extreme):
    """An observed saturated edge can damage a pair even with no second flank."""
    n=len(w.frames)
    if n<3:
        return []
    rows=[]
    for k,near,other in ((0,1,2),(n-1,n-2,n-3)):
        color=extreme(w.gray[k])
        if not color or extreme(w.gray[near]) or extreme(w.gray[other]):
            continue
        if (abs(w.delta(k,near))>Fraction(1,5) or
                rea_math._mad(w.gray[k],w.gray[near])<60 or float(w.gray[near].std())<8):
            continue
        frame=w.first+k
        if frame in w.seeds or frame+1 in w.seeds:
            continue
        rows.append({"reason":"saturated_window_edge","polarity":color,
                     "source_frame":frame,"pts":w.timing(k)["pts"],
                     "scene_continuity":"unknown"})
    return rows


def overlap(old,new):
    """Verify a common textured crop after translation, avoiding border wrap."""
    h,w=old.shape
    scores=[]
    for a,b in ((old,new),(new,old)):
        dx,dy=max(2,w//6),max(2,h//6)
        core=a[dy:h-dy,dx:w-dx]
        if float(core.std()) < 2.5:
            return None
        corr=cv2.matchTemplate(b,core,cv2.TM_CCOEFF_NORMED)
        _,best,_,(x,y)=cv2.minMaxLoc(corr)
        other=b[y:y+core.shape[0],x:x+core.shape[1]]
        if best < .83 or cv2.mean(cv2.absdiff(core,other))[0] > max(5.,float(core.std())*.57):
            return None
        scores.append((x-dx,y-dy,best))
    if abs(scores[0][0]+scores[1][0])+abs(scores[0][1]+scores[1][1])>2:
        return None
    return round(min(row[2] for row in scores),6)


def dark_motion(win,b):
    """Local tracking supports a continuous dim scene even below feature thresholds."""
    if b<2 or b+1>=len(win.frames):
        return False
    seq=win.gray[b-2:b+2]
    if max(float(x.mean()) for x in seq)>48 or min(float(x.std()) for x in seq)<2.5:
        return False
    steps=[rea_math._similarity(x,y) for x,y in zip(seq,seq[1:])]
    if any(x is None for x in steps):
        return False
    shift=np.array([x[2:] for x in steps])
    norm=np.linalg.norm(shift,axis=1)
    return bool(norm.min()>.001 and np.linalg.norm(shift.sum(axis=0))>=.90*norm.sum()
                and overlap(seq[0],seq[-1]) is not None)


def flashes(win, extreme):
    """Isolated saturated plate with two observable flanks. No frame-rate imputation."""
    n=len(win.frames)
    i=0
    while i<n:
        color=extreme(win.gray[i])
        if color is None:
            i+=1
            continue
        s=i
        while i<n and extreme(win.gray[i])==color:
            i+=1
        z=i
        if not s or z==n:
            # The opposite endpoint is outside this crop. No same-shot claim.
            continue
        if win.delta(s,z)>Fraction(1,5) or min(
                rea_math._mad(win.gray[s-1],win.gray[s]),
                rea_math._mad(win.gray[z-1],win.gray[z]))<38:
            continue
        # Two registered cuts may bound a real solid insert.
        edges=[k for k in win.seeds if s<=k-win.first<=z]
        if len(edges)>1:
            continue
        old,new=win.frames[s-1],win.frames[z]
        match=overlap(old.gray,new.gray)
        if match is None:
            obs=assess_motion(old.bgr,new.bgr)
            same=obs["reliable"] and obs["continuity"]>.70 and obs["aligned_residual"]<.10
            if not same and rea_math._mad(old.gray,new.gray)>=4:
                continue
            basis="motion_fit" if same else "low_endpoint_delta"
        else:
            basis="registered_overlap"
        yield s,z,{"rejection":"same_scene_flash","polarity":color,
                   "recovery_basis":basis,"overlap_correlation":match,
                   "old_anchor":s-1+win.first,"new_anchor":z+win.first}
