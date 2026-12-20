#!/usr/bin/env python3
"""
build_game1.py
Builds the web version of Fried Rice at Eddie's (game 1) from the Scratch .sb3.

  python3 tools/build_game1.py path/to/unzipped_sb3_folder
  python3 tools/build_game1.py --code      (only the game code changed: quick)

What it does:
  1. Reads project.json
  2. Applies the edits for the web version (see mods.py):
       - text-only sprites become real text
       - the copyright sprite is removed
       - camera views keep one empty room picture and draw the
         characters (Eddy, Cheddy, Weddy, Endo) as separate pictures
       - costumes that no script can ever show are dropped
  3. Converts assets: PNG -> WebP, WAV -> MP3, SVGs with photos or text -> WebP
  4. flatten.py paints every picture into one plain image file
     (1/assets/img/<group>/<name>.webp) and lists them in tools/game/names.js
  5. Writes 1/index.html: the hand-written game (tools/game/*.js) in <script>.
     The Scratch scripts are NOT converted: the game logic was rewritten
     by hand in tools/game/game.js.
"""
import hashlib, io, json, os, re, shutil, subprocess, sys
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from render import Renderer, font_css

REPO = os.path.dirname(HERE)
OUT = os.path.join(REPO, '1')
ASSETS = os.path.join(OUT, 'assets')


# Sounds controlled by the Music slider (everything else uses the Sound slider)
MUSIC = {'Menu', 'ColdPresc B', 'Fried Rice At Eddies (1)_E_major__bpm_103', 'circus', 'music box',
         'pirate song2', 'Download (5)', 'shimmy-shimmy-yay-made-with-Voicemod', 'chimes 2'}

# Phone calls recorded again (tools/calls/): Scratch sound name -> new file.
# Night 5 keeps its original call.
NEW_CALLS = {'voiceover1c': 'night1.mp3', 'voiceover2a': 'night2.mp3',
             'voiceover3': 'night3.mp3', 'voiceover4': 'night4.mp3'}

# texts.json groups: which sprites' words go in which group
TEXT_GROUPS = [
    ('Title menu', ['FNaF text', 'dine in', 'new game', 'continue', '6th Night', 'Custom Night', 'selection', 'SettingsButton']),
    ('Settings', []),
    ('Night start and clock', ['what day', 'time AM', 'night', '6am fore', '6am back']),
    ('Office', ['Power Left %', 'Usage word', 'office', 'Phone Calls', 'left button panel', 'right button panel']),
    ('Cameras', ['CAM']),
    ('Custom night', ['Ready']),
    ('Endings and game over', ['Backdrop']),
    ('Hallucinations', ['hallucinations']),
    ('Secret ending', ['Secret??//']),
]
SETTINGS_TEXTS = ['Settings', 'Jumpscares', 'ON', 'OFF', 'Music', 'Sound', 'Mods', 'CONFIRM', 'Debug mode', 'Golden Freddy Rate?',
                  'Select a file', 'FILE', 'EMPTY', 'Night', 'ERASE', 'Save file', 'CHANGE',
                  'Saving and achievements are off', 'no saving or achievements while on']
CHARACTER_NAMES = ['Eddie', 'Weddy', 'Cheddy', '???']


def default_texts(data):
    """All the words the game shows, grouped, as {group: {text: text}} for texts.json."""
    out = {g: {} for g, _ in TEXT_GROUPS}
    out['Custom night'] = {}
    out['Settings'] = {t: t for t in SETTINGS_TEXTS}
    out['Phone'] = {t: t for t in ['AM', 'Aidan', 'Manager', 'incoming call...']}   # the call banner
    # achievement names and descriptions (read from tools/game/achievements.js)
    ach = open(os.path.join(HERE, 'game', 'achievements.js'), encoding='utf-8').read()
    words = ['Achievements', 'Achievement Unlocked!', 'Hidden achievement', 'Keep playing to find it.', 'Unlocked', 'BACK']
    words += [w for pair in re.findall(r'name: "([^"]+)",\s*desc: "([^"]+)"', ach) for w in pair]
    out['Achievements'] = {t: t for t in words}
    # camera names shown on the monitor
    out.setdefault('Cameras', {}).update({t: t for t in ['CAM', 'Show Stage', 'Entrance', 'Dining Area', 'Pirate Cove', 'West Hall',
        'W. Hall Corner', 'Supply Closet', 'East Hall', 'E. Hall Corner', 'Backstage', 'Kitchen', 'Restrooms']})
    out['Characters'] = {}
    for t in data:
        group = next((g for g, names in TEXT_GROUPS if any(t['name'] == n or t['name'].startswith(n) for n in names)), None)
        for c in t['costumes']:
            for L in c['layers']:
                s = L.get('text')
                if s is None or s.strip() == '' or s.strip().isdigit():
                    continue           # single digits (clock, power) are not worth changing
                if s in CHARACTER_NAMES:
                    out['Characters'][s] = s
                elif L.get('group'):
                    out.setdefault(L['group'], {})[s] = s
                elif group:
                    out[group][s] = s
    return {g: v for g, v in out.items() if v}


def slug(s):
    return re.sub(r'[^a-z0-9]+', '-', s.lower()).strip('-')[:48] or 'x'


