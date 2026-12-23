#!/usr/bin/env python3
"""Compile pinned SVG to portable geometry, never pixels; no dependencies.
Arc normalization: https://www.w3.org/TR/SVG/implnote.html#ArcImplementationNotes
Unsupported drawing constructs fail instead of silently disappearing.
"""
from __future__ import annotations
import argparse
import hashlib
import json
import math
from pathlib import Path
import re
import sys
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[2]
NUMBER = r"[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?"
TOKEN = re.compile(r"[a-zA-Z]|" + NUMBER)
CURRENT, NONE = 0xFFFFFFFF, 0xFFFFFFFE
OPS = {"M": "EXV_OP_MOVE", "L": "EXV_OP_LINE", "C": "EXV_OP_CUBIC", "Z": "EXV_OP_CLOSE"}

def numbers(text: str) -> list[float]:
    tokens = re.findall(NUMBER, text)
    if re.sub(NUMBER, "", text).strip(" ,\t\r\n"):
        raise ValueError("invalid numeric list: " + text)
    values = [float(v) for v in tokens]
    if any(not math.isfinite(v) for v in values):
        raise ValueError("non-finite coordinate")
    return values

def color(value: str) -> int:
    if value == "none": return NONE
    if value == "currentColor": return CURRENT
    if re.fullmatch(r"#[0-9a-fA-F]{6}", value): return int(value[1:], 16)
    raise ValueError("unsupported paint: " + value)

def arc(cx, cy, rx, ry, phi, start, sweep):
    """At most 45-degree cubic segments; no destination-size quantization."""
    segments = max(1, math.ceil(abs(sweep) / (math.pi / 4)))
    step = sweep / segments
    cp, sp = math.cos(phi), math.sin(phi)
    def point(t):
        return cx + cp*rx*math.cos(t)-sp*ry*math.sin(t), cy+sp*rx*math.cos(t)+cp*ry*math.sin(t)
    def tangent(t):
        return -cp*rx*math.sin(t)-sp*ry*math.cos(t), -sp*rx*math.sin(t)+cp*ry*math.cos(t)
    result = []
    for i in range(segments):
        a, b = start+i*step, start+(i+1)*step
        p, q, dp, dq = point(a), point(b), tangent(a), tangent(b)
        k = 4/3*math.tan((b-a)/4)
        result.append(("C", p[0]+k*dp[0],p[1]+k*dp[1],q[0]-k*dq[0],q[1]-k*dq[1],q[0],q[1]))
    return result

def endpoint_arc(x, y, args):
    rx, ry, degrees, large, sweep, nx, ny = args
    if large not in (0,1) or sweep not in (0,1): raise ValueError("invalid arc flags")
    rx, ry = abs(rx), abs(ry)
    if x == nx and y == ny: return []
    if not rx or not ry: return [("L",nx,ny)]
    phi = math.radians(degrees % 360)
    cp, sp = math.cos(phi), math.sin(phi)
    dx, dy = (x-nx)/2, (y-ny)/2
    xp, yp = cp*dx+sp*dy, -sp*dx+cp*dy
    radii = xp*xp/(rx*rx)+yp*yp/(ry*ry)
    if radii > 1:
        scale = math.sqrt(radii)
        rx, ry = rx*scale, ry*scale
    numerator = rx*rx*ry*ry-rx*rx*yp*yp-ry*ry*xp*xp
    denominator = rx*rx*yp*yp+ry*ry*xp*xp
    factor = math.sqrt(max(0.0,numerator/denominator))
    if large == sweep: factor = -factor
    cxp, cyp = factor*rx*yp/ry, -factor*ry*xp/rx
    cx, cy = cp*cxp-sp*cyp+(x+nx)/2, sp*cxp+cp*cyp+(y+ny)/2
    ux, uy, vx, vy = (xp-cxp)/rx,(yp-cyp)/ry,(-xp-cxp)/rx,(-yp-cyp)/ry
    start = math.atan2(uy,ux)
    delta = math.atan2(ux*vy-uy*vx,ux*vx+uy*vy)
    if not sweep and delta > 0: delta -= 2*math.pi
    elif sweep and delta < 0: delta += 2*math.pi
    result = arc(cx,cy,rx,ry,phi,start,delta)
    result[-1] = (*result[-1][:-2],nx,ny)
    return result

