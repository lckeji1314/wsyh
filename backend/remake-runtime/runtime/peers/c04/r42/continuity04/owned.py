"""One persistent 04 run over bounded windows and a globally reviewed camera path."""
from hashlib import sha256
from engine.common.errors import check_cancel
from engine.common.serialization import digest
from motion04.analyze import analyze
from motion04.contracts import require,integer
from motion04.exchange import PIN


def analyze_windowed(result,clock,selection,request,windows,*,transitions,camera,binding,cancel=None):
    """Preferred whole-report mode. Feed the core of each immutable window exactly once.

    The supplied 01 selection has one clock. A and B have already been finalized
    on this selection by the caller. Only small overlap hashes survive a window.
    This function never fabricates a local camera by slicing a different source.
    """
    lo,stop=selection.frames.start,selection.frames.end
    require(binding["result_digest"]==digest(result)
            and result["selection"]==selection.to_dict()
            and result["cuts"]==binding["cuts"] and result["versions"]["implementation"]==PIN
            and result["sha256"]==binding["source_id"]
            and result["media"]["stream_index"]==binding["stream_index"]
            and result["timeline"]["time_base"]==binding["time_base"],"Wrong parent report")
    require(set(result["cuts"]).issubset(transitions["break_frames"]), "Missing 01 cuts")
    pinned=digest([result,transitions,camera,request,binding])
    summary=dict(windows=0,received_frames=0,owned_frames=0,duplicate_frames=0)
    certificates=[]
    def owned():
        cursor=lo
        ring={}
        for window in windows:
            check_cancel(cancel,"motion04_windows")
            start,end=window["core"]
            require(integer(start) and integer(end) and cursor==start<end<=stop,"Out of order core")
            first=None
            count=0
            h=sha256()
            for ref,(i,image) in zip(window["refs"],window["pixels"],strict=True):
                check_cancel(cancel,"motion04_windows")
                if first is None:
                    first=i
                require(count<384 and integer(i) and i==first+count and lo<=i<stop
                        and not image.flags.writeable and image.dtype.name=="uint8"
                        and image.ndim==3 and image.shape[2]==3,"Invalid window frame")
                require(digest(ref)==digest(clock.ref(i,selection)),"Incorrect window time identity")
                body=sha256(f"{i}:{image.shape}:{image.dtype}:".encode())
                body.update(image.tobytes())
                value=body.digest()
                if i in ring:
                    require(value==ring[i],"Different overlap pixels")
                    summary["duplicate_frames"]+=1
                ring[i]=value
                h.update(value)
                count+=1
                if start<=i<end:
                    require(i==cursor,"Missing core frame")
                    cursor+=1
                    yield i,image
            require(count and first<=start and cursor==end,"Insufficient window coverage")
            ring={k:v for k,v in ring.items() if k>=end-384}
            summary["windows"]+=1
            summary["received_frames"]+=count
            summary["owned_frames"]+=end-start
            certificates.append(dict(core=[start,end],context=[first,first+count],digest=h.hexdigest()))
        require(cursor==stop,"Truncated stream")
    doc=analyze(owned(),clock,selection,request,transitions=transitions,camera=camera,
                binding=binding,cancel=cancel)
    require(pinned==digest([result,transitions,camera,request,binding]),"Changed inputs")
    doc["windowed"]=True
    doc["continuity"]=dict(schema_version="c04.continuity.1",mode="global_camera",
                           counts=summary,ownership=certificates)
    return doc
