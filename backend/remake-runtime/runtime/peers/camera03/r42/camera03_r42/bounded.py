"""Global ordered measurement with bounded lookback and chained output blocks.

Nothing is published as a complete track until the caller verifies finish().
No decoder, filesystem spool, deserialization of executable objects or disk I/O.
"""
from collections import Counter
from copy import deepcopy
from dataclasses import dataclass, field
from engine.common.errors import check_cancel
from engine.common.serialization import digest
from .contract import require
from .stream import CameraStream, LOOKBACK, MAX_WINDOW, VERSION, implementation
from .trajectory import annotate_jitter


def _identity(s):
    return dict(algorithm_version=VERSION,implementation_sha256=s.code,**s.expected,
                transition_digest=s.a_digest,drift_review=s.drift_review,proposal_digest=s.proposal_digest,
                source_id=s.cfg.source,stream_index=s.cfg.stream,time_base=s.cfg.base,
                source_range=[s.cfg.start,s.cfg.end],lookback=LOOKBACK)


def _copy(job):
    # Share immutable source metadata only. Hashlib contexts must be cloned
    # explicitly; a resumed stream checks the complete original SHA-256.
    s=job._stream
    memo={id(obj):obj for obj in (s.result,s.a,s.cfg,s.events)}
    for h in (s.hasher.refs,s.hasher.pixels):
        memo[id(h)]=h.copy()
    if s.cancel is not None:
        memo[id(s.cancel)]=None
    return deepcopy(job,memo)


@dataclass(frozen=True)
class Checkpoint:
    """Trusted in-process snapshot at a fully accepted input core."""
    cursor: dict
    _state: object=field(repr=False,compare=False)


class BoundedCamera:
    """Use a single immutable global A (or explicitly 01-only) per selection."""
    def __init__(self,result,*,transitions=None,expected=None,cancel=None,drift_review=True,proposals=None):
        self._stream=CameraStream(result,transitions=transitions,expected=expected,
                                  cancel=cancel,drift_review=drift_review,proposals=proposals)
        self._state=None
        self._last_clock=None
        self._pending=None
        self._counts=Counter(measured=0,unknown=0,not_applicable=0)
        self._rejected=Counter()
        self._strong=0
        self._valid=0
        self._peak=0
        self._count=0
        self._start=self._stream.cfg.start
        self._id=digest(_identity(self._stream))
        self._head=self._id

    def cursor(self):
        """JSON-safe restart receipt. A process restart must replay the prefix."""
        s=self._stream
        require(not s.closed,'No cursor on a closed or failed stream')
        return dict(stream_id=self._id,sequence=self._count,chain=self._head,
                    next_core=s.next,next_output=self._start,
                    prefix=s.hasher.finish(s.source_hash))

    def checkpoint(self):
        return Checkpoint(self.cursor(),_copy(self))

    @classmethod
    def resume(cls,snapshot,*,expected,cancel=None):
        require(isinstance(snapshot,Checkpoint),'Expected an in-process checkpoint')
        obj=_copy(snapshot._state)
        s=obj._stream
        require(s.code==implementation() and digest(s.result)==s.source_hash
                and digest(s.a)==s.a_digest and obj.cursor()==snapshot.cursor
                and digest(_identity(s))==obj._id,'Stale checkpoint')
        require(all(expected.get(k)==v for k,v in s.expected.items()) and
                expected.get('transition_digest',s.a_digest)==s.a_digest and
                expected.get('proposal_digest')==s.proposal_digest and
                expected.get('implementation_sha256',s.code)==s.code,'Different restart identity')
        s.cancel=cancel
        check_cancel(cancel,'camera03_resume')
        return obj

    @classmethod
    def replay(cls,result,prefix,cursor,**kwargs):
        """Re-hash and recompute only the committed prefix, without publishing it."""
        obj=cls(result,**kwargs)
        require(obj._id==cursor['stream_id'],'Different replay identity')
        for w in prefix:
            obj.push(w)
        require(obj.cursor()==cursor,'Different prefix, layout or clock')
        return obj

    def push(self,window):
        s=self._stream
        try:
            require(window.get('result') is None and window.get('transitions') is None,
                    'Bounded mode needs one global mask, not projected local decisions')
            receipt=s.push(window)
            self._peak=max(self._peak,len(s.track))
            n=max(0,len(s.track)-LOOKBACK)
            return self._drain(n,receipt,False)
        except BaseException:
            s.closed=True
            raise

    def _drain(self,n,receipt,tail):
        s=self._stream
        rows=s.track[:n]
        del s.track[:n]
        s.origin+=n
        self._state,self._last_clock=s._format(rows,self._state,self._last_clock)
        if self._pending is not None:
            rows.insert(0,self._pending)
        # One extra finalized row is required for the local jitter residual.
        annotate_jitter(rows)
        self._pending=rows.pop() if rows and not tail else None
        for r in rows:
            self._counts[r['status']]+=1
            if r['status']=='measured':
                self._valid+=int(r['clock_status']=='measured')
                self._strong+=int(r['confidence']>=.8)
            elif r['status']=='unknown':
                self._rejected[r['reason']]+=1
        end=self._start+len(rows)
        block=dict(schema_version='wsyh.camera.block.v41',stream_id=self._id,
                   sequence=self._count,previous=self._head,source_range=[self._start,end],
                   window=receipt,steps=rows,drift_checks=s.checks,tail=tail)
        s.checks=[]
        s.windows.clear()
        s.guard.checks.clear()
        self._count+=1
        self._head=block['sha256']=digest(block)
        self._start=end
        return block

    def finish(self):
        """Return (last block, receipt). Include even empty blocks in verification."""
        s=self._stream
        observed=s._seal()
        tail=self._drain(len(s.track),None,True)
        require(self._start==s.cfg.end,'Incomplete block output')
        valid=self._counts['measured']
        eligible=valid+self._counts['unknown']
        summary=dict(eligible_pairs=eligible,clock_valid_pairs=self._valid,
                     measured_pairs=valid,coverage=valid/eligible if eligible else None,
                     confidence_ge_0_8=self._strong/eligible if eligible else None,
                     rejected=dict(self._rejected),peak_unfinalized_rows=self._peak)
        receipt=dict(schema_version='wsyh.camera.seal.v41',stream_id=self._id,
                     identity=_identity(s),header=s._header(observed),chain=self._head,
                     blocks=self._count,counts=dict(self._counts),quality=summary)
        receipt['sha256']=digest(receipt)
        return tail,receipt