def path(data):
    tokens = TOKEN.findall(data)
    if TOKEN.sub("",data).strip(" ,\t\r\n"): raise ValueError("invalid path characters")
    i,x,y,sx,sy,command = 0,0.0,0.0,0.0,0.0,None
    out = []
    argc = {"M":2,"L":2,"H":1,"V":1,"C":6,"A":7}
    while i < len(tokens):
        if tokens[i].isalpha():
            command = tokens[i]; i += 1
            if command.upper() == "Z":
                if not out: raise ValueError("close before move")
                out.append(("Z",)); x,y,command = sx,sy,None
                continue
        if command is None or command.upper() not in argc: raise ValueError("unsupported path command")
        code,relative = command.upper(),command.islower()
        count = argc[code]
        if i+count > len(tokens) or any(v.isalpha() for v in tokens[i:i+count]): raise ValueError("incomplete path operands")
        args = [float(v) for v in tokens[i:i+count]]; i += count
        if any(not math.isfinite(v) for v in args): raise ValueError("non-finite path coordinate")
        if not out and code != "M": raise ValueError("path must begin with move")
        if code in ("M","L"):
            nx,ny = args[0]+(x if relative else 0),args[1]+(y if relative else 0)
            out.append((code,nx,ny))
            if code == "M": sx,sy,command = nx,ny,"l" if relative else "L"
        elif code == "H":
            nx,ny = args[0]+(x if relative else 0),y; out.append(("L",nx,ny))
        elif code == "V":
            nx,ny = x,args[0]+(y if relative else 0); out.append(("L",nx,ny))
        elif code == "C":
            if relative: args = [v+(x if n%2==0 else y) for n,v in enumerate(args)]
            out.append(("C",*args)); nx,ny = args[-2:]
        else:
            if relative: args[-2] += x; args[-1] += y
            out.extend(endpoint_arc(x,y,args)); nx,ny = args[-2:]
        x,y = nx,ny
    return out

def transform(text):
    scale,tx,ty = 1.0,0.0,0.0
    pattern = re.compile(r"(translate|scale)\s*\(([^)]*)\)")
    if pattern.sub("",text).strip(" ,\t\r\n"): raise ValueError("unsupported transform")
    for match in pattern.finditer(text):
        values = numbers(match[2])
        if len(values) not in (1,2): raise ValueError("invalid transform operands")
        if match[1] == "translate":
            tx += scale*values[0]; ty += scale*(values[1] if len(values)==2 else 0)
        else:
            if values[0] <= 0 or (len(values)==2 and values[0] != values[1]): raise ValueError("only positive uniform scale is supported")
            scale *= values[0]
    return scale,tx,ty

def primitive(tag,attrs):
    def n(key,default="0"):
        values=numbers(attrs.get(key,default))
        if len(values)!=1: raise ValueError("expected scalar: "+key)
        return values[0]
    if tag == "path": return path(attrs["d"])
    if tag == "circle":
        cx,cy,r = n("cx"),n("cy"),n("r")
        if r <= 0: raise ValueError("circle radius must be positive")
        return [("M",cx+r,cy),*arc(cx,cy,r,r,0,0,2*math.pi),("Z",)]
    x,y,w,h = n("x"),n("y"),n("width"),n("height")
    if w <= 0 or h <= 0: raise ValueError("rectangle must have positive dimensions")
    rx=n("rx",attrs.get("ry","0")); ry=n("ry",attrs.get("rx","0"))
    if rx < 0 or ry < 0: raise ValueError("negative corner radius")
    rx,ry=min(rx,w/2),min(ry,h/2)
    if not rx or not ry: return [("M",x,y),("L",x+w,y),("L",x+w,y+h),("L",x,y+h),("Z",)]
    return [("M",x+rx,y),("L",x+w-rx,y),*arc(x+w-rx,y+ry,rx,ry,0,-math.pi/2,math.pi/2),
            ("L",x+w,y+h-ry),*arc(x+w-rx,y+h-ry,rx,ry,0,0,math.pi/2),
            ("L",x+rx,y+h),*arc(x+rx,y+h-ry,rx,ry,0,math.pi/2,math.pi/2),
            ("L",x,y+ry),*arc(x+rx,y+ry,rx,ry,0,math.pi,math.pi/2),("Z",)]

