"""Only frozen 01 decodes. A size-limited, job-local pixel file is shared by all consumers."""
from guard import *
from contextlib import closing
import numpy as np
from engine import media
from engine.pipeline import AnalysisSession
from engine.common.timebase import MediaClock
from engine.common.models import AnalysisRequest
from engine.common.serialization import digest, file_digest, write_json
from engine.common.jobs import publish
from engine.common.errors import check_cancel

def require(ok,code):
    if not ok: raise ValueError(code)

def verify(one,rows,clock,sel):
    a,b=sel.frames.start,sel.frames.end
    require(clock.summary()==one['timeline'] and sel.to_dict()==one['selection'],'CLOCK_CHANGED')
    require(len(rows)==b-a==one['stats']['frames'],'MISSING_SLOT')
    require(all(clock.ref(i,sel)==row for i,row in enumerate(rows,a)),'INDEX_MISMATCH')
    edges=[a,*one['cuts'],b]
    require(all(x<y for x,y in zip(edges,edges[1:])) and
            [(s['start_frame'],s['end_frame']) for s in one['shots']]==list(zip(edges,edges[1:])),'SHOT_GAP')
    require(all(int(e['effective_pts'])==clock.tick(e['frame']) if 'effective_pts' in e else
                e['pts']==rows[e['frame']-a]['pts'] for e in one['boundaries']),'CUT_PTS_MISMATCH')

class Capture(AnalysisSession):
    def _measure_pixels(self,folder,pixels,start,expected,*,source_end=True):
        self.shape=None
        self.stored=0
        cap=self.cap
        def tap():
            with closing(pixels) as it, self.spool.open('wb') as f:
                for number,t,image in it:
                    # Whole-file host budget. Never finish a partial capture.
                    require(0 <= number < 72000, 'FRAME_LIMIT')
                    if cap and self.stored+image.nbytes<=cap:
                        require(self.shape in (None,image.shape) and start+ self.stored//image.nbytes==number,'RASTER_ORDER')
                        self.shape=image.shape
                        f.write(image.tobytes())
                        self.stored+=image.nbytes
                    yield number,t,image
        super()._measure_pixels(folder,tap(),start,expected,source_end=source_end)

def stage(path,dest,params,want,job):
    req=AnalysisRequest(path,use_cache=False,cache_dir=job.work/'disabled',images='none',**params)
    identity=dict(source=file_digest(path,job.cancelled),settings=params,engine=FROZEN)
    resumed=dest.exists()
    if not resumed:
        with publish(dest,before_commit=lambda:check_cancel(job.cancelled,'publish')) as d:
            s=Capture(req,job)
            s.cap=min(2048,max(0,free()[2]-2048))<<20 if want else 0
            s.spool=d/'shared.bgr'
            with s.timeline() as (clock,sel):
                raw=s.result(clock,sel)
                m=s.measurements(clock,sel)
                raw['warnings'].extend(m.pop('warnings',[]))
                raw.update(m)
                raw.update(settings={**req.settings(),'images':'none','image_edge':req.image_edge},images={})
                s.finish(raw,clock,sel,d)
                shutil.copyfile(clock.index.path,d/'frames.bin')
                require(raw['sha256']==identity['source'],'SOURCE_CHANGED')
                complete=bool(s.shape and s.stored==sel.frames.length*int(np.prod(s.shape)))
                if not complete:s.spool.unlink(missing_ok=True)
                save(d/'capture.json',dict(identity=identity,meta=s.meta,shape=s.shape if complete else None,
                    hashes={p.name:file_digest(p,job.cancelled) for p in d.iterdir() if p.is_file()}))
            s.verify_source()
    mark=load(dest/'capture.json')
    require(identity==mark['identity'] and all((dest/key).resolve().parent==dest and
        file_digest(dest/key,job.cancelled)==value for key,value in mark['hashes'].items()),'STALE_STAGE')
    one=load(dest/'result.json')
    from engine.common.versions import runtime_info
    require(one['versions']==runtime_info() and one['sha256']==identity['source'],'VERSION_CHANGED')
    rows=[json.loads(line) for line in (dest/'frame_index.jsonl').read_text('utf8').splitlines()]
    with media.FrameIndex(dest/'frames.bin',mark['meta']) as idx:
        clock=MediaClock(idx,mark['meta'],job.cancelled)
        sel=clock.select(**req.selection())
        verify(one,rows,clock,sel)
        audit=dict(resumed=resumed,index=mark['hashes']['frame_index.jsonl'],result=mark['hashes']['result.json'],
                   raw_sha256=mark['hashes'].get('shared.bgr'),decode_route=one['decode_route'],
                   index_passes=int(one['decode_route']!='stream'),pixel_passes=one['stats']['decoder_starts'],
                   store_bytes=(dest/'shared.bgr').stat().st_size if mark['shape'] else 0,
                   additional_decodes=[],reads=[],timings_s=one['timings_s'])
        def pairs(reason):
            a,b=sel.frames.start,sel.frames.end
            t=time.perf_counter()
            if mark['shape']:
                shape=tuple(mark['shape'])
                size=int(np.prod(shape))
                with (dest/'shared.bgr').open('rb') as f:
                    for i in range(a,b):
                        check_cancel(job.cancelled,'frames')
                        yield i,np.frombuffer(f.read(size),dtype=np.uint8).reshape(shape)
                audit['reads'].append(dict(reason=reason,frames=b-a,elapsed_including_consumers_s=time.perf_counter()-t))
            else:
                decode=0
                with closing(media.iter_frames(path,mark['meta'],idx,long_edge=req.long_edge,start=a,end=b,
                                               cancel=job.cancelled)) as it:
                    for i in range(a,b):
                        t0=time.perf_counter()
                        j,pic=next(it)
                        decode+=time.perf_counter()-t0
                        require(i==j,'FRAME_ORDER')
                        yield j,np.frombuffer(pic.tobytes(),dtype=np.uint8).reshape(pic.shape)
                    require(next(it,None) is None,'EXTRA_FRAME')
                audit['additional_decodes'].append(dict(reason='store_limit: '+reason,frames=b-a,decode_s=decode))
        yield one,rows,clock,sel,pairs,audit
    require(file_digest(path,job.cancelled)==identity['source'],'SOURCE_CHANGED')

def chunks(rows,pixels,core,overlap):
    lo=rows[0]['source_frame']
    hi=lo+len(rows)
    buf={}
    seen=lo
    with closing(pixels) as it:
        for a in range(lo,hi,core):
            b=min(a+core,hi)
            left,right=max(lo,a-overlap),min(hi,b+overlap)
            for i in list(buf):
                if i<left:del buf[i]
            while seen<right:
                i,p=next(it)
                require(i==seen and not p.flags.writeable,'SHARED_FRAME_ID')
                buf[i]=p
                seen+=1
            yield (a,b),rows[left-lo:right-lo],[buf[i] for i in range(left,right)]
        require(next(it,None) is None,'EXTRA_SLOT')

