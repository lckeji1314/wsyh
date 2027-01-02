"""Select the same-side B42 background channel independently of the comparison score."""
from pathlib import Path
import json
from collections import Counter
from guard import load
from engine.common.errors import check_cancel
from engine.common.serialization import digest,file_digest,write_json
from timing51 import need
def member(root,k,mark,cancel):
    p=root/k
    need(p.resolve()==p and p.is_relative_to(root) and p.stat().st_nlink==1 and file_digest(p,cancel)==mark,'STALE_CHANNEL')
    return p
def legacy_steps(root,one,summary,cancel):
    # A local projection is only a disagreement witness, never a replacement source.
    if not (root/'vision/windows.json').exists():return
    table=load(root/'vision/windows.json')
    for part in table['records']:
        check_cancel(cancel,'camera51')
        c=load(member(root/'vision',part['file'],part['sha256'],cancel))['03'].get('data')
        if not c:continue
        need(c['source_id']==one['sha256'] and c['stream_index']==summary['stream']
             and c['time_base']==summary['time_base'] and c['display_size_wh']==[one['media']['width'],one['media']['height']]
             and c['coordinate_system']=='display_xy_right_down_cw' and c['direction_reference']=='background','CHANNEL_MISMATCH')
        l,r=part['core']
        for x in c['steps']:
            if l<=x['source_frame']<r:yield x
def adopt(before,current,method):
    if current['status']!='measured':return current['status'],current.get('reason')
    if before and before['status']=='measured' and set(before['directions'])!=set(current['directions']):
        if method not in ('distributed_static_background','perimeter_lk','outer_flow_interior_check','outside_model'):
            return 'unknown','UNRESOLVED_MODEL_CONFLICT'
    return 'measured',None
