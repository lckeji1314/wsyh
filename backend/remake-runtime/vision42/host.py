"""A42 host clock capture. Caller owns the media lock, cancellation and process tree."""
import hashlib
import json
import os
from decimal import Decimal, ROUND_CEILING
from fractions import Fraction
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
from time import monotonic

from engine.common.errors import check_cancel
from engine.common.serialization import digest, file_digest, wire_tick
from engine.common.versions import runtime_info, tool_path

FILTER = 'scale=16:10:flags=area,format=rgb24,showinfo=checksum=0'
_INPUT = ['-protocol_whitelist', 'file', '-format_whitelist',
          'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,flv,mpegts,mpeg,ogg']


def _check(ok, code):
    if not ok:
        raise ValueError(code)


def _command(name, args, work, limit_s, cancel):
    """Keep diagnostic text off pipes. No shell, one thread, finite time."""
    check_cancel(cancel, 'host_clock')
    started=monotonic()
    stdout=work/(name+'.out')
    stderr=work/(name+'.err')
    with stdout.open('xb') as so, stderr.open('xb') as se:
        p=subprocess.Popen([str(tool_path(name)),*args], cwd=work, stdin=subprocess.DEVNULL,
            stdout=so, stderr=se, creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
        try:
            while p.poll() is None:
                check_cancel(cancel,'host_clock')
                if monotonic()-started > limit_s:
                    raise TimeoutError('A42_CLOCK_TIMEOUT')
                try:
                    p.wait(.10)
                except subprocess.TimeoutExpired:
                    continue
            _check(p.returncode==0,'A42_HOST_DECODER_FAILED')
        finally:
            if p.poll() is None:
                p.kill()
                p.wait(5)
    check_cancel(cancel,'host_clock')
    return stdout,stderr


def capture_clock(path, one, clock, index_sha256, *, cancel=None, binding=None,
                  analysis_size=None, timeout_s=90):
    """Explicit opt-in only, inside the mainline worker. Never reads a peer's cache.

    For identical PTS, branch a single decode into a 16x10 host view and an
    analysis view and attest both ordinal streams. No inference from rate.
    """
    started=monotonic()
    # Host adaptation. Both supported platforms require the active media guard.
    import guard
    _check(guard.active, 'REQUIRE_GUARDED_MEDIA_WORKER')
    path=Path(path).absolute()
    _check(path.resolve()==path and path.is_file() and
           path.stat().st_size==one['media']['size_bytes']<=512*1024**2,'BAD_HOST_SOURCE')
    _check(file_digest(path,cancel)==one['sha256']==one['media']['source_id'],'HOST_CHANGED')
    _check(0<len(clock.index)<=72000 and 0<timeout_s<=600,'HOST_CAPTURE_BUDGET')
    _check(file_digest(clock.index.path,cancel)==index_sha256,'HOST_INDEX_DRIFT')
    versions=runtime_info()
    header=dict(versions)
    if one.get('schema_version')=='wsyh.clock_projection.43':
        header.update(scope='media_clock_only',shot_producer=one['cut_producer'],segmentation_digest=one['segmentation_digest'])
    _check(header==one['versions'],'HOST_RUNTIME_DRIFT')
    full=[wire_tick(s.pts) if s.pts is not None else None for s in clock.index]
    _check(None not in full and len(full)==one['timeline']['frames'],'HOST_CLOCK_INCOMPLETE')
    dup=[i for i in range(1,len(full)) if full[i]==full[i-1]]
    tmp=Path(os.environ['TMP']).resolve()
    with TemporaryDirectory(prefix='a42-',dir=tmp) as workdir:
        work=Path(workdir)
        probe,_=_command('ffprobe',['-v','error',*_INPUT,'-threads','1','-select_streams','v:0',
            '-show_entries','stream=index,time_base:format=duration','-of','json',str(path)],work,16,cancel)
        metadata=json.loads(probe.read_bytes())
        stream,=metadata['streams']
        index=stream['index']
        time_base=stream['time_base']
        _check(index==one['media']['stream_index'] and time_base==one['media']['time_base'],
               'FIRST_VIDEO_REQUIRED')
        duration=int((Decimal(metadata['format']['duration'])*1000).to_integral_value(rounding=ROUND_CEILING))
        _check(0<duration<=600000,'HOST_DURATION_LIMIT')
        args=['-hide_banner','-nostdin','-nostats','-loglevel','info',*_INPUT,'-threads','1',
              '-filter_threads','1','-filter_complex_threads','1','-i',str(path)]
        output=['-an','-sn','-dn','-threads','1','-vsync','0','-frames:v','72001','-f','rawvideo']
        if dup:
            _check(binding and analysis_size,'ORDER_PROOF_INPUT_REQUIRED')
            w,h=analysis_size
            _check(all(type(k) is int and 0<k<=768 for k in (w,h)) and
                   len(full)*w*h*3<=256<<20,'SPLIT_ORDER_STORAGE_LIMIT')
            filt=('[0:v:0]split=2[host][analysis];[host]'+FILTER+'[rgb];'
                  f'[analysis]scale={w}:{h}:flags=lanczos,setsar=1,setpts=N,format=bgr24[bgr]')
            bgr=work/'analysis.bgr'
            args+=['-filter_complex',filt,'-map','[rgb]',*output,'pipe:1',
                   '-map','[bgr]','-stats_enc_pre','pipe:2','-stats_enc_pre_fmt','PAIR {n} {ni} {ptsi} {tbi}',
                   *output,str(bgr)]
        else:
            args+=['-map_metadata','-1','-map','0:v:0','-vf',FILTER,*output,'pipe:1']
        thumbs,log=_command('ffmpeg',args,work,timeout_s,cancel)
        _check(log.stat().st_size<96<<20,'HOST_LOG_LIMIT')
        with log.open(encoding='utf8',errors='replace') as stream:
            bases=[]
            rows=[]
            ordinals=[]
            for line in stream:
                found=re.search(r'config in time_base:\s*(\d+/\d+)',line)
                if found:bases.append(found[1])
                found=re.search(r'\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:\s*([^\s]+)',line)
                if found:rows.append([int(found[1]),int(found[2]),found[3]])
                found=re.search(r'PAIR (\d+) (\d+) (-?\d+) (\d+/\d+)',line)
                if found:ordinals.append([int(found[1]),int(found[2]),int(found[3]),found[4]])
        _check(bases==[time_base] and len(rows)==len(full) and thumbs.stat().st_size==480*len(full),
               'HOST_CAPTURE_LENGTH')
        offset=Fraction(int(one['timeline']['origin_us']),1000000)/Fraction(time_base)
        _check(offset.denominator==1 and all(i==n and q==int(full[i])-offset
                    for i,(n,q,_) in enumerate(rows)), 'HOST_PTS_MISMATCH')
        observed=dict(schema_version='a02.host_clock.1',source_id=one['sha256'],stream_index=index,
              time_base=time_base,duration_ms=duration,size_bytes=path.stat().st_size,rows=rows,
              first_video=True,vsync=0,filter=FILTER,thumb_digest=file_digest(thumbs,cancel),
              log_digest=file_digest(log,cancel),ffprobe_build=versions['ffprobe']['build_id'],
              ffmpeg_build=versions['ffmpeg']['build_id'],index_sha256=index_sha256)
        if dup:
            _check(ordinals==[[i,i,q,time_base] for i,q,_ in rows] and
                   bgr.stat().st_size==len(rows)*w*h*3,'SPLIT_ORDER_MISMATCH')
            raster=hashlib.sha256()
            lo,hi=(one['selection'][k] for k in ('start_frame','end_frame'))
            previous=None
            distinct=[]
            with bgr.open('rb') as stream:
                for i in range(len(rows)):
                    check_cancel(cancel,'split_order')
                    raw=stream.read(w*h*3)
                    if lo<=i<hi:
                        raster.update(f'{i}:{(h,w,3)}:uint8:'.encode('ascii'))
                        raster.update(raw)
                    if i and full[i]==full[i-1] and raw!=previous:distinct.append(i)
                    previous=raw
            _check(raster.hexdigest()==binding['pixel_digest'],'SPLIT_PIXELS_CHANGED')
            observed['order_proof']=dict(schema_version='a02.split_order.1',source_id=one['sha256'],
                selection=one['selection'],stream_index=index,time_base=time_base,clock_digest=digest(observed),
                thumb_digest=observed['thumb_digest'],binding=binding,duplicate_tails=dup,
                different_images=distinct,full_count=len(rows),ordinal_digest=digest(ordinals))
    _check(file_digest(path,cancel)==one['sha256'] and
           file_digest(clock.index.path,cancel)==index_sha256,'SOURCE_OR_INDEX_DRIFT')
    return dict(clock=observed,full_pts=full,clock_digest=digest(observed),index_sha256=index_sha256,
                full_pts_digest=digest(full),elapsed_s=monotonic()-started,decoder_calls=1)

