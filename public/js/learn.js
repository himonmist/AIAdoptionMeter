(function () {
  'use strict';
  var csrf = (document.getElementById('csrf') || {}).value;
  var stage = document.getElementById('stage');

  // ---- View-only protection (deterrents: no context menu, save, print or drag on materials) ----
  document.querySelectorAll('.protect').forEach(function (el) {
    el.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    el.addEventListener('dragstart', function (e) { e.preventDefault(); });
  });
  if (stage) {
    document.addEventListener('keydown', function (e) {
      var k = (e.key || '').toLowerCase();
      if ((e.ctrlKey || e.metaKey) && (k === 's' || k === 'p' || (e.shiftKey && k === 'i'))) e.preventDefault();
    });
  }

  // ---- Watermark (participant name + email) ------------------------------------------------
  window.watermarkUrl = function (text) {
    var esc = String(text).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="220"><text x="20" y="130" transform="rotate(-24 210 110)" font-family="Arial, sans-serif" font-size="15" fill="rgba(90,90,110,0.16)">' + esc + '</text></svg>';
    return 'url("data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg) + '")';
  };
  var wm = document.querySelector('.wm-float');
  if (wm) {
    var spots = [[8, 10], [55, 18], [20, 62], [60, 70], [35, 40]];
    var i = 0;
    setInterval(function () { i = (i + 1) % spots.length; wm.style.left = spots[i][0] + '%'; wm.style.top = spots[i][1] + '%'; }, 9000);
  }

  // ---- Progress ---------------------------------------------------------------------------------
  var btn = document.getElementById('mark-done');
  function setDone(done) {
    if (btn) {
      btn.setAttribute('data-done', done ? 1 : 0);
      btn.className = 'btn btn-sm ' + (done ? 'btn-ok' : 'btn-ghost');
      btn.textContent = done ? '✓ Completed' : 'Mark as complete';
    }
    var key = btn ? 'm' + btn.getAttribute('data-mid') : null;
    var chk = key && document.querySelector('[data-check="' + key + '"]');
    if (chk) { chk.classList.toggle('on', done); chk.textContent = done ? '✓' : ''; }
  }
  window.markDone = function (mid, done) {
    if (!btn) return Promise.resolve();
    if (done === undefined) done = true;
    if (done && btn.getAttribute('data-done') === '1') return Promise.resolve();
    setDone(done);
    return fetch('/learn/progress', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ _csrf: csrf, material_id: mid, done: done ? '1' : '0' }),
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (!j || !j.ok) return;
      document.getElementById('pct-text').textContent = j.pct + '%';
      document.getElementById('done-text').textContent = j.completed;
      var ring = document.getElementById('ring'); ring.style.strokeDasharray = (j.pct / 100 * 97.4).toFixed(1) + ' 97.4'; ring.style.opacity = j.pct ? 1 : 0;
    }).catch(function () {});
  };
  if (btn) btn.addEventListener('click', function () { window.markDone(btn.getAttribute('data-mid'), btn.getAttribute('data-done') !== '1'); });

  // Video: auto-complete at 90% watched; remember position.
  var v = document.getElementById('player');
  if (v) {
    var mid = v.getAttribute('data-mid');
    var posKey = 'alm-pos-' + mid;
    v.addEventListener('loadedmetadata', function () {
      var p = Number(localStorage.getItem(posKey));
      if (p && p < v.duration - 5) v.currentTime = p;
    });
    var last = 0;
    v.addEventListener('timeupdate', function () {
      if (!v.duration) return;
      if (Math.abs(v.currentTime - last) > 5) { last = v.currentTime; localStorage.setItem(posKey, String(Math.floor(v.currentTime))); }
      if (v.currentTime / v.duration > 0.9) window.markDone(mid);
    });
    v.addEventListener('ended', function () { localStorage.removeItem(posKey); window.markDone(mid); });
  }

  // Quiz: keep "required" behaviour friendly: scroll to first unanswered question
  var qf = document.getElementById('quiz-take');
  if (qf) qf.addEventListener('invalid', function (e) { e.target.closest('.card').scrollIntoView({ behavior: 'smooth', block: 'center' }); }, true);
})();
