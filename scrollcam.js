/* scrollcam.js — scroll-driven camera sequences, one shared engine for every site.
   Extracted from the Gruha Nirman frame-sequence player and hardened:
   - canvas frame scrub (no video seeking: works on iOS and on slow mobile networks)
   - load window: a coarse skeleton of the whole film, then a fine ring around the camera,
     so a 574-frame film never pulls 16 MB before the first scroll
   - the last drawn frame stays on screen until its replacement is decoded: no holes
   - small-screen frame sets and half-density playback on phones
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
                    "small": { "count":95, "dir":"s" } }
   "small" is the lighter frame set for phones (falls back to "portrait" from older manifests).
*/
(function () {
  'use strict';

  var clamp = function (v, a, b) { a = a == null ? 0 : a; b = b == null ? 1 : b; return v < a ? a : v > b ? b : v; };
  var QA = (function () {
    var m = /[?&]scam=([0-9.]+)/.exec(location.search);
    return m ? clamp(parseFloat(m[1])) : null;
  })();
  var smallMQ = window.matchMedia('(max-width: 840px)');
  var reduceMQ = window.matchMedia('(prefers-reduced-motion: reduce)');
  var net = navigator.connection || {};
  var WEAK = !!net.saveData || /(^|-)2g$/.test(net.effectiveType || '');
  var T3 = net.effectiveType === '3g';

  /* Load window. Three tiers, fetched nearest-first: every frame within FINE of the camera,
     every MIDST-th frame out to MIDR, then a SKEL stride across the whole film. The skeleton
     is resident from the start, so a hard fling always has a frame to show and the film never
     goes blank; the fine ring fills in wherever the camera actually stops. Frames outside the
     window are dropped, so resident memory is bounded instead of growing to the whole film. */
  var FINE  = WEAK ? 6  : T3 ? 8  : 12;
  var MIDR  = WEAK ? 24 : T3 ? 40 : 60;
  var MIDST = WEAK ? 8  : T3 ? 6  : 5;
  var SKEL  = WEAK ? 20 : T3 ? 14 : 10;
  var KEEP  = 1.7;    /* eviction slack, multiplied against each tier's radius */
  var FILL_MS = 90;   /* at most one window refill per this many ms while scrolling */

  function padN(n, d) { var s = String(n); while (s.length < d) s = '0' + s; return s; }

  var ALL = [];

  /* ---------------- sequence player (one canvas, one frame folder) ---------------- */
  function Seq(canvas, manifestUrl, opts) {
    opts = opts || {};
    this.opts = opts;
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.manifestUrl = manifestUrl;
    this.base = manifestUrl.replace(/[^/]*$/, '');
    this.focal = (opts.focal || '50,50').split(',').map(Number);
    this.zoom = opts.zoom || 1.04;
    this.fitMode = opts.fit || null;
    this.still = (opts.still != null) ? clamp(opts.still) : null;
    this.manifest = null;
    this.raw = 0;       /* frames in the set on disk */
    this.count = 0;     /* frames this sequence plays (after the phone step) */
    this.step = 1;
    this.imgs = [];
    this.pending = {};
    this.loaded = 0;
    this.fetchCount = 0;
    this.want = 0;
    this.pos = 0;
    this.target = 0;
    this.drew = false;
    this.loading = false;
    this.dirty = true;
    this.drawn = -1;
    this.lastImg = null;
    this.blanks = 0;
    this.fillCenter = -1e9;
    this.lastFill = 0;
    var self = this;
    this.ready = new Promise(function (r) { self._resolve = r; });
    ALL.push(this);
  }

  Seq.prototype.set = function () {
    var m = this.manifest || {};
    var s = m.small && m.small.count ? m.small : (m.portrait && m.portrait.count ? m.portrait : null);
    if (s && smallMQ.matches) return s;
    return m;
  };

  Seq.prototype.url = function (i) {
    var d = this.set();
    var sub = d.dir && d.dir !== '.' ? d.dir + '/' : '';
    var real = i * (this.step || 1);
    return this.base + sub + (d.prefix || 'f') + padN(real + 1, d.pad || 3) + '.' + (d.ext || 'webp');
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
        var d = self.set();
        self.raw = d.count || m.count || 0;
        /* Half-density playback on phones: the camera still moves frame by frame, but a
           phone pulls half the bytes. Slow scrolling on a phone lands within one frame. */
        var smallStep = (self.opts.stepSmall != null) ? self.opts.stepSmall
          : (d.step && d.step.small != null) ? d.step.small : 2;
        self.step = smallMQ.matches ? Math.max(1, smallStep) : 1;
        self.count = Math.max(1, Math.ceil(self.raw / self.step));
        self.start();
      })
      .catch(function () { self._resolve(self); });
    return this.ready;
  };

  Seq.prototype.start = function () {
    if (this.still != null) {
      /* reduced motion: one frame, one request, nothing else */
      var i = Math.round(this.still * (this.count - 1));
      this.want = 1;
      this.pos = this.still;
      this.target = this.still;
      this.fetch([i]);
      return;
    }
    this.fillAround(Math.round(this.pos * (this.count - 1)));
  };

  /* fetch every frame worth having at this camera position, nearest first, then drop the rest */
  Seq.prototype.fillAround = function (center) {
    var n = this.count;
    if (!n) return;
    var now = Date.now();
    if (now - this.lastFill < FILL_MS && Math.abs(center - this.fillCenter) < 12) return;
    this.lastFill = now;
    this.fillCenter = center;

    var seen = {}, list = [];
    var push = function (i) { if (i < 0 || i >= n || seen[i]) return; seen[i] = 1; list.push(i); };
    /* nearest-first, and on the coarse tiers only frames on that tier's fixed lattice
       (i % stride === 0), so evict() and the ring agree and nothing is fetched twice */
    var ring = function (stride, radius) {
      if (stride === 1) { for (var d = 0; d <= radius; d++) { push(center + d); if (d) push(center - d); } return; }
      var hi = Math.min(n - 1, center + radius);
      for (var d = 0; d <= radius; d++) {
        var a = center + d, b = center - d;
        if (a <= hi && a % stride === 0) push(a);
        if (d && b >= 0 && b % stride === 0) push(b);
      }
    };
    ring(1, FINE);
    ring(MIDST, MIDR);
    ring(SKEL, n);

    var missing = [];
    for (var k = 0; k < list.length; k++) {
      var i = list[k];
      if (!this.imgs[i] && !this.pending[i]) missing.push(i);
    }
    this.want = list.length;
    this.fetch(missing);
    this.evict(center, seen);
  };

  Seq.prototype.evict = function (center, keep) {
    var n = this.count, drop = [];
    for (var i = 0; i < n; i++) {
      if (!this.imgs[i]) continue;
      if (keep[i]) continue;
      var d = Math.abs(i - center);
      var inFine = d <= FINE * KEEP;
      var inMid = (i % MIDST === 0) && d <= MIDR * KEEP;
      var inSkel = (i % SKEL === 0) || i === n - 1;
      if (inFine || inMid || inSkel || i === this.drawn) continue;
      drop.push(i);
    }
    for (var k = 0; k < drop.length; k++) this.imgs[drop[k]] = null;
  };

  Seq.prototype.fetch = function (list) {
    var self = this;
    for (var k = 0; k < list.length; k++) {
      (function (i) {
        if (self.imgs[i] || self.pending[i]) return;
        self.pending[i] = true;
        var im = new Image();
        var src = self.url(i);
        var done = function () {
          delete self.pending[i];
          self.imgs[i] = im;
          self.loaded++;
          self.fetchCount++;
          if (self.still != null || !self.drew || i === self.drawn) self.draw(self.still != null ? self.still : self.pos);
          if (self.loaded === 1) self._resolve(self);
        };
        var fail = function () {
          delete self.pending[i];
          self.loaded++;
          if (self.loaded === 1) self._resolve(self);
        };
        im.onerror = function () {
          if (!im._retry) { im._retry = 1; im.src = src.replace(/\.webp$/, '.jpg'); }
          else fail();
        };
        if (im.decode) {
          im.src = src;
          im.decode().then(done, function () { if (im.naturalWidth) done(); });
        } else {
          im.onload = done;
          im.src = src;
        }
      })(list[k]);
    }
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

  Seq.prototype.blit = function (im) {
    this.fit();
    var cw = this.canvas.width, ch = this.canvas.height;
    if (!cw || !ch) return;
    var iw = im.naturalWidth || 1, ih = im.naturalHeight || 1;
    this.lastImg = im;
    if (this.fitMode === 'contain') {
      /* Full-bleed look without the crop: a blurred, darkened copy of the same frame fills
         the canvas, the whole sharp frame sits on top at its own aspect. */
      var bs = Math.max(cw / iw, ch / ih) * 1.2;
      var bw = iw * bs, bh = ih * bs;
      try { this.ctx.filter = 'blur(26px) brightness(0.55) saturate(0.9)'; } catch (e) {}
      this.ctx.drawImage(im, (cw - bw) / 2, (ch - bh) / 2, bw, bh);
      try { this.ctx.filter = 'none'; } catch (e) {}
      var cs = Math.min(cw / iw, ch / ih);
      this.ctx.drawImage(im, (cw - iw * cs) / 2, (ch - ih * cs) / 2, iw * cs, ih * cs);
      this.drew = true;
      return;
    }
    /* Cover by default: a portrait crop of a landscape frame, aimed by the focal point. */
    var s = Math.max(cw / iw, ch / ih) * this.zoom;
    var w = iw * s, h = ih * s;
    var fx = this.focal[0] / 100, fy = this.focal[1] / 100;
    var ox = clamp(-(fx * w - cw / 2), cw - w, 0);
    var oy = clamp(-(fy * h - ch / 2), ch - h, 0);
    this.ctx.drawImage(im, ox, oy, w, h);
    this.drew = true;
  };

  Seq.prototype.draw = function (p) {
    if (!this.count) return;
    var f = Math.round(clamp(p) * (this.count - 1));
    var k = this.nearest(f);
    if (k < 0) {
      /* nothing decoded for this position yet: repaint the frame already on screen rather than
         leave a cleared canvas. On a resize this is what keeps the film from flashing empty. */
      if (this.lastImg) this.blit(this.lastImg);
      else this.blanks++;
      return;
    }
    this.drawn = k;
    this.blit(this.imgs[k]);
  };

  Seq.prototype.setProgress = function (p) {
    if (this.still != null) return;
    this.target = clamp(p);
    if (QA != null) { this.pos = this.target; this.draw(this.pos); this.fillAround(Math.round(this.pos * (this.count - 1))); return; }
    this.dirty = true;
    this.fillAround(Math.round(this.target * (this.count - 1)));
  };

  Seq.prototype.loop = function () {
    if (reduceMQ.matches || this.still != null) return;
    var diff = this.target - this.pos;
    if (Math.abs(diff) > 0.0015) {
      /* Ease while the camera drifts, track hard when it is thrown: on a fast fling the film
         should follow the scroll instead of trailing a screenful behind it. */
      this.pos += diff * (Math.abs(diff) > 0.02 ? 0.6 : 0.22);
      this.draw(this.pos);
    } else if (this.count && this.drawn !== Math.round(this.pos * (this.count - 1))) {
      this.draw(this.pos);
    }
  };

  /* ---------------- section mode (engine owns the pin, steps and rail) ---------------- */
  function Section(root) {
    this.root = root;
    this.canvas = root.querySelector('.scam-canvas');
    this.steps = [].slice.call(root.querySelectorAll('.scam-step'));
    this.rail = [].slice.call(root.querySelectorAll('.scam-rail i'));
    var stillAttr = root.getAttribute('data-still');
    this.seq = new Seq(this.canvas, root.getAttribute('data-frames'), {
      focal: root.getAttribute('data-focal') || '50,50',
      zoom: parseFloat(root.getAttribute('data-zoom') || '1.04'),
      still: stillAttr != null ? parseFloat(stillAttr) : null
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
        s.seq.load().then(function () { if (s.seq.still == null) s.seq.setProgress(0.35); });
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
    smallMQ.addEventListener('change', function () {
      sections.forEach(function (s) {
        s.seq.imgs = []; s.seq.pending = {}; s.seq.loaded = 0; s.seq.loading = false;
        s.seq.drew = false; s.seq.drawn = -1; s.seq.lastImg = null; s.seq.fillCenter = -1e9;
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
    all: ALL,
    seq: function (canvas, url, opts) { var s = new Seq(canvas, url, opts); s.load(); return s; }
  };
})();