def read_svg(file):
    raw=file.read_bytes()
    if b"<!DOCTYPE" in raw or b"<!ENTITY" in raw: raise ValueError("external/entity declarations are unsupported")
    root=ET.fromstring(raw)
    view=numbers(root.attrib.get("viewBox",""))
    if len(view)!=4 or view[:2]!=[0,0] or min(view[2:])<=0: raise ValueError("unsupported viewBox")
    shapes=[]
    paint_keys={"fill","stroke","stroke-width","stroke-linecap","stroke-linejoin","fill-rule"}
    specifics={"svg":{"width","height","viewBox"},"g":set(),"path":{"d"},"circle":{"cx","cy","r"},"rect":{"x","y","width","height","rx","ry"}}
    def walk(element, inherited, parent):
        tag=element.tag.removeprefix("{http://www.w3.org/2000/svg}")
        if tag == "title": return
        if tag not in specifics: raise ValueError("unsupported element: "+tag)
        unknown=set(element.attrib)-paint_keys-specifics[tag]-{"transform"}
        if unknown: raise ValueError("unsupported attributes: "+str(sorted(unknown)))
        style=inherited|{k:v for k,v in element.attrib.items() if k in paint_keys}
        if style.get("fill-rule","nonzero")!="nonzero": raise ValueError("unsupported fill rule")
        local=transform(element.attrib.get("transform",""))
        s,tx,ty=parent[0]*local[0],parent[0]*local[1]+parent[1],parent[0]*local[2]+parent[2]
        if tag in ("path","circle","rect"):
            fill,stroke=color(style["fill"]),color(style["stroke"])
            if stroke!=NONE and (style["stroke-linecap"]!="round" or style["stroke-linejoin"]!="round"): raise ValueError("only round stroke is supported")
            width=numbers(style["stroke-width"])
            if len(width)!=1 or width[0]<0: raise ValueError("invalid stroke width")
            commands=[]
            for cmd in primitive(tag,element.attrib):
                coords=[v*s+(tx if i%2==0 else ty) for i,v in enumerate(cmd[1:])]
                commands.append((cmd[0],*coords))
            if commands: shapes.append((commands,fill,stroke,width[0]*s))
        for child in element: walk(child,style,(s,tx,ty))
    walk(root,{"fill":"#000000","stroke":"none","stroke-width":"1","stroke-linecap":"round","stroke-linejoin":"round"},(1,0,0))
    return view[2],view[3],shapes,hashlib.sha256(raw).hexdigest()

def enum_name(identity): return "EXV_"+re.sub("[^A-Z0-9]","_",identity.upper())

def scalar(value):
    if abs(value)<1e-10: value=0.0
    text=format(value,".9g")
    if "." not in text and "e" not in text.lower(): text += ".0"
    return text+"f"

