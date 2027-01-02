"""Private boundary adapter. Matrices are applied to column vectors."""
from bisect import bisect_right
import numpy as np
from engine.common.errors import EngineError
from engine.common.intervals import Span


def require(ok, msg):
    if not ok:
        raise EngineError("INVALID_MOTION_INPUT", msg, stage="motion04")


def integer(n):
    return type(n) is int and n >= 0


def xywh(box, size):
    require(isinstance(box, (list,tuple)) and len(box)==4 and all(integer(i) for i in box),
            "Expected integer xywh")
    x,y,w,h = box
    require(min(w,h)>=4 and x+w<=size[0] and y+h<=size[1], "Invalid ROI")
    return tuple(box)


class PairMask:
    def __init__(self, events, intervals=()):
        ranges = [Span(a,b) for a,b in intervals]
        for e in events:
            require(isinstance(e,dict), "Expected transition object")
            if e.get("type") == "hard":
                b = e.get("source_frame")
                require(integer(b), "Invalid hard cut")
                ranges.append(Span(b,b+1))
            else:
                s,t = e.get("start_frame"),e.get("end_frame_exclusive")
                require(e.get("type")=="gradual" and integer(s) and integer(t) and s<t,
                        "Invalid transition")
                ranges.append(Span(s,t+1))
        self.ranges = []
        for r in sorted(ranges):
            if self.ranges and self.ranges[-1].end >= r.start:
                prev = self.ranges.pop()
                r = Span(prev.start, max(prev.end,r.end))
            self.ranges.append(r)
        self.starts = [r.start for r in self.ranges]

    def blocked(self, tail):
        i = bisect_right(self.starts,tail)-1
        return i>=0 and tail in self.ranges[i]

    def crosses(self, anchor, frame):
        i = bisect_right(self.starts,frame)-1
        return frame>anchor and i>=0 and self.ranges[i].end>anchor+1


def matrix(value):
    try:
        m = np.asarray(value,dtype=float)
        if m.shape!=(3,3) or not np.isfinite(m).all() or np.linalg.cond(m)>1e10:
            return None
        return m / np.max(np.abs(m))
    except (TypeError, ValueError, OverflowError, np.linalg.LinAlgError):
        return None


def camera_at(row, frame, mask, previous):
    if row is None or row.get("reliable") is not True:
        return None, "missing_or_unreliable_transform"
    a = row.get("anchor_frame")
    if not integer(a) or a>frame or mask.crosses(a,frame):
        return None, "invalid_anchor_or_transition"
    c = matrix(row.get("cumulative_transform"))
    if c is None:
        return None, "invalid_transform"
    if a == frame and not (np.allclose(c,np.eye(3)) or np.allclose(-c,np.eye(3))):
        return None, "non_identity_anchor"
    if a == frame-1 and "background_transform" in row:
        step = matrix(row["background_transform"])
        if step is None or min(np.max(abs(c-step)),np.max(abs(c+step)))>1e-5:
            return None, "inconsistent_step_anchor"
    if previous and previous[0]==a and "background_transform" in row:
        h = matrix(row["background_transform"])
        expected = matrix(h @ previous[1]) if h is not None else None
        if expected is None or min(np.max(abs(c-expected)),np.max(abs(c+expected)))>1e-5:
            return None, "inconsistent_transform_chain"
    return (a,c,np.linalg.inv(c)), None


def project(inverse, box, corners=None):
    x,y,w,h = box
    pts = np.array([[x+w/2,y+h/2,1],[x,y,1],[x+w,y,1],[x+w,y+h,1],[x,y+h,1]],float)
    if corners is not None:
        pts[1:,:2] = corners
    mapped = pts @ inverse.T
    z = mapped[:,2]
    if not (np.all(z>1e-9) or np.all(z< -1e-9)):
        return None
    p = mapped[:,:2]/z[:,None]
    return {"center_xy":p[0].tolist(),"corners_xy":p[1:].tolist()} if np.isfinite(p).all() else None
