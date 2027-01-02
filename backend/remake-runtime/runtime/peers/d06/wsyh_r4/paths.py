"""Read immutable 01 artifacts, reopening only the lightweight frame index."""
from pathlib import Path
import json

from engine.common.errors import check_cancel
from engine.common.serialization import file_digest, read_json, digest
from wsyh_d06.clock import check
from .api import audio_file, visual_stream
from .visual import _document_digest


def measure_paths(path, folder, *, stream_index, pixels=None, pixel_meta=None, transitions=None,
                  emit_visual=None, emit_audio=None, exclusive_tick=None, cancel=None, output_rate=None,
                  expected_files=None, on_decoder=None, timeout=120, measure_loudness=True):
    """Same clip, two index walks and zero video decodes.

    expected_files pins the two 01 files to the caller's external receipt.
    Without that trust anchor the returned proof is local to this call.
    """
    folder=Path(folder)
    files={name:folder/name for name in ("result.json","frame_index.jsonl")}
    def hashes():
        return {k:file_digest(p,cancel) for k,p in files.items()}
    original=hashes()
    if expected_files is not None:
        check(all(original[k]==expected_files.get(k) for k in files),"incorrect 01 artifact digest")
    result=read_json(files["result.json"])
    check(result.get("frame_index")=="frame_index.jsonl","not a standard 01 index")
    def rows():
        with files["frame_index.jsonl"].open(encoding="utf8") as f:
            for line in f:
                check_cancel(cancel,"rhythm")
                yield json.loads(line)
    v=visual_stream(result,rows(),pixels,transitions=transitions,pixel_meta=pixel_meta,
                    cancel=cancel,exclusive_tick=exclusive_tick,emit=emit_visual)
    s=audio_file(Path(path),result,rows(),v,stream_index=stream_index,transitions=transitions,
                 cancel=cancel,exclusive_tick=exclusive_tick,emit=emit_audio,output_rate=output_rate,
                 on_decoder=on_decoder,timeout=timeout,measure_loudness=measure_loudness)
    check_cancel(cancel,"audio")
    check(original==hashes() and s["visual_digest"]==_document_digest(v,cancel),"inputs changed")
    return dict(schema_version="d06.file_evidence.4",visual=v,audio=s,receipt=dict(
        source_id=result["sha256"],files=original,pinned=expected_files is not None,
        video_stream_index=v["stream_index"],audio_stream_index=s["stream_index"],
        time_base=v["time_base"],selection=result["selection"],input_index_digest=v["input_index_digest"],
        visual_digest=s["visual_digest"],audio_digest=digest(s),
        video_decoder_calls=0,audio_decoder_calls=s.get("audio_decoder_calls",0)))