class Builder:
    def __init__(self, sb3_dir, fonts):
        self.src = sb3_dir
        self.out_root = OUT
        self.project = json.load(open(os.path.join(sb3_dir, 'project.json')))
        self.done = {}            # source file -> converted record (so shared files convert once)
        self.used_names = set()
        self.renderer = Renderer(font_css(fonts))
        for d in ('img', 'snd', 'fonts', 'characters'):
            os.makedirs(os.path.join(ASSETS, d), exist_ok=True)

    # ---------------------------------------------------------------- names
    def out_name(self, folder, base, ext):
        name, n = base, 1
        while f'{folder}/{name}.{ext}' in self.used_names:
            n += 1
            name = f'{base}-{n}'
        self.used_names.add(f'{folder}/{name}.{ext}')
        return f'assets/{folder}/{name}.{ext}'

    # --------------------------------------------------------------- images
    def save_webp(self, im, rel):
        """Photos get small lossy WebP; simple flat pictures stay lossless."""
        path = os.path.join(OUT, rel)
        im = im.convert('RGBA')
        colors = im.getcolors(4096)
        if colors is not None and len(colors) <= 256:
            im.save(path, 'WEBP', lossless=True, method=6)
        else:
            im.save(path, 'WEBP', quality=86, method=6)

    def svg_size(self, text):
        m = re.search(r'viewBox="([^"]+)"', text)
        if m:
            vb = [float(v) for v in re.split(r'[\s,]+', m.group(1).strip())]
            return vb[0], vb[1], vb[2], vb[3]
        w = float(re.search(r'width="([\d.]+)', text).group(1))
        h = float(re.search(r'height="([\d.]+)', text).group(1))
        return 0, 0, w, h

    def image_file(self, md5ext, label):
        """Convert one costume file. Returns {src, w, h, ox, oy} in costume units."""
        if md5ext in self.done:
            return self.done[md5ext]
        path = os.path.join(self.src, md5ext)
        if md5ext.endswith('.svg'):
            text = open(path, encoding='utf-8', errors='replace').read()
            ox, oy, w, h = self.svg_size(text)
            if '<image' in text or '<text' in text:
                # photos or fonts inside: flatten to a picture at 2x (same detail Scratch shows)
                png = self.renderer.svg_to_png(text, w, h, 2)
                rel = self.out_name('img', label, 'webp')
                self.save_webp(Image.open(io.BytesIO(png)), rel)
            else:
                rel = self.out_name('img', label, 'svg')
                shutil.copy(path, os.path.join(OUT, rel))
            rec = dict(src=rel, w=w, h=h, ox=ox, oy=oy)
        else:
            im = Image.open(path)
            rel = self.out_name('img', label, 'webp')
            self.save_webp(im, rel)
            rec = dict(src=rel, w=im.width, h=im.height, ox=0, oy=0, px=True)
        self.done[md5ext] = rec
        return rec

    def costume(self, target, c):
        res = c.get('bitmapResolution', 1)
        if c['dataFormat'] == 'svg':
            text = open(os.path.join(self.src, c['md5ext']), encoding='utf-8', errors='replace').read()
            if '<text' in text:
                return self.costume_with_words(target, c, text)
        rec = self.image_file(c['md5ext'], slug(f"{target['name']}-{c['name']}"))
        w, h = rec['w'] / res, rec['h'] / res
        cx = (c.get('rotationCenterX', 0)) / res - rec['ox']
        cy = (c.get('rotationCenterY', 0)) / res - rec['oy']
        return dict(name=c['name'], w=round(w, 3), h=round(h, 3), cx=round(cx, 3), cy=round(cy, 3),
                    layers=[dict(img=rec['src'], x=0, y=0, w=round(w, 3), h=round(h, 3))])

    def costume_with_words(self, target, c, text):
        """An SVG drawing with words: the words become real text, the rest becomes a picture."""
        import xml.etree.ElementTree as ET
        from cameras import take_text
        ox, oy, w, h = self.svg_size(text)
        root = ET.fromstring(text)
        words = take_text(root, ox, oy, target['name'])
        png = self.renderer.svg_to_png(ET.tostring(root, encoding='unicode'), w, h, 2)
        rel = self.out_name('img', slug(f"{target['name']}-{c['name']}"), 'webp')
        self.save_webp(Image.open(io.BytesIO(png)), rel)
        return dict(name=c['name'], w=round(w, 3), h=round(h, 3),
                    cx=round(c['rotationCenterX'] - ox, 3), cy=round(c['rotationCenterY'] - oy, 3),
                    layers=[dict(img=rel, x=0, y=0, w=round(w, 3), h=round(h, 3))] + words)

    # --------------------------------------------------------------- sounds
    def sound(self, target, s):
        key = s['md5ext']
        music = 1 if s['name'] in MUSIC else 0
        if key in self.done:
            return dict(name=s['name'], src=self.done[key], music=music)
        path = os.path.join(self.src, key)
        rel = self.out_name('snd', slug(s['name']), 'mp3')
        codec = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name',
                                '-of', 'csv=p=0', path], capture_output=True, text=True).stdout.strip()
        if key.endswith('.mp3') and codec == 'mp3':
            shutil.copy(path, os.path.join(OUT, rel))
        else:
            subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', path, '-codec:a', 'libmp3lame', '-q:a', '3',
                            os.path.join(OUT, rel)], check=True)
        self.done[key] = rel
        return dict(name=s['name'], src=rel, music=music)

    # ---------------------------------------------------------------- data
    def target_data(self, t, costumes):
        locals_ = {}
        seen = {}
        for vid, v in t['variables'].items():
            n = v[0]
            seen[n] = seen.get(n, 0) + 1
            locals_[n if seen[n] == 1 else f'{n} ({seen[n]})'] = v[1]
        return dict(
            name=t['name'], isStage=t['isStage'],
            costumes=costumes,
            sounds=[self.sound(t, s) for s in t['sounds']],
            start=dict(
                x=t.get('x', 0), y=t.get('y', 0), dir=t.get('direction', 90), size=t.get('size', 100),
                visible=t.get('visible', True), costumeIndex=t['currentCostume'],
                rotationStyle=t.get('rotationStyle', 'all around'), draggable=t.get('draggable', False),
                volume=t.get('volume', 100), layer=t.get('layerOrder', 0), vars=locals_))


def write_page():
    """1/index.html: the page, the hand-written game and the settings/mods UI, all in <script>.
    (Small pictures are packed into embedded.js as base64; the other pictures and sounds are plain files in 1/assets, listed by names.js.)"""
    game_dir = os.path.join(HERE, 'game')
    code = '\n\n'.join(open(os.path.join(game_dir, f), encoding='utf-8').read()
                        for f in ('names.js', 'words.js', 'embedded.js', 'pictures.js', 'sound.js', 'vhs.js', 'pause.js', 'game.js', 'guide.js', 'secret.js', 'achievements.js'))

    # the devlog (Settings > Devlog): this tape's updates from tools/devlog.json
    log = [e for e in json.load(open(os.path.join(HERE, 'devlog.json'), encoding='utf-8')) if 1 in e['tapes']]
    code = 'const DEVLOG = ' + json.dumps(log, ensure_ascii=False) + ';\n\n' + code
    # global settings + accounts (shared with the tape menu) go first
    code = open(os.path.join(HERE, 'global.js'), encoding='utf-8').read() + '\n\n' + code
    ui = open(os.path.join(HERE, 'ui.js'), encoding='utf-8').read()
    #!/usr/bin/env python3
"""
build_game1.py
Builds the web version of Fried Rice at Eddie's (game 1) from the Scratch .sb3.

  python3 tools/build_game1.py path/to/unzipped_sb3_folder
  python3 tools/build_game1.py --code      (only the game code changed: quick)

What it does:
  1. Reads project.json
  2. Applies the edits for the web version (see mods.py):
       - text-only sprites become real text
       - the copyright sprite is removed
       - camera views keep one empty room picture and draw the
         characters (Eddy, Cheddy, Weddy, Endo) as separate pictures
       - costumes that no script can ever show are dropped
  3. Converts assets: PNG -> WebP, WAV -> MP3, SVGs with photos or text -> WebP
  4. flatten.py paints every picture into one plain image file
     (1/assets/img/<group>/<name>.webp) and lists them in tools/game/names.js
  5. Writes 1/index.html: the hand-written game (tools/game/*.js) in <script>.
     The Scratch scripts are NOT converted: the game logic was rewritten
     by hand in tools/game/game.js.
"""
import hashlib, io, json, os, re, shutil, subprocess, sys
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from render import Renderer, font_css

REPO = os.path.dirname(HERE)
OUT = os.path.join(REPO, '1')
ASSETS = os.path.join(OUT, 'assets')


# Sounds controlled by the Music slider (everything else uses the Sound slider)
MUSIC = {'Menu', 'ColdPresc B', 'Fried Rice At Eddies (1)_E_major__bpm_103', 'circus', 'music box',
         'pirate song2', 'Download (5)', 'shimmy-shimmy-yay-made-with-Voicemod', 'chimes 2'}

# Phone calls recorded again (tools/calls/): Scratch sound name -> new file.
# Night 5 keeps its original call.
NEW_CALLS = {'voiceover1c': 'night1.mp3', 'voiceover2a': 'night2.mp3',
             'voiceover3': 'night3.mp3', 'voiceover4': 'night4.mp3'}

