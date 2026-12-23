/* ==========================================================================
   Quiz — js/play.js  (/play/?q={quizId} 라이브 송출 플레이어)
   흐름:
     IP 조회(2.5s 타임아웃, 병렬) → 퀴즈 메타 확인(게시/삭제) → 전역·퀴즈별 IP 규칙
     → (비밀번호 있으면) 비밀번호 게이트 + 실패 횟수 제한 → 오버레이 16:9 플레이어
   · 비밀번호가 없으면 quizContent/{id}/public, 있으면 SHA-256 해시 경로만 읽는다.
   · 비밀번호 원문은 어디에도 저장/전송하지 않는다 (해시를 경로 키로만 사용).
   ========================================================================== */
(function () {
  'use strict';
  const Q = window.Quiz;
  const OV = window.QuizOverlay;
  const $ = (id) => document.getElementById(id);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  const ST = {
    quizId: '', quiz: null, template: null, slides: [], totalPrompts: 0, idx: 0,
    reveals: {}, ipInfo: { ip: '', ip6: '', ipKey: '' }, settings: { max: 5, windowMin: 10 },
    devicePromise: null, timerSec: 0, timerRemain: 0, timerHandle: null, timerRunning: false,
    controlsTimer: null, overviewOpen: false, bound: false,
  };

  /* ── 화면 헬퍼 ───────────────────────────────────────────────────────── */
  function showGate(html) {
    $('playLoading').hidden = true;
    $('playPlayer').hidden = true;
    const gate = $('playGate');
    gate.hidden = false;
    $('playGateCard').innerHTML = html;
  }
  function errorCard(title, desc, extra) {
    return '<div class="g-emoji">🎯</div><h1>' + Q.esc(title) + '</h1><p>' + Q.esc(desc) + '</p>' + (extra || '');
  }
  function blockedCard(reason) {
    const ipText = [ST.ipInfo.ip, ST.ipInfo.ip6].filter(Boolean).join(' / ') || '확인하지 못함';
    return '<div class="g-emoji">🚫</div><h1>접속이 제한된 IP예요</h1>' +
      '<p>' + Q.esc(reason) + '</p>' +
      '<p class="g-meta">내 IP · ' + Q.esc(ipText) + '</p>' +
      '<p class="g-meta">차단/허용 목록은 관리자가 [IP 접근 제어]에서 바꿀 수 있어요.</p>';
  }

  /* ── 로그 (실패해도 재생을 막지 않음) ────────────────────────────────── */
  async function logVisit(event, extra) {
    try {
      const device = await (ST.devicePromise || Promise.resolve(Q.emptyDeviceInfo()));
      await Q.logAccess(event, Object.assign({
        quizId: ST.quizId,
        ip: (ST.ipInfo && ST.ipInfo.ip) || '',
        ip6: (ST.ipInfo && ST.ipInfo.ip6) || '',
        ipKey: (ST.ipInfo && ST.ipInfo.ipKey) || '',
        device: device,
      }, extra || {}));
    } catch (_) {}
  }

  /* ── 템플릿 ──────────────────────────────────────────────────────────── */
  async function ensureTemplate(id) {
    const res = await fetch('../templates/manifest.json', { cache: 'no-store' });
    if (!res.ok) throw new Error('manifest load failed');
    const man = await res.json();
    const entry = (man.templates || []).find((t) => t.id === id);
    if (!entry) throw new Error('template not found: ' + id);
    const r2 = await fetch('../templates/' + entry.manifest, { cache: 'no-store' });
    if (!r2.ok) throw new Error('template manifest load failed');
    ST.template = await r2.json();
    ST.manifest = man;
  }
  function preloadBackgrounds() {
    try {
      Object.values(ST.template.backgrounds || {}).forEach((file) => {
        const img = new Image();
        img.src = '../templates/' + ST.template.id + '/' + file;
      });
    } catch (_) {}
  }

  /* ── IP 접근 제어 ────────────────────────────────────────────────────── */
  /* ipRules 항목이 지금 유효한지: 삭제되지 않았고(soft delete 아님), expiresAt 이 0(무기한)이거나 미래 */
  function ipEntryActive(e) {
    if (!e || e.deleted === true) return false;
    const exp = Number(e.expiresAt || 0);
    return exp === 0 || exp > Date.now();
  }
  async function checkIpBlocked(quiz) {
    const ipKey = ST.ipInfo && ST.ipInfo.ipKey ? ST.ipInfo.ipKey : '';
    try {
      const mode = (await Q.fb.db.ref('ipRules/global/mode').once('value')).val() || 'off';
      if (ipKey) {
        if (mode === 'block') {
          const e = (await Q.fb.db.ref('ipRules/global/block/' + ipKey).once('value')).val();
          if (ipEntryActive(e)) return '전역 차단 목록에 있는 IP예요';
        } else if (mode === 'allow') {
          const e = (await Q.fb.db.ref('ipRules/global/allow/' + ipKey).once('value')).val();
          if (!ipEntryActive(e)) return '전역 허용 목록에 없는 IP예요';
        }
        const qmode = quiz.ipMode || 'global';
        if (qmode === 'allow') {
          const e = (await Q.fb.db.ref('ipRules/quizzes/' + ST.quizId + '/allow/' + ipKey).once('value')).val();
          if (!ipEntryActive(e)) return '이 퀴즈의 허용 목록에 없는 IP예요';
        } else if (qmode === 'block') {
          const e = (await Q.fb.db.ref('ipRules/quizzes/' + ST.quizId + '/block/' + ipKey).once('value')).val();
          if (ipEntryActive(e)) return '이 퀴즈의 차단 목록에 있는 IP예요';
        }
      } else if (mode === 'allow' || quiz.ipMode === 'allow') {
        return 'IP를 확인하지 못해 허용 목록을 검사할 수 없어요';
      }
    } catch (_) { /* 규칙 읽기 실패 시 재생을 막지 않음 */ }
    return '';
  }

  /* ── 비밀번호 게이트 ─────────────────────────────────────────────────── */
  function failStorageKey() { return 'quiz-pw-fails:' + ST.quizId + ':' + (ST.ipInfo.ipKey || 'nokey'); }
  function recentFails() {
    try {
      const arr = JSON.parse(localStorage.getItem(failStorageKey()) || '[]');
      const cutoff = Date.now() - ST.settings.windowMin * 60000;
      return (Array.isArray(arr) ? arr : []).filter((t) => typeof t === 'number' && t > cutoff);
    } catch (_) { return []; }
  }
  function pushFail() {
    try {
      const arr = recentFails();
      arr.push(Date.now());
      localStorage.setItem(failStorageKey(), JSON.stringify(arr));
      return arr.length;
    } catch (_) { return 1; }
  }
  function lockRemainingMs(fails) {
    if (!fails.length) return 0;
    const oldest = Math.min.apply(null, fails);
    return Math.max(0, oldest + ST.settings.windowMin * 60000 - Date.now());
  }

  function showPasswordGate() {
    const quiz = ST.quiz;
    showGate(
      '<div class="g-emoji">🔒</div>' +
      '<h1>' + Q.esc(quiz.title || 'Quiz') + '</h1>' +
      '<p>비밀번호가 걸린 퀴즈예요.<br />비밀번호를 입력하면 문제가 열려요.</p>' +
      '<form id="pwForm" style="width:100%;display:flex;flex-direction:column;gap:10px;" autocomplete="off" novalidate>' +
      '<label class="field"><span>비밀번호</span><input type="password" id="pwInput" autocomplete="off" placeholder="비밀번호 입력" /></label>' +
      '<button class="btn btn-primary" id="pwSubmit" type="submit">열기</button>' +
      '</form>' +
      '<div class="g-msg" id="pwMsg" role="alert"></div>' +
      '<p class="g-meta">같은 IP에서 ' + ST.settings.windowMin + '분에 ' + ST.settings.max + '회까지 시도할 수 있어요.</p>'
    );
    const form = $('pwForm');
    const input = $('pwInput');
    const msg = $('pwMsg');
    setTimeout(() => { try { input.focus(); } catch (_) {} }, 40);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      await tryPassword(input.value);
    });
  }

  function setPwMsg(text) { const m = $('pwMsg'); if (m) m.textContent = text || ''; }

  async function tryPassword(pw) {
    const quiz = ST.quiz;
    if (!pw) { setPwMsg('비밀번호를 입력해 주세요.'); return; }
    const fails = recentFails();
    if (fails.length >= ST.settings.max) {
      const mins = Math.max(1, Math.ceil(lockRemainingMs(fails) / 60000));
      setPwMsg('시도 횟수를 초과했어요. 약 ' + mins + '분 후에 다시 시도해 주세요.');
      return;
    }
    const btn = $('pwSubmit');
    if (btn) btn.disabled = true;
    setPwMsg('');
    try {
      const salt = quiz.passwordSalt || '';
      if (!salt) throw new Error('missing-salt');
      const hash = await Q.contentKey(salt, pw);
      let snap = null, denied = false;
      try {
        snap = await Q.fb.db.ref('quizContent/' + ST.quizId + '/' + hash).once('value');
      } catch (_) { denied = true; }
      if (!denied && snap && snap.exists()) {
        try { localStorage.removeItem(failStorageKey()); } catch (_) {}
        logVisit('play.password.ok', { outcome: 'ok' });
        startPlayer(snap.val());
        return;
      }
      const count = pushFail();
      logVisit('play.password.fail', { outcome: 'fail', reason: 'wrong-password' });
      if (count >= ST.settings.max) {
        setPwMsg('비밀번호가 맞지 않아요. 시도 횟수를 초과해 약 ' + ST.settings.windowMin + '분 동안 잠겨요.');
      } else {
        setPwMsg('비밀번호가 맞지 않아요. (남은 시도 ' + Math.max(0, ST.settings.max - count) + '회)');
      }
      const inp = $('pwInput');
      if (inp) { inp.select(); inp.focus(); }
    } catch (e) {
      setPwMsg('확인 중 문제가 생겼어요. 잠시 후 다시 시도해 주세요.');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /* ── 플레이어 ────────────────────────────────────────────────────────── */
  function shufflePrompts(slides) {
    const positions = [];
    slides.forEach((s, i) => { if (s.kind === 'prompt') positions.push(i); });
    const prompts = positions.map((i) => slides[i]);
    for (let i = prompts.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = prompts[i]; prompts[i] = prompts[j]; prompts[j] = t; }
    positions.forEach((pos, k) => { slides[pos] = prompts[k]; });
    return slides;
  }
  function computeNumbers() {
    let n = 0;
    ST.slides.forEach((s) => {
      if (s.kind === 'prompt') { s._num = ++n; s._ordinal = n - 1; }
      else { s._num = 0; s._ordinal = 0; }
    });
    ST.totalPrompts = n;
  }

  function startPlayer(content) {
    let slides = Object.entries((content && content.slides) || {})
      .map(([sid, s]) => (s && typeof s === 'object' ? Object.assign({ id: sid }, s) : null))
      .filter((s) => s && s.deleted !== true);
    slides.sort((a, b) => ((Number(a.order) || 0) - (Number(b.order) || 0)) || ((Number(a.id) || 0) - (Number(b.id) || 0)));
    if (!slides.length) { showGate(errorCard('슬라이드가 비어 있어요', '관리자가 슬라이드를 추가하고 저장하면 열려요.')); return; }
    const settings = ST.quiz.settings || {};
    if (settings.randomize === true) slides = shufflePrompts(slides);
    ST.slides = slides; ST.idx = 0; ST.reveals = {};
    computeNumbers();
    preloadBackgrounds();
    $('playLoading').hidden = true;
    $('playGate').hidden = true;
    $('playPlayer').hidden = false;
    $('playTitleChip').textContent = ST.quiz.title || 'Quiz';
    $('playLockChip').hidden = ST.quiz.hasPassword !== true;
    $('playProgress').hidden = settings.showProgress === false;
    ST.timerSec = Math.max(0, Math.min(3600, Number(settings.timerSeconds) || 0));
    $('playTimerBtn').hidden = !(ST.timerSec > 0);
    $('playTimerChip').hidden = !(ST.timerSec > 0);
    if (ST.timerSec > 0) { ST.timerRemain = ST.timerSec; updateTimerChip(); $('playTimerBtn').textContent = '⏱ 시작'; }
    if (!ST.bound) { bindControls(); ST.bound = true; }
    renderCurrent();
    wakeControls();
    try { window.focus(); } catch (_) {}
  }

  function ctxFor(slide) {
    return {
      data: { title: ST.quiz.title || '', subtitle: ST.quiz.subtitle || '', brand: ST.quiz.brand || '', fontFamily: ST.quiz.fontFamily },
      slide: Object.assign({}, slide, { _ordinal: slide._ordinal || 0 }),
      index: slide._num || 0, total: ST.totalPrompts || 0, page: ST.idx + 1,
      reveal: !!ST.reveals[slide.id],
      fontPreset: Q.fontPreset(ST.quiz.fontFamily),
    };
  }

  function renderCurrent(opts) {
    opts = opts || {};
    const slide = ST.slides[ST.idx];
    if (!slide) return;
    OV.render($('playStage'), ST.template, '../templates/', ctxFor(slide));
    // 진행 바
    const pct = ((ST.idx + 1) / ST.slides.length) * 100;
    const bar = $('playProgressBar');
    if (bar) bar.style.width = pct.toFixed(2) + '%';
    // 위치
    $('playPos').textContent = (ST.idx + 1) + ' / ' + ST.slides.length + (slide._num ? ' · 문제 ' + slide._num : '');
    // 정답 공개 버튼
    const rb = $('playRevealBtn');
    const canReveal = slide.kind === 'prompt' && (ST.quiz.settings && ST.quiz.settings.revealMode === 'toggle') && String(slide.answer || '').trim() !== '';
    rb.hidden = !canReveal;
    if (canReveal) {
      rb.textContent = ST.reveals[slide.id] ? '🙈 정답 숨기기' : '👁 정답 공개';
      rb.classList.toggle('active', !!ST.reveals[slide.id]);
    }
    $('playPrevBtn').disabled = ST.idx <= 0;
    $('playNextBtn').disabled = ST.idx >= ST.slides.length - 1;
    if (!opts.keepTimer) resetTimer();
    if (ST.overviewOpen) markOverviewCurrent();
  }

  function goTo(i) {
    const idx = Math.max(0, Math.min(ST.slides.length - 1, i));
    if (idx === ST.idx) return;
    ST.idx = idx;
    renderCurrent();
    wakeControls();
  }
  function nextSlide() { if (ST.idx < ST.slides.length - 1) goTo(ST.idx + 1); }
  function prevSlide() { if (ST.idx > 0) goTo(ST.idx - 1); }
  function toggleReveal() {
    const slide = ST.slides[ST.idx];
    if (!slide) return;
    if ($('playRevealBtn').hidden) return;
    ST.reveals[slide.id] = !ST.reveals[slide.id];
    renderCurrent({ keepTimer: true });
    wakeControls();
  }

  /* ── 타이머 ──────────────────────────────────────────────────────────── */
  function updateTimerChip() {
    const chip = $('playTimerChip');
    if (!chip) return;
    if (ST.timerRemain <= 0) {
      chip.textContent = '시간 종료!';
      chip.classList.add('done'); chip.classList.remove('urgent');
      return;
    }
    const m = Math.floor(ST.timerRemain / 60), s = ST.timerRemain % 60;
    chip.textContent = Q.pad2(m) + ':' + Q.pad2(s);
    chip.classList.toggle('urgent', ST.timerRemain <= 10);
    chip.classList.remove('done');
  }
  function stopTimer() { if (ST.timerHandle) { clearInterval(ST.timerHandle); ST.timerHandle = null; } ST.timerRunning = false; const b = $('playTimerBtn'); if (b) b.textContent = '⏱ 시작'; }
  function resetTimer() {
    stopTimer();
    ST.timerRemain = ST.timerSec;
    if (ST.timerSec > 0) updateTimerChip();
    const chip = $('playTimerChip'); if (chip) chip.classList.remove('done', 'urgent');
  }
  function toggleTimer() {
    if (ST.timerSec <= 0) return;
    if (ST.timerHandle) { stopTimer(); return; }
    if (ST.timerRemain <= 0) ST.timerRemain = ST.timerSec;
    ST.timerRunning = true;
    $('playTimerBtn').textContent = '⏸ 정지';
    ST.timerHandle = setInterval(() => {
      ST.timerRemain = Math.max(0, ST.timerRemain - 1);
      updateTimerChip();
      if (ST.timerRemain <= 0) stopTimer();
    }, 1000);
  }

  /* ── 컨트롤 ──────────────────────────────────────────────────────────── */
  function wakeControls() {
    const p = $('playPlayer');
    if (!p) return;
    p.classList.remove('controls-idle');
    if (ST.controlsTimer) clearTimeout(ST.controlsTimer);
    ST.controlsTimer = setTimeout(() => { if (!ST.overviewOpen) p.classList.add('controls-idle'); }, 4200);
  }
  function toggleFullscreen() {
    try {
      if (!document.fullscreenElement) { (document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen || function () {}).call(document.documentElement); }
      else { (document.exitFullscreen || document.webkitExitFullscreen || function () {}).call(document); }
    } catch (_) {}
  }
  async function copyShare() {
    try { await navigator.clipboard.writeText(location.href); Q.toast('링크를 복사했어요'); }
    catch (_) { window.prompt('링크를 복사하세요:', location.href); }
  }
  function showQr() {
    const svg = Q.qrSvg(location.href);
    Q.openModal(
      '<div class="modal-head"><h2>📱 이 송출 화면 QR</h2><button class="btn btn-sm btn-ghost" data-close-modal type="button">닫기</button></div>' +
      '<p class="small muted">「' + Q.esc(ST.quiz && ST.quiz.title || '') + '」 — 스캔하면 같은 송출 화면이 열려요.</p>' +
      '<div style="width:min(300px,80vw);margin:6px auto;background:#fff;padding:10px;border-radius:16px;">' + (svg || '<p class="small">QR을 만들지 못했어요.</p>') + '</div>' +
      '<div class="small mono wrap-text" style="text-align:center;">' + Q.esc(location.href) + '</div>' +
      '<div class="modal-foot"><button class="btn btn-sm btn-primary" id="playQrCopy" type="button">링크 복사</button></div>'
    );
    const c = $('playQrCopy');
    if (c) c.addEventListener('click', async () => { try { await navigator.clipboard.writeText(location.href); Q.toast('복사했어요'); } catch (_) {} });
  }

  /* ── 전체 보기 ───────────────────────────────────────────────────────── */
  function overviewText(s) {
    if (s.kind === 'cover') return ST.quiz.title || '표지';
    if (s.kind === 'end') return s.prompt ? s.prompt.replace(/\n/g, ' ') : '엔딩';
    return s.prompt || (s.kind === 'rules' ? '게임 규칙' : s.kind === 'info' ? '안내' : '(비어 있음)');
  }
  function kindLabel(s) {
    return s.kind === 'cover' ? '표지' : s.kind === 'end' ? '엔딩' : s.kind === 'prompt' ? '제시어' : s.kind === 'rules' ? '규칙' : '안내';
  }
  function openOverview() {
    const grid = $('playOverviewGrid');
    grid.innerHTML = ST.slides.map((s, i) =>
      '<button class="play-ov-item' + (i === ST.idx ? ' current' : '') + '" data-ov-idx="' + i + '" type="button">' +
      '<span class="n">' + (i + 1) + (s._num ? ' · 문제 ' + s._num : '') + '</span>' +
      '<span class="k">' + Q.esc(kindLabel(s)) + '</span>' +
      '<span class="t">' + Q.esc(overviewText(s)) + '</span></button>').join('');
    grid.querySelectorAll('[data-ov-idx]').forEach((b) => b.addEventListener('click', () => {
      const i = Number(b.dataset.ovIdx);
      toggleOverview(false);
      goTo(i);
    }));
    toggleOverview(true);
  }
  function markOverviewCurrent() {
    $$('.play-ov-item').forEach((b) => b.classList.toggle('current', Number(b.dataset.ovIdx) === ST.idx));
  }
  function toggleOverview(force) {
    ST.overviewOpen = force === undefined ? !ST.overviewOpen : force;
    $('playOverview').hidden = !ST.overviewOpen;
    $('playOverviewBtn').classList.toggle('active', ST.overviewOpen);
    if (ST.overviewOpen) { if (!$('playOverviewGrid').children.length) openOverview(); else markOverviewCurrent(); }
  }

  function bindControls() {
    $('playPrevBtn').addEventListener('click', () => { prevSlide(); wakeControls(); });
    $('playNextBtn').addEventListener('click', () => { nextSlide(); wakeControls(); });
    $('playRevealBtn').addEventListener('click', (e) => { e.stopPropagation(); toggleReveal(); });
    $('playOverviewBtn').addEventListener('click', () => toggleOverview());
    $('playOverviewClose').addEventListener('click', () => toggleOverview(false));
    $('playFullBtn').addEventListener('click', toggleFullscreen);
    $('playShareBtn').addEventListener('click', copyShare);
    $('playQrBtn').addEventListener('click', showQr);
    $('playTimerBtn').addEventListener('click', toggleTimer);
    document.addEventListener('fullscreenchange', () => {
      $('playFullBtn').textContent = document.fullscreenElement ? '⛶ 전체화면 종료' : '⛶ 전체화면';
    });
    document.addEventListener('keydown', (e) => {
      if ($('playPlayer').hidden) return;
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown' || e.code === 'Space') { e.preventDefault(); nextSlide(); wakeControls(); }
      else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); prevSlide(); wakeControls(); }
      else if (e.key === 'Enter') { e.preventDefault(); toggleReveal(); }
      else if (e.key === 'o' || e.key === 'O') { e.preventDefault(); toggleOverview(); }
      else if (e.key === 'f' || e.key === 'F') { e.preventDefault(); toggleFullscreen(); }
      else if (e.key === 'Escape' && ST.overviewOpen) { toggleOverview(false); }
    });
    document.addEventListener('mousemove', wakeControls, { passive: true });
    document.addEventListener('touchstart', wakeControls, { passive: true });

    // 스와이프
    let tx = 0, ty = 0, tt = 0;
    const stageWrap = document.querySelector('.play-stage-wrap');
    stageWrap.addEventListener('touchstart', (e) => {
      const t = e.changedTouches[0]; tx = t.clientX; ty = t.clientY; tt = Date.now();
    }, { passive: true });
    stageWrap.addEventListener('touchend', (e) => {
      const t = e.changedTouches[0];
      const dx = t.clientX - tx, dy = t.clientY - ty;
      if (Date.now() - tt > 800) return;
      if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.4) { if (dx < 0) nextSlide(); else prevSlide(); wakeControls(); }
    }, { passive: true });
    // 클릭: 오른쪽 절반 → 다음, 왼쪽 절반 → 이전
    stageWrap.addEventListener('click', (e) => {
      if (ST.overviewOpen) return;
      const rect = stageWrap.getBoundingClientRect();
      if (e.clientX - rect.left >= rect.width / 2) nextSlide(); else prevSlide();
      wakeControls();
    });
  }

  /* ── 초기화 ──────────────────────────────────────────────────────────── */
  async function init() {
    try { Q.applyTheme(); } catch (_) {}
    ST.quizId = Q.param('q').trim();
    if (!ST.quizId) { showGate(errorCard('퀴즈 주소가 올바르지 않아요', '주소에 ?q=퀴즈ID 가 필요해요.')); return; }
    if (!Q.initFirebase()) {
      showGate('<div class="g-emoji">⚙️</div><h1>Firebase 설정이 필요해요</h1><p>관리자가 <code>js/firebase-config.js</code> 를 입력하면 이 송출 링크가 열려요.</p><p class="g-link">' + Q.esc(location.href) + '</p>');
      return;
    }
    // IP 조회는 2.5초 타임아웃으로 병렬 실행 — 학교 방화벽에서도 재생이 멈추지 않는다
    const ipPromise = Q.fetchIps().catch(() => ({ ip: '', ip6: '', ipKey: '' }));
    ST.devicePromise = Q.collectDeviceInfo().catch(() => Q.emptyDeviceInfo());
    try {
      const [ipInfo, secSnap, quizSnap] = await Promise.all([
        ipPromise,
        Q.fb.db.ref('settings/security').once('value').catch(() => null),
        Q.fb.db.ref('quizzes/' + ST.quizId).once('value').then((s) => ({ val: s.val() })).catch((e) => ({ err: e })),
      ]);
      ST.ipInfo = ipInfo || { ip: '', ip6: '', ipKey: '' };
      const sec = secSnap ? secSnap.val() : null;
      if (sec) ST.settings = { max: Math.max(1, Number(sec.maxFailedPasswordAttempts) || 5), windowMin: Math.max(1, Number(sec.failedWindowMinutes) || 10) };
      if (quizSnap.err) { showGate(errorCard('퀴즈를 열 수 없어요', '공유 링크가 올바른지 확인해 주세요.')); return; }
      const quiz = quizSnap.val;
      if (!quiz) {
        logVisit('play.visit', { outcome: 'none', reason: 'not-found' });
        showGate(errorCard('퀴즈를 찾을 수 없어요', '링크가 만료되었거나 아직 게시되지 않은 퀴즈일 수 있어요.'));
        return;
      }
      if (quiz.deleted === true) { showGate(errorCard('삭제된 퀴즈예요', '관리자가 휴지통(soft delete)으로 보낸 퀴즈라 송출할 수 없어요.')); return; }
      if (quiz.published !== true) { showGate(errorCard('아직 게시되지 않은 퀴즈예요', '관리자가 [게시하기]를 누르면 이 링크로 송출할 수 있어요.')); return; }
      ST.quiz = quiz;
      logVisit('play.visit', { outcome: 'none' });
      const blocked = await checkIpBlocked(quiz);
      if (blocked) { logVisit('play.blocked', { outcome: 'blocked', reason: 'ip-rule' }); showGate(blockedCard(blocked)); return; }
      try { await ensureTemplate(quiz.templateId); }
      catch (e) { showGate(errorCard('템플릿을 불러오지 못했어요', 'templates 폴더와 인터넷 연결을 확인해 주세요.')); return; }
      ST.timerSec = Math.max(0, Number((quiz.settings && quiz.settings.timerSeconds) || 0));
      try { document.title = (quiz.title || 'Quiz') + ' · Quiz 송출'; } catch (_) {}
      if (quiz.hasPassword === true) {
        showPasswordGate();
      } else {
        let content = null, denied = false;
        try { content = (await Q.fb.db.ref('quizContent/' + ST.quizId + '/public').once('value')).val(); }
        catch (_) { denied = true; }
        if (denied || !content) { showGate(errorCard('문제가 아직 준비되지 않았어요', '관리자가 슬라이드를 저장하고 게시하면 열려요.')); return; }
        startPlayer(content);
      }
    } catch (e) {
      console.error('[Quiz play]', e);
      showGate(errorCard('퀴즈를 불러오지 못했어요', '잠시 후 다시 시도해 주세요.'));
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
