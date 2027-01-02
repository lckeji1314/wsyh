"""Rules for motion estimators. A pair is indexed by its later display frame."""


def masks(first, stop, start, end, boundary=None):
    def clip(lo, hi, lower):
        a,b = max(lower,lo),min(stop,hi)
        return [[a,b]] if a<b else []
    if start < end:
        return clip(start,end,first), clip(start,end+1,first+1)
    if boundary is not None:
        return [], clip(boundary,boundary+1,first+1)
    return [], []


def union(intervals):
    out = []
    for a,b in sorted(intervals):
        if out and a <= out[-1][1]:
            out[-1][1] = max(out[-1][1],b)
        else:
            out.append([a,b])
    return out


def may_link(report, before, after):
    """Forward matches of any stride must avoid all invalid adjacent steps."""
    lo,hi = report["source_range"]
    if type(before) is not int or type(after) is not int or not lo <= before < after < hi:
        return False
    if any(before < b <= after for b in report["break_frames"]):
        return False
    if any(before < b and after >= a for a,b in report["exclude_frames"]):
        return False
    return not any(before < b-1 and after >= a for a,b in report["exclude_pair_end_frames"])


def link_policy(report,before,after):
    """Revalidation allows a fresh check, never a displacement across the gap."""
    lo,hi=report["source_range"]
    if type(before) is not int or type(after) is not int or not lo<=before<after<hi:
        return "out_of_range"
    if any(before<b<=after for b in report["break_frames"]):
        return "break"
    if any(a<=before<b or a<=after<b for a,b in report["exclude_frames"]):
        return "contaminated_endpoint"
    return "measure" if may_link(report,before,after) else "revalidate"