# texts.json groups: which sprites' words go in which group
TEXT_GROUPS = [
    ('Title menu', ['FNaF text', 'dine in', 'new game', 'continue', '6th Night', 'Custom Night', 'selection', 'SettingsButton']),
    ('Settings', []),
    ('Night start and clock', ['what day', 'time AM', 'night', '6am fore', '6am back']),
    ('Office', ['Power Left %', 'Usage word', 'office', 'Phone Calls', 'left button panel', 'right button panel']),
    ('Cameras', ['CAM']),
    ('Custom night', ['Ready']),
    ('Endings and game over', ['Backdrop']),
    ('Hallucinations', ['hallucinations']),
    ('Secret ending', ['Secret??//']),
]
SETTINGS_TEXTS = ['Settings', 'Jumpscares', 'ON', 'OFF', 'Music', 'Sound', 'Mods', 'CONFIRM', 'Debug mode', 'Golden Freddy Rate?',
                  'Select a file', 'FILE', 'EMPTY', 'Night', 'ERASE', 'Save file', 'CHANGE',
                  'Saving and achievements are off', 'no saving or achievements while on']
CHARACTER_NAMES = ['Eddie', 'Weddy', 'Cheddy', '???']


def default_texts(data):
    """All the words the game shows, grouped, as {group: {text: text}} for texts.json."""
    out = {g: {} for g, _ in TEXT_GROUPS}
    out['Custom night'] = {}
    out['Settings'] = {t: t for t in SETTINGS_TEXTS}
    out['Phone'] = {t: t for t in ['AM', 'Aidan', 'Manager', 'incoming call...']}   # the call banner
    # achievement names and descriptions (read from tools/game/achievements.js)
    ach = open(os.path.join(HERE, 'game', 'achievements.js'), encoding='utf-8').read()
    words = ['Achievements', 'Achievement Unlocked!', 'Hidden achievement', 'Keep playing to find it.', 'Unlocked', 'BACK']
    words += [w for pair in re.findall(r'name: "([^"]+)",\s*desc: "([^"]+)"', ach) for w in pair]
    out['Achievements'] = {t: t for t in words}
    # camera names shown on the monitor
    out.setdefault('Cameras', {}).update({t: t for t in ['CAM', 'Show Stage', 'Entrance', 'Dining Area', 'Pirate Cove', 'West Hall',
        'W. Hall Corner', 'Supply Closet', 'East Hall', 'E. Hall Corner', 'Backstage', 'Kitchen', 'Restrooms']})
    out['Characters'] = {}
    for t in data:
        group = next((g for g, names in TEXT_GROUPS if any(t['name'] == n or t['name'].startswith(n) for n in names)), None)
        for c in t['costumes']:
            for L in c['layers']:
                s = L.get('text')
                if s is None or s.strip() == '' or s.strip().isdigit():
                    continue           # single digits (clock, power) are not worth changing
                if s in CHARACTER_NAMES:
                    out['Characters'][s] = s
                elif L.get('group'):
                    out.setdefault(L['group'], {})[s] = s
                elif group:
                    out[group][s] = s
    return {g: v for g, v in out.items() if v}


def slug(s):
    return re.sub(r'[^a-z0-9]+', '-', s.lower()).strip('-')[:48] or 'x'


class Builder:
    def __init__(self, sb3_dir, fonts):
        self.src = sb3_dir
        self.out_root = OUT
        self.project = json.load(open(os.path.join(sb3_dir, 'project.json')))
        self.done = {}            # source file -> converted record (so shared files convert once)
        self.used_names = set()
        self.renderer = Renderer(font_css(fonts))
        for d in ('img', 'snd', 'fonts', 'characters'):
            os.makedirs(os.path.join(ASSETS, d), exist_ok=True)

    # ---------------------------------------------------------------- names
    def out_name(self, folder, base, ext):
        name, n = base, 1
        while f'{folder}/{name}.{ext}' in self.used_names:
            n += 1
            name = f'{base}-{n}'
        self.used_names.add(f'{folder}/{name}.{ext}')
        return f'assets/{folder}/{name}.{ext}'

    # --------------------------------------------------------------- images
    def save_webp(self, im, rel):
        """Photos get small lossy WebP; simple flat pictures stay lossless."""
        path = os.path.join(OUT, rel)
        im = im.convert('RGBA')
        colors = im.getcolors(4096)
        if colors is not None and len(colors) <= 256:
            im.save(path, 'WEBP', lossless=True, method=6)
        else:
            im.save(path, 'WEBP', quality=86, method=6)

    def svg_size(self, text):
        m = re.search(r'viewBox="([^"]+)"', text)
        if m:
            vb = [float(v) for v in re.split(r'[\s,]+', m.group(1).strip())]
            return vb[0], vb[1], vb[2], vb[3]
        w = float(re.search(r'width="([\d.]+)', text).group(1))
        h = float(re.search(r'height="([\d.]+)', text).group(1))
        return 0, 0, w, h

    def image_file(self, md5ext, label):
        """Convert one costume file. Returns {src, w, h, ox, oy} in costume units."""
        if md5ext in self.done:
            return self.done[md5ext]
        path = os.path.join(self.src, md5ext)
        if md5ext.endswith('.svg'):
            text = open(path, encoding='utf-8', errors='replace').read()
            ox, oy, w, h = self.svg_size(text)
            if '<image' in text or '<text' in text:
                # photos or fonts inside: flatten to a picture at 2x (same detail Scratch shows)
                png = self.renderer.svg_to_png(text, w, h, 2)
                rel = self.out_name('img', label, 'webp')
                self.save_webp(Image.open(io.BytesIO(png)), rel)
            else:
                rel = self.out_name('img', label, 'svg')
                shutil.copy(path, os.path.join(OUT, rel))
            rec = dict(src=rel, w=w, h=h, ox=ox, oy=oy)
        else:
            im = Image.open(path)
            rel = self.out_name('img', label, 'webp')
            self.save_webp(im, rel)
            rec = dict(src=rel, w=im.width, h=im.height, ox=0, oy=0, px=True)
        self.done[md5ext] = rec
        return rec

    def costume(self, target, c):
        res = c.get('bitmapResolution', 1)
        if c['dataFormat'] == 'svg':
            text = open(os.path.join(self.src, c['md5ext']), encoding='utf-8', errors='replace').read()
            if '<text' in text:
                return self.costume_with_words(target, c, text)
        rec = self.image_file(c['md5ext'], slug(f"{target['name']}-{c['name']}"))
        w, h = rec['w'] / res, rec['h'] / res
        cx = (c.get('rotationCenterX', 0)) / res - rec['ox']
        cy = (c.get('rotationCenterY', 0)) / res - rec['oy']
        return dict(name=c['name'], w=round(w, 3), h=round(h, 3), cx=round(cx, 3), cy=round(cy, 3),
                    layers=[dict(img=rec['src'], x=0, y=0, w=round(w, 3), h=round(h, 3))])

    def costume_with_words(self, target, c, text):
        """An SVG drawing with words: the words become real text, the rest becomes a picture."""
        import xml.etree.ElementTree as ET
        from cameras import take_text
        ox, oy, w, h = self.svg_size(text)
        root = ET.fromstring(text)
        words = take_text(root, ox, oy, target['name'])
        png = self.renderer.svg_to_png(ET.tostring(root, encoding='unicode'), w, h, 2)
        rel = self.out_name('img', slug(f"{target['name']}-{c['name']}"), 'webp')
        self.save_webp(Image.open(io.BytesIO(png)), rel)
        return dict(name=c['name'], w=round(w, 3), h=round(h, 3),
                    cx=round(c['rotationCenterX'] - ox, 3), cy=round(c['rotationCenterY'] - oy, 3),
                    layers=[dict(img=rel, x=0, y=0, w=round(w, 3), h=round(h, 3))] + words)

    # --------------------------------------------------------------- sounds
    def sound(self, target, s):
        key = s['md5ext']
        music = 1 if s['name'] in MUSIC else 0
        if key in self.done:
            return dict(name=s['name'], src=self.done[key], music=music)
        path = os.path.join(self.src, key)
        rel = self.out_name('snd', slug(s['name']), 'mp3')
        codec = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name',
                                '-of', 'csv=p=0', path], capture_output=True, text=True).stdout.strip()
        if key.endswith('.mp3') and codec == 'mp3':
            shutil.copy(path, os.path.join(OUT, rel))
        else:
            subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', path, '-codec:a', 'libmp3lame', '-q:a', '3',
                            os.path.join(OUT, rel)], check=True)
        self.done[key] = rel
        return dict(name=s['name'], src=rel, music=music)

    # ---------------------------------------------------------------- data
    def target_data(self, t, costumes):
        locals_ = {}
        seen = {}
        for vid, v in t['variables'].items():
            n = v[0]
            seen[n] = seen.get(n, 0) + 1
            locals_[n if seen[n] == 1 else f'{n} ({seen[n]})'] = v[1]
        return dict(
            name=t['name'], isStage=t['isStage'],
            costumes=costumes,
            sounds=[self.sound(t, s) for s in t['sounds']],
            start=dict(
                x=t.get('x', 0), y=t.get('y', 0), dir=t.get('direction', 90), size=t.get('size', 100),
                visible=t.get('visible', True), costumeIndex=t['currentCostume'],
                rotationStyle=t.get('rotationStyle', 'all around'), draggable=t.get('draggable', False),
                volume=t.get('volume', 100), layer=t.get('layerOrder', 0), vars=locals_))


