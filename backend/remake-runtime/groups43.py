"""Partition by original shot. One seed belongs to one chain for the whole selection."""
from engine.common.serialization import digest,file_digest,write_json
from engine.common.errors import check_cancel
from collections import Counter
from bisect import bisect_right
from pathlib import Path
import json
def need(cond,why):
    if not cond:raise ValueError('R43_GROUP_'+why)
def partition(one,targets):
    ids=set();groups=[];group=[];ordered=[]
    limits=[one['selection']['start_frame'],*one['cuts'],one['selection']['end_frame']]
    for t in targets:
        k=t['source_frame'];ident=t['track_id']
        need(ident not in ids and type(k) is int and limits[0]<=k<limits[-1],'SEED')
        ids.add(ident)
        shot=bisect_right(limits,k)-1
        need(one['shots'][shot]['start_frame']==limits[shot] and one['shots'][shot]['end_frame']==limits[shot+1],'RANGE')
        ordered.append((shot,k,ident,t))
    for shot,k,ident,t in sorted(ordered):
        if len(group)==32:groups.append(group);group=[]
        group.append(t)
    if group:groups.append(group)
    need(sum(map(len,groups))==len(ids) and all(len(g)<=32 for g in groups),'PARTITION')
    return groups
def batch_auto(p,targets,seq):
    selected={t['track_id']for t in targets}
    rows=[]
    for original in p['shots']:
        s=dict(original)
        if s['status']=='candidate' and s['target']['track_id'] not in selected:
            s.update(status='other_batch',reason='outside_owner_group',target=None)
        rows.append(s)
    need([s['target']for s in rows if s['status']=='candidate']==targets,'PROPOSAL_MISMATCH')
    return dict(p,shots=rows,targets=targets,group=dict(sequence=seq,parent=digest(p),scope='only_this_group'))
def index_group(root,meta,one,rows,cancel=None):
    def checked(folder,k,h):
        f=folder/k
        need(f.resolve()==f and f.is_relative_to(folder) and f.stat().st_nlink==1 and file_digest(f,cancel)==h,'BLOCK_CHANGED')
        return json.loads(f.read_bytes())
    lo,hi=(one['selection'][k] for k in ('start_frame','end_frame'))
    cuts=[lo,*one['cuts'],hi]
    ids={};slots=Counter();localized=Counter();replay=Counter()
    for seq,g in enumerate(meta['groups']):
        group=root/('part-'+str(seq))
        selection=checked(group,'C42-selection.json',g['ticket'])
        need(selection['side']==meta['side'] and selection['origin']==meta['origin'] and
             selection['binding_digest']==meta['binding_digest'] and selection['result_digest']==digest(one)
             and selection['source_id']==one['sha256'] and selection['selection']==one['selection'],'TICKET')
        expected={t['track_id']:t for t in selection['targets']}
        need(0<len(expected)==len(selection['targets'])<=32 and list(expected)==g['ids'],'SELECTION')
        for key,t in expected.items():
            seed=t['source_frame'];s=bisect_right(cuts,seed)-1
            need(key not in ids and lo<=seed<hi,'OWNER')
            ids[key]=dict(group=seq,shot=s,start=seed,end=cuts[s+1],roi=t['roi_xywh'])
        folder=group/'C42';chain=checked(folder,'index.json',g['index'])
        need(chain['side']==meta['side'] and chain['terminal_proof']==g['terminal'] and
             digest(selection)==chain['selection_digest'] and chain['binding_digest']==meta['binding_digest'],'CHAIN')
        pos=lo
        for block in chain['entries']:
            check_cancel(cancel,'43_merge')
            packet=checked(folder,block['file'],block['sha256'])
            l,r=block['core']
            need(pos==l<r<=hi and packet['motion']['segment']['core']==[l,r] and packet['proof_digest']==block['digest'],'CORE')
            for i,obs,val in zip(range(l,r),packet['motion']['frames'],packet['replay'],strict=True):
                need(i==obs['source_frame']==val['source_frame'] and rows[i-lo]['pts']==obs['pts']==val['pts'] and
                     rows[i-lo]['effective_pts']==obs['effective_pts']==val['effective_pts'],'SLOT_CLOCK')
                by_track={item['track_id']:item for item in obs['observations']}
                need(len(by_track)==len(obs['observations']) and set(by_track)<=set(expected),'UNOWNED_TRACK')
                xy={item['track_id'] for item in val['layers'] if all(item['values'][k] is not None for k in ('x','y'))}
                for ident in expected:
                    span=ids[ident]
                    if span['start']<=i<span['end']:
                        slots[ident]+=1
                        if by_track.get(ident,{}).get('screen_xywh') is not None:localized[ident]+=1
                        if ident in xy:replay[ident]+=1
            pos=r
        need(pos==hi,'TAIL')
    need(set(ids)=={t['track_id']for t in meta['targets']} and len(ids)==len(meta['targets']),'TARGET_GAP')
    for t in meta['targets']:
        k=t['track_id'];row=ids[k]
        need(row['start']==t['source_frame'] and row['roi']==t['roi_xywh'] and slots[k]==row['end']-row['start'],'SLOT_GAP')
        row.update(expected_slots=slots[k],localized=localized[k],xy=replay[k],unknown=slots[k]-localized[k],identity_verified=False)
    coverage=0;end=lo
    for x in sorted(ids.values(),key=lambda z:z['start']):
        coverage+=max(0,x['end']-max(end,x['start']));end=max(end,x['end'])
    return dict(by_track=ids,frames=hi-lo,targetless_frames=hi-lo-coverage,targets=len(ids),owned_target_slots=sum(slots.values()),localized=sum(localized.values()),
                xy=sum(replay.values()),unmeasured=sum(slots.values())-sum(localized.values()),missing_owners=0,duplicate_owners=0,
                missing_core_slots=0,source_id=one['sha256'],side=meta['side'],input_digest=digest(one),identity_verified=False,score=None)
