"""Lightweight sample-domain features; no voice, music or semantic inference."""
from math import log10

import numpy as np

from .rea_peak import _peaks


def db(x):
    return 20*log10(x) if x>0 else None


def windows(power, rate, milliseconds):
    # Round each offset independently. A fixed rounded hop drifts at 22.05 kHz.
    n=len(power)
    count=(n*1000+rate*milliseconds-1)//(rate*milliseconds)
    edges=(np.arange(count+1,dtype=np.int64)*rate*milliseconds+500)//1000
    # A final rounded interior edge can coincide with n (221 @ 22.05 kHz).
    edges=np.append(edges[edges<n],n)
    means=np.add.reduceat(power,edges[:-1])/np.diff(edges)
    return edges,np.sqrt(means)


def silence(run, power, threshold_db=-38, minimum_ms=400):
    edges,level=windows(power,run.rate,10)
    quiet=level<=10**(threshold_db/20)
    changes=np.flatnonzero(np.diff(np.r_[False,quiet,False].astype(np.int8)))
    spans=[]
    for start,end in changes.reshape(-1,2):
        a,b=int(edges[start]),int(edges[end])
        # Refine the two RMS-bin edges on sample power. Cap the search at
        # the adjacent window, without deriving sample indices from time.
        floor=10**(threshold_db/10)
        if start:
            prev=int(edges[start-1])
            strong=np.flatnonzero(power[prev:a]>floor)
            if len(strong):
                a=prev+int(strong[-1])+1
        if end<len(level):
            strong=np.flatnonzero(power[b:int(edges[end+1])]>floor)
            if len(strong):
                b+=int(strong[0])
        if (b-a)*1000>=minimum_ms*run.rate:
            spans.append({"sample_start":run.sample_start+a,"sample_end_exclusive":run.sample_start+b,
                          "start_us":run.anchor(a)["source_us"],"end_us":run.anchor(b)["source_us"]})
    return spans


def onsets(run,power):
    edges,rms=windows(power,run.rate,1)
    if len(rms)<3 or float(rms.max()-rms.min()) < 1e-4:
        return []
    # Require a positive amplitude novelty, not high sustained loudness.
    rise=np.maximum(0.,np.diff(rms,prepend=rms[0]))
    if rms[0]>max(.01,4*float(np.median(rms))):
        rise[0]=rms[0]
    middle=float(np.median(rise))
    threshold=max(.003,middle+6*float(np.median(np.abs(rise-middle))),.1*float(rise.max()))
    picked=_peaks(np.r_[0.,rise,0.],30,threshold)-1
    events=[]
    for j in picked:
        lo=int(edges[max(0,j-1)])
        hi=int(edges[min(j+2,len(rms))])
        attack=power[lo:hi]
        above=np.flatnonzero(attack >= max(1e-8, float(attack.max())*.25))
        if not len(above):
            continue
        k=lo+int(above[0])
        events.append({**run.anchor(k),"strength":float(rise[j]/rise.max()),
                       "confidence":None,"method":"rms_rise_1ms_local_attack"})
    return events


def rhythm(events,rate):
    out=dict(status="unknown",reason="insufficient_periodic_evidence",bpm=None,
             beats=[],downbeats=[],meter=None,confidence=None,confidence_kind="uncalibrated_support")
    if len(events)<4:
        return out
    intervals=np.diff([e["sample"] for e in events])/rate
    period=float(np.median(intervals))
    if not .3<=period<=1. or np.max(np.abs(intervals-period))>period*.08:
        out["reason"]="unstable_or_outside_60_200_bpm"
        return out
    score=1-float(np.mean(np.abs(intervals-period)))/period
    out.update(status="measured",reason=None,bpm=60/period,beats=events,confidence=score,
               meter_status="unknown",method="observed_regular_onsets")
    accents=np.array([e["strength"] for e in events])
    choices=[]
    for meter in (3,4):
        if len(events)<3*meter:
            continue
        for phase in range(meter):
            on=np.arange(len(events))%meter==phase
            if accents[on].min()>1.5*accents[~on].max():
                choices.append((meter,phase))
    if len(choices)==1:
        meter,phase=choices[0]
        out.update(meter=meter,meter_status="accent_hypothesis",downbeats=events[phase::meter])
    return out
