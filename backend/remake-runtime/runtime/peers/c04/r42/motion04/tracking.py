"""Fixed appearance and known-background channels for short, seeded clips."""
from dataclasses import dataclass
import cv2
import numpy as np
from .ui_mask import foreground_mask, measure, MIN_AREA_FRAC
from .support import choose_peak, parts, affine_match, match_response

MIN_MATCH = .78
MIN_MARGIN = .065
RELINK_SECONDS = .65


@dataclass
class Target:
    identity: str
    kind: str
    seed: int
    roi: tuple
    method: str
    reference: object = None
    last_seen: object = None
    missing_since: int | None = None
    previous: object = None
    seen: bool = False
    ended: bool = False
    occurrence: int = 1
    motion_limits: tuple | None = None
    last_position: tuple | None = None
    last_velocity: tuple | None = None
    last_dt: float | None = None
    seed_gray: object = None
    display_scale: tuple = (1.,1.)
    interruption: dict | None = None
    blank_gap: bool = False
    occluder: str | None = None
    identity_ambiguous: bool = False
    geometry_retired: bool = False

    def update_position(self, box, now):
        """Use only unambiguous observations to bound future searches."""
        if self.method!="template":
            return
        point = (box[0]+box[2]/2,box[1]+box[3]/2)
        # Retain a measured secant as a *search hint* after a short gap.
        # Published velocities still require adjacent observed frames.
        if (self.missing_since is None or self.motion_limits is None) and self.last_position and now is not None and (
                self.last_seen is not None and 0 < now-self.last_seen <= RELINK_SECONDS):
            self.last_dt = float(now-self.last_seen)
            self.last_velocity = tuple((q-p)/self.last_dt for p,q in zip(self.last_position,point))
        else:
            self.last_velocity = self.last_dt = None
        self.last_position = point

    def search_window(self, image, now):
        """Constrain the top-left search support. Never emit the prediction."""
        rows,cols = image.shape[:2]
        if self.motion_limits is None or self.last_position is None:
            return 0,0,cols,rows
        if self.last_seen is None or now is None or now<=self.last_seen:
            return 0,0,cols,rows
        vmax,amax,sx,sy = self.motion_limits
        dt = float(now-self.last_seen)
        _,_,w,h = self.roi
        lo,hi = [],[]
        for j,(p,s,box,extent) in enumerate(zip(self.last_position,(sx,sy),(w,h),(cols,rows))):
            r = vmax*dt+s
            lower,upper = p-r,p+r
            if self.last_velocity is not None:
                # A secant velocity is centered on the preceding sample interval.
                center = p+self.last_velocity[j]*dt
                radius = .5*amax*dt*(dt+self.last_dt)+s*(1+dt/self.last_dt)
                lower,upper = max(lower,center-radius),min(upper,center+radius)
            lo.append(max(0,int(np.ceil(lower/s-box/2))))
            hi.append(min(extent,int(np.floor(upper/s+box/2))))
        return *lo,*hi

    def locate(self, image, frame, now, occupied=(), *, _cache=None):
        x,y,w,h = self.roi
        if self.method == "graphic":
            patch = image[y:y+h,x:x+w]
            gray = cv2.cvtColor(patch, cv2.COLOR_BGR2GRAY)
            if frame == self.seed:
                self.reference = gray
                return None, "reference_background", None, {}
            mask = foreground_mask(gray,self.reference,None,False)
            m = measure(patch,mask,max(4,w*h*MIN_AREA_FRAC))
            if m is None:
                return None, "no_foreground", None, {}
            box = [x+m["x"],y+m["y"],m["width"],m["height"]]
            return box, "observed", None, {"fill_ratio":m["opacity"], "opacity":None}
        if frame == self.seed:
            self.reference = image[y:y+h,x:x+w].copy()
            self.seed_gray = cv2.cvtColor(image,cv2.COLOR_BGR2GRAY)
            return list(self.roi), "seed", None, {}
        if self.reference.std(axis=(0,1)).max() < 4:
            return None, "low_texture", None, {}
        if self.missing_since is not None:
            if self.last_seen is None or now is None or now <= self.last_seen:
                return None, "unverified_relink_time", None, {}
            if float(now-self.last_seen) > (.40 if self.blank_gap else RELINK_SECONDS):
                self.ended = True
                return None, "association_expired", None, {}
        l,t,r,b = self.search_window(image,now)
        if r-l<w or b-t<h:
            return None,"outside_motion_bounds",None,{}
        response = match_response(image, self.reference, (l,t,r,b), _cache=_cache)
        # A distinct, already observed peer owns its peak. Allow an ambiguous
        # missing target a second pass only outside that peak's neighbourhood.
        for x0,y0,bw,bh in occupied:
            mx,my = x0+bw/2-w/2-l,y0+bh/2-h/2-t
            dx,dy = max(w,bw)/2,max(h,bh)/2
            x1,x2 = max(0,int(np.floor(mx-dx))),max(0,int(np.ceil(mx+dx))+1)
            y1,y2 = max(0,int(np.floor(my-dy))),max(0,int(np.ceil(my+dy))+1)
            response[y1:y2,x1:x2] = -1
        _,peak,_,(left,top) = cv2.minMaxLoc(response)
        rx,ry = max(1,w//3),max(1,h//3)
        response[max(0,top-ry):top+ry+1,max(0,left-rx):left+rx+1] = -1
        second = cv2.minMaxLoc(response)[1]
        evidence = {"correlation":round(peak,6),"runner_up":round(second,6),
                    "reserved_peaks":len(occupied),
                    "search_xywh_analysis":[l,t,r-l,b-t]}
        if not self.motion_limits and peak<MIN_MATCH:
            match = (parts(image,self.reference) if _cache is None else
                     _cache.measure(image, self.reference, "parts",
                                    lambda: parts(image, self.reference)))
            # Optical flow depends on the original seed image and ROI.
            match = match or affine_match(self.seed_gray,image,self.roi)
            if match is not None:
                return match
        if peak>=MIN_MATCH and peak-second<MIN_MARGIN and not self.motion_limits:
            assigned=choose_peak(response,self,now,peak,second,(left,top))
            if assigned is not None:
                ax,ay,s=assigned
                return [ax,ay,w,h],"temporal_match",round(s*.7,5),dict(evidence,association="motion_support")
        if peak<MIN_MATCH or peak-second<MIN_MARGIN:
            return None, "weak_match" if peak<MIN_MATCH else "ambiguous_match", None, evidence
        return [l+left,t+top,w,h], "observed", round(min(.99,peak),5), evidence


def iou(a,b):
    x,y,w,h = a
    u,v,s,t = b
    area = max(0,min(x+w,u+s)-max(x,u))*max(0,min(y+h,v+t)-max(y,v))
    return area/(w*h+s*t-area)


def prediction_error(t, box, now):
    if (t.motion_limits is not None or t.last_velocity is None or now is None
            or t.last_seen is None or not 0<now-t.last_seen<=RELINK_SECONDS):
        return None
    center = np.asarray(box[:2])+np.asarray(box[2:])*.5
    expected = np.asarray(t.last_position)+np.asarray(t.last_velocity)*float(now-t.last_seen)
    return float(np.linalg.norm(expected/t.display_scale-center)/min(box[2:]))


def resolve(proposals, now):
    """Abstain when two same-class tracks compete for one observed area."""
    blocked = set()
    for j,(t,(box,_,score,_)) in enumerate(proposals):
        if box is None or t.method != "template":
            continue
        for other,(peer,_,alt,_) in proposals[:j]:
            if peer is None or other.method!="template" or t.kind!=other.kind or iou(box,peer)<.75:
                continue
            if score is None or alt is None:
                blocked.update(z.identity for z,v in ((t,score),(other,alt)) if v is not None)
            elif abs(score-alt)<MIN_MARGIN:
                p,q = prediction_error(t,box,now),prediction_error(other,peer,now)
                if p is not None and q is not None and min(p,q)<.12 and max(p,q)>.20:
                    blocked.add(t.identity if p>q else other.identity)
                    winner=proposals[j] if p<q else next(row for row in proposals if row[0] is other)
                    winner[1][3]["association"]="motion_disambiguated"
                else:
                    blocked.update([t.identity,other.identity])
            else:
                blocked.add(t.identity if score<alt else other.identity)
    for t,obs in proposals:
        if t.identity in blocked:
            yield t,(None,"assignment_conflict",None,obs[-1])
        else:
            yield t,obs


def reassociate(proposals, image, frame, now, *, _cache=None):
    """Two passes. A tied match cannot reserve a peak for itself."""
    first = list(resolve(proposals,now))
    reserved = [(t,obs[0]) for t,obs in first if t.method=="template" and obs[0] is not None]
    second = []
    for t,obs in first:
        if (t.motion_limits is not None and obs[1]=="ambiguous_match" and
                t.missing_since is not None and not t.ended):
            taken = [box for peer,box in reserved if peer.kind==t.kind]
            if taken:
                obs = t.locate(image,frame,now,taken,_cache=_cache)
        second.append((t,obs))
    return resolve(second,now)
