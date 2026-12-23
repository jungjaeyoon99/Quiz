/* ==========================================================================
   Quiz — js/auth.js  (index.html: 이메일/비밀번호 로그인 + 회원가입 + 승인 대기)
   ========================================================================== */
(function () {
  'use strict';
  const Q = window.Quiz;
  const el = {};
  let fbReady = false;
  let profileRef = null;
  let profileHandler = null;
  let redirecting = false;
  let currentMode = 'login';

  function $(id) { return document.getElementById(id); }

  function setMsg(text, kind) {
    if (!el.authMsg) return;
    el.authMsg.textContent = text || '';
    el.authMsg.style.color = kind === 'ok' ? 'var(--ok)' : (kind === 'muted' ? 'var(--muted)' : 'var(--danger)');
  }

  function showForm(mode) {
    currentMode = mode === 'signup' ? 'signup' : 'login';
    const isLogin = currentMode === 'login';
    el.tabLogin.classList.toggle('active', isLogin);
    el.tabSignup.classList.toggle('active', !isLogin);
    el.tabLogin.setAttribute('aria-selected', String(isLogin));
    el.tabSignup.setAttribute('aria-selected', String(!isLogin));
    el.loginForm.hidden = !isLogin;
    el.signupForm.hidden = isLogin;
    setMsg('');
  }

  function showStatus(profile, user) {
    el.authForms.hidden = true;
    el.statusPanel.hidden = false;
    el.statusEmail.textContent = (user && user.email) || (profile && profile.email) || '—';
    el.statusUid.textContent = (user && user.uid) || '—';
    const status = profile ? profile.status : null;
    if (!profile) {
      el.statusEmoji.textContent = '⏳';
      el.statusTitle.textContent = '가입 정보를 준비하고 있어요';
      el.statusDesc.textContent = '잠시만 기다려 주세요. 자동으로 승인 대기 상태가 돼요.';
      return;
    }
    if (profile.deleted === true) {
      el.statusEmoji.textContent = '🚫';
      el.statusTitle.textContent = '비활성화된 계정이에요';
      el.statusDesc.textContent = '관리자가 이 계정을 휴지통으로 보냈어요. 다시 사용하려면 관리자에게 복구를 요청하세요.';
      return;
    }
    if (status === 'rejected') {
      el.statusEmoji.textContent = '❌';
      el.statusTitle.textContent = '가입이 거부되었어요';
      el.statusDesc.textContent = '가입 승인이 거부된 계정이에요. 필요하면 관리자에게 다시 승인을 요청하세요.';
      return;
    }
    // pending
    el.statusEmoji.textContent = '⏳';
    el.statusTitle.textContent = '승인 대기 중이에요';
    el.statusDesc.textContent = '관리자(또는 승인 권한을 받은 부관리자)가 승인하면 이 화면이 자동으로 콘솔로 이동해요.';
  }

  function stopWatching() {
    if (profileRef && profileHandler) { try { profileRef.off('value', profileHandler); } catch (_) {} }
    profileRef = null; profileHandler = null;
  }

  function watchProfile(uid) {
    stopWatching();
    profileRef = Q.fb.db.ref('users/' + uid);
    profileHandler = profileRef.on('value', (snap) => {
      const p = snap.val();
      if (p && p.status === 'approved' && p.deleted !== true) { redirectToAdmin(); }
      else if (p) { showStatus(p, Q.fb.auth.currentUser); }
    });
  }

  function redirectToAdmin() {
    if (redirecting) return;
    redirecting = true;
    location.replace('admin/');
  }

  async function autoApproveAdmin(user, profile) {
    // 공통 구현: users/{uid} 가 없으면 approved 로 생성, pending/deleted 면 approved 로 정리(createdAt/email/name 유지)
    return Q.autoApproveAdmin(user, profile);
  }

  async function logLoginOnce(user, role) {
    try {
      const key = 'quiz-login-logged:' + user.uid;
      if (sessionStorage.getItem(key)) return;
      sessionStorage.setItem(key, '1');
      await Q.logAccess('auth.login', { outcome: 'ok', role: role });
    } catch (_) {}
  }

  async function handleAuth(user) {
    if (!user) {
      stopWatching();
      redirecting = false;
      el.statusPanel.hidden = true;
      el.authForms.hidden = false;
      return;
    }
    if (redirecting) return;
    try {
      const [userSnap, roleSnap] = await Promise.all([
        Q.fb.db.ref('users/' + user.uid).once('value'),
        Q.fb.db.ref('roles/' + user.uid).once('value'),
      ]);
      let profile = userSnap.val();
      const role = Q.roleOf(roleSnap.val());
      if (role === 'admin') {
        if (!profile || profile.status !== 'approved' || profile.deleted === true) {
          await autoApproveAdmin(user, profile);
        }
        await logLoginOnce(user, 'admin');
        redirectToAdmin();
        return;
      }
      if (profile && profile.status === 'approved' && profile.deleted !== true) {
        await logLoginOnce(user, role);
        redirectToAdmin();
        return;
      }
      showStatus(profile, user);
      watchProfile(user.uid);
    } catch (e) {
      console.error('[Quiz] 프로필 확인 실패', e);
      setMsg('계정 정보를 확인하지 못했어요. 잠시 후 다시 시도해 주세요.');
    }
  }

  async function onLogin(e) {
    e.preventDefault();
    if (!fbReady) return;
    const email = el.loginEmail.value.trim();
    const pw = el.loginPassword.value;
    if (!email || !pw) { setMsg('이메일과 비밀번호를 입력해 주세요.'); return; }
    el.loginBtn.disabled = true;
    setMsg('로그인 중…', 'muted');
    try {
      await Q.fb.auth.signInWithEmailAndPassword(email, pw);
      setMsg('');
    } catch (err) {
      setMsg(Q.authErrorMsg(err));
      Q.logAccess('auth.login.fail', { outcome: 'fail', reason: String((err && err.code) || 'auth-error').slice(0, 80), email: email });
    } finally {
      el.loginBtn.disabled = false;
    }
  }

  async function onSignup(e) {
    e.preventDefault();
    if (!fbReady) return;
    const email = el.signupEmail.value.trim();
    const pw = el.signupPassword.value;
    const pw2 = el.signupPassword2.value;
    if (!email) { setMsg('이메일을 입력해 주세요.'); return; }
    if (!pw || pw.length < 6) { setMsg('비밀번호는 6자 이상으로 정해 주세요.'); return; }
    if (pw !== pw2) { setMsg('비밀번호가 서로 달라요.'); return; }
    el.signupBtn.disabled = true;
    setMsg('가입 처리 중…', 'muted');
    try {
      const cred = await Q.fb.auth.createUserWithEmailAndPassword(email, pw);
      const user = cred.user;
      const ts = Q.serverTs();
      const name = email.split('@')[0].slice(0, 60);
      const emailVal = user.email || email;
      // 이미 관리자 역할(roles/{uid} === 'admin')이 부여된 계정이면 pending 을 거치지 않고 곧바로 승인한다.
      // (onAuthStateChanged 와 users/{uid} pending 쓰기가 경합하지 않도록 여기서 먼저 처리)
      let roleVal = null;
      try { roleVal = (await Q.fb.db.ref('roles/' + user.uid).once('value')).val(); } catch (_) {}
      if (Q.roleOf(roleVal) === 'admin') {
        const rec = await autoApproveAdmin(user, null);
        setMsg('');
        if (rec && rec.status === 'approved') Q.logAccess('auth.signup', { outcome: 'ok', role: 'admin' });
        redirectToAdmin();
        return;
      }
      // 회원가입 자동 승인(관리자 전용 토글 settings/autoApproveSignup)이 켜져 있으면
      // 승인 대기 없이 곧바로 status:'approved' + autoApproved:true 로 만든다.
      // (끄져 있거나 쓰기가 거부되면 기존 pending 대기 흐름으로 떨어진다)
      let autoApproveOn = false;
      try { autoApproveOn = (await Q.fb.db.ref('settings/autoApproveSignup').once('value')).val() === true; } catch (_) { autoApproveOn = false; }
      let autoApproved = false;
      if (autoApproveOn) {
        try {
          await Q.fb.db.ref('users/' + user.uid).set({
            email: emailVal, name: name, status: 'approved', autoApproved: true, createdAt: ts, updatedAt: ts, deleted: false,
          });
          autoApproved = true;
        } catch (err) {
          if (!err || err.code !== 'PERMISSION_DENIED') throw err;
          autoApproved = false; // 토글이 막 꺼진 경우 등 — pending 흐름으로 폴백
        }
      }
      if (!autoApproved) {
        // users/{uid} 와 signupPending/{uid} 는 한 번의 멀티패스 업데이트로 함께 만든다.
        // 그래야 두 레코드의 createdAt(ServerValue.TIMESTAMP)이 같은 서버 시각으로 기록되고,
        // 나중에 부관리자가 승인할 때 users.createdAt === signupPending.createdAt (규칙의 createdAt 불변 검사)이 성립한다.
        await Q.fb.db.ref().update({
          ['users/' + user.uid]: {
            email: emailVal, name: name, status: 'pending', createdAt: ts, updatedAt: ts, deleted: false,
          },
          ['signupPending/' + user.uid]: {
            email: emailVal, name: name, status: 'pending', createdAt: ts, updatedAt: ts, deleted: false,
          },
        });
        // 부관리자 승인 대기 목록 인덱스(uid → true, write-once). admin 레코드 은닉을 위해 일반 가입자만 기록한다.
        try { await Q.fb.db.ref('signupQueue/' + user.uid).set(true); } catch (_) { /* best-effort */ }
      }
      setMsg('');
      Q.logAccess('auth.signup', { outcome: 'ok' });
    } catch (err) {
      setMsg(Q.authErrorMsg(err));
    } finally {
      el.signupBtn.disabled = false;
    }
  }

  async function onLogout() {
    const uid = Q.fb.auth.currentUser ? Q.fb.auth.currentUser.uid : '';
    try { if (uid) sessionStorage.removeItem('quiz-login-logged:' + uid); } catch (_) {}
    try { await Q.fb.auth.signOut(); } catch (_) {}
    showForm('login');
  }

  async function onRefreshStatus() {
    const user = Q.fb.auth.currentUser;
    if (!user) { showForm('login'); return; }
    setMsg('상태를 다시 확인하는 중…', 'muted');
    try {
      const snap = await Q.fb.db.ref('users/' + user.uid).once('value');
      const p = snap.val();
      if (p && p.status === 'approved' && p.deleted !== true) { redirectToAdmin(); return; }
      setMsg('');
      showStatus(p, user);
    } catch (_) { setMsg('상태를 확인하지 못했어요.'); }
  }

  function init() {
    el.authForms = $('authForms'); el.tabLogin = $('tabLogin'); el.tabSignup = $('tabSignup');
    el.loginForm = $('loginForm'); el.signupForm = $('signupForm');
    el.loginEmail = $('loginEmail'); el.loginPassword = $('loginPassword'); el.loginBtn = $('loginBtn');
    el.signupEmail = $('signupEmail'); el.signupPassword = $('signupPassword'); el.signupPassword2 = $('signupPassword2'); el.signupBtn = $('signupBtn');
    el.authMsg = $('authMsg'); el.configNotice = $('configNotice');
    el.statusPanel = $('statusPanel'); el.statusEmoji = $('statusEmoji'); el.statusTitle = $('statusTitle'); el.statusDesc = $('statusDesc');
    el.statusEmail = $('statusEmail'); el.statusUid = $('statusUid'); el.refreshStatusBtn = $('refreshStatusBtn'); el.logoutBtn = $('logoutBtn');

    Q.applyTheme();
    el.tabLogin.addEventListener('click', () => showForm('login'));
    el.tabSignup.addEventListener('click', () => showForm('signup'));
    el.loginForm.addEventListener('submit', onLogin);
    el.signupForm.addEventListener('submit', onSignup);
    el.logoutBtn.addEventListener('click', onLogout);
    el.refreshStatusBtn.addEventListener('click', onRefreshStatus);

    if (!Q.initFirebase()) {
      const placeholder = Q.isPlaceholderConfig();
      if (placeholder) Q.showSetupBanner();
      el.configNotice.hidden = false;
      if (placeholder) {
        el.configNotice.className = 'notice warn';
        el.configNotice.innerHTML = '⚙️ <strong>Firebase 설정이 아직 비어 있어요.</strong> <code>js/firebase-config.js</code> 의 <code>YOUR_...</code> 값을 Firebase 콘솔의 실제 값으로 바꾸면 로그인·회원가입이 켜집니다. (지금은 어떤 데이터도 쓰지 않아요)';
        el.loginBtn.disabled = true; el.signupBtn.disabled = true;
      } else {
        el.configNotice.className = 'notice danger';
        el.configNotice.textContent = 'Firebase SDK를 불러오지 못했어요. 인터넷 연결을 확인해 주세요.';
        el.loginBtn.disabled = true; el.signupBtn.disabled = true;
      }
      return;
    }
    fbReady = true;
    showForm('login');
    Q.fb.auth.onAuthStateChanged(handleAuth);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
