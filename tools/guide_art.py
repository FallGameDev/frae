"""Death guide pictures in Aidan's pictogram style: his 3 drawings (tools/guide_art/)
plus extra pages built from the same person. Magenta = see-through. Run: python3 tools/guide_art.py"""
import os
from PIL import Image, ImageDraw, ImageFont
HERE = os.path.dirname(os.path.abspath(__file__))
W, H, WHITE, RED = 1280, 720, (255, 255, 255, 255), (255, 0, 0, 255)

def key(name):
    # magenta background: green tells how white a pixel is, missing blue how red it is
    im = Image.open(os.path.join(HERE, 'guide_art', name)).convert('RGB')
    out = [(255, 255, 255, g) if g else (255, 0, 0, 255 - b) for r, g, b in im.getdata()]
    new = Image.new('RGBA', im.size); new.putdata(out); return new

flash, masked, office = key('flash.png'), key('mask.png'), key('office.png')
body = masked.crop((200, 152, 455, 690))                       # his person, without the head

def save(name, im):
    im = im.crop(im.getbbox())                                 # trim, so the picture is as big as it can be
    im.thumbnail((400, 300)); im.save(os.path.join(HERE, '..', 'guide', name + '.png'))

def page():
    im = Image.new('RGBA', (W, H)); d = ImageDraw.Draw(im)
    im.alpha_composite(body, (150, 160)); d.ellipse((227, 40, 328, 142), fill=WHITE)
    return im, d

def words(d, xy, text, size):
    d.text(xy, text, font=ImageFont.truetype(os.path.join(HERE, '..', '1', 'assets', 'fonts', 'VCR_OSD_MONO.ttf'), size),
           fill=WHITE, anchor='mm')

save('flash46', flash)
plain = flash.copy(); plain.paste((0, 0, 0, 0), (360, 340, 680, 490)); save('flash', plain)
save('mask', masked)
# the office, with each mix of red spots
spots = {'hall': (494, 103, 786, 245), 'left': (304, 397, 333, 550), 'right': (949, 400, 978, 553)}
for which in ('hall', 'left', 'right', 'all'):
    im = office.copy(); d = ImageDraw.Draw(im)
    for k, (x0, y0, x1, y1) in spots.items():
        if which not in (k, 'all'):                            # hide this spot, then mend the wall under it
            d.rectangle((x0, y0, x1 - 1, y1 - 1), fill=(0, 0, 0, 0))
            if k == 'hall': d.rectangle((x0, 148, x1, 162), fill=WHITE)
    save('office-' + which, im)
# extra pages
im, d = page(); d.rectangle((760, 60, 1100, 690), fill=RED); d.ellipse((800, 360, 850, 410), fill=WHITE)
d.line((430, 330, 720, 330), fill=WHITE, width=50); save('door', im)
im, d = page(); d.rectangle((640, 140, 1180, 500), outline=WHITE, width=36); d.polygon([(840, 240), (840, 400), (990, 320)], fill=WHITE); save('cams', im)
im, d = page(); d.rectangle((620, 220, 1150, 500), outline=WHITE, width=36); d.rectangle((1150, 300, 1200, 420), fill=WHITE); d.rectangle((665, 265, 790, 455), fill=RED); save('battery', im)
im, d = page(); d.rectangle((640, 340, 980, 620), fill=WHITE); d.line((980, 470, 1080, 470, 1080, 370), fill=WHITE, width=36); d.ellipse((1045, 310, 1115, 380), fill=WHITE)
for x in (700, 860): d.ellipse((x, 230, x + 70, 285), fill=WHITE); d.line((x + 60, 255, x + 60, 100), fill=WHITE, width=20)
save('music', im)
im, d = page()
for r in (110, 220, 330): d.arc((900 - r, 300 - r, 900 + r, 300 + r), 135, 225, fill=WHITE, width=40)
d.ellipse((930, 250, 1030, 350), fill=RED); save('listen', im)
im, d = page(); words(d, (850, 260), 'TAP', 260); words(d, (850, 500), 'TAP', 180); save('tap', im)
im = Image.new('RGBA', (W, H)); words(ImageDraw.Draw(im), (640, 360), '6 AM', 460); save('sixam', im)
