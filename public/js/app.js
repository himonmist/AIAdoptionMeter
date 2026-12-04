(function () {
  'use strict';
  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function countUp(el, to, ms) {
    var small = el.querySelector('small');
    var suffix = small ? small.outerHTML : '';
    if (reduce) { el.innerHTML = to + suffix; return; }
    var start = performance.now();
    function tick(now) {
      var p = Math.min(1, (now - start) / ms);
      var e = 1 - Math.pow(1 - p, 3);
      el.innerHTML = Math.round(to * e) + suffix;
      if (p < 1) requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }

  function animateGauge(g) {
    var path = g.querySelector('.g-value');
    var num = g.querySelector('.g-num');
    if (path) path.style.strokeDashoffset = path.getAttribute('data-offset');
    if (num) countUp(num, Number(num.getAttribute('data-count')) || 0, 1600);
  }

  var io = 'IntersectionObserver' in window ? new IntersectionObserver(function (entries) {
    entries.forEach(function (en) {
      if (!en.isIntersecting) return;
      io.unobserve(en.target);
      if (en.target.classList.contains('gauge')) animateGauge(en.target);
      if (en.target.classList.contains('bar-fill')) en.target.style.width = en.target.getAttribute('data-w') + '%';
    });
  }, { threshold: 0.3 }) : null;

  document.querySelectorAll('.gauge').forEach(function (g) { io ? io.observe(g) : animateGauge(g); });
  // bars fill right away (CSS transition animates them) so printing and screenshots always show them
  requestAnimationFrame(function () {
    document.querySelectorAll('.bar-fill').forEach(function (b) { b.style.width = b.getAttribute('data-w') + '%'; });
  });
  window.addEventListener('beforeprint', function () { document.querySelectorAll('.gauge').forEach(animateGauge); });

  // copy buttons
  document.querySelectorAll('[data-copy]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var input = document.querySelector(btn.getAttribute('data-copy'));
      if (!input) return;
      (navigator.clipboard ? navigator.clipboard.writeText(input.value) : Promise.reject()).catch(function () { input.select(); document.execCommand('copy'); });
      var t = btn.textContent; btn.textContent = 'Copied ✓'; setTimeout(function () { btn.textContent = t; }, 1500);
    });
  });

  // confirm forms
  document.querySelectorAll('form[data-confirm]').forEach(function (f) {
    f.addEventListener('submit', function (e) { if (!confirm(f.getAttribute('data-confirm'))) e.preventDefault(); });
  });

  document.querySelectorAll('button[data-confirm]').forEach(function (b) {
    b.addEventListener('click', function (e) { if (!confirm(b.getAttribute('data-confirm'))) e.preventDefault(); });
  });

  // small UI actions (no inline handlers, so the Content-Security-Policy can forbid inline scripts)
  var navBtn = document.querySelector('[data-toggle-nav]');
  if (navBtn) navBtn.addEventListener('click', function () { document.querySelector('.nav-links').classList.toggle('open'); });
  document.querySelectorAll('[data-print]').forEach(function (b) { b.addEventListener('click', function () { window.print(); }); });
  document.querySelectorAll('[data-open-details]').forEach(function (b) {
    b.addEventListener('click', function () { var d = document.getElementById(b.getAttribute('data-open-details')); if (d) d.open = true; });
  });
  document.querySelectorAll('.protect').forEach(function (el) { el.addEventListener('contextmenu', function (e) { e.preventDefault(); }); });

  document.querySelectorAll('img[data-hide-broken]').forEach(function (img) {
    if (img.complete && !img.naturalWidth) img.remove(); else img.addEventListener('error', function () { img.remove(); });
  });

  // confetti
  var c = document.getElementById('confetti');
  if (c && c.getAttribute('data-run') && !reduce) {
    var ctx = c.getContext('2d');
    var W, H;
    function size() { W = c.width = innerWidth; H = c.height = innerHeight; }
    size(); addEventListener('resize', size);
    var colors = ['#6d5dfc', '#22d3ee', '#c084fc', '#34d399', '#fbbf24', '#f472b6'];
    var parts = [];
    for (var i = 0; i < 170; i++) parts.push({ x: Math.random() * W, y: -20 - Math.random() * H * 0.6, r: 4 + Math.random() * 6, c: colors[i % colors.length], vy: 2 + Math.random() * 3.5, vx: -1.5 + Math.random() * 3, a: Math.random() * Math.PI, va: -0.15 + Math.random() * 0.3 });
    var t0 = performance.now();
    (function frame(now) {
      ctx.clearRect(0, 0, W, H);
      var alive = false;
      parts.forEach(function (p) {
        p.x += p.vx; p.y += p.vy; p.a += p.va; p.vy += 0.03;
        if (p.y < H + 20) alive = true;
        ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.a); ctx.fillStyle = p.c; ctx.fillRect(-p.r / 2, -p.r / 2, p.r, p.r * 0.6); ctx.restore();
      });
      if (alive && now - t0 < 7000) requestAnimationFrame(frame); else c.remove();
    })(t0);
  }
})();
