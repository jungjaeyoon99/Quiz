/* ==========================================================================
   Quiz — js/admin.js
   콘솔: 퀴즈 관리(빌더/미리보기/공유/내보내기) · 권한 관리 · 회원가입 승인 ·
         IP 접근 제어 · 접속/운영 로그 · 템플릿 목록
   원칙: 모든 삭제는 soft delete (deleted:true + deletedAt + deletedBy).
         remove() / null 쓰기는 어디에도 없다.
   ========================================================================== */
(function () {
  'use strict';
  const Q = window.Quiz;
  const OV = window.QuizOverlay;
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const TPL_BASE = '../templates/';

  const S = {
    user: null, role: 'user', profile: null, perms: null, permissionsRaw: null, isAdmin: false,
    tab: 'quizzes', manifest: null, templates: {}, ready: false,
    quizScope: 'mine', quizAll: [], usersMap: {}, rolesMap: {},
    sharesByQuiz: {}, sharedList: [], shareMap: {}, hasShares: false,
    permDirty: false, logSub: 'access', logFilter: { event: '', ip: '', quizId: '', includeDeleted: false },
    reorderMode: 'both', myModeration: null, usersById: {}, moderationMap: {}, autoApproveSignup: false,
    remoteSessions: {}, remoteSelected: '', remotePeekInactive: false, remoteShowSlides: false, remoteLastSent: null, remoteSeq: 0,
  };
  let E = null; // 편집기 상태
  let profileWatcherAttached = false;
  let permWatchAttached = false;
  let shareIndexWatcherAttached = false;
  let modWatchAttached = false;
  let profileRef = null, profileHandler = null, permRef = null, permHandler = null;
  let shareIndexRef = null, shareIndexHandler = null;
  let modSelfRef = null, modSelfHandler = null;
  let logRef = null, logHandler = null;
  let shareModal = null; // 공유 모달 상태 (관리자 전용)
  let slideDragSid = null, slideTouchDrag = null;
  let lookupQuery = '';

  function hasConsoleAccess() { return Q.hasAnyAdminAccess(S.perms) || S.hasShares === true; }

  /* ═══════════════════════════════════════════════════════════════════════
     슬라이드 순서 바꾸기 모드 (userPreferences/{uid}/slideReorderMode)
     both · buttons · drag · off — 본인 설정은 로그인/콘솔 열기 때 RTDB 에서 불러온다.
     ═══════════════════════════════════════════════════════════════════════ */
  function reorderMode() { return Q.normalizeReorderMode(S.reorderMode); }
  function reorderButtonsOn() { const m = reorderMode(); return m === 'both' || m === 'buttons'; }
  function reorderDragOn() { const m = reorderMode(); return m === 'both' || m === 'drag'; }

  async function persistReorderMode(mode) {
    mode = Q.normalizeReorderMode(mode);
    S.reorderMode = mode;
    if (!S.user) return;
    try {
      await Q.fb.db.ref('userPreferences/' + S.user.uid).set({ slideReorderMode: mode, updatedAt: Q.serverTs() });
    } catch (e) {
      toastErr('순서 바꾸기 설정을 저장하지 못했어요', e);
    }
  }

  /* ═══════════════════════════════════════════════════════════════════════
     제재(차단 · 타임아웃) 도우미
     ═══════════════════════════════════════════════════════════════════════ */
  function blankModeration() {
    return { banned: false, banReason: '', banBy: '', banAt: 0, banUntil: 0, timeoutUntil: 0, timeoutReason: '', timeoutBy: '', timeoutAt: 0, updatedAt: 0, updatedBy: '' };
  }
  function modOf(uid) {
    const m = (S.moderationMap && S.moderationMap[uid]) || null;
    return Object.assign(blankModeration(), m || {});
  }
  function isBanActive(m, now) {
    now = now || Date.now();
    if (!m || m.banned !== true) return false;
    const until = Number(m.banUntil || 0);
    return until === 0 || until > now;
  }
  function isTimeoutActive(m, now) {
    now = now || Date.now();
    return !!(m && Number(m.timeoutUntil || 0) > now);
  }
  /* 내 계정에 차단·타임아웃이 적용 중인지 (규칙의 ACTOR_NOT_BLOCKED 와 동일 조건) */
  function amModerated() {
    const m = S.myModeration;
    const now = Date.now();
    return isBanActive(m, now) || isTimeoutActive(m, now);
  }
  function issuerLabel(uid) {
    if (!uid) return '—';
    const u = S.usersById && S.usersById[uid];
    return (u && u.email) || uid;
  }
  function modBadgesHtml(uid) {
    const m = modOf(uid); const now = Date.now(); let out = '';
    if (isBanActive(m, now)) out += ' <span class="badge danger" title="' + Q.esc(m.banReason || '') + '">⛔ 차단됨</span>';
    else if (m.banned === true) out += ' <span class="badge">차단 만료</span>';
    if (isTimeoutActive(m, now)) out += ' <span class="badge danger" title="' + Q.esc(m.timeoutReason || '') + '">⏳ 시간제한 ~' + Q.esc(Q.fmtTs(m.timeoutUntil)) + '</span>';
    return out;
  }

  /* 내 계정에 차단/타임아웃이 적용 중이면 콘솔 상단 배너로 안내 */
  function applyModerationBanner() {
    const node = $('#modBanner');
    if (!node) return;
    const m = S.myModeration;
    const now = Date.now();
    const banned = isBanActive(m, now);
    const timed = isTimeoutActive(m, now);
    if (!m || (!banned && !timed)) { node.hidden = true; node.innerHTML = ''; return; }
    let html = '';
    if (banned) {
      const until = Number(m.banUntil || 0);
      html += '⛔ <strong>계정이 차단되어 퀴즈 저장·게시와 원격 제어가 막혀 있어요.</strong> 사유: ' + Q.esc(m.banReason || '—') +
        (until > 0 ? ' · 해제 예정 ' + Q.esc(Q.fmtTsFull(until)) : ' · 영구 차단');
    }
    if (timed) {
      if (html) html += '<br />';
      html += '⏳ <strong>이용이 제한(타임아웃)되어 퀴즈 저장·게시와 원격 제어가 막혀 있어요.</strong> 남은 시간: ' +
        Q.esc(Q.fmtRemaining(Number(m.timeoutUntil || 0) - now)) + ' (~' + Q.esc(Q.fmtTsFull(Number(m.timeoutUntil || 0))) + ') · 사유: ' + Q.esc(m.timeoutReason || '—');
    }
    node.innerHTML = html;
    node.hidden = false;
  }

  async function commitModeration(uid, email, rec, logEvent, detail) {
    const ts = Q.serverTs();
    const out = Object.assign(blankModeration(), rec, { updatedAt: ts, updatedBy: S.user.uid });
    await Q.fb.db.ref('userModeration/' + uid).set(out);
    await Q.logModeration(logEvent, { actorRole: S.role, targetUid: uid, targetEmail: email || '', detail: detail || '' });
    S.moderationMap = Object.assign({}, S.moderationMap || {}, { [uid]: Object.assign({}, out, { updatedAt: Date.now() }) });
  }

  /* ═══════════════════════════════════════════════════════════════════════
     상태 화면 / 초기화
     ═══════════════════════════════════════════════════════════════════════ */
  function hideAllStates() {
    ['stateLoading', 'stateGuest', 'stateDenied', 'stateNoPerms', 'console'].forEach((id) => { const n = document.getElementById(id); if (n) n.hidden = true; });
  }
  function showState(which) {
    hideAllStates();
    const id = which === 'guest' ? 'stateGuest' : which === 'denied' ? 'stateDenied' : which === 'noperms' ? 'stateNoPerms' : which === 'console' ? 'console' : 'stateLoading';
    const node = document.getElementById(id);
    if (node) node.hidden = false;
    window.scrollTo(0, 0);
  }
  function showDenied(profile, user) {
    const isDeleted = profile && profile.deleted === true;
    const rejected = profile && profile.status === 'rejected';
    $('#deniedEmoji').textContent = isDeleted ? '🚫' : rejected ? '❌' : '⏳';
    $('#deniedTitle').textContent = isDeleted ? '비활성화된 계정이에요' : rejected ? '가입이 거부되었어요' : '승인 대기 중이에요';
    $('#deniedDesc').textContent = isDeleted ? '관리자가 이 계정을 휴지통으로 보냈어요. 복구를 요청하세요.'
      : rejected ? '가입 승인이 거부됐어요. 관리자에게 다시 승인을 요청하세요.'
      : '관리자(또는 승인 권한을 받은 부관리자)가 승인하면 자동으로 콘솔이 열려요.';
    $('#deniedEmail').textContent = (user && user.email) || '';
    $('#deniedUid').textContent = (user && user.uid) || '';
    showState('denied');
  }

  function siteBase() { return new URL('../', location.href).href; }
  function playLink(quizId) { return siteBase() + 'play/?q=' + encodeURIComponent(quizId); }

  async function autoApproveAdmin(user, profile) {
    // 공통 구현: users/{uid} 가 없으면 approved 로 생성, pending/deleted 면 approved 로 정리(createdAt/email/name 유지)
    return Q.autoApproveAdmin(user, profile);
  }

  async function loadContext(user) {
    try {
      const [profSnap, roleSnap, permSnap] = await Promise.all([
        Q.fb.db.ref('users/' + user.uid).once('value'),
        Q.fb.db.ref('roles/' + user.uid).once('value'),
        Q.fb.db.ref('permissions').once('value'),
      ]);
      let profile = profSnap.val();
      const role = Q.roleOf(roleSnap.val());
      const permissions = permSnap.val() || Q.emptyMatrix(false);
      const isAdminRole = role === 'admin';
      if (isAdminRole && (!profile || profile.status !== 'approved' || profile.deleted === true)) {
        profile = await autoApproveAdmin(user, profile);
      }
      S.user = user; S.role = role; S.profile = profile; S.permissionsRaw = permissions;
      S.isAdmin = isAdminRole;
      S.perms = Q.computePerms(role, profile, permissions);
      // 사용자별 슬라이드 순서 모드(userPreferences/{uid}/slideReorderMode) — 로그인/콘솔 열기 때 불러온다.
      try {
        const prefVal = (await Q.fb.db.ref('userPreferences/' + user.uid).once('value')).val();
        S.reorderMode = Q.normalizeReorderMode(prefVal && prefVal.slideReorderMode);
      } catch (_) { S.reorderMode = 'both'; }
      // 승인 대기/권한 없음 화면에서도 실시간으로 반영되도록 먼저 감시를 붙인다.
      attachWatchers(user);

      // 공유받은 퀴즈 인덱스 실시간 감시 (비관리자 — 자기 인덱스만 읽음, 규칙 허용)
      if (!isAdminRole) {
        try {
          const idx = (await Q.fb.db.ref('userSharedQuizzes/' + user.uid).once('value')).val() || {};
          S.hasShares = Object.values(idx).some((v) => v && v.deleted !== true);
        } catch (_) { S.hasShares = false; }
        attachShareIndexWatcher(user);
      } else {
        S.hasShares = false;
      }

      // 관리자 역할(roles/{uid} === 'admin')은 users/{uid} 가 아직 없거나 pending/deleted 여도
      // 절대 '승인 대기 중이에요' 화면을 보지 않고 콘솔로 바로 들어간다.
      if (!isAdminRole && (!profile || profile.status !== 'approved' || profile.deleted === true)) { S.ready = false; showDenied(profile, user); return; }
      if (!hasConsoleAccess()) {
        S.ready = false;
        $('#nopermEmail').textContent = user.email || '';
        $('#nopermUid').textContent = user.uid || '';
        showState('noperms'); return;
      }
      S.ready = true;
      showConsole();
    } catch (e) {
      console.error('[Quiz] 콘솔 초기화 실패', e);
      showState('guest');
    }
  }

  function attachWatchers(user) {
    if (!profileWatcherAttached) {
      profileWatcherAttached = true;
      profileRef = Q.fb.db.ref('users/' + user.uid);
      profileHandler = (snap) => {
        const p = snap.val();
        if (!p) {
          // 관리자는 users/{uid} 가 잠시 비어 있어도 콘솔을 유지하고 승인 기록을 다시 만든다.
          if (S.role === 'admin' && S.user) autoApproveAdmin(S.user, null);
          return;
        }
        S.profile = p;
        if (S.role === 'admin' && (p.status !== 'approved' || p.deleted === true)) {
          // 관리자 역할은 프로필이 pending/deleted 로 보여도 승인 대기 화면을 띄우지 않고 콘솔을 유지한다.
          autoApproveAdmin(S.user, p);
          S.perms = Q.computePerms(S.role, p, S.permissionsRaw);
          if (!S.ready) { S.ready = true; showConsole(); }
          else applyTabVisibility();
          return;
        }
        S.perms = Q.computePerms(S.role, p, S.permissionsRaw);
        if (p.status !== 'approved' || p.deleted === true) { S.ready = false; showDenied(p, S.user); return; }
        if (!hasConsoleAccess()) {
          S.ready = false;
          $('#nopermEmail').textContent = (S.user && S.user.email) || '';
          $('#nopermUid').textContent = (S.user && S.user.uid) || '';
          showState('noperms'); return;
        }
        if (!S.ready) { S.ready = true; showConsole(); return; }
        applyTabVisibility();
      };
      profileRef.on('value', profileHandler);
    }
    if (!permWatchAttached) {
      permWatchAttached = true;
      permRef = Q.fb.db.ref('permissions');
      permHandler = (snap) => {
        const incoming = snap.val() || Q.emptyMatrix(false);
        const same = JSON.stringify(Q.normalizeMatrix(incoming)) === JSON.stringify(Q.normalizeMatrix(S.permissionsRaw || Q.emptyMatrix(false)));
        S.permissionsRaw = incoming;
        if (!S.user) return;
        S.perms = Q.computePerms(S.role, S.profile, S.permissionsRaw);
        if (!S.ready) {
          // 권한 없음 화면이던 사용자에게 관리자가 권한을 켜거나 퀴즈를 공유하면 자동으로 콘솔을 연다.
          if (S.isAdmin || (S.profile && S.profile.status === 'approved' && S.profile.deleted !== true && hasConsoleAccess())) {
            S.ready = true; showConsole();
          }
          return;
        }
        applyTabVisibility();
        // 내 저장 직후의 에코(동일 내용)에는 다시 그리지 않아 저장 완료 메시지를 유지한다.
        if (S.isAdmin && S.tab === 'permissions' && !S.permDirty && !same) renderPermissions();
      };
      permRef.on('value', permHandler);
    }
    if (!modWatchAttached) {
      // 내 제재 상태(차단·타임아웃) 실시간 감시 — 본인 기록 읽기만 허용(규칙)
      modWatchAttached = true;
      modSelfRef = Q.fb.db.ref('userModeration/' + user.uid);
      modSelfHandler = (snap) => {
        S.myModeration = snap.val() || null;
        applyModerationBanner();
        // 제재가 걸리거나 풀리면 원격 제어 탭 접근 가능 여부가 바로 바뀐다 (규칙의 제재 가드와 동기화).
        if (S.ready) applyTabVisibility();
      };
      modSelfRef.on('value', modSelfHandler);
    }
  }
  function attachShareIndexWatcher(user) {
    if (shareIndexWatcherAttached) return;
    shareIndexWatcherAttached = true;
    shareIndexRef = Q.fb.db.ref('userSharedQuizzes/' + user.uid);
    shareIndexHandler = (snap) => {
      const idx = snap.val() || {};
      const next = Object.values(idx).some((v) => v && v.deleted !== true);
      const changed = next !== S.hasShares;
      S.hasShares = next;
      if (!S.user || S.isAdmin) return;
      if (!S.ready) {
        if (S.profile && S.profile.status === 'approved' && S.profile.deleted !== true && hasConsoleAccess()) { S.ready = true; showConsole(); }
        return;
      }
      if (!changed) return;
      applyTabVisibility();
      if (S.tab === 'quizzes' && $('#quizEditorView') && $('#quizEditorView').hidden === true) renderQuizList();
    };
    shareIndexRef.on('value', shareIndexHandler);
  }
  function detachWatchers() {
    if (profileRef && profileHandler) { try { profileRef.off('value', profileHandler); } catch (_) {} }
    if (permRef && permHandler) { try { permRef.off('value', permHandler); } catch (_) {} }
    if (shareIndexRef && shareIndexHandler) { try { shareIndexRef.off('value', shareIndexHandler); } catch (_) {} }
    if (modSelfRef && modSelfHandler) { try { modSelfRef.off('value', modSelfHandler); } catch (_) {} }
    stopRemoteListener();
    S.remoteSessions = {}; S.remoteSelected = ''; S.remoteShowSlides = false;
    profileRef = null; profileHandler = null; permRef = null; permHandler = null;
    shareIndexRef = null; shareIndexHandler = null;
    modSelfRef = null; modSelfHandler = null;
    profileWatcherAttached = false; permWatchAttached = false; shareIndexWatcherAttached = false; modWatchAttached = false;
  }

  function tabAccess() {
    const p = S.perms || {};
    return {
      quizzes: S.isAdmin || S.hasShares === true || ['viewQuizzes', 'createQuiz', 'editOwnQuiz', 'deleteOwnQuiz', 'editAnyQuiz', 'deleteAnyQuiz'].some((k) => p[k] === true),
      remote: S.isAdmin || (S.role === 'subadmin' && p.remoteControl === true && !amModerated()),
      permissions: S.isAdmin,
      users: S.isAdmin || p.approveUsers === true,
      ip: S.isAdmin || p.manageIpRules === true,
      logs: S.isAdmin || p.viewLogs === true,
      templates: true,
    };
  }
  function applyTabVisibility() {
    const access = tabAccess();
    $$('#adminTabs .tab').forEach((b) => { b.hidden = !access[b.dataset.tab]; });
    if (!access[S.tab]) {
      const first = Object.keys(access).find((k) => access[k]);
      if (first) switchTab(first);
    }
  }
  function showConsole() {
    showState('console');
    $('#userWho').textContent = (S.user && S.user.email) || '';
    $('#userAvatar').textContent = ((S.user && S.user.email) || 'U').charAt(0).toUpperCase();
    $('#userAvatar').className = 'avatar role-' + S.role;
    $('#userRoleBadge').textContent = Q.ROLE_LABEL[S.role] || '사용자';
    $('#userRoleBadge').className = 'badge ' + (S.isAdmin ? 'accent' : (S.role === 'subadmin' ? 'accent' : ''));
    applyTabVisibility();
    const access = tabAccess();
    const startTab = access[S.tab] ? S.tab : (Object.keys(access).find((k) => access[k]) || 'quizzes');
    switchTab(startTab);
  }

  function switchTab(name) {
    const access = tabAccess();
    if (!access[name]) return;
    S.tab = name;
    $$('#adminTabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    $$('.tab-panel').forEach((p) => { p.hidden = p.id !== 'tab-' + name; });
    if (name !== 'remote') stopRemoteListener();
    if (name === 'quizzes') { $('#quizEditorView').hidden = true; $('#quizListView').hidden = false; renderQuizList(); }
    else if (name === 'remote') renderRemote();
    else if (name === 'permissions') renderPermissions();
    else if (name === 'users') renderUsers();
    else if (name === 'ip') renderIp();
    else if (name === 'logs') renderLogs();
    else if (name === 'templates') renderTemplates();
  }

  /* ═══════════════════════════════════════════════════════════════════════
     템플릿 매니페스트
     ═══════════════════════════════════════════════════════════════════════ */
  async function ensureManifest() {
    if (S.manifest) return S.manifest;
    const res = await fetch(TPL_BASE + 'manifest.json', { cache: 'no-store' });
    if (!res.ok) throw new Error('templates/manifest.json 을 불러오지 못했어요');
    S.manifest = await res.json();
    return S.manifest;
  }
  async function loadTemplate(id) {
    if (S.templates[id]) return S.templates[id];
    await ensureManifest();
    const entry = (S.manifest.templates || []).find((t) => t.id === id);
    if (!entry) throw new Error('알 수 없는 템플릿: ' + id);
    const res = await fetch(TPL_BASE + entry.manifest, { cache: 'no-store' });
    if (!res.ok) throw new Error('템플릿 매니페스트를 불러오지 못했어요: ' + entry.manifest);
    const tpl = await res.json();
    tpl._entry = entry;
    S.templates[id] = tpl;
    return tpl;
  }
  function templateName(id) {
    const t = S.manifest && (S.manifest.templates || []).find((x) => x.id === id);
    return t ? t.name : id;
  }
  function templateThumb(id) {
    const t = S.manifest && (S.manifest.templates || []).find((x) => x.id === id);
    return t ? TPL_BASE + t.thumbnail : '';
  }
  function templateDefaultFont(id) {
    const t = S.manifest && (S.manifest.templates || []).find((x) => x.id === id);
    return (t && t.defaultFont) || Q.DEFAULT_FONT_ID || 'pretendard';
  }

  /* ═══════════════════════════════════════════════════════════════════════
     퀴즈 목록
     ═══════════════════════════════════════════════════════════════════════ */
  function isOwn(q) { return q && q.ownerUid === S.user.uid; }
  function canCreateQuiz() { return S.isAdmin || S.perms.createQuiz === true; }
  /* 새 퀴즈를 '만들어 저장'하려면 createQuiz(메타 생성)와 편집 권한(quizContent 쓰기: editOwnQuiz/editAnyQuiz)이 모두 필요하다.
     createQuiz 만 있고 편집 권한이 없으면 quizContent 쓰기가 규칙(qc_editor)에서 거부되므로 편집기를 열지 않는다. */
  function canAuthorQuiz() {
    return S.isAdmin || (S.perms.createQuiz === true && (S.perms.editOwnQuiz === true || S.perms.editAnyQuiz === true));
  }
  /* ── 공유받은 퀴즈 권한 도우미 (관리자 전용 공유) ─────────────────────── */
  function shareOf(q) {
    if (!q) return null;
    if (q._share) return q._share;
    return (S.shareMap && S.shareMap[q.id]) ? S.shareMap[q.id] : null;
  }
  function shareActive(sh) {
    return !!(sh && sh.deleted === false && (sh.view === true || sh.edit === true || sh.delete === true));
  }
  function canViewShared(q) { return !!(q && q._shared === true && shareActive(shareOf(q))); }
  function canEditShared(q) { const sh = shareOf(q); return !!(q && q._shared === true && shareActive(sh) && sh.edit === true); }
  function canDeleteShared(q) { const sh = shareOf(q); return !!(q && q._shared === true && shareActive(sh) && sh.delete === true); }
  function activeShareCount(quizId) {
    const m = S.sharesByQuiz && S.sharesByQuiz[quizId];
    if (!m) return 0;
    return Object.values(m).filter((s) => s && s.deleted !== true && (s.view === true || s.edit === true || s.delete === true)).length;
  }

  function canEditQuiz(q) {
    if (S.isAdmin) return true;
    if (!q || q.deleted === true) return false;
    if (q._shared === true) return canEditShared(q);
    return S.perms.editAnyQuiz === true || (isOwn(q) && S.perms.editOwnQuiz === true);
  }
  function canDeleteQuiz(q) {
    if (S.isAdmin) return true;
    if (q && q._shared === true) return canDeleteShared(q);
    return S.perms.deleteAnyQuiz === true || (isOwn(q) && S.perms.deleteOwnQuiz === true);
  }

  async function fetchQuizzes() {
    let list = [];
    S.sharedList = [];
    S.shareMap = {};
    if (S.isAdmin) {
      // 전체 목록(/quizzes) 읽기는 관리자 전용이다.
      const snap = await Q.fb.db.ref('quizzes').once('value');
      const val = snap.val() || {};
      list = Object.entries(val).map(([id, q]) => Object.assign({ id }, q));
    } else {
      // 비관리자는 admin 소유 퀴즈가 섞인 /quizzes 전체 목록을 읽을 수 없다 → 자기 소유 인덱스만 조회.
      const idx = (await Q.fb.db.ref('userQuizzes/' + S.user.uid).once('value')).val() || {};
      const ids = Object.keys(idx);
      list = (await Promise.all(ids.map(async (id) => {
        try {
          const v = (await Q.fb.db.ref('quizzes/' + id).once('value')).val();
          return v ? Object.assign({ id }, v) : null;
        } catch (_) { return null; }
      }))).filter(Boolean);
      // 공유받은 퀴즈: 자기 인덱스(userSharedQuizzes/{uid}) + 자기 공유 레코드 + 개별 quiz 메타만 읽는다.
      try {
        const sIdx = (await Q.fb.db.ref('userSharedQuizzes/' + S.user.uid).once('value')).val() || {};
        const sIds = Object.keys(sIdx).filter((id) => sIdx[id] && sIdx[id].deleted !== true);
        const rows = await Promise.all(sIds.map(async (id) => {
          try {
            const sh = (await Q.fb.db.ref('quizShares/' + id + '/' + S.user.uid).once('value')).val();
            if (!shareActive(sh)) return null;
            const q = (await Q.fb.db.ref('quizzes/' + id).once('value')).val();
            if (!q) return null;
            S.shareMap[id] = sh;
            return Object.assign({ id }, q, { _shared: true, _share: sh });
          } catch (_) { return null; }
        }));
        S.sharedList = rows.filter(Boolean);
      } catch (_) { S.sharedList = []; }
    }
    if (S.isAdmin) {
      try {
        const us = (await Q.fb.db.ref('users').once('value')).val() || {};
        S.usersMap = us;
      } catch (_) {}
      try {
        const rl = (await Q.fb.db.ref('roles').once('value')).val() || {};
        S.rolesMap = rl;
      } catch (_) {}
      try {
        const sh = (await Q.fb.db.ref('quizShares').once('value')).val() || {};
        S.sharesByQuiz = sh;
      } catch (_) { S.sharesByQuiz = {}; }
    }
    S.quizAll = list;
    S.hasAllRead = S.isAdmin;
    if (S.isAdmin) S.quizScope = 'all';
  }

  function ownerLabel(q) {
    if (isOwn(q)) return '나';
    const u = S.usersMap[q.ownerUid];
    if (u && u.email) return u.email;
    return 'UID ' + String(q.ownerUid || '').slice(0, 8) + '…';
  }

  async function renderQuizList() {
    const view = $('#quizListView');
    if (!view) return;
    try { await ensureManifest(); } catch (_) {}
    try { await fetchQuizzes(); } catch (e) {
      S.quizAll = [];
      Q.toast('퀴즈 목록을 불러오지 못했어요: ' + (e.message || ''), 'err');
    }
    const uid = S.user.uid;
    const scopeSwitch = $('#quizScopeSwitch');
    const showScope = !S.isAdmin && S.hasAllRead;
    scopeSwitch.hidden = !showScope;
    $$('.seg-btn', scopeSwitch).forEach((b) => b.classList.toggle('active', b.dataset.scope === S.quizScope));
    $('#newQuizBtn').hidden = !canAuthorQuiz();
    $('#quizListTitle').textContent = S.isAdmin ? '퀴즈 관리 (전체)' : '퀴즈 관리';
    $('#quizListSub').textContent = S.isAdmin
      ? '모든 퀴즈를 편집·게시·휴지통 이동·복구할 수 있어요. 삭제는 모두 soft delete 로 보관돼요.'
      : (canCreateQuiz() && !canAuthorQuiz()
        ? '내 퀴즈를 관리할 수 있어요. 새 퀴즈를 만들려면 [내 퀴즈 편집] 권한도 함께 필요해요.'
        : '내 퀴즈를 관리할 수 있어요. 삭제는 모두 soft delete(휴지통)로 보관돼요.');

    let list = S.quizAll.slice();
    if (S.quizScope === 'mine' || !S.isAdmin) {
      if (!S.hasAllRead || S.quizScope === 'mine') list = list.filter((q) => q.ownerUid === uid);
    }
    list = list.filter((q) => q.deleted !== true || canDeleteQuiz(q) || S.isAdmin);
    list.sort((a, b) => {
      if ((a.deleted === true) !== (b.deleted === true)) return a.deleted === true ? 1 : -1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

    const host = $('#quizList');
    $('#quizEmpty').hidden = list.length > 0;
    host.innerHTML = list.map((q) => {
      const deleted = q.deleted === true;
      const edit = canEditQuiz(q) || (deleted && S.isAdmin);
      const del = !deleted && canDeleteQuiz(q);
      const restore = deleted && canDeleteQuiz(q);
      const dup = canAuthorQuiz() && !deleted && (S.isAdmin || isOwn(q) || S.perms.editAnyQuiz === true);
      const share = q.published === true && !deleted;
      const thumb = templateThumb(q.templateId);
      const badges = [];
      badges.push('<span class="badge accent">' + Q.esc(templateName(q.templateId)) + '</span>');
      badges.push(q.published === true ? '<span class="badge ok">게시됨</span>' : '<span class="badge">임시 저장</span>');
      if (q.hasPassword === true) badges.push('<span class="badge warn">🔒 비밀번호</span>');
      if (deleted) badges.push('<span class="badge danger">🗑️ 휴지통 (soft delete)</span>');
      if (S.isAdmin && !isOwn(q)) badges.push('<span class="badge">소유자 · ' + Q.esc(ownerLabel(q)) + '</span>');
      if (S.isAdmin) { const n = activeShareCount(q.id); if (n > 0) badges.push('<span class="badge accent">👥 공유 ' + n + '명</span>'); }
      const font = Q.fontPreset(q.fontFamily);
      return '<article class="quiz-card card' + (deleted ? ' deleted' : '') + '" data-quiz-id="' + Q.esc(q.id) + '">' +
        (thumb ? '<img class="quiz-thumb" src="' + Q.esc(thumb) + '" alt="' + Q.esc(templateName(q.templateId)) + ' 배경" loading="lazy" />' : '') +
        '<div class="quiz-card-top"><h3>' + Q.esc(q.title || '(제목 없음)') + '</h3></div>' +
        '<div class="badges">' + badges.join('') + '</div>' +
        '<div class="meta"><span>🖌 ' + Q.esc(font.name.split(' (')[0]) + '</span><span>📄 슬라이드 ' + (Number(q.slideCount) || 0) + '장</span><span>🕒 ' + Q.fmtTs(q.updatedAt) + '</span></div>' +
        '<div class="actions">' +
        (edit ? '<button class="btn btn-sm' + (deleted ? '' : ' btn-primary') + '" data-act="edit" type="button">' + (deleted ? '보기' : '편집') + '</button>' : '') +
        (dup ? '<button class="btn btn-sm" data-act="duplicate" type="button">복제</button>' : '') +
        (del ? '<button class="btn btn-sm btn-danger" data-act="delete" type="button">휴지통으로</button>' : '') +
        (restore ? '<button class="btn btn-sm btn-ok" data-act="restore" type="button">복구</button>' : '') +
        (share ? '<button class="btn btn-sm" data-act="share" type="button">🔗 링크</button><button class="btn btn-sm" data-act="qr" type="button">📱 QR</button>' : '') +
        (S.isAdmin && !deleted ? '<button class="btn btn-sm" data-act="shareusers" type="button">👥 공유</button>' : '') +
        '</div></article>';
    }).join('');
    renderSharedQuizList();
  }

  /* 비관리자: 관리자가 공유해 준 퀴즈 섹션 (공유받은 퀴즈) */
  function renderSharedQuizList() {
    const section = $('#sharedQuizSection');
    const host = $('#sharedQuizList');
    if (!section || !host) return;
    if (S.isAdmin) { section.hidden = true; host.innerHTML = ''; return; }
    let list = (S.sharedList || []).slice();
    list = list.filter((q) => q.deleted !== true || canDeleteShared(q));
    list.sort((a, b) => {
      if ((a.deleted === true) !== (b.deleted === true)) return a.deleted === true ? 1 : -1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
    section.hidden = list.length === 0;
    host.innerHTML = list.map((q) => {
      const deleted = q.deleted === true;
      const sh = shareOf(q) || {};
      const canEdit = !deleted && canEditShared(q);
      const canDel = canDeleteShared(q);
      const thumb = templateThumb(q.templateId);
      const badges = [];
      badges.push('<span class="badge accent">👥 공유받음</span>');
      badges.push('<span class="badge accent">' + Q.esc(templateName(q.templateId)) + '</span>');
      badges.push(q.published === true ? '<span class="badge ok">게시됨</span>' : '<span class="badge">임시 저장</span>');
      if (q.hasPassword === true) badges.push('<span class="badge warn">🔒 비밀번호</span>');
      if (deleted) badges.push('<span class="badge danger">🗑️ 휴지통 (soft delete)</span>');
      if (sh.view === true) badges.push('<span class="badge">👁 보기</span>');
      if (sh.edit === true) badges.push('<span class="badge ok">✏️ 편집</span>');
      if (sh.delete === true) badges.push('<span class="badge danger">🗑 삭제</span>');
      if (sh.edit !== true) badges.push('<span class="badge warn">읽기 전용</span>');
      const font = Q.fontPreset(q.fontFamily);
      return '<article class="quiz-card card' + (deleted ? ' deleted' : '') + '" data-quiz-id="' + Q.esc(q.id) + '" data-shared="1">' +
        (thumb ? '<img class="quiz-thumb" src="' + Q.esc(thumb) + '" alt="' + Q.esc(templateName(q.templateId)) + ' 배경" loading="lazy" />' : '') +
        '<div class="quiz-card-top"><h3>' + Q.esc(q.title || '(제목 없음)') + '</h3></div>' +
        '<div class="badges">' + badges.join('') + '</div>' +
        '<div class="meta"><span>🖌 ' + Q.esc(font.name.split(' (')[0]) + '</span><span>📄 슬라이드 ' + (Number(q.slideCount) || 0) + '장</span><span>🕒 ' + Q.fmtTs(q.updatedAt) + '</span></div>' +
        '<div class="actions">' +
        (!deleted ? '<button class="btn btn-sm' + (canEdit ? ' btn-primary' : '') + '" data-act="edit" type="button">' + (canEdit ? '편집' : '보기') + '</button>' : '') +
        (!deleted && canDel ? '<button class="btn btn-sm btn-danger" data-act="delete" type="button">휴지통으로</button>' : '') +
        (deleted && canDel ? '<button class="btn btn-sm btn-ok" data-act="restore" type="button">복구</button>' : '') +
        '</div></article>';
    }).join('');
  }

  function findQuiz(id) { return S.quizAll.find((q) => q.id === id); }

  async function softDeleteQuiz(q) {
    if (!confirm('「' + (q.title || '') + '」 퀴즈를 휴지통으로 보낼까요?\n\nsoft delete 라서 삭제 표시만 남고, 관리자는 언제든 복구할 수 있어요.')) return;
    try {
      const ts = Q.serverTs();
      const rec = metaForWrite(Object.assign({}, q, { deleted: true, deletedAt: ts, deletedBy: S.user.uid }), ts);
      await Q.fb.db.ref('quizzes/' + q.id).set(rec);
      await Q.logAudit('quiz.delete', { actorRole: S.role, quizId: q.id, detail: (q.title || '').slice(0, 120) });
      Q.toast('휴지통으로 이동했어요 (soft delete · 복구 가능)');
      await renderQuizList();
    } catch (e) { toastErr('휴지통 이동 실패', e); }
  }
  async function restoreQuiz(q) {
    if (!confirm('「' + (q.title || '') + '」 퀴즈를 복구할까요?')) return;
    try {
      const ts = Q.serverTs();
      const rec = metaForWrite(Object.assign({}, q, { deleted: false }), ts);
      await Q.fb.db.ref('quizzes/' + q.id).set(rec);
      await Q.logAudit('quiz.restore', { actorRole: S.role, quizId: q.id, detail: (q.title || '').slice(0, 120) });
      Q.toast('복구했어요');
      await renderQuizList();
    } catch (e) { toastErr('복구 실패', e); }
  }
  async function togglePublishFromList(q) {
    try {
      const ts = Q.serverTs();
      const target = !(q.published === true);
      const rec = metaForWrite(Object.assign({}, q, { published: target }), ts);
      await Q.fb.db.ref('quizzes/' + q.id).set(rec);
      await Q.logAudit(target ? 'quiz.publish' : 'quiz.unpublish', { actorRole: S.role, quizId: q.id, detail: (q.title || '').slice(0, 120) });
      Q.toast(target ? '게시했어요' : '게시를 내렸어요');
      await renderQuizList();
    } catch (e) { toastErr('게시 상태 변경 실패', e); }
  }
  async function copyShareLink(q) {
    const link = playLink(q.id);
    try { await navigator.clipboard.writeText(link); Q.toast('공유 링크를 복사했어요'); }
    catch (_) { window.prompt('공유 링크를 복사하세요:', link); }
  }
  function showQrModal(q) {
    const link = playLink(q.id);
    const svg = Q.qrSvg(link);
    Q.openModal(
      '<div class="modal-head"><h2>📱 송출 QR 코드</h2><button class="btn btn-sm btn-ghost" data-close-modal type="button">닫기</button></div>' +
      '<p class="small muted">「' + Q.esc(q.title || '') + '」 — 휴대폰 카메라로 스캔하면 바로 열려요.</p>' +
      '<div style="width:min(300px,80vw);margin:6px auto;background:#fff;padding:10px;border-radius:16px;">' + (svg || '<p class="small">QR 라이브러리를 불러오지 못했어요.</p>') + '</div>' +
      '<div class="small mono wrap-text" style="text-align:center;">' + Q.esc(link) + '</div>' +
      '<div class="modal-foot"><a class="btn btn-sm" href="' + Q.esc(link) + '" target="_blank" rel="noopener">새 탭에서 열기</a><button class="btn btn-sm btn-primary" id="qrCopyBtn" type="button">링크 복사</button></div>'
    );
    const btn = document.getElementById('qrCopyBtn');
    if (btn) btn.addEventListener('click', async () => { try { await navigator.clipboard.writeText(link); Q.toast('복사했어요'); } catch (_) { window.prompt('복사하세요:', link); } });
  }

  /* ═══════════════════════════════════════════════════════════════════════
     관리자 전용 퀴즈 공유 모달 (보기 · 편집 · 삭제 + 공유 해제/재활성화)
     ═══════════════════════════════════════════════════════════════════════ */
  function shareUserInfo(uid) {
    const m = shareModal || {};
    const u = (m.users && m.users[uid]) || (m.extraUsers && m.extraUsers[uid]) || (S.usersMap && S.usersMap[uid]) || {};
    const role = Q.roleOf(m.roles ? m.roles[uid] : (S.rolesMap && S.rolesMap[uid]));
    return {
      uid,
      email: u.email || '',
      name: u.name || '',
      role,
      roleLabel: Q.ROLE_LABEL[role] || role,
      status: u.deleted === true ? 'deleted' : (u.status || ''),
    };
  }
  function shareStatusBadge(u) {
    if (u.status === 'deleted') return '<span class="badge danger">휴지통</span>';
    if (u.status === 'approved') return '<span class="badge ok">승인됨</span>';
    if (u.status === 'pending') return '<span class="badge warn">대기</span>';
    if (u.status === 'rejected') return '<span class="badge danger">거부됨</span>';
    return '';
  }

  async function openShareModal(quizId, quizMeta) {
    if (!S.isAdmin) { Q.toast('공유는 관리자만 사용할 수 있어요', 'err'); return; }
    const quiz = quizMeta || findQuiz(quizId) || { id: quizId, title: quizId };
    let users = {}, roles = {}, shares = {};
    try {
      const [uSnap, rSnap, sSnap] = await Promise.all([
        Q.fb.db.ref('users').once('value'),
        Q.fb.db.ref('roles').once('value'),
        Q.fb.db.ref('quizShares/' + quizId).once('value'),
      ]);
      users = uSnap.val() || {}; roles = rSnap.val() || {}; shares = sSnap.val() || {};
    } catch (e) { toastErr('공유 정보를 불러오지 못했어요', e); return; }
    S.usersMap = users; S.rolesMap = roles;
    shareModal = { quizId, quizTitle: quiz.title || '(제목 없음)', users, roles, shares, target: null, query: '', extraUsers: {}, searchResults: [], seq: 0, error: '', draftPerms: null };
    Q.openModal(
      '<div class="modal-head"><h2>👥 퀴즈 공유 <span class="badge accent">관리자 전용</span></h2><button class="btn btn-sm btn-ghost" id="shareCloseBtn" type="button">닫기</button></div>' +
      '<p class="small muted">「<strong>' + Q.esc(shareModal.quizTitle) + '</strong>」 — 공유는 <strong>관리자만</strong> 만들 수 있어요. 대상을 <strong>이메일 또는 UID</strong>로 검색해 <strong>보기 · 편집 · 삭제</strong> 권한을 부여하세요. 공유 해제는 soft delete(deleted:true)로 기록되고, 같은 대상을 다시 공유하면 같은 기록이 재활성화돼요.</p>' +
      '<div class="share-grid">' +
        '<div class="share-col">' +
          '<h3 class="sec-title">대상 사용자 검색</h3>' +
          '<label class="field"><span>이메일 또는 UID</span><input type="text" id="shareSearch" class="input input-sm" placeholder="예) user@quiz.test 또는 uid-user" autocomplete="off" /></label>' +
          '<div id="shareSearchResults" class="share-result-list"></div>' +
          '<div id="shareTargetPanel" class="share-target" hidden></div>' +
        '</div>' +
        '<div class="share-col">' +
          '<h3 class="sec-title">현재 공유 중 <span class="badge" id="shareActiveCount">0명</span></h3>' +
          '<div id="shareCurrentList" class="share-current-list"></div>' +
        '</div>' +
      '</div>',
      { wide: true, onDismiss: () => { shareModal = null; renderQuizList(); } }
    );
    const closeShare = () => { Q.closeModal(); shareModal = null; renderQuizList(); };
    $('#shareCloseBtn').addEventListener('click', closeShare);
    const search = $('#shareSearch');
    search.addEventListener('input', () => { if (shareModal) { shareModal.query = search.value; scheduleShareSearch(); } });
    search.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || !shareModal) return;
      e.preventDefault();
      const m = shareModal; const seq = ++m.seq; const q = m.query;
      doShareSearch(q).then((res) => { if (shareModal === m && m.seq === seq) { m.searchResults = res; renderShareSearchResults(); } });
    });
    renderShareSearchResults();
    renderShareCurrentList();
    setTimeout(() => { try { search.focus(); } catch (_) {} }, 30);
  }

  async function doShareSearch(query) {
    if (!shareModal) return [];
    const q = String(query || '').trim();
    if (!q) return [];
    const ql = q.toLowerCase();
    const out = [];
    const seen = {};
    Object.entries(shareModal.users || {}).forEach(([uid, u]) => {
      if (!u || typeof u !== 'object') return;
      const email = String(u.email || '');
      if (email.toLowerCase().indexOf(ql) >= 0 || uid.toLowerCase().indexOf(ql) >= 0) { out.push(Object.assign({ uid }, u)); seen[uid] = true; }
    });
    // 정확한 UID 직접 입력 지원: /users 맵에 없어도 users/{uid} 를 관리자가 한 번 조회한다.
    if (/^[A-Za-z0-9_-]{1,64}$/.test(q) && !seen[q] && !(shareModal.users && shareModal.users[q])) {
      try {
        const v = (await Q.fb.db.ref('users/' + q).once('value')).val();
        if (v && typeof v === 'object') { shareModal.extraUsers[q] = Object.assign({ email: '' }, v); out.push(Object.assign({ uid: q }, v)); }
      } catch (_) {}
    }
    out.sort((a, b) => {
      const ae = String(a.email || '').toLowerCase() === ql || a.uid === q;
      const be = String(b.email || '').toLowerCase() === ql || b.uid === q;
      if (ae !== be) return ae ? -1 : 1;
      return String(a.email || '').localeCompare(String(b.email || ''));
    });
    return out;
  }

  function scheduleShareSearch() {
    const m = shareModal;
    if (!m) return;
    const seq = ++m.seq;
    const q = m.query;
    setTimeout(async () => {
      if (shareModal !== m || m.seq !== seq) return;
      const res = await doShareSearch(q);
      if (shareModal !== m || m.seq !== seq) return;
      m.searchResults = res;
      renderShareSearchResults();
    }, 60);
  }

  function renderShareSearchResults() {
    if (!shareModal) return;
    const host = $('#shareSearchResults');
    if (!host) return;
    const q = String(shareModal.query || '').trim();
    const res = shareModal.searchResults || [];
    if (!q) { host.innerHTML = '<div class="share-empty">이메일 또는 UID를 입력하면 일치하는 사용자가 여기에 표시돼요.</div>'; return; }
    if (!res.length) { host.innerHTML = '<div class="share-empty">일치하는 사용자가 없어요. 이메일 일부 또는 정확한 UID를 입력해 보세요.</div>'; return; }
    host.innerHTML = res.map((u) => {
      const uid = u.uid;
      const info = shareUserInfo(uid);
      const sh = shareModal.shares[uid];
      const stateBadge = sh ? (sh.deleted === true ? '<span class="badge">해제됨</span>' : '<span class="badge ok">공유 중</span>') : '';
      const sel = shareModal.target === uid ? ' selected' : '';
      return '<button class="share-result' + sel + '" type="button" data-share-uid="' + Q.esc(uid) + '">' +
        '<span class="who"><span class="email">' + Q.esc(info.email || '(이메일 없음)') + '</span>' +
        '<span class="uid">UID ' + Q.esc(uid) + (info.name ? ' · ' + Q.esc(info.name) : '') + '</span></span>' +
        '<span class="badge ' + (info.role === 'admin' ? 'accent' : info.role === 'subadmin' ? 'warn' : '') + '">' + Q.esc(info.roleLabel) + '</span>' +
        shareStatusBadge(info) + stateBadge +
        '</button>';
    }).join('');
    $$('#shareSearchResults [data-share-uid]').forEach((b) => b.addEventListener('click', () => selectShareTarget(b.dataset.shareUid)));
  }

  function selectShareTarget(uid) {
    if (!shareModal) return;
    shareModal.target = uid;
    shareModal.draftUid = null;
    shareModal.draftPerms = null;
    shareModal.error = '';
    renderShareSearchResults();
    renderShareTargetPanel();
  }

  function bindSharePermInputs(container, perms, onChange) {
    $$('input[data-share-perm]', container).forEach((inp) => {
      inp.addEventListener('change', () => {
        const key = inp.dataset.sharePerm;
        const on = inp.checked;
        if (key === 'view') {
          if (!on) { perms.view = true; perms.edit = false; perms.delete = false; }
          else perms.view = true;
        } else {
          perms[key] = on;
          if (on) perms.view = true;
        }
        onChange();
      });
    });
  }

  function renderShareTargetPanel() {
    if (!shareModal) return;
    const panel = $('#shareTargetPanel');
    if (!panel) return;
    const uid = shareModal.target;
    if (!uid) { panel.hidden = true; panel.innerHTML = ''; return; }
    const info = shareUserInfo(uid);
    const old = shareModal.shares[uid] || null;
    let perms;
    if (shareModal.draftPerms && shareModal.draftUid === uid) {
      perms = shareModal.draftPerms;
    } else {
      perms = old ? { view: old.view === true, edit: old.edit === true, delete: old.delete === true } : { view: true, edit: false, delete: false };
      if (perms.edit || perms.delete) perms.view = true;
      shareModal.draftUid = uid;
      shareModal.draftPerms = perms;
    }
    const applyLabel = old ? (old.deleted === true ? '공유 다시 활성화' : '권한 저장') : '공유하기';
    panel.hidden = false;
    panel.innerHTML =
      '<div class="who"><strong>' + Q.esc(info.email || '(이메일 없음)') + '</strong> · ' + Q.esc(info.name || '—') + '<br>' +
        '<span class="uid">UID ' + Q.esc(uid) + '</span> <span class="badge ' + (info.role === 'admin' ? 'accent' : info.role === 'subadmin' ? 'warn' : '') + '">' + Q.esc(info.roleLabel) + '</span> ' + shareStatusBadge(info) +
        (old && old.deleted === true ? ' <span class="badge">이전 공유 해제됨</span>' : '') + '</div>' +
      '<div class="share-perm-row" id="sharePermRow">' +
        Q.SHARE_PERMS.map((p) => '<label class="' + ((p.key === 'view' && (perms.edit || perms.delete)) ? 'locked' : '') + '" id="sharePermLabel_' + p.key + '">' +
          '<input type="checkbox" data-share-perm="' + p.key + '"' + (perms[p.key] ? ' checked' : '') + (p.key === 'view' && (perms.edit || perms.delete) ? ' disabled' : '') + ' /> ' + Q.esc(p.label) + '</label>').join('') +
      '</div>' +
      '<div class="share-error" id="shareError"></div>' +
      '<div class="row-wrap"><button class="btn btn-sm btn-primary" id="shareApplyBtn" type="button">' + applyLabel + '</button>' +
      (old && old.deleted !== true ? '<button class="btn btn-sm btn-danger" id="shareTargetRevokeBtn" type="button">공유 해제</button>' : '') +
      '<span class="small muted">보기는 기본 — 편집·삭제를 켜면 보기가 자동으로 포함돼요.</span></div>';
    bindSharePermInputs(panel, shareModal.draftPerms, () => { renderShareTargetPanel(); });
    $('#shareApplyBtn').addEventListener('click', applyShareFromTarget);
    const rb = $('#shareTargetRevokeBtn');
    if (rb) rb.addEventListener('click', () => revokeShare(uid));
  }

  function renderShareCurrentList() {
    if (!shareModal) return;
    const host = $('#shareCurrentList');
    if (!host) return;
    const entries = Object.entries(shareModal.shares || {})
      .map(([uid, sh]) => Object.assign({ uid }, sh))
      .filter((s) => s && typeof s === 'object');
    const active = entries.filter((s) => s.deleted !== true);
    const revoked = entries.filter((s) => s.deleted === true);
    const countEl = $('#shareActiveCount');
    if (countEl) countEl.textContent = active.length + '명';
    const rowHtml = (s, mode) => {
      const info = shareUserInfo(s.uid);
      const perms = { view: s.view === true, edit: s.edit === true, delete: s.delete === true };
      const viewLocked = perms.edit || perms.delete;
      const permHtml = Q.SHARE_PERMS.map((p) => {
        const disabled = mode === 'revoked' ? ' disabled' : (p.key === 'view' && viewLocked ? ' disabled' : '');
        return '<label class="check-row" style="font-size:12px;">' +
          '<input type="checkbox" data-current-uid="' + Q.esc(s.uid) + '" data-current-perm="' + p.key + '"' + (perms[p.key] ? ' checked' : '') + disabled + ' /> ' + Q.esc(p.label) + '</label>';
      }).join('');
      if (mode === 'revoked') {
        return '<div class="share-row revoked" data-share-row="' + Q.esc(s.uid) + '">' +
          '<div class="top"><span class="email">' + Q.esc(info.email || '(이메일 없음)') + '</span>' +
          '<span class="badge">해제됨 (soft delete)</span><span class="grow"></span>' +
          '<button class="btn btn-xs" data-share-react="' + Q.esc(s.uid) + '" type="button">다시 공유</button></div>' +
          '<div class="uid">UID ' + Q.esc(s.uid) + ' · ' + Q.esc(info.roleLabel) + '</div>' +
          '<div class="share-perm-row">' + permHtml + '</div>' +
          '</div>';
      }
      return '<div class="share-row" data-share-row="' + Q.esc(s.uid) + '">' +
        '<div class="top"><span class="email">' + Q.esc(info.email || '(이메일 없음)') + '</span>' +
        '<span class="badge ' + (info.role === 'admin' ? 'accent' : info.role === 'subadmin' ? 'warn' : '') + '">' + Q.esc(info.roleLabel) + '</span>' +
        shareStatusBadge(info) + '<span class="grow"></span>' +
        '<button class="btn btn-xs btn-danger" data-share-revoke="' + Q.esc(s.uid) + '" type="button">공유 해제</button></div>' +
        '<div class="uid">UID ' + Q.esc(s.uid) + ' · ' + Q.esc(info.name || '—') + '</div>' +
        '<div class="share-perm-row">' + permHtml + '</div>' +
        '</div>';
    };
    let html = '';
    if (!active.length) html += '<div class="share-empty">아직 공유 중인 사용자가 없어요. 왼쪽에서 이메일 또는 UID로 검색해 공유해 보세요.</div>';
    else html += active.map((s) => rowHtml(s, 'active')).join('');
    if (revoked.length) {
      html += '<h3 class="sec-title" style="margin-top:10px;font-size:13px;">해제된 공유 (soft delete 보관) <span class="badge">' + revoked.length + '</span></h3>';
      html += revoked.map((s) => rowHtml(s, 'revoked')).join('');
    }
    host.innerHTML = html;
    $$('#shareCurrentList [data-share-revoke]').forEach((b) => b.addEventListener('click', () => revokeShare(b.dataset.shareRevoke)));
    $$('#shareCurrentList [data-share-react]').forEach((b) => b.addEventListener('click', () => reactivateShare(b.dataset.shareReact)));
    $$('#shareCurrentList input[data-current-perm]').forEach((inp) => {
      if (inp.disabled) return;
      inp.addEventListener('change', () => onCurrentPermChange(inp.dataset.currentUid, inp.dataset.currentPerm, inp.checked));
    });
  }

  async function refreshShareModalState(quizId) {
    if (!shareModal) return;
    try { shareModal.shares = (await Q.fb.db.ref('quizShares/' + quizId).once('value')).val() || {}; } catch (_) {}
    S.sharesByQuiz[quizId] = shareModal.shares;
    shareModal.draftUid = null;
    shareModal.draftPerms = null;
    renderShareSearchResults();
    renderShareCurrentList();
    if (shareModal.target) renderShareTargetPanel();
  }

  async function applyShare(uid, perms, opts) {
    if (!S.isAdmin || !shareModal) return false;
    const quizId = shareModal.quizId;
    const old = shareModal.shares[uid] || null;
    const isNew = !old;
    const ts = Q.serverTs();
    const rec = {
      targetUid: uid,
      view: perms.view === true,
      edit: perms.edit === true,
      delete: perms.delete === true,
      deleted: false,
      createdAt: (old && typeof old.createdAt === 'number' && old.createdAt > 0) ? old.createdAt : ts,
      updatedAt: ts,
      createdBy: (old && typeof old.createdBy === 'string' && old.createdBy) ? old.createdBy : S.user.uid,
      updatedBy: S.user.uid,
    };
    if (old && typeof old.deletedAt === 'number' && old.deletedAt > 0) rec.deletedAt = old.deletedAt;
    if (old && typeof old.deletedBy === 'string' && old.deletedBy) rec.deletedBy = old.deletedBy;
    const idx = { quizId, granted: true, deleted: false, updatedAt: ts, updatedBy: S.user.uid };
    const updates = {};
    updates['quizShares/' + quizId + '/' + uid] = rec;
    updates['userSharedQuizzes/' + uid + '/' + quizId] = idx;
    try {
      await Q.fb.db.ref().update(updates);
    } catch (e) {
      toastErr('공유 저장 실패', e);
      const err = $('#shareError'); if (err) err.textContent = '공유 저장에 실패했어요';
      return false;
    }
    const info = shareUserInfo(uid);
    const permText = ['view', 'edit', 'delete'].filter((k) => perms[k] === true).map((k) => ({ view: '보기', edit: '편집', delete: '삭제' }[k])).join('·') || '권한 없음';
    await Q.logAudit(isNew ? 'quiz.share' : 'quiz.share_update', {
      actorRole: 'admin', quizId, targetUid: uid, targetEmail: info.email || '',
      detail: (isNew ? '공유 부여: ' : (old && old.deleted === true ? '공유 재활성화: ' : '공유 권한 변경: ')) + permText,
    });
    await refreshShareModalState(quizId);
    Q.toast(isNew ? '공유했어요' : (old && old.deleted === true ? '공유를 다시 활성화했어요' : '공유 권한을 저장했어요'), 'ok');
    return true;
  }

  async function applyShareFromTarget() {
    if (!shareModal || !shareModal.target) return;
    const d = shareModal.draftPerms || { view: true, edit: false, delete: false };
    if (!d.view && !d.edit && !d.delete) {
      const err = $('#shareError'); if (err) err.textContent = '최소 [보기] 권한을 선택하세요. 공유를 해제하려면 [공유 해제]를 눌러 주세요.';
      return;
    }
    const btn = $('#shareApplyBtn'); if (btn) btn.disabled = true;
    await applyShare(shareModal.target, d, {});
    if (btn) btn.disabled = false;
  }

  async function revokeShare(uid) {
    if (!S.isAdmin || !shareModal) return;
    const quizId = shareModal.quizId;
    const old = shareModal.shares[uid];
    if (!old || old.deleted === true) { Q.toast('이미 해제된 공유예요'); return; }
    const info = shareUserInfo(uid);
    if (!confirm('「' + (info.email || uid) + '」 님의 공유를 해제할까요?\n\nsoft delete(deleted:true)로 보관되고, 같은 사용자에게 다시 공유하면 같은 기록이 재활성화돼요.')) return;
    const ts = Q.serverTs();
    const rec = {
      targetUid: uid,
      view: old.view === true,
      edit: old.edit === true,
      delete: old.delete === true,
      deleted: true,
      createdAt: old.createdAt,
      updatedAt: ts,
      createdBy: old.createdBy || S.user.uid,
      updatedBy: S.user.uid,
      deletedAt: ts,
      deletedBy: S.user.uid,
    };
    const idx = { quizId, granted: true, deleted: true, updatedAt: ts, updatedBy: S.user.uid };
    const updates = {};
    updates['quizShares/' + quizId + '/' + uid] = rec;
    updates['userSharedQuizzes/' + uid + '/' + quizId] = idx;
    try {
      await Q.fb.db.ref().update(updates);
    } catch (e) { toastErr('공유 해제 실패', e); return; }
    await Q.logAudit('quiz.share_revoke', {
      actorRole: 'admin', quizId, targetUid: uid, targetEmail: info.email || '',
      detail: '공유 해제 (soft delete)',
    });
    await refreshShareModalState(quizId);
    Q.toast('공유를 해제했어요 (soft delete · 다시 공유 가능)');
  }

  async function reactivateShare(uid) {
    if (!S.isAdmin || !shareModal) return;
    const old = shareModal.shares[uid];
    if (!old) return;
    let perms = { view: old.view === true, edit: old.edit === true, delete: old.delete === true };
    if (!perms.view && !perms.edit && !perms.delete) perms = { view: true, edit: false, delete: false };
    if (perms.edit || perms.delete) perms.view = true;
    await applyShare(uid, perms, {});
  }

  function onCurrentPermChange(uid, key, on) {
    if (!shareModal) return;
    const sh = shareModal.shares[uid];
    if (!sh) return;
    const perms = { view: sh.view === true, edit: sh.edit === true, delete: sh.delete === true };
    if (key === 'view') {
      if (!on) { Q.toast('최소 [보기] 권한이 필요해요. 공유를 없애려면 [공유 해제]를 누르세요.', 'err'); renderShareCurrentList(); return; }
      perms.view = true;
    } else {
      perms[key] = on;
      if (on) perms.view = true;
      else if (!perms.edit && !perms.delete) perms.view = true;
    }
    applyShare(uid, perms, {});
  }

  async function duplicateQuiz(q) {
    if (!canAuthorQuiz()) { Q.toast('복제에는 [퀴즈 만들기]와 [내 퀴즈 편집] 권한이 모두 필요해요', 'err'); return; }
    try {
      // 내용 읽기: 비밀번호 퀴즈는 관리자만(부모 읽기), 아니면 비밀번호를 알아야 함
      let content = null;
      if (!q.hasPassword) {
        content = (await Q.fb.db.ref('quizContent/' + q.id + '/public').once('value')).val();
      } else if (S.isAdmin) {
        const all = (await Q.fb.db.ref('quizContent/' + q.id).once('value')).val() || {};
        const key = Object.keys(all).find((k) => /^[a-f0-9]{64}$/.test(k));
        content = key ? all[key] : null;
      } else { Q.toast('비밀번호가 걸린 퀴즈는 복제할 수 없어요', 'err'); return; }
      const srcSlides = content && content.slides ? Object.values(content.slides) : [];
      const active = srcSlides.filter((s) => s && s.deleted !== true).sort((a, b) => (a.order || 0) - (b.order || 0));
      const newId = makeId();
      const ts = Q.serverTs();
      const slidesObj = {};
      active.forEach((s, i) => {
        slidesObj[String(i)] = {
          kind: s.kind, order: i, category: s.category || '', prompt: s.prompt || '', answer: s.answer || '',
          hint: s.hint || '', source: s.source || '', body: s.body || '', deleted: false,
        };
      });
      if (!Object.keys(slidesObj).length) {
        slidesObj['0'] = { kind: 'cover', order: 0, category: '', prompt: '', answer: '', hint: '', source: '', body: '', deleted: false };
      }
      const meta = metaForWrite({
        title: ((q.title || '제목 없음') + ' (복사)').slice(0, 80), subtitle: q.subtitle || '', brand: q.brand || '',
        templateId: q.templateId, fontFamily: q.fontFamily || Q.DEFAULT_FONT_ID || 'pretendard', ownerUid: S.user.uid,
        published: false, hasPassword: false, passwordSalt: '', passwordUpdatedAt: 0,
        ipMode: (S.isAdmin || S.perms.manageIpRules) ? (q.ipMode || 'global') : 'global',
        slideCount: active.length, settings: q.settings || { timerSeconds: 0, revealMode: 'toggle', showProgress: true, randomize: false },
        createdAt: ts, deleted: false,
      }, ts);
      await Q.fb.db.ref('quizzes/' + newId).set(meta);
      await Q.fb.db.ref('userQuizzes/' + S.user.uid + '/' + newId).set(true);
      await Q.fb.db.ref('quizContent/' + newId + '/public').set({ slides: slidesObj, updatedAt: ts, updatedBy: S.user.uid });
      await Q.logAudit('quiz.create', { actorRole: S.role, quizId: newId, detail: '복제: ' + (q.title || '') });
      Q.toast('복제했어요 (임시 저장 상태)');
      await renderQuizList();
    } catch (e) { toastErr('복제 실패', e); }
  }

  function toastErr(prefix, e) {
    console.error(prefix, e);
    const msg = (e && (e.message || e.code)) ? String(e.message || e.code).slice(0, 120) : '';
    Q.toast(prefix + (msg ? ' · ' + msg : ''), 'err');
  }

  /* ═══════════════════════════════════════════════════════════════════════
     편집기
     ═══════════════════════════════════════════════════════════════════════ */
  function makeId() {
    const rnd = Math.floor(Math.random() * 46656).toString(36).padStart(3, '0');
    return 'q' + Date.now().toString(36) + rnd;
  }
  const clampInt = (v, lo, hi) => { let n = Math.round(Number(v) || 0); if (n < lo) n = lo; if (n > hi) n = hi; return n; };

  function metaForWrite(q, ts) {
    const st = q.settings || {};
    const rec = {
      title: String(q.title || '').trim().slice(0, 80),
      subtitle: String(q.subtitle || '').slice(0, 120),
      brand: String(q.brand || '').slice(0, 40),
      templateId: String(q.templateId || 'relay-quiz'),
      fontFamily: String(q.fontFamily || Q.DEFAULT_FONT_ID || 'pretendard'),
      ownerUid: String(q.ownerUid || S.user.uid),
      published: q.published === true,
      hasPassword: q.hasPassword === true,
      passwordSalt: q.hasPassword === true ? String(q.passwordSalt || '') : '',
      passwordUpdatedAt: q.hasPassword === true
        ? ((typeof q.passwordUpdatedAt === 'number' && q.passwordUpdatedAt > 0) ? q.passwordUpdatedAt
          : ((typeof ts === 'number' && ts > 0) ? ts : Date.now()))
        : 0,
      ipMode: ['global', 'allow', 'block'].indexOf(q.ipMode) >= 0 ? q.ipMode : 'global',
      slideCount: clampInt(q.slideCount, 0, 500),
      settings: {
        timerSeconds: clampInt(st.timerSeconds, 0, 3600),
        revealMode: st.revealMode === 'none' ? 'none' : 'toggle',
        showProgress: st.showProgress !== false,
        randomize: st.randomize === true,
      },
      createdAt: (typeof q.createdAt === 'number' && q.createdAt > 0) ? q.createdAt : ts,
      updatedAt: ts,
      deleted: q.deleted === true,
    };
    if (q.deleted === true) {
      rec.deletedAt = (typeof q.deletedAt === 'number' && q.deletedAt > 0) ? q.deletedAt : ts;
      rec.deletedBy = q.deletedBy || S.user.uid;
    } else if (typeof q.deletedAt === 'number' && q.deletedAt > 0 && q.deletedBy) {
      rec.deletedAt = q.deletedAt; rec.deletedBy = q.deletedBy;
    }
    return rec;
  }

  function blankSlideObj(over) {
    return Object.assign({ kind: 'prompt', order: 0, category: '', prompt: '', answer: '', hint: '', source: '', body: '', deleted: false }, over || {});
  }

  function newEditor(templateId, presetKey) {
    const tplId = templateId || 'relay-quiz';
    const preset = (presetKey && window.QuizPresets && window.QuizPresets[presetKey]) ? window.QuizPresets[presetKey]() : null;
    const base = preset ? preset : {
      templateId: tplId, fontFamily: templateDefaultFont(tplId), title: '', subtitle: '', brand: '',
      settings: { timerSeconds: 0, revealMode: tplId === 'charades' ? 'none' : 'toggle', showProgress: true, randomize: false, ipMode: 'global' },
      slides: [blankSlideObj({ kind: 'cover', order: 0 }), blankSlideObj({ kind: 'prompt', order: 1, prompt: '첫 번째 문제를 적어 보세요', answer: '' }), blankSlideObj({ kind: 'end', order: 2 })],
    };
    const meta = {
      title: base.title || '', subtitle: base.subtitle || '', brand: base.brand || '',
      templateId: base.templateId || tplId, fontFamily: base.fontFamily || templateDefaultFont(tplId),
      ownerUid: S.user.uid, published: false, hasPassword: false, passwordSalt: '', passwordUpdatedAt: 0,
      ipMode: base.settings && base.settings.ipMode ? base.settings.ipMode : 'global',
      slideCount: base.slides.length,
      settings: Object.assign({ timerSeconds: 0, revealMode: 'toggle', showProgress: true, randomize: false }, base.settings || {}),
      createdAt: null, updatedAt: null, deleted: false,
    };
    const allSlides = base.slides.map((s, i) => Object.assign(blankSlideObj(s), { id: String(i), order: i, _persisted: false, _local: true }));
    return {
      isNew: true, id: makeId(), meta, allSlides,
      contentKey: 'public', previousContentKey: null, previousHasPassword: false,
      previewIdx: 0, reveal: false, template: null, dirty: true,
    };
  }

  function slideFromDb(id, s) {
    const base = blankSlideObj({
      kind: s.kind || 'prompt', order: Number(s.order) || 0, category: s.category || '', prompt: s.prompt || '',
      answer: s.answer || '', hint: s.hint || '', source: s.source || '', body: s.body || '',
      deleted: s.deleted === true, id: String(id),
    });
    if (base.deleted) { base.deletedAt = s.deletedAt; base.deletedBy = s.deletedBy; }
    base._persisted = true; base._local = false; base._persistedDeleted = base.deleted === true;
    return base;
  }

  async function editExisting(quiz) {
    let content = null;
    let contentKey = 'public';
    let tpl;
    try { tpl = await loadTemplate(quiz.templateId); } catch (e) { toastErr('템플릿 로드 실패', e); return; }
    try {
      if (quiz.hasPassword !== true) {
        contentKey = 'public';
        content = (await Q.fb.db.ref('quizContent/' + quiz.id + '/public').once('value')).val();
      } else if (S.isAdmin) {
        const all = (await Q.fb.db.ref('quizContent/' + quiz.id).once('value')).val() || {};
        contentKey = Object.keys(all).find((k) => /^[a-f0-9]{64}$/.test(k)) || '';
        content = contentKey ? all[contentKey] : null;
      } else {
        // 비밀번호를 알아야 내용을 읽을 수 있음 (해시 경로)
        const pw = await askPassword('비밀번호 보호된 퀴즈예요', '이 퀴즈의 내용을 불러오려면 기존 비밀번호를 입력해 주세요.');
        if (pw === null) return;
        const h = await Q.contentKey(quiz.passwordSalt, pw);
        const snap = await Q.fb.db.ref('quizContent/' + quiz.id + '/' + h).once('value');
        if (!snap.exists()) { Q.toast('비밀번호가 맞지 않아요', 'err'); return; }
        contentKey = h;
        content = snap.val();
      }
    } catch (e) {
      toastErr('내용을 불러오지 못했어요', e);
      return;
    }
    const allSlides = [];
    if (content && content.slides) {
      Object.entries(content.slides).forEach(([sid, s]) => { if (s && typeof s === 'object') allSlides.push(slideFromDb(sid, s)); });
    }
    allSlides.sort((a, b) => (a.order - b.order) || (Number(a.id) - Number(b.id)));
    const isShared = quiz._shared === true;
    const sh = isShared ? (quiz._share || shareOf(quiz) || null) : null;
    const readOnly = isShared && !(sh && sh.edit === true);
    E = {
      isNew: false, id: quiz.id, meta: JSON.parse(JSON.stringify(quiz)),
      original: JSON.parse(JSON.stringify(quiz)),
      allSlides, contentKey: contentKey || 'public',
      previousContentKey: contentKey || 'public', previousHasPassword: quiz.hasPassword === true,
      previewIdx: 0, reveal: false, template: tpl, dirty: false,
      readOnly, shared: isShared, share: sh,
    };
    showEditor();
  }

  function askPassword(title, desc) {
    return new Promise((resolve) => {
      const m = Q.openModal(
        '<div class="modal-head"><h2>🔒 ' + Q.esc(title) + '</h2></div>' +
        '<p class="small muted">' + Q.esc(desc) + '</p>' +
        '<label class="field"><span>비밀번호</span><input type="password" id="askPwInput" autocomplete="off" /></label>' +
        '<div class="modal-foot"><button class="btn btn-sm btn-ghost" id="askPwCancel" type="button">취소</button><button class="btn btn-sm btn-primary" id="askPwOk" type="button">확인</button></div>',
        { dismissible: false }
      );
      let done = false;
      const finish = (v) => { if (done) return; done = true; Q.closeModal(); resolve(v); };
      $('#askPwCancel', m).addEventListener('click', () => finish(null));
      $('#askPwOk', m).addEventListener('click', () => finish($('#askPwInput', m).value));
      $('#askPwInput', m).addEventListener('keydown', (e) => { if (e.key === 'Enter') finish($('#askPwInput', m).value); });
      setTimeout(() => { const i = $('#askPwInput', m); if (i) i.focus(); }, 30);
    });
  }

  function activeSlides() {
    if (!E) return [];
    return E.allSlides.filter((s) => s.deleted !== true).sort((a, b) => (a.order - b.order) || (Number(a.id) - Number(b.id)));
  }
  function deletedSlidesCount() { return E ? E.allSlides.filter((s) => s.deleted === true).length : 0; }
  function promptStats() {
    const act = activeSlides();
    const total = act.filter((s) => s.kind === 'prompt').length;
    return { act, total };
  }
  function ctxForSlide(slide, activeIndex) {
    const { act, total } = promptStats();
    let ord = 0, idx = 0, seen = 0;
    for (let i = 0; i < act.length; i++) {
      if (act[i].kind === 'prompt') { if (i <= activeIndex) { idx = seen + 1; ord = seen; } seen++; }
    }
    return {
      data: { title: E.meta.title, subtitle: E.meta.subtitle, brand: E.meta.brand, fontFamily: E.meta.fontFamily },
      slide: Object.assign({}, slide, { _ordinal: ord }),
      index: idx, total: total, page: activeIndex + 1,
      reveal: E.reveal && slide.kind === 'prompt',
      fontPreset: Q.fontPreset(E.meta.fontFamily),
      _ordinal: ord, _idx: idx, _total: total,
    };
  }

  function showEditor() {
    $('#quizListView').hidden = true;
    $('#quizEditorView').hidden = false;
    const ro = E.readOnly === true;
    const sharedEdit = E.shared === true && !!(E.share && E.share.edit === true);
    const pwAllowed = S.isAdmin || S.perms.setQuizPassword === true;
    const ipAllowed = S.isAdmin || S.perms.manageIpRules === true;
    // 폼 채우기
    $('#edTitle').value = E.meta.title || '';
    $('#edSubtitle').value = E.meta.subtitle || '';
    $('#edBrand').value = E.meta.brand || '';
    const tplSel = $('#edTemplate');
    tplSel.innerHTML = ((S.manifest && S.manifest.templates) || []).map((t) => '<option value="' + Q.esc(t.id) + '">' + Q.esc(t.name) + '</option>').join('');
    tplSel.value = E.meta.templateId;
    const fontSel = $('#edFont');
    fontSel.innerHTML = Q.FONT_PRESETS.map((f) => '<option value="' + Q.esc(f.id) + '">' + Q.esc(f.name) + '</option>').join('');
    fontSel.value = E.meta.fontFamily;
    $('#edTimer').value = clampInt(E.meta.settings.timerSeconds, 0, 3600);
    $('#edRevealMode').value = E.meta.settings.revealMode === 'none' ? 'none' : 'toggle';
    $('#edShowProgress').checked = E.meta.settings.showProgress !== false;
    $('#edRandomize').checked = E.meta.settings.randomize === true;
    const ipSel = $('#edIpMode');
    ipSel.value = ['global', 'allow', 'block'].indexOf(E.meta.ipMode) >= 0 ? E.meta.ipMode : 'global';
    ipSel.disabled = !ipAllowed || ro;
    $('#edIpModeHint').textContent = ro ? '읽기 전용 모드예요 (공유 보기 권한).'
      : (ipAllowed ? '퀴즈별 IP 목록은 [IP 접근 제어] 탭에서 관리해요.' : 'IP 규칙 변경에는 [manageIpRules] 권한이 필요해요 (현재 읽기 전용).');
    // 비밀번호
    $('#edPwEnabled').checked = E.meta.hasPassword === true;
    $('#edPwEnabled').disabled = !pwAllowed || ro;
    $('#edPwInput').value = '';
    $('#edPwNotice').hidden = pwAllowed || ro;
    $('#edPwBadge').textContent = E.meta.hasPassword === true ? '켜짐 · 해시 경로 저장' : '꺼짐';
    $('#edPwBadge').className = 'badge ' + (E.meta.hasPassword === true ? 'ok' : '');
    $('#edPwInputLabel').textContent = E.meta.hasPassword === true ? '비밀번호 변경 (비우면 그대로 유지)' : '새 비밀번호 (4자 이상)';
    $('#edPwInput').disabled = !pwAllowed || !$('#edPwEnabled').checked || ro;
    $('#edPwFields').style.opacity = ($('#edPwEnabled').checked && pwAllowed && !ro) ? '1' : '.55';
    // 읽기 전용(공유 보기 전용) — 입력·편집 컨트롤 전체 잠금
    ['#edTitle', '#edSubtitle', '#edBrand', '#edTemplate', '#edFont', '#edTimer', '#edRevealMode', '#edShowProgress', '#edRandomize'].forEach((sel) => { const el = $(sel); if (el) el.disabled = ro; });
    $('#edAddKind').disabled = ro;
    $('#edAddSlideBtn').disabled = ro;
    $('#edReadOnlyBadge').hidden = !ro;
    $('#edOrderHint').hidden = ro;
    updateReorderModeUi(ro);
    // 내보내기 (관리자 전용)
    $('#edExportAdmin').hidden = !S.isAdmin;
    $('#edExportLocked').hidden = S.isAdmin;
    // 상단 버튼
    $('#editorBackBtn').hidden = false;
    $('#editorSaveBtn').hidden = ro;
    $('#editorSaveBtn').disabled = ro;
    $('#editorSaveBtn').textContent = E.isNew ? '저장' : '저장';
    const shareAdminBtn = $('#editorShareAdminBtn');
    if (shareAdminBtn) shareAdminBtn.hidden = !S.isAdmin || E.isNew === true || ro;
    const pubBtn = $('#editorPublishBtn');
    pubBtn.hidden = ro || !(S.isAdmin || sharedEdit || canAuthorQuiz() || (E.meta && (S.perms.editOwnQuiz || S.perms.editAnyQuiz)));
    pubBtn.textContent = E.meta.published === true ? '게시 내리기' : '게시하기';
    pubBtn.className = 'btn btn-sm ' + (E.meta.published === true ? '' : 'btn-primary');
    $('#edPresetCard').hidden = !E.isNew || ro;
    $('#edFontHint').textContent = Q.fontPreset(E.meta.fontFamily).note || '';
    if (ro) {
      $('#edSaveNotice').textContent = '👁 읽기 전용 (공유 보기 View 권한) — 편집·저장·삭제·순서 변경은 할 수 없어요.';
      $('#edSaveNotice').hidden = false;
    } else {
      $('#edSaveNotice').hidden = true;
    }
    updateShareUi();
    renderSlideList();
    renderPreview();
  }

  function updateShareUi() {
    const published = E && !E.isNew && E.meta.published === true;
    const shareBtn = $('#edShareBtn'), qrBtn = $('#edQrBtn'), notice = $('#edShareNotice');
    if (!shareBtn) return;
    shareBtn.hidden = !published; qrBtn.hidden = !published;
    notice.hidden = !published;
    if (published) {
      const link = playLink(E.id);
      notice.innerHTML = '🔗 송출 링크: <a href="' + Q.esc(link) + '" target="_blank" rel="noopener">' + Q.esc(link) + '</a>';
    }
  }

  function updateReorderModeUi(ro) {
    const sel = $('#edReorderMode');
    const hint = $('#edReorderModeHint');
    if (!sel) return;
    const mode = reorderMode();
    sel.value = mode;
    sel.disabled = ro === true;
    if (hint) hint.textContent = ro ? '읽기 전용(공유 보기)에서는 순서 바꾸기가 잠겨 있어요.' : Q.reorderModeInfo(mode).desc;
  }

  function renderSlideList() {
    const host = $('#edSlideList');
    const ro = !E || E.readOnly === true;
    const mode = reorderMode();
    const dragOn = !ro && reorderDragOn();
    const btnOn = !ro && reorderButtonsOn();
    host.classList.toggle('readonly', ro);
    host.dataset.reorderMode = ro ? 'readonly' : mode;
    host.classList.toggle('reorder-no-buttons', !ro && !btnOn);
    host.classList.toggle('reorder-no-drag', !ro && !dragOn);
    const act = activeSlides();
    const { total } = promptStats();
    $('#edSlideCount').textContent = act.length + '장' + (deletedSlidesCount() ? ' · 휴지통 ' + deletedSlidesCount() + '장 보관' : '');
    let promptNo = 0;
    host.innerHTML = act.map((s, i) => {
      let kindBadge = '';
      let title = '';
      let sub = '';
      if (s.kind === 'prompt') { promptNo++; kindBadge = '<span class="badge accent">제시어 ' + promptNo + '</span>'; title = (s.category ? '[' + s.category + '] ' : '') + (s.prompt || '(제시어 없음)'); sub = s.answer ? '정답: ' + s.answer : (s.hint ? '힌트: ' + s.hint : ''); }
      else if (s.kind === 'info') { kindBadge = '<span class="badge">안내</span>'; title = s.prompt || '(제목 없음)'; sub = (s.body || '').split('\n')[0] || ''; }
      else if (s.kind === 'rules') { kindBadge = '<span class="badge">규칙</span>'; title = s.prompt || '게임 규칙'; sub = (s.body || '').split('\n')[0] || ''; }
      else if (s.kind === 'cover') { kindBadge = '<span class="badge ok">표지</span>'; title = '표지 — ' + (E.meta.title || '(제목 없음)'); sub = E.meta.subtitle || ''; }
      else if (s.kind === 'end') { kindBadge = '<span class="badge ok">엔딩</span>'; title = s.prompt ? '엔딩 — ' + s.prompt.replace(/\n/g, ' ') : '엔딩'; sub = E.meta.title || ''; }
      const handleHtml = dragOn ? '<span class="drag-handle" aria-hidden="true" title="드래그해서 순서 바꾸기">⋮⋮</span>' : '';
      return '<div class="slide-row' + (i === E.previewIdx ? ' selected' : '') + '" data-sid="' + Q.esc(s.id) + '" draggable="' + (dragOn ? 'true' : 'false') + '">' +
        '<span class="idx">' + (i + 1) + '</span>' +
        '<button class="grip" data-act="select" type="button">' +
        handleHtml + kindBadge +
        '<span class="info"><span class="t">' + Q.esc(title) + '</span>' + (sub ? '<span class="s">' + Q.esc(sub) + '</span>' : '') + '</span></button>' +
        '<span class="ops">' +
        (btnOn ? '<button class="btn btn-ghost" data-act="up" type="button" title="위로" ' + (i === 0 ? 'disabled' : '') + '>↑</button>' +
          '<button class="btn btn-ghost" data-act="down" type="button" title="아래로" ' + (i === act.length - 1 ? 'disabled' : '') + '>↓</button>' : '') +
        '<button class="btn btn-ghost" data-act="edit" type="button" title="수정" ' + (ro ? 'disabled' : '') + '>✏️</button>' +
        '<button class="btn btn-ghost" data-act="delete" type="button" title="휴지통으로 (soft delete)" ' + (ro ? 'disabled' : '') + '>🗑</button>' +
        '</span></div>';
    }).join('');
    $('#edSlideCount').dataset.total = String(total || 0);
  }

  function selectSlide(idx) {
    const act = activeSlides();
    if (!act.length) { E.previewIdx = 0; renderPreview(); return; }
    E.previewIdx = Math.max(0, Math.min(act.length - 1, idx));
    E.reveal = false;
    renderSlideList();
    renderPreview();
  }

  function renderPreview() {
    const stage = $('#previewStage');
    if (!E || !E.template) { stage.innerHTML = '<div class="stage-empty">템플릿을 불러오는 중…</div>'; return; }
    const act = activeSlides();
    $('#edSlideCount').textContent = act.length + '장' + (deletedSlidesCount() ? ' · 휴지통 ' + deletedSlidesCount() + '장 보관' : '');
    if (!act.length) {
      stage.innerHTML = '<div class="stage-empty">슬라이드를 추가해 보세요</div>';
      $('#edPreviewPos').textContent = '0 / 0';
      $('#edPreviewLayout').textContent = '빈 덱';
      $('#edRevealBtn').hidden = true;
      return;
    }
    if (E.previewIdx >= act.length) E.previewIdx = act.length - 1;
    const slide = act[E.previewIdx];
    const ctx = ctxForSlide(slide, E.previewIdx);
    const layoutId = OV.render(stage, E.template, TPL_BASE, ctx);
    $('#edPreviewPos').textContent = (E.previewIdx + 1) + ' / ' + act.length + (slide.kind === 'prompt' && ctx._idx ? ' · 문제 ' + ctx._idx + ' / ' + ctx._total : '');
    $('#edPreviewLayout').textContent = templateName(E.meta.templateId) + ' · ' + (layoutId || '');
    const showReveal = slide.kind === 'prompt' && E.meta.settings.revealMode !== 'none' && String(slide.answer || '').trim() !== '';
    const rb = $('#edRevealBtn');
    rb.hidden = !showReveal;
    rb.textContent = E.reveal ? '🙈 정답 숨기기' : '👁 정답 공개';
    rb.className = 'btn btn-sm ' + (E.reveal ? 'btn-ghost' : '');
  }

  async function applyTemplateChange(tplId) {
    try {
      E.template = await loadTemplate(tplId);
      E.meta.templateId = tplId;
      if (E.isNew) {
        // 새 퀴즈면 템플릿 기본 폰트로 맞춰줌
        E.meta.fontFamily = templateDefaultFont(tplId);
        $('#edFont').value = E.meta.fontFamily;
        $('#edFontHint').textContent = Q.fontPreset(E.meta.fontFamily).note || '';
        if (tplId === 'charades') { $('#edRevealMode').value = 'none'; E.meta.settings.revealMode = 'none'; }
        else { $('#edRevealMode').value = 'toggle'; E.meta.settings.revealMode = 'toggle'; }
      }
      E.dirty = true;
      renderPreview();
    } catch (e) { toastErr('템플릿을 불러오지 못했어요', e); }
  }

  function bindEditorInputs() {
    const bindText = (id, key, maxLen) => {
      $(id).addEventListener('input', (e) => {
        if (!E) return;
        E.meta[key] = String(e.target.value || '').slice(0, maxLen);
        E.dirty = true;
        renderPreview();
      });
    };
    bindText('#edTitle', 'title', 80);
    bindText('#edSubtitle', 'subtitle', 120);
    bindText('#edBrand', 'brand', 40);
    $('#edTemplate').addEventListener('change', (e) => applyTemplateChange(e.target.value));
    $('#edFont').addEventListener('change', (e) => {
      if (!E) return;
      E.meta.fontFamily = e.target.value;
      $('#edFontHint').textContent = Q.fontPreset(E.meta.fontFamily).note || '';
      E.dirty = true; renderPreview();
    });
    $('#edTimer').addEventListener('input', (e) => { if (E) { E.meta.settings.timerSeconds = clampInt(e.target.value, 0, 3600); E.dirty = true; } });
    $('#edRevealMode').addEventListener('change', (e) => { if (E) { E.meta.settings.revealMode = e.target.value === 'none' ? 'none' : 'toggle'; E.dirty = true; renderPreview(); } });
    $('#edShowProgress').addEventListener('change', (e) => { if (E) { E.meta.settings.showProgress = e.target.checked; E.dirty = true; } });
    $('#edRandomize').addEventListener('change', (e) => { if (E) { E.meta.settings.randomize = e.target.checked; E.dirty = true; } });
    $('#edIpMode').addEventListener('change', (e) => { if (E) { E.meta.ipMode = e.target.value; E.dirty = true; } });
    $('#edPwEnabled').addEventListener('change', (e) => {
      const on = e.target.checked;
      $('#edPwInput').disabled = !on || !(S.isAdmin || S.perms.setQuizPassword === true);
      $('#edPwFields').style.opacity = on ? '1' : '.55';
      if (on && E && E.meta.hasPassword !== true) {
        $('#edPwBadge').textContent = '켜짐 (저장 시 적용)';
        $('#edPwBadge').className = 'badge ok';
      } else if (E) {
        $('#edPwBadge').textContent = E.meta.hasPassword === true ? '켜짐 · 해시 경로 저장' : '꺼짐';
        $('#edPwBadge').className = 'badge ' + (E.meta.hasPassword === true && on ? 'ok' : '');
      }
    });
    $('#edAddSlideBtn').addEventListener('click', () => addSlide($('#edAddKind').value));
    $('#edSlideList').addEventListener('click', onSlideListClick);
    $('#edReorderMode').addEventListener('change', async (e) => {
      const mode = Q.normalizeReorderMode(e.target.value);
      await persistReorderMode(mode);
      if (E) {
        updateReorderModeUi(E.readOnly === true);
        renderSlideList();
      }
      Q.toast('순서 바꾸기 방식: ' + Q.reorderModeInfo(mode).label);
    });
    bindSlideReorderDrag();
    const shareAdminBtn = $('#editorShareAdminBtn');
    if (shareAdminBtn) shareAdminBtn.addEventListener('click', () => { if (S.isAdmin && E) openShareModal(E.id, E.meta); });
    $('#editorBackBtn').addEventListener('click', async () => {
      if (E && E.dirty && !confirm('저장하지 않은 변경사항이 있어요. 목록으로 돌아갈까요?')) return;
      E = null;
      $('#quizEditorView').hidden = true;
      $('#quizListView').hidden = false;
      await renderQuizList();
    });
    $('#edPrevBtn').addEventListener('click', () => selectSlide(E.previewIdx - 1));
    $('#edNextBtn').addEventListener('click', () => selectSlide(E.previewIdx + 1));
    $('#edRevealBtn').addEventListener('click', () => { if (!E) return; E.reveal = !E.reveal; renderPreview(); });
    $('#edShareBtn').addEventListener('click', async () => {
      if (!E) return;
      const link = playLink(E.id);
      try { await navigator.clipboard.writeText(link); Q.toast('공유 링크를 복사했어요'); } catch (_) { window.prompt('복사하세요:', link); }
    });
    $('#edQrBtn').addEventListener('click', () => { if (E) showQrModal({ id: E.id, title: E.meta.title }); });
    $('#editorSaveBtn').addEventListener('click', () => saveQuiz({}));
    $('#editorPublishBtn').addEventListener('click', async () => {
      if (!E) return;
      await saveQuiz({ publishTo: !(E.meta.published === true) });
    });
    $('#edPresetRelay').addEventListener('click', () => loadPresetIntoEditor('relay-quiz'));
    $('#edPresetCharades').addEventListener('click', () => loadPresetIntoEditor('charades'));
    $('#edPresetCharadesEasy').addEventListener('click', () => loadPresetIntoEditor('charades-easy'));
    $('#edExportJson').addEventListener('click', exportJson);
    $('#edExportPdf').addEventListener('click', exportPrint);
    $('#edExportPptx').addEventListener('click', exportPptx);
  }

  /* 슬라이드 순서 조절 — 데스크톱 HTML5 드래그 앤 드롭 + 모바일/터치(⋮⋮ 핸들) 드래그.
     ↑/↓ 버튼은 renderSlideList/onSlideListClick 에서 처리한다. 읽기 전용에서는 모두 비활성. */
  function bindSlideReorderDrag() {
    const slideHost = $('#edSlideList');
    if (!slideHost) return;
    const dragAllowed = () => !!(E && E.readOnly !== true && reorderDragOn());
    slideHost.addEventListener('dragstart', (e) => {
      if (!dragAllowed()) { try { e.preventDefault(); } catch (_) {} return; }
      const row = e.target.closest && e.target.closest('.slide-row');
      if (!row) return;
      slideDragSid = row.dataset.sid;
      row.classList.add('dragging');
      try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', slideDragSid); } catch (_) {}
    });
    slideHost.addEventListener('dragover', (e) => {
      if (!dragAllowed() || !slideDragSid) return;
      const row = e.target.closest && e.target.closest('.slide-row');
      if (!row) return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = 'move'; } catch (_) {}
      $$('.slide-row.drop-target', slideHost).forEach((r) => { if (r !== row) r.classList.remove('drop-target'); });
      if (row.dataset.sid !== slideDragSid) row.classList.add('drop-target');
    });
    slideHost.addEventListener('drop', (e) => {
      if (!dragAllowed()) return;
      const row = e.target.closest && e.target.closest('.slide-row');
      let fromSid = slideDragSid;
      try { if (!fromSid && e.dataTransfer) fromSid = e.dataTransfer.getData('text/plain'); } catch (_) {}
      clearSlideDragMarks();
      slideDragSid = null;
      if (!row || !fromSid) return;
      e.preventDefault();
      const act = activeSlides();
      const fromIdx = act.findIndex((s) => s.id === fromSid);
      const toIdx = act.findIndex((s) => s.id === row.dataset.sid);
      if (fromIdx >= 0 && toIdx >= 0) reorderActive(fromIdx, toIdx);
    });
    slideHost.addEventListener('dragend', () => { slideDragSid = null; clearSlideDragMarks(); });
    // 모바일/터치: ⋮⋮ 핸들에서만 드래그 시작해 목록 스크롤과 충돌하지 않는다.
    slideHost.addEventListener('touchstart', (e) => {
      if (!dragAllowed()) return;
      const handle = e.target.closest && e.target.closest('.drag-handle');
      if (!handle || e.touches.length !== 1) return;
      const row = handle.closest('.slide-row');
      if (!row) return;
      slideTouchDrag = { sid: row.dataset.sid, y: e.touches[0].clientY, active: false };
    }, { passive: true });
    slideHost.addEventListener('touchmove', (e) => {
      if (!slideTouchDrag || !dragAllowed() || e.touches.length !== 1) return;
      const t = e.touches[0];
      if (!slideTouchDrag.active && Math.abs(t.clientY - slideTouchDrag.y) > 8) {
        slideTouchDrag.active = true;
        slideHost.querySelectorAll('.slide-row').forEach((r) => { if (r.dataset.sid === slideTouchDrag.sid) r.classList.add('dragging'); });
      }
      if (!slideTouchDrag.active) return;
      if (e.cancelable) e.preventDefault();
      const el = document.elementFromPoint(t.clientX, t.clientY);
      const row = el && el.closest ? el.closest('.slide-row') : null;
      $$('.slide-row.drop-target', slideHost).forEach((r) => { if (r !== row) r.classList.remove('drop-target'); });
      if (row && row.dataset.sid !== slideTouchDrag.sid) row.classList.add('drop-target');
    }, { passive: false });
    const endTouchDrag = (e) => {
      if (!slideTouchDrag) return;
      const td = slideTouchDrag;
      slideTouchDrag = null;
      if (!td.active) return;
      const t = (e && e.changedTouches && e.changedTouches[0]) || null;
      const el = t ? document.elementFromPoint(t.clientX, t.clientY) : null;
      const row = el && el.closest ? el.closest('.slide-row') : null;
      const targetSid = row ? row.dataset.sid : null;
      clearSlideDragMarks();
      if (!dragAllowed() || !targetSid) return;
      const act = activeSlides();
      const fromIdx = act.findIndex((s) => s.id === td.sid);
      const toIdx = act.findIndex((s) => s.id === targetSid);
      if (fromIdx >= 0 && toIdx >= 0) reorderActive(fromIdx, toIdx);
    };
    slideHost.addEventListener('touchend', endTouchDrag);
    slideHost.addEventListener('touchcancel', () => { slideTouchDrag = null; clearSlideDragMarks(); });
  }

  async function loadPresetIntoEditor(key) {
    if (!E || !E.isNew) return;
    if (E.allSlides.some((s) => !s._local && s.deleted !== true) || E.dirty && E.allSlides.some((s) => String(s.prompt || '').trim() && !E.isNew)) {}
    if (!confirm('샘플 덱을 불러오면 지금 편집 중인 슬라이드가 샘플로 바뀌어요. 계속할까요?')) return;
    try {
      const p = window.QuizPresets[key]();
      E.meta.title = p.title; E.meta.subtitle = p.subtitle; E.meta.brand = p.brand;
      E.meta.templateId = p.templateId; E.meta.fontFamily = p.fontFamily;
      E.meta.settings = Object.assign({}, E.meta.settings, p.settings);
      delete E.meta.settings.ipMode;
      E.allSlides = p.slides.map((s, i) => Object.assign(blankSlideObj(s), { id: String(i), order: i, _persisted: false, _local: true }));
      E.previewIdx = 0; E.reveal = false; E.dirty = true;
      E.template = await loadTemplate(E.meta.templateId);
      showEditor();
      Q.toast('샘플 덱을 불러왔어요. 저장을 눌러 DB에 기록하세요');
    } catch (e) { toastErr('샘플을 불러오지 못했어요', e); }
  }

  function nextSlideId() {
    let max = -1;
    E.allSlides.forEach((s) => { const n = Number(s.id); if (Number.isInteger(n) && n > max) max = n; });
    return String(Math.min(999, max + 1));
  }
  function addSlide(kind) {
    if (!E || E.readOnly === true) return;
    kind = ['prompt', 'info', 'rules', 'cover', 'end'].indexOf(kind) >= 0 ? kind : 'prompt';
    const act = activeSlides();
    const sid = nextSlideId();
    const newSlide = blankSlideObj({ kind, order: act.length, id: sid, _local: true });
    if (kind === 'info') { newSlide.prompt = '안내'; newSlide.body = '안내 문구를 적어 주세요'; }
    if (kind === 'rules') { newSlide.prompt = '게임 규칙'; newSlide.body = '첫 번째 규칙\n두 번째 규칙\n세 번째 규칙'; }
    if (kind === 'end') { newSlide.prompt = '수고\n했어요'; }
    E.allSlides.push(newSlide);
    normalizeOrders();
    E.dirty = true;
    const newActive = activeSlides();
    E.previewIdx = newActive.findIndex((s) => s.id === sid);
    E.reveal = false;
    renderSlideList();
    renderPreview();
    editSlide(sid);
  }

  function onSlideListClick(e) {
    const btn = e.target.closest('[data-act]');
    const row = e.target.closest('.slide-row');
    if (!row) return;
    const sid = row.dataset.sid;
    if (!btn || !btn.dataset.act) { selectSlide(activeSlides().findIndex((s) => s.id === sid)); return; }
    const act = activeSlides();
    const idx = act.findIndex((s) => s.id === sid);
    const actType = btn.dataset.act;
    if (actType === 'select') { selectSlide(idx); return; }
    if (E.readOnly === true) return;
    if (actType === 'up' && idx > 0) { if (!reorderButtonsOn()) return; swapOrder(idx, idx - 1); return; }
    if (actType === 'down' && idx < act.length - 1) { if (!reorderButtonsOn()) return; swapOrder(idx, idx + 1); return; }
    if (actType === 'edit') { editSlide(sid); return; }
    if (actType === 'delete') { softDeleteSlide(sid); return; }
  }
  /* 활성 슬라이드 순서를 0..k-1 로, 삭제된 슬라이드는 그 뒤(k..)로 정돈한다.
     → 저장 시 order 가 항상 0, 1, 2… 로 깨끗하게 기록되고, 삭제된 슬라이드가 끼어도 깨지지 않는다. */
  function normalizeOrders(actList) {
    if (!E) return;
    const act = actList || activeSlides();
    act.forEach((s, k) => { s.order = k; });
    const del = E.allSlides.filter((s) => s.deleted === true).sort((a, b) => (a.order - b.order) || (Number(a.id) - Number(b.id)));
    del.forEach((s, k) => { s.order = act.length + k; });
  }
  /* 드래그·버튼 공통: fromIdx 위치의 활성 슬라이드를 toIdx 로 이동. 선택된 슬라이드를 따라간다. */
  function reorderActive(fromIdx, toIdx) {
    if (!E || E.readOnly === true) return false;
    const act = activeSlides();
    if (fromIdx < 0 || fromIdx >= act.length || toIdx < 0 || toIdx >= act.length || fromIdx === toIdx) return false;
    const selectedId = act[E.previewIdx] ? act[E.previewIdx].id : null;
    const [moved] = act.splice(fromIdx, 1);
    act.splice(toIdx, 0, moved);
    normalizeOrders(act);
    E.dirty = true;
    E.reveal = false;
    const actAfter = activeSlides();
    if (selectedId !== null) {
      const ni = actAfter.findIndex((s) => s.id === selectedId);
      if (ni >= 0) E.previewIdx = ni;
    }
    if (E.previewIdx < 0 || E.previewIdx >= actAfter.length) E.previewIdx = Math.max(0, Math.min(actAfter.length - 1, E.previewIdx));
    renderSlideList();
    renderPreview();
    return true;
  }
  function swapOrder(i, j) {
    reorderActive(i, j);
  }
  function clearSlideDragMarks() {
    const host = $('#edSlideList');
    if (!host) return;
    $$('.slide-row.dragging, .slide-row.drop-target', host).forEach((r) => r.classList.remove('dragging', 'drop-target'));
  }
  function softDeleteSlide(sid) {
    if (!E || E.readOnly === true) return;
    const s = E.allSlides.find((x) => x.id === sid);
    if (!s) return;
    if (!confirm('이 슬라이드를 휴지통으로 보낼까요?\n\nsoft delete 라서 DB에는 삭제 표시(deleted:true)로 남고, 저장 후에는 목록에서 숨겨져요.')) return;
    const selectedId = activeSlides()[E.previewIdx] ? activeSlides()[E.previewIdx].id : null;
    if (s._local && !s._persisted) {
      // 아직 DB에 한 번도 저장되지 않은 새 슬라이드 → 로컬에서만 제거
      E.allSlides = E.allSlides.filter((x) => x.id !== sid);
    } else {
      s.deleted = true;
      s._pendingDelete = true;
    }
    const act = activeSlides();
    normalizeOrders(act);
    if (selectedId !== null && selectedId !== sid) {
      const ni = act.findIndex((x) => x.id === selectedId);
      if (ni >= 0) E.previewIdx = ni;
    }
    E.previewIdx = Math.max(0, Math.min(act.length - 1, E.previewIdx));
    E.dirty = true;
    renderSlideList();
    renderPreview();
  }

  function editSlide(sid) {
    if (!E || E.readOnly === true) return;
    const s = E.allSlides.find((x) => x.id === sid);
    if (!s) return;
    const kindOpts = [['prompt', '제시어 (질문/정답)'], ['info', '안내 (제목+문구)'], ['rules', '규칙 (3줄)'], ['cover', '표지'], ['end', '엔딩']];
    let body = '<div class="modal-head"><h2>✏️ 슬라이드 수정</h2><button class="btn btn-sm btn-ghost" data-close-modal type="button">닫기</button></div>';
    body += '<label class="field"><span>슬라이드 종류</span><select id="msKind" class="input">' + kindOpts.map(([v, l]) => '<option value="' + v + '"' + (s.kind === v ? ' selected' : '') + '>' + l + '</option>').join('') + '</select></label>';
    body += '<div id="msPromptFields">' +
      '<div class="field-row"><label class="field"><span>분류 (예: 속담 · 음식)</span><input type="text" id="msCategory" maxlength="40" value="' + Q.esc(s.category) + '" /></label>' +
      '<label class="field"><span>참고 / 출처 (선택)</span><input type="text" id="msSource" maxlength="80" value="' + Q.esc(s.source) + '" /></label></div>' +
      '<label class="field"><span>제시어 / 질문 <b style="color:var(--accent)">*</b></span><textarea id="msPrompt" maxlength="300" rows="2">' + Q.esc(s.prompt) + '</textarea></label>' +
      '<div class="field-row"><label class="field"><span>정답 (정답 공개 토글용)</span><input type="text" id="msAnswer" maxlength="200" value="' + Q.esc(s.answer) + '" /></label>' +
      '<label class="field"><span>힌트 (선택)</span><input type="text" id="msHint" maxlength="120" value="' + Q.esc(s.hint) + '" /></label></div></div>';
    body += '<div id="msTextFields"><label class="field"><span id="msPromptLabel">제목</span><input type="text" id="msHeading" maxlength="300" value="' + Q.esc(s.prompt) + '" /></label>' +
      '<label class="field"><span id="msBodyLabel">문구 (줄바꿈으로 줄 구분)</span><textarea id="msBody" maxlength="600" rows="4">' + Q.esc(s.body) + '</textarea></label></div>';
    body += '<div id="msCoverNote" class="notice small" hidden>표지는 퀴즈 기본 정보(제목·부제목·브랜드)를 사용해요.</div>';
    body += '<div id="msEndNote" class="notice small" hidden>엔딩 문구(예: 수고&#10;했어요)를 아래에 적어 주세요. 비워 두면 퀴즈 제목을 사용해요.</div>';
    body += '<div class="modal-foot"><button class="btn btn-sm btn-ghost" id="msCancel" type="button">취소</button><button class="btn btn-sm btn-primary" id="msSave" type="button">적용</button></div>';
    const m = Q.openModal(body);
    const kindSel = $('#msKind', m);
    const syncVisible = () => {
      const k = kindSel.value;
      $('#msPromptFields', m).hidden = k !== 'prompt';
      $('#msTextFields', m).hidden = !(k === 'info' || k === 'rules' || k === 'end');
      $('#msBody', m).parentElement.hidden = k === 'end';
      $('#msHeading', m).parentElement.hidden = k !== 'info' && k !== 'rules';
      $('#msPromptLabel', m).textContent = k === 'end' ? '엔딩 문구' : '제목';
      $('#msBodyLabel', m).textContent = k === 'rules' ? '규칙 3줄 (줄바꿈으로 구분)' : '문구 (줄바꿈으로 줄 구분)';
      $('#msCoverNote', m).hidden = k !== 'cover';
      $('#msEndNote', m).hidden = k !== 'end';
    };
    kindSel.addEventListener('change', () => {
      if (kindSel.value === 'end') { $('#msHeading', m).value = s.prompt || '수고\n했어요'; }
      else if ((kindSel.value === 'info' || kindSel.value === 'rules') && $('#msHeading', m).value === (s.prompt && s.kind === 'end' ? s.prompt : '')) { $('#msHeading', m).value = kindSel.value === 'rules' ? '게임 규칙' : '안내'; }
      syncVisible();
    });
    syncVisible();
    $('#msCancel', m).addEventListener('click', Q.closeModal);
    $('#msSave', m).addEventListener('click', () => {
      const k = kindSel.value;
      if (k === 'prompt') {
        const prompt = $('#msPrompt', m).value.trim();
        if (!prompt) { Q.toast('제시어를 입력해 주세요', 'err'); return; }
        s.kind = 'prompt'; s.category = $('#msCategory', m).value.trim().slice(0, 40); s.prompt = prompt.slice(0, 300);
        s.answer = $('#msAnswer', m).value.trim().slice(0, 200); s.hint = $('#msHint', m).value.trim().slice(0, 120);
        s.source = $('#msSource', m).value.trim().slice(0, 80); s.body = '';
      } else if (k === 'info' || k === 'rules') {
        s.kind = k; s.prompt = $('#msHeading', m).value.trim().slice(0, 300) || (k === 'rules' ? '게임 규칙' : '안내');
        s.body = $('#msBody', m).value.slice(0, 600); s.category = ''; s.answer = ''; s.hint = ''; s.source = '';
      } else if (k === 'end') {
        s.kind = 'end'; s.prompt = $('#msHeading', m).value.slice(0, 300); s.body = ''; s.answer = ''; s.hint = ''; s.source = ''; s.category = '';
      } else if (k === 'cover') {
        s.kind = 'cover'; s.prompt = ''; s.body = ''; s.answer = ''; s.hint = ''; s.source = ''; s.category = '';
      }
      E.dirty = true;
      Q.closeModal();
      renderSlideList();
      renderPreview();
    });
  }

  /* ── 저장 ─────────────────────────────────────────────────────────────── */
  function buildContentForWrite(ts, uid) {
    normalizeOrders();
    const slidesObj = {};
    E.allSlides.forEach((s) => {
      if (s._local && !s._persisted && s.deleted === true) return; // 저장 전 로컬 취소분
      const rec = {
        kind: s.kind, order: clampInt(s.order, 0, 999),
        category: String(s.category || '').slice(0, 40), prompt: String(s.prompt || '').slice(0, 300),
        answer: String(s.answer || '').slice(0, 200), hint: String(s.hint || '').slice(0, 120),
        source: String(s.source || '').slice(0, 80), body: String(s.body || '').slice(0, 600),
        deleted: s.deleted === true,
      };
      if (rec.deleted) {
        if (s._persistedDeleted && !s._pendingDelete) { rec.deletedAt = s.deletedAt; rec.deletedBy = s.deletedBy; }
        else { rec.deletedAt = ts; rec.deletedBy = uid; }
      }
      slidesObj[String(s.id)] = rec;
    });
    return { slides: slidesObj, updatedAt: ts, updatedBy: uid };
  }
  function tombstoneContent(ts, uid) {
    return {
      slides: {
        '0': { kind: 'info', order: 0, category: '', prompt: '', answer: '', hint: '', source: '', body: '', deleted: true, deletedAt: ts, deletedBy: uid },
      },
      updatedAt: ts, updatedBy: uid,
    };
  }

  async function saveQuiz(opts) {
    opts = opts || {};
    if (!E) return false;
    if (E.readOnly === true) { Q.toast('읽기 전용(공유 보기 권한)이라 저장할 수 없어요', 'err'); return false; }
    const uid = S.user.uid;
    const title = String($('#edTitle').value || '').trim();
    if (!title) { Q.toast('퀴즈 제목을 입력해 주세요', 'err'); $('#edTitle').focus(); return false; }
    const act = activeSlides();
    if (!E.allSlides.length || (!act.length && !E.allSlides.some((s) => s._persisted))) { Q.toast('슬라이드를 하나 이상 추가해 주세요', 'err'); return false; }
    const pwAllowed = S.isAdmin || S.perms.setQuizPassword === true;
    const pwEnabled = $('#edPwEnabled').checked;
    const pwInput = $('#edPwInput').value;
    const ts = Q.serverTs();

    // 비밀번호 결정
    let hasPassword = E.meta.hasPassword === true;
    let salt = E.meta.passwordSalt || '';
    let pwUpdatedAt = E.meta.passwordUpdatedAt || 0;
    let contentKey = E.contentKey || 'public';
    let passwordChanged = false;
    if (pwAllowed) {
      if (pwEnabled) {
        if (pwInput.trim()) {
          if (pwInput.length < 4) { Q.toast('비밀번호는 4자 이상으로 정해 주세요', 'err'); return false; }
          salt = Q.randomSalt(); hasPassword = true; pwUpdatedAt = Number(ts) || Date.now();
          contentKey = await Q.contentKey(salt, pwInput);
          passwordChanged = true;
        } else if (!hasPassword) {
          Q.toast('비밀번호를 입력해 주세요', 'err'); $('#edPwInput').focus(); return false;
        } else if (contentKey === 'public') {
          // 기존 비밀번호 퀴즈를 관리자가 편집 중 contentKey 미확정이면 비밀번호를 다시 요구
          Q.toast('비밀번호를 입력해 주세요 (기존 비밀번호를 유지하려면 비워 두지 말고 다시 입력)', 'err'); return false;
        }
      } else {
        if (hasPassword) passwordChanged = true;
        hasPassword = false; salt = ''; pwUpdatedAt = 0; contentKey = 'public';
      }
    } else {
      // 권한 없음: 기존 상태 유지
      hasPassword = E.meta.hasPassword === true; salt = E.meta.passwordSalt || ''; pwUpdatedAt = E.meta.passwordUpdatedAt || 0;
      if (contentKey === 'public' && hasPassword) { Q.toast('비밀번호 퀴즈 내용을 저장할 수 없어요 (권한 없음)', 'err'); return false; }
    }
    // contentKey 검증: 비밀번호 상태와 키 모양 일치
    if (hasPassword && !/^[a-f0-9]{64}$/.test(contentKey)) { Q.toast('비밀번호 해시 경로를 계산하지 못했어요. 비밀번호를 다시 입력해 주세요.', 'err'); return false; }
    if (!hasPassword) contentKey = 'public';

    const finalPublished = opts.publishTo === undefined ? E.meta.published === true : opts.publishTo === true;
    const wasPublished = E.original ? E.original.published === true : false;
    const publishChanged = finalPublished !== wasPublished;

    const metaInput = Object.assign({}, E.meta, {
      title, subtitle: $('#edSubtitle').value, brand: $('#edBrand').value,
      templateId: E.meta.templateId, fontFamily: E.meta.fontFamily,
      ownerUid: E.meta.ownerUid || uid,
      published: finalPublished, hasPassword, passwordSalt: salt, passwordUpdatedAt: pwUpdatedAt,
      ipMode: (S.isAdmin || S.perms.manageIpRules) ? ($('#edIpMode').value || 'global') : E.meta.ipMode,
      slideCount: act.length, createdAt: E.meta.createdAt || ts, deleted: E.meta.deleted === true,
    });
    const metaRec = metaForWrite(metaInput, ts);
    const contentRec = buildContentForWrite(ts, uid);
    const btn = $('#editorSaveBtn');
    btn.disabled = true;
    let savedCreatedAt = null;
    try {
      const quizRef = Q.fb.db.ref('quizzes/' + E.id);
      if (E.isNew && hasPassword) {
        // 규칙(quiz_validate 생성 분기): 새 퀴즈(data.exists()===false)는 hasPassword===false 로만 생성할 수 있다.
        // 1) 비밀번호 없이 비공개로 생성 → 2) 서버가 해석한 createdAt 을 읽어 → 3) 비밀번호/게시 상태로 업데이트.
        const createRec = Object.assign({}, metaRec, { hasPassword: false, passwordSalt: '', passwordUpdatedAt: 0, published: false });
        await quizRef.set(createRec);
        const createdSnap = await quizRef.once('value');
        const createdMeta = createdSnap.val();
        if (!createdMeta || typeof createdMeta.createdAt !== 'number') throw new Error('생성된 createdAt 을 확인하지 못했어요');
        savedCreatedAt = createdMeta.createdAt;
        const updateRec = Object.assign({}, metaRec, { createdAt: createdMeta.createdAt });
        await quizRef.set(updateRec);
      } else {
        await quizRef.set(metaRec);
      }
      if (E.isNew) {
        await Q.fb.db.ref('userQuizzes/' + uid + '/' + E.id).set(true);
      }
      await Q.fb.db.ref('quizContent/' + E.id + '/' + contentKey).set(contentRec);
      // 비밀번호가 바뀌어 해시 경로가 달라졌으면, 예전 해시 경로는 안전한 자리표시(soft tombstone)로 덮는다.
      // 비밀번호를 '해제'한 경우(hasPassword=false)에는 규칙상 해시 경로 쓰기가 허용되지 않고(키 모양 불변식) 읽을 수도 없으므로 건너뛴다.
      if (!E.isNew && passwordChanged && hasPassword && E.previousContentKey && E.previousContentKey !== contentKey && /^[a-f0-9]{64}$/.test(E.previousContentKey)) {
        try { await Q.fb.db.ref('quizContent/' + E.id + '/' + E.previousContentKey).set(tombstoneContent(ts, uid)); } catch (_) {}
      }
      // 감사 로그
      if (E.isNew) await Q.logAudit('quiz.create', { actorRole: S.role, quizId: E.id, detail: title.slice(0, 120) });
      else if (publishChanged) await Q.logAudit(finalPublished ? 'quiz.publish' : 'quiz.unpublish', { actorRole: S.role, quizId: E.id, detail: title.slice(0, 120) });
      else await Q.logAudit('quiz.edit', { actorRole: S.role, quizId: E.id, detail: title.slice(0, 120) });
      if (passwordChanged) await Q.logAudit('quiz.password', { actorRole: S.role, quizId: E.id, detail: hasPassword ? '비밀번호 설정/변경 (해시 경로)' : '비밀번호 해제 (public 경로)' });

      // 상태 반영
      const wasNew = E.isNew;
      E.isNew = false;
      E.previousContentKey = contentKey;
      E.previousHasPassword = hasPassword;
      E.contentKey = contentKey;
      await syncEditorAfterSave(contentKey, uid, savedCreatedAt);
      E.dirty = false;
      $('#edPwInput').value = '';
      $('#edPwBadge').textContent = hasPassword ? '켜짐 · 해시 경로 저장' : '꺼짐';
      $('#edPwBadge').className = 'badge ' + (hasPassword ? 'ok' : '');
      $('#edPwInputLabel').textContent = hasPassword ? '비밀번호 변경 (비우면 그대로 유지)' : '새 비밀번호 (4자 이상)';
      $('#edPwEnabled').checked = hasPassword;
      $('#edPresetCard').hidden = true;
      const pubBtn = $('#editorPublishBtn');
      pubBtn.textContent = finalPublished ? '게시 내리기' : '게시하기';
      pubBtn.className = 'btn btn-sm ' + (finalPublished ? '' : 'btn-primary');
      updateShareUi();
      Q.toast(wasNew ? '저장했어요' : '저장했어요', 'ok');
      return true;
    } catch (e) {
      console.error('저장 실패', e);
      toastErr('저장하지 못했어요 (규칙/권한/네트워크 확인)', e);
      return false;
    } finally {
      btn.disabled = false;
    }
  }

  /* 저장 직후 편집기 상태를 '서버에 실제로 기록된 값'으로 다시 맞춘다.
     ServerValue.TIMESTAMP placeholder({'.sv':'timestamp'})를 그대로 E.meta 에 두면
     다음 저장/게시 때 createdAt 이 새 now 로 다시 해석되어 quiz_validate(newData.createdAt === data.createdAt) 에서
     PERMISSION_DENIED 가 된다. 같은 이유로 삭제된 슬라이드의 deletedAt/deletedBy 도 서버 값으로 채운다. */
  async function syncEditorAfterSave(contentKey, uid, savedCreatedAt) {
    const pendingDeletedIds = E.allSlides.filter((s) => s.deleted && s._pendingDelete).map((s) => String(s.id));
    let freshMeta = null;
    try { freshMeta = (await Q.fb.db.ref('quizzes/' + E.id).once('value')).val(); } catch (_) { freshMeta = null; }
    if (freshMeta && typeof freshMeta === 'object') {
      E.meta = Object.assign({ id: E.id }, freshMeta);
      E.original = Object.assign({}, JSON.parse(JSON.stringify(freshMeta)), { id: undefined });
    } else {
      const prev = E.original || {};
      const meta = Object.assign({}, E.meta);
      const clientNow = Date.now();
      meta.createdAt = (typeof meta.createdAt === 'number' && meta.createdAt > 0) ? meta.createdAt
        : ((typeof savedCreatedAt === 'number' && savedCreatedAt > 0) ? savedCreatedAt
          : ((typeof prev.createdAt === 'number' && prev.createdAt > 0) ? prev.createdAt : clientNow));
      meta.updatedAt = clientNow;
      if (meta.deleted === true && !(typeof meta.deletedAt === 'number' && meta.deletedAt > 0)) meta.deletedAt = clientNow;
      if (meta.hasPassword === true && !(typeof meta.passwordUpdatedAt === 'number' && meta.passwordUpdatedAt > 0)) meta.passwordUpdatedAt = clientNow;
      E.meta = meta;
      E.original = Object.assign({}, JSON.parse(JSON.stringify(meta)), { id: undefined });
    }
    let freshContent = null;
    try { freshContent = (await Q.fb.db.ref('quizContent/' + E.id + '/' + contentKey).once('value')).val(); } catch (_) { freshContent = null; }
    E.allSlides.forEach((s) => {
      if (!s._persisted && !s.deleted) { s._persisted = true; s._local = false; }
      if (s.deleted && s._pendingDelete) { s._pendingDelete = false; s._persistedDeleted = true; s._persisted = true; }
      const dbS = (freshContent && freshContent.slides) ? freshContent.slides[String(s.id)] : null;
      if (dbS && typeof dbS === 'object') {
        s._persisted = true;
        if (dbS.deleted === true) {
          s.deleted = true; s._persistedDeleted = true;
          s.deletedAt = dbS.deletedAt; s.deletedBy = dbS.deletedBy;
        }
      }
    });
    if (!(freshContent && freshContent.slides)) {
      const clientNow = Date.now();
      pendingDeletedIds.forEach((id) => {
        const s = E.allSlides.find((x) => String(x.id) === id);
        if (s) { s.deletedAt = (typeof s.deletedAt === 'number' && s.deletedAt > 0) ? s.deletedAt : clientNow; s.deletedBy = s.deletedBy || uid; }
      });
    }
  }

  /* ── 내보내기 (관리자 전용) ───────────────────────────────────────────── */
  function guardAdminExport() {
    if (!S.isAdmin) { Q.toast('내보내기는 관리자만 사용할 수 있어요', 'err'); return false; }
    if (!E) return false;
    return true;
  }
  function exportFileName(ext) {
    const safe = String(E.meta.title || 'quiz').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) || 'quiz';
    return safe + '-' + E.id + '.' + ext;
  }
  async function exportJson() {
    if (!guardAdminExport()) return;
    const act = activeSlides();
    const payload = {
      format: 'quiz-export-v1', exportedAt: new Date().toISOString(),
      quiz: Object.assign({}, E.meta), contentKey: E.contentKey,
      slides: act.map((s, i) => ({ index: i, kind: s.kind, category: s.category, prompt: s.prompt, answer: s.answer, hint: s.hint, source: s.source, body: s.body })),
    };
    Q.downloadText(exportFileName('json'), JSON.stringify(payload, null, 2));
    await Q.logAudit('quiz.export', { actorRole: 'admin', quizId: E.id, detail: 'JSON' });
    Q.toast('JSON 파일을 내보냈어요');
  }
  async function buildPrintArea() {
    if (!E || !E.template) return 0;
    const area = $('#printArea');
    area.innerHTML = '';
    const act = activeSlides();
    for (let i = 0; i < act.length; i++) {
      const slide = act[i];
      const page = document.createElement('div');
      page.className = 'print-page';
      page.style.width = '1280px';
      const stage = document.createElement('div');
      stage.className = 'stage';
      stage.style.width = '1280px';
      page.appendChild(stage);
      area.appendChild(page);
      const ctx = ctxForSlide(slide, i);
      ctx.reveal = slide.kind === 'prompt';
      OV.render(stage, E.template, TPL_BASE, ctx);
      OV.fitStage(stage);
    }
    return act.length;
  }
  async function exportPrint() {
    if (!guardAdminExport()) return;
    const n = await buildPrintArea();
    if (!n) { Q.toast('인쇄할 슬라이드가 없어요', 'err'); return; }
    await Q.logAudit('quiz.export', { actorRole: 'admin', quizId: E.id, detail: 'PDF/인쇄' });
    // 인쇄 CSS 가 #printArea 를 화면 밖에서 페이지로 옮기도록 함
    document.body.classList.add('printing');
    try { window.print(); } catch (_) {}
    setTimeout(() => { document.body.classList.remove('printing'); $('#printArea').innerHTML = ''; }, 800);
  }
  async function exportPptx() {
    if (!guardAdminExport()) return;
    const btn = $('#edExportPptx');
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = 'PPTX 만드는 중…';
    try {
      const act = activeSlides();
      const blob = await window.QuizPptx.build({
        template: E.template, tplBaseUrl: TPL_BASE,
        quiz: { title: E.meta.title, subtitle: E.meta.subtitle, brand: E.meta.brand, fontFamily: E.meta.fontFamily },
        slides: act.map((s) => Object.assign({}, s)),
        fontId: E.meta.fontFamily,
      });
      Q.downloadBlob(exportFileName('pptx'), blob);
      await Q.logAudit('quiz.export', { actorRole: 'admin', quizId: E.id, detail: 'PPTX' });
      Q.toast('PPTX 파일을 내보냈어요 (간단 버전)');
    } catch (e) { toastErr('PPTX 내보내기 실패', e); }
    finally { btn.disabled = false; btn.textContent = old; }
  }

  /* ═══════════════════════════════════════════════════════════════════════
     권한 관리 (관리자 전용)
     ═══════════════════════════════════════════════════════════════════════ */
  let permDraft = null;

  function renderPermissions() {
    const host = $('#tab-permissions');
    const base = Q.normalizeMatrix(S.permissionsRaw || Q.emptyMatrix(false));
    permDraft = permDraft || JSON.parse(JSON.stringify(base));
    // DB가 바뀌면(다른 관리자/실시간) 초안도 동기화
    if (!S.permDirty) permDraft = JSON.parse(JSON.stringify(base));
    const rows = Q.PERMS.map((p) => {
      const subOn = permDraft.subadmin[p.key] === true;
      const usrOn = p.userFixedFalse === true ? false : permDraft.user[p.key] === true;
      const userCell = p.userFixedFalse === true
        ? '<td class="locked-cell"><span class="lock-badge">🔒 위임 불가 (항상 OFF)</span></td>'
        : '<td><label class="switch"><input type="checkbox" data-role="user" data-perm="' + p.key + '"' + (usrOn ? ' checked' : '') + (subOn ? '' : ' disabled') + ' aria-label="일반 사용자 ' + Q.esc(p.label) + '" /><span class="track"></span></label></td>';
      return '<tr data-perm="' + p.key + '"' + (p.userFixedFalse === true ? ' data-user-fixed-false="1"' : '') + '>' +
        '<td class="perm-label"><strong>' + Q.esc(p.label) + '</strong><span>' + Q.esc(p.desc) + '</span></td>' +
        '<td class="locked-cell"><label class="check-row" style="justify-content:center;"><input type="checkbox" checked disabled aria-label="관리자 ' + Q.esc(p.label) + ' 항상 켜짐" /> <span class="lock-badge">🔒 고정</span></label></td>' +
        '<td><label class="switch"><input type="checkbox" data-role="subadmin" data-perm="' + p.key + '"' + (subOn ? ' checked' : '') + ' aria-label="부관리자 ' + Q.esc(p.label) + '" /><span class="track"></span></label></td>' +
        userCell +
        '</tr>';
    }).join('');
    const exportRow = Q.ADMIN_ONLY.map((p) =>
      '<tr data-perm="export" data-locked="1">' +
      '<td class="perm-label"><strong>' + Q.esc(p.label) + '</strong><span>' + Q.esc(p.desc) + '</span></td>' +
      '<td class="locked-cell"><label class="check-row" style="justify-content:center;"><input type="checkbox" checked disabled aria-label="관리자 내보내기 항상 켜짐" /> <span class="lock-badge">🔒 고정</span></label></td>' +
      '<td class="locked-cell"><span class="lock-badge">🔒 관리자 전용</span></td>' +
      '<td class="locked-cell"><span class="lock-badge">🔒 위임 불가</span></td>' +
      '</tr>').join('');

    // 역할 목록 (콘솔 표시용 — 여기서는 절대 바꿀 수 없음)
    let roleHtml = '<p class="small muted">역할(<code>roles/{uid}</code>)은 <strong>Firebase Console 에서만</strong> 바꿀 수 있어요. 이 화면에서는 볼 수만 있어요.</p>';
    const rowsR = Object.entries(S.rolesMap || {}).map(([uid, rv]) => {
      const u = S.usersMap[uid];
      return '<div class="role-row"><span class="badge ' + (rv === 'admin' ? 'accent' : rv === 'subadmin' ? 'warn' : '') + '">' + Q.esc(Q.ROLE_LABEL[rv] || rv) + '</span>' +
        '<strong>' + Q.esc((u && u.email) || '(이메일 없음)') + '</strong><code>' + Q.esc(uid) + '</code></div>';
    }).join('');

    host.innerHTML =
      '<div class="panel-head"><div><h1>🛡️ 권한 관리</h1><p class="muted small">역할 계층은 <strong>관리자 &gt; 부관리자 &gt; 일반 사용자</strong> 예요. 부모 역할이 끈 권한은 자식 역할이 절대 가질 수 없어요(자동 연쇄 OFF). 관리자 권한은 끌 수 없고, 내보내기는 관리자 전용이며 <strong>실시간 원격 제어</strong>는 관리자 고정 ON · 부관리자만 위임 가능 · 일반 사용자는 항상 OFF 예요.<br />중요 권한(모든 퀴즈 편집·삭제, 퀴즈 비밀번호 설정, IP 접근 제어, 회원가입 승인, 이용 제한·차단, 로그 보기, 실시간 원격 제어)을 바꾸면 저장할 때 <strong>관리자 비밀번호로 한 번 더 확인</strong>해요.</p></div>' +
      '<div class="row-wrap"><button class="btn btn-sm btn-ghost" id="permReloadBtn" type="button">DB에서 다시 불러오기</button><button class="btn btn-sm btn-primary" id="permSaveBtn" type="button">권한 저장</button></div></div>' +
      '<div class="card pad"><div class="matrix-wrap"><table class="matrix" id="permMatrix"><thead><tr><th>권한</th><th>관리자 (최상위 · 고정 ON)</th><th>부관리자 (subadmin)</th><th>일반 사용자 (user)</th></tr></thead>' +
      '<tbody>' + rows + exportRow + '</tbody></table></div>' +
      '<div class="matrix-foot"><span class="small muted" id="permStatus">불러온 설정 그대로예요.</span>' +
      '<div class="row-wrap"><span class="badge ok">🔒 기본값 OFF · 명시적 ON 만 허용</span><span class="badge">⬇ 부모 OFF → 자식 자동 OFF</span><span class="badge accent">관리자 권한은 항상 ON</span></div></div></div>' +
      '<div class="card pad stack-gap" style="margin-top:14px;"><h2 class="sec-title">현재 역할 목록 <span class="badge locked">🔒 Firebase Console 전용</span></h2>' + roleHtml + '<div class="role-list">' + rowsR + '</div></div>';

    const matrix = $('#permMatrix');
    matrix.addEventListener('change', (e) => {
      const inp = e.target.closest('input[data-perm]');
      if (!inp) return;
      const role = inp.dataset.role, key = inp.dataset.perm, on = inp.checked;
      S.permDirty = true;
      if (role === 'subadmin') {
        permDraft.subadmin[key] = on;
        if (!on) {
          // 부모 OFF → 자식 자동 OFF + 비활성화
          permDraft.user[key] = false;
          const userInp = matrix.querySelector('input[data-role="user"][data-perm="' + key + '"]');
          if (userInp) { userInp.checked = false; userInp.disabled = true; }
        } else {
          const userInp = matrix.querySelector('input[data-role="user"][data-perm="' + key + '"]');
          if (userInp) userInp.disabled = false;
        }
      } else if (role === 'user') {
        if (on && !permDraft.subadmin[key]) { inp.checked = false; return; }
        permDraft.user[key] = on;
      }
      $('#permStatus').textContent = '저장하지 않은 변경사항이 있어요.';
      $('#permStatus').style.color = 'var(--warn)';
    });
    // user 固定 OFF 권한(remoteControl)은 user 토글을 만들지 않는다(이중 안전장치).
    matrix.addEventListener('change', (e) => {
      const inp = e.target.closest('input[data-role="user"][data-perm]');
      if (inp && Q.PERM_USER_FIXED_FALSE.indexOf(inp.dataset.perm) >= 0) { inp.checked = false; }
    });
    $('#permReloadBtn').addEventListener('click', async () => {
      S.permDirty = false; permDraft = null;
      await refreshPermissionsFromDb();
      renderPermissions();
    });
    $('#permSaveBtn').addEventListener('click', savePermissions);
  }

  async function refreshPermissionsFromDb() {
    try {
      const snap = await Q.fb.db.ref('permissions').once('value');
      S.permissionsRaw = snap.val() || Q.emptyMatrix(false);
      if (S.isAdmin) S.perms = Q.computePerms(S.role, S.profile, S.permissionsRaw);
    } catch (_) {}
  }

  /* 중요 권한: 바뀌면(ON/OFF) 저장 전에 관리자 비밀번호 재인증을 요구한다. */
  const CRITICAL_PERMS = ['editAnyQuiz', 'deleteAnyQuiz', 'setQuizPassword', 'manageIpRules', 'approveUsers', 'timeoutUser', 'banUser', 'viewLogs', 'remoteControl'];
  let permSaving = false;

  function criticalPermChanges(out) {
    const base = Q.normalizeMatrix(S.permissionsRaw || Q.emptyMatrix(false));
    const changes = [];
    ['subadmin', 'user'].forEach((role) => {
      CRITICAL_PERMS.forEach((key) => {
        const before = base[role][key] === true;
        const after = out[role][key] === true;
        if (before === after) return;
        const meta = Q.PERMS.find((p) => p.key === key);
        changes.push({ role, key, label: (Q.ROLE_LABEL[role] || role) + ' · ' + (meta ? meta.label : key), before, after });
      });
    });
    return changes;
  }

  function askReauth(changes) {
    return new Promise((resolve) => {
      const rows = changes.map((c) =>
        '<li><strong>' + Q.esc(c.label) + '</strong><span class="arrow">' +
        (c.before ? '켜짐' : '꺼짐') + ' → <strong style="color:' + (c.after ? 'var(--ok)' : 'var(--danger)') + '">' + (c.after ? '켜짐' : '꺼짐') + '</strong></span></li>'
      ).join('');
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        Q.closeModal();
        resolve(ok);
      };
      const m = Q.openModal(
        '<div class="modal-head"><h2>🔐 권한 변경 전에 다시 확인해 주세요</h2></div>' +
        '<p class="small muted">중요 권한이 바뀌고 있어요. 저장하려면 지금 로그인한 관리자 계정의 비밀번호를 한 번 더 입력해 주세요.</p>' +
        '<ul class="reauth-list" id="reauthList">' + rows + '</ul>' +
        '<label class="field"><span>관리자 비밀번호</span><input type="password" id="reauthInput" autocomplete="current-password" placeholder="비밀번호" /></label>' +
        '<div class="reauth-error" id="reauthError" role="alert"></div>' +
        '<div class="modal-foot"><button class="btn btn-sm btn-ghost" id="reauthCancel" type="button">취소</button><button class="btn btn-sm btn-primary" id="reauthOk" type="button">확인하고 저장</button></div>',
        { dismissible: true, onDismiss: () => finish(false) }
      );
      const input = $('#reauthInput', m);
      const errEl = $('#reauthError', m);
      const okBtn = $('#reauthOk', m);
      if (input) setTimeout(() => { try { input.focus(); } catch (_) {} }, 30);
      $('#reauthCancel', m).addEventListener('click', () => finish(false));
      let verifying = false;
      const submit = async () => {
        if (verifying) return;
        const user = Q.fb.auth && Q.fb.auth.currentUser;
        const password = input ? input.value : '';
        if (!password) { if (errEl) errEl.textContent = '비밀번호를 입력해 주세요'; if (input) input.focus(); return; }
        if (!user || !user.email) { if (errEl) errEl.textContent = '로그인 정보를 찾지 못해 다시 인증할 수 없어요'; return; }
        verifying = true;
        if (okBtn) okBtn.disabled = true;
        if (errEl) errEl.textContent = '';
        try {
          const cred = window.firebase.auth.EmailAuthProvider.credential(user.email, password);
          await user.reauthenticateWithCredential(cred);
          finish(true);
        } catch (e) {
          if (errEl) errEl.textContent = '비밀번호가 올바르지 않아요';
          Q.logAudit('perm.reauth_fail', {
            actorRole: 'admin', outcome: 'fail',
            detail: '권한 재인증 실패: ' + changes.map((c) => c.label + ' ' + (c.after ? 'ON' : 'OFF')).join(', ').slice(0, 400),
          });
          if (input) { input.value = ''; try { input.focus(); } catch (_) {} }
          if (okBtn) okBtn.disabled = false;
        } finally { verifying = false; }
      };
      if (okBtn) okBtn.addEventListener('click', submit);
      if (input) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
    });
  }

  async function savePermissions() {
    if (permSaving) return;
    // 계층 불변식 최종 확인: 관리자 모두 true · user ⇒ subadmin · subadmin ⇒ admin
    const out = Q.normalizeMatrix(permDraft);
    let bad = false;
    Q.PERM_KEYS.forEach((k) => {
      out.admin[k] = true;
      if (out.user[k] && !out.subadmin[k]) bad = true;
    });
    if (bad) { Q.toast('계층 불변식 위반: 부관리자 권한이 꺼진 항목은 일반 사용자에게 켤 수 없어요', 'err'); return; }
    const changes = criticalPermChanges(out);
    let reauthenticated = false;
    if (changes.length) {
      permSaving = true;
      let ok = false;
      try { ok = await askReauth(changes); } finally { permSaving = false; }
      if (!ok) {
        const st = $('#permStatus');
        if (st) { st.textContent = '저장을 취소했어요 · 변경사항은 아직 저장되지 않았어요.'; st.style.color = 'var(--warn)'; }
        Q.toast('권한 저장을 취소했어요 (변경사항은 저장되지 않음)');
        return;
      }
      reauthenticated = true;
    }
    permSaving = true;
    try {
      await Q.fb.db.ref('permissions').set(out);
      await Q.logAudit('permission.update', {
        actorRole: 'admin',
        detail: '부관리자 ' + Q.PERM_KEYS.filter((k) => out.subadmin[k]).length + '개 · 사용자 ' + Q.PERM_KEYS.filter((k) => out.user[k]).length + '개 ON' + (reauthenticated ? ' · 비밀번호 재인증 완료' : ''),
        reauthenticated: reauthenticated,
      });
      S.permissionsRaw = out; S.permDirty = false; permDraft = JSON.parse(JSON.stringify(out));
      renderPermissions();
      const statusEl = $('#permStatus');
      if (statusEl) {
        statusEl.textContent = '저장했어요 · 실시간으로 동기화돼요.' + (reauthenticated ? ' (비밀번호 재인증 완료)' : '');
        statusEl.style.color = 'var(--ok)';
      }
      Q.toast('권한을 저장했어요', 'ok');
    } catch (e) { toastErr('권한 저장 실패', e); }
    finally { permSaving = false; }
  }

  /* ═══════════════════════════════════════════════════════════════════════
     회원가입 승인 / 사용자 관리
     ═══════════════════════════════════════════════════════════════════════ */
  let userFilter = 'all';

  /* ── 회원가입 자동 승인 (관리자 전용 토글, settings/autoApproveSignup) ── */
  function autoApproveCardHtml(on) {
    return '<div class="card pad mod-card" id="autoApproveCard">' +
      '<div class="sec-head" style="margin-bottom:4px;">' +
        '<h2 class="sec-title" style="margin-bottom:0;">⚡ 회원가입 자동 승인 <span class="badge ' + (on ? 'ok' : '') + '" id="autoApproveState">' + (on ? '켜짐 · 가입 즉시 승인' : '꺼짐 · 관리자 승인 후 이용') + '</span></h2>' +
        '<label class="switch" title="회원가입 자동 승인 켜기·끄기"><input type="checkbox" id="autoApproveToggle" aria-label="회원가입 자동 승인"' + (on ? ' checked' : '') + ' /><span class="track"></span></label>' +
      '</div>' +
      '<p class="small muted">켜면 새로 가입한 계정이 <strong>승인 없이 바로</strong> <code>status: approved · autoApproved: true</code> 로 만들어져요. 끄면 지금처럼 승인 대기로 들어와요. 이 스위치는 <strong>관리자 전용</strong>이에요.</p>' +
    '</div>';
  }

  /* ── 활성 타임아웃 · 차단 목록 ─────────────────────────────────────────── */
  function modActiveCardHtml(now) {
    const entries = Object.entries(S.moderationMap || {}).map(([uid, m]) => Object.assign({ uid }, m || {}));
    const timeouts = entries.filter((m) => Number(m.timeoutUntil || 0) > now).sort((a, b) => Number(a.timeoutUntil) - Number(b.timeoutUntil));
    const bans = entries.filter((m) => m.banned === true && (Number(m.banUntil || 0) === 0 || Number(m.banUntil) > now)).sort((a, b) => Number(a.banUntil || 0) - Number(b.banUntil || 0));
    const row = (m, kind) => {
      const u = (S.usersById || {})[m.uid] || {};
      const email = u.email || '';
      const isT = kind === 'timeout';
      const until = isT ? Number(m.timeoutUntil || 0) : Number(m.banUntil || 0);
      const reason = isT ? (m.timeoutReason || '사유 없음') : (m.banReason || '사유 없음');
      const by = issuerLabel(isT ? m.timeoutBy : m.banBy);
      const remain = isT ? Q.fmtRemaining(until - now) : (until > 0 ? Q.fmtRemaining(until - now) : '영구');
      return '<div class="list-item mod-row" data-mod-kind="' + kind + '" data-uid="' + Q.esc(m.uid) + '">' +
        '<span class="badge ' + (isT ? 'warn' : 'danger') + '">' + (isT ? '⏳ 타임아웃' : '⛔ 차단') + '</span>' +
        '<strong>' + Q.esc(email || m.uid) + '</strong>' +
        '<span class="small">남은 시간 · ' + Q.esc(remain) + (until > 0 ? ' (~' + Q.esc(Q.fmtTsFull(until)) + ')' : '') + '</span>' +
        '<span class="note">사유 · ' + Q.esc(reason) + '</span>' +
        '<span class="note">발급 · ' + Q.esc(by) + '</span>' +
        '<span class="grow"></span>' +
        '<button class="btn btn-xs btn-ghost" data-modact="' + (isT ? 'clearTimeout' : 'unban') + '" data-uid="' + Q.esc(m.uid) + '" data-email="' + Q.esc(email) + '" type="button">' + (isT ? '타임아웃 해제' : '차단 해제') + '</button>' +
        '</div>';
    };
    return '<div class="card pad mod-card" id="modActiveCard">' +
      '<h2 class="sec-title">⏳ 활성 타임아웃 · 차단 목록 <span class="badge">' + (timeouts.length + bans.length) + '명</span></h2>' +
      ((timeouts.length + bans.length)
        ? '<div class="list-box" id="modActiveList">' + timeouts.map((m) => row(m, 'timeout')).join('') + bans.map((m) => row(m, 'ban')).join('') + '</div>'
        : '<p class="small muted" id="modActiveList">지금 타임아웃이나 차단 중인 계정이 없어요.</p>') +
      '<p class="small muted" style="margin-top:8px;">관리자 계정은 차단·타임아웃할 수 없어요. 적용 중인 사용자는 퀴즈 저장·게시와 원격 제어가 규칙에서 막혀요.</p>' +
    '</div>';
  }

  /* ── 계정 찾기 (이메일 · UID) ──────────────────────────────────────────── */
  function acctCardHtml(uid) {
    const u = (S.usersById || {})[uid] || {};
    const role = Q.roleOf((S.rolesMap || {})[uid]);
    const m = modOf(uid); const now = Date.now();
    const isAdminTarget = role === 'admin';
    const isDeleted = u.deleted === true;
    const stBadge = isDeleted ? '<span class="badge danger">휴지통</span>' : u.status === 'approved' ? '<span class="badge ok">승인됨</span>' : u.status === 'rejected' ? '<span class="badge danger">거부됨</span>' : '<span class="badge warn">대기</span>';
    const roleBadge = '<span class="badge ' + (role === 'admin' ? 'accent' : role === 'subadmin' ? 'warn' : '') + '">' + Q.esc(Q.ROLE_LABEL[role]) + '</span>';
    const autoBadge = (u.status === 'approved' && u.autoApproved === true) ? ' <span class="badge ok">자동 승인</span>' : '';
    const email = u.email || '';
    let ops = '';
    if (isAdminTarget) {
      ops += '<span class="badge locked">🔒 관리자 계정은 잠글 수 없어요</span>';
    } else {
      if (!isDeleted) {
        if (u.status !== 'approved') ops += '<button class="btn btn-xs btn-ok" data-uact="approve" data-uid="' + Q.esc(uid) + '" type="button">승인으로</button>';
        if (u.status !== 'rejected') ops += '<button class="btn btn-xs btn-danger" data-uact="reject" data-uid="' + Q.esc(uid) + '" type="button">거절로</button>';
        if (u.status !== 'pending') ops += '<button class="btn btn-xs" data-uact="pending" data-uid="' + Q.esc(uid) + '" type="button">대기로</button>';
      } else {
        ops += '<button class="btn btn-xs btn-ok" data-uact="restore" data-uid="' + Q.esc(uid) + '" type="button">복구</button>';
      }
      if (isBanActive(m, now)) ops += '<button class="btn btn-xs btn-ghost" data-modact="unban" data-uid="' + Q.esc(uid) + '" data-email="' + Q.esc(email) + '" type="button">차단 해제</button>';
      else ops += '<button class="btn btn-xs btn-danger" data-modact="ban" data-uid="' + Q.esc(uid) + '" data-email="' + Q.esc(email) + '" type="button">⛔ 계정 차단</button>';
      if (isTimeoutActive(m, now)) ops += '<button class="btn btn-xs btn-ghost" data-modact="clearTimeout" data-uid="' + Q.esc(uid) + '" data-email="' + Q.esc(email) + '" type="button">타임아웃 해제</button>';
      ops += '<button class="btn btn-xs" data-modact="timeout" data-uid="' + Q.esc(uid) + '" data-email="' + Q.esc(email) + '" type="button">⏳ 타임아웃</button>';
    }
    let modLine = '';
    if (isBanActive(m, now)) modLine += '<div class="small" style="color:var(--danger);font-weight:700;">⛔ 차단 중 · 사유: ' + Q.esc(m.banReason || '—') + ' · 발급: ' + Q.esc(issuerLabel(m.banBy)) + (Number(m.banUntil || 0) > 0 ? ' · ~' + Q.esc(Q.fmtTsFull(Number(m.banUntil))) : ' · 영구') + '</div>';
    if (isTimeoutActive(m, now)) modLine += '<div class="small" style="color:var(--warn);font-weight:700;">⏳ 타임아웃 중 · 남은 ' + Q.esc(Q.fmtRemaining(Number(m.timeoutUntil) - now)) + ' (~' + Q.esc(Q.fmtTsFull(Number(m.timeoutUntil))) + ') · 사유: ' + Q.esc(m.timeoutReason || '—') + ' · 발급: ' + Q.esc(issuerLabel(m.timeoutBy)) + '</div>';
    return '<div class="acct-card card pad" data-lookup-uid="' + Q.esc(uid) + '">' +
      '<div class="row-wrap"><strong>' + Q.esc(email || '(이메일 없음)') + '</strong>' + stBadge + roleBadge + autoBadge +
        '<span class="small muted">' + Q.esc(u.name || '—') + ' · UID <code>' + Q.esc(uid) + '</code></span></div>' +
      modLine +
      '<div class="row-wrap" style="margin-top:8px;">' + ops + '</div>' +
      '</div>';
  }

  function findUserUid(raw) {
    const q = String(raw || '').trim();
    if (!q) return '';
    if ((S.usersById || {})[q]) return q;
    const lower = q.toLowerCase();
    const hit = Object.entries(S.usersById || {}).find(([, u]) => u && String(u.email || '').toLowerCase() === lower);
    return hit ? hit[0] : '';
  }

  async function timeoutDialog(uid, email, after) {
    const label = email || uid;
    const m = Q.openModal(
      '<div class="modal-head"><h2>⏳ 이용 제한(타임아웃) · ' + Q.esc(label) + '</h2></div>' +
      '<p class="small muted">지정한 시간 동안 이 사용자는 퀴즈 저장·게시(및 원격 제어)가 막혀요.</p>' +
      '<label class="field"><span>기간</span><select id="toPreset" class="input">' +
        '<option value="10">10분</option><option value="30" selected>30분</option><option value="60">1시간</option><option value="1440">1일 (24시간)</option><option value="custom">직접 입력 (분 / 시간)</option>' +
      '</select></label>' +
      '<div class="field-row" id="toCustomRow" hidden>' +
        '<label class="field"><span>직접 입력</span><input type="number" id="toCustomValue" min="1" max="43200" step="1" value="30" /></label>' +
        '<label class="field"><span>단위</span><select id="toCustomUnit" class="input"><option value="min">분</option><option value="hour">시간</option></select></label>' +
      '</div>' +
      '<label class="field"><span>사유 (필수)</span><input type="text" id="toReason" maxlength="200" placeholder="예) 수업 시간 중 부적절한 퀴즈 생성" /></label>' +
      '<p class="mod-err" id="toErr" role="alert"></p>' +
      '<div class="modal-foot"><button class="btn btn-sm btn-ghost" id="toCancel" type="button">취소</button><button class="btn btn-sm btn-primary" id="toApply" type="button">적용</button></div>'
    );
    const presetEl = $('#toPreset', m), customRow = $('#toCustomRow', m);
    presetEl.addEventListener('change', () => { customRow.hidden = presetEl.value !== 'custom'; });
    $('#toCancel', m).addEventListener('click', Q.closeModal);
    $('#toApply', m).addEventListener('click', async () => {
      let minutes = 0;
      if (presetEl.value === 'custom') {
        const v = clampInt($('#toCustomValue', m).value, 1, 43200);
        minutes = $('#toCustomUnit', m).value === 'hour' ? v * 60 : v;
      } else minutes = Number(presetEl.value);
      const reason = String($('#toReason', m).value || '').trim().slice(0, 200);
      if (!reason) { $('#toErr', m).textContent = '사유를 입력해 주세요'; return; }
      if (!(minutes > 0)) { $('#toErr', m).textContent = '기간을 확인해 주세요'; return; }
      try {
        const now = Date.now();
        const rec = Object.assign(modOf(uid), {
          timeoutUntil: now + minutes * 60000, timeoutReason: reason, timeoutBy: S.user.uid, timeoutAt: now,
        });
        await commitModeration(uid, email, rec, 'timeout.set', Q.fmtRemaining(minutes * 60000) + ' · ' + reason);
        Q.closeModal();
        Q.toast('이용 제한(타임아웃)을 적용했어요', 'ok');
        if (after) await after(); else await renderUsers();
      } catch (e) { $('#toErr', m).textContent = '적용하지 못했어요: ' + ((e && e.message) || e); }
    });
  }

  async function banDialog(uid, email, after) {
    const label = email || uid;
    const m = Q.openModal(
      '<div class="modal-head"><h2>⛔ 계정 차단 · ' + Q.esc(label) + '</h2></div>' +
      '<p class="small muted">차단된 계정은 퀴즈 저장·게시(및 원격 제어)가 막혀요. 기간이 지나면 자동으로 풀려요.</p>' +
      '<label class="field"><span>기간</span><select id="banPreset" class="input">' +
        '<option value="1440">1일 (24시간)</option><option value="10080">7일</option><option value="0" selected>영구</option><option value="custom">직접 입력 (분 / 시간)</option>' +
      '</select></label>' +
      '<div class="field-row" id="banCustomRow" hidden>' +
        '<label class="field"><span>직접 입력</span><input type="number" id="banCustomValue" min="1" max="43200" step="1" value="60" /></label>' +
        '<label class="field"><span>단위</span><select id="banCustomUnit" class="input"><option value="min">분</option><option value="hour">시간</option></select></label>' +
      '</div>' +
      '<label class="field"><span>사유 (필수)</span><input type="text" id="banReason" maxlength="200" placeholder="예) 반복적인 부적절한 퀴즈 게시" /></label>' +
      '<p class="mod-err" id="banErr" role="alert"></p>' +
      '<div class="modal-foot"><button class="btn btn-sm btn-ghost" id="banCancel" type="button">취소</button><button class="btn btn-sm btn-danger" id="banApply" type="button">차단</button></div>'
    );
    const presetEl = $('#banPreset', m), customRow = $('#banCustomRow', m);
    presetEl.addEventListener('change', () => { customRow.hidden = presetEl.value !== 'custom'; });
    $('#banCancel', m).addEventListener('click', Q.closeModal);
    $('#banApply', m).addEventListener('click', async () => {
      let minutes = 0;
      if (presetEl.value === 'custom') {
        const v = clampInt($('#banCustomValue', m).value, 1, 43200);
        minutes = $('#banCustomUnit', m).value === 'hour' ? v * 60 : v;
      } else minutes = Number(presetEl.value);
      const reason = String($('#banReason', m).value || '').trim().slice(0, 200);
      if (!reason) { $('#banErr', m).textContent = '사유를 입력해 주세요'; return; }
      try {
        const now = Date.now();
        const rec = Object.assign(modOf(uid), {
          banned: true, banReason: reason, banBy: S.user.uid, banAt: now,
          banUntil: minutes > 0 ? now + minutes * 60000 : 0,
        });
        await commitModeration(uid, email, rec, 'ban.set', (minutes > 0 ? Q.fmtRemaining(minutes * 60000) : '영구') + ' · ' + reason);
        Q.closeModal();
        Q.toast('계정을 차단했어요', 'ok');
        if (after) await after(); else await renderUsers();
      } catch (e) { $('#banErr', m).textContent = '차단하지 못했어요: ' + ((e && e.message) || e); }
    });
  }

  async function clearTimeoutAction(uid, email) {
    try {
      await commitModeration(uid, email, Object.assign(modOf(uid), { timeoutUntil: 0, timeoutReason: '', timeoutBy: '', timeoutAt: 0 }), 'timeout.clear', '타임아웃 해제');
      Q.toast('타임아웃을 해제했어요', 'ok');
      await renderUsers();
    } catch (e) { toastErr('타임아웃 해제 실패', e); }
  }

  async function unbanAction(uid, email) {
    try {
      await commitModeration(uid, email, Object.assign(modOf(uid), { banned: false, banReason: '', banBy: '', banAt: 0, banUntil: 0 }), 'ban.clear', '차단 해제');
      Q.toast('차단을 해제했어요', 'ok');
      await renderUsers();
    } catch (e) { toastErr('차단 해제 실패', e); }
  }

  function onModAction(btn, sp, users) {
    const act = btn.dataset.modact;
    const uid = btn.dataset.uid;
    const email = btn.dataset.email || ((S.usersById || {})[uid] || {}).email || '';
    if (!uid) return;
    const after = async () => { await renderUsers(); };
    if (act === 'timeout') return timeoutDialog(uid, email, after);
    if (act === 'ban') return banDialog(uid, email, after);
    if (act === 'clearTimeout') return clearTimeoutAction(uid, email);
    if (act === 'unban') return unbanAction(uid, email);
  }

  async function renderUsers() {
    const host = $('#tab-users');
    if (!S.isAdmin && !(S.perms && S.perms.approveUsers)) { host.innerHTML = '<div class="empty-note">권한이 없어요</div>'; return; }
    host.innerHTML = '<div class="panel-head"><div><h1>✅ 회원가입 승인</h1><p class="muted small">가입하면 <strong>승인 대기</strong> 상태가 돼요. 승인해야 퀴즈를 만들거나 콘솔을 쓸 수 있어요.</p></div></div><div class="state-card" style="width:auto;padding:24px;"><span class="spinner"></span></div>';
    let sp = {}, users = {}, roles = {};
    let autoOn = false; let modVal = {};
    try {
      let spP;
      if (S.isAdmin) {
        spP = Q.fb.db.ref('signupPending').once('value').then((s) => s.val() || {});
      } else {
        // 부관리자는 /signupPending 전체 목록을 읽을 수 없다(admin 레코드 격리) →
        // uid 인덱스(signupQueue)로 목록만 받고, 일반 사용자 signupPending/{uid} 만 개별 조회한다.
        spP = Q.fb.db.ref('signupQueue').once('value').then(async (qSnap) => {
          const keys = Object.keys(qSnap.val() || {});
          const out = {};
          await Promise.all(keys.map(async (uid) => {
            try {
              const v = (await Q.fb.db.ref('signupPending/' + uid).once('value')).val();
              if (v) out[uid] = v;
            } catch (_) { /* 열람 불가 대상(관리자 등)은 조용히 제외 */ }
          }));
          return out;
        });
      }
      const [spVal, rolesSnap] = await Promise.all([
        spP,
        S.isAdmin ? Q.fb.db.ref('roles').once('value') : Promise.resolve(null),
      ]);
      sp = spVal || {};
      if (rolesSnap) roles = rolesSnap.val() || {};
      if (S.isAdmin) {
        users = (await Q.fb.db.ref('users').once('value')).val() || {};
        try { autoOn = (await Q.fb.db.ref('settings/autoApproveSignup').once('value')).val() === true; } catch (_) { autoOn = false; }
        try { modVal = (await Q.fb.db.ref('userModeration').once('value')).val() || {}; } catch (_) { modVal = {}; }
      }
    } catch (e) { toastErr('사용자 정보를 불러오지 못했어요', e); return; }
    S.rolesMap = roles; S.usersMap = users; S.usersById = users;
    S.autoApproveSignup = autoOn; S.moderationMap = modVal || {};

    const pendingList = Object.entries(sp).filter(([, v]) => v && v.status === 'pending' && v.deleted !== true).map(([uid, v]) => Object.assign({ uid }, v)).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const isSubOnly = !S.isAdmin;
    let html = '<div class="panel-head"><div><h1>✅ 회원가입 승인' + (isSubOnly ? '' : ' · 사용자 관리') + '</h1><p class="muted small">' +
      (isSubOnly ? '승인 권한을 받은 부관리자예요. 대기 중인 일반 사용자 가입만 승인/거부할 수 있어요 (관리자·부관리자 계정은 불가).' : '관리자는 승인/거부/대기 3단계 전환, 휴지통(soft delete)·복구, 타임아웃·차단을 다룰 수 있어요.') + '</p></div></div>';

    if (S.isAdmin) {
      html += autoApproveCardHtml(autoOn);
      html += modActiveCardHtml(Date.now());
      html += '<div class="card pad mod-card" id="accountLookupCard">' +
        '<h2 class="sec-title">🔎 계정 찾기 <span class="badge">이메일 · UID</span></h2>' +
        '<div class="row-wrap"><input type="text" id="acctLookup" class="input input-sm" placeholder="이메일 또는 UID" style="flex:1;min-width:220px;" aria-label="계정 찾기 이메일 또는 UID" />' +
        '<button class="btn btn-sm btn-primary" id="acctLookupBtn" type="button">찾기</button></div>' +
        '<div id="acctLookupResult" style="margin-top:10px;"></div>' +
      '</div>';
    }

    html += '<div class="card pad" style="margin-bottom:14px;"><h2 class="sec-title">⏳ 승인 대기 <span class="badge ' + (pendingList.length ? 'warn' : '') + '">' + pendingList.length + '명</span></h2>';
    if (!pendingList.length) html += '<p class="small muted">대기 중인 가입 신청이 없어요.</p>';
    else html += '<div class="queue-grid">' + pendingList.map((u) => {
      const adminTarget = Q.roleOf(roles[u.uid]) === 'admin';
      const queueOps = adminTarget
        ? '<span class="badge locked admin-lock-note" title="관리자 계정은 잠글 수 없어요">🔒 관리자 계정은 잠글 수 없어요</span>'
        : '<button class="btn btn-sm btn-ok" data-uact="approve" type="button">승인</button><button class="btn btn-sm btn-danger" data-uact="reject" type="button">거부</button>';
      return '<div class="queue-card card" data-uid="' + Q.esc(u.uid) + '"><div class="email">' + Q.esc(u.email || '(이메일 없음)') + '</div>' +
        '<div class="sub">이름 · ' + Q.esc(u.name || '—') + ' · 신청 ' + Q.fmtTs(u.createdAt) + '</div>' +
        '<div class="sub mono wrap-text">' + Q.esc(u.uid) + '</div>' +
        '<div class="row-wrap" style="margin-top:4px;">' + queueOps + '</div></div>';
    }).join('') + '</div>';
    html += '</div>';

    if (S.isAdmin) {
      const counts = { all: 0, pending: 0, approved: 0, rejected: 0, deleted: 0 };
      const allUsers = Object.entries(users).map(([uid, v]) => Object.assign({ uid }, v)).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      allUsers.forEach((u) => { counts.all++; if (u.deleted === true) counts.deleted++; else counts[u.status] = (counts[u.status] || 0) + 1; });
      const filtered = allUsers.filter((u) => {
        if (userFilter === 'all') return true;
        if (userFilter === 'deleted') return u.deleted === true;
        return u.deleted !== true && u.status === userFilter;
      });
      html += '<div class="card pad"><div class="sec-head"><h2 class="sec-title">👥 사용자 관리 <span class="badge">' + counts.all + '명</span></h2>' +
        '<div class="seg" id="userFilterSeg">' + [['all', '전체'], ['pending', '대기'], ['approved', '승인'], ['rejected', '거부'], ['deleted', '휴지통']].map(([k, l]) =>
          '<button class="seg-btn' + (userFilter === k ? ' active' : '') + '" data-ufilter="' + k + '" type="button">' + l + ' (' + (counts[k] || 0) + ')</button>').join('') + '</div></div>';
      html += '<div class="table-wrap"><table class="tbl"><thead><tr><th>이메일</th><th>상태</th><th>역할</th><th>가입</th><th>작업</th></tr></thead><tbody>' +
        filtered.map((u) => {
          const role = Q.roleOf(roles[u.uid]);
          const isDeleted = u.deleted === true;
          const stBadge = isDeleted ? '<span class="badge danger">휴지통</span>' : u.status === 'approved' ? '<span class="badge ok">승인됨</span>' : u.status === 'rejected' ? '<span class="badge danger">거부됨</span>' : '<span class="badge warn">대기</span>';
          const autoBadge = (!isDeleted && u.status === 'approved' && u.autoApproved === true) ? ' <span class="badge ok">자동 승인</span>' : '';
          const roleBadge = '<span class="badge ' + (role === 'admin' ? 'accent' : role === 'subadmin' ? 'warn' : '') + '">' + Q.esc(Q.ROLE_LABEL[role]) + '</span>';
          const isSelf = u.uid === S.user.uid;
          const isAdminTarget = role === 'admin';
          const ops = [];
          if (isAdminTarget) {
            // 관리자 계정은 잠글 수 없다: 거부/대기/휴지통 불가 (승인·복구만 가능)
            if (!isDeleted && u.status !== 'approved') ops.push('<button class="btn btn-xs btn-ok" data-uact="approve" data-uid="' + Q.esc(u.uid) + '" type="button">승인</button>');
            if (isDeleted) ops.push('<button class="btn btn-xs btn-ok" data-uact="restore" data-uid="' + Q.esc(u.uid) + '" type="button">복구</button>');
            ops.push('<span class="badge locked admin-lock-note" title="관리자 계정은 잠글 수 없어요">🔒 관리자 계정은 잠글 수 없어요</span>');
          } else if (!isDeleted) {
            if (u.status !== 'approved') ops.push('<button class="btn btn-xs btn-ok" data-uact="approve" data-uid="' + Q.esc(u.uid) + '" type="button">승인</button>');
            if (u.status !== 'rejected') ops.push('<button class="btn btn-xs btn-danger" data-uact="reject" data-uid="' + Q.esc(u.uid) + '" type="button">거부</button>');
            if (u.status !== 'pending') ops.push('<button class="btn btn-xs" data-uact="pending" data-uid="' + Q.esc(u.uid) + '" type="button">대기로</button>');
            if (!isSelf) ops.push('<button class="btn btn-xs btn-ghost" data-uact="softdelete" data-uid="' + Q.esc(u.uid) + '" type="button">휴지통</button>');
            if (isBanActive(modOf(u.uid), Date.now())) ops.push('<button class="btn btn-xs btn-ghost" data-modact="unban" data-uid="' + Q.esc(u.uid) + '" data-email="' + Q.esc(u.email || '') + '" type="button">차단 해제</button>');
            else ops.push('<button class="btn btn-xs btn-danger" data-modact="ban" data-uid="' + Q.esc(u.uid) + '" data-email="' + Q.esc(u.email || '') + '" type="button">⛔ 차단</button>');
            if (isTimeoutActive(modOf(u.uid), Date.now())) ops.push('<button class="btn btn-xs btn-ghost" data-modact="clearTimeout" data-uid="' + Q.esc(u.uid) + '" data-email="' + Q.esc(u.email || '') + '" type="button">타임아웃 해제</button>');
            else ops.push('<button class="btn btn-xs" data-modact="timeout" data-uid="' + Q.esc(u.uid) + '" data-email="' + Q.esc(u.email || '') + '" type="button">⏳ 타임아웃</button>');
          } else {
            ops.push('<button class="btn btn-xs btn-ok" data-uact="restore" data-uid="' + Q.esc(u.uid) + '" type="button">복구</button>');
          }
          return '<tr class="' + (isDeleted ? 'deleted-row' : '') + '"><td><strong>' + Q.esc(u.email || '—') + '</strong>' + (u.name ? '<div class="small muted">' + Q.esc(u.name) + '</div>' : '') + '</td>' +
            '<td>' + stBadge + autoBadge + modBadgesHtml(u.uid) + '</td><td>' + roleBadge + '</td><td class="small muted">' + Q.fmtTs(u.createdAt) + '</td>' +
            '<td><div class="row-wrap">' + ops.join('') + '</div></td></tr>';
        }).join('') + '</tbody></table></div>' +
        '<p class="small muted" style="margin-top:10px;">🔒 역할 변경은 Firebase Console 에서만 가능해요. 삭제는 모두 soft delete라서 [휴지통] 필터에서 복구할 수 있어요. 관리자 계정은 차단·타임아웃할 수 없어요.</p></div>';
    } else {
      html += '<div class="notice small">승인이 반영되면 사용자의 승인 대기 화면이 자동으로 콘솔로 넘어가요. 이미 가입된 계정의 역할/삭제는 관리자만 다룰 수 있어요.</div>';
    }
    host.innerHTML = html;

    /* ── 자동 승인 토글 ── */
    const autoInput = $('#autoApproveToggle', host);
    if (autoInput) {
      autoInput.addEventListener('change', async () => {
        if (!S.isAdmin) { autoInput.checked = !autoInput.checked; return; }
        const next = autoInput.checked;
        autoInput.disabled = true;
        try {
          await Q.fb.db.ref('settings/autoApproveSignup').set(next);
          await Q.logAudit('settings.update', { actorRole: 'admin', detail: '회원가입 자동 승인 ' + (next ? 'ON' : 'OFF') });
          await Q.logModeration('autoApprove.toggle', { actorRole: S.role, detail: '회원가입 자동 승인 ' + (next ? '켜짐' : '꺼짐') });
          Q.toast(next ? '회원가입 자동 승인을 켰어요. 새 가입은 승인 없이 바로 이용해요.' : '회원가입 자동 승인을 껐어요. 이제 승인 후 이용해요.', 'ok');
          await renderUsers();
        } catch (e) {
          autoInput.checked = !next;
          autoInput.disabled = false;
          toastErr('자동 승인 설정을 저장하지 못했어요', e);
        }
      });
    }

    /* ── 계정 찾기 ── */
    const runLookup = (raw) => {
      const box = $('#acctLookupResult', host);
      if (!box) return;
      const q = String(raw === undefined ? ($('#acctLookup', host) ? $('#acctLookup', host).value : '') : raw).trim();
      lookupQuery = q;
      if (!q) { box.innerHTML = '<p class="small muted">이메일 또는 UID를 입력해 주세요.</p>'; return; }
      const uid = findUserUid(q);
      if (!uid) { box.innerHTML = '<p class="small muted">계정을 찾지 못했어요: <strong>' + Q.esc(q) + '</strong></p>'; return; }
      box.innerHTML = acctCardHtml(uid);
      box.querySelectorAll('[data-uact]').forEach((btn) => {
        btn.addEventListener('click', () => handleUserAction(btn.dataset.uact, btn.dataset.uid || (btn.closest('.queue-card') && btn.closest('.queue-card').dataset.uid), sp, users));
      });
      box.querySelectorAll('[data-modact]').forEach((btn) => btn.addEventListener('click', () => onModAction(btn, sp, users)));
    };
    const lookupBtn = $('#acctLookupBtn', host);
    if (lookupBtn) lookupBtn.addEventListener('click', () => runLookup());
    const lookupInp = $('#acctLookup', host);
    if (lookupInp) lookupInp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); runLookup(); } });
    if (lookupQuery) runLookup(lookupQuery);

    host.querySelectorAll('[data-uact]').forEach((btn) => {
      if (btn.closest('#acctLookupResult')) return; // lookup 결과는 runLookup 이 직접 바인딩한다(중복 방지)
      btn.addEventListener('click', () => handleUserAction(btn.dataset.uact, btn.dataset.uid || (btn.closest('.queue-card') && btn.closest('.queue-card').dataset.uid), sp, users));
    });
    host.querySelectorAll('[data-modact]').forEach((btn) => {
      if (btn.closest('#acctLookupResult')) return;
      btn.addEventListener('click', () => onModAction(btn, sp, users));
    });
    const seg = $('#userFilterSeg');
    if (seg) seg.addEventListener('click', (e) => { const b = e.target.closest('[data-ufilter]'); if (!b) return; userFilter = b.dataset.ufilter; renderUsers(); });
  }

  async function handleUserAction(action, uid, sp, users) {
    if (!uid) return;
    const spRec = sp[uid] || null;
    const userRec = (users && users[uid]) || null;
    const ts = Q.serverTs();
    const label = { approve: '승인', reject: '거부', pending: '승인 대기로 되돌리기', softdelete: '휴지통으로 보내기(soft delete)', restore: '복구' }[action];
    // 관리자 계정 격리: 비관리자도, 관리자도 admin-role 계정을 거부/대기/휴지통으로 잠글 수 없다.
    const targetRole = Q.roleOf((S.rolesMap && S.rolesMap[uid]) || null);
    if (targetRole === 'admin' && (action === 'reject' || action === 'pending' || action === 'softdelete')) {
      Q.toast('관리자 계정은 잠글 수 없어요', 'err');
      return;
    }
    if (action === 'softdelete') {
      if (!confirm('이 사용자를 휴지통으로 보낼까요?\n\nsoft delete 라서 deleted:true 로 보관되고 언제든 복구할 수 있어요.')) return;
    }
    try {
      if (!S.isAdmin) {
        // 부관리자: 승인/거부만, 대기 중 일반 사용자만, signupPending 데이터로 users 레코드 구성
        if (!spRec) throw new Error('승인 대기 정보를 찾지 못했어요');
        if (action !== 'approve' && action !== 'reject') throw new Error('부관리자는 승인/거부만 할 수 있어요');
        const newStatus = action === 'approve' ? 'approved' : 'rejected';
        const userNew = { email: spRec.email, name: spRec.name || '', status: newStatus, createdAt: spRec.createdAt, updatedAt: ts, deleted: spRec.deleted === true };
        await Q.fb.db.ref('users/' + uid).set(userNew);
        await Q.fb.db.ref('signupPending/' + uid).set({ email: spRec.email, name: spRec.name || '', status: newStatus, createdAt: spRec.createdAt, updatedAt: ts, deleted: spRec.deleted === true });
        await Q.logAudit(action === 'approve' ? 'user.approve' : 'user.reject', { actorRole: S.role, targetUid: uid, targetEmail: spRec.email || '', detail: '승인 대기 처리' });
      } else {
        // 관리자
        let freshUser = userRec;
        if (!freshUser) {
          const snap = await Q.fb.db.ref('users/' + uid).once('value');
          freshUser = snap.val();
        }
        if (!freshUser && spRec) {
          freshUser = { email: spRec.email, name: spRec.name || '', status: spRec.status || 'pending', createdAt: spRec.createdAt, updatedAt: ts, deleted: spRec.deleted === true };
        }
        if (!freshUser) throw new Error('사용자 정보를 찾지 못했어요');
        let rec;
        if (action === 'softdelete') {
          rec = Object.assign({}, freshUser, { deleted: true, deletedAt: ts, deletedBy: S.user.uid, updatedAt: ts });
        } else if (action === 'restore') {
          rec = Object.assign({}, freshUser, { deleted: false, updatedAt: ts });
        } else {
          rec = Object.assign({}, freshUser, { status: action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'pending', updatedAt: ts });
        }
        // 스키마에 필요한 필드만 남기기 (email/name/status/createdAt/updatedAt/deleted + 선택 deletedAt/By/autoApproved)
        const clean = { email: String(rec.email || '').slice(0, 160), name: String(rec.name || '').slice(0, 60), status: rec.status, createdAt: rec.createdAt || ts, updatedAt: ts, deleted: rec.deleted === true };
        if (rec.autoApproved === true) clean.autoApproved = true;
        if (clean.deleted) { clean.deletedAt = rec.deletedAt || ts; clean.deletedBy = rec.deletedBy || S.user.uid; }
        else if (rec.deletedAt && rec.deletedBy) { clean.deletedAt = rec.deletedAt; clean.deletedBy = rec.deletedBy; }
        await Q.fb.db.ref('users/' + uid).set(clean);
        if (spRec) {
          const spNew = { email: String(spRec.email || clean.email).slice(0, 160), name: String(spRec.name || clean.name).slice(0, 60), status: clean.status, createdAt: spRec.createdAt || clean.createdAt, updatedAt: ts, deleted: spRec.deleted === true };
          if (spNew.deleted) { spNew.deletedAt = spRec.deletedAt || ts; spNew.deletedBy = spRec.deletedBy || S.user.uid; }
          else if (spRec.deletedAt && spRec.deletedBy) { spNew.deletedAt = spRec.deletedAt; spNew.deletedBy = spRec.deletedBy; }
          await Q.fb.db.ref('signupPending/' + uid).set(spNew);
        }
        const ev = action === 'approve' ? 'user.approve' : action === 'reject' ? 'user.reject' : action === 'pending' ? 'user.pending' : action === 'softdelete' ? 'user.softdelete' : 'user.restore';
        await Q.logAudit(ev, { actorRole: 'admin', targetUid: uid, targetEmail: clean.email || '', detail: label });
        if (action === 'approve' || action === 'reject' || action === 'pending') {
          await Q.logModeration('status.flip', { actorRole: 'admin', targetUid: uid, targetEmail: clean.email || '', detail: label + ' (' + clean.status + ')' });
        }
      }
      Q.toast(label + ' 완료');
      await renderUsers();
    } catch (e) { toastErr(label + ' 실패', e); }
  }
  /* ═══════════════════════════════════════════════════════════════════════
     IP 접근 제어
     ═══════════════════════════════════════════════════════════════════════ */
  let ipQuizSel = '';
  function validIpInput(s) {
    s = String(s || '').trim();
    if (!s || s.length < 3 || s.length > 64) return false;
    return /^[0-9a-fA-F:.]+$/.test(s) && /[0-9]/.test(s) && (s.indexOf('.') >= 0 || s.indexOf(':') >= 0);
  }
  function ipEntryForWrite(existing, ip, note, ts, reason, expiresAt) {
    const rec = {
      ip: String(ip).slice(0, 64), note: String(note || '').slice(0, 80),
      reason: String(reason || '').slice(0, 200), expiresAt: Math.max(0, Number(expiresAt) || 0),
      deleted: false, createdAt: existing && existing.createdAt ? existing.createdAt : ts, updatedAt: ts,
    };
    return rec;
  }
  function ipExpiredLabel(en) {
    const until = Number(en.expiresAt || 0);
    if (!until) return '';
    return until > Date.now() ? '만료 ' + Q.fmtTsFull(until) : '만료됨 (' + Q.fmtTsFull(until) + ')';
  }

  async function renderIp() {
    const host = $('#tab-ip');
    if (!(S.isAdmin || (S.perms && S.perms.manageIpRules))) { host.innerHTML = '<div class="empty-note">권한이 없어요</div>'; return; }
    host.innerHTML = '<div class="panel-head"><div><h1>🌐 IP 접근 제어</h1><p class="muted small">전역 허용/차단 목록과 퀴즈별 규칙, 비밀번호 실패 시도 제한을 관리해요. 목록에서 빼는 것도 soft delete(deleted:true)로 보관돼요.</p></div></div><div class="state-card" style="width:auto;padding:24px;"><span class="spinner"></span></div>';
    let rules = {}, sec = {}, quizzes = {};
    try {
      const [rSnap, sSnap] = await Promise.all([
        Q.fb.db.ref('ipRules').once('value'),
        Q.fb.db.ref('settings/security').once('value'),
      ]);
      rules = rSnap.val() || {}; sec = sSnap.val() || {};
      if (S.isAdmin) {
        const qSnap = await Q.fb.db.ref('quizzes').once('value').catch(() => null);
        if (qSnap) quizzes = qSnap.val() || {};
      } else {
        // 비관리자는 /quizzes 전체 목록을 읽을 수 없다 → 자기 소유 퀴즈만 선택 가능.
        try {
          const idx = (await Q.fb.db.ref('userQuizzes/' + S.user.uid).once('value')).val() || {};
          const pairs = await Promise.all(Object.keys(idx).map(async (id) => {
            try { return [id, (await Q.fb.db.ref('quizzes/' + id).once('value')).val()]; } catch (_) { return [id, null]; }
          }));
          pairs.forEach(([id, v]) => { if (v) quizzes[id] = v; });
        } catch (_) {}
      }
    } catch (e) { toastErr('IP 설정을 불러오지 못했어요', e); return; }
    const g = rules.global || {};
    const mode = g.mode || 'off';
    const allowList = Object.entries(g.allow || {}).filter(([, v]) => v && v.deleted !== true).map(([k, v]) => Object.assign({ key: k }, v));
    const blockList = Object.entries(g.block || {}).filter(([, v]) => v && v.deleted !== true).map(([k, v]) => Object.assign({ key: k }, v));

    const listHtml = (scope, listName, entries) => {
      const title = listName === 'allow' ? '✅ 허용 목록' : '⛔ 차단 목록';
      return '<div class="card pad"><h2 class="sec-title">' + title + ' <span class="badge">' + entries.length + '개</span></h2>' +
        '<div class="list-box" data-scope="' + scope + '" data-list="' + listName + '">' +
        (entries.length ? entries.map((en) =>
          '<div class="list-item" data-ipkey="' + Q.esc(en.key) + '"><span class="ip">' + Q.esc(en.ip) + '</span>' +
          (en.note ? '<span class="note">' + Q.esc(en.note) + '</span>' : '') +
          (en.reason ? '<span class="note">사유 · ' + Q.esc(en.reason) + '</span>' : '') +
          (Number(en.expiresAt || 0) > 0 ? '<span class="badge ' + (Number(en.expiresAt) > Date.now() ? 'warn' : '') + '">' + Q.esc(ipExpiredLabel(en)) + '</span>' : '') +
          '<span class="grow"></span><span class="small muted">' + Q.fmtTs(en.createdAt) + '</span>' +
          '<button class="btn btn-xs btn-danger" data-ipact="softdelete" data-scope="' + scope + '" data-list="' + listName + '" data-ipkey="' + Q.esc(en.key) + '" type="button">목록에서 빼기</button></div>'
        ).join('') : '<p class="small muted">비어 있어요.</p>') + '</div>' +
        '<div class="row-wrap" style="margin-top:10px;">' +
        '<input type="text" class="input input-sm" data-ipinput="' + scope + ':' + listName + '" placeholder="IP 주소 (예: 203.0.113.7)" style="flex:1;min-width:150px;" />' +
        '<input type="text" class="input input-sm" data-ipnote="' + scope + ':' + listName + '" placeholder="메모 (선택)" style="flex:1;min-width:110px;" />' +
        '<input type="text" class="input input-sm" data-ipreason="' + scope + ':' + listName + '" placeholder="사유 (선택)" style="flex:1;min-width:110px;" />' +
        '<select class="input input-sm" data-ipexpiry="' + scope + ':' + listName + '" aria-label="차단 만료 기간">' +
          '<option value="0">영구 / 만료 없음</option><option value="60">1시간</option><option value="1440">24시간</option><option value="10080">7일</option></select>' +
        '<button class="btn btn-sm" data-ipact="add" data-scope="' + scope + '" data-list="' + listName + '" type="button">+ 추가</button></div></div>';
    };

    let html = '<div class="card pad stack-gap"><h2 class="sec-title">🌍 전역 모드</h2>' +
      '<div class="row-wrap"><select id="ipGlobalMode" class="input input-sm">' +
      [['off', '제한 없음 (off)'], ['allow', '허용 목록에 있는 IP만 (allow)'], ['block', '차단 목록에 있는 IP 차단 (block)']].map(([v, l]) => '<option value="' + v + '"' + (mode === v ? ' selected' : '') + '>' + l + '</option>').join('') +
      '</select><button class="btn btn-sm btn-primary" id="ipModeSave" type="button">모드 저장</button>' +
      '<span class="badge ' + (mode === 'off' ? '' : mode === 'allow' ? 'warn' : 'danger') + '" id="ipModeBadge">현재: ' + Q.esc(mode) + '</span></div>' +
      '<p class="small muted">모드는 <code>ipRules/global/mode</code> 에 저장돼요. /play/ 는 접속 즉시 자기 IP의 해시 키로 이 목록만 정확히 확인해요(전체 목록 조회 불가).</p></div>';
    html += '<div class="grid-2" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px;margin-top:14px;">' +
      listHtml('global', 'allow', allowList) + listHtml('global', 'block', blockList) + '</div>';

    // 실패 시도 제한
    html += '<div class="card pad stack-gap" style="margin-top:14px;"><h2 class="sec-title">🔢 비밀번호 실패 시도 제한</h2>' +
      '<div class="field-row" style="max-width:520px;"><label class="field"><span>최대 실패 횟수 (1~100)</span><input type="number" id="ipMaxFail" min="1" max="100" step="1" value="' + (Number(sec.maxFailedPasswordAttempts) || 5) + '" /></label>' +
      '<label class="field"><span>측정 시간 (분, 1~1440)</span><input type="number" id="ipFailWindow" min="1" max="1440" step="1" value="' + (Number(sec.failedWindowMinutes) || 10) + '" /></label></div>' +
      '<div class="row-wrap"><button class="btn btn-sm btn-primary" id="ipSecSave" type="button">제한 저장</button><span class="small muted">같은 IP에서 실패가 이 횟수를 넘으면 제한 시간 동안 비밀번호 입력이 잠겨요.</span></div></div>';

    // 퀴즈별
    const quizIds = Object.keys(quizzes);
    if (!ipQuizSel && quizIds.length) ipQuizSel = quizIds[0];
    const qSel = quizzes[ipQuizSel];
    const qRules = (rules.quizzes && rules.quizzes[ipQuizSel]) || {};
    const qAllow = Object.entries(qRules.allow || {}).filter(([, v]) => v && v.deleted !== true).map(([k, v]) => Object.assign({ key: k }, v));
    const qBlock = Object.entries(qRules.block || {}).filter(([, v]) => v && v.deleted !== true).map(([k, v]) => Object.assign({ key: k }, v));
    html += '<div class="card pad stack-gap" style="margin-top:14px;"><h2 class="sec-title">🎯 퀴즈별 IP 규칙</h2>' +
      (quizIds.length ? '<div class="row-wrap"><select id="ipQuizSelect" class="input input-sm">' + quizIds.map((id) => '<option value="' + Q.esc(id) + '"' + (id === ipQuizSel ? ' selected' : '') + '>' + Q.esc((quizzes[id] && quizzes[id].title) || id) + '</option>').join('') + '</select>' +
        (qSel ? '<span class="badge">모드: ' + Q.esc(qSel.ipMode || 'global') + '</span>' : '') + '</div>' +
        (ipQuizSel ? '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px;">' + listHtml('quiz:' + ipQuizSel, 'allow', qAllow) + listHtml('quiz:' + ipQuizSel, 'block', qBlock) + '</div>' : '')
        : '<p class="small muted">등록된 퀴즈가 없어요.</p>') +
      '<p class="small muted">퀴즈의 모드(<code>global</code> · <code>allow</code> · <code>block</code>)는 퀴즈 편집기의 <strong>IP 규칙 모드</strong>에서 바꿔요.</p></div>';

    host.innerHTML = html;

    $('#ipModeSave').addEventListener('click', async () => {
      const val = $('#ipGlobalMode').value;
      try {
        await Q.fb.db.ref('ipRules/global/mode').set(val);
        await Q.logAudit('ip.update', { actorRole: S.role, detail: '전역 IP 모드 → ' + val });
        Q.toast('전역 IP 모드를 저장했어요');
        renderIp();
      } catch (e) { toastErr('모드 저장 실패', e); }
    });
    $('#ipSecSave').addEventListener('click', async () => {
      const ts = Q.serverTs();
      const rec = {
        maxFailedPasswordAttempts: clampInt($('#ipMaxFail').value, 1, 100),
        failedWindowMinutes: clampInt($('#ipFailWindow').value, 1, 1440),
        updatedAt: ts,
      };
      try {
        await Q.fb.db.ref('settings/security').set(rec);
        await Q.logAudit('settings.update', { actorRole: S.role, detail: '비밀번호 실패 제한 ' + rec.maxFailedPasswordAttempts + '회 / ' + rec.failedWindowMinutes + '분' });
        Q.toast('실패 시도 제한을 저장했어요');
        renderIp();
      } catch (e) { toastErr('제한 저장 실패', e); }
    });
    const qs = $('#ipQuizSelect');
    if (qs) qs.addEventListener('change', (e) => { ipQuizSel = e.target.value; renderIp(); });
    $$('[data-ipact]', host).forEach((btn) => {
      btn.addEventListener('click', async () => {
        const act = btn.dataset.ipact;
        const scope = btn.dataset.scope, list = btn.dataset.list;
        try {
          const ts = Q.serverTs();
          if (scope === 'global') {
            const basePath = 'ipRules/global/' + list;
            if (act === 'add') {
              const ip = ($('[data-ipinput="' + scope + ':' + list + '"]') || {}).value || '';
              const note = ($('[data-ipnote="' + scope + ':' + list + '"]') || {}).value || '';
              const reason = ($('[data-ipreason="' + scope + ':' + list + '"]') || {}).value || '';
              const expMin = Number(($('[data-ipexpiry="' + scope + ':' + list + '"]') || {}).value || 0);
              if (!validIpInput(ip)) { Q.toast('IP 주소 형식을 확인해 주세요 (예: 203.0.113.7 / 2001:db8::1)', 'err'); return; }
              const key = Q.ipKey(ip);
              if (!key) { Q.toast('IP 를 해석하지 못했어요', 'err'); return; }
              const existing = (await Q.fb.db.ref(basePath + '/' + key).once('value')).val();
              if (existing && existing.deleted !== true) { Q.toast('이미 목록에 있어요', 'err'); return; }
              const expiresAt = expMin > 0 ? (Number(ts) || Date.now()) + expMin * 60000 : 0;
              if (existing && existing.deleted === true) {
                // soft delete 되었던 항목은 되살리기(restore)로 처리
                await Q.fb.db.ref(basePath + '/' + key).set(ipEntryForWrite(existing, ip, note, ts, reason, expiresAt));
              } else {
                await Q.fb.db.ref(basePath + '/' + key).set(ipEntryForWrite(null, ip, note, ts, reason, expiresAt));
              }
              await Q.logAudit('ip.update', { actorRole: S.role, detail: list + ' 목록에 ' + ip + ' 추가' + (expMin > 0 ? ' (' + expMin + '분 만료)' : '') });
              if (list === 'block') await Q.logModeration('ipban.set', { actorRole: S.role, targetIp: ip, detail: (expMin > 0 ? Q.fmtRemaining(expMin * 60000) + ' · ' : '영구 · ') + (reason || '사유 없음') });
              Q.toast('추가했어요');
            } else if (act === 'softdelete') {
              const key = btn.dataset.ipkey;
              const cur = (await Q.fb.db.ref(basePath + '/' + key).once('value')).val();
              if (!cur) return;
              if (!confirm('이 IP를 ' + (list === 'allow' ? '허용' : '차단') + ' 목록에서 뺄까요? (soft delete — 기록은 남아요)')) return;
              const rec = { ip: cur.ip, note: cur.note || '', reason: cur.reason || '', expiresAt: Number(cur.expiresAt || 0), deleted: true, createdAt: cur.createdAt, updatedAt: ts, deletedAt: ts, deletedBy: S.user.uid };
              await Q.fb.db.ref(basePath + '/' + key).set(rec);
              await Q.logAudit('ip.update', { actorRole: S.role, detail: list + ' 목록에서 ' + cur.ip + ' soft delete' });
              if (list === 'block') await Q.logModeration('ipban.clear', { actorRole: S.role, targetIp: cur.ip, detail: 'IP 차단 해제' });
              Q.toast('목록에서 뺐어요 (soft delete)');
            }
          } else if (scope.indexOf('quiz:') === 0) {
            const quizId = scope.slice(5);
            const basePath = 'ipRules/quizzes/' + quizId + '/' + list;
            if (act === 'add') {
              const ip = ($('[data-ipinput="' + scope + ':' + list + '"]') || {}).value || '';
              const note = ($('[data-ipnote="' + scope + ':' + list + '"]') || {}).value || '';
              const reason = ($('[data-ipreason="' + scope + ':' + list + '"]') || {}).value || '';
              const expMin = Number(($('[data-ipexpiry="' + scope + ':' + list + '"]') || {}).value || 0);
              if (!validIpInput(ip)) { Q.toast('IP 주소 형식을 확인해 주세요', 'err'); return; }
              const key = Q.ipKey(ip);
              const existing = (await Q.fb.db.ref(basePath + '/' + key).once('value')).val();
              if (existing && existing.deleted !== true) { Q.toast('이미 목록에 있어요', 'err'); return; }
              const expiresAt = expMin > 0 ? (Number(ts) || Date.now()) + expMin * 60000 : 0;
              await Q.fb.db.ref(basePath + '/' + key).set(ipEntryForWrite(existing || null, ip, note, ts, reason, expiresAt));
              await Q.logAudit('ip.update', { actorRole: S.role, quizId: quizId, detail: '퀴즈 ' + list + ' 목록에 ' + ip + ' 추가' });
              Q.toast('추가했어요');
            } else if (act === 'softdelete') {
              const key = btn.dataset.ipkey;
              const cur = (await Q.fb.db.ref(basePath + '/' + key).once('value')).val();
              if (!cur) return;
              if (!confirm('이 IP를 퀴즈 목록에서 뺄까요? (soft delete)')) return;
              await Q.fb.db.ref(basePath + '/' + key).set({ ip: cur.ip, note: cur.note || '', reason: cur.reason || '', expiresAt: Number(cur.expiresAt || 0), deleted: true, createdAt: cur.createdAt, updatedAt: ts, deletedAt: ts, deletedBy: S.user.uid });
              await Q.logAudit('ip.update', { actorRole: S.role, quizId: quizId, detail: '퀴즈 ' + list + ' 목록에서 ' + cur.ip + ' soft delete' });
              Q.toast('목록에서 뺐어요 (soft delete)');
            }
          }
          await renderIp();
        } catch (e) { toastErr('IP 규칙 저장 실패', e); }
      });
    });
  }

  /* ═══════════════════════════════════════════════════════════════════════
     접속 로그 · 운영 기록
     ═══════════════════════════════════════════════════════════════════════ */
  const ACCESS_ORDER = Object.keys(Q.ACCESS_EVENTS);
  const AUDIT_ORDER = Object.keys(Q.AUDIT_EVENTS);
  const MOD_ORDER = Object.keys(Q.MOD_EVENTS);

  function stopLogListener() {
    if (logRef && logHandler) { try { logRef.off('value', logHandler); } catch (_) {} }
    logRef = null; logHandler = null;
  }

  async function renderLogs() {
    const host = $('#tab-logs');
    if (!(S.isAdmin || (S.perms && S.perms.viewLogs))) { host.innerHTML = '<div class="empty-note">권한이 없어요</div>'; return; }
    const sub = (S.logSub === 'audit' || S.logSub === 'moderation') ? S.logSub : 'access';
    S.logSub = sub;
    const isAccess = sub === 'access';
    const isMod = sub === 'moderation';
    const events = isAccess ? Q.ACCESS_EVENTS : (isMod ? Q.MOD_EVENTS : Q.AUDIT_EVENTS);
    const segBtn = (key, label) => '<button class="seg-btn' + (sub === key ? ' active' : '') + '" data-logsub="' + key + '" type="button">' + label + '</button>';
    host.innerHTML = '<div class="panel-head"><div><h1>📜 접속 · 운영 로그</h1><p class="muted small">접속/비밀번호/로그인 기록(accessLogs) · 운영 기록(auditLogs) · 제재 기록(moderationLogs — append-only, 수정·삭제 불가). 접속·운영 로그는 관리자만 soft delete 할 수 있어요.</p></div>' +
      '<div class="seg" id="logSubSeg">' + segBtn('access', '접속 로그') + segBtn('audit', '운영 기록') + segBtn('moderation', '제재 기록') + '</div></div>' +
      '<div class="card pad"><div class="filter-bar">' +
      '<label class="field"><span>이벤트</span><select id="lfEvent" class="input input-sm"><option value="">전체</option>' + Object.keys(events).map((k) => '<option value="' + k + '"' + (S.logFilter.event === k ? ' selected' : '') + '>' + Q.esc(events[k]) + ' (' + k + ')</option>').join('') + '</select></label>' +
      ((isAccess || isMod) ? '<label class="field"><span>IP</span><input id="lfIp" class="input input-sm" value="' + Q.esc(S.logFilter.ip) + '" placeholder="예: 203.0.113" /></label>' : '') +
      (!isMod ? '<label class="field"><span>퀴즈 ID</span><input id="lfQuiz" class="input input-sm" value="' + Q.esc(S.logFilter.quizId) + '" placeholder="quizId" /></label>' +
        '<label class="check-row" style="margin-bottom:8px;"><input type="checkbox" id="lfDel"' + (S.logFilter.includeDeleted ? ' checked' : '') + ' /> 삭제된 항목 포함</label>' : '') +
      '<button class="btn btn-sm" id="lfApply" type="button">필터 적용</button>' +
      '<button class="btn btn-sm btn-ghost" id="lfReload" type="button">새로고침</button></div>' +
      '<div id="logList" class="list-box"><span class="spinner"></span> <span class="small muted">로그를 불러오는 중…</span></div>' +
      '<p class="small muted" style="margin-top:10px;">최근 300개까지 실시간으로 표시해요. 행을 클릭하면 전체 상세가 펼쳐져요.' + (isMod ? ' 제재 기록은 추가 전용(append-only)이라 어떤 항목도 수정·삭제할 수 없어요.' : '') + '</p></div>';

    $$('#logSubSeg .seg-btn', host).forEach((b) => b.addEventListener('click', () => { S.logSub = b.dataset.logsub; S.logFilter.event = ''; renderLogs(); }));
    $('#lfApply').addEventListener('click', () => {
      S.logFilter.event = $('#lfEvent').value;
      const ipEl = $('#lfIp'); if (ipEl) S.logFilter.ip = ipEl.value.trim();
      const qEl = $('#lfQuiz'); if (qEl) S.logFilter.quizId = qEl.value.trim();
      const dEl = $('#lfDel'); if (dEl) S.logFilter.includeDeleted = dEl.checked;
      renderLogs();
    });
    $('#lfReload').addEventListener('click', () => renderLogs());
    ['lfEvent', 'lfDel'].filter((id) => $('#' + id)).forEach((id) => $('#' + id).addEventListener('change', () => $('#lfApply').click()));

    stopLogListener();
    const path = isAccess ? 'accessLogs' : (isMod ? 'moderationLogs' : 'auditLogs');
    logRef = Q.fb.db.ref(path).orderByKey().limitToLast(300);
    logHandler = (snap) => {
      const val = snap.val() || {};
      const rows = Object.entries(val).map(([id, v]) => Object.assign({ id }, v)).sort((a, b) => (b.ts || 0) - (a.ts || 0));
      drawLogs(rows, sub, events);
    };
    logRef.on('value', logHandler, (err) => {
      console.error('로그 구독 오류', err);
      const host2 = $('#logList');
      if (host2) host2.innerHTML = '<div class="notice danger small">로그를 불러오지 못했어요. 규칙 게시 여부와 권한을 확인해 주세요.</div>';
    });
  }

  function openIpBanDialog(ip, key, after) {
    const m = Q.openModal(
      '<div class="modal-head"><h2>⛔ IP 차단 · ' + Q.esc(ip) + '</h2></div>' +
      '<p class="small muted">지정한 기간 동안 이 IP는 /play/ 접속이 차단돼요. 만료 시각이 지나면 자동으로 풀려요.</p>' +
      '<label class="field"><span>기간</span><select id="ipBanMin" class="input">' +
        '<option value="60">1시간</option><option value="1440" selected>24시간</option><option value="10080">7일</option><option value="0">영구</option>' +
      '</select></label>' +
      '<label class="field"><span>사유 (선택)</span><input type="text" id="ipBanReason" maxlength="200" placeholder="예) 비밀번호 반복 시도" /></label>' +
      '<p class="mod-err" id="ipBanErr" role="alert"></p>' +
      '<div class="modal-foot"><button class="btn btn-sm btn-ghost" id="ipBanCancel" type="button">취소</button><button class="btn btn-sm btn-danger" id="ipBanApply" type="button">IP 차단</button></div>'
    );
    $('#ipBanCancel', m).addEventListener('click', Q.closeModal);
    $('#ipBanApply', m).addEventListener('click', async () => {
      try {
        const ts = Q.serverTs();
        const expMin = Number($('#ipBanMin', m).value || 0);
        const reason = String($('#ipBanReason', m).value || '').trim().slice(0, 200);
        const existing = (await Q.fb.db.ref('ipRules/global/block/' + key).once('value')).val();
        if (existing && existing.deleted !== true) { Q.closeModal(); Q.toast('이미 차단 목록에 있어요'); return; }
        const expiresAt = expMin > 0 ? (Number(ts) || Date.now()) + expMin * 60000 : 0;
        await Q.fb.db.ref('ipRules/global/block/' + key).set(ipEntryForWrite(existing || null, ip, '로그에서 차단', ts, reason, expiresAt));
        await Q.logAudit('ip.update', { actorRole: S.role, detail: '로그에서 ' + ip + ' 차단 목록 추가' });
        await Q.logModeration('ipban.set', { actorRole: S.role, targetIp: ip, detail: (expMin > 0 ? Q.fmtRemaining(expMin * 60000) + ' · ' : '영구 · ') + (reason || '사유 없음') });
        Q.closeModal();
        Q.toast('IP를 차단 목록에 추가했어요');
        if (after) await after();
      } catch (err) { const e = $('#ipBanErr', m); if (e) e.textContent = 'IP 차단 실패: ' + ((err && err.message) || err); }
    });
  }

  function drawLogs(rows, sub, events) {
    const host = $('#logList');
    if (!host) return;
    const isAccess = sub === 'access';
    const isMod = sub === 'moderation';
    const f = S.logFilter;
    let list = rows.filter((r) => {
      if (f.event && r.event !== f.event) return false;
      if (!isMod && f.quizId && String(r.quizId || '').indexOf(f.quizId) < 0) return false;
      if (isAccess && f.ip && String(r.ip || '').indexOf(f.ip) < 0 && String(r.ip6 || '').indexOf(f.ip) < 0) return false;
      if (isMod && f.ip && String(r.targetIp || '').indexOf(f.ip) < 0) return false;
      if (!isMod && !f.includeDeleted && r.deleted === true) return false;
      return true;
    });
    if (!list.length) { host.innerHTML = '<p class="small muted">조건에 맞는 로그가 없어요.</p>'; return; }
    const canIpManage = S.isAdmin || (S.perms && S.perms.manageIpRules === true);
    host.innerHTML = list.slice(0, 200).map((r) => {
      const evLabel = events[r.event] || r.event;
      const del = r.deleted === true;
      const badgeCls = r.outcome === 'ok' ? 'ok' : r.outcome === 'fail' ? 'danger' : r.outcome === 'blocked' ? 'danger' : '';
      if (isAccess) {
        const deviceSummary = (r.screenW || 0) + '×' + (r.screenH || 0) + ' · ' + (r.refreshHz || 0) + 'Hz · ' + (r.orientation || '—') + ' · DPR ' + (r.dpr || 0);
        const detail = '<div class="log-detail" hidden>' +
          '<span><b>JSON</b>' + Q.esc(JSON.stringify({ event: r.event, outcome: r.outcome, reason: r.reason, quizId: r.quizId, uid: r.uid, email: r.email, role: r.role })) + '</span>' +
          '<span><b>IP</b>' + Q.esc(r.ip || '—') + (r.ip6 ? ' / ' + Q.esc(r.ip6) : '') + '</span><span><b>ipKey</b>' + Q.esc(r.ipKey || '—') + '</span>' +
          '<span><b>해상도</b>screen ' + Q.esc(r.screenW) + '×' + Q.esc(r.screenH) + ' · inner ' + Q.esc(r.innerW) + '×' + Q.esc(r.innerH) + '</span>' +
          '<span><b>물리 픽셀(추정)</b>' + Q.esc(r.physW) + '×' + Q.esc(r.physH) + ' · DPR ' + Q.esc(r.dpr) + '</span>' +
          '<span><b>화면비</b>' + Q.esc(r.aspect || '—') + ' · ' + Q.esc(r.orientation || '—') + '</span>' +
          '<span><b>주사율(추정)</b>' + Q.esc(r.refreshHz || 0) + ' Hz</span>' +
          '<span><b>언어/시간대</b>' + Q.esc(r.lang || '—') + ' · ' + Q.esc(r.tz || '—') + '</span>' +
          '<span><b>네트워크</b>' + Q.esc(r.netType || '—') + ' · downlink ' + Q.esc(r.downlink || 0) + '</span>' +
          '<span><b>플랫폼</b>' + Q.esc(r.platform || '—') + '</span>' +
          '<span style="grid-column:1/-1;"><b>UA</b>' + Q.esc(r.ua || '—') + '</span>' +
          '<span style="grid-column:1/-1;"><b>Referrer</b>' + Q.esc(r.referrer || '—') + '</span>' +
          '</div>';
        return '<div class="log-card' + (del ? ' deleted' : '') + '" data-log-id="' + Q.esc(r.id) + '" data-log-kind="access">' +
          '<div class="log-card-head"><span class="badge ' + (r.event && r.event.indexOf('password.fail') >= 0 || r.event === 'play.blocked' || r.event === 'auth.login.fail' ? 'danger' : 'accent') + '">' + Q.esc(evLabel) + '</span>' +
          (r.outcome && r.outcome !== 'none' ? '<span class="badge ' + badgeCls + '">' + Q.esc(r.outcome) + '</span>' : '') +
          (r.quizId ? '<span class="badge">quiz ' + Q.esc(r.quizId) + '</span>' : '') +
          (del ? '<span class="badge danger">soft deleted</span>' : '') +
          '<span class="time">' + Q.fmtTsFull(r.ts) + '</span></div>' +
          '<div class="line">' + Q.esc(r.email || r.uid || '익명') + (r.role ? ' (' + Q.esc(Q.ROLE_LABEL[r.role] || r.role) + ')' : '') + ' · IP ' + Q.esc(r.ip || '—') + (r.ip6 ? ' / ' + Q.esc(r.ip6) : '') + (r.reason ? ' · ' + Q.esc(r.reason) : '') + '</div>' +
          '<div class="line muted">' + Q.esc(deviceSummary) + '</div>' + detail +
          '<div class="row-wrap"><button class="btn btn-xs btn-ghost" data-logact="toggle" type="button">상세 보기</button>' +
          (S.isAdmin && !del ? '<button class="btn btn-xs btn-danger" data-logact="softdelete" data-log-kind="access" type="button">soft 삭제</button>' : '') +
          (canIpManage && r.ip && !del ? '<button class="btn btn-xs" data-logact="blockip" data-ip="' + Q.esc(r.ip) + '" data-ipkey="' + Q.esc(r.ipKey || '') + '" type="button">이 IP 차단</button>' : '') +
          '</div></div>';
      }
      if (isMod) {
        const detail = '<div class="log-detail" hidden>' +
          '<span><b>actorUid</b>' + Q.esc(r.actorUid || '—') + '</span><span><b>actorRole</b>' + Q.esc(Q.ROLE_LABEL[r.actorRole] || r.actorRole || '—') + '</span>' +
          '<span><b>targetUid</b>' + Q.esc(r.targetUid || '—') + '</span><span><b>targetEmail</b>' + Q.esc(r.targetEmail || '—') + '</span>' +
          '<span><b>targetIp</b>' + Q.esc(r.targetIp || '—') + '</span>' +
          '<span style="grid-column:1/-1;"><b>detail</b>' + Q.esc(r.detail || '—') + '</span></div>';
        return '<div class="log-card" data-log-id="' + Q.esc(r.id) + '" data-log-kind="moderation">' +
          '<div class="log-card-head"><span class="badge ' + (r.event === 'ban.set' || r.event === 'ipban.set' || r.event === 'autoApprove.toggle' ? 'warn' : 'accent') + '">' + Q.esc(evLabel) + '</span>' +
          '<span class="badge ' + (r.outcome === 'fail' ? 'danger' : 'ok') + '">' + Q.esc(r.outcome) + '</span>' +
          '<span class="badge locked">🔒 append-only</span>' +
          '<span class="time">' + Q.fmtTsFull(r.ts) + '</span></div>' +
          '<div class="line">' + Q.esc(r.actorEmail || r.actorUid || '—') + ' (' + Q.esc(Q.ROLE_LABEL[r.actorRole] || r.actorRole || '—') + ')' +
          (r.targetEmail || r.targetUid ? ' → ' + Q.esc(r.targetEmail || r.targetUid) : '') + (r.targetIp ? ' → IP ' + Q.esc(r.targetIp) : '') + '</div>' +
          '<div class="line muted">' + Q.esc(r.detail || '') + '</div>' + detail +
          '<div class="row-wrap"><button class="btn btn-xs btn-ghost" data-logact="toggle" type="button">상세 보기</button></div></div>';
      }
      // audit
      const detail = '<div class="log-detail" hidden>' +
        '<span><b>actorUid</b>' + Q.esc(r.actorUid || '—') + '</span><span><b>targetUid</b>' + Q.esc(r.targetUid || '—') + '</span>' +
        '<span><b>targetEmail</b>' + Q.esc(r.targetEmail || '—') + '</span><span><b>quizId</b>' + Q.esc(r.quizId || '—') + '</span>' +
        '<span style="grid-column:1/-1;"><b>detail</b>' + Q.esc(r.detail || '—') + '</span></div>';
      return '<div class="log-card' + (del ? ' deleted' : '') + '" data-log-id="' + Q.esc(r.id) + '" data-log-kind="audit">' +
        '<div class="log-card-head"><span class="badge ' + (r.event === 'quiz.export' ? 'warn' : 'accent') + '">' + Q.esc(evLabel) + '</span>' +
        '<span class="badge ' + (r.outcome === 'fail' ? 'danger' : 'ok') + '">' + Q.esc(r.outcome) + '</span>' +
        (r.quizId ? '<span class="badge">quiz ' + Q.esc(r.quizId) + '</span>' : '') +
        (del ? '<span class="badge danger">soft deleted</span>' : '') +
        '<span class="time">' + Q.fmtTsFull(r.ts) + '</span></div>' +
        '<div class="line">' + Q.esc(r.actorEmail || r.actorUid || '—') + ' (' + Q.esc(Q.ROLE_LABEL[r.actorRole] || r.actorRole || '—') + ')' + (r.targetEmail ? ' → ' + Q.esc(r.targetEmail) : '') + '</div>' +
        '<div class="line muted">' + Q.esc(r.detail || '') + '</div>' + detail +
        '<div class="row-wrap"><button class="btn btn-xs btn-ghost" data-logact="toggle" type="button">상세 보기</button>' +
        (S.isAdmin && !del ? '<button class="btn btn-xs btn-danger" data-logact="softdelete" data-log-kind="audit" type="button">soft 삭제</button>' : '') +
        '</div></div>';
    }).join('');

    host.querySelectorAll('[data-logact]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const card = btn.closest('.log-card');
        const act = btn.dataset.logact;
        const id = card.dataset.logId;
        const kind = card.dataset.logKind;
        if (act === 'toggle') {
          const d = card.querySelector('.log-detail');
          if (d) d.hidden = !d.hidden;
          btn.textContent = (d && !d.hidden) ? '상세 접기' : '상세 보기';
          return;
        }
        if (act === 'softdelete') {
          if (!S.isAdmin) return;
          if (!confirm('이 로그를 soft delete 할까요? (deleted:true 로 보관 · [삭제된 항목 포함]에서 다시 볼 수 있어요)')) return;
          try {
            const ref = Q.fb.db.ref((kind === 'access' ? 'accessLogs' : 'auditLogs') + '/' + id);
            const cur = (await ref.once('value')).val();
            if (!cur) return;
            const ts = Q.serverTs();
            await ref.set(Object.assign({}, cur, { deleted: true, deletedAt: ts, deletedBy: S.user.uid }));
            Q.toast('로그를 soft delete 했어요');
          } catch (err) { toastErr('로그 soft 삭제 실패', err); }
          return;
        }
        if (act === 'blockip') {
          const ip = btn.dataset.ip;
          const key = btn.dataset.ipkey || Q.ipKey(ip);
          openIpBanDialog(ip, key, async () => { renderLogs(); });
        }
      });
    });
  }
  /* ═══════════════════════════════════════════════════════════════════════
     📡 실시간 원격 제어 — liveSessions / remoteCommands
     · admin(고정 ON) 또는 remoteControl 이 켜진 승인된 부관리자만 탭 표시 + 규칙 허용.
     · 원격 명령은 append-only remoteCommands/{sessionId}/{cmdId} 에 쓰고,
       /play/ 클라이언트가 실시간으로 구독해 즉시 적용한다.
     ═══════════════════════════════════════════════════════════════════════ */
  const RC_STALE_MS = 45000;
  const RC_FX = [
    { id: 'mic-drop', label: '🎤 마이크 떨어뜨리기' },
    { id: 'curtain', label: '🎭 커튼 쳐지기' },
    { id: 'curtain-open', label: '🎭 커튼 열기' },
    { id: 'bubbles', label: '🫧 방울 올라오기' },
    { id: 'confetti', label: '🎉 컨페티 폭죽' },
    { id: 'applause', label: '👏 박수 · 응원' },
  ];
  const RC_CMD_TYPES = ['prev', 'next', 'goto', 'reveal', 'hide', 'toggleReveal', 'fx', 'clearFx', 'cover', 'end'];
  let remoteRef = null, remoteHandler = null;

  function canRemoteControl() {
    return !!(S.isAdmin || (S.role === 'subadmin' && S.perms && S.perms.remoteControl === true && !amModerated()));
  }
  function rcActive(s, now) {
    if (!s) return false;
    if (s.active === false) return false;
    return (now - (Number(s.lastSeen) || 0)) <= RC_STALE_MS;
  }
  function rcOwnerText(s) {
    const u = S.usersMap && S.usersMap[s.ownerUid];
    if (u && u.email) return u.email + (u.name ? ' (' + u.name + ')' : '');
    return s.ownerLabel || s.ownerUid || '알 수 없음';
  }
  function rcViewerText(s) {
    if (s.viewerUid) {
      const base = s.viewerEmail || s.viewerName || s.viewerUid;
      return (s.viewerName && s.viewerEmail) ? base + ' (' + s.viewerName + ')' : base;
    }
    return '비로그인 (게스트)';
  }
  function rcSlideLabels(s) {
    try { const a = JSON.parse(s.slideLabels || '[]'); return Array.isArray(a) ? a : []; } catch (_) { return []; }
  }
  function rcCmdLabel(type, extra) {
    extra = extra || {};
    const map = { prev: '◀ 이전 슬라이드', next: '다음 슬라이드 ▶', cover: '처음(표지)', end: '엔딩', reveal: '정답 보기', hide: '정답 숨기기', toggleReveal: '정답 토글', clearFx: '효과 지우기' };
    if (type === 'goto') return '슬라이드 ' + ((Number(extra.slideIndex) || 0) + 1) + '로 이동';
    if (type === 'fx') { const f = RC_FX.find((x) => x.id === extra.fx); return '효과 · ' + (f ? f.label : String(extra.fx || '')); }
    return map[type] || type;
  }
  function stopRemoteListener() {
    if (remoteRef && remoteHandler) { try { remoteRef.off('value', remoteHandler); } catch (_) {} }
    remoteRef = null; remoteHandler = null;
  }
  function attachRemoteListener() {
    if (remoteRef || !canRemoteControl()) return;
    try {
      remoteRef = Q.fb.db.ref('liveSessions');
      remoteHandler = (snap) => {
        S.remoteSessions = snap.val() || {};
        drawRemote();
      };
      remoteRef.on('value', remoteHandler, () => {
        const list = $('#remoteList');
        if (list) list.innerHTML = '<div class="notice danger small">실시간 세션 목록을 불러오지 못했어요. 규칙 게시 여부와 권한을 확인해 주세요.</div>';
      });
    } catch (_) {}
  }
  async function renderRemote() {
    const host = $('#tab-remote');
    if (!host) return;
    stopRemoteListener();
    if (!canRemoteControl()) {
      host.innerHTML = '<div class="empty-note">📡 실시간 원격 제어 권한이 없어요. 관리자가 <strong>권한 관리 → 실시간 원격 제어</strong>를 켜면 사용할 수 있어요.</div>';
      return;
    }
    try { await ensureManifest(); } catch (_) {}
    host.innerHTML =
      '<div class="panel-head"><div><h1>📡 실시간 원격 제어</h1><p class="muted small">지금 <code>/play/</code> 로 열려 있는 송출 화면에 실시간으로 연결돼요. 클라이언트를 선택해 슬라이드를 넘기거나 정답을 공개하고, FX 애니메이션(마이크 드롭 · 커튼 · 방울 · 컨페티 · 박수)을 보낼 수 있어요. 접속이 끈기거나 45초 이상 하트비트가 없으면 목록에서 사라져요.</p></div>' +
      '<div class="row-wrap"><label class="check-row" style="margin-bottom:0;"><input type="checkbox" id="remotePeekInactive"' + (S.remotePeekInactive ? ' checked' : '') + ' /> 최근 비활성 클라이언트 보기</label><button class="btn btn-sm btn-ghost" id="remoteReloadBtn" type="button">새로고침</button></div></div>' +
      '<div class="remote-summary small muted" id="remoteSummary">연결된 클라이언트를 찾는 중…</div>' +
      '<div class="remote-layout">' +
        '<div class="remote-list" id="remoteList"></div>' +
        '<div class="remote-panel-host" id="remotePanelHost"></div>' +
      '</div>';
    const peek = $('#remotePeekInactive');
    if (peek) peek.addEventListener('change', () => { S.remotePeekInactive = peek.checked; drawRemote(); });
    const rel = $('#remoteReloadBtn');
    if (rel) rel.addEventListener('click', () => { stopRemoteListener(); attachRemoteListener(); });
    attachRemoteListener();
    drawRemote();
  }
  function drawRemote() {
    if (!canRemoteControl()) return;
    const listHost = $('#remoteList');
    const panelHost = $('#remotePanelHost');
    const sum = $('#remoteSummary');
    if (!listHost || !panelHost) return;
    const now = Date.now();
    const all = Object.entries(S.remoteSessions || {}).map(([id, v]) => Object.assign({ sessionId: id }, v || {}));
    const activeList = all.filter((s) => rcActive(s, now)).sort((a, b) => (Number(b.joinedAt) || 0) - (Number(a.joinedAt) || 0));
    const inactiveList = all.filter((s) => !rcActive(s, now)).sort((a, b) => (Number(b.lastSeen) || 0) - (Number(a.lastSeen) || 0));
    if (S.remoteSelected && !all.some((s) => s.sessionId === S.remoteSelected)) { S.remoteSelected = ''; S.remoteShowSlides = false; }
    const shown = S.remotePeekInactive ? activeList.concat(inactiveList) : activeList;
    if (sum) sum.textContent = '접속 중 ' + activeList.length + '대' + (inactiveList.length ? ' · 최근 비활성 ' + inactiveList.length + '대' + (S.remotePeekInactive ? '' : ' (체크하면 표시)') : '');
    if (!shown.length) {
      listHost.innerHTML = '<div class="empty-note">' + (S.remotePeekInactive ? '표시할 클라이언트가 없어요. /play/?q={퀴즈ID} 를 열면 자동으로 연결돼요.' : '지금 접속 중인 /play/ 클라이언트가 없어요. /play/?q={퀴즈ID} 를 열면 자동으로 연결돼요.') + '</div>';
    } else {
      listHost.innerHTML = shown.map((s) => {
        const on = rcActive(s, now);
        const slideTxt = (Number(s.slideCount) || 0) > 0 ? ((Number(s.slideIndex) || 0) + 1) + ' / ' + (Number(s.slideCount) || 0) : '—';
        return '<article class="remote-row card' + (on ? '' : ' inactive') + (S.remoteSelected === s.sessionId ? ' selected' : '') + '" data-session-id="' + Q.esc(s.sessionId) + '" data-active="' + (on ? '1' : '0') + '">' +
          '<div class="remote-row-head">' +
            '<span class="badge ' + (on ? 'ok' : '') + '" data-field="status">' + (on ? '🟢 접속 중' : '⚪ 비활성') + '</span>' +
            '<strong class="remote-quiz-title" data-field="quiz">' + Q.esc(s.quizTitle || '(제목 없음)') + '</strong>' +
            '<span class="badge accent" data-field="template">' + Q.esc(templateName(s.templateId)) + ' <code>' + Q.esc(s.templateId || '') + '</code></span>' +
            (s.hasPassword === true ? '<span class="badge warn">🔒 비밀번호</span>' : '') +
            '<span class="grow"></span>' +
            '<button class="btn btn-sm btn-primary" data-remote-open="1" type="button">' + (S.remoteSelected === s.sessionId ? '🎮 제어 중' : '🎮 원격 제어') + '</button>' +
          '</div>' +
          '<div class="remote-fields">' +
            '<span data-field="ip"><b>IP</b><code>' + Q.esc(s.ip || 'unknown') + '</code></span>' +
            '<span data-field="slide"><b>현재 슬라이드</b>' + Q.esc(slideTxt) + (s.revealed === true ? ' · 👁 정답 공개' : '') + '</span>' +
            '<span data-field="joined"><b>입장 시각</b>' + Q.esc(Q.fmtTs(s.joinedAt)) + '</span>' +
            '<span data-field="owner"><b>퀴즈 제작자</b>' + Q.esc(rcOwnerText(s)) + '</span>' +
            '<span data-field="viewer"><b>로그인 시청자</b>' + Q.esc(rcViewerText(s)) + '</span>' +
            '<span data-field="lastSeen"><b>하트비트</b>' + Q.esc(Q.timeAgo(Number(s.lastSeen) || now)) + '</span>' +
          '</div>' +
        '</article>';
      }).join('');
    }
    const sel = all.find((s) => s.sessionId === S.remoteSelected);
    if (!sel) {
      panelHost.innerHTML = '<div class="card pad remote-empty-panel"><h2 class="sec-title">🎮 원격 제어</h2><p class="small muted">목록에서 제어할 클라이언트를 선택하세요. 선택하면 슬라이드 이동 · 정답 공개 · FX 효과 버튼이 열려요.</p></div>';
      return;
    }
    const on = rcActive(sel, now);
    const count = Math.max(0, Number(sel.slideCount) || 0);
    const cur = Math.max(0, Math.min(Math.max(0, count - 1), Number(sel.slideIndex) || 0));
    const labels = rcSlideLabels(sel);
    const slideItems = [];
    for (let i = 0; i < count; i++) {
      const lab = labels.find((x) => Number(x.n) === i + 1) || labels[i] || null;
      const k = lab && lab.k ? String(lab.k) : '';
      let t = lab && lab.t ? String(lab.t) : '';
      if (!t && sel.hasPassword === true) t = '🔒 비밀번호 퀴즈 · 내용은 숨김';
      if (!t && !k) t = '슬라이드 ' + (i + 1);
      slideItems.push('<button class="remote-slide-item' + (i === cur ? ' current' : '') + '" data-rcmd="goto" data-slide="' + i + '" type="button" data-slide-item="' + (i + 1) + '">' +
        '<span class="n">' + (i + 1) + '</span>' + (k ? '<span class="k">' + Q.esc(k) + '</span>' : '') + '<span class="t">' + Q.esc(t) + '</span></button>');
    }
    const slideHtml = S.remoteShowSlides
      ? '<div class="remote-slide-list" id="remoteSlideList">' + (slideItems.length ? slideItems.join('') : '<p class="small muted">슬라이드 정보가 없어요.</p>') + '</div>'
      : '';
    const sent = S.remoteLastSent
      ? '<div class="remote-sent" id="remoteSent" data-sent="1">✅ 전송됨 · <strong>' + Q.esc(S.remoteLastSent.label) + '</strong> · ' + Q.esc(Q.fmtTs(S.remoteLastSent.at)) + '</div>'
      : '<div class="remote-sent" id="remoteSent">명령을 보내면 여기에 표시돼요.</div>';
    panelHost.innerHTML =
      '<div class="card pad remote-panel" data-session-id="' + Q.esc(sel.sessionId) + '">' +
        '<div class="sec-head"><h2 class="sec-title">🎮 원격 제어 · ' + Q.esc(sel.quizTitle || '') + ' <span class="badge ' + (on ? 'ok' : '') + '">' + (on ? '🟢 접속 중' : '⚪ 비활성') + '</span></h2><button class="btn btn-xs btn-ghost" data-remote-close="1" type="button">선택 해제</button></div>' +
        '<div class="remote-live-state small" id="remoteLiveState" data-live-slide="' + cur + '" data-live-count="' + count + '" data-live-revealed="' + (sel.revealed === true ? '1' : '0') + '">' +
          '현재 슬라이드 <strong>' + (count > 0 ? (cur + 1) + ' / ' + count : '—') + '</strong> · ' + (sel.revealed === true ? '👁 정답 공개됨' : '정답 숨김') + ' · 시청자 <strong>' + Q.esc(rcViewerText(sel)) + '</strong> · IP <code>' + Q.esc(sel.ip || 'unknown') + '</code>' +
        '</div>' +
        sent +
        '<div class="remote-section"><h3>슬라이드 이동</h3><div class="remote-btn-row">' +
          '<button class="btn btn-sm" data-rcmd="prev" type="button">◀ 이전 슬라이드</button>' +
          '<button class="btn btn-sm btn-primary" data-rcmd="next" type="button">다음 슬라이드 ▶</button>' +
          '<button class="btn btn-sm" data-rcmd="cover" type="button">처음(표지)</button>' +
          '<button class="btn btn-sm" data-rcmd="end" type="button">엔딩</button>' +
          '<button class="btn btn-sm' + (S.remoteShowSlides ? ' btn-primary' : '') + '" id="remoteSlidesToggle" data-remote-act="toggle-slides" type="button">' + (S.remoteShowSlides ? '전체 슬라이드 목록 닫기' : '전체 슬라이드 목록 보기') + '</button>' +
        '</div>' + slideHtml + '</div>' +
        '<div class="remote-section"><h3>정답 · 효과</h3><div class="remote-btn-row">' +
          '<button class="btn btn-sm" data-rcmd="reveal" type="button">👁 정답 보기</button>' +
          '<button class="btn btn-sm" data-rcmd="hide" type="button">🙈 정답 숨기기</button>' +
          '<button class="btn btn-sm" data-rcmd="toggleReveal" type="button">🔁 정답 토글</button>' +
          '<button class="btn btn-sm btn-danger" data-rcmd="clearFx" type="button">🧹 효과 지우기</button>' +
        '</div></div>' +
        '<div class="remote-section"><h3>FX 애니메이션</h3><div class="remote-btn-row remote-fx-row">' +
          RC_FX.map((f) => '<button class="btn btn-sm" data-rcmd="fx" data-fx="' + f.id + '" type="button">' + Q.esc(f.label) + '</button>').join('') +
        '</div></div>' +
      '</div>';
  }
  async function sendRemoteCommand(sessionId, type, opts) {
    opts = opts || {};
    if (!canRemoteControl()) { Q.toast('실시간 원격 제어 권한이 없어요', 'err'); return false; }
    const session = (S.remoteSessions || {})[sessionId];
    if (!session) { Q.toast('선택한 클라이언트를 찾을 수 없어요', 'err'); return false; }
    if (RC_CMD_TYPES.indexOf(type) < 0) return false;
    const validFx = ['', 'mic-drop', 'curtain', 'curtain-open', 'bubbles', 'confetti', 'applause'];
    const fx = (type === 'fx' && validFx.indexOf(opts.fx) >= 0) ? opts.fx : '';
    if (type === 'fx' && !fx) return false;
    const slideIndex = type === 'goto' ? clampInt(opts.slideIndex, 0, 500) : 0;
    S.remoteSeq = Math.max((S.remoteSeq || 0) + 1, Date.now());
    try {
      const pushed = Q.fb.db.ref('remoteCommands/' + sessionId).push();
      const cmdId = (pushed && pushed.key) ? String(pushed.key) : ('cmd_' + Date.now().toString(36) + '_' + (S.remoteSeq % 100000));
      const rec = {
        cmdId: cmdId, type: type, slideIndex: slideIndex, fx: fx,
        issuedBy: S.user.uid, issuedByEmail: String(S.user.email || '').slice(0, 160),
        issuedAt: Q.serverTs(), seq: S.remoteSeq,
      };
      await Q.fb.db.ref('remoteCommands/' + sessionId + '/' + cmdId).set(rec);
      const label = rcCmdLabel(type, { slideIndex: slideIndex, fx: fx });
      S.remoteLastSent = { label: label, at: Date.now(), cmdId: cmdId };
      Q.toast('전송됨 · ' + label, 'ok');
      drawRemote();
      return true;
    } catch (e) { toastErr('원격 명령 전송 실패', e); return false; }
  }

  /* ═══════════════════════════════════════════════════════════════════════
     템플릿 목록
     ═══════════════════════════════════════════════════════════════════════ */
  async function renderTemplates() {
    const host = $('#tab-templates');
    host.innerHTML = '<div class="panel-head"><div><h1>🧩 템플릿</h1><p class="muted small">템플릿은 <code>templates/</code> 폴더에서 <code>templates/manifest.json</code> 으로 불러와요. 배경 위에 글씨만 얹는 오버레이 방식이라, 문제를 고쳐도 배경은 그대로 예요.</p></div></div><div class="state-card" style="width:auto;padding:24px;"><span class="spinner"></span></div>';
    let manifest;
    try { manifest = await ensureManifest(); } catch (e) { toastErr('템플릿 목록을 불러오지 못했어요', e); host.innerHTML = '<div class="notice danger">templates/manifest.json 을 불러오지 못했어요.</div>'; return; }
    const cards = (manifest.templates || []).map((t) =>
      '<article class="tpl-card card" data-tpl-id="' + Q.esc(t.id) + '">' +
      '<img src="' + Q.esc(TPL_BASE + t.thumbnail) + '" alt="' + Q.esc(t.name) + ' 썸네일" loading="lazy" />' +
      '<h3>' + Q.esc(t.name) + ' <span class="badge">' + Q.esc(t.id) + '</span></h3>' +
      '<p>' + Q.esc(t.description || '') + '</p>' +
      '<div class="row-wrap"><span class="badge accent">기본 폰트 · ' + Q.esc(Q.fontPreset(t.defaultFont).name.split(' (')[0]) + '</span><span class="badge">16:9</span></div>' +
      '<div class="row-wrap"><button class="btn btn-sm" data-tplact="preview" type="button">👁 미리보기</button>' +
      '<button class="btn btn-sm btn-primary" data-tplact="new" type="button"' + (canAuthorQuiz() ? '' : ' disabled') + '>이 템플릿으로 새 퀴즈</button>' +
      (t.id === 'charades' ? '<button class="btn btn-sm" data-tplact="new-easy" type="button"' + (canAuthorQuiz() ? '' : ' disabled') + '>🎭 쉬운 버전으로 새 퀴즈</button>' : '') + '</div>' +
      (canAuthorQuiz() ? '' : '<p class="small muted">새 퀴즈를 만들려면 [createQuiz] 와 [editOwnQuiz] 권한이 필요해요.</p>') +
      '</article>').join('');
    host.innerHTML = '<div class="panel-head"><div><h1>🧩 템플릿 목록</h1><p class="muted small">템플릿은 <code>templates/</code> 폴더에서 <code>templates/manifest.json</code> 으로 불러와요. 배경 위에 글씨만 얹는 오버레이 방식이라, 문제를 고쳐도 배경은 그대로 예요.</p></div></div>' +
      '<div class="tpl-grid">' + cards + '</div>' +
      '<div class="card pad stack-gap" style="margin-top:16px;"><h2 class="sec-title">➕ 새 템플릿 추가하기 (GitHub 에 바로 배포)</h2>' +
      '<p class="small muted">1) <code>templates/&lt;id&gt;/</code> 폴더에 <strong>글자 없는 16:9 배경 PNG</strong> 들을 올려요. 2) 같은 폴더에 <code>manifest.json</code> 을 만들고 3) <code>templates/manifest.json</code> 의 <code>templates</code> 배열에 항목을 하나 추가해 푸시하면 끝! 코드 수정은 필요 없어요.</p>' +
      '<pre class="code-block">templates/\n  manifest.json                 ← 템플릿 목록 (여기에 항목 추가)\n  my-template/\n    manifest.json               ← 배경 · 레이아웃 · 필드 좌표\n    cover.png  prompt.png  end.png ... (16:9, 글자 없는 배경)\n\n// templates/manifest.json 에 추가:\n{ "id": "my-template", "name": "내 템플릿", "description": "설명",\n  "manifest": "my-template/manifest.json", "thumbnail": "my-template/cover.png",\n  "defaultFont": "pretendard" }\n\n// templates/my-template/manifest.json (필드 좌표는 무대 대비 %)\n{\n  "id": "my-template", "name": "내 템플릿", "defaultFont": "pretendard",\n  "promptVariants": ["promptA", "promptB"],\n  "backgrounds": { "cover": "cover.png", "promptA": "promptA.png", "promptB": "promptB.png", "end": "end.png" },\n  "layouts": {\n    "promptA": { "bg": "promptA", "fields": [\n      { "value": "{prompt}", "box": { "x": 10, "y": 20, "w": 80, "h": 30 },\n        "size": 6.0, "color": "#FFFFFF", "stroke": 0.6, "strokeColor": "#000000",\n        "align": "center", "valign": "middle", "fit": "shrink" }\n    ] }\n  }\n}</pre>' +
      '<p class="small muted">· <code>box</code> 의 x · w · size 는 무대 <strong>가로 %</strong>, y · h 는 <strong>세로 %</strong> 예요. · <code>value</code> 에는 <code>{title} {subtitle} {brand} {category} {categoryDot} {prompt} {answer} {hint} {source} {body} {bodyLine1} {index} {total} {endTitle}</code> 토큰을 쓸 수 있어요. · 레이아웃 키: <code>cover · info · rules · prompt(promptVariants) · end</code>.</p></div>';

    host.querySelectorAll('[data-tplact]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const card = btn.closest('[data-tpl-id]');
        const id = card.dataset.tplId;
        if (btn.dataset.tplact === 'new' || btn.dataset.tplact === 'new-easy') {
          if (!canAuthorQuiz()) { Q.toast('새 퀴즈에는 [퀴즈 만들기]와 [내 퀴즈 편집] 권한이 모두 필요해요', 'err'); return; }
          try {
            const tpl = await loadTemplate(id);
            const presetKey = btn.dataset.tplact === 'new-easy' ? 'charades-easy' : null;
            E = newEditor(id, presetKey);
            E.template = tpl;
            if (!presetKey) {
              E.meta.title = ''; E.meta.subtitle = ''; E.meta.brand = '';
              E.meta.fontFamily = templateDefaultFont(id);
              E.allSlides = [
                Object.assign(blankSlideObj({ kind: 'cover', order: 0 }), { id: '0', _local: true, _persisted: false }),
                Object.assign(blankSlideObj({ kind: 'prompt', order: 1, prompt: '첫 번째 제시어', answer: '' }), { id: '1', _local: true, _persisted: false }),
                Object.assign(blankSlideObj({ kind: 'end', order: 2, prompt: id === 'charades' ? '수고\n했어요' : '' }), { id: '2', _local: true, _persisted: false }),
              ];
            }
            S.tab = 'quizzes';
            $$('#adminTabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'quizzes'));
            $$('.tab-panel').forEach((p) => { p.hidden = p.id !== 'tab-quizzes'; });
            $('#quizListView').hidden = true;
            $('#quizEditorView').hidden = false;
            showEditor();
          } catch (e) { toastErr('템플릿을 열지 못했어요', e); }
        } else {
          try {
            const tpl = await loadTemplate(id);
            const sample = window.QuizPresets && window.QuizPresets[id] ? window.QuizPresets[id]() : null;
            const act = sample ? sample.slides.map((s, i) => Object.assign({ id: String(i), order: i }, s)) : [{ id: '0', kind: 'cover', order: 0, prompt: '', answer: '', category: '', hint: '', source: '', body: '' }];
            const m = Q.openModal('<div class="modal-head"><h2>👁 ' + Q.esc(tpl.name) + ' 미리보기</h2><button class="btn btn-sm btn-ghost" id="tplPrevClose" type="button">닫기</button></div>' +
              '<div class="stage-wrap"><div class="stage" id="tplPrevStage"></div></div>' +
              '<div class="preview-controls" style="justify-content:center;"><button class="btn btn-sm btn-ghost" id="tplPrevPrev" type="button">←</button><span class="small muted" id="tplPrevPos"></span><button class="btn btn-sm btn-ghost" id="tplPrevNext" type="button">→</button></div>', { wide: true });
            let pi = 0;
            const baseData = { title: sample ? sample.title : tpl.name, subtitle: sample ? sample.subtitle : '', brand: sample && sample.brand ? sample.brand : '중계중 1-2', fontFamily: tpl.defaultFont };
            const totalPrompts = act.filter((s) => s.kind === 'prompt').length;
            const draw = () => {
              const s = act[pi];
              let idx = 0, ord = 0, seen = 0;
              act.forEach((x, i) => { if (x.kind === 'prompt') { if (i <= pi) { idx = seen + 1; ord = seen; } seen++; } });
              OV.render($('#tplPrevStage', m), tpl, TPL_BASE, { data: baseData, slide: Object.assign({}, s, { _ordinal: ord }), index: idx, total: totalPrompts, reveal: s.kind === 'prompt' && tpl.promptVariants && tpl.promptVariants[0] !== 'prompt' ? false : true, fontPreset: Q.fontPreset(tpl.defaultFont) });
              $('#tplPrevPos', m).textContent = (pi + 1) + ' / ' + act.length;
            };
            $('#tplPrevClose', m).addEventListener('click', Q.closeModal);
            $('#tplPrevPrev', m).addEventListener('click', () => { pi = (pi - 1 + act.length) % act.length; draw(); });
            $('#tplPrevNext', m).addEventListener('click', () => { pi = (pi + 1) % act.length; draw(); });
            draw();
          } catch (e) { toastErr('미리보기를 열지 못했어요', e); }
        }
      });
    });
  }

  /* ═══════════════════════════════════════════════════════════════════════
     전역 이벤트 / 초기화
     ═══════════════════════════════════════════════════════════════════════ */
  function bindGlobalEvents() {
    $$('#adminTabs .tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
    const remoteTab = $('#tab-remote');
    if (remoteTab) remoteTab.addEventListener('click', async (e) => {
      const cmdBtn = e.target.closest('[data-rcmd]');
      if (cmdBtn) {
        if (!canRemoteControl() || !S.remoteSelected) return;
        const type = cmdBtn.dataset.rcmd;
        if (type === 'fx') await sendRemoteCommand(S.remoteSelected, 'fx', { fx: cmdBtn.dataset.fx || '' });
        else if (type === 'goto') await sendRemoteCommand(S.remoteSelected, 'goto', { slideIndex: Number(cmdBtn.dataset.slide) || 0 });
        else await sendRemoteCommand(S.remoteSelected, type, {});
        return;
      }
      if (e.target.closest('[data-remote-act="toggle-slides"]')) { S.remoteShowSlides = !S.remoteShowSlides; drawRemote(); return; }
      if (e.target.closest('[data-remote-close]')) { S.remoteSelected = ''; S.remoteShowSlides = false; drawRemote(); return; }
      const card = e.target.closest('#remoteList [data-session-id]');
      if (card) {
        const sid = card.dataset.sessionId;
        if (sid !== S.remoteSelected) { S.remoteSelected = sid; S.remoteShowSlides = false; drawRemote(); }
      }
    });
    document.addEventListener('click', (e) => {
      const close = e.target.closest && e.target.closest('[data-close-modal]');
      if (close) Q.closeModal();
    });
    // 로그아웃 (여러 화면 버튼)
    ['logoutBtn', 'deniedLogout', 'nopermLogout'].forEach((id) => {
      const b = document.getElementById(id);
      if (b) b.addEventListener('click', async () => {
        try { sessionStorage.clear(); } catch (_) {}
        try { await Q.fb.auth.signOut(); } catch (_) {}
      });
    });
    // 상태 새로고침
    ['deniedRefresh', 'nopermRefresh'].forEach((id) => {
      const b = document.getElementById(id);
      if (b) b.addEventListener('click', async () => {
        const u = Q.fb.auth.currentUser;
        if (u) await loadContext(u);
      });
    });
    // 퀴즈 목록 버튼들
    $('#newQuizBtn').addEventListener('click', async () => {
      if (!canAuthorQuiz()) {
        Q.toast(canCreateQuiz() ? '새 퀴즈를 만들려면 [내 퀴즈 편집] 권한도 필요해요' : '퀴즈 만들기 권한이 없어요', 'err');
        return;
      }
      try {
        await ensureManifest();
        const firstTpl = (S.manifest.templates && S.manifest.templates[0] && S.manifest.templates[0].id) || 'relay-quiz';
        E = newEditor(firstTpl, null);
        try { E.template = await loadTemplate(firstTpl); } catch (e) { toastErr('템플릿 로드 실패', e); return; }
        $('#quizListView').hidden = true;
        $('#quizEditorView').hidden = false;
        showEditor();
      } catch (e) { toastErr('새 퀴즈를 열지 못했어요', e); }
    });
    $('#quizScopeSwitch').addEventListener('click', (e) => {
      const b = e.target.closest('[data-scope]');
      if (!b) return;
      S.quizScope = b.dataset.scope;
      renderQuizList();
    });
    $('#quizList').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-act]');
      const card = e.target.closest('[data-quiz-id]');
      if (!btn || !card) return;
      const q = findQuiz(card.dataset.quizId);
      if (!q) return;
      const act = btn.dataset.act;
      if (act === 'edit') {
        if (q.deleted === true && !S.isAdmin) { Q.toast('삭제된 퀴즈는 관리자만 볼 수 있어요', 'err'); return; }
        if (!canEditQuiz(q) && !(q.deleted && S.isAdmin)) { Q.toast('편집 권한이 없어요', 'err'); return; }
        await editExisting(q);
      } else if (act === 'duplicate') duplicateQuiz(q);
      else if (act === 'delete') softDeleteQuiz(q);
      else if (act === 'restore') restoreQuiz(q);
      else if (act === 'share') copyShareLink(q);
      else if (act === 'qr') showQrModal(q);
      else if (act === 'shareusers') openShareModal(q.id, q);
    });
    const sharedListEl = $('#sharedQuizList');
    if (sharedListEl) sharedListEl.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-act]');
      const card = e.target.closest('[data-quiz-id]');
      if (!btn || !card) return;
      const q = (S.sharedList || []).find((x) => x.id === card.dataset.quizId);
      if (!q) return;
      const act = btn.dataset.act;
      if (act === 'edit') { if (!canViewShared(q)) { Q.toast('공유 권한이 없어요', 'err'); return; } await editExisting(q); }
      else if (act === 'delete') softDeleteQuiz(q);
      else if (act === 'restore') restoreQuiz(q);
    });
    bindEditorInputs();
  }

  async function init() {
    Q.applyTheme();
    bindGlobalEvents();
    if (!Q.initFirebase()) {
      hideAllStates();
      showState('guest');
      $('#guestDesc').textContent = Q.isPlaceholderConfig()
        ? 'Firebase 설정(js/firebase-config.js)이 아직 비어 있어요. 설정을 입력하면 로그인 후 콘솔을 쓸 수 있어요.'
        : 'Firebase SDK를 불러오지 못했어요. 인터넷 연결을 확인해 주세요.';
      if (Q.isPlaceholderConfig()) Q.showSetupBanner();
      return;
    }
    Q.fb.auth.onAuthStateChanged(async (user) => {
      if (!user) {
        detachWatchers();
        S.ready = false; S.user = null; S.perms = null; S.permissionsRaw = null; S.permDirty = false; permDraft = null;
        showState('guest');
        return;
      }
      if (S.ready && S.user && S.user.uid === user.uid) return;
      await loadContext(user);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