def write_page():
    """1/index.html: the page, the hand-written game and the settings/mods UI, all in <script>.
    (Small pictures are packed into embedded.js as base64; the other pictures and sounds are plain files in 1/assets, listed by names.js.)"""
    game_dir = os.path.join(HERE, 'game')
    code = '\n\n'.join(open(os.path.join(game_dir, f), encoding='utf-8').read()
                        for f in ('names.js', 'words.js', 'embedded.js', 'pictures.js', 'sound.js', 'vhs.js', 'pause.js', 'game.js', 'guide.js', 'secret.js', 'achievements.js'))

    # the devlog (Settings > Devlog): this tape's updates from tools/devlog.json
    log = [e for e in json.load(open(os.path.join(HERE, 'devlog.json'), encoding='utf-8')) if 1 in e['tapes']]
    code = 'const DEVLOG = ' + json.dumps(log, ensure_ascii=False) + ';\n\n' + code
    # global settings + accounts (shared with the tape menu) go first
    code = open(os.path.join(HERE, 'global.js'), encoding='utf-8').read() + '\n\n' + code
    ui = open(os.path.join(HERE, 'ui.js'), encoding='utf-8').read()
    /* ============================================================================
   multiplayer.js  (shared by Tape 1 and Tape 2)
   Paste it in AFTER tools/global.js and tools/ui.js, BEFORE the game code.

   What it does
   - Needs a signed in account (uses the same Supabase project as Cloud).
   - Lobby: create a 5 letter code or join one. Max 4 players.
   - Realtime sync over Supabase Realtime (plain WebSocket, no library).
   - Text chat + voice chat (WebRTC, peer to peer, signalled over the same channel).
   - Shared office: any player's flashlight lights the hall / vents for everybody,
     camera viewers get a little guy icon, mask wearers are announced.
   - The HOST runs the AI. Other players receive its positions (snapshots).

   How the games use it: see MULTIPLAYER_GUIDE.md (about 10 small hooks).
   ========================================================================== */

