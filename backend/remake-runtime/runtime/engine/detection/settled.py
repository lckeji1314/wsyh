"""Isolated local replacement between steady flanks, using the existing ring."""
from statistics import median

import cv2
import numpy as np

from .features import difference
from .jump_evidence import FrameTrack, JUMP_MIN_CHANGED
from .photometric import same_structure
from .support_locked import _locked_jump, _rest_breaks


def _stable_sides(i, pics, changes, peak):
    """Reject ongoing motion, nearby shocks, flashes and unstable backgrounds."""
    for sign in (-1, 1):
        band = []
        for distance in range(1, 8):
            j = i + sign*distance
            if abs(pics[j].ms - pics[i].ms) > 350:
                break
            if pics[j].blank or changes[j].energy > .55*peak:
                return False
            band.append(changes[j].energy)
        if len(band) < 3 or median(band) > .24*peak:
            return False
    return all(difference(pics[i-1-j], pics[i+j]).energy >= .76*peak for j in (1,3))


def _track(i,pics):
    h,w = pics[i-1].bgr.shape[:2]
    scale = min(96./max(h,w), 1.)
    dims = (max(1,round(w*scale)),max(1,round(h*scale)))
    frames = [cv2.cvtColor(cv2.resize(pics[j].bgr,dims,interpolation=cv2.INTER_AREA),cv2.COLOR_BGR2GRAY)
              for j in range(i-9,i+9)]
    changed, distances = [0.], [0.]
    contrast = [float(g.std()) for g in frames]
    for j,(a,b) in enumerate(zip(frames,frames[1:])):
        delta=cv2.absdiff(a,b)
        changed.append(float((delta>max(6.,.35*min(contrast[j],contrast[j+1]))).mean()))
        distances.append(float(delta.mean()/255))
    return FrameTrack(len(frames),frames,np.array(changed),np.array(distances))


def propose(i,pics,changes):
    """Confirm distributed changes on regions that are steady on both sides.

    Use an 18-observation track, with sufficient context for the neighbors'
    own local medians. Never use a low frame rate or a single visual spike as
    proof of a cut. The primary detector has already reviewed isolated peaks.
    """
    d=changes[i]
    if (not .088 <= d.energy <= .78 or d.pixel<9 or d.area<.25 or d.overlay or
            d.spread<.52 or d.edge<.025 or abs(d.brightness)>.58*d.pixel or
            i-9 not in pics or i+8 not in pics or pics[i].blank or pics[i-1].blank):
        return None
    if not 0 < pics[i].ms-pics[i-1].ms <= 125 or not _stable_sides(i,pics,changes,d.energy):
        return None
    if d.correlation > .90 and same_structure(pics[i-1].ycc[:,:,0],pics[i].ycc[:,:,0]):
        return None
    track=_track(i,pics)
    if track.changed[9] < JUMP_MIN_CHANGED:
        return None
    breaks=_rest_breaks(track,6)
    if not _locked_jump(track,breaks,9):
        return None
    share,rest,rows,cols=breaks[9]
    return {"frame":i,"type":"hard","score":.62,
            "reasons":["stable_local_replacement"],
            "evidence":{"start_frame":i-1,"end_frame":i,"locked":True,
                        "stable_fraction":round(float(rest),3),
                        "replacement":round(float(share),3),"rows":round(float(rows),3),
                        "cols":round(float(cols),3),**d.evidence()}}
