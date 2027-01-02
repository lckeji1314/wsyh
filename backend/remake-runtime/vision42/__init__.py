"""R4.2 same-call vision handoff. Explicit producer lock and separate B42 block store."""
from collections import Counter
from pathlib import Path
import hashlib
import json
from time import perf_counter

from engine.common.errors import EngineError, check_cancel
from engine.common.serialization import digest, file_digest, write_json, wire_tick
from guard import FROZEN
from .pins import runtime, modules, need, save_runtime
from .host import capture_clock


def _receipt(one,rows,clock,sel,pairs,cancel):
    lo,hi=sel.frames.start,sel.frames.end
    need(len(rows)==hi-lo and one['selection']==sel.to_dict() and one['timeline']==clock.summary(),
         'R42_WRONG_SELECTION')
    need(one['sha256']==one['media']['source_id'] and one['versions']['implementation']==FROZEN
         and one['versions']['engine']=='0.1.3' and one['versions']['algorithm']=='01.15',
         'R42_UNSUPPORTED_PARENT')
    h=hashlib.sha256()
    shape=None
    for row,(i,image) in zip(rows,pairs,strict=True):
        check_cancel(cancel,'vision42')
        need(row['source_frame']==i and row==clock.ref(i,sel) and not image.flags.writeable
             and str(image.dtype)=='uint8' and image.ndim==3 and image.shape[2]==3,'R42_RASTER_SLOT')
        need(shape is None or image.shape==shape,'R42_RASTER_DIMENSIONS')
        shape=image.shape
        h.update(f'{i}:{image.shape}:{image.dtype}:'.encode('ascii'))
        h.update(memoryview(image).cast('B') if image.flags.c_contiguous else image.tobytes())
    return dict(result_digest=digest(one),index_digest=digest(rows),pixel_digest=h.hexdigest())


def _plan(api,one,rows,reconciled,proof,host,clock,cancel):
    chk=host['clock']
    points=[wire_tick(x.pts) if x.pts is not None else None for x in clock.index]
    need(host['full_pts']==points and digest(points)==host['full_pts_digest'] and
         host['clock_digest']==digest(chk) and host['index_sha256']==file_digest(clock.index.path,cancel)
         and host['index_sha256']==chk['index_sha256'],'R42_UNBOUND_CLOCK')
    expected=dict(**proof,clock_digest=host['clock_digest'],index_sha256=host['index_sha256'],
                  full_pts_digest=host['full_pts_digest'],reconciliation_digest=digest(reconciled))
    if 'order_proof' in chk:expected['order_digest']=digest(chk['order_proof'])
    converted=api.convert(one,rows,reconciled,clock=chk,full_pts=points,expected=expected,
                          selection_only=True,cancel=cancel)
    need(converted['evidence']['receipt']==expected and
         converted['evidence']['plan_digest']==digest(converted['plan']),'R42_PLAN_OUTPUT_CHANGED')
    return dict(**converted,expected=expected)