const Mp = (() => {
  // ---------- settings ----------
  const MAX_PLAYERS = 4;
  const BEAT_MS = 2500;        // "I am here" message every 2.5 s
  const DROP_MS = 9000;        // forget a player after 9 s of silence
  const SNAP_MS = 200;         // host sends the game state 5 times a second
  const FLASH_MS = 1500;       // a remote flash is on for 1.5 s unless refreshed
  const ICE = [{ urls: "stun:stun.l.google.com:19302" }, { urls: "stun:stun1.l.google.com:19302" }];

  // ---------- state ----------
  const S = {
    tape: 1, code: null, me: null,       // me = {id, name}
    hostId: null, ws: null, ref: 0, hb: 0, beat: 0, snapT: 0, flashT: 0,
    peers: new Map(),                    // id -> {id, name, seen, cam, mask, flash:{kind:ts}}
    cfg: { start: null, getGame: null, syncPaths: [] },
    myCam: null, myMask: false, myFlash: {},
    voice: { on: false, stream: null, muted: false, conns: new Map(), audios: new Map() },
    handlers: {}, closing: false, token: null,
  };

  // ---------- tiny helpers ----------
  const $ = (id) => document.getElementById(id);
  const now = () => performance.now();
  const rnd = (n) => Array.from({ length: n }, () => "ABCDEFGHJKLMNPQRSTUVWXYZ"[Math.random() * 24 | 0]).join("");
  const cfg = () => (typeof CLOUD_CONFIG !== "undefined" ? CLOUD_CONFIG : { url: "", key: "" });
  const getPath = (o, p) => p.split(".").reduce((a, k) => (a == null ? a : a[k]), o);
  const setPath = (o, p, v) => { const ks = p.split("."); const last = ks.pop(); let c = o; for (const k of ks) { if (c[k] == null) c[k] = {}; c = c[k]; } c[last] = v; };

  // ---------- account ----------
  // Finds the signed in Supabase session. If your Cloud object keeps it somewhere
  // else, change ONLY this function.
  async function account() {
    try {
      let s = null;
      if (window.Cloud) s = Cloud.session || (Cloud.getSession ? await Cloud.getSession() : null);
      if (!s || !s.access_token) {
        // fallback: look for the Supabase auth blob in localStorage
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (!/auth|session|token/i.test(k)) continue;
          try { const j = JSON.parse(localStorage.getItem(k)); if (j && j.access_token && j.user) { s = j; break; } } catch (e) {}
        }
      }
      if (!s || !s.access_token) return null;
      const u = s.user || {};
      const name = (window.Cloud && Cloud.username) || (u.user_metadata && (u.user_metadata.username || u.user_metadata.name)) || (u.email || "player").split("@")[0];
      return { id: u.id || s.user_id, name: String(name).slice(0, 16), token: s.access_token };
    } catch (e) { return null; }
  }

  async function rest(path, opts = {}) {
    const c = cfg();
    const r = await fetch(c.url + "/rest/v1/" + path, {
      ...opts,
      headers: { apikey: c.key, Authorization: "Bearer " + S.token, "Content-Type": "application/json", Prefer: "return=representation", ...(opts.headers || {}) },
    });
    if (!r.ok) throw new Error(await r.text());
    return r.status === 204 ? null : r.json();
  }

  // ---------- realtime socket (Supabase Realtime, Phoenix protocol v1) ----------
  function wsSend(topic, event, payload) {
    if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify({ topic, event, payload, ref: String(++S.ref) }));
  }
  function connect() {
    const c = cfg();
    const topic = "realtime:frae-lobby-" + S.code;
    S.ws = new WebSocket(c.url.replace(/^http/, "ws") + "/realtime/v1/websocket?apikey=" + c.key + "&vsn=1.0.0");
    S.ws.onopen = () => {
      wsSend(topic, "phx_join", { config: { broadcast: { self: false, ack: false }, presence: { key: "" }, postgres_changes: [], private: false }, access_token: S.token });
      clearInterval(S.hb);
      S.hb = setInterval(() => wsSend("phoenix", "heartbeat", {}), 25000);
      announce();
    };
    S.ws.onmessage = (e) => {
      let m; try { m = JSON.parse(e.data); } catch (x) { return; }
      if (m.event === "broadcast" && m.payload) onMsg(m.payload.event, m.payload.payload || {});
    };
    S.ws.onclose = () => { clearInterval(S.hb); if (!S.closing && S.code) setTimeout(connect, 1500); }; // auto reconnect
    S.topic = topic;
  }
  // Send one message to everybody in the lobby.
  function send(type, data = {}) {
    if (!S.topic) return;
    wsSend(S.topic, "broadcast", { type: "broadcast", event: type, payload: { ...data, from: S.me.id, name: S.me.name } });
  }

  // ---------- roster ----------
  function announce() { send("hello", { tape: S.tape }); }
  function touch(id, name) {
    let p = S.peers.get(id);
    if (!p) {
      if (S.peers.size >= MAX_PLAYERS - 1) return null;       // lobby full
      p = { id, name, seen: now(), cam: null, mask: false, flash: {} };
      S.peers.set(id, p);
      chatLine("", name + " joined");
      if (S.voice.on) startCall(id);
      refreshRoom();
    }
    p.seen = now(); p.name = name || p.name;
    return p;
  }
  function dropOld() {
    for (const [id, p] of S.peers) if (now() - p.seen > DROP_MS) { S.peers.delete(id); endCall(id); chatLine("", p.name + " left"); refreshRoom(); }
  }
  // Host = the lobby creator while they are here, otherwise the smallest id.
  function hostId() {
    const ids = [S.me.id, ...S.peers.keys()];
    if (ids.includes(S.createdBy)) return S.createdBy;
    return ids.sort()[0];
  }
  const isHost = () => S.me && hostId() === S.me.id;

  // ---------- incoming messages ----------
  function onMsg(type, d) {
    if (!S.me || d.from === S.me.id) return;
    const p = touch(d.from, d.name);
    if (!p) return;
    switch (type) {
      case "hello": send("beat", {}); break;                                  // answer so the new player sees us
      case "beat": break;                                                     // touch() already refreshed seen
      case "chat": chatLine(d.name, String(d.text || "").slice(0, 200)); break;
      case "cam": p.cam = d.cam; break;                                       // which camera they look at (or null)
      case "mask":
        p.mask = !!d.on;
        if (d.on) banner(d.name + " HAS THE MASK ON");
        break;
      case "flash": p.flash[d.kind] = d.on ? now() : 0; break;                // hall, ventL, ventR
      case "snap": if (!isHost()) applySnap(d.s); break;                      // game state from the host
      case "start": if (S.cfg.start) { hideRoom(); S.cfg.start(d.level, d.seed); } break;
      case "dead": if (S.handlers.dead) S.handlers.dead(d); break;
      case "rtc": onRtc(d); break;
      default: if (S.handlers[type]) S.handlers[type](d);                      // custom messages
    }
  }

  // ---------- shared game state helpers (the games call these) ----------
  const api = {
    get active() { return !!S.code; },
    isHost, isClient: () => !!S.code && !isHost(),       // clients must NOT run the AI
    on(type, fn) { S.handlers[type] = fn; },
    send,

    // Camera: call when the player switches camera (id) or closes the monitor (null)
    setCam(id) { if (S.myCam !== id) { S.myCam = id; send("cam", { cam: id }); } },
    // Names of OTHER players looking at camera `id`
    viewers(id) { return [...S.peers.values()].filter((p) => p.cam === id).map((p) => p.name); },

    // Mask: call when you put it on or take it off
    setMask(on) { if (S.myMask !== on) { S.myMask = on; send("mask", { on }); } },
    maskedNames() { return [...S.peers.values()].filter((p) => p.mask).map((p) => p.name); },

    // Flash: call every frame the flashlight is held on a spot. kind = "hall" | "ventL" | "ventR"
    setFlash(kind, on) {
      if (!!S.myFlash[kind] === !!on) return;
      S.myFlash[kind] = on; send("flash", { kind, on });
    },
    // True if ANY other player is flashing that spot right now (use it next to your own flash check)
    flashing(kind) { const t = now(); return [...S.peers.values()].some((p) => p.flash[kind] && t - p.flash[kind] < FLASH_MS); },

    // Tell everybody you died (the host can then end the night for the team)
    died(killer) { send("dead", { killer }); },

    // Draw the little guy icon next to a camera button. x,y = top left of the button.
    drawViewerIcons(ctx, x, y, camId, size = 8) {
      const n = api.viewers(camId).length; if (!n) return;
      ctx.save();
      for (let i = 0; i < n; i++) {
        const gx = x + 2 + i * (size + 2), gy = y + 2;
        ctx.fillStyle = "#1b1030"; ctx.fillRect(gx - 1, gy - 1, size + 2, size + 2);   // thick dark outline
        ctx.fillStyle = ["#ffd23f", "#4cc9f0", "#ff6b9d", "#7bed9f"][i % 4];
        ctx.beginPath(); ctx.arc(gx + size / 2, gy + size * 0.32, size * 0.28, 0, 7); ctx.fill();   // head
        ctx.fillRect(gx + size * 0.2, gy + size * 0.58, size * 0.6, size * 0.4);                    // body
      }
      ctx.restore();
    },
    // Draw the "NAME HAS THE MASK ON" banner. Call near the end of your HUD drawing.
    drawBanner(ctx, w) {
      const names = api.maskedNames(); if (!names.length) return;
      const t = names.join(", ") + (names.length > 1 ? " HAVE THE MASK ON" : " HAS THE MASK ON");
      ctx.save(); ctx.font = "bold 12px sans-serif"; ctx.textAlign = "center";
      const bw = ctx.measureText(t).width + 16;
      ctx.fillStyle = "#1b1030"; ctx.fillRect(w / 2 - bw / 2 - 2, 8, bw + 4, 22);
      ctx.fillStyle = "#ff6b9d"; ctx.fillRect(w / 2 - bw / 2, 10, bw, 18);
      ctx.fillStyle = "#fff"; ctx.fillText(t, w / 2, 23); ctx.restore();
    },

    // Call once per frame from the main loop: heartbeats, host snapshots, flash refresh.
    tick() {
      if (!S.code) return;
      const t = now();
      if (t - S.beat > BEAT_MS) { S.beat = t; send("beat", {}); dropOld(); }
      if (isHost() && t - S.snapT > SNAP_MS) { S.snapT = t; const s = takeSnap(); if (s) send("snap", { s }); }
      if (t - S.flashT > 500) { S.flashT = t; for (const k in S.myFlash) if (S.myFlash[k]) send("flash", { kind: k, on: true }); }
    },

    // Set up once per tape. start(level, seed) is called on EVERY player when the host presses START.
    init(o) { Object.assign(S.cfg, o); S.tape = o.tape; },
    openLobby,
    leave,
  };

  // Snapshot of the whitelisted game fields (the host sends, clients apply).
  function takeSnap() {
    const g = S.cfg.getGame && S.cfg.getGame(); if (!g || !g.n) return null;
    const s = {};
    for (const p of S.cfg.syncPaths) { const v = getPath(g.n, p); if (v !== undefined && typeof v !== "function") s[p] = v; }
    return s;
  }
  function applySnap(s) {
    const g = S.cfg.getGame && S.cfg.getGame(); if (!g || !g.n || !s) return;
    for (const p in s) setPath(g.n, p, s[p]);
  }

  // ---------- lobby (database + UI) ----------
  async function openLobby() {
    const me = await account();
    if (!me) { alert("Multiplayer needs an account. Sign in from the main menu Settings > Account first."); return; }
    S.me = { id: me.id, name: me.name }; S.token = me.token;
    buildUi(); $("mpLobby").style.display = "flex"; $("mpRoom").style.display = "none";
  }
  async function create() {
    try {
      const code = rnd(5);
      await rest("lobbies", { method: "POST", body: JSON.stringify({ code, host_id: S.me.id, tape: S.tape }) });
      S.createdBy = S.me.id; enter(code);
    } catch (e) { msg("Could not make a lobby: " + e.message); }
  }
  async function join() {
    const code = $("mpCode").value.trim().toUpperCase();
    if (code.length !== 5) return msg("Codes have 5 letters.");
    try {
      const rows = await rest("lobbies?code=eq." + code + "&select=host_id,tape");
      if (!rows.length) return msg("No lobby with that code.");
      if (rows[0].tape !== S.tape) return msg("That lobby is for Tape " + rows[0].tape + ".");
      S.createdBy = rows[0].host_id; enter(code);
    } catch (e) { msg("Could not join: " + e.message); }
  }
  function enter(code) {
    S.code = code; S.closing = false; S.peers.clear(); connect();
    $("mpLobby").style.display = "none"; $("mpRoom").style.display = "flex"; $("mpChat").style.display = "flex";
    chatLine("", "Lobby " + code + ". Share the code with friends!");
    refreshRoom();
  }
  async function leave() {
    S.closing = true; stopVoice(); if (S.ws) S.ws.close();
    if (S.code && S.createdBy === S.me.id) { try { await rest("lobbies?code=eq." + S.code, { method: "DELETE" }); } catch (e) {} }
    S.code = null; S.topic = null; S.peers.clear();
    ["mpLobby", "mpRoom", "mpChat"].forEach((i) => $(i) && ($(i).style.display = "none"));
  }
  const hideRoom = () => { $("mpRoom").style.display = "none"; };
  function msg(t) { $("mpMsg").textContent = t; }

  function refreshRoom() {
    if (!$("mpPlayers")) return;
    $("mpCodeShow").textContent = S.code || "";
    const rows = [S.me, ...S.peers.values()].map((p) => `<div class="mpP">${p.id === hostId() ? "👑 " : ""}${esc(p.name)}${p.id === S.me.id ? " (you)" : ""}</div>`);
    $("mpPlayers").innerHTML = rows.join("");
    $("mpStart").style.display = isHost() ? "block" : "none";
    $("mpWait").style.display = isHost() ? "none" : "block";
  }
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  // ---------- text chat ----------
  function chatLine(who, text) {
    const log = $("mpLog"); if (!log) return;
    const d = document.createElement("div");
    d.innerHTML = who ? `<b>${esc(who)}:</b> ${esc(text)}` : `<i>${esc(text)}</i>`;
    log.appendChild(d); while (log.children.length > 60) log.removeChild(log.firstChild);
    log.scrollTop = log.scrollHeight;
  }
  function sendChat() {
    const i = $("mpInput"); const t = i.value.trim(); if (!t) return;
    i.value = ""; chatLine(S.me.name, t); send("chat", { text: t });
  }
  function banner(text) {
    const b = $("mpBanner"); if (!b) return; b.textContent = text; b.style.opacity = 1;
    clearTimeout(banner.t); banner.t = setTimeout(() => (b.style.opacity = 0), 2500);
  }

  // ---------- voice chat (WebRTC mesh, up to 4 people) ----------
  async function toggleVoice() {
    if (S.voice.on) { stopVoice(); return; }
    try {
      S.voice.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) { chatLine("", "Microphone blocked. Allow it in the browser to talk."); return; }
    S.voice.on = true; S.voice.muted = false; voiceBtn();
    for (const id of S.peers.keys()) startCall(id);
    send("rtc", { kind: "ready" });                   // tell others we can talk
  }
  function stopVoice() {
    S.voice.on = false;
    if (S.voice.stream) S.voice.stream.getTracks().forEach((t) => t.stop());
    S.voice.stream = null;
    for (const id of [...S.voice.conns.keys()]) endCall(id);
    voiceBtn();
  }
  function voiceBtn() { const b = $("mpMic"); if (b) b.textContent = S.voice.on ? (S.voice.muted ? "🔇 MUTED" : "🎙 MIC ON") : "🎙 JOIN VOICE"; }
  function toggleMute() {
    if (!S.voice.on) return toggleVoice();
    S.voice.muted = !S.voice.muted;
    S.voice.stream.getAudioTracks().forEach((t) => (t.enabled = !S.voice.muted)); voiceBtn();
  }
  function makeConn(id) {
    let c = S.voice.conns.get(id); if (c) return c;
    c = new RTCPeerConnection({ iceServers: ICE });
    c.queue = [];
    S.voice.stream.getTracks().forEach((t) => c.addTrack(t, S.voice.stream));
    c.onicecandidate = (e) => e.candidate && send("rtc", { kind: "ice", to: id, c: e.candidate });
    c.ontrack = (e) => {
      let a = S.voice.audios.get(id);
      if (!a) { a = new Audio(); a.autoplay = true; S.voice.audios.set(id, a); }
      a.srcObject = e.streams[0]; a.play().catch(() => {});
    };
    S.voice.conns.set(id, c); return c;
  }
  // The player with the smaller id makes the offer, so both sides never offer at once.
  async function startCall(id) {
    if (!S.voice.on || S.me.id > id) return;
    const c = makeConn(id); const o = await c.createOffer();
    await c.setLocalDescription(o); send("rtc", { kind: "offer", to: id, sdp: c.localDescription });
  }
  function endCall(id) {
    const c = S.voice.conns.get(id); if (c) c.close(); S.voice.conns.delete(id);
    const a = S.voice.audios.get(id); if (a) { a.srcObject = null; S.voice.audios.delete(id); }
  }
  async function onRtc(d) {
    if (d.kind === "ready") { if (S.voice.on) startCall(d.from); return; }
    if (!S.voice.on || d.to !== S.me.id) return;
    const c = makeConn(d.from);
    try {
      if (d.kind === "offer") {
        await c.setRemoteDescription(d.sdp);
        for (const q of c.queue) await c.addIceCandidate(q); c.queue = [];
        const a = await c.createAnswer(); await c.setLocalDescription(a);
        send("rtc", { kind: "answer", to: d.from, sdp: c.localDescription });
      } else if (d.kind === "answer") {
        await c.setRemoteDescription(d.sdp);
        for (const q of c.queue) await c.addIceCandidate(q); c.queue = [];
      } else if (d.kind === "ice") {
        if (c.remoteDescription) await c.addIceCandidate(d.c); else c.queue.push(d.c);
      }
    } catch (e) { /* a bad candidate should never crash the game */ }
  }

  // ---------- UI (chunky pop style: dark night sky, thick outlines, heavy shadows) ----------
  function buildUi() {
    if ($("mpLobby")) return;
    const css = document.createElement("style");
    css.textContent = `
      .mpOv{position:fixed;inset:0;z-index:50;display:none;align-items:center;justify-content:center;
        background:radial-gradient(circle at 30% 20%,#2b1a5e,#0b0820 70%);font-family:system-ui,sans-serif;color:#fff}
      .mpCard{background:#1b1233;border:5px solid #0a0618;border-radius:22px;box-shadow:0 10px 0 #0a0618,0 18px 30px #000a;
        padding:22px 26px;width:min(92vw,420px);display:flex;flex-direction:column;gap:12px;text-align:center}
      .mpCard h2{margin:0;font-size:26px;color:#ffd23f;text-shadow:0 3px 0 #0a0618}
      .mpB{font:800 16px system-ui;padding:12px;border:4px solid #0a0618;border-radius:14px;cursor:pointer;color:#0a0618;
        background:#4cc9f0;box-shadow:0 5px 0 #0a0618}.mpB:active{transform:translateY(4px);box-shadow:0 1px 0 #0a0618}
      .mpB.y{background:#ffd23f}.mpB.p{background:#ff6b9d}.mpB.g{background:#7bed9f}
      .mpCard input{font:800 22px system-ui;text-align:center;letter-spacing:6px;text-transform:uppercase;padding:10px;
        border:4px solid #0a0618;border-radius:14px;background:#2a1d4d;color:#fff}
      .mpP{background:#2a1d4d;border:3px solid #0a0618;border-radius:12px;padding:8px;font-weight:700}
      #mpCodeShow{font:900 38px system-ui;letter-spacing:8px;color:#4cc9f0;text-shadow:0 4px 0 #0a0618}
      #mpMsg{color:#ff6b9d;min-height:18px;font-size:13px}
      #mpChat{position:fixed;left:8px;bottom:8px;z-index:60;width:min(300px,60vw);display:none;flex-direction:column;gap:4px;font:12px system-ui;color:#fff}
      #mpLog{max-height:110px;overflow:auto;background:#1b1233cc;border:3px solid #0a0618;border-radius:12px;padding:6px;pointer-events:none}
      #mpChat .row{display:flex;gap:4px}
      #mpInput{flex:1;min-width:0;border:3px solid #0a0618;border-radius:10px;padding:5px;background:#2a1d4d;color:#fff}
      #mpChat button{border:3px solid #0a0618;border-radius:10px;background:#ffd23f;font-weight:800;cursor:pointer;padding:3px 7px}
      #mpBanner{position:fixed;top:44px;left:50%;transform:translateX(-50%);z-index:70;background:#ff6b9d;color:#fff;font:900 16px system-ui;
        border:4px solid #0a0618;border-radius:14px;box-shadow:0 5px 0 #0a0618;padding:6px 14px;opacity:0;transition:opacity .3s;pointer-events:none}`;
    document.head.appendChild(css);
    const wrap = document.createElement("div");
    wrap.innerHTML = `
      <div id="mpLobby" class="mpOv"><div class="mpCard">
        <h2>MULTIPLAYER</h2>
        <button class="mpB y" id="mpMake">CREATE LOBBY</button>
        <div>or join a friend</div>
        <input id="mpCode" maxlength="5" placeholder="CODE">
        <button class="mpB g" id="mpJoin">JOIN</button>
        <div id="mpMsg"></div>
        <button class="mpB p" id="mpBack">BACK</button>
      </div></div>
      <div id="mpRoom" class="mpOv"><div class="mpCard">
        <h2>LOBBY</h2><div id="mpCodeShow"></div>
        <div id="mpPlayers" style="display:flex;flex-direction:column;gap:6px"></div>
        <button class="mpB y" id="mpStart">START NIGHT</button>
        <div id="mpWait">Waiting for the host to start...</div>
        <button class="mpB" id="mpMic">🎙 JOIN VOICE</button>
        <button class="mpB p" id="mpLeave">LEAVE</button>
      </div></div>
      <div id="mpChat"><div id="mpLog"></div>
        <div class="row"><input id="mpInput" maxlength="200" placeholder="chat..."><button id="mpSend">SEND</button><button id="mpMic2">🎙</button></div></div>
      <div id="mpBanner"></div>`;
    document.body.appendChild(wrap);
    $("mpMake").onclick = create; $("mpJoin").onclick = join;
    $("mpBack").onclick = () => ($("mpLobby").style.display = "none");
    $("mpLeave").onclick = leave; $("mpSend").onclick = sendChat;
    $("mpMic").onclick = toggleMute; $("mpMic2").onclick = toggleMute;
    $("mpStart").onclick = () => {
      const level = (S.cfg.getGame && S.cfg.getGame().level) || 1, seed = Date.now() % 1e9;
      send("start", { level, seed }); hideRoom(); if (S.cfg.start) S.cfg.start(level, seed);
    };
    // Typing in the chat must never move the game or fire shortcuts.
    for (const id of ["mpInput", "mpCode"]) {
      const el = $(id);
      ["keydown", "keyup", "keypress"].forEach((ev) => el.addEventListener(ev, (e) => { e.stopPropagation(); if (ev === "keydown" && e.key === "Enter") (id === "mpInput" ? sendChat() : join()); }));
    }
  }

  return api;
})();
    shell = open(os.path.join(HERE, 'game_shell.html'), encoding='utf-8').read()
    html = shell.replace('/*GAME*/', code).replace('/*UI*/', ui)
    open(os.path.join(OUT, 'index.html'), 'w', encoding='utf-8').write(html)


