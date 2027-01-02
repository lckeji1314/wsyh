"""A42. Fit a straight monotone wipe in the existing bounded 16 x 12 descriptor stream."""
import numpy as np
from transitions41.ramp import SlowMix,MAX_SIGNATURES
from transitions41.contracts import tick
from transitions41.masks import masks


class FrontMix(SlowMix):
    def _close(self):
        previous=len(self.found)
        super()._close()
        if len(self.found)>previous or not 48<=len(self.active)<=MAX_SIGNATURES:
            return
        stamps,pixels=zip(*self.active)
        if any(b["source_frame"]!=a["source_frame"]+1 or
               tick(b["effective_pts"])<=tick(a["effective_pts"]) for a,b in zip(stamps,stamps[1:])):
            return
        if any(a["timestamp_source"]!="pts" for a in stamps):
            return
        first,last=pixels[0],pixels[-1]
        # Constant surfaces, a gain change or a uniform fade give too little
        # evidence that the endpoints actually contain two different scenes.
        x,y=first-first.mean(axis=(0,1)),last-last.mean(axis=(0,1))
        if min(x.std(),y.std())<3 or abs(float(np.mean(x*y)/(x.std()*y.std())))>.87:
            return
        delta=last-first
        norm2=np.sum(delta*delta,axis=2)
        if np.quantile(norm2,.1)<3*14**2:
            return
        span=np.stack(pixels)-first
        # Endpoint coordinates in each cell. A coherent advancing edge
        # produces fully old/new columns with a single mixed column.
        alpha=np.sum(span*delta,axis=3)/np.maximum(norm2,1)
        scale=float(np.mean(np.abs(delta)))
        residual=float(np.abs(span-alpha[...,None]*delta).mean(axis=(1,2,3)).max())/scale
        if residual>.085:
            return
        phase=np.clip(alpha,0,1)
        travel=phase.mean(axis=(1,2))
        steps=np.diff(travel)
        if (steps.min()<-.01 or steps.max()>.09 or
                np.sum((travel>.15)&(travel<.85))<12 or travel[1]<.001 or travel[-2]>.999):
            return
        scores=[]
        for direction,grid in (("right",phase),("left",phase[:,:,::-1]),
                               ("down",phase.transpose(0,2,1)),("up",phase[:,::-1,:].transpose(0,2,1))):
            n=grid.shape[-1]
            ideal=np.clip(n*travel[:,None]-np.arange(n),0,1)
            err=np.abs(grid-ideal[:,None,:]).mean(axis=(1,2))
            scores.append((float(err.max()),direction))
        scores.sort()
        (error,direction),(runner,_)=scores[:2]
        if error>.085 or runner-error<.20:
            return
        center=int(np.argmax(travel>=.5))
        head,mid,tail=stamps[1],stamps[center],stamps[-1]
        a,b,z=[r["source_frame"] for r in (head,mid,tail)]
        blocked,pairs=masks(self.first,self.stop,a,z)
        duration=(tick(tail["pts"])-tick(head["pts"]))*self.unit*1000
        self.found.append(dict(type="wipe",direction=direction,extent_known=True,boundary_frames=[],
            start_frame=a,center_frame=b,end_frame_exclusive=z,start_pts=head["pts"],center_pts=mid["pts"],
            end_pts_exclusive=tail["pts"],anchors=dict(start=head,center=mid,end_exclusive=tail),
            source_start_ms=head["source_ms"],source_end_ms=tail["source_ms"],
            clip_start_ms=head["clip_ms"],clip_end_ms=tail["clip_ms"],duration_ms=round(float(duration),6),
            exclude_frames=blocked,exclude_pair_end_frames=pairs,confidence_kind="uncalibrated",confidence=.74,
            strength=round(min(scale/255,1.),6),evidence_status="measured",uncertainty_reasons=[],
            evidence=dict(method="streamed_wipe_front",signatures=len(stamps),old_anchor=a-1,new_anchor=z,
                          stable_flanks=True,geometry_residual=round(error,6),color_residual=round(residual,6),
                          runner_margin=round(runner-error,6),center_rule="first_half_progress")))