def generate(source, output, check):
    manifest=json.loads((source/"manifest.json").read_text(encoding="utf-8"))
    entries=[(item["id"],source/item["file"]) for item in manifest["icons"]]
    for name in ("exoboot","companion","zephyr","exoboot-app","companion-app","zephyr-app"):
        entries.append(("brand-"+name,source/"svg"/"brand"/(name+".svg")))
    connect=ROOT/"tools/exoboot/connect/assets/connect.svg"
    if connect.is_file(): entries.append(("brand-connect-app",connect))
    # New semantic icons append after the frozen R01 + Connect identities.
    for name in ("notifications","guest","rotary","drawer"):
        file=ROOT/"design/exoboot-ui-r02/assets/ui"/(name+".svg")
        if file.is_file(): entries.append((name,file))
    ids=[entry[0] for entry in entries]
    if len(set(ids))!=len(ids): raise ValueError("duplicate asset ID")
    commands,shapes,assets,proof=[],[],[],[]
    for identity,file in entries:
        try: width,height,data,digest=read_svg(file)
        except (ValueError,ET.ParseError,KeyError) as error: raise ValueError(str(file)+": "+str(error)) from error
        shape_start=len(shapes)
        for path_data,fill,stroke,stroke_width in data:
            if len(path_data)>65535: raise ValueError("path too large")
            shapes.append((len(commands),len(path_data),fill,stroke,stroke_width)); commands.extend(path_data)
        assets.append((identity,width,height,shape_start,len(data)))
        proof.append({"id":identity,"source":file.relative_to(ROOT).as_posix(),"sha256":digest,"shapes":len(data)})
    text=["/* Generated by tools/design/compile_vectors.py; do not edit.",
          " * Notices: design/exoboot-vector-r01/LICENSES.md. Arcs: <=45 degree cubic segments.",
          " * SPDX-License-Identifier: GPL-2.0-only */",
          "#ifndef EXO_UI_VECTORS_H","#define EXO_UI_VECTORS_H","#include <stddef.h>","#include <stdint.h>",
          "#define EXV_COLOR_CURRENT UINT32_C(0xffffffff)","#define EXV_COLOR_NONE UINT32_C(0xfffffffe)",
          "enum { EXV_OP_MOVE, EXV_OP_LINE, EXV_OP_CUBIC, EXV_OP_CLOSE };",
          "typedef struct { uint8_t op; float x1,y1,x2,y2,x3,y3; } exv_command;",
          "/* Round caps/joins; nonzero winding fills. */",
          "typedef struct { const exv_command *commands; uint16_t count; uint32_t fill,stroke; float stroke_width; } exv_shape;",
          "typedef struct { const char *id; float width,height; const exv_shape *shapes; uint16_t count; } exv_asset;",
          "typedef enum exv_id {"]
    text += ["    "+enum_name(identity)+"," for identity in ids]
    text += ["    EXV_COUNT","} exv_id;","static const exv_command exv_commands[] = {"]
    for cmd in commands:
        coords=list(cmd[1:])+[0.0]*(7-len(cmd))
        text.append("    {"+OPS[cmd[0]]+", "+", ".join(scalar(v) for v in coords)+"},")
    text += ["};","static const exv_shape exv_shapes[] = {"]
    for offset,count,fill,stroke,width in shapes:
        text.append(f"    {{exv_commands+{offset}, {count}, UINT32_C(0x{fill:08x}), UINT32_C(0x{stroke:08x}), {scalar(width)}}},")
    text += ["};","static const exv_asset exv_assets[EXV_COUNT] = {"]
    for identity,width,height,offset,count in assets:
        text.append(f'    {{"{identity}", {scalar(width)}, {scalar(height)}, exv_shapes+{offset}, {count}}},')
    text += ["};","static const exv_id exv_route_icons[17] = {"]
    routes=manifest["nyxRouteOrder"]
    if len(routes)!=17 or any(v not in ids for v in routes): raise ValueError("invalid stable route map")
    text += ["    "+", ".join(enum_name(v) for v in routes),"};",
             "static inline const exv_asset *ExvGet(exv_id id) { return (unsigned)id < EXV_COUNT ? &exv_assets[(unsigned)id] : NULL; }",
             "#endif",""]
    header="\n".join(text).encode("utf-8")
    record={"schema":1,"generator":"tools/design/compile_vectors.py","r01_commit":"cf9ff9b9ada756b3314d289116637a037e3af9f6",
            "assets":len(assets),"shapes":len(shapes),"commands":len(commands),"header_sha256":hashlib.sha256(header).hexdigest(),"sources":proof}
    outputs={"vectors.h":header,"vectors.manifest.json":(json.dumps(record,ensure_ascii=False,indent=2)+"\n").encode("utf-8")}
    for name,data in outputs.items():
        destination=output/name
        if check:
            if not destination.is_file() or destination.read_bytes()!=data: raise ValueError("generated file differs: "+str(destination))
        else:
            output.mkdir(parents=True,exist_ok=True); destination.write_bytes(data)
    print(json.dumps({"mode":"check" if check else "generate","assets":len(assets),"shapes":len(shapes),"commands":len(commands),"header_sha256":record["header_sha256"]}))

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source",type=Path,default=ROOT/"design/exoboot-vector-r01")
    parser.add_argument("--output",type=Path,default=ROOT/"design/exoboot-ui-r02/generated")
    parser.add_argument("--check",action="store_true")
    args=parser.parse_args()
    try: generate(args.source.resolve(),args.output.resolve(),args.check)
    except (OSError,ValueError,ET.ParseError) as error:
        print("vector conversion failed: "+str(error),file=sys.stderr); return 1
    return 0

if __name__=="__main__": sys.exit(main())
