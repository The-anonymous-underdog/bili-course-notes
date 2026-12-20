
from pathlib import Path
from PIL import Image, ImageDraw

S = 256
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# 渐变圆角底
for y in range(S):
    t = y / (S - 1)
    r = int(0x25 + (0x4F - 0x25) * t)
    g = int(0x63 + (0x8E - 0x63) * t)
    b = int(0xEB + (0xF7 - 0xEB) * t)
    d.line([(0, y), (S, y)], fill=(r, g, b, 255))
mask = Image.new("L", (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle([0, 0, S - 1, S - 1], radius=56, fill=255)
img.putalpha(mask)

# 白色页片
page = Image.new("RGBA", (S, S), (0, 0, 0, 0))
pd = ImageDraw.Draw(page)
pd.rounded_rectangle([64, 48, 192, 208], radius=16, fill=(255, 255, 255, 240))
img = Image.alpha_composite(img, page)

# 页面上的“笔记线”
lines = Image.new("RGBA", (S, S), (0, 0, 0, 0))
ld = ImageDraw.Draw(lines)
for i, w in enumerate([96, 80, 100, 64]):
    y = 92 + i * 28
    ld.rounded_rectangle([84, y, 84 + w, y + 10], radius=5, fill=(0x25, 0x63, 0xEB, 210))
# 右下角强调点
ld.ellipse([150, 168, 186, 204], fill=(0x16, 0xA3, 0x4A, 235))
img = Image.alpha_composite(img, lines)

sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
assets=Path(__file__).resolve().parent
img.save(assets/"app.ico",format="ICO",sizes=sizes)
img.save(assets/"app.png",format="PNG")
print("OK")
