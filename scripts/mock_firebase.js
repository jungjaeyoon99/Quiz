/* ==========================================================================
   Quiz — scripts/mock_firebase.js
   UI 스모크 테스트 전용 '가짜 Firebase SDK' (브라우저 인메모리, 실제 DB 접근 0)
   실제 firebase-*-compat.js 요청을 가로채 이 파일로 응답한다.
   seed: window.__QUIZ_MOCK_SEED = { db: {...}, accounts: { uid: {email, password} } }
   ========================================================================== */
(function () {
  'use strict';
  if (window.firebase) return;

  const SEED = window.__QUIZ_MOCK_SEED || {};
  const DB_KEY = '__quiz_mock_db_v1';
  const AUTH_KEY = '__quiz_mock_auth_user';
  let DB;
  try { const saved = sessionStorage.getItem(DB_KEY); DB = saved ? JSON.parse(saved) : JSON.parse(JSON.stringify(SEED.db || {})); }
  catch (_) { DB = JSON.parse(JSON.stringify(SEED.db || {})); }
  function persistDb() { try { sessionStorage.setItem(DB_KEY, JSON.stringify(DB)); } catch (_) {} }
  const accounts = JSON.parse(JSON.stringify(SEED.accounts || {}));
  window.__mockOps = [];
  window.__mockReads = [];
  let listeners = [];
  let pushSeq = 0;

  function deepClone(o) { return o === undefined ? undefined : JSON.parse(JSON.stringify(o)); }
  function resolveTs(v) {
    if (v && typeof v === 'object') {
      if (v['.sv'] === 'timestamp') return Date.now();
      const out = Array.isArray(v) ? [] : {};
      Object.keys(v).forEach((k) => { out[k] = resolveTs(v[k]); });
      return out;
    }
    return v;
  }
  function normPath(p) { return String(p || '').split('/').filter(Boolean).join('/'); }
  function getPath(path) {
    const segs = normPath(path).split('/').filter(Boolean);
    let cur = DB;
    for (const s of segs) {
      if (cur == null || typeof cur !== 'object') return null;
      cur = cur[s];
    }
    return cur === undefined ? null : deepClone(cur);
  }
  function setPath(path, val) {
    const segs = normPath(path).split('/').filter(Boolean);
    if (!segs.length) { DB = deepClone(val) || {}; return; }
    let cur = DB;
    for (let i = 0; i < segs.length - 1; i++) {
      if (cur[segs[i]] == null || typeof cur[segs[i]] !== 'object') cur[segs[i]] = {};
      cur = cur[segs[i]];
    }
    if (val === null || val === undefined) delete cur[segs[segs.length - 1]];
    else cur[segs[segs.length - 1]] = deepClone(val);
    persistDb();
  }
  function snapVal(path, limit) {
    let v = getPath(path);
    if (limit && v && typeof v === 'object') {
      const keys = Object.keys(v).sort();
      const keep = keys.slice(-limit);
      const out = {};
      keep.forEach((k) => { out[k] = v[k]; });
      v = out;
    }
    return v;
  }
  function makeSnap(q) {
    const v = snapVal(q.path, q.limit);
    return {
      key: normPath(q.path).split('/').pop() || null,
      val() { return deepClone(v); },
      exists() { return v !== null && v !== undefined; },
    };
  }
  function related(a, b) { return a === b || a === '' || b === '' || a.indexOf(b + '/') === 0 || b.indexOf(a + '/') === 0; }
  function notify(path) {
    listeners.slice().forEach((l) => {
      if (related(l.path, path)) {
        try { l.cb(makeSnap(l)); } catch (e) { console.error(e); }
      }
    });
  }

  function makeQuery(q) {
    return {
      once() { window.__mockReads.push(q.path); return Promise.resolve(makeSnap(q)); },
      on(ev, cb) { const l = { path: q.path, limit: q.limit, cb }; listeners.push(l); setTimeout(() => { try { cb(makeSnap(q)); } catch (e) { console.error(e); } }, 0); return cb; },
      off(ev, cb) { if (cb) listeners = listeners.filter((l) => !(l.path === q.path && l.limit === q.limit && l.cb === cb)); else listeners = listeners.filter((l) => l.path !== q.path); },
    };
  }

  function makeRef(path) {
    path = normPath(path);
    return {
      key: path.split('/').pop() || null,
      child(p) { return makeRef(path ? path + '/' + p : p); },
      once() { window.__mockReads.push(path); return Promise.resolve(makeSnap({ path })); },
      on(ev, cb) { const l = { path, cb }; listeners.push(l); setTimeout(() => { try { cb(makeSnap({ path })); } catch (e) { console.error(e); } }, 0); return cb; },
      off(ev, cb) { if (cb) listeners = listeners.filter((l) => !(l.path === path && l.cb === cb)); else listeners = listeners.filter((l) => l.path !== path); },
      set(val) {
        const resolved = resolveTs(val);
        window.__mockOps.push({ op: 'set', path, value: deepClone(resolved) });
        setPath(path, resolved);
        setTimeout(() => notify(path), 0);
        return Promise.resolve();
      },
      remove() {
        window.__mockOps.push({ op: 'remove', path });
        setPath(path, null);
        setTimeout(() => notify(path), 0);
        return Promise.resolve();
      },
      update(obj) {
        Object.keys(obj).forEach((k) => {
          const p = path ? path + '/' + k : k;
          const resolved = resolveTs(obj[k]);
          window.__mockOps.push({ op: 'set', path: p, value: deepClone(resolved) });
          setPath(p, resolved);
        });
        setTimeout(() => notify(path), 0);
        return Promise.resolve();
      },
      push(val) {
        pushSeq++;
        const key = '-Nmock' + pushSeq + Math.random().toString(36).slice(2, 6);
        const p = path ? path + '/' + key : key;
        if (val === undefined) return makeRef(p);
        const resolved = resolveTs(val);
        window.__mockOps.push({ op: 'set', path: p, value: deepClone(resolved) });
        setPath(p, resolved);
        setTimeout(() => notify(path), 0);
        const pr = Promise.resolve({ key });
        pr.key = key;
        return pr;
      },
      orderByKey() {
        const q = { path, limit: null };
        return { limitToLast(n) { q.limit = n; return makeQuery(q); } };
      },
    };
  }

  /* ── auth ─────────────────────────────────────────────────────────────── */
  let currentUser = null;
  let authListeners = [];
  function makeUser(uid, email) {
    const u = {
      uid: uid,
      email: email,
      /* 실제 SDK 와 동일한 재인증 흐름: EmailAuthProvider.credential(user.email, pw) → user.reauthenticateWithCredential(cred) */
      reauthenticateWithCredential(cred) {
        return new Promise((resolve, reject) => {
          const acc = accounts[uid];
          const pw = cred && typeof cred.password === 'string' ? cred.password : '';
          if (!acc || String(acc.email).toLowerCase() !== String(email || '').toLowerCase() || String(acc.password) !== pw) {
            const e = new Error('Firebase: Error (auth/invalid-credential).'); e.code = 'auth/invalid-credential'; reject(e); return;
          }
          resolve({ user: u });
        });
      },
    };
    return u;
  }
  (function restoreAuth() {
    try {
      const saved = sessionStorage.getItem(AUTH_KEY);
      if (saved) {
        const o = JSON.parse(saved);
        if (o && o.uid) { currentUser = makeUser(o.uid, o.email || (accounts[o.uid] && accounts[o.uid].email) || ''); return; }
      }
    } catch (_) {}
    if (window.__MOCK_AUTH_UID && accounts[window.__MOCK_AUTH_UID]) {
      currentUser = makeUser(window.__MOCK_AUTH_UID, accounts[window.__MOCK_AUTH_UID].email);
    }
  })();
  function persistAuth() { try { if (currentUser) sessionStorage.setItem(AUTH_KEY, JSON.stringify({ uid: currentUser.uid, email: currentUser.email })); else sessionStorage.removeItem(AUTH_KEY); } catch (_) {} }
  function emitAuth() { persistAuth(); authListeners.slice().forEach((cb) => setTimeout(() => { try { cb(currentUser); } catch (e) { console.error(e); } }, 0)); }
  const authObj = {
    get currentUser() { return currentUser; },
    onAuthStateChanged(cb) { authListeners.push(cb); const u = currentUser; setTimeout(() => { try { cb(u); } catch (e) { console.error(e); } }, 0); return () => { authListeners = authListeners.filter((x) => x !== cb); }; },
    signInWithEmailAndPassword(email, pw) {
      return new Promise((resolve, reject) => {
        const ent = Object.keys(accounts).map((uid) => [uid, accounts[uid]]).find(([, a]) => a.email.toLowerCase() === String(email).toLowerCase());
        if (!ent || ent[1].password !== String(pw)) {
          const e = new Error('Firebase: Error (auth/invalid-credential).'); e.code = 'auth/invalid-credential'; reject(e); return;
        }
        currentUser = makeUser(ent[0], ent[1].email);
        emitAuth();
        resolve({ user: currentUser });
      });
    },
    createUserWithEmailAndPassword(email, pw) {
      return new Promise((resolve, reject) => {
        if (Object.keys(accounts).some((uid) => accounts[uid].email.toLowerCase() === String(email).toLowerCase())) {
          const e = new Error('Firebase: Error (auth/email-already-in-use).'); e.code = 'auth/email-already-in-use'; reject(e); return;
        }
        if (String(pw).length < 6) { const e = new Error('Firebase: Error (auth/weak-password).'); e.code = 'auth/weak-password'; reject(e); return; }
        const uid = 'uid-new' + (Object.keys(accounts).length + 1);
        accounts[uid] = { email: String(email), password: String(pw) };
        currentUser = makeUser(uid, String(email));
        emitAuth();
        resolve({ user: currentUser });
      });
    },
    signOut() { currentUser = null; emitAuth(); return Promise.resolve(); },
  };

  /* ── firebase namespace ───────────────────────────────────────────────── */
  const appObj = { name: '[DEFAULT]' };
  const firebase = {
    apps: [],
    initializeApp() { if (!firebase.apps.length) firebase.apps.push(appObj); return appObj; },
    app() { return appObj; },
    auth() { return authObj; },
    database() { return dbObj; },
  };
  const dbObj = {
    ref(path) { return makeRef(path); },
    ServerValue: { TIMESTAMP: { '.sv': 'timestamp' } },
  };
  /* firebase.auth.EmailAuthProvider.credential(email, password) (compat SDK) */
  firebase.auth.EmailAuthProvider = {
    credential(email, password) {
      return { providerId: 'password', email: String(email || ''), password: String(password || ''), _mockCredential: true };
    },
  };
  window.firebase = firebase;

  /* 테스트 헬퍼: 서버 측 변경 시뮬레이션 (리스너 알림) */
  window.__mockUpdate = function (path, value) { setPath(path, deepClone(value)); notify(normPath(path)); };  // setPath persists
  window.__mockGet = function (path) { return getPath(path); };
  window.__mockDump = function () { return deepClone(DB); };
  window.__mockClearOps = function () { window.__mockOps.length = 0; window.__mockReads.length = 0; };
})();
