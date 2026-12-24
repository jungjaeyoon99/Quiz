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

  /* ══════════════════════════════════════════════════════════════════════
     규칙 표현식 파서 · 코드 생성기
     ──────────────────────────────────────────────────────────────────────
     JS `Function(...)` 으로 규칙 원문을 그대로 컴파일하면 `null <= now` 가
     JS 강제 변환으로 `0 <= now` → true 가 되어, 실제 Firebase RTDB 규칙
     (존재하지 않는 값/타입이 다른 값과의 순서 비교는 타입 오류 → false → 거부)과
     달라진다. 그래서 AST 로 파싱한 뒤, 순서 비교(<, <=, >, >=)만 __rel() 헬퍼
     호출로 바꿔 컴파일한다. __rel 은 한쪽이라도 null/타입 불일치면 던지고,
     && / || 의 단락 평가(short-circuit)는 JS 와 동일하게 동작한다.
     ══════════════════════════════════════════════════════════════════════ */
  function tokenizeRule(src) {
    const toks = [];
    let i = 0;
    const n = src.length;
    const isIdStart = function (c) { return /[A-Za-z_$]/.test(c); };
    const isId = function (c) { return /[A-Za-z0-9_$]/.test(c); };
    while (i < n) {
      const c = src[i];
      if (/\s/.test(c)) { i++; continue; }
      if (c === "'" || c === '"') {
        const q = c; let j = i + 1; let val = '';
        while (j < n && src[j] !== q) {
          if (src[j] === '\\') { val += src[j] + (src[j + 1] || ''); j += 2; }
          else { val += src[j]; j++; }
        }
        if (j >= n) throw new Error('unterminated string at ' + i);
        toks.push({ t: 'str', v: val, pos: i });
        i = j + 1; continue;
      }
      if (/[0-9]/.test(c)) {
        let j = i; while (j < n && /[0-9.]/.test(src[j])) j++;
        toks.push({ t: 'num', v: Number(src.slice(i, j)), pos: i });
        i = j; continue;
      }
      if (c === '/') {
        const prev = toks[toks.length - 1];
        const regexAllowed = !prev || (prev.t === 'op' && ['(', ',', '?', ':', '&&', '||', '!', '===', '!==', '==', '!=', '<', '>', '<=', '>='].indexOf(prev.v) >= 0);
        if (regexAllowed) {
          let j = i + 1;
          while (j < n) {
            if (src[j] === '\\') { j += 2; continue; }
            if (src[j] === '/') break;
            j++;
          }
          if (j >= n) throw new Error('unterminated regex at ' + i);
          const body = src.slice(i + 1, j);
          let k = j + 1; while (k < n && /[a-z]/i.test(src[k])) k++;
          toks.push({ t: 'regex', v: body, flags: src.slice(j + 1, k), pos: i });
          i = k; continue;
        }
      }
      if (isIdStart(c)) {
        let j = i + 1; while (j < n && isId(src[j])) j++;
        toks.push({ t: 'ident', v: src.slice(i, j), pos: i });
        i = j; continue;
      }
      const three = src.slice(i, i + 3);
      const two = src.slice(i, i + 2);
      if (three === '===' || three === '!==') { toks.push({ t: 'op', v: three, pos: i }); i += 3; continue; }
      if (['&&', '||', '==', '!=', '<=', '>='].indexOf(two) >= 0) { toks.push({ t: 'op', v: two, pos: i }); i += 2; continue; }
      if ('!<>?:+-*/%()[],.'.indexOf(c) >= 0) { toks.push({ t: 'op', v: c, pos: i }); i++; continue; }
      throw new Error('unexpected character ' + JSON.stringify(c) + ' at ' + i);
    }
    toks.push({ t: 'eof', v: '', pos: n });
    return toks;
  }

  function parseRuleExpr(src) {
    const toks = tokenizeRule(src);
    let p = 0;
    const peek = function () { return toks[p]; };
    const next = function () { return toks[p++]; };
    const isOp = function (v) { return peek().t === 'op' && peek().v === v; };
    const expectOp = function (v) { if (!isOp(v)) throw new Error('expected ' + v + ' at ' + peek().pos + ' got ' + JSON.stringify(peek().v)); return next(); };
    function parseTernary() {
      const cond = parseOr();
      if (isOp('?')) { next(); const a = parseTernary(); expectOp(':'); const b = parseTernary(); return { t: 'ternary', cond: cond, then: a, else: b }; }
      return cond;
    }
    function parseOr() { let l = parseAnd(); while (isOp('||')) { next(); l = { t: 'binary', op: '||', left: l, right: parseAnd() }; } return l; }
    function parseAnd() { let l = parseEq(); while (isOp('&&')) { next(); l = { t: 'binary', op: '&&', left: l, right: parseEq() }; } return l; }
    function parseEq() { let l = parseRel(); while (['===', '!==', '==', '!='].some(isOp)) { const op = next().v; l = { t: 'binary', op: op, left: l, right: parseRel() }; } return l; }
    function parseRel() { let l = parseAdd(); while (['<', '<=', '>', '>='].some(isOp)) { const op = next().v; l = { t: 'binary', op: op, left: l, right: parseAdd() }; } return l; }
    function parseAdd() { let l = parseMul(); while (isOp('+') || isOp('-')) { const op = next().v; l = { t: 'binary', op: op, left: l, right: parseMul() }; } return l; }
    function parseMul() { let l = parseUnary(); while (isOp('*') || isOp('/') || isOp('%')) { const op = next().v; l = { t: 'binary', op: op, left: l, right: parseUnary() }; } return l; }
    function parseUnary() { if (isOp('!') || isOp('-') || isOp('+')) { const op = next().v; return { t: 'unary', op: op, arg: parseUnary() }; } return parsePostfix(); }
    function parsePostfix() {
      let node = parsePrimary();
      for (;;) {
        if (isOp('.')) {
          next();
          const id = next();
          if (id.t !== 'ident') throw new Error('expected property name at ' + id.pos);
          node = { t: 'member', obj: node, prop: id.v, pos: id.pos };
        } else if (isOp('(')) {
          next();
          const args = [];
          if (!isOp(')')) {
            args.push(parseTernary());
            while (isOp(',')) { next(); args.push(parseTernary()); }
          }
          expectOp(')');
          node = { t: 'call', callee: node, args: args };
        } else break;
      }
      return node;
    }
    function parsePrimary() {
      const tok = peek();
      if (tok.t === 'num') { next(); return { t: 'lit', type: 'number', v: tok.v }; }
      if (tok.t === 'str') { next(); return { t: 'lit', type: 'string', v: tok.v }; }
      if (tok.t === 'regex') { next(); return { t: 'lit', type: 'regex', v: tok.v, flags: tok.flags }; }
      if (tok.t === 'ident') {
        next();
        if (tok.v === 'true') return { t: 'lit', type: 'bool', v: true };
        if (tok.v === 'false') return { t: 'lit', type: 'bool', v: false };
        if (tok.v === 'null') return { t: 'lit', type: 'null', v: null };
        return { t: 'ident', name: tok.v };
      }
      if (isOp('(')) { next(); const e = parseTernary(); expectOp(')'); return e; }
      if (isOp('[')) {
        next();
        const elems = [];
        if (!isOp(']')) { elems.push(parseTernary()); while (isOp(',')) { next(); elems.push(parseTernary()); } }
        expectOp(']');
        return { t: 'array', elems: elems };
      }
      throw new Error('unexpected token ' + JSON.stringify(tok.v) + ' at ' + tok.pos);
    }
    const ast = parseTernary();
    if (peek().t !== 'eof') throw new Error('trailing token ' + JSON.stringify(peek().v) + ' at ' + peek().pos);
    return ast;
  }

  const STR_METHODS = { matches: 1, beginsWith: 1, endsWith: 1, contains: 1 };
  function genRuleJs(node) {
    switch (node.t) {
      case 'lit':
        if (node.type === 'string') return JSON.stringify(node.v);
        if (node.type === 'number') return String(node.v);
        if (node.type === 'bool') return node.v ? 'true' : 'false';
        if (node.type === 'null') return 'null';
        if (node.type === 'regex') return '/' + node.v + '/' + (node.flags || '');
        throw new Error('unsupported literal ' + node.type);
      case 'ident':
        return node.name;
      case 'array':
        return '[' + node.elems.map(genRuleJs).join(', ') + ']';
      case 'member':
        return genRuleJs(node.obj) + '.' + node.prop;
      case 'call': {
        const c = node.callee;
        if (c.t === 'member') {
          if (STR_METHODS[c.prop] === 1 && c.obj.t === 'call' && c.obj.callee.t === 'member' && c.obj.callee.prop === 'val') {
            // X.val().matches(re) → X.matches(re)  (스냅샷 메서드가 문자열 타입까지 검사)
            return genRuleJs(c.obj.callee.obj) + '.' + c.prop + '(' + node.args.map(genRuleJs).join(', ') + ')';
          }
          if (c.prop === 'matches' && c.obj.t === 'ident' && c.obj.name.charAt(0) === '$') {
            // $uid.matches(re) → __strMatches($uid, re)
            return '__strMatches(' + genRuleJs(c.obj) + ', ' + node.args.map(genRuleJs).join(', ') + ')';
          }
        }
        return genRuleJs(c) + '(' + node.args.map(genRuleJs).join(', ') + ')';
      }
      case 'unary':
        return '(' + node.op + genRuleJs(node.arg) + ')';
      case 'binary': {
        const op = node.op;
        if (op === '<' || op === '<=' || op === '>' || op === '>=') {
          // 실제 Firebase 규칙: 한쪽이 null/누락이거나 타입이 다르면 순서 비교는 타입 오류 → 거부
          return '__rel(' + genRuleJs(node.left) + ', ' + genRuleJs(node.right) + ', ' + JSON.stringify(op) + ')';
        }
        // 실제 Firebase 규칙은 == 를 === 로, != 를 !== 로 취급한다 (문서: "== IS TREATED AS ===").
        const jsOp = op === '==' ? '===' : (op === '!=' ? '!==' : op);
        return '(' + genRuleJs(node.left) + ' ' + jsOp + ' ' + genRuleJs(node.right) + ')';
      }
      case 'ternary':
        return '(' + genRuleJs(node.cond) + ' ? ' + genRuleJs(node.then) + ' : ' + genRuleJs(node.else) + ')';
    }
    throw new Error('unsupported node ' + node.t);
  }

  /* 순서 비교 헬퍼 — 컴파일된 함수 본문 안에 그대로 넣는다. */
  const REL_PRELUDE = [
    'var __rel = function (a, b, op) {',
    '  var ta = typeof a, tb = typeof b;',
    "  if (a === null || b === null || ta !== tb || (ta !== 'number' && ta !== 'string')) {",
    "    throw new Error('RTDB rules type error: cannot order ' + (a === null ? 'null' : ta) + ' and ' + (b === null ? 'null' : tb) + ' with ' + op);",
    '  }',
    "  if (op === '<') return a < b;",
    "  if (op === '<=') return a <= b;",
    "  if (op === '>') return a > b;",
    '  return a >= b;',
    '};',
  ].join('\n');

  /* 규칙 표현식 → 컴파일된 평가 함수. 인자: (auth, root, data, newData, now, ...wildcards, __strMatches) */
  function compileExpression(expr, wildcards) {
    const wc = wildcards || [];
    const names = ['auth', 'root', 'data', 'newData', 'now'].concat(wc).concat(['__strMatches']);
    let js;
    try {
      js = genRuleJs(parseRuleExpr(String(expr)));
    } catch (e) {
      const bad = function () { return false; };
      bad.__compileError = e;
      return bad;
    }
    try {
      return Function.apply(null, names.concat([REL_PRELUDE + '\nreturn (' + js + ');']));
    } catch (e2) {
      const bad2 = function () { return false; };
      bad2.__compileError = e2;
      return bad2;
    }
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

    /* ── 표현식 컴파일 캐시 ── */
    const fnCache = Object.create(null);
    function compileExpr(expr) {
      if (fnCache[expr]) return fnCache[expr];
      fnCache[expr] = compileExpression(expr, WILDCARDS);
      return fnCache[expr];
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
    compileExpression: compileExpression,
    parseRuleExpr: parseRuleExpr,
    dataAt: dataAt,
    setAtPath: setAtPath,
    normalizePath: normalizePath,
    clone: clone,
  };
});
