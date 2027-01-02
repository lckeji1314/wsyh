"""Lazy verified B41/B42 blocks. No global list of matrices, no media I/O."""
from bisect import bisect_right
from copy import deepcopy
from fractions import Fraction
from types import SimpleNamespace
from pathlib import Path
import math
import numpy as np

from engine.common.errors import check_cancel
from engine.common.serialization import digest,file_digest
from . import geometry,trajectory
from .bounded import verify_blocks
from .contract import require,frame_number
from .stream import VERSION,MAX_WINDOW,implementation,PIN

PRIOR="a6cd67cd433733583f5d0f56a3b97351a464e4b931bca97d61c40fca02906eb7"
PROJECTOR="570cbd23d27801c847667bee4fd8a1433408457c1ddcb7ec934f9a1b2e265461"


class CameraReader:
    """Authenticate every block before first use. Keep one digest per block.

    The seal digest and expected inputs must be held independently by the caller.
    reopen() must yield all blocks from the beginning on each call.
    Optional get_block(i) avoids rescanning the prefix during random access.
    """
    def __init__(self,seal,reopen,*,expected,seal_digest,get_block=None,cancel=None,
                 legacy_verifier=None):
        self.seal=deepcopy(seal)
        self.seal_digest=seal_digest
        self.header=self.seal['header']
        self.expected=dict(expected)
        self._cancel=cancel
        self._reopen=reopen
        self._get=get_block
        self._legacy=None
        self._validate_identity()
        if self.header['algorithm_version']==VERSION:
            require(legacy_verifier is None,'Unexpected legacy producer')
            self._verify=verify_blocks
            self._producer=implementation()
        else:
            require(self.header['algorithm_version']=='camera03-cpu-0.4.1'
                    and callable(legacy_verifier),'Unsupported B producer')
            self._verify=legacy_verifier
            self._producer=PRIOR
        require(self.header['implementation_sha256']==self._producer,'Wrong B code')
        self._ends=[]
        self._signatures=[]
        def index():
            for block in self._reopen():
                check_cancel(self._cancel,'camera03_index')
                self._ends.append(block['source_range'][1])
                self._signatures.append(block['sha256'])
                yield block
        require(self._verify(self.seal,index(),expected=self.expected) is True,'Rejected block chain')
        self._start,self._end=self.header['source_range']

    @classmethod
    def from_background41(cls,native,*,expected,seal_digest,cancel=None):
        """Use an existing background41.Reader without changing its cached records."""
        obj=cls(native.seal,native.blocks,expected=expected,seal_digest=seal_digest,
                legacy_verifier=native.verify_blocks,cancel=cancel)
        obj._legacy=native
        return obj

    def _validate_identity(self):
        check_cancel(self._cancel,'camera03_read')
        require(digest(self.seal)==self.seal_digest,'Seal changed')
        h=self.header
        require(h['source_versions']['implementation']==PIN and
                h['source_versions']['engine']=='0.1.3' and h['source_versions']['algorithm']=='01.15'
                and h['schema_version']=='draft-03.1','Wrong source producer')
        required={'index_digest','result_digest','pixel_digest','transition_digest'}
        require(required<=self.expected.keys(),'Missing input or mask binding')
        for k in required|({'source_id','stream_index','time_base','source_range','implementation_sha256',
                            'algorithm_version','display_size_wh','analysis_size_wh'}&self.expected.keys()):
            require(type(h[k]) is type(self.expected[k]) and h[k]==self.expected[k],'Unexpected '+k)

    def _checked(self,i,b):
        check_cancel(self._cancel,'camera03_read_block')
        require(i<len(self._ends) and i==b['sequence'] and self._signatures[i]==b['sha256']
                and digest({k:v for k,v in b.items() if k!='sha256'})==b['sha256'],
                'Changed or misplaced camera block')
        return b

    def blocks(self):
        """Reopen every block, including empty warm-up and final blocks."""
        self._validate_identity()
        count=0
        for i,b in enumerate(self._reopen()):
            yield self._checked(i,b)
            count+=1
        require(count==len(self._ends),'Missing camera blocks')

    def verify_blocks(self,seal,blocks,*,expected=None):
        self._validate_identity()
        require(digest(seal)==self.seal_digest,'Different seal')
        if expected is not None:
            require(all(self.header[k]==expected[k] for k in
                     ('result_digest','index_digest','pixel_digest','transition_digest')),
                    'Different read receipt')
        return self._verify(seal,blocks,expected=expected or self.expected)

    def verify(self):
        return self.verify_blocks(self.seal,self.blocks(),expected=self.expected)

    def _range(self,lo,hi):
        self._validate_identity()
        require(self._start<=frame_number(lo)<frame_number(hi)<=self._end,'Invalid display interval')

    def iter_steps(self,lo,hi):
        """Stream global steps; never rebase a distant anchor to a slice boundary."""
        self._range(lo,hi)
        first=bisect_right(self._ends,lo)
        if self._get is not None:
            it=((i,self._get(i)) for i in range(first,len(self._ends)))
        else:
            it=enumerate(self._reopen())
        pos=lo
        for i,b in it:
            self._checked(i,b)
            if i<first:
                continue
            a,e=b['source_range']
            for item in b['steps'][max(0,lo-a):min(e,hi)-a]:
                check_cancel(self._cancel,'camera03_read_step')
                require(item['source_frame']==pos,'Gap or duplicate')
                pos+=1
                yield deepcopy(item)
            if pos==hi:
                break
        require(pos==hi,'Missing slice tail')

    def read(self,lo,hi):
        self._range(lo,hi)
        require(hi-lo<=MAX_WINDOW,'Use iter_steps for longer ranges')
        return list(self.iter_steps(lo,hi))

    def project(self,result,refs,pixels,transitions,*,projector=None):
        """Use the exact RC2 projector for D/E. A local report needs its own receipt."""
        self._validate_identity()
        lo,hi=transitions['source_range']
        self._range(lo,hi)
        require(hi-lo<=192,'RC2 context limit')
        if self._legacy is not None:
            require(digest(self._legacy.seal)==self.seal_digest,'Legacy source changed')
            return self._legacy.project(result,refs,pixels,transitions)
        require(projector is not None and file_digest(Path(projector.__code__.co_filename))==PROJECTOR
                and projector.__qualname__=='Reader.project','Provide verified background41.Reader.project')
        steps=self.read(lo,hi)
        origin=self.header['source_range'][0]
        stamps={row['source_frame']-origin:row['projection_stamp'] for row in steps}
        def selected(a,b):
            require((a,b)==(lo,hi),'Wrong projected interval')
            return steps
        bridge=SimpleNamespace(header=deepcopy(self.header),read=selected,_pixel_stamps=stamps,
               seal_digest=self.seal_digest,api=SimpleNamespace(geometry=geometry,trajectory=trajectory))
        return projector(bridge,result,refs,pixels,transitions)

    def iter_intervals(self,lo,hi):
        """One record per pair tail, including barriers and the initial frame.

        Pair i has screen displacement from i-1 to i. Energy is the RMS speed
        of four display corners and the centre, never a physical camera speed.
        """
        w,h=self.header['display_size_wh']
        probes=np.array([[0,0,1],[w-1,0,1],[0,h-1,1],[w-1,h-1,1],[(w-1)/2,(h-1)/2,1.]]).T
        unit=Fraction(self.header['time_base'])
        for row in self.iter_steps(lo,hi):
            i=row['source_frame']
            distance=speed=None
            if row['status']=='measured':
                motion=(np.asarray(row['background_transform'])-np.eye(3))@probes
                distance=math.sqrt(float(np.sum(motion[:2]**2))/probes.shape[1])
                if row['clock_status']=='measured':
                    dt=(int(row['pts'])-int(row['from_pts']))*unit
                    require(dt>0,'Nonpositive measured clock')
                    speed=distance/float(dt)
            yield dict(schema_version='wsyh.camera.interval.v42',seal_digest=self.seal_digest,
                algorithm_version=self.header['algorithm_version'],implementation_sha256=self._producer,
                source_id=self.header['source_id'],stream_index=self.header['stream_index'],
                time_base=self.header['time_base'],source_range=list(self.header['source_range']),
                display_size_wh=list(self.header['display_size_wh']),analysis_size_wh=list(self.header['analysis_size_wh']),
                coordinate_system=self.header['coordinate_system'],matrix_convention=self.header['matrix_convention'],
                pair_end_frames=[i,i+1],rms_displacement_px=distance,intensity_px_s=speed,
                intensity_status=('measured' if speed is not None else 'not_applicable'
                    if row['status']=='not_applicable' else 'unknown'),
                **{k:row[k] for k in ('source_frame','from_frame','pts','from_pts','effective_pts',
                'timestamp_source','clock_status','anchor_frame','status','reason','confidence','directions',
                'shift_xy_px','scale','rotation_deg','background_transform','cumulative_transform',
                'overlap_polygon_display_xy','support_roi_analysis_xywh')})