def verify_blocks(seal,blocks,*,expected=None):
    """Verify all blocks against a trusted seal. Hashes check integrity, not authorship."""
    def checked(d):
        return digest({k:v for k,v in d.items() if k!='sha256'})==d['sha256']
    require(seal.get('schema_version')=='wsyh.camera.seal.v41' and checked(seal),'Bad seal')
    meta=seal['header']
    identity=seal['identity']
    head=digest(identity)
    require(head==seal['stream_id'] and meta['implementation_sha256']==implementation()
            and all(meta[k]==v for k,v in identity.items() if k not in ('lookback','drift_review')),
            'Inconsistent seal identity')
    if expected is not None:
        require(expected.get('proposal_digest')==meta.get('proposal_digest'),'Different foreground evidence')
        for k in ('result_digest','index_digest','pixel_digest'):
            require(meta[k]==expected[k],'Unexpected '+k)
        for k in ('transition_digest','implementation_sha256'):
            require(k not in expected or meta[k]==expected[k],'Unexpected '+k)
    first,stop=meta['source_range']
    next_core=first
    pos=first
    n=0
    counts=Counter(measured=0,unknown=0,not_applicable=0)
    for b in blocks:
        require(b['schema_version']=='wsyh.camera.block.v41' and b['stream_id']==seal['stream_id']
                and b['previous']==head and b['sequence']==n and checked(b),'Block mismatch')
        require(b['tail'] is (n==seal['blocks']-1),'Unexpected tail')
        if not b['tail']:
            lo,hi=b['window']['core']
            require(lo==next_core and lo<hi<=stop,'Broken input ownership')
            next_core=hi
        require(len(b['steps'])<=MAX_WINDOW and b['source_range']==[pos,pos+len(b['steps'])],
                'Wrong emitted range')
        for r in b['steps']:
            require(r['source_frame']==pos,'Missing or duplicated row')
            counts[r['status']]+=1
            pos+=1
        head=b['sha256']
        n+=1
    require(n==seal['blocks'] and pos==next_core==stop and head==seal['chain']
            and dict(counts)==seal['counts'],'Incomplete output')
    return True