def _camera(api,one,rows,pairs,a,proof,n,pad,folder,automatic,cancel):
    target=folder/'B42'
    target.mkdir()
    expected=dict(proof,transition_digest=digest(a))
    if automatic is not None:
        expected['proposal_digest']=digest(automatic)
    cam=api.BoundedCamera(one,transitions=a,expected=expected,proposals=automatic,cancel=cancel)
    files=[]
    def keep(block):
        sequence=len(files)
        need(block['sequence']==sequence,'R42_CAMERA_SEQUENCE')
        path=target/(str(sequence)+'.json')
        write_json(path,block)
        files.append(dict(file=path.name,digest=file_digest(path,cancel),sequence=sequence,
                          source_range=block['source_range']))
    def get(i):
        check_cancel(cancel,'vision42')
        p=target/files[i]['file']
        need(p.resolve()==p and p.parent==target,'R42_BLOCK_LINK')
        data=p.read_bytes()
        need(hashlib.sha256(data).hexdigest()==files[i]['digest'],'R42_BLOCK_CHANGED')
        return json.loads(data)
    def reopen():
        for i in range(len(files)):yield get(i)
    for w in api.iter_windows(iter(rows),pairs('B42 camera'),core_size=n,overlap=pad):
        check_cancel(cancel,'camera42')
        keep(cam.push(w))
    tail,seal=cam.finish()
    keep(tail)
    reader=api.CameraReader(seal,reopen,expected=expected,seal_digest=digest(seal),get_block=get,cancel=cancel)
    need(reader.verify() is True,'R42_CAMERA_SEAL')
    lo,hi=one['selection']['start_frame'],one['selection']['end_frame']
    masks={i for l,h in a['exclude_pair_end_frames'] for i in range(l,h)}
    counts=Counter()
    with (target/'intervals.jsonl').open('x',encoding='utf8',newline='\n') as f:
        for row,obs in zip(rows,reader.iter_intervals(lo,hi),strict=True):
            k=row['source_frame']
            need(all(obs[t]==row[t] for t in ('source_frame','pts','effective_pts','time_base'))
                 and obs['pair_end_frames']==[k,k+1] and obs['source_id']==one['sha256']
                 and (k not in masks or obs['status']!='measured'),'R42_CAMERA_MASK_OR_CLOCK')
            counts[obs['status']]+=1
            f.write(json.dumps(obs,separators=(',',':'),ensure_ascii=False,allow_nan=False)+'\n')
    index=dict(schema_version='wsyh.r42.camera.index.1',seal=seal,expected=expected,
               seal_digest=reader.seal_digest,blocks=files,intervals=file_digest(target/'intervals.jsonl',cancel))
    write_json(target/'index.json',index)
    return reader,dict(file='B42/index.json',status='partial' if counts['unknown'] else 'measured',
                       version=seal['header']['algorithm_version'],blocks=len(files),slots=hi-lo,
                       counts=dict(counts),seal_digest=reader.seal_digest,index_sha256=file_digest(target/'index.json',cancel))


