/* ==========================================================================
   Quiz — scripts/rule_engine.js
   Firebase Realtime Database 보안 규칙(database.rules.json) 로컬 평가 엔진.
   · check_rules.js 의 평가기(스냅샷 · 표현식 · 경로 해석)를 포트한 공용 모듈.
   · 브라우저(mock_firebase.js)에서는 window.QuizRuleEngine,
     Node 에서는 require('./rule_engine.js') 로 사용한다. (실제 DB 접근 0)

   실제 RTDB 의미론
     · .read  : 요청 경로의 조상/자기 노드 중 하나라도 true 이면 허용 (아래로 상속)
     · .write : 쓰기 경로의 조상/자기 노드 중 하나라도 true 이면 허용,
                단 쓰기 후 병합된(newData) 데이터로 평가한다.
     · .validate : .write 와 무관하게 항상 검사.
                쓰기 경로의 모든 조상(쓰기 후 병합 newData) + 쓰여진 하위 트리 전체.
                (newData 가 없는 삭제 노드에서는 .validate 를 건너뛴다)
     · ServerValue.TIMESTAMP 는 호출자(mock)가 규칙의 now 와 같은 값으로 먼저 치환한다.
   ========================================================================== */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.QuizRuleEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function clone(v) {
    if (v === undefined || v === null) return v === null ? null : undefined;
    if (typeof v !== 'object') return v;
    return JSON.parse(JSON.stringify(v));
  }

  function normalizePath(p) {
    return String(p == null ? '' : p).split('/').filter(Boolean).join('/');
  }

  function dataAt(rootObj, path) {
    const segs = normalizePath(path).split('/').filter(Boolean);
    let cur = rootObj;
    for (let i = 0; i < segs.length; i++) {
      if (cur == null || typeof cur !== 'object') return null;
      const next = cur[segs[i]];
      if (next === undefined) return null;
      cur = next;
    }
    return cur === undefined ? null : cur;
  }

  function setAtPath(rootObj, path, val) {
    const segs = normalizePath(path).split('/').filter(Boolean);
    if (!segs.length) return (val === null || val === undefined) ? {} : clone(val);
    const copy = (rootObj == null || typeof rootObj !== 'object') ? {} : clone(rootObj);
    let cur = copy;
    for (let i = 0; i < segs.length - 1; i++) {
      if (cur[segs[i]] == null || typeof cur[segs[i]] !== 'object') cur[segs[i]] = {};
      cur = cur[segs[i]];
    }
    const leaf = segs[segs.length - 1];
    if (val === null || val === undefined) delete cur[leaf];
    else cur[leaf] = clone(val);
    return copy;
  }

  function createEngine(rulesJson) {
    const R = (rulesJson && rulesJson.rules && typeof rulesJson.rules === 'object') ? rulesJson.rules : rulesJson;
    if (!R || typeof R !== 'object') throw new Error('QuizRuleEngine: invalid rules object');

    /* ── 규칙의 모든 와일드카드($uid, $quizId … $other) 수집 ── */
    const WILDCARDS = [];
    (function collect(node) {
      if (!node || typeof node !== 'object') return;
      Object.keys(node).forEach((k) => {
        if (k.charAt(0) === '$' && WILDCARDS.indexOf(k) < 0) WILDCARDS.push(k);
        if (k.charAt(0) !== '.') collect(node[k]);
      });
    })(R);

    /* ── 표현식 컴파일 캐시 (check_rules.js evalRule 과 동일한 변환) ── */
    const fnCache = Object.create(null);
    function compileExpr(expr) {
      if (fnCache[expr]) return fnCache[expr];
      const js = String(expr)
        .replace(/\.val\(\)\.matches\(/g, '.matches(')
        .replace(/\.val\(\)\.beginsWith\(/g, '.beginsWith(')
        .replace(/\.val\(\)\.endsWith\(/g, '.endsWith(')
        .replace(/\.val\(\)\.contains\(/g, '.contains(')
        .replace(/\$([A-Za-z_][A-Za-z0-9_]*)\.matches\(/g, function (m, v) { return '__strMatches($' + v + ', '; });
      const names = ['auth', 'root', 'data', 'newData', 'now'].concat(WILDCARDS).concat(['__strMatches']);
      let fn;
      try {
        fn = Function.apply(null, names.concat(['return (' + js + ');']));
      } catch (e) {
        fn = function () { return false; };
        fn.__compileError = e;
      }
      fnCache[expr] = fn;
      return fn;
    }

    /* ── RuleDataSnapshot 모사 ── */
    function snap(value) {
      const v = (value === undefined) ? null : value;
      return {
        val() { return v; },
        exists() { return v !== null && v !== undefined; },
        child(p) { return snap(v !== null && typeof v === 'object' ? (v[p] === undefined ? null : v[p]) : null); },
        parent() { return snap(null); },
        hasChild(k) { return !!(v !== null && typeof v === 'object' && v[k] !== undefined && v[k] !== null); },
        hasChildren(keys) {
          if (v === null || typeof v !== 'object') return false;
          if (!Array.isArray(keys)) return Object.keys(v).length > 0;
          return keys.every(function (k) { return v[k] !== undefined && v[k] !== null; });
        },
        isNumber() { return typeof v === 'number' && isFinite(v); },
        isString() { return typeof v === 'string'; },
        isBoolean() { return typeof v === 'boolean'; },
        getPriority() { return null; },
        matches(re) { return typeof v === 'string' && re.test(v); },
        beginsWith(s) { return typeof v === 'string' && v.startsWith(s); },
        endsWith(s) { return typeof v === 'string' && v.endsWith(s); },
        contains(s) { return typeof v === 'string' && v.includes(s); },
      };
    }

    function evalExpr(expr, ctx) {
      if (expr === true) return true;
      if (expr === false) return false;
      const fn = compileExpr(expr);
      if (fn.__compileError) return false;
      const vars = {};
      WILDCARDS.forEach(function (w) { vars[w] = ctx[w]; });
      const args = [
        ctx.auth === undefined ? null : ctx.auth,
        snap(ctx.root === undefined ? {} : ctx.root),
        snap(ctx.data === undefined ? null : ctx.data),
        snap(ctx.newData === undefined ? null : ctx.newData),
        ctx.now === undefined ? Date.now() : ctx.now,
      ];
      for (let i = 0; i < WILDCARDS.length; i++) args.push(vars[WILDCARDS[i]]);
      args.push(function (s, re) { return typeof s === 'string' && re.test(s); });
      try { return fn.apply(null, args) === true; } catch (e) { return false; }
    }

    /* ── 경로 → 규칙 노드 체인 (루트부터 요청 경로까지, 와일드카드 변수 누적) ── */
    function resolveRulePath(rulePath) {
      const segs = normalizePath(rulePath).split('/').filter(Boolean);
      const nodes = [{ node: R, vars: {}, prefix: '', depth: 0 }];
      let cur = R;
      let vars = {};
      for (let si = 0; si < segs.length; si++) {
        const seg = segs[si];
        if (!cur || typeof cur !== 'object') break;
        let child = cur[seg];
        let viaWild = null;
        if (!child || typeof child !== 'object') {
          viaWild = Object.keys(cur).find(function (k) { return k.charAt(0) === '$' && cur[k] && typeof cur[k] === 'object'; }) || null;
          child = viaWild ? cur[viaWild] : null;
        }
        if (!child || typeof child !== 'object') { cur = null; break; }
        if (viaWild) { vars = Object.assign({}, vars, { [viaWild]: seg }); }
        cur = child;
        nodes.push({ node: cur, vars: Object.assign({}, vars), prefix: segs.slice(0, si + 1).join('/'), depth: si + 1 });
      }
      return nodes;
    }

    /* ── .read: 조상/자기 중 하나라도 허용하면 읽기 가능 ── */
    function canRead(path, ctx) {
      const p = normalizePath(path);
      const nodes = resolveRulePath(p);
      const rootData = ctx.root || {};
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const rv = n.node['.read'];
        if (rv === undefined) continue;
        if (rv === true) return true;
        if (typeof rv === 'string') {
          const c = Object.assign({}, ctx, n.vars, { data: dataAt(rootData, n.prefix), newData: dataAt(rootData, n.prefix) });
          if (evalExpr(rv, c)) return true;
        }
      }
      return false;
    }

    /* ── .validate 트리: 노드 자신 + 쓰여진 하위 트리 전체 ── */
    function validateTree(ruleNode, dataVal, newDataVal, ctx) {
      if (!ruleNode || typeof ruleNode !== 'object') return true;
      if (newDataVal === null || newDataVal === undefined) return true; // 삭제된 노드에는 .validate 미적용
      if (ruleNode['.validate'] !== undefined) {
        const v = ruleNode['.validate'];
        const ok = typeof v === 'boolean' ? v : evalExpr(v, Object.assign({}, ctx, { data: dataVal, newData: newDataVal }));
        if (!ok) return false;
      }
      if (newDataVal !== null && typeof newDataVal === 'object' && !Array.isArray(newDataVal)) {
        const keys = Object.keys(newDataVal);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          let child = ruleNode[k];
          let wildKey = null;
          if (!child || typeof child !== 'object') {
            wildKey = Object.keys(ruleNode).find(function (rk) { return rk.charAt(0) === '$' && ruleNode[rk] && typeof ruleNode[rk] === 'object'; }) || null;
            child = wildKey ? ruleNode[wildKey] : null;
          }
          if (!child || typeof child !== 'object') continue; // 규칙 없는 필드 (보통 부모 $other 가 차단)
          const dv = (dataVal !== null && typeof dataVal === 'object' && dataVal[k] !== undefined) ? dataVal[k] : null;
          const childCtx = wildKey ? Object.assign({}, ctx, { [wildKey]: k }) : ctx;
          if (!validateTree(child, dv, newDataVal[k], childCtx)) return false;
        }
      }
      return true;
    }

    /* ── 쓰기 평가: value 는 TIMESTAMP 치환 완료 값, null 이면 삭제 ── */
    function checkWrite(path, value, ctx) {
      const p = normalizePath(path);
      const rootObj = ctx.root || {};
      const now = ctx.now;
      const rootAfter = setAtPath(rootObj, p, value);
      const nodes = resolveRulePath(p);

      /* 1) .write 허가: 조상/자기 중 하나라도 true (병합된 newData 로 평가) */
      let granted = false;
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const wv = n.node['.write'];
        if (wv === undefined) continue;
        if (wv === true) { granted = true; continue; }
        if (typeof wv === 'string') {
          const c = Object.assign({}, ctx, n.vars, { data: dataAt(rootObj, n.prefix), newData: dataAt(rootAfter, n.prefix) });
          if (evalExpr(wv, c)) granted = true;
        }
      }
      if (!granted) return { allowed: false, code: 'WRITE', path: p };

      const leaf = nodes[nodes.length - 1];
      if (!leaf) return { allowed: false, code: 'WRITE', path: p };

      /* 2) 조상 .validate (쓰기 경로 위쪽 노드, 쓰기 후 병합 newData) */
      for (let i = 0; i < nodes.length - 1; i++) {
        const n = nodes[i];
        if (n.node['.validate'] === undefined) continue;
        const aNew = dataAt(rootAfter, n.prefix);
        if (aNew === null || aNew === undefined) continue;
        const aData = dataAt(rootObj, n.prefix);
        const c = Object.assign({}, ctx, n.vars, { data: aData, newData: aNew });
        const v = n.node['.validate'];
        const ok = typeof v === 'boolean' ? v : evalExpr(v, c);
        if (!ok) return { allowed: false, code: 'VALIDATE_ANCESTOR', path: n.prefix || '/' };
      }

      /* 3) 쓰여진 노드 + 하위 트리 .validate */
      if (value !== null && value !== undefined) {
        const leafCtx = Object.assign({}, ctx, leaf.vars);
        if (!validateTree(leaf.node, dataAt(rootObj, p), value, leafCtx)) {
          return { allowed: false, code: 'VALIDATE', path: p };
        }
      }
      return { allowed: true };
    }

    return {
      canRead: canRead,
      checkWrite: checkWrite,
      resolveRulePath: resolveRulePath,
      dataAt: dataAt,
      setAtPath: setAtPath,
      wildcards: WILDCARDS.slice(),
    };
  }

  return {
    createEngine: createEngine,
    dataAt: dataAt,
    setAtPath: setAtPath,
    normalizePath: normalizePath,
    clone: clone,
  };
});
