/* scrollcam.js — scroll-driven camera sequences, one shared engine for every site.
   Extracted from the Gruha Nirman frame-sequence player and hardened:
   - canvas frame scrub (no video seeking: works on iOS and on slow mobile networks)
   - coarse-first loading, gaps filled after the first scroll, weak-network stride
   - portrait/landscape frame sets when a site has both
   - readable callout steps tied to scroll progress
   - reduced-motion fallback (static frame, steps in normal flow)
   - QA hook: ?scam=0.42 pins every section to a progress for screenshots

   Two ways to use it:

   1) Whole section (engine owns the pinning):
   <section class="scam" data-frames="frames/interiors/manifest.json" style="--scam-len:340">
     <div class="scam-pin">
       <canvas class="scam-canvas"></canvas>
       <div class="scam-scrim"></div>
       <div class="scam-copy">
         <div class="scam-step" data-at="0.05"><p class="scam-k">Living room</p><h2>...</h2><p>...</p></div>
       </div>
       <div class="scam-rail"><i></i><i></i></div>
     </div>
   </section>

   2) Canvas only, the site's own motion engine drives progress:
   const seq = ScrollCam.seq(canvas, 'frames/tower/manifest.json');
   seq.setProgress(p);

   manifest.json: { "count":95, "dir":".", "prefix":"f", "ext":"webp", "width":1280, "height":720,
                    "portrait": { "count":95, "dir":"p" } }
*/
(function () {
  'use strict';

  var clamp = function (v, a, b) { a = a == null ? 0 : a; b = b == null ? 1 : b; return v < a ? a : v > b ? b : v; };
  var QA = (function () {
    var m = /[?&]scam=([0-9.]+)/.exec(location.search);
    return m ? clamp(parseFloat(m[1])) : null;
  })();
  var portraitMQ = window.matchMedia('(max-width: 840px) and (orientation: portrait)');
  var reduceMQ = window.matchMedia('(prefers-reduced-motion: reduce)');
  var net = navigator.connection || {};
  var WEAK = !!net.saveData || /(^|-)2g$/.test(net.effectiveType || '');
  var STRIDE = WEAK ? 4 : net.effectiveType === '3g' ? 3 : 2;

  function pad3(n) { return ('00' + n).slice(-3); }
  function padN(n, d) { var s = String(n); while (s.length < d) s = '0' + s; return s; }

  var ALL = [];

  /* ---------------- sequence player (one canvas, one frame folder) ---------------- */
  function Seq(canvas, manifestUrl, opts) {
    opts = opts || {};
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.manifestUrl = manifestUrl;
    this.base = manifestUrl.replace(/[^/]*$/, '');
    this.focal = (opts.focal || '50,50').split(',').map(Number);
    this.zoom = opts.zoom || 1.04;
    this.fitMode = opts.fit || null;
    this.manifest = null;
    this.count = 0;
    this.imgs = [];
    this.loaded = 0;
    this.want = 0;
    this.pos = 0;
    this.target = 0;
    this.drew = false;
    this.loading = false;
    this.dirty = true;
    var self = this;
    this.ready = new Promise(function (r) { self._resolve = r; });
    ALL.push(this);
  }

  Seq.prototype.set = function () {
    var m = this.manifest || {};
    if (portraitMQ.matches && m.portrait && m.portrait.count) return m.portrait;
    return m;
  };

  Seq.prototype.url = function (i) {
    var d = this.set();
    var sub = d.dir && d.dir !== '.' ? d.dir + '/' : '';
    return this.base + sub + (d.prefix || 'f') + padN(i + 1, d.pad || 3) + '.' + (d.ext || 'webp');
  };

  Seq.prototype.fit = function () {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var r = this.canvas.getBoundingClientRect();
    var w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
    if (w > 0 && h > 0 && (this.canvas.width !== w || this.canvas.height !== h)) {
      this.canvas.width = w; this.canvas.height = h; this.dirty = true;
    }
  };

  Seq.prototype.load = function () {
    var self = this;
    if (this.loading) return this.ready;
    this.loading = true;
    fetch(this.manifestUrl, { cache: 'force-cache' })
      .then(function (r) { return r.json(); })
      .then(function (m) {
        self.manifest = m;
        self.count = (portraitMQ.matches && m.portrait && m.portrait.count) ? m.portrait.count : m.count;
        self.start();
      })
      .catch(function () { self._resolve(self); });
    return this.ready;
  };

  Seq.prototype.start = function () {
    var n = this.count, stride = STRIDE, coarse = [], i;
    for (i = 0; i < n; i += stride) coarse.push(i);
    if (coarse[coarse.length - 1] !== n - 1) coarse.push(n - 1);
    this.want = coarse.length;
    this.fetch(coarse);
    var self = this;
    var fill = function () {
      var rest = [];
      for (var k = 0; k < n; k++) if (k % stride && !self.imgs[k]) rest.push(k);
      if (rest.length) { self.want = n; self.fetch(rest); }
    };
    if (WEAK) return;
    var once = function () {
      ['scroll', 'wheel', 'touchmove', 'keydown'].forEach(function (e) { removeEventListener(e, once); });
      setTimeout(fill, 120);
    };
    ['scroll', 'wheel', 'touchmove', 'keydown'].forEach(function (e) {
      addEventListener(e, once, { passive: true, once: true });
    });
    setTimeout(function () { if (self.loaded >= self.want) fill(); }, 2500);
  };

  Seq.prototype.fetch = function (list) {
    var self = this;
    list.forEach(function (i) {
      if (self.imgs[i]) return;
      var im = new Image();
      im.decoding = 'async';
      var tries = 0;
      im.onload = function () {
        self.loaded++;
        if (i === 0 || !self.drew) self.draw(self.pos);
        if (self.loaded >= self.want) self._resolve(self);
      };
      im.onerror = function () {
        if (tries++ === 0) { im.src = self.url(i).replace(/\.webp$/, '.jpg'); }
        else { self.loaded++; }
      };
      im.src = self.url(i);
      self.imgs[i] = im;
    });
  };

  Seq.prototype.nearest = function (idx) {
    var last = this.count - 1, imgs = this.imgs;
    var ok = function (k) { var im = imgs[k]; return im && im.complete && im.naturalWidth; };
    for (var d = 0; d <= last; d++) {
      if (idx - d >= 0 && ok(idx - d)) return idx - d;
      if (idx + d <= last && ok(idx + d)) return idx + d;
    }
    return -1;
  };

  Seq.prototype.draw = function (p) {
    if (!this.count) return;
    var f = Math.round(clamp(p) * (this.count - 1));
    var k = this.nearest(f);
    if (k < 0) return;
    var im = this.imgs[k];
    this.fit();
    var cw = this.canvas.width, ch = this.canvas.height;
    if (!cw || !ch) return;
    var iw = im.naturalWidth, ih = im.naturalHeight;
    var m = this.manifest || {};
    /* On a portrait viewport with no portrait frame set, cover-cropping a landscape frame
       magnifies it several times and the film reads as soft. Fit the whole frame instead. */
    /* Cover by default: a portrait crop of a landscape frame, aimed by the focal point.
       Fit-and-blur is opt-in per sequence, only where a crop would destroy the subject. */
    var contain = this.fitMode === 'contain';
    if (contain) {
      /* Full-bleed look without the crop: a blurred, darkened copy of the same frame fills
         the canvas, the whole sharp frame sits on top at its own aspect. */
      var bs = Math.max(cw / iw, ch / ih) * 1.2;
      var bw = iw * bs, bh = ih * bs;
      try { this.ctx.filter = 'blur(26px) brightness(0.55) saturate(0.9)'; } catch (e) {}
      this.ctx.drawImage(im, (cw - bw) / 2, (ch - bh) / 2, bw, bh);
      try { this.ctx.filter = 'none'; } catch (e) {}
      var cs = Math.min(cw / iw, ch / ih);
      var cwid = iw * cs, chei = ih * cs;
      this.ctx.drawImage(im, (cw - cwid) / 2, (ch - chei) / 2, cwid, chei);
      this.drew = true;
      return;
    }
    var s = Math.max(cw / iw, ch / ih) * this.zoom;
    var w = iw * s, h = ih * s;
    var fx = this.focal[0] / 100, fy = this.focal[1] / 100;
    var ox = clamp(-(fx * w - cw / 2), cw - w, 0);
    var oy = clamp(-(fy * h - ch / 2), ch - h, 0);
    this.ctx.drawImage(im, ox, oy, w, h);
    this.drew = true;
  };

  Seq.prototype.setProgress = function (p) {
    this.target = clamp(p);
    if (QA != null) { this.pos = this.target; this.draw(this.pos); return; }
    this.dirty = true;
  };

  Seq.prototype.loop = function () {
    if (reduceMQ.matches) return;
    var diff = this.target - this.pos;
    if (Math.abs(diff) > 0.0015) {
      this.pos += diff * 0.22;
      this.draw(this.pos);
    }
  };

  /* ---------------- section mode (engine owns the pin, steps and rail) ---------------- */
  function Section(root) {
    this.root = root;
    this.canvas = root.querySelector('.scam-canvas');
    this.steps = [].slice.call(root.querySelectorAll('.scam-step'));
    this.rail = [].slice.call(root.querySelectorAll('.scam-rail i'));
    this.seq = new Seq(this.canvas, root.getAttribute('data-frames'), {
      focal: root.getAttribute('data-focal') || '50,50',
      zoom: parseFloat(root.getAttribute('data-zoom') || '1.04')
    });
    this.active = -1;
  }

  Section.prototype.measure = function () {
    var r = this.root.getBoundingClientRect();
    var span = r.height - window.innerHeight;
    if (span <= 0) return 0;
    return clamp(-r.top / span);
  };

  Section.prototype.stepsFor = function (p) {
    var best = -1, bestD = 1e9, i, k;
    for (i = 0; i < this.steps.length; i++) {
      var at = parseFloat(this.steps[i].getAttribute('data-at') || '0');
      var to = parseFloat(this.steps[i].getAttribute('data-to') || '');
      var d;
      if (!isNaN(to)) { if (p >= at && p <= to) { best = i; break; } d = Math.min(Math.abs(p - at), Math.abs(p - to)); }
      else d = Math.abs(p - at);
      if (d < bestD) { bestD = d; best = i; }
    }
    if (best === this.active) return;
    for (k = 0; k < this.steps.length; k++) this.steps[k].classList.toggle('is-on', k === best);
    for (k = 0; k < this.rail.length; k++) this.rail[k].classList.toggle('is-on', k === best);
    this.active = best;
  };

  function boot() {
    var roots = [].slice.call(document.querySelectorAll('.scam[data-frames]'));
    var sections = roots.map(function (el) { return new Section(el); });
    window.__scams = sections;
    var staticMode = reduceMQ.matches;

    sections.forEach(function (s) {
      if (staticMode) {
        s.root.classList.add('scam-static');
        s.seq.load().then(function () { s.seq.setProgress(0.35); });
        s.steps.forEach(function (st) { st.classList.add('is-on'); });
      } else {
        s.seq.load();
      }
    });
    if (!sections.length) return;

    var ticking = false;
    function onScroll() {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(function () {
        ticking = false;
        if (QA != null) return;
        sections.forEach(function (s) {
          var p = s.measure();
          s.seq.setProgress(p);
          s.stepsFor(p);
        });
      });
    }
    addEventListener('scroll', onScroll, { passive: true });
    addEventListener('resize', function () {
      sections.forEach(function (s) { s.seq.fit(); s.seq.draw(s.seq.pos); });
      onScroll();
    }, { passive: true });
    portraitMQ.addEventListener('change', function () {
      sections.forEach(function (s) {
        s.seq.imgs = []; s.seq.loaded = 0; s.seq.loading = false; s.seq.drew = false;
        s.seq.load();
      });
    });

    if (QA != null) {
      sections.forEach(function (s) {
        s.seq.load().then(function () {
          s.seq.setProgress(QA);
          s.stepsFor(QA);
          var t = setInterval(function () { if (s.seq.drew) { s.seq.setProgress(QA); clearInterval(t); } }, 60);
        });
      });
    }

    onScroll();
    sections.forEach(function (s) { s.stepsFor(s.measure()); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  (function tick() {
    for (var i = 0; i < ALL.length; i++) ALL[i].loop();
    requestAnimationFrame(tick);
  })();

  window.ScrollCam = {
    mount: boot,
    seq: function (canvas, url, opts) { var s = new Seq(canvas, url, opts); s.load(); return s; }
  };
})();
