#!/usr/bin/env python3
"""
몸으로 말해요(charades) 템플릿용 '글자 없는' 16:9 배경 PNG 추출 스크립트.

원본 PPTX: attachments/2026-12-22/파란색 노란색 레트로 픽셀 퀴즈 게임 프레젠테이션-*.pptx
  - 슬라이드 1  → cover.png    (표지)
  - 슬라이드 2  → info.png     (게임 소개)
  - 슬라이드 3  → rules.png    (게임 규칙 — 흰색 3줄 박스는 도형이라 그대로 유지)
  - 슬라이드 7  → prompt-a.png (제시어 A — 파리지옥/벽돌 바닥)
  - 슬라이드 9  → prompt-b.png (제시어 B — 나무/돌 바닥)
  - 슬라이드 11 → end.png      (엔딩)

scratch/charades/render_pdf.py 의 렌더러 로직(SVG/PNG/GIF 레이어 + 도형 채우기)을
재사용하되, draw_text_box() 호출을 완전히 건너뛰어 텍스트를 굽지 않는다.
라이브 텍스트는 플랫폼이 templates/charades/manifest.json 의 좌표에 겹쳐 띄운다.

사용법 (워크스페이스 루트에서):
  python3 projects/Quiz/scripts/extract_charades_bg.py
"""
import glob
import io
import os
import posixpath
import zipfile

import pymupdf
from lxml import etree
from PIL import Image
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
WORKSPACE = os.path.dirname(os.path.dirname(REPO))

OUT_DIR = os.path.join(REPO, "templates", "charades")
PPTX_CANDIDATES = sorted(
    glob.glob(
        os.path.join(
            WORKSPACE,
            "attachments",
            "2026-12-22",
            "파란색 노란색 레트로 픽셀 퀴즈 게임 프레젠테이션-*.pptx",
        )
    )
)

NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS_SVG = "http://schemas.microsoft.com/office/drawing/2016/SVG/main"
NS = {"a": NS_A, "p": NS_P, "r": NS_R}

EMU_PER_PT = 12700.0
TARGET_W = 1920
TARGET_H = 1080

# 슬라이드 번호(1-based) → 출력 파일명
SLIDES = [
    (1, "cover.png"),
    (2, "info.png"),
    (3, "rules.png"),
    (7, "prompt-a.png"),
    (9, "prompt-b.png"),
    (11, "end.png"),
]

_media_cache = {}


def hex_to_rgb01(h):
    h = h.lstrip("#")
    if len(h) != 6:
        return (0, 0, 0)
    return (int(h[0:2], 16) / 255.0, int(h[2:4], 16) / 255.0, int(h[4:6], 16) / 255.0)


def get_image_reader(z, part_path, target_w_pt, target_h_pt, flip_h=False, flip_v=False):
    key = (part_path, int(round(target_w_pt)), int(round(target_h_pt)), flip_h, flip_v)
    if key in _media_cache:
        return _media_cache[key]

    data = z.read(part_path)
    ext = os.path.splitext(part_path)[1].lower()
    if ext == ".svg":
        doc = pymupdf.open(stream=data, filetype="svg")
        page = doc[0]
        pw, ph = page.rect.width, page.rect.height
        scale = 2.0
        if pw > 0 and ph > 0 and target_w_pt > 0 and target_h_pt > 0:
            sx = (target_w_pt * 2.0) / pw
            sy = (target_h_pt * 2.0) / ph
            scale = min(max(sx, sy), 8.0)
        pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=True)
        pil_img = Image.frombytes("RGBA", (pix.width, pix.height), pix.samples)
    else:
        im = Image.open(io.BytesIO(data))
        if ext == ".gif":
            im.seek(0)
        pil_img = im.convert("RGBA")

    if flip_h:
        pil_img = pil_img.transpose(Image.FLIP_LEFT_RIGHT)
    if flip_v:
        pil_img = pil_img.transpose(Image.FLIP_TOP_BOTTOM)

    buf = io.BytesIO()
    pil_img.save(buf, format="PNG")
    buf.seek(0)
    reader = ImageReader(buf)
    _media_cache[key] = reader
    return reader


def resolve_rel_path(rels_map, rid, base_dir="ppt/slides"):
    tgt = rels_map.get(rid)
    if not tgt or tgt.startswith("http"):
        return None
    return posixpath.normpath(posixpath.join(base_dir, tgt))