def select(root,summary,cancel):
    one=load(root/'01/result.json')
    v=summary.get('vision42',{})
    need(v.get('proof_digest') and v.get('02',{}).get('eligible') and '03' in v,'B42_NOT_APPLICABLE')
    folder=root/v['folder']
    need(folder.resolve()==folder and folder.parent==root,'UNBOUND_SIDE')
    x=load(folder/'summary.json');p=x.pop('proof_digest')
    need(p==v['proof_digest']==digest(x) and x['03']==v['03'] and x['02']==v['02'] and
         x['side']==('reference' if root.name=='input' else 'rendered'),'WRONG_SIDE')
    idx=load(member(folder,x['03']['file'],x['03']['index_sha256'],cancel))
    seal=idx['seal'];header=seal['header']
    tr=load(member(folder,x['02']['file'],x['02']['sha256'],cancel))['report']
    need(idx['seal_digest']==digest(seal)==x['03']['seal_digest'] and
        header['source_id']==one['sha256']==summary['source_id'] and header['stream_index']==summary['stream']
        and header['time_base']==summary['time_base'] and header['selection']==summary['selection']==one['selection']
        and header['result_digest']==digest(one) and header['transition_digest']==digest(tr)
        and header['source_range']==[one['selection']['start_frame'],one['selection']['end_frame']]
        and header['algorithm_version']==x['03']['version']=='camera03-cpu-0.4.2'
        and header['display_size_wh']==[one['media']['width'],one['media']['height']]
        and header['analysis_size_wh']==tr['analysis_size_wh'] and header['direction_reference']=='background'
        and header['coordinate_system']=='display_xy_right_down_cw' and header['mask_policy']=='top_level_and_01'
        and all(header[k]==value==tr[k] for k,value in x['binding'].items()),'B42_UNBOUND')
    masks={n for l,r in tr['exclude_pair_end_frames'] for n in range(l,r)}
    need(set(one['cuts'])<=masks,'MISSING_CUT_MASK')
    def methods():
        for n,block in enumerate(idx['blocks']):
            payload=load(member(folder/'B42',block['file'],block['digest'],cancel))
            need(payload['sequence']==n and payload['stream_id']==seal['stream_id'],'SEQUENCE')
            for item in payload['steps']:yield item
    old=iter(legacy_steps(root,one,summary,cancel));prior=next(old,None)
    counts=Counter();directions=Counter();overrides=[];methods_seen=Counter()
    refs=member(root,'01/frame_index.jsonl',summary['decode']['index'],cancel)
    intervals=member(folder/'B42','intervals.jsonl',idx['intervals'],cancel)
    with intervals.open('rb') as f,refs.open('rb') as g:
        for row,reference,raw in zip(f,g,methods(),strict=True):
            check_cancel(cancel,'camera51')
            obs=json.loads(row);ref=json.loads(reference)
            i=obs['source_frame']
            need(all(obs[k]==ref[k]==raw[k] for k in ('source_frame','effective_pts','pts')) and
                all(obs[k]==header[k] for k in ('source_id','stream_index','time_base','source_range','display_size_wh',
                       'analysis_size_wh','coordinate_system','matrix_convention','algorithm_version','implementation_sha256'))
                and obs['seal_digest']==idx['seal_digest'] and (i not in masks or obs['status']!='measured')
                and raw['status']==obs['status'] and raw['directions']==obs['directions'],'B42_ROW_MISMATCH')
            while prior and prior['source_frame']<i:prior=next(old,None)
            matched=prior if prior and prior['source_frame']==i else None
            if matched:need(matched['pts']==ref['pts'] and matched['effective_pts']==ref['effective_pts'],'CROSS_CLOCK')
            method=(raw.get('evidence') or {}).get('method')
            status,reason=adopt(matched,obs,method)
            counts[status]+=1
            if status!=obs['status']:overrides.append(dict(frame=i,reason=reason))
            if status=='measured':
                directions.update(obs['directions']);methods_seen[method or 'unspecified']+=1
    need(sum(counts.values())==summary['frames'],'B42_COUNT')
    status='unknown' if not counts['measured'] else ('partial' if counts['unknown'] else 'measured')
    decision=intervals
    if overrides:
        # Exclude disputed matrices without discarding independent measured pairs.
        rejected={x['frame'] for x in overrides}
        decision=root/'camera51_intervals.jsonl'
        tainted=set()
        with intervals.open('rb') as source,decision.open('wb') as dest:
            for raw_line in source:
                check_cancel(cancel,'camera51')
                record=json.loads(raw_line)
                if record['source_frame'] in rejected:
                    tainted.add(record.get('anchor_frame'))
                    record.update(status='unknown',reason='UNRESOLVED_MODEL_CONFLICT',directions=['unknown'],
                        background_transform=None,cumulative_transform=None,shift_xy_px=None,scale=None,
                        rotation_deg=None,confidence=None,rms_displacement_px=None,intensity_px_s=None,
                        intensity_status='unknown',overlap_polygon_display_xy=None)
                if record.get('anchor_frame') in tainted:
                    record.update(cumulative_transform=None,cumulative_status='upstream_conflict')
                dest.write((json.dumps(record,allow_nan=False,separators=(',',':'))+'\n').encode())
        need(file_digest(intervals,cancel)==idx['intervals'],'B42_SOURCE_DRIFT')
    return dict(schema_version='wsyh.camera.selection.51',version=header['algorithm_version'],status=status,source=header['source_id'],
          stream=header['stream_index'],time_base=header['time_base'],selection=header['selection'],coordinate_system=header['coordinate_system'],
          matrix_convention=header['matrix_convention'],analysis_size=header['analysis_size_wh'],display_size=header['display_size_wh'],
          index_sha256=x['03']['index_sha256'],binding=x['binding'],transition_digest=header['transition_digest'],
          receipt=p,seal_digest=idx['seal_digest'],methods=dict(methods_seen),directions=dict(directions),counts=dict(counts),
          raw_intervals_sha256=idx["intervals"],intervals=decision.relative_to(root).as_posix() if status!='unknown' else None,sha256=file_digest(decision,cancel),conflicts=overrides,
          reason='UNRESOLVED_MODEL_CONFLICT' if overrides else 'NO_SUPPORTED_BACKGROUND' if status=='unknown' else None,
          adopted=status!='unknown',used_for_score=False)
def publish(folder,obj,job):
    for label,side in obj['sides'].items():
        old=side['modules'].get('03',{})
        if old.get('code')=='NOT_REQUESTED' or not old.get('file'):continue
        root=folder/label
        try:
            chosen=select(root,side,job.cancelled)
        except (KeyError,ValueError,TypeError,IndexError,OSError) as exc:
            if isinstance(exc,InterruptedError):raise
            chosen=dict(status='unknown',version=None,intervals=None,reason=str(exc)[:92],adopted=False,used_for_score=False)
        write_json(root/'camera51.json',chosen)
        side['camera_compatibility']=old
        record=dict(status=chosen['status'],version=chosen['version'],file='camera51.json',sha256=file_digest(root/'camera51.json'),
                    code=chosen['reason'],route='B42_verified' if chosen['adopted'] else 'review',ranges=old.get('ranges'))
        side['modules']['03']=record
        if label=='input':
            obj['modules']['03']=dict(record,file='input/camera51.json')
            obj['applied']['03']=dict(algorithm=chosen['version'],route=record['route'])