def _motion(mod,side,one,rows,clock,sel,pairs,a,proof,reader,producers,automatic,confirmed,supplied,folder,n,pad,cancel):
    api=mod['continuity04']
    camera=api.camera_from_blocks(reader.seal,reader.blocks,expected=reader.expected,transitions=a,
                 verify_blocks=reader.verify_blocks,seal_digest=reader.seal_digest,cancel=cancel)
    binding=api.bind_stream(one,proof,a,camera,producers)
    write_json(folder/'C42-binding.json',binding)
    use={}
    if confirmed is not None:
        use['confirmed']=confirmed
    elif supplied is not None:
        header={k:binding[k] for k in ('binding_digest','source_id','time_base','stream_index','selection',
                            'index_digest','pixel_digest','result_digest','display_size')}
        use['supplied']=dict(**header,side=side,status='supplied',targets=supplied)
    elif automatic is not None:
        use['automatic']=automatic
    else:
        return dict(status='unknown',code='NO_TARGETS',binding_digest=binding['binding_digest'])
    if len(next(iter(use.values()))['targets'])>32:
        if confirmed is not None:
            return dict(status='unknown',code='ORIGINAL_HUMAN_BATCH_RECEIPTS_REQUIRED',binding_digest=binding['binding_digest'])
        from groups43 import run_groups
        return run_groups(_motion,mod,side,one,rows,clock,sel,pairs,a,proof,reader,producers,
                          automatic,supplied,folder,n,pad,cancel)
    ticket=api.capture(side,one,binding,analysis_size=a['analysis_size_wh'],**use)
    tag=digest(ticket)
    write_json(folder/'C42-selection.json',ticket)
    result=dict(selection_digest=tag,origin=ticket['origin'],side=side,camera_digest=binding['camera_digest'],
                binding_digest=binding['binding_digest'],targets=len(ticket['targets']),identity_approved=False)
    if not ticket['targets']:return dict(result,status='unknown',code=ticket['reason'])
    target=folder/'C42'
    target.mkdir()
    windows=mod['camera03_r42'].iter_windows(iter(rows),pairs('C42 motion and curves'),core_size=n,overlap=pad)
    packets=api.iter_side(side,one,clock,sel,windows,transitions=a,camera=camera,binding=binding,
                          selection_receipt=ticket,selection_digest=tag,cancel=cancel)
    cursor=sel.frames.start
    entries=[]
    locations=xy=0
    identity=Counter()
    terminal=None
    for packet in packets:
        check_cancel(cancel,'vision42_motion')
        m=packet['motion']
        l,h=m['segment']['core']
        need(cursor==l<h<=sel.frames.end,'R42_MOTION_GAP')
        for j,(obs,replay) in enumerate(zip(m['frames'],packet['replay'],strict=True),l):
            ref=rows[j-sel.frames.start]
            need(obs['source_frame']==j==replay['source_frame'] and
                 obs['pts']==ref['pts']==replay['pts'] and obs['effective_pts']==ref['effective_pts'],
                 'R42_MOTION_SLOT')
            identity.update(x['identity_level'] for x in obs['observations'])
            locations+=int(any(x.get('screen_xywh') is not None for x in obs['observations']))
            xy+=int(any(x['values']['x'] is not None and x['values']['y'] is not None for x in replay['layers']))
        need(h-l==len(m['frames']) and ticket['targets']==m['targets'],'R42_MOTION_LENGTH')
        cursor=h
        terminal=packet['proof_digest']
        f=target/(str(l)+'.json')
        write_json(f,packet)
        entries.append(dict(core=[l,h],file=f.name,sha256=file_digest(f,cancel),digest=terminal))
    need(cursor==sel.frames.end and terminal is not None and m['segment']['final'],'R42_MISSING_TERMINAL')
    def reopen():
        for row in entries:
            p=target/row['file']
            data=p.read_bytes()
            need(p.resolve()==p and hashlib.sha256(data).hexdigest()==row['sha256'],'R42_STALE_LAYER_BLOCK')
            yield json.loads(data)
    need(mod['layers05'].verify_layer_segments(reopen(),terminal,cancel=cancel) is True,'R42_LAYER_CHAIN')
    need(reader.verify() is True and digest(ticket)==tag,'R42_PARENT_DRIFT')
    output=dict(result,status='measured' if min(locations,xy)==len(rows) else 'partial' if locations else 'unknown',
        localized_frames=locations,xy_replay_frames=xy,identity_levels=dict(identity),frames=len(rows),
        terminal_proof=terminal,windows=len(entries),file='C42/index.json',
        versions={'04':m['algorithm_version'],'05':packet['algorithm_version']})
    write_json(target/'index.json',dict(output,entries=entries))
    return dict(output,index_sha256=file_digest(target/'index.json',cancel))


