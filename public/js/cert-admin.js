// Certificates admin: image pickers (resized in the browser to a compact PNG) and bulk issuing.
(function () {
  var csrf = (document.querySelector('input[name=_csrf]') || {}).value;

  // ---- Image fields ----
  document.querySelectorAll('[data-img-field]').forEach(function (box) {
    var file = box.querySelector('[data-img-file]');
    var data = box.querySelector('[data-img-data]');
    var preview = box.querySelector('.img-preview');
    file.addEventListener('change', function () {
      var f = file.files[0];
      data.value = '';
      if (!f) return;
      if (!/^image\/(png|jpe?g)$/.test(f.type)) { alert('Please choose a PNG or JPG image.'); file.value = ''; return; }
      if (f.size > 15 * 1024 * 1024) { alert('That image is too large (max 15 MB before resizing).'); file.value = ''; return; }
      var url = URL.createObjectURL(f);
      var img = new Image();
      img.onload = function () {
        var max = 1000;
        var scale = Math.min(1, max / Math.max(img.width, img.height));
        var c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.width * scale));
        c.height = Math.max(1, Math.round(img.height * scale));
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        var out = c.toDataURL('image/png');
        if (out.length > 1.9 * 1024 * 1024) out = c.toDataURL('image/jpeg', 0.9); // photos: smaller as JPEG
        data.value = out;
        preview.classList.remove('empty');
        preview.innerHTML = '';
        var p = new Image();
        p.src = out;
        p.alt = '';
        preview.appendChild(p);
      };
      img.onerror = function () { alert('This image could not be read.'); file.value = ''; };
      img.src = url;
    });
  });

  // ---- Bulk issue & email (one request per participant, with progress) ----
  var bulk = document.getElementById('bulk-issue');
  if (bulk) {
    bulk.addEventListener('click', function () {
      var ids = bulk.getAttribute('data-ids').split(',').filter(Boolean);
      if (!ids.length || !confirm('Issue certificates and email them to ' + ids.length + ' participant(s)? Keep this page open until it finishes.')) return;
      bulk.disabled = true;
      var box = document.getElementById('bulk-progress');
      var bar = box.querySelector('.progress-bar');
      var text = document.getElementById('bulk-text');
      box.hidden = false;
      var done = 0, sent = 0, processed = 0, totalCount = ids.length, failed = [];
      function next() {
        if (!ids.length) {
          var groups = {};
          failed.forEach(function (f) { groups[f] = (groups[f] || 0) + 1; });
          var problems = Object.keys(groups).map(function (k) { return (groups[k] > 1 ? groups[k] + '× ' : '') + k; }).join('; ');
          text.textContent = 'Finished: ' + done + ' certificate(s) issued, ' + sent + ' emailed' + (failed.length ? '. Problems: ' + problems : '.') + ' Reloading…';
          setTimeout(function () { location.reload(); }, failed.length ? 5000 : 1500);
          return;
        }
        var id = ids.shift();
        var body = new URLSearchParams({ user_id: id, email: '1', _csrf: csrf });
        fetch('/admin/certificates/t/' + bulk.getAttribute('data-tid') + '/issue', {
          method: 'POST', credentials: 'same-origin', body: body,
          headers: { Accept: 'application/json', 'X-CSRF-Token': csrf },
        }).then(function (r) { return r.json(); }).then(function (j) {
          if (j.ok) { done++; if (j.email === 'sent') sent++; else failed.push('email ' + (j.email || 'not sent') + (j.emailError ? ' (' + j.emailError + ')' : '')); }
          else failed.push(j.error || 'error');
        }).catch(function (e) { failed.push(String(e)); }).then(function () {
          processed++;
          bar.style.width = Math.round((processed / totalCount) * 100) + '%';
          text.textContent = processed + ' of ' + totalCount + ' processed…';
          next();
        });
      }
      next();
    });
  }
})();
