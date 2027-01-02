# R4.1 portable adaptation. Keep validated mask projection without loading private task or evaluation helpers.
from f09_product.contracts import require, identifier, integer

def identity(result):
    m=result["media"]
    tb=result["timeline"]["time_base"]
    require(result["sha256"]==m["source_id"] and m["time_base"]==tb and integer(m["stream_index"]),
            "SOURCE_MISMATCH")
    return dict(source_id=result["sha256"],stream_index=m["stream_index"],time_base=tb)


def bounds(result):
    return result["selection"]["start_frame"],result["selection"]["end_frame"]


def validated_ranges(ranges,lo,hi):
    require(isinstance(ranges,list),"MASK_REQUIRED")
    for pair in ranges:
        require(isinstance(pair,list) and len(pair)==2 and all(integer(k) for k in pair)
                and lo<=pair[0]<pair[1]<=hi,"INVALID_MASK")
    return ranges


def union(spans):
    result=[]
    for a,b in sorted(spans):
        if a>=b:
            continue
        if result and result[-1][1]>=a:
            result[-1][1]=max(result[-1][1],b)
        else:
            result.append([a,b])
    return result


def check_origin(report, result):
    for k,v in identity(result).items():
        require(type(report.get(k)) is type(v) and report[k]==v,"UPSTREAM_MISMATCH")
    require(identifier(report.get("algorithm_version")), "MISSING_VERSION")


def masks(result, transitions):
    check_origin(transitions,result)
    start,end=bounds(result)
    require(transitions["schema_version"]=="draft-02.1" and
            transitions["source_range"]==[start,end],"TRANSITION_RANGE")
    require(all(transitions.get("source_versions",{}).get(k)==result["versions"][k]
                for k in ("engine","algorithm","implementation")), "TRANSITION_VERSION")
    cuts=result["cuts"]
    require(isinstance(cuts,list) and isinstance(transitions.get("break_frames",[]),list)
            and all(integer(k) and start<=k<end for k in transitions.get("break_frames",[])),
            "BAD_BREAKS")
    require(cuts==[s["start_frame"] for s in result["shots"][1:]]
            and all(integer(n) and start<n<end for n in cuts),"SHOT_CUT_CONFLICT")
    fr=union(validated_ranges(transitions.get("exclude_frames"),start,end))
    tails=validated_ranges(transitions.get("exclude_pair_end_frames"),start,end)
    protected=set(cuts)|set(transitions.get("break_frames",[]))
    # Keep the declared first tail even when its predecessor lies outside
    # the selected clip. Downstream iteration selects the available pairs.
    return fr,union(tails+[[b,b+1] for b in protected]+[[s,min(e+1,end)] for s,e in fr])


def inside(i, spans):
    return any(a<=i<b for a,b in spans)


def blocked(i,j,tails):
    require(integer(i) and integer(j) and i<j,"INVALID_PAIR")
    return any(i<e-1 and j>=s for s,e in tails)
