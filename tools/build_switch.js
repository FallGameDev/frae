// Run after any game build:  node tools/build_switch.js
// Adds the device gate to every page and makes switch.html (old-browser copies).
// Needs: npm i @babel/core @babel/preset-env core-js-bundle regenerator-runtime whatwg-fetch
const fs = require('fs'), path = require('path'), babel = require('@babel/core');
const ROOT = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const lib = n => fs.readFileSync(require.resolve(n), 'utf8');
const safe = s => s.replace(/<\/script/gi, '<\\/script');
const insetFix = s => s.replace(/(?<![-\w])inset:\s*0(\s*!important)?/g, (m, i = '') => ['top', 'right', 'bottom', 'left'].map(k => `${k}:0${i}`).join(';'));
const es5 = code => babel.transformSync(code.replace(/\bimport\(/g, '__noImport('), {
  babelrc: false, configFile: false, sourceType: 'script', compact: true, comments: false,
  presets: [[require.resolve('@babel/preset-env'), { targets: { ie: '11' }, modules: false }]] }).code;
const polyfills = safe([lib('core-js-bundle/minified.js'), lib('regenerator-runtime/runtime.js'),
  lib('whatwg-fetch/dist/fetch.umd.js'), read('tools/switch_shim.js')].join('\n;\n'));

for (const page of ['index.html', '1/index.html', '2/index.html', '3/index.html', 'story/index.html', 'workshop/index.html']) {
  const up = page.includes('/') ? '../' : '';
  const hasSwitch = ['index.html', '1/index.html', '2/index.html', 'story/index.html'].includes(page);
  let html = read(page).replace(/\n?<!--gate-->[\s\S]*?<!--\/gate-->/, '');
  const gate = read('tools/gate.js').replace('{{ROOT}}', up).replace('{{SWITCH}}', hasSwitch);
  const block = `<!--gate-->\n<script>\n${gate}</script>\n<noscript><div style="position:fixed;top:0;left:0;right:0;bottom:0;z-index:999999;background:#000 url(${up}img/gate/sorry-js.jpg) center/contain no-repeat"></div></noscript>\n<!--/gate-->`;
  html = html.replace(/<meta charset[^>]*>/i, m => m + '\n' + block);
  if (!html.includes('<!--gate-->')) throw new Error('no <meta charset> in ' + page);
  fs.writeFileSync(path.join(ROOT, page), html);
  if (!hasSwitch) continue;

  let out = html.replace(/<script type="importmap">[\s\S]*?<\/script>/, '')
    // pull shared files into the page so they get converted too
    .replace(/<script src="(?:\.\.\/)?tools\/global\.js"><\/script>/, () => `<script>\n${safe(read('tools/global.js'))}</script>`);
  let first = true;
  out = out.replace(/(<!--gate-->[\s\S]*?<!--\/gate-->)|<script>([\s\S]*?)<\/script>/g, (all, keep, code) => {
    if (keep) return keep;                       // the gate is already ES5
    const pre = first ? `<script>${polyfills}</script>\n` : '';
    first = false;
    return `${pre}<script>${safe(es5(code))}</script>`;
  });
  out = insetFix(out);
  // the Switch browser cannot read WebP, so point everything at PNG copies
  out = out.replace(/data:image\/webp;base64,([A-Za-z0-9+/=]+)/g, (m, b) => 'data:image/png;base64,' +
    require('child_process').execFileSync('python3', ['-c', 'import sys,io;from PIL import Image;Image.open(sys.stdin.buffer).save(sys.stdout.buffer,"PNG")'], { input: Buffer.from(b, 'base64') }).toString('base64'));
  out = out.replace(/\.webp\b/g, '.png');
  fs.writeFileSync(path.join(ROOT, page.replace('index.html', 'switch.html')), out);
  console.log('built', page);
}
// PNG copies (256 colors, to keep them small) next to every WebP the games use
require('child_process').execFileSync('python3', ['-c', `
import glob
from PIL import Image
for f in glob.glob('1/assets/**/*.webp',recursive=True)+glob.glob('2/assets/**/*.webp',recursive=True)+glob.glob('*.webp')+glob.glob('img/**/*.webp',recursive=True)+glob.glob('tools/*.webp'):
    Image.open(f).convert('RGBA').quantize(256,method=Image.Quantize.FASTOCTREE).save(f[:-5]+'.png',optimize=True)
`], { cwd: ROOT });
