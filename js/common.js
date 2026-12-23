/* ==========================================================================
   Quiz — js/common.js
   공용: Firebase 초기화 · 권한/역할 계산 · SHA-256 · IP 조회 · 텔레메트리 ·
         접속/운영 로그 · QR · 테마 · 토스트 · 모달 · 다운로드
   ========================================================================== */
(function () {
  'use strict';
  const Q = {};

  /* ── 상수 ────────────────────────────────────────────────────────────── */
  Q.PERMS = [
    { key: 'viewQuizzes', label: '퀴즈 목록 보기', desc: '퀴즈 관리 화면과 자기 퀴즈 목록을 볼 수 있어요.' },
    { key: 'createQuiz', label: '퀴즈 만들기', desc: '새 퀴즈를 만들 수 있어요.' },
    { key: 'editOwnQuiz', label: '내 퀴즈 편집', desc: '자기가 만든 퀴즈의 내용을 고칠 수 있어요.' },
    { key: 'deleteOwnQuiz', label: '내 퀴즈 삭제(휴지통)', desc: '자기 퀴즈를 휴지통(soft delete)으로 보내거나 되돌릴 수 있어요.' },
    { key: 'editAnyQuiz', label: '모든 퀴즈 편집', desc: '다른 사람의 퀴즈도 고칠 수 있어요.' },
    { key: 'deleteAnyQuiz', label: '모든 퀴즈 삭제(휴지통)', desc: '다른 사람의 퀴즈도 휴지통으로 보내거나 되돌릴 수 있어요.' },
    { key: 'setQuizPassword', label: '퀴즈 비밀번호 설정', desc: '퀴즈에 비밀번호를 걸거나 바꿀 수 있어요.' },
    { key: 'manageIpRules', label: 'IP 접근 제어', desc: '전역/퀴즈별 IP 허용·차단 목록과 실패 시도 제한을 관리해요.' },
    { key: 'approveUsers', label: '회원가입 승인', desc: '대기 중인 일반 사용자 가입을 승인/거부할 수 있어요.' },
    { key: 'timeoutUser', label: '이용 제한 (타임아웃)', desc: '승인된 일반 사용자에게 일시 이용 제한을 적용·해제할 수 있어요 (관리자·부관리자 계정 불가).' },
    { key: 'banUser', label: '계정 차단 / 해제', desc: '승인된 일반 사용자 계정을 차단·차단 해제할 수 있어요 (관리자·부관리자 계정 불가).' },
    { key: 'viewLogs', label: '접속·운영 로그 보기', desc: '접속 로그와 운영 기록(제재 기록 포함)을 볼 수 있어요.' },
    { key: 'remoteControl', label: '실시간 원격 제어', desc: '접속 중인 /play/ 화면을 원격으로 넘기고 효과를 보낼 수 있어요. (관리자 고정 ON · 부관리자만 위임 가능 · 일반 사용자는 항상 OFF)', userFixedFalse: true },
  ];
  Q.PERM_KEYS = Q.PERMS.map((p) => p.key);
  /* user 역할에는 절대 위임되지 않는 권한 키 (규칙의 USER_NEVER_PERMS 와 1:1) */
  Q.PERM_USER_FIXED_FALSE = Q.PERMS.filter((p) => p.userFixedFalse === true).map((p) => p.key);
  /* 슬라이드 순서 바꾸기 방식 — 사용자별(userPreferences/{uid}/slideReorderMode) */
  Q.SLIDE_REORDER_MODES = [
    { id: 'both', label: '버튼 + 드래그 앤 드롭', desc: '↑ ↓ 버튼과 드래그 앤 드롭(⋮⋮)을 모두 사용해요.' },
    { id: 'buttons', label: '↑ ↓ 버튼만', desc: '↑ ↓ 버튼으로만 순서를 바꿔요 (드래그 끔).' },
    { id: 'drag', label: '드래그 앤 드롭만', desc: '⋮⋮ 핸들을 끌어서만 순서를 바꿔요 (↑ ↓ 버튼 숨김).' },
    { id: 'off', label: '순서 바꾸기 끄기', desc: '순서 바꾸기를 잠가요 (실수로 드래그·클릭 방지).' },
  ];
  Q.normalizeReorderMode = function (m) {
    return ['both', 'buttons', 'drag', 'off'].indexOf(m) >= 0 ? m : 'both';
  };
  Q.reorderModeInfo = function (m) {
    m = Q.normalizeReorderMode(m);
    return Q.SLIDE_REORDER_MODES.find((x) => x.id === m) || Q.SLIDE_REORDER_MODES[0];
  };
  Q.ADMIN_ONLY = [{ key: 'export', label: '내보내기 (.pptx · PDF · JSON)', desc: '관리자만 사용할 수 있으며 어떤 역할에도 위임할 수 없어요.' }];
  /* 관리자 전용 퀴즈 공유 — 공유 권한은 정확히 보기 · 편집 · 삭제 3개뿐이다. */
  Q.SHARE_PERMS = [
    { key: 'view', label: '보기', desc: '퀴즈 메타와 내용을 읽기 전용으로 볼 수 있어요.' },
    { key: 'edit', label: '편집', desc: '퀴즈 내용·설정을 편집·저장할 수 있어요 (보기 포함).' },
    { key: 'delete', label: '삭제', desc: '퀴즈를 휴지통(soft delete)으로 보내거나 복구할 수 있어요 (보기 포함).' },
  ];

  Q.FONT_PRESETS = [
    { id: 'pretendard', name: 'Pretendard (기본 · 중계 온과 동일)', css: '"Pretendard", "Apple SD Gothic Neo", "Malgun Gothic", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans KR", sans-serif', weight: 700, note: '한글 100% · 사이트 기본 폰트 (중계 온과 동일)' },
    { id: 'galmuri-bold', name: 'Galmuri11 Bold (픽셀)', css: '"Galmuri11", "DungGeunMo", "Noto Sans KR", sans-serif', weight: 800, note: '한글 100% · 레트로 픽셀' },
    { id: 'galmuri', name: 'Galmuri11 Regular', css: '"Galmuri11", "DungGeunMo", "Noto Sans KR", sans-serif', weight: 400, note: '한글 100% · 레트로 픽셀' },
    { id: '210-8bit', name: '210 8비트 Bold (PPTX 원본)', css: '"210 8bit", "Galmuri11", "DungGeunMo", "Noto Sans KR", sans-serif', weight: 400, note: '한글 11,172자 100% · PPTX 내장 폰트' },
    { id: '210-ultra', name: '210 네모진 Ultra-Bold (PPTX 원본)', css: '"210 Nemojin Ultra", "210 Nemojin", "Galmuri11", "Noto Sans KR", sans-serif', weight: 400, note: '한글 11,172자 100% · PPTX 내장 폰트' },
    { id: '210-bold', name: '210 네모진 Bold (PPTX 원본)', css: '"210 Nemojin", "Galmuri11", "Noto Sans KR", sans-serif', weight: 400, note: '한글 11,172자 100% · PPTX 내장 폰트' },
    { id: 'dunggeunmo', name: 'DungGeunMo (둥근모)', css: '"DungGeunMo", "Galmuri11", "Noto Sans KR", sans-serif', weight: 400, note: '한글 100%' },
    { id: 'arcade', name: 'Arcade Gamer (라틴 전용 · 한글은 Galmuri 대체)', css: '"Arcade Gamer", "Galmuri11", "DungGeunMo", "Noto Sans KR", sans-serif', weight: 400, note: '한글 0자(라틴 320자) → 한글은 Galmuri11 로 표시' },
    { id: 'black-han', name: 'Black Han Sans', css: '"Black Han Sans", "Pretendard", "Noto Sans KR", sans-serif', weight: 400, note: '한글 100%' },
    { id: 'jua', name: 'Jua', css: '"Jua", "Pretendard", "Noto Sans KR", sans-serif', weight: 400, note: '한글 100%' },
    { id: 'noto', name: 'Noto Sans KR', css: '"Noto Sans KR", "Pretendard", sans-serif', weight: 700, note: '한글 100%' },
  ];

  Q.ACCESS_EVENTS = {
    'play.visit': '플레이 접속',
    'play.password.ok': '비밀번호 통과',
    'play.password.fail': '비밀번호 실패',
    'play.blocked': 'IP 차단됨',
    'auth.login': '로그인 성공',
    'auth.login.fail': '로그인 실패',
    'auth.signup': '회원가입',
  };
  Q.AUDIT_EVENTS = {
    'quiz.create': '퀴즈 생성',
    'quiz.edit': '퀴즈 편집',
    'quiz.delete': '퀴즈 휴지통 이동(soft delete)',
    'quiz.restore': '퀴즈 복구',
    'quiz.export': '내보내기 (관리자 전용)',
    'quiz.password': '퀴즈 비밀번호 설정',
    'quiz.publish': '퀴즈 게시',
    'quiz.unpublish': '퀴즈 게시 해제',
    'quiz.share': '퀴즈 공유 부여 (관리자 전용)',
    'quiz.share_update': '퀴즈 공유 권한 변경',
    'quiz.share_revoke': '퀴즈 공유 해제 (soft delete)',
    'user.approve': '회원가입 승인',
    'user.reject': '회원가입 거부',
    'user.pending': '승인 대기로 되돌림',
    'user.softdelete': '사용자 휴지통 이동',
    'user.restore': '사용자 복구',
    'permission.update': '권한 관리 변경',
    'perm.reauth_fail': '권한 변경 재인증 실패',
    'ip.update': 'IP 접근 제어 변경',
    'settings.update': '보안 설정 변경',
    'auth.login': '로그인',
    'auth.signup': '회원가입',
  };
  Q.ROLE_LABEL = { admin: '관리자', subadmin: '부관리자', user: '일반 사용자', guest: '게스트' };
  /* 제재 · 운영(moderationLogs) 이벤트 라벨 */
  Q.MOD_EVENTS = {
    'timeout.set': '타임아웃 적용',
    'timeout.clear': '타임아웃 해제',
    'ban.set': '계정 차단',
    'ban.clear': '차단 해제',
    'ipban.set': 'IP 차단',
    'ipban.clear': 'IP 차단 해제',
    'autoApprove.toggle': '회원가입 자동 승인 설정',
    'status.flip': '가입 상태 전환',
  };

  /* ── 작은 유틸 ───────────────────────────────────────────────────────── */
  Q.$ = (sel, root) => (root || document).querySelector(sel);
  Q.$$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  Q.esc = function (s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  };
  Q.param = function (name) {
    try { return new URLSearchParams(location.search).get(name) || ''; } catch (_) { return ''; }
  };
  Q.fmtTs = function (ts) {
    if (!ts) return '—';
    try {
      return new Intl.DateTimeFormat('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(ts));
    } catch (_) { return new Date(ts).toLocaleString(); }
  };
  Q.fmtTsFull = function (ts) {
    if (!ts) return '—';
    try {
      return new Intl.DateTimeFormat('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(ts));
    } catch (_) { return new Date(ts).toLocaleString(); }
  };
  Q.timeAgo = function (ts) {
    if (!ts) return '';
    const d = Date.now() - ts;
    if (d < 60000) return '방금 전';
    if (d < 3600000) return Math.floor(d / 60000) + '분 전';
    if (d < 86400000) return Math.floor(d / 3600000) + '시간 전';
    return Math.floor(d / 86400000) + '일 전';
  };
  Q.pad2 = (n) => (n < 10 ? '0' + n : String(n));
  /* 남은 시간(ms) → "12분 30초" / "1시간 5분" / "2일 3시간" */
  Q.fmtRemaining = function (ms) {
    ms = Math.max(0, Math.round(Number(ms) || 0));
    const sec = Math.floor(ms / 1000);
    const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    if (d > 0) return d + '일 ' + h + '시간';
    if (h > 0) return h + '시간 ' + m + '분';
    if (m > 0) return m + '분' + (s > 0 ? ' ' + s + '초' : '');
    return s + '초';
  };
  Q.DEFAULT_FONT_ID = 'pretendard';
  Q.fontPreset = function (id) {
    return Q.FONT_PRESETS.find((f) => f.id === id) || Q.FONT_PRESETS.find((f) => f.id === Q.DEFAULT_FONT_ID) || Q.FONT_PRESETS[0];
  };
  Q.sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ── SHA-256 (crypto.subtle 우선, 없으면 순수 JS) ────────────────────── */
  function sha256FallbackHex(ascii) {
    function rightRotate(v, a) { return (v >>> a) | (v << (32 - a)); }
    const mathPow = Math.pow, maxWord = mathPow(2, 32);
    let result = '';
    const words = [];
    const asciiBitLength = ascii.length * 8;
    const hash = sha256FallbackHex.h = sha256FallbackHex.h || [];
    const k = sha256FallbackHex.k = sha256FallbackHex.k || [];
    let primeCounter = k.length;
    if (!primeCounter) {
      const isComposite = {};
      for (let candidate = 2; primeCounter < 64; candidate++) {
        if (!isComposite[candidate]) {
          for (let i = 0; i < 313; i += candidate) isComposite[i] = candidate;
          hash[primeCounter] = (mathPow(candidate, 0.5) * maxWord) | 0;
          k[primeCounter++] = (mathPow(candidate, 1 / 3) * maxWord) | 0;
        }
      }
    }
    const utf8 = unescape(encodeURIComponent(ascii));
    ascii = utf8;
    const asciiBitLength2 = ascii.length * 8;
    words.push(0x80000000 | 0);
    while (words.length % 16 !== 14) words.push(0);
    words.push((asciiBitLength2 / maxWord) | 0);
    words.push(asciiBitLength2 | 0);
    // rebuild properly below with a compact implementation
    function sha256Bytes(str) {
      const bytes = Array.from(new TextEncoder().encode(str));
      const bitLen = bytes.length * 8;
      bytes.push(0x80);
      while (bytes.length % 64 !== 56) bytes.push(0);
      const hi = Math.floor(bitLen / 0x100000000), lo = bitLen >>> 0;
      bytes.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255, (lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255);
      const K = [0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
      let H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
      for (let off = 0; off < bytes.length; off += 64) {
        const w = new Array(64);
        for (let i = 0; i < 16; i++) w[i] = ((bytes[off + i * 4] << 24) | (bytes[off + i * 4 + 1] << 16) | (bytes[off + i * 4 + 2] << 8) | bytes[off + i * 4 + 3]) >>> 0;
        for (let i = 16; i < 64; i++) {
          const s0 = rightRotate(w[i - 15], 7) ^ rightRotate(w[i - 15], 18) ^ (w[i - 15] >>> 3);
          const s1 = rightRotate(w[i - 2], 17) ^ rightRotate(w[i - 2], 19) ^ (w[i - 2] >>> 10);
          w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let [a, b, c, d, e, f, g, h] = H;
        for (let i = 0; i < 64; i++) {
          const S1 = rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25);
          const ch = (e & f) ^ (~e & g);
          const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
          const S0 = rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22);
          const maj = (a & b) ^ (a & c) ^ (b & c);
          const t2 = (S0 + maj) >>> 0;
          h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        H = [(H[0] + a) >>> 0, (H[1] + b) >>> 0, (H[2] + c) >>> 0, (H[3] + d) >>> 0, (H[4] + e) >>> 0, (H[5] + f) >>> 0, (H[6] + g) >>> 0, (H[7] + h) >>> 0];
      }
      return H.map((x) => x.toString(16).padStart(8, '0')).join('');
    }
    return sha256Bytes(ascii);
  }
  Q.sha256Hex = async function (text) {
    try {
      if (window.crypto && window.crypto.subtle && window.isSecureContext) {
        const buf = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
        return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
      }
    } catch (_) { /* fall through */ }
    return sha256FallbackHex(text);
  };
  Q.randomSalt = function () {
    const bytes = new Uint8Array(12);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
  };
  Q.contentKey = function (salt, password) {
    return Q.sha256Hex('quiz-content:' + salt + ':' + password);
  };

  /* ── Firebase 설정 / 초기화 ──────────────────────────────────────────── */
  /* Firebase Console 표준 스니펫(const firebaseConfig = {...}) · window.QUIZ_FIREBASE_CONFIG ·
     이전 방식(window.FIREBASE_CONFIG)을 모두 인식한다. */
  Q.getFirebaseConfig = function () {
    try {
      if (window.QUIZ_FIREBASE_CONFIG && typeof window.QUIZ_FIREBASE_CONFIG === 'object') return window.QUIZ_FIREBASE_CONFIG;
    } catch (_) {}
    try {
      if (typeof firebaseConfig !== 'undefined' && firebaseConfig && typeof firebaseConfig === 'object') return firebaseConfig;
    } catch (_) {}
    try {
      if (window.FIREBASE_CONFIG && typeof window.FIREBASE_CONFIG === 'object') return window.FIREBASE_CONFIG;
    } catch (_) {}
    return null;
  };
  Q.isPlaceholderConfig = function () {
    const c = Q.getFirebaseConfig();
    if (!c || typeof c !== 'object') return true;
    const vals = [c.apiKey, c.authDomain, c.databaseURL, c.projectId, c.appId];
    if (vals.some((v) => !v || typeof v !== 'string')) return true;
    return vals.some((v) => /YOUR_|your-project|YOUR_PROJECT|placeholder/i.test(v));
  };
  const fb = { app: null, auth: null, db: null, ready: false };
  Q.fb = fb;
  Q.initFirebase = function () {
    if (fb.ready) return true;
    if (Q.isPlaceholderConfig()) return false;
    if (!window.firebase || !window.firebase.initializeApp) return false;
    try {
      const cfg = Q.getFirebaseConfig();
      fb.app = (window.firebase.apps && window.firebase.apps.length) ? window.firebase.app() : window.firebase.initializeApp(cfg);
      fb.auth = window.firebase.auth();
      fb.db = window.firebase.database();
      fb.ready = true;
      return true;
    } catch (e) {
      console.error('[Quiz] Firebase 초기화 실패', e);
      return false;
    }
  };
  Q.serverTs = function () {
    return (window.firebase && window.firebase.database && window.firebase.database.ServerValue)
      ? window.firebase.database.ServerValue.TIMESTAMP : Date.now();
  };
  Q.showSetupBanner = function (target, extraText) {
    const host = target || document.body;
    if (document.getElementById('setupBanner')) return;
    const div = document.createElement('div');
    div.id = 'setupBanner';
    div.className = 'setup-banner';
    div.setAttribute('role', 'status');
    div.innerHTML = '<strong>⚙️ Firebase 설정이 아직 입력되지 않았어요.</strong> ' +
      '<span>js/firebase-config.js 의 <code>YOUR_...</code> 값을 Firebase 콘솔 값으로 바꾸면 바로 동작해요. (지금은 아무 데이터도 쓰지 않아요)</span>' +
      (extraText ? ' <span>' + Q.esc(extraText) + '</span>' : '');
    host.insertBefore(div, host.firstChild);
  };

  /* ── 역할 / 권한 ─────────────────────────────────────────────────────── */
  Q.roleOf = function (roleVal) {
    if (roleVal === 'admin' || roleVal === 'subadmin' || roleVal === 'user') return roleVal;
    return 'user';
  };
  Q.computePerms = function (role, userProfile, permissions) {
    const out = {};
    Q.PERM_KEYS.forEach((k) => { out[k] = false; });
    out.export = (role === 'admin');
    if (role === 'admin') {
      Q.PERM_KEYS.forEach((k) => { out[k] = true; });
      return out;
    }
    const approved = userProfile && userProfile.status === 'approved' && userProfile.deleted !== true;
    if (!approved) return out;
    const src = (permissions && permissions[role]) || {};
    Q.PERM_KEYS.forEach((k) => {
      /* user 역할 고정 OFF 권한(remoteControl)은 저장된 matrix 가 오염되어도 절대 켜지지 않는다. */
      if (role === 'user' && Q.PERM_USER_FIXED_FALSE.indexOf(k) >= 0) { out[k] = false; return; }
      out[k] = src[k] === true;
    });
    return out;
  };
  Q.hasAnyAdminAccess = function (perms) {
    return !!perms && (perms.export === true || Q.PERM_KEYS.some((k) => perms[k] === true));
  };
  Q.emptyMatrix = function (fill) {
    const mk = (role) => { const o = {}; Q.PERM_KEYS.forEach((k) => { o[k] = (role === 'user' && Q.PERM_USER_FIXED_FALSE.indexOf(k) >= 0) ? false : !!fill; }); return o; };
    return { admin: mk('admin'), subadmin: mk('subadmin'), user: mk('user') };
  };
  Q.normalizeMatrix = function (m) {
    const out = Q.emptyMatrix(true);
    out.admin = {}; Q.PERM_KEYS.forEach((k) => { out.admin[k] = true; });
    out.subadmin = {}; out.user = {};
    const s = (m && m.subadmin) || {}, u = (m && m.user) || {};
    Q.PERM_KEYS.forEach((k) => {
      out.subadmin[k] = s[k] === true;
      /* 계층 불변식: 부모가 OFF면 자식도 OFF · user 고정 OFF 권한은 항상 false */
      out.user[k] = (Q.PERM_USER_FIXED_FALSE.indexOf(k) >= 0) ? false : (u[k] === true && out.subadmin[k] === true);
    });
    return out;
  };

  /* ── 관리자 자동 승인 (users/{uid} · signupPending/{uid}) ─────────────── */
  /* 관리자 역할(roles/{uid} === 'admin')은 users/{uid} 행이 없거나 pending/soft-deleted 여도
     콘솔로 바로 들어갈 수 있어야 한다. 규칙(users_uid_validate · sp_uid_validate)의 생성 분기가
     ADMIN 의 최초 생성을 status 'approved' 로 허용한다. */
  Q.adminApprovedUserRecord = function (user, prev, ts) {
    const p = (prev && typeof prev === 'object') ? prev : {};
    const email = String((typeof p.email === 'string' && p.email) || (user && user.email) || '').slice(0, 160);
    const name = String((typeof p.name === 'string' && p.name) || email.split('@')[0] || 'admin').slice(0, 60);
    const rec = {
      email: email,
      name: name,
      status: 'approved',
      createdAt: (typeof p.createdAt === 'number' && p.createdAt > 0) ? p.createdAt : ts,
      updatedAt: ts,
      deleted: false,
    };
    // 이전에 soft delete 된 기록이면 deletedAt/deletedBy(이력)는 형식이 맞을 때만 그대로 보존한다.
    if (typeof p.deletedAt === 'number' && p.deletedAt > 0) rec.deletedAt = p.deletedAt;
    if (typeof p.deletedBy === 'string' && p.deletedBy.length > 0 && p.deletedBy.length <= 128) rec.deletedBy = p.deletedBy;
    return rec;
  };
  Q.adminApprovedSpRecord = function (sp, fallback, ts) {
    const s = (sp && typeof sp === 'object') ? sp : {};
    const fb2 = fallback || {};
    const email = String((typeof s.email === 'string' && s.email) || fb2.email || '').slice(0, 160);
    const name = String((typeof s.name === 'string' && s.name) || fb2.name || 'admin').slice(0, 60);
    const rec = {
      email: email,
      name: name,
      status: 'approved',
      createdAt: (typeof s.createdAt === 'number' && s.createdAt > 0) ? s.createdAt : ts,
      updatedAt: ts,
      deleted: false,
    };
    if (typeof s.deletedAt === 'number' && s.deletedAt > 0) rec.deletedAt = s.deletedAt;
    if (typeof s.deletedBy === 'string' && s.deletedBy.length > 0 && s.deletedBy.length <= 128) rec.deletedBy = s.deletedBy;
    return rec;
  };
  const adminApproveInflight = {};
  Q.autoApproveAdmin = function (user, profile) {
    const uid = user && user.uid;
    if (!uid || !fb.ready || !fb.db) return Promise.resolve(profile);
    if (adminApproveInflight[uid]) return adminApproveInflight[uid];
    adminApproveInflight[uid] = (async function () {
      try {
        const usersRef = fb.db.ref('users/' + uid);
        // 동시 호출(auth 리스너 + 회원가입 폼 등)에도 안전하도록 현재 값을 다시 확인한다.
        let prev = profile || null;
        try { prev = (await usersRef.once('value')).val() || null; } catch (_) {}
        if (!prev || prev.status !== 'approved' || prev.deleted === true) {
          const rec = Q.adminApprovedUserRecord(user, prev, Q.serverTs());
          await usersRef.set(rec);
          prev = rec;
        }
        // signupPending 인덱스는 best-effort — 실패해도 관리자 로그인/콘솔을 막지 않는다.
        try {
          const spRef = fb.db.ref('signupPending/' + uid);
          const sp = (await spRef.once('value')).val();
          if (sp && (sp.status !== 'approved' || sp.deleted === true)) {
            await spRef.set(Q.adminApprovedSpRecord(sp, prev, Q.serverTs()));
          }
        } catch (_) { /* 인덱스는 best-effort */ }
        return prev;
      } catch (e) {
        console.warn('[Quiz] 관리자 자동 승인 실패', e);
        return profile;
      } finally {
        delete adminApproveInflight[uid];
      }
    })();
    return adminApproveInflight[uid];
  };

  /* ── IP 조회 (2.5초 타임아웃, 실패해도 재생을 막지 않음) ─────────────── */
  function fetchJsonTimeout(url, ms) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      let timer = null;
      let ctrl = null;
      try {
        if (typeof AbortController !== 'undefined') ctrl = new AbortController();
        timer = setTimeout(() => { try { if (ctrl) ctrl.abort(); } catch (_) {} finish(null); }, ms);
        fetch(url, { signal: ctrl ? ctrl.signal : undefined, cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : null))
          .then((j) => finish(j))
          .catch(() => finish(null));
      } catch (_) { finish(null); }
    });
  }
  Q.fetchIps = function () {
    const endpoints = window.QUIZ_IP_ENDPOINTS || { v4: 'https://api.ipify.org?format=json', v64: 'https://api64.ipify.org?format=json' };
    const ms = window.QUIZ_IP_TIMEOUT_MS || 2500;
    return Promise.all([
      fetchJsonTimeout(endpoints.v4, ms),
      fetchJsonTimeout(endpoints.v64, ms),
    ]).then(([a, b]) => {
      const ip4 = (a && typeof a.ip === 'string') ? a.ip.trim().slice(0, 64) : '';
      const ip64 = (b && typeof b.ip === 'string') ? b.ip.trim().slice(0, 64) : '';
      return {
        ip: ip4,
        ip6: ip64.indexOf(':') >= 0 ? ip64 : '',
        ipKey: Q.ipKey(ip4 || ip64),
      };
    });
  };
  Q.ipKey = function (ip) {
    const s = String(ip || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 60);
    if (!s || s.replace(/_/g, '').length < 2) return '';
    return 'ip_' + s;
  };

  /* ── 디바이스 텔레메트리 ─────────────────────────────────────────────── */
  function gcd(a, b) { while (b) { const t = b; b = a % b; a = t; } return a || 1; }
  Q.estimateRefreshRate = function (samples) {
    samples = samples || 12;
    return new Promise((resolve) => {
      if (typeof requestAnimationFrame !== 'function') { resolve(0); return; }
      let last = 0, count = 0, sum = 0, n = 0, finished = false;
      const done = () => { if (finished) return; finished = true; if (n === 0) { resolve(0); return; } resolve(Math.max(0, Math.min(360, Math.round(1000 / (sum / n))))); };
      const guard = setTimeout(done, 2200);
      const step = (t) => {
        if (finished) return;
        if (last > 0) {
          const dt = t - last;
          if (dt > 0 && dt < 120) { sum += dt; n++; }
        }
        last = t; count++;
        if (count > samples) { clearTimeout(guard); done(); return; }
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  };
  Q.collectDeviceInfo = async function () {
    const scr = window.screen || {};
    const sw = Math.max(0, Math.floor(Number(scr.width) || 0)) || Math.max(0, Math.floor(window.innerWidth || 0));
    const sh = Math.max(0, Math.floor(Number(scr.height) || 0)) || Math.max(0, Math.floor(window.innerHeight || 0));
    const dpr = Math.min(10, Math.max(0, Math.round((window.devicePixelRatio || 1) * 100) / 100));
    const physW = Math.min(40000, Math.round(sw * dpr));
    const physH = Math.min(40000, Math.round(sh * dpr));
    const g = gcd(sw, sh);
    const aspect = sw > 0 && sh > 0 ? (sw / g) + ':' + (sh / g) : '';
    const iw = Math.max(0, Math.floor(window.innerWidth || 0));
    const ih = Math.max(0, Math.floor(window.innerHeight || 0));
    const orient = (scr.orientation && scr.orientation.type) ? String(scr.orientation.type)
      : (iw > ih ? 'landscape' : (iw < ih ? 'portrait' : 'square'));
    let hz = 0;
    try { hz = await Q.estimateRefreshRate(12); } catch (_) { hz = 0; }
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection || {};
    const info = {
      screenW: Math.min(20000, sw), screenH: Math.min(20000, sh),
      innerW: Math.min(20000, iw), innerH: Math.min(20000, ih),
      dpr: dpr,
      physW: physW, physH: physH,
      aspect: String(aspect).slice(0, 16),
      orientation: (orient === 'landscape-primary' || orient === 'landscape-secondary' || orient === 'landscape') ? 'landscape'
        : (orient === 'portrait-primary' || orient === 'portrait-secondary' || orient === 'portrait') ? 'portrait'
        : (orient === 'square') ? 'square' : '',
      refreshHz: Math.max(0, Math.min(360, Number(hz) || 0)),
      ua: String(navigator.userAgent || '').slice(0, 400),
      platform: String((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '').slice(0, 80),
      lang: String(navigator.language || '').slice(0, 32),
      tz: (() => { try { return String(Intl.DateTimeFormat().resolvedOptions().timeZone || '').slice(0, 64); } catch (_) { return ''; } })(),
      referrer: String(document.referrer || '').slice(0, 400),
      netType: String(conn.effectiveType || '').slice(0, 32),
      downlink: Math.max(0, Math.min(10000, Number(conn.downlink) || 0)),
    };
    return info;
  };
  Q.emptyDeviceInfo = function () {
    return { screenW: 0, screenH: 0, innerW: 0, innerH: 0, dpr: 0, physW: 0, physH: 0, aspect: '', orientation: '', refreshHz: 0, ua: '', platform: '', lang: '', tz: '', referrer: '', netType: '', downlink: 0 };
  };

  /* ── 제재 · 운영 기록 (moderationLogs — append-only, 수정·삭제 불가) ── */
  Q.logModeration = async function (event, extra) {
    extra = extra || {};
    if (!fb.ready || !fb.db) return;
    try {
      const cur = fb.auth && fb.auth.currentUser;
      const rec = {
        event: String(event).slice(0, 40),
        actorUid: String((cur && cur.uid) || extra.actorUid || '').slice(0, 128),
        actorEmail: String((cur && cur.email) || extra.actorEmail || '').slice(0, 160),
        actorRole: ['admin', 'subadmin', 'user'].indexOf(extra.actorRole) >= 0 ? extra.actorRole : 'user',
        targetUid: String(extra.targetUid || '').slice(0, 128),
        targetEmail: String(extra.targetEmail || '').slice(0, 160),
        targetIp: String(extra.targetIp || '').slice(0, 64),
        outcome: extra.outcome === 'fail' ? 'fail' : 'ok',
        detail: String(extra.detail || '').slice(0, 500),
        ts: Q.serverTs(),
      };
      await fb.db.ref('moderationLogs').push(rec);
    } catch (e) { /* 기록 실패가 본 작업을 막지 않는다 */ }
  };

  /* ── 로그 기록 (스키마는 database.rules.json 과 1:1) ─────────────────── */
  Q.logAccess = async function (event, extra) {
    extra = extra || {};
    if (!fb.ready || !fb.db) return;
    try {
      const cur = fb.auth && fb.auth.currentUser;
      const dev = extra.device || await Q.collectDeviceInfo();
      const roleVal = extra.role || '';
      const rec = {
        event: String(event).slice(0, 40),
        outcome: ['ok', 'fail', 'blocked', 'none'].indexOf(extra.outcome) >= 0 ? extra.outcome : 'none',
        reason: String(extra.reason || '').slice(0, 80),
        ts: Q.serverTs(),
        uid: String((cur && cur.uid) || extra.uid || '').slice(0, 128),
        email: String((cur && cur.email) || extra.email || '').slice(0, 160),
        role: ['admin', 'subadmin', 'user'].indexOf(roleVal) >= 0 ? roleVal : '',
        quizId: String(extra.quizId || '').slice(0, 64),
        ip: String(extra.ip || '').slice(0, 64),
        ip6: String(extra.ip6 || '').slice(0, 64),
        ipKey: String(extra.ipKey || '').slice(0, 80),
        screenW: Math.floor(dev.screenW || 0), screenH: Math.floor(dev.screenH || 0),
        innerW: Math.floor(dev.innerW || 0), innerH: Math.floor(dev.innerH || 0),
        dpr: Number(dev.dpr) || 0,
        physW: Math.floor(dev.physW || 0), physH: Math.floor(dev.physH || 0),
        aspect: String(dev.aspect || '').slice(0, 16),
        orientation: String(dev.orientation || '').slice(0, 12),
        refreshHz: Math.round(Number(dev.refreshHz) || 0),
        ua: String(dev.ua || '').slice(0, 400),
        platform: String(dev.platform || '').slice(0, 80),
        lang: String(dev.lang || '').slice(0, 32),
        tz: String(dev.tz || '').slice(0, 64),
        referrer: String(dev.referrer || '').slice(0, 400),
        netType: String(dev.netType || '').slice(0, 32),
        downlink: Number(dev.downlink) || 0,
        deleted: false,
      };
      await fb.db.ref('accessLogs').push(rec);
    } catch (e) { /* 로그 실패가 본 작업을 막지 않는다 */ }
  };
  Q.logAudit = async function (event, extra) {
    extra = extra || {};
    if (!fb.ready || !fb.db) return;
    try {
      const cur = fb.auth && fb.auth.currentUser;
      const rec = {
        event: String(event).slice(0, 40),
        actorUid: String((cur && cur.uid) || extra.actorUid || '').slice(0, 128),
        actorEmail: String((cur && cur.email) || extra.actorEmail || '').slice(0, 160),
        actorRole: ['admin', 'subadmin', 'user'].indexOf(extra.actorRole) >= 0 ? extra.actorRole : 'user',
        targetUid: String(extra.targetUid || '').slice(0, 128),
        targetEmail: String(extra.targetEmail || '').slice(0, 160),
        quizId: String(extra.quizId || '').slice(0, 64),
        outcome: extra.outcome === 'fail' ? 'fail' : 'ok',
        detail: String(extra.detail || '').slice(0, 500),
        ts: Q.serverTs(),
        deleted: false,
      };
      if (extra.reauthenticated === true) rec.reauthenticated = true;
      await fb.db.ref('auditLogs').push(rec);
    } catch (e) { /* ignore */ }
  };

  /* ── QR 코드 (로컬 qrcode-generator.js, MIT) ─────────────────────────── */
  Q.qrSvg = function (text, opts) {
    opts = opts || {};
    const margin = opts.margin === undefined ? 4 : opts.margin;
    try {
      if (typeof window.qrcode !== 'function') return '';
      const qr = window.qrcode(0, 'M');
      qr.addData(String(text));
      qr.make();
      const n = qr.getModuleCount();
      const size = n + margin * 2;
      let path = '';
      for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
          if (qr.isDark(r, c)) path += 'M' + (c + margin) + ',' + (r + margin) + 'h1v1h-1z';
        }
      }
      return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + size + ' ' + size + '" shape-rendering="crispEdges" role="img" aria-label="QR 코드">' +
        '<rect width="' + size + '" height="' + size + '" fill="#ffffff"/>' +
        '<path d="' + path + '" fill="#111111"/></svg>';
    } catch (e) { return ''; }
  };

  /* ── 토스트 / 모달 ───────────────────────────────────────────────────── */
  Q.toast = function (msg, kind) {
    let host = document.querySelector('.toast-host');
    if (!host) { host = document.createElement('div'); host.className = 'toast-host'; document.body.appendChild(host); }
    const el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = msg;
    host.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .25s'; setTimeout(() => el.remove(), 260); }, 2600);
  };
  Q.openModal = function (html, opts) {
    opts = opts || {};
    Q.closeModal();
    const bg = document.createElement('div');
    bg.className = 'modal-backdrop';
    bg.id = 'modalBackdrop';
    bg.innerHTML = '<div class="modal' + (opts.wide ? ' wide' : '') + '" role="dialog" aria-modal="true">' + html + '</div>';
    // 닫기 요청(배경 클릭 · Esc · onDismiss)은 모달별로 처리한다. dismissible:false 면 무시.
    bg._dismiss = () => {
      if (opts.dismissible === false) return;
      if (typeof opts.onDismiss === 'function') opts.onDismiss();
      else Q.closeModal();
    };
    bg.addEventListener('mousedown', (e) => { if (e.target === bg) bg._dismiss(); });
    document.body.appendChild(bg);
    return bg.querySelector('.modal');
  };
  Q.closeModal = function () {
    const m = document.getElementById('modalBackdrop');
    if (m) m.remove();
  };
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const m = document.getElementById('modalBackdrop');
    if (!m) return;
    if (typeof m._dismiss === 'function') m._dismiss(); else m.remove();
  });

  /* ── 다운로드 ────────────────────────────────────────────────────────── */
  Q.downloadBlob = function (filename, blob) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  };
  Q.downloadText = function (filename, text, mime) {
    Q.downloadBlob(filename, new Blob([text], { type: mime || 'application/json;charset=utf-8' }));
  };

  /* ── 테마 ────────────────────────────────────────────────────────────── */
  Q.applyTheme = function (theme) {
    const t = theme || localStorage.getItem('quiz-theme') || (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    document.documentElement.setAttribute('data-theme', t);
    Q.$$('.theme-toggle').forEach((b) => { b.textContent = t === 'dark' ? '☀️' : '🌙'; b.setAttribute('aria-label', t === 'dark' ? '라이트 모드로' : '다크 모드로'); });
    return t;
  };
  Q.toggleTheme = function () {
    const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    const next = cur === 'dark' ? 'light' : 'dark';
    localStorage.setItem('quiz-theme', next);
    Q.applyTheme(next);
  };
  document.addEventListener('click', (e) => {
    const t = e.target && e.target.closest ? e.target.closest('.theme-toggle') : null;
    if (t) Q.toggleTheme();
  });

  /* ── 인증 오류 메시지 ────────────────────────────────────────────────── */
  Q.authErrorMsg = function (err) {
    const code = (err && err.code) || '';
    const map = {
      'auth/invalid-credential': '이메일 또는 비밀번호가 올바르지 않아요.',
      'auth/invalid-email': '이메일 형식이 올바르지 않아요.',
      'auth/user-not-found': '등록되지 않은 이메일이에요.',
      'auth/wrong-password': '비밀번호가 올바르지 않아요.',
      'auth/email-already-in-use': '이미 가입된 이메일이에요.',
      'auth/weak-password': '비밀번호는 6자 이상이어야 해요.',
      'auth/too-many-requests': '시도가 너무 많아요. 잠시 후 다시 시도해 주세요.',
      'auth/network-request-failed': '네트워크 연결을 확인해 주세요.',
      'auth/operation-not-allowed': 'Firebase 콘솔에서 이메일/비밀번호 로그인이 꺼져 있어요.',
      'auth/missing-password': '비밀번호를 입력해 주세요.',
    };
    return map[code] || ('오류가 발생했어요 (' + (code || (err && err.message) || 'unknown') + ')');
  };

  window.Quiz = Q;
})();
