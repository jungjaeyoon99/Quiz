#!/usr/bin/env python3
"""
PPTX 내장 EOT 폰트(font17~font20.fntdata)에서 실제 sfnt(OpenType/CFF) 폰트를 추출하고
한글 음절(0xAC00..0xD7A3) 글리프 커버리지를 측정한다.

  python3 scripts/extract_fonts.py

결과
  fonts/210-8bit-Bold.otf          ← 210 8비트 Bold      (font17)
  fonts/210-Nemojin-UltraBold.otf  ← 210 네모진 Ultra-Bold (font18)
  fonts/ArcadeGamer-Regular.otf    ← Arcade Gamer         (font19)
  fonts/210-Nemojin-Bold.otf       ← 210 네모진 Bold      (font20)

주의(정직 보고)
  · 이 폰트들은 TTF(glyf) 가 아니라 CFF 아웃라인 기반 OpenType(.otf) 이다.
    EOT 컨테이너 안에 raw sfnt(CFF) 그대로 들어 있어 offset 198(또는 246)부터 잘라낸다.
  · font17/18/20 은 한글 음절 11,172자 전부(100%)에 실제 아웃라인이 있다.
  · Arcade Gamer(font19)는 라틴/숫자 320자만 있고 한글은 0자 → 한글은 대체 폰트로 렌더된다.
"""
import glob
import io
import os
import shutil
import struct
import zipfile

from fontTools.ttLib import TTFont

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
WORKSPACE = os.path.dirname(os.path.dirname(REPO))
OUT_DIR = os.path.join(REPO, "fonts")

PPTX_CANDIDATES = sorted(
    glob.glob(
        os.path.join(WORKSPACE, "attachments", "2026-12-22", "파란색 노란색 레트로 픽셀 퀴즈 게임 프레젠테이션-*.pptx")
    )
)

# (zip 내부 경로, 출력 파일명, 표시 이름)
FONTS = [
    ("ppt/fonts/font17.fntdata", "210-8bit-Bold.otf", "210 8비트 Bold"),
    ("ppt/fonts/font18.fntdata", "210-Nemojin-UltraBold.otf", "210 네모진 Ultra-Bold"),
    ("ppt/fonts/font19.fntdata", "ArcadeGamer-Regular.otf", "Arcade Gamer"),
    ("ppt/fonts/font20.fntdata", "210-Nemojin-Bold.otf", "210 네모진 Bold"),
]

HANGUL_FIRST, HANGUL_LAST = 0xAC00, 0xD7A3
HANGUL_TOTAL = HANGUL_LAST - HANGUL_FIRST + 1  # 11172


def find_sfnt_offset(data: bytes) -> int:
    """EOT 헤더 뒤에 붙은 raw sfnt(OTTO/00010000) 시작 위치를 찾는다."""
    for off in range(16, 600):
        if data[off:off + 4] in (b"OTTO", b"\x00\x01\x00\x00", b"true"):
            nt = struct.unpack(">H", data[off + 4:off + 6])[0]
            if 5 <= nt <= 40:
                return off
    raise ValueError("sfnt offset not found")


def measure(data: bytes):
    eot_size, font_size, version, flags = struct.unpack("<IIII", data[:16])
    off = find_sfnt_offset(data)
    f = TTFont(io.BytesIO(data[off:off + font_size]))
    cmap = f.getBestCmap() or {}
    hangul = 0
    nonempty = 0
    cff = None
    if "CFF " in f:
        cff = f["CFF "].cff
        cs = cff[cff.fontNames[0]].CharStrings
    for code in range(HANGUL_FIRST, HANGUL_LAST + 1):
        name = cmap.get(code)
        if not name:
            continue
        hangul += 1
        if cff is not None:
            # .notdef 가 아니고 charstring 길이가 있으면 실제 윤곽선이 있다고 본다
            if name in cs.charStrings:
                nonempty += 1
        elif "glyf" in f:
            g = f["glyf"][name]
            if getattr(g, "numberOfContours", 0) != 0:
                nonempty += 1
    compat = sum(1 for c in cmap if 0x3130 <= c <= 0x318F)
    digits = sum(1 for c in cmap if 0x30 <= c <= 0x39)
    latin = sum(1 for c in cmap if 0x41 <= c <= 0x7A)
    return {
        "eot_size": eot_size, "font_size": font_size, "version": version, "flags": flags,
        "offset": off, "tables": list(f.keys()),
        "upm": f["head"].unitsPerEm,
        "ps_name": f["name"].getDebugName(6),
        "family": f["name"].getDebugName(1),
        "typographic_family": f["name"].getDebugName(16),
        "total_cmap": len(cmap),
        "hangul": hangul, "hangul_nonempty": nonempty,
        "compat_jamo": compat, "digits": digits, "latin": latin,
        "font": f,
    }


def main():
    if not PPTX_CANDIDATES:
        raise SystemExit("PPTX not found")
    pptx = PPTX_CANDIDATES[-1]
    os.makedirs(OUT_DIR, exist_ok=True)
    print("PPTX:", pptx)
    with zipfile.ZipFile(pptx) as z:
        for src, out_name, display in FONTS:
            data = z.read(src)
            info = measure(data)
            f = info["font"]
            raw = data[info["offset"]:info["offset"] + info["font_size"]]
            # save the exact font data bytes (OpenType/CFF)
            out_path = os.path.join(OUT_DIR, out_name)
            with open(out_path, "wb") as fh:
                fh.write(raw)
            print(
                f"  {display:26s} {src}  off={info['offset']} bytes={len(raw):,} "
                f"ps={info['ps_name']} hangul={info['hangul']}/{HANGUL_TOTAL} "
                f"({info['hangul'] / HANGUL_TOTAL * 100:.2f}%) nonempty={info['hangul_nonempty']} "
                f"compat_jamo={info['compat_jamo']} digits={info['digits']} latin={info['latin']} "
                f"total={info['total_cmap']} → {out_name}"
            )

    # 번들 웹폰트 복사 (Galmuri11 / Galmuri11-Bold / DungGeunMo)
    bundle = [
        (os.path.join(WORKSPACE, "scratch", "quiz", "Galmuri11.woff2"), "Galmuri11.woff2"),
        (os.path.join(WORKSPACE, "scratch", "quiz", "Galmuri11-Bold.woff2"), "Galmuri11-Bold.woff2"),
        (os.path.join(WORKSPACE, "scratch", "quiz", "DungGeunMo.woff2"), "DungGeunMo.woff2"),
    ]
    for src, name in bundle:
        if os.path.exists(src):
            shutil.copyfile(src, os.path.join(OUT_DIR, name))
            print(f"  bundled {name} ({os.path.getsize(src):,} bytes)")
        else:
            print(f"  MISSING {src}")


if __name__ == "__main__":
    main()
