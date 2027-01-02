"""Sampling from verified global ticks. Integer milliseconds are output only."""
from fractions import Fraction as Q
from pathlib import Path
from engine.common.serialization import file_digest
from engine.common.errors import check_cancel
def need(ok,code):
    if not ok:raise ValueError(code)
def ms(one,tick):
    t=one['timeline']
    return int(tick)*Q(t['time_base'])*1000-Q(int(t['origin_us']),1000)
def right(one,index_dir,cap):
    """Reconstruct the real exclusive endpoint, including frame and ms crops."""
    from engine.media import FrameIndex
    f=index_dir/'frames.bin'
    need(file_digest(f)==cap['hashes']['frames.bin'],'INDEX_DRIFT')
    sel=one['selection'];end=sel['end_frame'];tm=one['timeline']
    explicit=cap['identity']['settings'].get('end_ms')
    with FrameIndex(f,cap['meta']) as idx:
        need(len(idx)==tm['frames'] and 0<end<=len(idx),'END_RANGE')
        if end<len(idx):
            tick=idx[end].effective_pts
            need(tick is not None,'UNVERIFIED_RIGHT_FRAME')
            edge=ms(one,tick);kind='next_presentation'
        else:
            kind=tm['end_basis']
            need(kind in ('frame_duration','stream_duration'),'UNVERIFIED_LAST_DURATION')
            tick=int(tm['end_tick'])
            if kind=='frame_duration':
                last=idx[end-1]
                need(last.duration and last.duration>0 and tick==last.effective_pts+last.duration,'LAST_FRAME_DURATION')
            else:
                need(tick==cap['meta']['start_pts']+cap['meta']['duration_ts'],'STREAM_DURATION')
            edge=ms(one,tick)
        requested=edge if explicit is None else Q(str(explicit))
        need(requested<=edge and abs(requested-Q(str(sel['end_ms'])))<=Q(1,1000000),'CROP_END')
    return dict(end_ms=str(requested),exclusive_tick=str(tick),basis=kind if explicit is None else 'explicit_ms',
                index=cap['hashes']['frames.bin'])
def anchors(left,last,times,stop,blocked):
    candidates=[i for i in range(left,last) if i not in blocked]
    need(candidates,'NO_CLEAN_SAMPLE')
    middle=min(candidates,key=lambda n:(abs(2*times[n]-times[left]-stop),n))
    return [candidates[0],middle,candidates[-1]]
def adjust(one,rows,proof):
    lo=one['selection']['start_frame'];hi=one['selection']['end_frame']
    times={v['source_frame']:ms(one,v['effective_pts']) for v in rows}
    need(list(times)==list(range(lo,hi)),'DISCONTINUOUS_CLOCK')
    times[hi]=Q(proof['end_ms'])
    need(all(times[i]<=times[i+1] for i in range(lo,hi)),'CLOCK_REVERSED')
    return times

