(function () {
  'use strict';
  var csrf = (document.querySelector('input[name=_csrf]') || {}).value;

  // ---- Training program → topic picker ------------------------------------------------
  document.querySelectorAll('.placement').forEach(function (box) {
    var data = JSON.parse(box.querySelector('[data-placement-data]').textContent);
    var tSel = box.querySelector('[data-placement-training]');
    var topSel = box.querySelector('[data-placement-topic]');
    var wrap = box.querySelector('[data-placement-topic-wrap]');
    var nw = box.querySelector('[data-placement-new]');
    var selected = topSel.getAttribute('data-selected');
    function fill() {
      var t = data.filter(function (x) { return String(x.id) === tSel.value; })[0];
      wrap.classList.toggle('hide', !t);
      topSel.innerHTML = '';
      if (!t) return;
      var o = new Option('Course materials (general)', '');
      topSel.add(o);
      t.topics.forEach(function (tp) { topSel.add(new Option(tp.title, tp.id, false, String(tp.id) === selected)); });
      topSel.add(new Option('➕ New topic…', 'new'));
      toggleNew();
    }
    function toggleNew() {
      var isNew = topSel.value === 'new';
      nw.classList.toggle('hide', !isNew);
      nw.required = isNew;
      if (isNew) nw.focus();
    }
    tSel.addEventListener('change', function () { selected = ''; fill(); });
    topSel.addEventListener('change', toggleNew);
    fill();
  });

  // ---- Upload form ------------------------------------------------------------------------
  var form = document.getElementById('upload-form');
  if (form) {
    var mode = form.getAttribute('data-mode');
    var maxBytes = Number(form.getAttribute('data-max-mb')) * 1024 * 1024;
    var fileInput = document.getElementById('file');
    var dz = document.getElementById('dropzone');
    var errBox = document.getElementById('form-error');
    var btn = document.getElementById('submit-btn');
    var source = 'file';
    var file = null;

    var fmt = function (n) { return n > 1073741824 ? (n / 1073741824).toFixed(2) + ' GB' : n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB'; };
    var typeOf = function (f) {
      if (f.type) return f.type;
      var ext = (f.name.split('.').pop() || '').toLowerCase();
      return { pdf: 'application/pdf', mp4: 'video/mp4', m4v: 'video/x-m4v', webm: 'video/webm', mov: 'video/quicktime' }[ext] || '';
    };
    var okType = function (t) { return t === 'application/pdf' || /^video\/(mp4|webm|quicktime|ogg|x-m4v)$/.test(t); };

    document.querySelectorAll('.seg button').forEach(function (b) {
      b.addEventListener('click', function () {
        source = b.getAttribute('data-source');
        document.querySelectorAll('.seg button').forEach(function (x) { x.classList.toggle('active', x === b); });
        document.querySelectorAll('[data-pane]').forEach(function (p) { p.classList.toggle('hide', p.getAttribute('data-pane') !== source); });
        form.source.value = source;
        form.link.required = source === 'link';
        btn.textContent = source === 'link' ? 'Save video link' : 'Upload & save material';
      });
    });

    function setFile(f) {
      errBox.textContent = '';
      if (!f) return;
      var t = typeOf(f);
      if (!okType(t)) { errBox.textContent = 'Please choose a PDF or a video file (MP4, WebM, MOV).'; return; }
      if (f.size > maxBytes) { errBox.textContent = 'This file is larger than the ' + fmt(maxBytes) + ' limit.'; return; }
      file = f;
      dz.querySelector('.dz-empty').classList.add('hide');
      dz.querySelector('.dz-file').classList.remove('hide');
      document.getElementById('dz-kind').textContent = t === 'application/pdf' ? '📄' : '🎬';
      document.getElementById('dz-name').textContent = f.name;
      document.getElementById('dz-size').textContent = (t === 'application/pdf' ? 'PDF document' : 'Video') + ' · ' + fmt(f.size);
      if (!form.title.value) form.title.value = f.name.replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    }
    fileInput.addEventListener('change', function () { setFile(fileInput.files[0]); });
    document.getElementById('dz-clear').addEventListener('click', function (e) {
      e.preventDefault(); file = null; fileInput.value = '';
      dz.querySelector('.dz-empty').classList.remove('hide');
      dz.querySelector('.dz-file').classList.add('hide');
    });
    ['dragenter', 'dragover'].forEach(function (ev) { dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.add('over'); }); });
    ['dragleave', 'drop'].forEach(function (ev) { dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.remove('over'); }); });
    dz.addEventListener('drop', function (e) { if (e.dataTransfer.files[0]) setFile(e.dataTransfer.files[0]); });

    function post(url, params) {
      params._csrf = csrf;
      return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(params), credentials: 'same-origin' })
        .then(function (r) { return r.json().catch(function () { return { error: 'Server error (' + r.status + ')' }; }).then(function (j) { if (!r.ok || j.error) throw new Error(j.error || 'Request failed'); return j; }); });
    }
    function progress(pct, text) {
      document.getElementById('up-progress').classList.remove('hide');
      document.getElementById('up-bar').style.width = pct + '%';
      document.getElementById('up-text').textContent = text;
    }
    function uploadLocal(pathname, f) {
      return new Promise(function (resolve, reject) {
        var x = new XMLHttpRequest();
        x.open('POST', '/admin/content/upload-local?pathname=' + encodeURIComponent(pathname));
        x.setRequestHeader('Content-Type', 'application/octet-stream');
        x.setRequestHeader('X-CSRF-Token', csrf);
        x.upload.onprogress = function (e) { if (e.lengthComputable) progress(Math.round(e.loaded / e.total * 100), 'Uploading… ' + Math.round(e.loaded / e.total * 100) + '%'); };
        x.onload = function () { x.status < 300 ? resolve() : reject(new Error('Upload failed (' + x.status + ')')); };
        x.onerror = function () { reject(new Error('Upload failed: network error')); };
        x.send(f);
      });
    }

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      errBox.textContent = '';
      if (source === 'file' && !file) { errBox.textContent = 'Please choose a PDF or video file first.'; return; }
      btn.disabled = true;
      var fields = {};
      new FormData(form).forEach(function (v, k) { fields[k] = v; });
      var step = Promise.resolve();
      if (source === 'file') {
        var t = typeOf(file);
        btn.textContent = 'Uploading…';
        progress(0, 'Preparing upload…');
        step = post('/admin/content/upload-token', { name: file.name, type: t, size: file.size }).then(function (r) {
          var up = r.mode === 'local'
            ? uploadLocal(r.pathname, file).then(function () { return r.pathname; })
            : window.VercelBlob.put(r.pathname, file, {
              access: 'private', token: r.token, contentType: t, multipart: file.size > 8 * 1024 * 1024,
              onUploadProgress: function (p) { progress(Math.round(p.percentage), 'Uploading… ' + Math.round(p.percentage) + '% (' + fmt(p.loaded) + ' of ' + fmt(p.total) + ')'); },
            }).then(function (b) { return b.url; });
          return up.then(function (key) {
            progress(100, 'Upload complete. Saving…');
            fields.file_key = key; fields.mime = t; fields.original_name = file.name;
          });
        });
      }
      step.then(function () { return post('/admin/content/materials', fields); })
        .then(function (r) { window.onbeforeunload = null; location.href = r.redirect; })
        .catch(function (err) {
          errBox.textContent = err.message || String(err);
          btn.disabled = false;
          btn.textContent = source === 'link' ? 'Save video link' : 'Upload & save material';
        });
      window.onbeforeunload = function () { return 'Upload in progress'; };
    });
  }

  // ---- Quiz builder --------------------------------------------------------------------------
  var qWrap = document.getElementById('questions');
  if (qWrap) {
    var L = 'ABCDEF';
    function renumber() {
      qWrap.querySelectorAll('[data-q]').forEach(function (q, i) {
        q.querySelector('.qb-no').textContent = 'Question ' + (i + 1);
        q.querySelectorAll('[name]').forEach(function (el) { el.name = el.name.replace(/^questions\[[^\]]+\]/, 'questions[' + i + ']'); });
        q.querySelectorAll('[data-opt]').forEach(function (o, k) {
          o.querySelector('input[type=radio]').value = k;
          o.querySelector('.qb-correct span').textContent = L[k];
          var txt = o.querySelector('input[type=text]');
          txt.name = 'questions[' + i + '][options][' + k + ']';
        });
        q.querySelector('[data-add-opt]').classList.toggle('hide', q.querySelectorAll('[data-opt]').length >= 6);
      });
    }
    function optHtml() {
      return '<label class="qb-correct" title="Mark as the correct answer"><input type="radio" name="questions[0][correct]"><span>A</span></label>' +
        '<input type="text" placeholder="Answer option" maxlength="300"><button type="button" class="icon-btn" data-remove-opt title="Remove option">✕</button>';
    }
    function addOpt(q) {
      var d = document.createElement('div'); d.className = 'qb-opt'; d.setAttribute('data-opt', ''); d.innerHTML = optHtml();
      q.querySelector('[data-options]').appendChild(d);
      return d;
    }
    document.getElementById('add-q').addEventListener('click', function () {
      var tpl = qWrap.querySelector('[data-q]');
      var q = tpl.cloneNode(true);
      q.querySelectorAll('textarea, input[type=text]').forEach(function (el) { el.value = ''; });
      q.querySelectorAll('[data-opt]').forEach(function (o, k) { if (k > 1) o.remove(); });
      q.querySelectorAll('input[type=radio]').forEach(function (r) { r.name = 'questions[x][correct]'; r.checked = false; });
      qWrap.appendChild(q);
      renumber();
      q.querySelector('input[type=radio]').checked = true;
      q.querySelector('textarea').focus();
    });
    qWrap.addEventListener('click', function (e) {
      var q = e.target.closest('[data-q]');
      if (e.target.closest('[data-remove-q]')) {
        if (qWrap.querySelectorAll('[data-q]').length > 1) q.remove(); else q.querySelectorAll('textarea,input[type=text]').forEach(function (el) { el.value = ''; });
        renumber();
      } else if (e.target.closest('[data-add-opt]')) {
        addOpt(q).querySelector('input[type=text]').focus(); renumber();
      } else if (e.target.closest('[data-remove-opt]')) {
        if (q.querySelectorAll('[data-opt]').length > 2) e.target.closest('[data-opt]').remove();
        renumber();
      }
    });
    renumber();
  }
})();
