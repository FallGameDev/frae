/* =====================================================================
   SOUND
   Every sound is a plain file, assets/snd/<group>/<name>.mp3, looked up
   by group and name, for example speaker.play("office", "Buzz_Fan_Florescent2").
   names.js lists which sounds exist and which ones are music.

   Sounds go through a "speaker". A speaker has its own volume
   (0-100), like a radio you can turn up and down while it plays.
   Speakers feed two volume knobs from the Settings screen:
     music  (songs and jingles)
     sound  (everything else)
   ===================================================================== */
"use strict";

const Sound = {
  ctx: new (window.AudioContext || window.webkitAudioContext)(),
  buffers: new Map(),       // url -> decoded sound
  speakers: [],

  // A tape can give a sound a different file name (Sound.rename["Group/name"] = "snd/...mp3")
  // and change it right after it loads (Sound.filters[that path] = (buffer, fileBytes) => buffer).
  rename: {},
  filters: {},
  // where a sound's file is (null if there is no such sound)
  path(group, name) {
    if (!(SOUND_NAMES[group] && SOUND_NAMES[group].includes(name))) return null;
    return this.rename[group + "/" + name] || `snd/${fileName(group)}/${fileName(name)}.mp3`;
  },
  // every sound file (for the loading bar and the mod template)
  allPaths() {
    const out = [];
    for (const [group, names] of Object.entries(SOUND_NAMES)) for (const n of names) out.push(this.path(group, n));
    return out;
  },

  async load(path) {
    const data = await (await fetch(assetUrl(path))).arrayBuffer();
    const bytes = this.filters[path] ? new Uint8Array(data.slice(0)) : null;     // (decoding empties `data`)
    let buffer = await this.ctx.decodeAudioData(data);
    if (this.filters[path]) buffer = this.filters[path](buffer, bytes);
    this.buffers.set(path, buffer);
  },

  // A speaker for one thing in the game (the phone, the fan, the kitchen...)
  speaker(volume = 100) {
    const s = new Speaker(volume);
    this.speakers.push(s);
    return s;
  },

  // Turn every speaker except `keep` down to `level` (1 = normal). Used during phone calls.
  duck(keep, level) { for (const s of this.speakers) if (s !== keep && s.duck !== level) { s.duck = level; s.apply(); } },

  // Silence everything (the game's "stop all sounds")
  stopAll() { for (const s of this.speakers) s.stopAll(); }
};

// The two volume knobs (the Settings sliders change these)
Sound.master = Sound.ctx.createGain();
Sound.master.connect(Sound.ctx.destination);
Sound.musicBus = Sound.ctx.createGain();
Sound.sfxBus = Sound.ctx.createGain();
Sound.musicBus.connect(Sound.master);
Sound.sfxBus.connect(Sound.master);

class Speaker {
  constructor(volume) {
    // one volume node for music and one for sounds, so each still follows its own knob
    this.music = Sound.ctx.createGain();
    this.sfx = Sound.ctx.createGain();
    this.music.connect(Sound.musicBus);
    this.sfx.connect(Sound.sfxBus);
    this.playing = new Map();     // sound name -> what is playing
    this.duck = this.boost = 1;   // extra volume changes (ducking, call volume)
    this.setVolume(volume);
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(100, v));
    this.apply();
  }
  apply() { this.music.gain.value = this.sfx.gain.value = this.volume / 100 * this.duck * this.boost; }
  pause() { for (const h of this.playing.values()) if (h.pause) h.pause(); }
  resume() { for (const h of this.playing.values()) if (h.resume) h.resume(); }

  /* Play a sound. Starting a sound that is already playing on this
     speaker starts it over. Options: loop (repeat forever).
     Returns a handle: handle.done turns true when it finishes. */
  play(group, name, o = {}) {
    const path = Sound.path(group, name);
    const buffer = path && Sound.buffers.get(path);
    const handle = { done: true, stop() {} };
    if (!buffer) { if (!path) console.warn("No sound", group, name); return handle; }
    this.stop(name);
    const gain = Sound.ctx.createGain();          // this sound's own volume (for fading out)
    gain.connect(MUSIC_NAMES.has(name) ? this.music : this.sfx);
    let src, startedAt, at = 0, paused = false;   // `at` = how far in we were when paused
    const start = () => {
      src = Sound.ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = !!o.loop;
      src.connect(gain);
      src.onended = () => { handle.done = true; if (this.playing.get(name) === handle) this.playing.delete(name); };
      startedAt = Sound.ctx.currentTime;
      src.start(0, at);
    };
    handle.done = false;
    handle.stop = () => { try { src.stop(); } catch (e) {} handle.done = true; };
    handle.pause = () => {
      if (paused || handle.done) return;
      paused = true; at += Sound.ctx.currentTime - startedAt;
      src.onended = null; src.stop();
    };
    handle.resume = () => { if (paused && !handle.done) { paused = false; start(); } };
    // fade to silence over `secs` seconds, then stop
    handle.fadeOut = secs => {
      const t = Sound.ctx.currentTime;
      gain.gain.setValueAtTime(gain.gain.value, t);
      gain.gain.linearRampToValueAtTime(0, t + secs);
      try { src.stop(t + secs); } catch (e) {}
    };
    start();
    this.playing.set(name, handle);
    return handle;
  }

  isPlaying(name) { const h = this.playing.get(name); return !!h && !h.done; }
  stop(name) { const h = this.playing.get(name); if (h) { h.stop(); this.playing.delete(name); } }
  stopAll() { for (const h of this.playing.values()) h.stop(); this.playing.clear(); }
}

// Play a sound on a speaker only if it is not already playing (for sounds that loop back to back)
function keepPlaying(speaker, group, name) {
  if (!speaker.isPlaying(name)) speaker.play(group, name);
}
