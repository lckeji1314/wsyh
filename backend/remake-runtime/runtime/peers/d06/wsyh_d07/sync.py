"""Cut and onset correspondence. Positive offset means picture later than sound."""
from fractions import Fraction
from statistics import median
from wsyh_d06.clock import check, integer, time_base, ratio


def absent(reason, status="unknown"):
    return dict(status=status,reason=reason,offset_us=None,confidence=None,pairs=[],
                sign="visual_minus_audio",method="cut_onset_consensus",lip_sync="not_applicable")


def offsets(visual, measured, max_lag_ms=400, tolerance_ms=20):
    check(type(max_lag_ms) is int and type(tolerance_ms) is int and
          1<=tolerance_ms<max_lag_ms<=2000, "invalid search range")
    if visual is None:
        return absent("missing_visual_input")
    if len(measured)!=1 or measured[0]["status"]!="measured":
        return absent("no_continuous_audio_clock")
    meta=measured[0]
    samples=meta["onsets"]
    if not samples:
        return absent("no_onsets")
    frames=visual["frames"]
    first=integer(visual["selection"]["start_frame"])
    unit=time_base(visual["time_base"])
    origin=Fraction(integer(visual["container_origin_us"]),1_000_000)
    if "unknown_container_origin" in visual["warnings"]:
        return absent("unknown_container_origin")
    points=[]
    hard=set(map(integer,visual["hard_cut_frames"]))
    for s in visual["pacing"]["shots"][1:]:
        k=integer(s["start_frame"])
        if k not in hard or any(integer(a)<=k<integer(b)+1
                                for a,b in visual["excluded_transition_frames"]):
            continue
        f=frames[k-first]
        check(integer(f["source_frame"])==k,"incorrect visual sequence")
        if f["pts"] is None or f["duplicate_pts"] or (k-first+1<len(frames)
                and frames[k-first+1]["effective_pts"]==f["effective_pts"]):
            continue
        points.append((k,f["pts"],integer(f["pts"])*unit-origin))
    if not points:
        return absent("no_timed_cuts")
    return match_points(points,samples,max_lag_ms,tolerance_ms)


def match_points(points,samples,max_lag_ms=400,tolerance_ms=20):
    """Ordered one-to-one consensus within one bounded evidence group."""
    if not points or not samples:
        return absent("no_timed_cuts" if not points else "no_onsets")
    if len(samples)>256 or len(points)>256:
        return absent("outside_small_event_limits")
    audio=[Fraction(e["source_time_s"]) for e in samples]
    bound=Fraction(max_lag_ms,1000)
    tol=Fraction(tolerance_ms,1000)
    candidates=[(i,j,p[2]-a) for i,p in enumerate(points) for j,a in enumerate(audio)
                if abs(p[2]-a)<=bound]
    if not candidates:
        return absent("no_nearby_events")
    if len(candidates)>1024:
        return absent("dense_ambiguous_events")
    # The left edge of any feasible cluster is a measured delay minus tol.
    # At each shift greedily match the earliest admissible pair in order.
    def evaluate(lag):
        pairs=[]
        j=0
        for i,(_,_,v) in enumerate(points):
            while j<len(audio) and audio[j]<v-lag-tol:
                j+=1
            if j<len(audio) and audio[j]<=v-lag+tol:
                pairs.append((i,j,v-audio[j]))
                j+=1
        return pairs
    options=[]
    best=None
    for lag in sorted({max(-bound,t-tol) for i,j,t in candidates}):
        pairs=evaluate(lag)
        if not pairs:
            continue
        lower=max(t-tol for _,_,t in pairs)
        upper=min(t+tol for _,_,t in pairs)
        est=min(upper,max(lower,median(p[2] for p in pairs)))
        options.append((len(pairs),est))
        candidate=(len(pairs),-sum(abs(t-est) for i,j,t in pairs),-abs(est),est,pairs)
        if best is None or candidate>best:
            best=candidate
    if best is None:
        return absent("no_feasible_alignment")
    count,_,_,est,hits=best
    runner=max((n for n,v in options if abs(v-est)>2*tol),default=0)
    records=[dict(source_frame=points[i][0],pts=points[i][1],sample=samples[j]["sample"],
                  offset_us=round(t*1_000_000),offset_seconds=ratio(t)) for i,j,t in hits]
    coverage=count/len(points)
    reason=("insufficient_pairs" if count<3 else "low_cut_coverage" if coverage<.5 else
            "ambiguous_period" if runner>=.85*count else
            "search_edge" if abs(est)+tol>=bound else None)
    out=absent(reason)
    out.update(pairs=records,eligible_cuts=len(points),onset_count=len(audio),
               runner_up_count=runner,cut_coverage=coverage,
               search_ms=max_lag_ms,tolerance_ms=tolerance_ms)
    if not reason:
        out.update(status="measured",offset_us=round(est*1_000_000),
                   confidence=coverage*(1-runner/count),confidence_kind="uncalibrated_support")
    return out
