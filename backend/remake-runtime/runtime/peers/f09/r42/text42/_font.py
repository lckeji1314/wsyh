# WSYH R4.2 private adaptation from r4/typeface.py bc308bca45fd0f3d6faac64ec56e7320492eca5f292f57acb3710abe82ec07a9
"""In-memory local glyph rasterization. No font installation, copying or fallback."""
import ctypes as ct
from ctypes import wintypes as wt
from functools import lru_cache
from pathlib import Path
import struct

import numpy as np

from engine.common.serialization import file_digest
from f10_layout.regions import check


FONTS={
    "Noto Sans SC":("NotoSansSC-VF.ttf","763146584cf0710223441356b4395e279021b0806c196614377a7a0174ae074a"),
    "Noto Serif SC":("NotoSerifSC-VF.ttf","a4aed9985a5916fbf6690456f8732a9fccd517938e353165d4142b4f11a39280")
}


def inspect_font(family):
    check(family in FONTS,"FONT_NOT_APPROVED")
    name,expected=FONTS[family]
    buf=ct.create_unicode_buffer(32768)
    check(0<ct.windll.kernel32.GetWindowsDirectoryW(buf,len(buf))<len(buf),"WINDOWS_DIRECTORY")
    path=Path(buf.value)/"Fonts"/name
    check(path.is_file() and file_digest(path)==expected,"FONT_MISSING_OR_CHANGED")
    with path.open("rb") as source:
        count=struct.unpack(">4xH6x",source.read(12))[0]
        tables=dict((tag,(offset,size)) for tag,_,offset,size in
                    struct.iter_unpack(">4sIII",source.read(count*16)))
        offset,length=tables[b"name"]
        source.seek(offset)
        names=source.read(length)
    _,n,start=struct.unpack_from(">HHH",names)
    info={}
    for i in range(n):
        _,_,lang,alias,length,k=struct.unpack_from(">6H",names,6+12*i)
        if lang==1033 and alias in (0,1,5,13,14):
            info[alias]=names[start+k:start+k+length].decode("utf-16be")
    check(info[1]==family and "SIL Open Font License, Version 1.1" in info[13],"FONT_LICENSE")
    return dict(family=family,filename=name,sha256=expected,copyright=info[0],version=info[5],
                license="OFL-1.1",license_url=info[14])


@lru_cache(maxsize=1)
def gdi():
    g=ct.WinDLL("gdi32",use_last_error=True)
    handle=ct.c_void_p
    # Use full-width handles on Windows x64.
    for name,args,result in (
        ("CreateCompatibleDC",[handle],handle),
        ("CreateDIBSection",[handle,handle,wt.UINT,ct.POINTER(handle),handle,wt.DWORD],handle),
        ("CreateFontW",[ct.c_int]*5+[wt.DWORD]*8+[wt.LPCWSTR],handle),
        ("SelectObject",[handle,handle],handle),
        ("DeleteObject",[handle],wt.BOOL),
        ("DeleteDC",[handle],wt.BOOL),
        ("SetTextColor",[handle,wt.DWORD],wt.DWORD),
        ("SetBkMode",[handle,ct.c_int],ct.c_int),
        ("GetTextFaceW",[handle,ct.c_int,wt.LPWSTR],ct.c_int),
        ("GetGlyphIndicesW",[handle,wt.LPCWSTR,ct.c_int,ct.POINTER(ct.c_ushort),wt.DWORD],wt.DWORD),
        ("TextOutW",[handle,ct.c_int,ct.c_int,wt.LPCWSTR,ct.c_int],wt.BOOL),
        ("GdiFlush",[],wt.BOOL)):
        fn=getattr(g,name)
        fn.argtypes=args
        fn.restype=result
    return g


def raster(family,height,alphabet):
    """Output ink coverage per character, preserving its baseline within 2em."""
    inspect_font(family)
    check(type(height) is int and 10<=height<=80 and 1<=len(alphabet)<=512,"GLYPH_LIMIT")
    g=gdi()
    side=height*2
    dc=g.CreateCompatibleDC(None)
    check(dc,"GDI_DC")
    bmp=font=prior_bmp=prior_font=None
    try:
        info=ct.create_string_buffer(struct.pack("<IiiHHIIiiII",40,side,-side,1,32,0,0,0,0,0,0))
        bits=ct.c_void_p()
        bmp=g.CreateDIBSection(dc,info,0,ct.byref(bits),None,0)
        font=g.CreateFontW(-height,0,0,0,400,0,0,0,1,4,0,4,0,family)
        check(bmp and font and bits.value,"FONT_INIT")
        prior_bmp=g.SelectObject(dc,bmp)
        prior_font=g.SelectObject(dc,font)
        actual=ct.create_unicode_buffer(128)
        check(g.GetTextFaceW(dc,len(actual),actual)>0 and actual.value==family,"FONT_SUBSTITUTION")
        g.SetTextColor(dc,0xFFFFFF)
        g.SetBkMode(dc,1)
        canvas=np.ctypeslib.as_array((ct.c_uint8*(side*side*4)).from_address(bits.value)).reshape(side,side,4)
        out={}
        for char in alphabet:
            index=ct.c_ushort()
            check(len(char)==1 and ord(char)<65536 and
                  g.GetGlyphIndicesW(dc,char,1,ct.byref(index),1)==1 and index.value!=0xffff,
                  "MISSING_GLYPH")
            canvas.fill(0)
            check(g.TextOutW(dc,height//4,height//5,char,1) and g.GdiFlush(),"FONT_RASTER")
            ink=canvas[:,:,0]
            cols=np.where((ink>25).any(axis=0))[0]
            check(len(cols)>0,"EMPTY_GLYPH")
            out[char]=ink[:,cols[0]:cols[-1]+1].copy()
        return out
    finally:
        if prior_font:
            g.SelectObject(dc,prior_font)
        if prior_bmp:
            g.SelectObject(dc,prior_bmp)
        if font:
            g.DeleteObject(font)
        if bmp:
            g.DeleteObject(bmp)
        g.DeleteDC(dc)
