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
    try {
      const ts = Q.serverTs();
      const email = user.email || '';
      const rec = {
        email: email,
        name: (profile && profile.name) || email.split('@')[0].slice(0, 60),
        status: 'approved',
        createdAt: (profile && typeof profile.createdAt === 'number') ? profile.createdAt : ts,
        updatedAt: ts,
        deleted: false,
      };
      await Q.fb.db.ref('users/' + user.uid).set(rec);
      // signupPending 인덱스도 함께 승인 처리 (있을 때만)
      try {
        const spSnap = await Q.fb.db.ref('signupPending/' + user.uid).once('value');
        const sp = spSnap.val();
        if (sp && sp.status !== 'approved') {
          await Q.fb.db.ref('signupPending/' + user.uid).set({
            email: sp.email || email, name: sp.name || rec.name, status: 'approved',
            createdAt: sp.createdAt || rec.createdAt, updatedAt: ts, deleted: sp.deleted === true,
          });
        }
      } catch (_) { /* 인덱스는 best-effort */ }
    } catch (e) { console.warn('[Quiz] 관리자 자동 승인 실패', e); }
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
      await Q.fb.db.ref('users/' + user.uid).set({
        email: emailVal, name: name, status: 'pending', createdAt: ts, updatedAt: ts, deleted: false,
      });
      await Q.fb.db.ref('signupPending/' + user.uid).set({
        email: emailVal, name: name, status: 'pending', createdAt: ts, updatedAt: ts, deleted: false,
      });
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