def get_blip_rid(blip_elem):
    if blip_elem is None:
        return None
    svg_blip = blip_elem.find(f".//{{{NS_SVG}}}svgBlip")
    if svg_blip is not None:
        rid = svg_blip.get(f"{{{NS_R}}}embed")
        if rid:
            return rid
    return blip_elem.get(f"{{{NS_R}}}embed")


def parse_xfrm(xfrm_el):
    if xfrm_el is None:
        return None
    off = xfrm_el.find("./a:off", NS)
    ext = xfrm_el.find("./a:ext", NS)
    if off is None or ext is None:
        return None
    return {
        "x": int(off.get("x", 0)),
        "y": int(off.get("y", 0)),
        "cx": int(ext.get("cx", 0)),
        "cy": int(ext.get("cy", 0)),
        "flipH": xfrm_el.get("flipH") in ("1", "true"),
        "flipV": xfrm_el.get("flipV") in ("1", "true"),
        "rot": int(xfrm_el.get("rot", 0)),
    }


def render_elem(c, z, rels_map, elem, slide_h_pt, transform=None):
    """render_pdf.py 와 동일하지만 draw_text_box 를 호출하지 않는다(글자 굽기 금지)."""
    tag = etree.QName(elem).localname
    if tag == "grpSp":
        grp_sp_pr = elem.find("./p:grpSpPr", NS)
        xfrm = grp_sp_pr.find("./a:xfrm", NS) if grp_sp_pr is not None else None
        gbox = parse_xfrm(xfrm)
        if gbox is None:
            return
        ch_off = xfrm.find("./a:chOff", NS)
        ch_ext = xfrm.find("./a:chExt", NS)
        if ch_off is not None and ch_ext is not None:
            ox, oy = int(ch_off.get("x", 0)), int(ch_off.get("y", 0))
            ex, ey = max(int(ch_ext.get("cx", 1)), 1), max(int(ch_ext.get("cy", 1)), 1)
            sx = gbox["cx"] / ex
            sy = gbox["cy"] / ey

            def map_box(b):
                nx = gbox["x"] + (b["x"] - ox) * sx
                ny = gbox["y"] + (b["y"] - oy) * sy
                ncx = b["cx"] * sx
                ncy = b["cy"] * sy
                out = {"x": nx, "y": ny, "cx": ncx, "cy": ncy, "flipH": b["flipH"], "flipV": b["flipV"], "rot": b["rot"]}
                return transform(out) if transform else out

            for ch in elem:
                if etree.QName(ch).localname in ("sp", "pic", "grpSp"):
                    render_elem(c, z, rels_map, ch, slide_h_pt, map_box)
        return

    if tag == "pic":
        sp_pr = elem.find("./p:spPr", NS)
        box = parse_xfrm(sp_pr.find("./a:xfrm", NS) if sp_pr is not None else None)
        if box is None:
            return
        if transform:
            box = transform(box)
        blip = elem.find("./p:blipFill/a:blip", NS)
        rid = get_blip_rid(blip)
        if not rid:
            return
        part_path = resolve_rel_path(rels_map, rid)
        if not part_path or part_path not in z.namelist():
            return
        w_pt, h_pt = box["cx"] / EMU_PER_PT, box["cy"] / EMU_PER_PT
        x_pt = box["x"] / EMU_PER_PT
        y_pt = slide_h_pt - (box["y"] / EMU_PER_PT) - h_pt
        try:
            reader = get_image_reader(z, part_path, w_pt, h_pt, box["flipH"], box["flipV"])
            c.drawImage(reader, x_pt, y_pt, width=w_pt, height=h_pt, mask="auto")
        except Exception as e:  # noqa: BLE001
            print("WARN pic:", part_path, e)
        return

    if tag == "sp":
        sp_pr = elem.find("./p:spPr", NS)
        box = parse_xfrm(sp_pr.find("./a:xfrm", NS) if sp_pr is not None else None)
        if box is None:
            return
        if transform:
            box = transform(box)
        w_pt, h_pt = box["cx"] / EMU_PER_PT, box["cy"] / EMU_PER_PT
        x_pt = box["x"] / EMU_PER_PT
        y_pt = slide_h_pt - (box["y"] / EMU_PER_PT) - h_pt

        # 이미지/SVG 로 채워진 도형
        blip = sp_pr.find("./a:blipFill/a:blip", NS) if sp_pr is not None else None
        if blip is not None:
            rid = get_blip_rid(blip)
            part_path = resolve_rel_path(rels_map, rid) if rid else None
            if part_path and part_path in z.namelist():
                try:
                    reader = get_image_reader(z, part_path, w_pt, h_pt, box["flipH"], box["flipV"])
                    c.drawImage(reader, x_pt, y_pt, width=w_pt, height=h_pt, mask="auto")
                except Exception as e:  # noqa: BLE001
                    print("WARN blip:", part_path, e)
        else:
            # 단색 채우기 — 글자 상자(투명 배경)는 solidFill 이 없으므로 자연히 그려지지 않는다.
            sf = sp_pr.find("./a:solidFill/a:srgbClr", NS) if sp_pr is not None else None
            if sf is not None and sf.get("val"):
                r, g, b = hex_to_rgb01(sf.get("val"))
                c.setFillColorRGB(r, g, b)
                c.rect(x_pt, y_pt, w_pt, h_pt, fill=1, stroke=0)
        # ★ draw_text_box(c, elem, box, slide_h_pt) 는 의도적으로 호출하지 않는다.
        return