def main():
    if sys.argv[1] == '--code':
        # quick rebuild: only the game code changed
        write_page()
        print('wrote 1/index.html (code only)')
        return
    sb3_dir = sys.argv[1]
    fonts_dir = os.path.join(ASSETS, 'fonts')
    fonts = {f: os.path.join(fonts_dir, n) for f, n in [
        ('Sans Serif', 'NotoSans-Medium.ttf'), ('Serif', 'SourceSerifPro-Regular.otf'),
        ('Pixel', 'Grand9K-Pixel.ttf'), ('Press Start 2P', 'PressStart2P.woff2'), ('Courier Prime', 'CourierPrime.woff2'),
        ('Share Tech Mono', 'ShareTechMono.woff2')]}
    b = Builder(sb3_dir, fonts)

    # loading screen picture
    shutil.copy(os.path.join(HERE, 'loading-rice.webp'), os.path.join(ASSETS, 'loading-rice.webp'))

    import mods
    mods.apply(b)          # edits for the web version (text, cameras, copyright, unused costumes)

    print('\n'.join(b.notes))
    data = []
    for t in b.project['targets']:
        costumes = [b.custom.get((t['name'], c['name'])) or b.costume(t, c) for c in t['costumes']]
        data.append(b.target_data(t, costumes))
    b.renderer.close()

    # ---- pictures and sounds, looked up by sprite name and costume/sound name ----
    art, sounds = {}, {}
    for t in data:
        art[t['name']] = {'list': [c['name'] for c in t['costumes']],
                          'pics': {c['name']: {k: v for k, v in c.items() if k != 'name'} for c in t['costumes']}}
        sounds[t['name']] = {s['name']: {'src': s['src'], 'music': s['music']} for s in t['sounds']}
    # ---- new phone calls for nights 1-4 (tools/calls/) and the ringtone before each call ----
    calls_dir = os.path.join(HERE, 'calls')
    for old, new in NEW_CALLS.items():
        shutil.copy(os.path.join(calls_dir, new), os.path.join(OUT, sounds['Phone Calls'][old]['src']))
    shutil.copy(os.path.join(calls_dir, 'ringtone.mp3'), os.path.join(ASSETS, 'snd', 'ringtone.mp3'))
    sounds['Phone Calls']['ringtone'] = {'src': 'assets/snd/ringtone.mp3', 'music': 0}

    # the song on the VHS death guide (DOORS "Self", turned down 10 dB: tools/game/vhs_song.mp3)
    shutil.copy(os.path.join(HERE, 'game', 'vhs_song.mp3'), os.path.join(ASSETS, 'snd', 'vhs-song.mp3'))
    sounds['VHS'] = {'Self': {'src': 'assets/snd/vhs-song.mp3', 'music': 1}}

    data_js = 'const ART = ' + json.dumps(art, ensure_ascii=False, separators=(',', ':')) + ';'
    data_js += '\nconst SOUNDS = ' + json.dumps(sounds, ensure_ascii=False, separators=(',', ':')) + ';'
    # everything a mod template needs: every asset file (except the loading picture) and the words
    files = sorted(os.path.relpath(os.path.join(dp, f), ASSETS).replace(os.sep, '/')
                   for dp, _, fs in os.walk(ASSETS) for f in fs)
    files = [f for f in files if f != 'loading-rice.webp']
    data_js += '\nconst ASSET_FILES = ' + json.dumps(files) + ';'
    data_js += '\nconst DEFAULT_TEXTS = ' + json.dumps(default_texts(data), ensure_ascii=False, indent=1) + ';'
    open(os.path.join(HERE, 'art_debug.json'), 'w').write(json.dumps(art, indent=1))   # for checking (git-ignored)

    open(os.path.join(HERE, 'data_cache.js'), 'w', encoding='utf-8').write(data_js)   # the layer description (git-ignored)
    # paint every picture into one plain image file (and write names.js / words.js)
    subprocess.run([sys.executable, os.path.join(HERE, 'flatten.py'), '1'], check=True)
    write_page()
    print(f'wrote 1/index.html ({len(data)} sprites of art, {sum(len(v) for v in sounds.values())} sounds)')


