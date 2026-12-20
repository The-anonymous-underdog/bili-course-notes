#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""md2docx.py <in.md> <out.docx> [--title T] — 把受控 Markdown 转成排版过的 Word 文档。

支持：标题 #/##/###/####、无序列表、有序列表、引用、表格、分隔线、行内加粗/斜体/代码、
围栏代码块；mermaid mindmap 代码块会渲染成 Word 原生分级大纲（根节点加粗），
让「知识地图」在 Word 里是真正的层级结构，而不是一串代码。

面向中文排版：正文宋体、标题微软雅黑、1.35 倍行距。
"""
from __future__ import annotations

import re
import sys

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Pt, RGBColor, Cm

BODY_FONT_CN = "宋体"
BODY_FONT_EN = "Calibri"
HEAD_FONT_CN = "微软雅黑"
MONO_FONT = "Consolas"

BT = "\x60"
FENCE = BT * 3

HEAD_COLORS = {
    1: RGBColor(0x1F, 0x3A, 0x5F),
    2: RGBColor(0x1F, 0x4E, 0x79),
    3: RGBColor(0x2E, 0x6D, 0xA4),
    4: RGBColor(0x44, 0x44, 0x44),
}

_INLINE_RE = re.compile(r"(\*\*[^*]+\*\*|\*[^*]+\*|" + BT + r"[^" + BT + r"]+" + BT + r")")


def _set_font(run, cn=BODY_FONT_CN, en=BODY_FONT_EN, size=None, bold=None, italic=None,
              color=None):
    """给一个 run 同时设置拉丁字体与东亚字体（中文必须走 eastAsia 才生效）。"""
    run.font.name = en
    rpr = run._element.get_or_add_rPr()
    rfonts = rpr.get_or_add_rFonts()
    rfonts.set(qn("w:eastAsia"), cn)
    if size is not None:
        run.font.size = Pt(size)
    if bold is not None:
        run.bold = bold
    if italic is not None:
        run.italic = italic
    if color is not None:
        run.font.color.rgb = color


def add_inline(paragraph, text, size=None, color=None):
    """解析 **加粗** / *斜体* / 行内代码并逐段写入 run。"""
    for tok in _INLINE_RE.split(text):
        if not tok:
            continue
        if tok.startswith("**") and tok.endswith("**") and len(tok) >= 4:
            r = paragraph.add_run(tok[2:-2])
            _set_font(r, size=size, bold=True, color=color)
        elif tok.startswith(BT) and tok.endswith(BT) and len(tok) >= 3:
            r = paragraph.add_run(tok[1:-1])
            _set_font(r, cn=MONO_FONT, en=MONO_FONT, size=size,
                      color=RGBColor(0xB0, 0x30, 0x60))
        elif tok.startswith("*") and tok.endswith("*") and len(tok) >= 2:
            r = paragraph.add_run(tok[1:-1])
            _set_font(r, size=size, italic=True, color=color)
        else:
            r = paragraph.add_run(tok)
            _set_font(r, size=size, color=color)


def _shade(paragraph, hex_fill):
    """给段落加浅色底纹（引用/代码块用）。"""
    ppr = paragraph._p.get_or_add_pPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), hex_fill)
    ppr.append(shd)


def _mindmap_text(s):
    t = s.strip()
    t = re.sub(r"^root\s*", "", t)
    for _ in range(3):
        if t.startswith("((") and t.endswith("))"):
            t = t[2:-2].strip()
        elif t.startswith("[") and t.endswith("]"):
            t = t[1:-1].strip()
        elif t.startswith("(") and t.endswith(")"):
            t = t[1:-1].strip()
        elif t.startswith("{") and t.endswith("}"):
            t = t[1:-1].strip()
        else:
            break
    return t.strip()


def _render_mindmap(doc, lines):
    """mindmap 代码块 → Word 分级大纲（根节点加粗，子节点分级项目符号）。"""
    nodes = []
    for ln in lines:
        s = ln.rstrip()
        if not s.strip() or s.strip().lower() == "mindmap":
            continue
        indent = len(s) - len(s.lstrip(" "))
        text = _mindmap_text(s)
        if text:
            nodes.append((indent, text))
    if not nodes:
        return
    root_indent = min(i for i, _ in nodes)
    root_idx = next(k for k, (i, _) in enumerate(nodes) if i == root_indent)
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(6)
    p.paragraph_format.space_after = Pt(6)
    _set_font(p.add_run(nodes[root_idx][1]), cn=HEAD_FONT_CN, size=15, bold=True,
              color=HEAD_COLORS[2])
    rest = [(i, t) for k, (i, t) in enumerate(nodes) if k != root_idx]
    if not rest:
        return
    indents = sorted({i for i, _ in rest})
    ind2lvl = {i: min(idx, 2) for idx, i in enumerate(indents)}
    styles = ["List Bullet", "List Bullet 2", "List Bullet 3"]
    for i, t in rest:
        para = doc.add_paragraph(style=styles[ind2lvl[i]])
        para.paragraph_format.space_after = Pt(2)
        add_inline(para, t, size=11)


def _flush_table(doc, rows):
    if not rows:
        return
    width = max(len(r) for r in rows)
    table = doc.add_table(rows=len(rows), cols=width)
    table.style = "Table Grid"
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    for ri, row in enumerate(rows):
        for ci in range(width):
            cell = table.cell(ri, ci)
            cell.text = ""
            para = cell.paragraphs[0]
            add_inline(para, row[ci] if ci < len(row) else "", size=10)
            if ri == 0:
                for run in para.runs:
                    run.bold = True
    doc.add_paragraph()


def _split_row(line):
    raw = line.strip()
    if raw.startswith("|"):
        raw = raw[1:]
    if raw.endswith("|"):
        raw = raw[:-1]
    return [c.strip() for c in raw.split("|")]


def _is_separator_row(line):
    return bool(re.match(r"^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$", line.strip()))


def convert(md_path, docx_path, title=None):
    with open(md_path, "r", encoding="utf-8") as f:
        lines = f.read().split("\n")

    doc = Document()
    section = doc.sections[0]
    section.top_margin = Cm(2.2)
    section.bottom_margin = Cm(2.2)
    section.left_margin = Cm(2.4)
    section.right_margin = Cm(2.4)

    normal = doc.styles["Normal"]
    normal.font.name = BODY_FONT_EN
    normal.font.size = Pt(11)
    normal.element.get_or_add_rPr().get_or_add_rFonts().set(qn("w:eastAsia"), BODY_FONT_CN)
    normal.paragraph_format.line_spacing = 1.35
    normal.paragraph_format.space_after = Pt(4)

    for lvl, size in ((1, 20), (2, 15), (3, 13), (4, 12)):
        st = doc.styles["Heading %d" % lvl]
        st.font.name = HEAD_FONT_CN
        st.font.color.rgb = HEAD_COLORS[lvl]
        st.font.size = Pt(size)
        st.element.get_or_add_rPr().get_or_add_rFonts().set(qn("w:eastAsia"), HEAD_FONT_CN)

    if title:
        doc.core_properties.title = title
    doc.core_properties.author = "dsh-bili-course-notes"

    i = 0
    in_code = False
    code_lines = []
    table_rows = []

    def flush_code():
        nonlocal in_code, code_lines
        if not code_lines:
            in_code = False
            return
        first = next((ln.strip() for ln in code_lines if ln.strip()), "")
        if first.lower().startswith("mindmap"):
            _render_mindmap(doc, code_lines)
        else:
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Pt(14)
            p.paragraph_format.line_spacing = 1.0
            _shade(p, "F4F5F7")
            for j, cl in enumerate(code_lines):
                run = p.add_run((cl if j == 0 else "\n" + cl))
                _set_font(run, cn=MONO_FONT, en=MONO_FONT, size=9)
        in_code = False
        code_lines = []

    def flush_table():
        nonlocal table_rows
        if table_rows:
            _flush_table(doc, table_rows)
        table_rows = []

    while i < len(lines):
        line = lines[i]
        stripped = line.strip()

        if stripped.startswith(FENCE):
            flush_table()
            if in_code:
                flush_code()
            else:
                in_code = True
                code_lines = []
            i += 1
            continue

        if in_code:
            code_lines.append(line)
            i += 1
            continue

        if len(stripped) > 1 and stripped.startswith("|") and stripped.endswith("|"):
            if _is_separator_row(stripped):
                i += 1
                continue
            table_rows.append(_split_row(line))
            i += 1
            continue
        flush_table()

        if stripped == "" or stripped in ("---", "***", "___"):
            i += 1
            continue
        if stripped.startswith("<!--") and stripped.endswith("-->"):
            i += 1
            continue

        m = re.match(r"^(#{1,4})\s+(.*)$", stripped)
        if m:
            level = len(m.group(1))
            h = doc.add_heading("", level=level)
            add_inline(h, m.group(2), color=HEAD_COLORS[level])
            i += 1
            continue

        m = re.match(r"^(\s*)[-*+]\s+(.*)$", line)
        if m:
            indent = len(m.group(1))
            level = min(indent // 2 + 1, 3)
            style = ["List Bullet", "List Bullet 2", "List Bullet 3"][level - 1]
            p = doc.add_paragraph(style=style)
            p.paragraph_format.space_after = Pt(2)
            add_inline(p, m.group(2))
            i += 1
            continue

        m = re.match(r"^(\s*)\d+[.)]\s+(.*)$", line)
        if m:
            indent = len(m.group(1))
            style = ["List Number", "List Number 2", "List Number 3"][min(indent // 2, 2)]
            p = doc.add_paragraph(style=style)
            p.paragraph_format.space_after = Pt(2)
            add_inline(p, m.group(2))
            i += 1
            continue

        if stripped.startswith(">"):
            text = stripped.lstrip(">").strip()
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Pt(12)
            p.paragraph_format.space_before = Pt(4)
            p.paragraph_format.space_after = Pt(8)
            _shade(p, "EFF6FB")
            add_inline(p, text, color=RGBColor(0x33, 0x44, 0x55))
            i += 1
            continue

        p = doc.add_paragraph()
        add_inline(p, stripped)
        i += 1

    flush_table()
    if in_code:
        flush_code()

    doc.save(docx_path)
    print("OK " + docx_path)


if __name__ == "__main__":
    argv = sys.argv[1:]
    title_arg = None
    if "--title" in argv:
        idx = argv.index("--title")
        title_arg = argv[idx + 1] if idx + 1 < len(argv) else None
        argv = argv[:idx] + argv[idx + 2:]
    if len(argv) < 2:
        print("usage: md2docx.py <in.md> <out.docx> [--title T]", file=sys.stderr)
        sys.exit(2)
    convert(argv[0], argv[1], title_arg)
