"""Expose sealed B window rows as a bounded, repeatable view, without decoding pixels."""
from copy import deepcopy

from engine.common.errors import check_cancel
from engine.common.serialization import digest
from motion04.contracts import require


class _SealedSteps:
    def __init__(self,seal,reopen,cancel):
        self.seal=deepcopy(seal)
        self.reopen=reopen
        self.cancel=cancel

    def __len__(self):
        lo,hi=self.seal["identity"]["source_range"]
        return hi-lo

    def __iter__(self):
        # Verify each read, including empty warm-up blocks and the final tail.
        head=self.seal["stream_id"]
        pos=self.seal["identity"]["source_range"][0]
        count=0
        for block in self.reopen():
            check_cancel(self.cancel,"motion04_camera_blocks")
            require(block["stream_id"]==self.seal["stream_id"] and block["sequence"]==count
                    and block["previous"]==head and block["source_range"][0]==pos
                    and block["sha256"]==digest({k:v for k,v in block.items() if k!="sha256"}),
                    "Changed 03 block")
            count+=1
            head=block["sha256"]
            for row in block["steps"]:
                require(row["source_frame"]==pos,"Changed camera step order")
                pos+=1
                yield row
            require(block["source_range"][1]==pos,"Incomplete camera core")
        require(count==self.seal["blocks"] and head==self.seal["chain"] and
                pos==self.seal["identity"]["source_range"][1],"Changed sealed camera path")


def camera_from_blocks(seal,reopen,*,expected,transitions,verify_blocks,seal_digest,cancel=None):
    """Pass B's original verify_blocks and an independently stored receipt digest.

    reopen() must yield B's blocks from the beginning on every invocation.
    Re-reads consist of metadata only. No public B module import is required.
    """
    check_cancel(cancel,"motion04_camera_blocks")
    require(digest(seal)==seal_digest and callable(reopen) and callable(verify_blocks),"Wrong B seal")
    receipt={**expected,"transition_digest":digest(transitions)}
    require(verify_blocks(seal,reopen(),expected=receipt) is True,"Unverified camera blocks")
    return dict(deepcopy(seal["header"]),steps=_SealedSteps(seal,reopen,cancel),
                camera_block_seal_digest=seal_digest)