def main():
    if not PPTX_CANDIDATES:
        raise SystemExit("원본 PPTX 를 찾지 못했습니다: attachments/2026-12-22/파란색 노란색 ...pptx")
    pptx_path = PPTX_CANDIDATES[-1]
    os.makedirs(OUT_DIR, exist_ok=True)
    print("PPTX:", pptx_path)

    pdf_tmp = os.path.join(OUT_DIR, "_charades_base.pdf")
    doc_out = pymupdf.open()

    with zipfile.ZipFile(pptx_path, "r") as z:
        pres = etree.fromstring(z.read("ppt/presentation.xml"))
        sld_sz = pres.find("./p:sldSz", NS)
        w_pt = int(sld_sz.get("cx")) / EMU_PER_PT
        h_pt = int(sld_sz.get("cy")) / EMU_PER_PT

        pres_rels = etree.fromstring(z.read("ppt/_rels/presentation.xml.rels"))
        rid_to_target = {rel.get("Id"): rel.get("Target") for rel in pres_rels}
        sld_ids = pres.findall("./p:sldIdLst/p:sldId", NS)

        for slide_no, out_name in SLIDES:
            if slide_no > len(sld_ids):
                print("skip missing slide", slide_no)
                continue
            sld_id = sld_ids[slide_no - 1]
            rid = sld_id.get(f"{{{NS_R}}}id")
            tgt = rid_to_target[rid]
            slide_path = posixpath.join("ppt", tgt)
            rels_path = posixpath.join(posixpath.dirname(slide_path), "_rels", os.path.basename(slide_path) + ".rels")
            s_rels_root = etree.fromstring(z.read(rels_path))
            rels_map = {r.get("Id"): r.get("Target") for r in s_rels_root}
            s_root = etree.fromstring(z.read(slide_path))

            page_pdf = os.path.join(OUT_DIR, "_one.pdf")
            c = canvas.Canvas(page_pdf, pagesize=(w_pt, h_pt))
            bg_clr = s_root.find("./p:cSld/p:bg/p:bgPr/a:solidFill/a:srgbClr", NS)
            if bg_clr is not None and bg_clr.get("val"):
                r, g, b = hex_to_rgb01(bg_clr.get("val"))
                c.setFillColorRGB(r, g, b)
            else:
                c.setFillColorRGB(0.345, 0.733, 1.0)
            c.rect(0, 0, w_pt, h_pt, fill=1, stroke=0)

            sp_tree = s_root.find("./p:cSld/p:spTree", NS)
            if sp_tree is not None:
                for ch in sp_tree:
                    if etree.QName(ch).localname in ("sp", "pic", "grpSp"):
                        render_elem(c, z, rels_map, ch, h_pt)
            c.showPage()
            c.save()

            src_doc = pymupdf.open(page_pdf)
            src_page = src_doc[0]
            scale = TARGET_W / src_page.rect.width
            pix = src_page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False)
            img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
            if img.size != (TARGET_W, TARGET_H):
                img = img.resize((TARGET_W, TARGET_H), Image.LANCZOS)
            out_path = os.path.join(OUT_DIR, out_name)
            img.save(out_path, optimize=True)
            print(f"  slide {slide_no:2d} → {out_name}  {img.size[0]}x{img.size[1]}  {os.path.getsize(out_path):,} bytes")
            src_doc.close()
            os.remove(page_pdf)

    doc_out.close()
    if os.path.exists(pdf_tmp):
        os.remove(pdf_tmp)


if __name__ == "__main__":
    main()
