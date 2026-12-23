"""Bakes the site fonts into src/art/type.json, so the newspaper can be drawn without a font library.
Only needed when the fonts change:  pip install fonttools brotli && python3 scripts/bake-type.py"""
import json
import string
from pathlib import Path
from fontTools.pens.basePen import BasePen
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

ROOT = Path(__file__).resolve().parent.parent
STYLES = {"display": ("bricolage-grotesque", 740), "text": ("public-sans", 400), "bold": ("public-sans", 680)}
KERNED = string.ascii_letters + string.digits + ".,:;-!?'\"’“”„äöüÄÖÜß "


class Outline(BasePen):
    def __init__(self, glyphs, scale):
        super().__init__(glyphs)
        self.out, self.k = [], scale

    def add(self, op, *points):
        self.out.append(op + " ".join(f"{round(x * self.k)} {round(y * self.k)}" for x, y in points))

    def _moveTo(self, p): self.add("M", p)
    def _lineTo(self, p): self.add("L", p)
    def _qCurveToOne(self, a, b): self.add("Q", a, b)
    def _curveToOne(self, a, b, c): raise ValueError("expected quadratic outlines")
    def _closePath(self): self.out.append("Z")


def kerning(font, cmap, scale):
    names = {cmap[ord(c)]: c for c in KERNED if ord(c) in cmap}
    gpos = font["GPOS"].table
    lookups = sorted({i for f in gpos.FeatureList.FeatureRecord if f.FeatureTag == "kern" for i in f.Feature.LookupListIndex})
    pairs = {}
    for index in lookups:
        done = set()
        for sub in gpos.LookupList.Lookup[index].SubTable:
            sub = getattr(sub, "ExtSubTable", sub)
            if sub.LookupType != 2:
                continue
            for i, left in enumerate(sub.Coverage.glyphs):
                if left not in names:
                    continue
                if sub.Format == 1:
                    found = {r.SecondGlyph: r.Value1 for r in sub.PairSet[i].PairValueRecord}
                else:
                    row = sub.Class1Record[sub.ClassDef1.classDefs.get(left, 0)].Class2Record
                    found = {g: row[sub.ClassDef2.classDefs.get(g, 0)].Value1 for g in names}
                for right, value in found.items():
                    if right not in names or (left, right) in done:
                        continue
                    done.add((left, right))
                    move = round((getattr(value, "XAdvance", 0) or 0) * scale) if value else 0
                    if move:
                        pairs[names[left] + names[right]] = move
    return pairs


baked = {}
for style, (file, weight) in STYLES.items():
    font = instantiateVariableFont(TTFont(ROOT / f"site/larpcord/fonts/{file}.woff2"), {"wght": weight})
    scale = 1000 / font["head"].unitsPerEm
    glyphs, cmap = font.getGlyphSet(), font.getBestCmap()
    letters = {}
    for code, name in sorted(cmap.items()):
        pen = Outline(glyphs, scale)
        glyphs[name].draw(pen)
        letters[chr(code)] = [round(glyphs[name].width * scale), "".join(pen.out)]
    baked[style] = {"glyphs": letters, "kern": kerning(font, cmap, scale)}
    print(style, len(letters), "glyphs,", len(baked[style]["kern"]), "kerning pairs")
(ROOT / "src/art/type.json").write_text(json.dumps(baked, ensure_ascii=False, separators=(",", ":")))