def run_groups(single,mod,side,one,rows,clock,sel,pairs,a,proof,reader,producers,automatic,supplied,folder,n,pad,cancel):
    targets=automatic['targets'] if automatic is not None else supplied
    batches=partition(one,targets)
    meta=dict(schema_version='wsyh.motion_groups.43',side=side,origin='auto_candidate' if automatic is not None else 'provided',
              source_id=one['sha256'],selection=one['selection'],index_digest=proof['index_digest'],input_digest=proof['result_digest'],
              parent=digest(automatic if automatic is not None else supplied),targets=targets,groups=[])
    group=folder/'batches43';group.mkdir()
    for i,items in enumerate(batches):
        check_cancel(cancel,'43_group')
        dest=group/('part-'+str(i));dest.mkdir()
        source=batch_auto(automatic,items,i) if automatic is not None else None
        r=single(mod,side,one,rows,clock,sel,pairs,a,proof,reader,producers,source,None,
                 None if source is not None else items,dest,n,pad,cancel)
        need(r.get('terminal_proof') and r['origin']==meta['origin'] and r['binding_digest']==meta.setdefault('binding_digest',r['binding_digest']),'SEAL')
        meta['groups'].append(dict(ids=[t['track_id'] for t in items],ticket=file_digest(dest/'C42-selection.json',cancel),
                                    index=r['index_sha256'],terminal=r['terminal_proof'],selection=r['selection_digest']))
    merged=index_group(group,meta,one,rows,cancel)
    record=dict(meta,merged=merged)
    write_json(group/'index.json',record)
    return dict(status='measured' if merged['unmeasured']==0 and not merged['targetless_frames'] and merged['xy']==merged['owned_target_slots'] else 'partial',
        origin=meta['origin'],side=side,targets=len(targets),frames=len(rows),file='batches43/index.json',identity_approved=False,
        groups=[len(q)for q in batches],index_sha256=file_digest(group/'index.json',cancel),
        owner_digest=digest(merged),counts={k:v for k,v in merged.items()if k!='by_track'})
def consume(side):
    v=side.summary.get('vision42') or {}
    motion=v.get('04_05',{})
    if not motion.get('groups'):return None
    key=v['folder']+'/batches43/index.json'
    d=side.read(key)
    need(side.roster[key]==motion['index_sha256'] and d['source_id']==side.ev.source.raw['sha256'] and
        d['index_digest']==digest(side.refs),'DETACHED_MOTION')
    if d['origin']=='auto_candidate':
        p=side.read('proposals.json')
        need(digest(p)==d['parent'] and p['targets']==d['targets'],'FOREIGN_PROPOSALS')
    result=index_group((side.root/key).parent,d,side.ev.source.raw,side.refs)
    need(result==d['merged'] and digest(result)==motion['owner_digest'],'MERGE_REPLAY')
    return result

