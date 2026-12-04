(function () {
  'use strict';
  var form = document.getElementById('quiz');
  if (!form) return;
  var steps = Array.prototype.slice.call(form.querySelectorAll('.q-step'));
  var total = steps.length;
  var cur = 0;
  var prev = document.getElementById('prevBtn');
  var next = document.getElementById('nextBtn');
  var submit = document.getElementById('submitBtn');
  var bar = document.getElementById('qbar');
  var count = document.getElementById('qcount');
  var pct = document.getElementById('qpct');
  var enc = document.getElementById('encourage');
  var map = document.getElementById('qmap');
  var cheers = ['Nice! 👏', 'Great going! 🚀', 'Keep it up! 💪', 'You are doing great! ⭐', 'Halfway there! 🎯', 'Almost done! 🏁', 'Awesome! ✨'];

  function answered(step) {
    var q = step.getAttribute('data-q');
    var inputs = step.querySelectorAll('input[name="' + q + '"]');
    var ok = false;
    inputs.forEach(function (i) { if (i.checked) ok = true; });
    if (!ok) return false;
    var other = step.querySelector('input[data-other="1"]');
    if (other && other.checked) {
      // "Else" chosen: other tools text is optional
    }
    var yes = step.querySelector('input[value="yes"]');
    var txt = step.querySelector('.yes-box input');
    if (yes && txt && yes.checked && !txt.value.trim()) return false;
    return true;
  }
  function doneCount() { return steps.filter(answered).length; }

  function buildMap() {
    map.innerHTML = '';
    steps.forEach(function (s, i) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = i + 1;
      b.className = (answered(s) ? 'done ' : '') + (i === cur ? 'cur' : '');
      b.setAttribute('aria-label', 'Go to question ' + (i + 1));
      b.addEventListener('click', function () { show(i); });
      map.appendChild(b);
    });
  }

  function update() {
    var d = doneCount();
    bar.style.width = (d / total * 100) + '%';
    pct.textContent = Math.round(d / total * 100) + '% complete';
    count.textContent = 'Question ' + (cur + 1) + ' of ' + total;
    prev.disabled = cur === 0;
    var last = cur === total - 1;
    next.classList.toggle('hide', last);
    submit.classList.toggle('hide', !last);
    buildMap();
  }

  function show(i) {
    steps[cur].classList.remove('active');
    cur = Math.max(0, Math.min(total - 1, i));
    steps[cur].classList.add('active');
    update();
    var first = steps[cur].querySelector('input:checked') || steps[cur].querySelector('input');
    if (first && window.innerWidth > 700) first.focus({ preventScroll: true });
    window.scrollTo({ top: form.getBoundingClientRect().top + window.scrollY - 90, behavior: 'smooth' });
  }

  function cheer() {
    var d = doneCount();
    if (d === Math.ceil(total / 2)) enc.textContent = cheers[4];
    else if (d === total - 2) enc.textContent = cheers[5];
    else if (d % 4 === 0) enc.textContent = cheers[(d / 4) % 4];
    else enc.textContent = '';
  }

  next.addEventListener('click', function () {
    if (!answered(steps[cur])) {
      enc.textContent = steps[cur].querySelector('.yes-box input') && steps[cur].querySelector('input[value="yes"]').checked ? 'Please write the AI tool names 🙂' : 'Please choose an answer to continue 🙂';
      return;
    }
    show(cur + 1);
  });
  prev.addEventListener('click', function () { show(cur - 1); });

  form.addEventListener('change', function (e) {
    var step = e.target.closest('.q-step');
    if (!step) return;
    var ob = step.querySelector('.other-box');
    var oc = step.querySelector('input[data-other="1"]');
    if (ob && oc) ob.classList.toggle('hide', !oc.checked);
    var yb = step.querySelector('.yes-box');
    if (yb) {
      var isYes = step.querySelector('input[value="yes"]').checked;
      yb.classList.toggle('hide', !isYes);
      if (isYes) { setTimeout(function () { yb.querySelector('input').focus(); }, 50); }
    }
    cheer();
    update();
    // auto-advance on simple Yes/No (not when a tool name is needed)
    if (e.target.type === 'radio' && !yb && cur < total - 1) {
      setTimeout(function () { if (answered(steps[cur])) show(cur + 1); }, 320);
    }
    if (e.target.type === 'radio' && yb && e.target.value === 'no' && cur < total - 1) {
      setTimeout(function () { show(cur + 1); }, 320);
    }
  });
  form.addEventListener('input', update);

  form.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type === 'text') {
      e.preventDefault();
      if (cur < total - 1) next.click();
    }
  });

  form.addEventListener('submit', function (e) {
    var missing = steps.map(function (s, i) { return answered(s) ? -1 : i; }).filter(function (i) { return i >= 0; });
    if (missing.length) {
      e.preventDefault();
      show(missing[0]);
      enc.textContent = 'Please answer question ' + (missing[0] + 1) + ' (' + missing.length + ' left) 🙂';
      map.querySelectorAll('button').forEach(function (b, i) { if (missing.indexOf(i) >= 0) b.classList.add('miss'); });
      return;
    }
    submit.disabled = true;
    submit.textContent = 'Calculating your score…';
  });

  // start at first unanswered question when re-rendered with errors
  var firstMissing = steps.findIndex(function (s) { return !answered(s); });
  if (firstMissing > 0 && doneCount() > 0) { steps[0].classList.remove('active'); cur = firstMissing; steps[cur].classList.add('active'); }
  update();
})();