if __name__ == '__main__':
    main()

    shell = open(os.path.join(HERE, 'game_shell.html'), encoding='utf-8').read()
    html = shell.replace('/*GAME*/', code).replace('/*UI*/', ui)
    open(os.path.join(OUT, 'index.html'), 'w', encoding='utf-8').write(html)


def main():
    if sys.argv[1] == '--code':
        # quick rebuild: only the game code changed
        write_page()
        print('wrote 1/index.html (code only)')
        return
    sb3_dir = sys.argv[1]
    fonts_dir = os.path.join(ASSETS, 'fonts')
    fonts = {f: os.path.join(fonts_dir, n) for f, n in [
        ('Sans Serif', 'NotoSans-Medium.ttf'), ('Serif', 'SourceSerifPro-Regular.otf'),
        ('Pixel', 'Grand9K-Pixel.ttf'), ('Press Start 2P', 'PressStart2P.woff2'), ('Courier Prime', 'CourierPrime.woff2'),
        ('Share Tech Mono', 'ShareTechMono.woff2')]}
    b = Builder(sb3_dir, fonts)

    # loading screen picture
    shutil.copy(os.path.join(HERE, 'loading-rice.webp'), os.path.join(ASSETS, 'loading-rice.webp'))

    import mods
    mods.apply(b)          # edits for the web version (text, cameras, copyright, unused costumes)

    print('\n'.join(b.notes))
    data = []
    for t in b.project['targets']:
        costumes = [b.custom.get((t['name'], c['name'])) or b.costume(t, c) for c in t['costumes']]
        data.append(b.target_data(t, costumes))
    b.renderer.close()

    # ---- pictures and sounds, looked up by sprite name and costume/sound name ----
    art, sounds = {}, {}
    for t in data:
        art[t['name']] = {'list': [c['name'] for c in t['costumes']],
                          'pics': {c['name']: {k: v for k, v in c.items() if k != 'name'} for c in t['costumes']}}
        sounds[t['name']] = {s['name']: {'src': s['src'], 'music': s['music']} for s in t['sounds']}
    # ---- new phone calls for nights 1-4 (tools/calls/) and the ringtone before each call ----
    calls_dir = os.path.join(HERE, 'calls')
    for old, new in NEW_CALLS.items():
        shutil.copy(os.path.join(calls_dir, new), os.path.join(OUT, sounds['Phone Calls'][old]['src']))
    shutil.copy(os.path.join(calls_dir, 'ringtone.mp3'), os.path.join(ASSETS, 'snd', 'ringtone.mp3'))
    sounds['Phone Calls']['ringtone'] = {'src': 'assets/snd/ringtone.mp3', 'music': 0}

    # the song on the VHS death guide (DOORS "Self", turned down 10 dB: tools/game/vhs_song.mp3)
    shutil.copy(os.path.join(HERE, 'game', 'vhs_song.mp3'), os.path.join(ASSETS, 'snd', 'vhs-song.mp3'))
    sounds['VHS'] = {'Self': {'src': 'assets/snd/vhs-song.mp3', 'music': 1}}

    data_js = 'const ART = ' + json.dumps(art, ensure_ascii=False, separators=(',', ':')) + ';'
    data_js += '\nconst SOUNDS = ' + json.dumps(sounds, ensure_ascii=False, separators=(',', ':')) + ';'
    # everything a mod template needs: every asset file (except the loading picture) and the words
    files = sorted(os.path.relpath(os.path.join(dp, f), ASSETS).replace(os.sep, '/')
                   for dp, _, fs in os.walk(ASSETS) for f in fs)
    files = [f for f in files if f != 'loading-rice.webp']
    data_js += '\nconst ASSET_FILES = ' + json.dumps(files) + ';'
    data_js += '\nconst DEFAULT_TEXTS = ' + json.dumps(default_texts(data), ensure_ascii=False, indent=1) + ';'
    open(os.path.join(HERE, 'art_debug.json'), 'w').write(json.dumps(art, indent=1))   # for checking (git-ignored)

    open(os.path.join(HERE, 'data_cache.js'), 'w', encoding='utf-8').write(data_js)   # the layer description (git-ignored)
    # paint every picture into one plain image file (and write names.js / words.js)
    subprocess.run([sys.executable, os.path.join(HERE, 'flatten.py'), '1'], check=True)
    write_page()
    print(f'wrote 1/index.html ({len(data)} sprites of art, {sum(len(v) for v in sounds.values())} sounds)')


if __name__ == '__main__':
    main()