def measure(one,rows,clock,sel,pairs,cfg,folder,*,side='reference',automatic=None,confirmed=None,
            supplied=None,host=None,cancel=None):
    """Run on a dedicated caller-owned path. No decoding unless host_plan is explicitly requested."""
    start=perf_counter()
    folder=Path(folder).absolute()
    need(folder.resolve()==folder and side in ('reference','rendered'),'R42_OUTPUT_OR_SIDE')
    folder.mkdir(parents=True,exist_ok=True)
    need(not any(folder.iterdir()),'R42_OUTPUT_NOT_EMPTY')
    need(sum(x is not None for x in (automatic,confirmed,supplied))<=1,'R42_MIXED_TARGET_ORIGINS')
    trial=cfg.get('vision42_trial') is True
    producer=runtime(trial)
    source_key=save_runtime(folder,producer)
    n,pad=cfg.get('window',96),cfg.get('overlap',48)
    need(type(n) is int and type(pad) is int and n>=4 and pad>=4 and n+2*pad<=192,'R42_WINDOW_BOUND')
    proof=_receipt(one,rows,clock,sel,pairs('A42 original receipt'),cancel)
    result=dict(schema_version='wsyh.main.vision.42',producer=producer,producer_digest=source_key,
                source_id=one['sha256'],selection=one['selection'],side=side,binding=proof,
                status='review',host_status='not_requested',acceptance_eligible=False)
    with modules(producer) as mod:
        api=mod.get('plan02')
        reconcile=(api or mod['transitions41']).reconcile
        z=reconcile(one,iter(rows),pairs('transition reconciliation'),binding=proof,core_size=n,overlap=pad,
                    discover=cfg.get('options',{}).get('discover',False),cancel=cancel)
        a,u=z['report'],z['audit']
        need(a['break_frames']==one['cuts']==u['confirmed_breaks'] and u['source_binding']==proof
             and u['report_digest']==digest(a) and u['projection_digest']==digest(z['projections'])
             and u['observation_digest']==digest(z['observations']) and not u['projection_conflicts']
             and u['frames_read']==len(rows),'R42_RECONCILIATION_CHANGED')
        prefix='A42.json' if api else 'A41.json'
        write_json(folder/prefix,z)
        result['02']=dict(file=prefix,version=a['algorithm_version'],eligible=u['eligible_for_joint_motion'],
                  status=u['status'],code=u['reasons'],receipt=digest(z),frame_count=len(rows),
                  route='plan02.reconcile' if api else 'transitions41.reconcile',
                  sha256=file_digest(folder/prefix,cancel))
        if cfg.get('host_plan') or host is not None:
            if not api:result.update(host_status='unavailable',host_code=producer['A']['reason'])
            else:
                try:
                    if host is None:
                        host=capture_clock(cfg['source_path'],one,clock,cfg['index_sha256'],cancel=cancel,
                            binding=proof,analysis_size=a['analysis_size_wh'],timeout_s=cfg.get('clock_timeout',90))
                    record=_plan(api,one,rows,z,proof,host,clock,cancel)
                    write_json(folder/'clock.json',host)
                    write_json(folder/'plan.json',record)
                    result.update(record,host_status='measured',host_decoder_calls=host.get('decoder_calls',0),
                                  host_elapsed_s=host.get('elapsed_s'),host_file='plan.json')
                except (OSError,EngineError,ValueError,KeyError,TypeError,ArithmeticError,TimeoutError) as exc:
                    if getattr(exc,'code',None) in ('CANCELLED','TIMEOUT'):raise
                    result.update(host_status='error',host_code=getattr(exc,'code',str(exc)[:100]))
        if not u['eligible_for_joint_motion']:
            result.update(status='partial',code='A_BARRIERS_REQUIRE_REVIEW')
        elif 'camera03_r42' not in mod:
            result.update(status='partial',code=producer['B']['reason'])
        else:
            reader,summary=_camera(mod['camera03_r42'],one,rows,pairs,a,proof,n,pad,folder,automatic,cancel)
            result['03']=summary
            if 'continuity04' not in mod:
                result.update(status='partial',code=producer['C']['reason'])
            else:
                files={k:digest(v) for k,v in producer.items() if k in ('A','A41','B','C','adapter')}
                result['04_05']=_motion(mod,side,one,rows,clock,sel,pairs,a,proof,reader,files,
                                     automatic,confirmed,supplied,folder,n,pad,cancel)
            need(reader.verify() is True,'R42_CAMERA_AFTER')
    check_cancel(cancel,'vision42_commit')
    need(runtime(trial)==producer and digest(one)==proof['result_digest']
         and digest(rows)==proof['index_digest'],'R42_DEPENDENCY_CHANGED')
    result['elapsed_s']=perf_counter()-start
    result['proof_digest']=digest(result)
    write_json(folder/'summary.json',result)
    return result
