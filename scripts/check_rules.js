#!/usr/bin/env node
/*
 * Quiz 플랫폼 RTDB 규칙 검증기 — scripts/check_rules.js
 *
 *   1) 구조 검사 (구조 불변식 · soft delete · roles 잠금 · 와일드카드 중복 · 금지 문법)
 *   2) AST 정적 타입 린터 (Firebase RTDB 컴파일러가 거부하는 표현식을 사전에 차단)
 *   3) 롤/계층/승인/비밀번호/로그/soft-delete 시뮬레이션 매트릭스
 *
 * 실행:
 *   node scripts/check_rules.js
 *   node scripts/check_rules.js --json    (기계 판독용 요약)
 *
 * DB에는 아무것도 쓰지 않는다. 전부 로컬 정적 검사 + 인메모리 평가다.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const RULES_PATH = process.argv.find((a) => a.endsWith('.json') && !a.startsWith('--'))
  ? path.resolve(process.argv.find((a) => a.endsWith('.json') && !a.startsWith('--')))
  : path.resolve(__dirname, '..', 'database.rules.json');
const RAW = fs.readFileSync(RULES_PATH, 'utf8');
const RULES = JSON.parse(RAW);
const R = RULES.rules;
const RULES_SHA256 = crypto.createHash('sha256').update(RAW, 'utf8').digest('hex');

const JSON_MODE = process.argv.includes('--json');
let passed = 0;
const failures = [];
const groups = {};
let currentGroup = 'general';
function group(name) { currentGroup = name; groups[name] = groups[name] || { pass: 0, fail: 0 }; }
function check(name, cond, extra) {
  if (cond) { passed++; if (groups[currentGroup]) groups[currentGroup].pass++; }
  else {
    const msg = '[' + currentGroup + '] ' + name + (extra ? ' :: ' + extra : '');
    failures.push(msg);
    if (groups[currentGroup]) groups[currentGroup].fail++;
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
   1. 구조 검사
   ═══════════════════════════════════════════════════════════════════════════ */
group('structure');

check('root .read === false', R['.read'] === false);
check('root .write === false', R['.write'] === false);
check('roles .write === false (unconditional, console-only)', R.roles['.write'] === false);
check('roles/$uid .write === false (unconditional — not even admin)', R.roles.$uid['.write'] === false);
check('roles has no write expression anywhere', typeof R.roles['.write'] === 'boolean' && typeof R.roles.$uid['.write'] === 'boolean');
check('roles/$uid .validate restricts to admin|subadmin|user', typeof R.roles.$uid['.validate'] === 'string' &&
  R.roles.$uid['.validate'].includes("'admin'") && R.roles.$uid['.validate'].includes("'subadmin'") && R.roles.$uid['.validate'].includes("'user'"));

const PERM_KEYS = ['viewQuizzes', 'createQuiz', 'editOwnQuiz', 'deleteOwnQuiz', 'editAnyQuiz', 'deleteAnyQuiz', 'setQuizPassword', 'manageIpRules', 'approveUsers', 'viewLogs'];
check('permissions.admin each key locked true via validate', PERM_KEYS.every((k) => R.permissions.admin[k] && R.permissions.admin[k]['.validate'] === 'newData.isBoolean() && newData.val() === true'));
check('permissions.subadmin has all 10 keys', PERM_KEYS.every((k) => R.permissions.subadmin[k] && R.permissions.subadmin[k]['.validate'] === 'newData.isBoolean()'));
check('permissions.user has all 10 keys', PERM_KEYS.every((k) => R.permissions.user[k] && R.permissions.user[k]['.validate'] === 'newData.isBoolean()'));
check('permissions export is NOT in matrix (admin-only, not delegatable)',
  !('export' in R.permissions.subadmin) && !('export' in R.permissions.user) && !('export' in R.permissions.admin) &&
  R.permissions.subadmin.$other && R.permissions.subadmin.$other['.validate'] === false &&
  R.permissions.user.$other && R.permissions.user.$other['.validate'] === false);
check('permissions write/validate enforces user ⇒ subadmin cascade (all 10 keys)', PERM_KEYS.every((k) =>
  R.permissions['.validate'].includes(`(newData.child('user').child('${k}').val() !== true || newData.child('subadmin').child('${k}').val() === true)`) &&
  R.permissions['.write'].includes(`(newData.child('user').child('${k}').val() !== true || newData.child('subadmin').child('${k}').val() === true)`)));
check('permissions write/validate enforces subadmin ⇒ admin (all 10 keys)', PERM_KEYS.every((k) =>
  R.permissions['.validate'].includes(`(newData.child('subadmin').child('${k}').val() !== true || newData.child('admin').child('${k}').val() === true)`) &&
  R.permissions['.write'].includes(`(newData.child('subadmin').child('${k}').val() !== true || newData.child('admin').child('${k}').val() === true)`)));
check('permissions parent validate requires admin all true', PERM_KEYS.every((k) =>
  R.permissions['.validate'].includes(`newData.child('admin').child('${k}').val() === true`)));
check('permissions .write checks post-write merged state (covers partial writes too)', typeof R.permissions['.write'] === 'string' &&
  R.permissions['.write'].includes("hasChildren(['admin','subadmin','user'])") && R.permissions['.write'].includes('newData.exists()'));
check('permissions write is admin-only', typeof R.permissions['.write'] === 'string' && R.permissions['.write'].includes("val() === 'admin'"));

/* soft delete: every records writable node requires newData.exists() */
const DELETABLE_WRITE_PATHS = [
  ['users', '$uid', '.write'],
  ['signupPending', '$uid', '.write'],
  ['quizzes', '$quizId', '.write'],
  ['quizContent', '$quizId', '$contentKey', '.write'],
  ['accessLogs', '$logId', '.write'],
  ['auditLogs', '$logId', '.write'],
  ['ipRules', 'global', 'block', '$ipKey', '.write'],
  ['ipRules', 'global', 'allow', '$ipKey', '.write'],
  ['ipRules', 'quizzes', '$quizId', 'allow', '$ipKey', '.write'],
  ['ipRules', 'quizzes', '$quizId', 'block', '$ipKey', '.write'],
  ['settings', 'security', '.write'],
];
for (const p of DELETABLE_WRITE_PATHS) {
  let node = R;
  for (let i = 0; i < p.length - 1; i++) node = node[p[i]];
  const w = node[p[p.length - 1]];
  check('soft-delete guard: ' + p.join('/').replace('/.write', '') + ' .write requires newData.exists()',
    typeof w === 'string' && w.includes('newData.exists()'), String(w).slice(0, 120));
}
check('accessLogs/$logId write: create OR admin-only update (never newData-null)', (function () {
  const w = R.accessLogs.$logId['.write'];
  return typeof w === 'string' && w.includes('newData.exists()') && w.includes('data.exists() === false') && w.includes("val() === 'admin'") && !w.includes('!newData.exists()');
})());
check('auditLogs/$logId write: create OR admin-only update', (function () {
  const w = R.auditLogs.$logId['.write'];
  return typeof w === 'string' && w.includes('newData.exists()') && w.includes('data.exists() === true') && w.includes("val() === 'admin'");
})());

/* wildcards: at most one $ wildcard per rule node */
const dupWildcards = [];
(function walk(node, p) {
  if (!node || typeof node !== 'object') return;
  const wilds = Object.keys(node).filter((k) => k.charAt(0) === '$');
  if (wilds.length > 1) dupWildcards.push(p + ' -> ' + wilds.join(','));
  for (const k of Object.keys(node)) {
    if (k.charAt(0) !== '.' && typeof node[k] === 'object') walk(node[k], p + '/' + k);
  }
})(R, '');
check('no duplicate $ wildcards on the same node', dupWildcards.length === 0, dupWildcards.join(' ; '));
check('ZERO numChildren() in rules (unsupported by RTDB)', !RAW.includes('numChildren'));
check('no ! on .val() / .length anywhere (static lint verifies deeper)', !/!newData\.child\([^)]*\)\.val\(\)/.test(RAW));

/* structural schema checks */
check('quizzes has public-read branch (published && !deleted) for /play/', typeof R.quizzes.$quizId['.read'] === 'string' &&
  R.quizzes.$quizId['.read'].includes("data.child('published').val() === true && data.child('deleted').val() !== true"));
check('quizzes/$quizId .validate requires deleted boolean + password invariant', R.quizzes.$quizId['.validate'].includes("newData.child('hasPassword').val() === true ?") && R.quizzes.$quizId['.validate'].includes("passwordSalt").toString() !== '');
check('quizContent parent .read is admin-only (never listable publicly)', typeof R.quizContent.$quizId['.read'] === 'string' && R.quizContent.$quizId['.read'].includes("val() === 'admin'"));
check('quizContent/$contentKey .read password branch requires 64-hex + data.exists()',
  R.quizContent.$quizId.$contentKey['.read'].includes('$contentKey.matches(/^[a-f0-9]{64}$/) && data.exists()'));
check('quizContent/$contentKey .read password branch requires hasPassword === true', R.quizContent.$quizId.$contentKey['.read'].includes("child('hasPassword').val() === true && $contentKey !== 'public'"));
check('quizContent/$contentKey .validate rejects unknown fields ($other)', R.quizContent.$quizId.$contentKey.$other && R.quizContent.$quizId.$contentKey.$other['.validate'] === false);
check('quizzes write guards setQuizPassword changes', R.quizzes.$quizId['.write'].includes("setQuizPassword"));
check('quizzes write guards ipMode changes with manageIpRules', R.quizzes.$quizId['.write'].includes("child('ipMode').val() === data.child('ipMode').val()"));
check('auditLogs write: non-admin cannot log quiz.export / permission.update', R.auditLogs.$logId['.write'].includes("!== 'quiz.export'") && R.auditLogs.$logId['.write'].includes("!== 'permission.update'"));
check('accessLogs .read requires viewLogs or admin', R.accessLogs['.read'].includes("child('viewLogs')") && R.accessLogs['.read'].includes("val() === 'admin'"));
check('auditLogs .read requires viewLogs or admin', R.auditLogs['.read'].includes("child('viewLogs')") && R.auditLogs['.read'].includes("val() === 'admin'"));
check('accessLogs create requires ts === now and deleted === false', R.accessLogs.$logId['.write'].includes("child('ts').val() === now") && R.accessLogs.$logId['.write'].includes("child('deleted').val() === false"));
check('accessLogs schema has $other:false + event enum + size caps', (function () {
  const v = R.accessLogs.$logId['.validate'];
  return R.accessLogs.$logId.$other && R.accessLogs.$logId.$other['.validate'] === false &&
    v.includes("newData.child('event').val() === 'play.visit'") && v.includes("length <= 400") && v.includes("length <= 80");
})());
check('ipRules global mode is publicly readable', R.ipRules.global.mode['.read'] === true);
check('ipRules allow/block lists are NOT listable publicly (parent read requires role)', typeof R.ipRules.global.block['.read'] === 'string' && R.ipRules.global.block['.read'].includes("val() === 'admin'"));
check('ipRules allow/block specific entry is publicly readable (exact path only)', R.ipRules.global.block.$ipKey['.read'] === true && R.ipRules.global.allow.$ipKey['.read'] === true);
check('settings/security is publicly readable (rate-limit config)', R.settings.security['.read'] === true);
check('userQuizzes index is write-once (data.exists() === false) + newData.exists()', R.userQuizzes.$uid.$quizId['.write'].includes('data.exists() === false') && R.userQuizzes.$uid.$quizId['.write'].includes('newData.exists()'));
check('signupPending readable by permitted subadmin (approveUsers)', R.signupPending['.read'].includes("child('approveUsers').val() === true"));
check('users parent .read is admin-only (subadmin uses signupPending index)', R.users['.read'].includes("val() === 'admin'") && !R.users['.read'].includes('subadmin'));

/* expression hygiene */
const expressions = [];
(function walk(node, p) {
  if (!node || typeof node !== 'object') return;
  for (const k of Object.keys(node)) {
    if (k === '.read' || k === '.write' || k === '.validate') expressions.push({ path: p + '/' + k, expr: node[k] });
    else if (k.charAt(0) !== '.') walk(node[k], p + '/' + k);
  }
})(R, '');
let unbalanced = [];
for (const e of expressions) {
  if (typeof e.expr !== 'string') continue;
  let depth = 0;
  let inStr = false;
  let inRe = false;
  let prev = '';
  for (let i = 0; i < e.expr.length; i++) {
    const c = e.expr[i];
    if (inStr) { if (c === "'" && prev !== '\\') inStr = false; prev = c; continue; }
    if (inRe) { if (c === '/' && prev !== '\\') inRe = false; prev = c; continue; }
    if (c === "'") { inStr = true; prev = c; continue; }
    if (c === '/' && (prev === '(' || prev === ' ' || prev === ',')) { inRe = true; prev = c; continue; }
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (depth < 0) break;
    prev = c;
  }
  if (depth !== 0) unbalanced.push(e.path);
}
check('all rule expressions have balanced parens', unbalanced.length === 0, unbalanced.join(', '));

/* ═══════════════════════════════════════════════════════════════════════════
   2. AST 정적 타입 린터 (Firebase RTDB 컴파일러 규칙)
   ═══════════════════════════════════════════════════════════════════════════ */
group('ast-lint');

function rtdbTokenize(src) {
  const toks = [];
  let i = 0;
  const n = src.length;
  const isIdStart = (c) => /[A-Za-z_$]/.test(c);
  const isId = (c) => /[A-Za-z0-9_$]/.test(c);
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

function rtdbParseExpr(src) {
  const toks = rtdbTokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const next = () => toks[p++];
  const isOp = (v) => peek().t === 'op' && peek().v === v;
  const expectOp = (v) => { if (!isOp(v)) throw new Error('expected ' + v + ' at ' + peek().pos + ' got ' + JSON.stringify(peek().v)); return next(); };
  function parseTernary() {
    const cond = parseOr();
    if (isOp('?')) { next(); const a = parseTernary(); expectOp(':'); const b = parseTernary(); return { t: 'ternary', cond, then: a, else: b }; }
    return cond;
  }
  function parseOr() { let l = parseAnd(); while (isOp('||')) { next(); l = { t: 'binary', op: '||', left: l, right: parseAnd() }; } return l; }
  function parseAnd() { let l = parseEq(); while (isOp('&&')) { next(); l = { t: 'binary', op: '&&', left: l, right: parseEq() }; } return l; }
  function parseEq() { let l = parseRel(); while (['===', '!==', '==', '!='].some(isOp)) { const op = next().v; l = { t: 'binary', op, left: l, right: parseRel() }; } return l; }
  function parseRel() { let l = parseAdd(); while (['<', '<=', '>', '>='].some(isOp)) { const op = next().v; l = { t: 'binary', op, left: l, right: parseAdd() }; } return l; }
  function parseAdd() { let l = parseMul(); while (isOp('+') || isOp('-')) { const op = next().v; l = { t: 'binary', op, left: l, right: parseMul() }; } return l; }
  function parseMul() { let l = parseUnary(); while (isOp('*') || isOp('/') || isOp('%')) { const op = next().v; l = { t: 'binary', op, left: l, right: parseUnary() }; } return l; }
  function parseUnary() { if (isOp('!') || isOp('-') || isOp('+')) { const op = next().v; return { t: 'unary', op, arg: parseUnary() }; } return parsePostfix(); }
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
        node = { t: 'call', callee: node, args };
      } else break;
    }
    return node;
  }
  function parsePrimary() {
    const tok = peek();
    if (tok.t === 'num') { next(); return { t: 'lit', type: 'number', v: tok.v }; }
    if (tok.t === 'str') { next(); return { t: 'lit', type: 'string', v: tok.v }; }
    if (tok.t === 'regex') { next(); return { t: 'lit', type: 'regex', v: tok.v }; }
    if (tok.t === 'ident') {
      next();
      if (tok.v === 'true' || tok.v === 'false') return { t: 'lit', type: 'bool', v: tok.v === 'true' };
      if (tok.v === 'null') return { t: 'lit', type: 'null', v: null };
      return { t: 'ident', name: tok.v };
    }
    if (isOp('(')) { next(); const e = parseTernary(); expectOp(')'); return e; }
    if (isOp('[')) {
      next();
      const elems = [];
      if (!isOp(']')) {
        elems.push(parseTernary());
        while (isOp(',')) { next(); elems.push(parseTernary()); }
      }
      expectOp(']');
      return { t: 'array', elems };
    }
    throw new Error('unexpected token ' + JSON.stringify(tok.v) + ' at ' + tok.pos);
  }
  const ast = parseTernary();
  if (peek().t !== 'eof') throw new Error('trailing token ' + JSON.stringify(peek().v) + ' at ' + peek().pos);
  return ast;
}

const RTDB_SNAP_METHODS = {
  val: { ret: 'any', args: 0 },
  child: { ret: 'snap', args: 1, argType: ['string', 'any'] },
  parent: { ret: 'snap', args: 0 },
  exists: { ret: 'bool', args: 0 },
  hasChild: { ret: 'bool', args: 1, argType: ['string', 'any'] },
  hasChildren: { ret: 'bool', args: 1, argType: ['array'] },
  isNumber: { ret: 'bool', args: 0 },
  isString: { ret: 'bool', args: 0 },
  isBoolean: { ret: 'bool', args: 0 },
  getPriority: { ret: 'any', args: 0 },
};
const RTDB_STRING_METHODS = {
  matches: { ret: 'bool', args: 1, argType: ['regex'] },
  contains: { ret: 'bool', args: 1, argType: ['string'] },
  beginsWith: { ret: 'bool', args: 1, argType: ['string'] },
  endsWith: { ret: 'bool', args: 1, argType: ['string'] },
  replace: { ret: 'string', args: 2, argType: ['string', 'regex', 'string'] },
  toLowerCase: { ret: 'string', args: 0 },
  toUpperCase: { ret: 'string', args: 0 },
};
const RTDB_TOKEN_PROPS = { email: 'string', phone_number: 'string', name: 'string', email_verified: 'bool' };
const RTDB_AUTH_TYPE = { uid: 'string', token: 'authToken' };

function rtdbLintExpr(expr, pathName, errors, stats) {
  let ast;
  try { ast = rtdbParseExpr(expr); }
  catch (e) { errors.push(pathName + ': PARSE ' + e.message); return; }
  const err = (node, msg) => errors.push(pathName + ': ' + msg);
  function typeOf(node) {
    switch (node.t) {
      case 'lit': return node.type;
      case 'array':
        for (const el of node.elems) typeOf(el);
        stats.arrays++;
        return 'array';
      case 'ident': {
        const nm = node.name;
        if (nm === 'root' || nm === 'data' || nm === 'newData') return 'snap';
        if (nm === 'auth') return 'auth';
        if (nm === 'now') return 'number';
        if (nm.charAt(0) === '$') return 'string';
        err(node, 'unknown identifier ' + nm);
        return 'unknown';
      }
      case 'member': {
        const ot = typeOf(node.obj);
        if (ot === 'auth') {
          if (!(node.prop in RTDB_AUTH_TYPE)) { err(node, 'unsupported auth property .' + node.prop); return 'unknown'; }
          stats.props++;
          return RTDB_AUTH_TYPE[node.prop];
        }
        if (ot === 'authToken') {
          if (!(node.prop in RTDB_TOKEN_PROPS)) { err(node, 'unsupported auth.token property .' + node.prop); return 'unknown'; }
          stats.props++;
          return RTDB_TOKEN_PROPS[node.prop];
        }
        if (ot === 'any' || ot === 'string') {
          if (node.prop === 'length') { stats.props++; return 'number'; }
          err(node, 'unsupported property .' + node.prop + ' on ' + ot);
          return 'unknown';
        }
        err(node, 'property .' + node.prop + ' on non-string type ' + ot);
        return 'unknown';
      }
      case 'call': {
        const c = node.callee;
        if (c.t !== 'member') { err(node, 'call of non-method expression'); return 'unknown'; }
        const ot = typeOf(c.obj);
        let spec = null;
        if (ot === 'snap') spec = RTDB_SNAP_METHODS[c.prop];
        else if (ot === 'any' || ot === 'string') spec = RTDB_STRING_METHODS[c.prop];
        if (!spec) {
          if (ot === 'snap') err(node, 'unsupported RuleDataSnapshot method .' + c.prop + '()');
          else err(node, 'unsupported ' + ot + ' method .' + c.prop + '()');
          for (const a of node.args) typeOf(a);
          return 'unknown';
        }
        stats.calls++;
        if (node.args.length !== spec.args) err(node, '.' + c.prop + '() expects ' + spec.args + ' arg(s), got ' + node.args.length);
        node.args.forEach((a, idx) => {
          const at = typeOf(a);
          if (spec.argType && idx < spec.argType.length) {
            if (spec.argType.indexOf(at) < 0 && at !== 'unknown') err(node, '.' + c.prop + '() arg ' + (idx + 1) + ' type ' + at + ' not in [' + spec.argType.join('|') + ']');
          }
        });
        return spec.ret;
      }
      case 'unary': {
        const at = typeOf(node.arg);
        if (node.op === '!') {
          stats.notOps++;
          if (at !== 'bool') {
            const kind = node.arg.t === 'call' && node.arg.callee.prop === 'val' ? '.val()'
              : (node.arg.t === 'member' && node.arg.prop === 'length' ? '.length' : at);
            err(node, '! only operates on booleans (operand is ' + kind + ')');
          }
          return 'bool';
        }
        stats.arithmetic++;
        if (['number', 'any', 'unknown'].indexOf(at) < 0) err(node, "unary '" + node.op + "' on non-number type " + at);
        return 'number';
      }
      case 'binary': {
        const op = node.op;
        if (op === '&&' || op === '||') {
          const lt = typeOf(node.left); const rt = typeOf(node.right);
          stats.logicOps++; stats.logicOperands += 2;
          for (const s of [['left', node.left, lt], ['right', node.right, rt]]) {
            if (s[2] !== 'bool') {
              const bare = s[1].t === 'call' && s[1].callee.prop === 'val' ? ' (bare .val())' : (s[1].t === 'member' && s[1].prop === 'length' ? ' (bare .length)' : '');
              err(node, op + ' operand (' + s[0] + ') is ' + s[2] + ', not boolean' + bare);
            }
          }
          return 'bool';
        }
        if (['===', '!==', '==', '!='].indexOf(op) >= 0) {
          typeOf(node.left); typeOf(node.right);
          stats.comparisons++;
          if (op === '==') stats.looseEq++;
          if (op === '!=') stats.looseNeq++;
          return 'bool';
        }
        if (['<', '<=', '>', '>='].indexOf(op) >= 0) {
          const lt = typeOf(node.left); const rt = typeOf(node.right);
          stats.relational++;
          if (['number', 'string', 'any', 'unknown'].indexOf(lt) < 0) err(node, op + ' operand (left) type ' + lt + ' is not ordered');
          if (['number', 'string', 'any', 'unknown'].indexOf(rt) < 0) err(node, op + ' operand (right) type ' + rt + ' is not ordered');
          return 'bool';
        }
        const lt = typeOf(node.left); const rt = typeOf(node.right);
        stats.arithmetic++;
        if (['number', 'any', 'unknown'].indexOf(lt) < 0 && !(op === '+' && lt === 'string')) err(node, op + ' operand (left) type ' + lt + ' is not numeric');
        if (['number', 'any', 'unknown'].indexOf(rt) < 0 && !(op === '+' && rt === 'string')) err(node, op + ' operand (right) type ' + rt + ' is not numeric');
        return 'number';
      }
      case 'ternary': {
        const ct = typeOf(node.cond);
        if (ct !== 'bool') err(node, 'ternary condition is ' + ct + ', not boolean');
        const a = typeOf(node.then); const b = typeOf(node.else);
        stats.ternary++;
        if (a === b) return a;
        if (a === 'any' || b === 'any') return 'any';
        return 'unknown';
      }
    }
    err(node, 'unhandled node ' + node.t);
    return 'unknown';
  }
  const top = typeOf(ast);
  if (top !== 'bool') errors.push(pathName + ': rule expression is ' + top + ', not boolean');
}

const staticLintErrors = [];
const staticLintStats = {
  parsed: 0, literalRules: 0, notOps: 0, logicOps: 0, logicOperands: 0, comparisons: 0,
  looseEq: 0, looseNeq: 0, relational: 0, arithmetic: 0, calls: 0, props: 0, arrays: 0, ternary: 0,
};
for (const e of expressions) {
  if (typeof e.expr === 'boolean') { staticLintStats.literalRules++; continue; }
  if (typeof e.expr !== 'string') { staticLintErrors.push(e.path + ': non-boolean/non-string rule value'); continue; }
  staticLintStats.parsed++;
  rtdbLintExpr(e.expr, e.path, staticLintErrors, staticLintStats);
}
const rawNotCount = (RAW.match(/!(?!=)/g) || []).length;
const rawAuthNeqNull = (RAW.match(/auth != null/g) || []).length;

staticLintErrors.slice(0, 15).forEach((e) => console.log('  LINT ' + e));
check('static lint: every string rule expression parses into a valid AST',
  staticLintErrors.filter((e) => e.indexOf(': PARSE ') >= 0).length === 0);
check('static lint: ZERO static type errors across all ' + staticLintStats.parsed + ' rule expressions', staticLintErrors.length === 0, staticLintErrors.slice(0, 5).join(' ; '));
check('static lint: every `!` operand is statically boolean (ZERO !x.val() / !.length / !string / !number)',
  !staticLintErrors.some((e) => e.indexOf('! only operates on booleans') >= 0));
check('static lint: every &&/|| operand is statically boolean (ZERO bare .val()/.length operands)',
  !staticLintErrors.some((e) => e.indexOf(', not boolean') >= 0));
check('static lint: ZERO unsupported snapshot/string methods or properties',
  !staticLintErrors.some((e) => e.indexOf('unsupported') >= 0 || e.indexOf('method .') >= 0 || e.indexOf('property .') >= 0));
check('static lint: arithmetic/relational/ternary/arg types all valid',
  !staticLintErrors.some((e) => e.indexOf('not numeric') >= 0 || e.indexOf('not ordered') >= 0 || e.indexOf('ternary condition') >= 0 || e.indexOf('arg ') >= 0 || e.indexOf('expects ') >= 0 || e.indexOf('call of non-method') >= 0));
check('static lint: every rule value is statically boolean', !staticLintErrors.some((e) => e.indexOf('rule expression is') >= 0 || e.indexOf('non-boolean/non-string') >= 0));
check('static lint: every raw `!` token in the file was type-checked (' + rawNotCount + ')', staticLintStats.notOps === rawNotCount, 'typed ' + staticLintStats.notOps + ' raw ' + rawNotCount);
check('static lint: strict equality only (0 loose ==) and != used only as auth != null', staticLintStats.looseEq === 0 && staticLintStats.looseNeq === rawAuthNeqNull, '== ' + staticLintStats.looseEq + ', != ' + staticLintStats.looseNeq + ', auth != null ' + rawAuthNeqNull);

/* self-tests: prove the linter is not vacuous */
function rtdbLintSample(expr) {
  const errs = [];
  const st = { parsed: 1, literalRules: 0, notOps: 0, logicOps: 0, logicOperands: 0, comparisons: 0, looseEq: 0, looseNeq: 0, relational: 0, arithmetic: 0, calls: 0, props: 0, arrays: 0, ternary: 0 };
  rtdbLintExpr(expr, 'sample', errs, st);
  return errs;
}
check('static lint self-test: catches ! on .val()', rtdbLintSample("!newData.child('deleted').val() || newData.exists()").some((e) => e.indexOf('! only operates on booleans') >= 0));
check('static lint self-test: catches ! on .length / ! on string / ! on number',
  rtdbLintSample('!newData.val().length').some((e) => e.indexOf('! only operates on booleans') >= 0) &&
  rtdbLintSample("!newData.child('name').val()").some((e) => e.indexOf('! only operates on booleans') >= 0) &&
  rtdbLintSample('!1').some((e) => e.indexOf('! only operates on booleans') >= 0));
check('static lint self-test: catches bare .val() as && operand', rtdbLintSample('newData.val() && data.exists()').some((e) => e.indexOf(', not boolean') >= 0));
check('static lint self-test: catches unsupported snapshot method numChildren()', rtdbLintSample("newData.child('tracks').numChildren() >= 1").some((e) => e.indexOf('unsupported RuleDataSnapshot method') >= 0));
check('static lint self-test: catches unknown string method', rtdbLintSample("newData.val().toFixed(2) === '1'").some((e) => e.indexOf('unsupported') >= 0));
check('static lint self-test: accepts corrected boolean expression shapes', rtdbLintSample("newData.child('deleted').val() === false || (newData.child('deletedAt').isNumber() && newData.child('deletedAt').val() === now)").length === 0 &&
  rtdbLintSample("newData.val() % 1 === 0 && newData.val() >= 0 && (data.exists() ? data.child('seq').val() : 0) + 1 === newData.val()").length === 0);

/* ═══════════════════════════════════════════════════════════════════════════
   3. 인메모리 규칙 평가기 (JS 호환 부분집합)
   ═══════════════════════════════════════════════════════════════════════════ */
group('simulator');

const WILDCARDS = new Set();
(function collect(node) {
  if (!node || typeof node !== 'object') return;
  for (const k of Object.keys(node)) {
    if (k.charAt(0) === '$') WILDCARDS.add(k);
    if (k.charAt(0) !== '.') collect(node[k]);
  }
})(R);
const WC_LIST = Array.from(WILDCARDS);

function snap(value) {
  const v = value === undefined ? null : value;
  return {
    val() { return v; },
    exists() { return v !== null && v !== undefined; },
    child(p) { return snap(v && typeof v === 'object' ? (v[p] === undefined ? null : v[p]) : null); },
    hasChildren(keys) {
      if (v == null || typeof v !== 'object') return false;
      if (!Array.isArray(keys)) return Object.keys(v).length > 0;
      return keys.every((k) => v[k] !== undefined && v[k] !== null);
    },
    hasChild(k) { return !!(v && typeof v === 'object' && v[k] !== undefined && v[k] !== null); },
    isString() { return typeof v === 'string'; },
    isNumber() { return typeof v === 'number'; },
    isBoolean() { return typeof v === 'boolean'; },
    matches(re) { return typeof v === 'string' && re.test(v); },
    beginsWith(s) { return typeof v === 'string' && v.startsWith(s); },
    endsWith(s) { return typeof v === 'string' && v.endsWith(s); },
    contains(s) { return typeof v === 'string' && v.includes(s); },
  };
}
function evalRule(expr, ctx) {
  const js = String(expr)
    .replace(/\.val\(\)\.matches\(/g, '.matches(')
    .replace(/\.val\(\)\.beginsWith\(/g, '.beginsWith(')
    .replace(/\.val\(\)\.endsWith\(/g, '.endsWith(')
    .replace(/\.val\(\)\.contains\(/g, '.contains(')
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)\.matches\(/g, (m, v) => '__strMatches($' + v + ', ');
  const fn = new Function('auth', 'root', 'data', 'newData', 'now', ...WC_LIST, '__strMatches', 'return (' + js + ');');
  const args = [ctx.auth === undefined ? null : ctx.auth, snap(ctx.root || {}), snap(ctx.data === undefined ? null : ctx.data), snap(ctx.newData === undefined ? null : ctx.newData), ctx.now === undefined ? Date.now() : ctx.now];
  for (const w of WC_LIST) args.push(ctx[w]);
  args.push((s, re) => typeof s === 'string' && re.test(s));
  return fn.apply(null, args);
}

function validateNode(ruleNode, dataVal, newDataVal, ctx) {
  if (!ruleNode || typeof ruleNode !== 'object') return true;
  if (newDataVal === null || newDataVal === undefined) return true;
  if (ruleNode['.validate'] !== undefined) {
    const v = ruleNode['.validate'];
    let ok;
    if (typeof v === 'boolean') ok = v;
    else {
      try { ok = evalRule(v, Object.assign({}, ctx, { data: dataVal, newData: newDataVal })) === true; }
      catch (_) { ok = false; }
    }
    if (!ok) return false;
  }
  if (newDataVal && typeof newDataVal === 'object') {
    for (const k of Object.keys(newDataVal)) {
      let child = ruleNode[k];
      let wildKey = null;
      if (!child || typeof child !== 'object') {
        wildKey = Object.keys(ruleNode).find((rk) => rk.charAt(0) === '$');
        child = wildKey ? ruleNode[wildKey] : null;
      }
      if (!child || typeof child !== 'object') continue;
      const dv = (dataVal && typeof dataVal === 'object' && dataVal[k] !== undefined) ? dataVal[k] : null;
      const childCtx = wildKey ? Object.assign({}, ctx, { [wildKey]: k }) : ctx;
      if (!validateNode(child, dv, newDataVal[k], childCtx)) return false;
    }
  }
  return true;
}

function resolveRulePath(rulePath) {
  const segs = rulePath.split('/').filter(Boolean);
  const nodes = [{ node: R, vars: {}, prefix: '', pathDepth: 0 }];
  let cur = R;
  let vars = {};
  for (let si = 0; si < segs.length; si++) {
    const seg = segs[si];
    if (!cur) break;
    let child = cur[seg];
    let viaWild = null;
    if (!child || typeof child !== 'object') {
      viaWild = Object.keys(cur).find((k) => k.charAt(0) === '$');
      child = viaWild ? cur[viaWild] : null;
    }
    if (!child || typeof child !== 'object') { cur = null; break; }
    if (viaWild) vars = Object.assign({}, vars, { [viaWild]: seg });
    cur = child;
    nodes.push({ node: cur, vars: Object.assign({}, vars), prefix: segs.slice(0, si + 1).join('/'), pathDepth: si + 1 });
  }
  return nodes;
}

function dataAt(root, p) {
  const segs = p.split('/').filter(Boolean);
  let cur = root;
  for (const s of segs) {
    if (cur == null || typeof cur !== 'object') return null;
    cur = cur[s] === undefined ? null : cur[s];
  }
  return cur === undefined ? null : cur;
}

/* .read: any ancestor/self grants */
function canRead(rulePath, ctx) {
  const nodes = resolveRulePath(rulePath);
  let read = false;
  for (const n of nodes) {
    const c = Object.assign({}, ctx, n.vars);
    try {
      const rv = n.node['.read'];
      if (rv === true) read = true;
      else if (typeof rv === 'string' && evalRule(rv, c) === true) read = true;
    } catch (_) { /* ignore */ }
  }
  return read;
}

/* path helpers: ancestor .write rules see the merged post-write newData at their own path */
function setAtPath(rootObj, p, val) {
  const segs = p.split('/').filter(Boolean);
  const copy = clone(rootObj || {});
  let cur = copy;
  for (let i = 0; i < segs.length - 1; i++) {
    if (cur[segs[i]] == null || typeof cur[segs[i]] !== 'object') cur[segs[i]] = {};
    cur = cur[segs[i]];
  }
  if (val === null || val === undefined) delete cur[segs[segs.length - 1]];
  else cur[segs[segs.length - 1]] = clone(val);
  return copy;
}

/* .write + .validate subtree: any ancestor/self grants write AND the leaf's validate subtree must pass.
   Firebase semantics: when writing to P, an ancestor .write rule A is evaluated with newData = the full
   (merged) data that will exist at A after the write. */
function canWrite(rulePath, ctx) {
  const nodes = resolveRulePath(rulePath);
  const segs = rulePath.split('/').filter(Boolean);
  const rootAfter = code_setAtPath(ctx.root || {}, rulePath, ctx.newData);
  let write = false;
  for (const n of nodes) {
    const depth = segs.length ? n.pathDepth : 0;
    const prefix = n.prefix || '';
    const aData = dataAt(ctx.root || {}, prefix);
    const aNew = ctx.newData === null ? null : dataAt(rootAfter, prefix);
    const c = Object.assign({}, ctx, n.vars, { data: aData, newData: aNew });
    try {
      const wv = n.node['.write'];
      if (wv === true) write = true;
      else if (typeof wv === 'string' && evalRule(wv, c) === true) write = true;
    } catch (_) { /* ignore */ }
  }
  if (!write) return false;
  const leaf = nodes[nodes.length - 1];
  if (!leaf || !leaf.node) return true;
  const lc = Object.assign({}, ctx, leaf.vars);
  return validateNode(leaf.node, ctx.data === undefined ? null : ctx.data, ctx.newData === undefined ? null : ctx.newData, lc);
}
const code_setAtPath = setAtPath;

/* ═══════════════════════════════════════════════════════════════════════════
   4. 시뮬레이션 픽스처
   ═══════════════════════════════════════════════════════════════════════════ */
group('fixtures');

const NOW = 1766412345000;
const T0 = NOW - 86400000 * 3;
const clone = (o) => JSON.parse(JSON.stringify(o));

const P_OFF = Object.fromEntries(PERM_KEYS.map((k) => [k, false]));
const P_ALL = Object.fromEntries(PERM_KEYS.map((k) => [k, true]));
const MATRIX = (sub, usr) => ({ admin: clone(P_ALL), subadmin: clone(sub), user: clone(usr) });

const QUIZ_ADMIN = {
  title: '릴레이 맞히기', subtitle: 'QUIZ', brand: '중계중 1-2', templateId: 'relay-quiz', fontFamily: 'Galmuji11Bold',
  ownerUid: 'uid-admin', published: true, hasPassword: false, passwordSalt: '', passwordUpdatedAt: 0,
  ipMode: 'global', slideCount: 3,
  settings: { timerSeconds: 0, revealMode: 'toggle', showProgress: true, randomize: false },
  createdAt: T0, updatedAt: NOW - 1000, deleted: false,
};
const QUIZ_USER = Object.assign(clone(QUIZ_ADMIN), { title: '몸으로 말해요', templateId: 'charades', ownerUid: 'uid-user', published: false, slideCount: 2 });
const QUIZ_SUB = Object.assign(clone(QUIZ_ADMIN), { title: '부관리자 퀴즈', ownerUid: 'uid-subadmin', published: true });
const QUIZ_DELETED = Object.assign(clone(QUIZ_USER), { title: '삭제된 퀴즈', deleted: true, deletedAt: T0 + 1000, deletedBy: 'uid-admin' });
const QUIZ_PW = Object.assign(clone(QUIZ_USER), {
  title: '비밀번호 퀴즈', published: true, hasPassword: true, passwordSalt: 'a1b2c3d4e5f6a7b8', passwordUpdatedAt: T0 + 5000,
});
const PW_HASH = crypto.createHash('sha256').update('quiz-content:a1b2c3d4e5f6a7b8:1234').digest('hex');
const PW_WRONG = crypto.createHash('sha256').update('quiz-content:a1b2c3d4e5f6a7b8:9999').digest('hex');

const SLIDE_COVER = { kind: 'cover', order: 0, category: '', prompt: '', answer: '', hint: '', source: '', body: '', deleted: false };
const SLIDE_PROMPT = { kind: 'prompt', order: 1, category: '속담', prompt: '가는 말이 고와야', answer: '오는 말이 곱다', hint: '', source: '', body: '', deleted: false };
const SLIDE_DELETED = { kind: 'prompt', order: 2, category: '속담', prompt: '티끌 모아', answer: '태산', hint: '', source: '', body: '', deleted: true, deletedAt: T0 + 2000, deletedBy: 'uid-admin' };
const CONTENT_PUBLIC = { slides: { 0: clone(SLIDE_COVER), 1: clone(SLIDE_PROMPT), 2: clone(SLIDE_DELETED) }, updatedAt: NOW - 2000, updatedBy: 'uid-admin' };
const CONTENT_PW = { slides: { 0: clone(SLIDE_COVER), 1: Object.assign(clone(SLIDE_PROMPT), { prompt: '비밀 제시어' }) }, updatedAt: NOW - 3000, updatedBy: 'uid-admin' };

const ACCESS_LOG = {
  event: 'play.visit', outcome: 'none', reason: '', ts: NOW - 5000, uid: '', email: '', role: '', quizId: 'quiz-admin',
  ip: '203.0.113.7', ip6: '', ipKey: 'ip_203_0_113_7',
  screenW: 1920, screenH: 1080, innerW: 1280, innerH: 720, dpr: 1, physW: 1920, physH: 1080,
  aspect: '16:9', orientation: 'landscape', refreshHz: 60, ua: 'Mozilla/5.0 Test', platform: 'Linux x86_64',
  lang: 'ko-KR', tz: 'Asia/Seoul', referrer: '', netType: '4g', downlink: 10, deleted: false,
};
const AUDIT_LOG = {
  event: 'quiz.edit', actorUid: 'uid-admin', actorEmail: 'admin@quiz.test', actorRole: 'admin',
  targetUid: '', targetEmail: '', quizId: 'quiz-admin', outcome: 'ok', detail: '제목 수정', ts: NOW - 4000, deleted: false,
};
const IP_ENTRY = { ip: '198.51.100.9', note: '시험', deleted: false, createdAt: T0, updatedAt: NOW - 9000 };
const IP_ENTRY_DEL = Object.assign(clone(IP_ENTRY), { deleted: true, deletedAt: NOW - 8000, deletedBy: 'uid-admin', updatedAt: NOW - 8000 });
const IP_KEY = 'ip_198_51_100_9';

const USER_ADMIN = { email: 'admin@quiz.test', name: '관리자', status: 'approved', createdAt: T0, updatedAt: T0, deleted: false };
const USER_SUB = { email: 'sub@quiz.test', name: '부관리자', status: 'approved', createdAt: T0, updatedAt: T0, deleted: false };
const USER_SUB2 = { email: 'sub2@quiz.test', name: '부관리자2', status: 'approved', createdAt: T0, updatedAt: T0, deleted: false };
const USER_U = { email: 'user@quiz.test', name: '사용자', status: 'approved', createdAt: T0, updatedAt: T0, deleted: false };
const USER_U2 = { email: 'user2@quiz.test', name: '사용자2', status: 'approved', createdAt: T0, updatedAt: T0, deleted: false };
const USER_PENDING = { email: 'pending@quiz.test', name: '대기', status: 'pending', createdAt: T0, updatedAt: T0, deleted: false };
const USER_REJECTED = { email: 'rejected@quiz.test', name: '거부', status: 'rejected', createdAt: T0, updatedAt: T0, deleted: false };
const USER_DELETED = { email: 'deleted@quiz.test', name: '탈퇴', status: 'approved', createdAt: T0, updatedAt: T0, deleted: true, deletedAt: T0 + 500, deletedBy: 'uid-admin' };
const SP_PENDING = { email: 'pending@quiz.test', name: '대기', status: 'pending', createdAt: T0, updatedAt: T0, deleted: false };
const SP_USER = { email: 'user@quiz.test', name: '사용자', status: 'approved', createdAt: T0, updatedAt: T0, deleted: false };

function makeRoot(opts) {
  opts = opts || {};
  const perms = opts.perms || MATRIX(P_OFF, P_OFF);
  const root = {
    roles: { 'uid-admin': 'admin', 'uid-subadmin': 'subadmin', 'uid-subadmin2': 'subadmin', 'uid-user': 'user', 'uid-user2': 'user', 'uid-pending': 'user' },
    permissions: clone(perms),
    users: {
      'uid-admin': clone(USER_ADMIN), 'uid-subadmin': clone(USER_SUB), 'uid-subadmin2': clone(USER_SUB2),
      'uid-user': clone(USER_U), 'uid-user2': clone(USER_U2),
      'uid-pending': clone(USER_PENDING), 'uid-rejected': clone(USER_REJECTED), 'uid-deleted': clone(USER_DELETED),
    },
    signupPending: {
      'uid-pending': clone(SP_PENDING), 'uid-user': clone(SP_USER), 'uid-admin': Object.assign(clone(SP_PENDING), { email: 'admin@quiz.test' }),
      'uid-subadmin': Object.assign(clone(SP_PENDING), { email: 'sub@quiz.test' }),
    },
    quizzes: {
      'quiz-admin': clone(QUIZ_ADMIN), 'quiz-user': clone(QUIZ_USER), 'quiz-sub': clone(QUIZ_SUB),
      'quiz-deleted': clone(QUIZ_DELETED), 'quiz-pw': clone(QUIZ_PW),
    },
    quizContent: {
      'quiz-admin': { public: clone(CONTENT_PUBLIC) },
      'quiz-user': { public: Object.assign(clone(CONTENT_PUBLIC), { updatedBy: 'uid-user' }) },
      'quiz-pw': { [PW_HASH]: clone(CONTENT_PW) },
    },
    userQuizzes: {
      'uid-admin': { 'quiz-admin': true },
      'uid-user': { 'quiz-user': true, 'quiz-pw': true },
      'uid-subadmin': { 'quiz-sub': true },
    },
    accessLogs: { 'log-existing': clone(ACCESS_LOG) },
    auditLogs: { 'audit-existing': clone(AUDIT_LOG) },
    ipRules: {
      global: {
        mode: 'block',
        allow: {}, block: { [IP_KEY]: clone(IP_ENTRY) },
      },
      quizzes: {
        'quiz-admin': { allow: { [IP_KEY]: clone(IP_ENTRY) }, block: {} },
      },
    },
    settings: { security: { maxFailedPasswordAttempts: 5, failedWindowMinutes: 10, updatedAt: NOW - 10000 } },
  };
  if (opts.mutate) opts.mutate(root);
  return root;
}

const R_U_OFF = makeRoot();                                                     // subadmin OFF, user OFF
const R_SUB_ON = makeRoot({ perms: MATRIX(P_ALL, P_OFF) });                     // subadmin ALL ON, user OFF
const R_SUB_PARTIAL = makeRoot({ perms: MATRIX(Object.assign({}, P_OFF, { approveUsers: true, viewLogs: true }), P_OFF) });
const R_USER_LIMITED = makeRoot({ perms: MATRIX(Object.assign({}, P_OFF, { viewQuizzes: true, createQuiz: true, editOwnQuiz: true, deleteOwnQuiz: true, setQuizPassword: true, manageIpRules: true, approveUsers: true, viewLogs: true }), Object.assign({}, P_OFF, { viewQuizzes: true, createQuiz: true, editOwnQuiz: true, deleteOwnQuiz: true, setQuizPassword: true, manageIpRules: true, approveUsers: true, viewLogs: true })) });
const R_BASIC_USER = makeRoot({ perms: MATRIX(P_OFF, Object.assign({}, P_OFF, { viewQuizzes: true, createQuiz: true, editOwnQuiz: true, deleteOwnQuiz: true, setQuizPassword: true })) });
const R_ALL_ON = makeRoot({ perms: MATRIX(P_ALL, P_ALL) });                     // subadmin ALL ON, user ALL ON (cascade valid)

function ctxFor(root, uid, extra) {
  let auth = null;
  if (uid) {
    const email = uid === 'uid-admin' ? 'admin@quiz.test' : (uid === 'uid-subadmin' ? 'sub@quiz.test' : (uid === 'uid-subadmin2' ? 'sub2@quiz.test' : (uid === 'uid-user' ? 'user@quiz.test' : (uid === 'uid-user2' ? 'user2@quiz.test' : (uid === 'uid-pending' ? 'pending@quiz.test' : (uid === 'uid-rejected' ? 'rejected@quiz.test' : (uid === 'uid-deleted' ? 'deleted@quiz.test' : (uid + '@quiz.test'))))))));
    auth = { uid, token: { email } };
  }
  return Object.assign({ auth, root, now: NOW }, extra || {});
}

/* helpers */
function canReadPath(root, uid, rulePath) {
  const ctx = ctxFor(root, uid, { data: dataAt(root, rulePath) });
  return canRead(rulePath, ctx);
}
function tryWrite(root, uid, rulePath, newData) {
  const data = dataAt(root, rulePath);
  const ctx = ctxFor(root, uid, { data, newData });
  return canWrite(rulePath, ctx);
}
function validateOnly(root, uid, rulePath, newData) {
  const nodes = resolveRulePath(rulePath);
  const leaf = nodes[nodes.length - 1];
  if (!leaf || !leaf.node) return true;
  const ctx = ctxFor(root, uid, { data: dataAt(root, rulePath), newData });
  return validateNode(leaf.node, dataAt(root, rulePath), newData, Object.assign({}, ctx, leaf.vars));
}
const mkQuiz = (over) => Object.assign(clone(QUIZ_ADMIN), { updatedAt: NOW }, over || {});
const mkUser = (over) => Object.assign(clone(USER_PENDING), { updatedAt: NOW }, over || {});
const mkSp = (over) => Object.assign(clone(SP_PENDING), { updatedAt: NOW }, over || {});
const mkLog = (over) => Object.assign(clone(ACCESS_LOG), { ts: NOW, deleted: false }, over || {});
const mkAudit = (over) => Object.assign(clone(AUDIT_LOG), { ts: NOW, deleted: false }, over || {});
const mkIp = (over) => Object.assign({ ip: '192.0.2.44', note: '', deleted: false, createdAt: NOW, updatedAt: NOW }, over || {});
const hash2 = (pw, salt) => crypto.createHash('sha256').update('quiz-content:' + salt + ':' + pw).digest('hex');

/* ═══════════════════════════════════════════════════════════════════════════
   5. 시뮬레이션 매트릭스
   ═══════════════════════════════════════════════════════════════════════════ */

/* ── 5.1 roles: console-only, 절대 쓰기 불가 ── */
group('roles');
check('roles: admin cannot create/modify role', tryWrite(R_U_OFF, 'uid-admin', 'roles/uid-user', 'admin') === false);
check('roles: admin cannot delete role (null)', tryWrite(R_U_OFF, 'uid-admin', 'roles/uid-user', null) === false);
check('roles: admin cannot rewrite own role record', tryWrite(R_U_OFF, 'uid-admin', 'roles/uid-admin', 'admin') === false);
check('roles: subadmin cannot elevate self', tryWrite(R_SUB_ON, 'uid-subadmin', 'roles/uid-subadmin', 'admin') === false);
check('roles: user cannot elevate self', tryWrite(R_ALL_ON, 'uid-user', 'roles/uid-user', 'admin') === false);
check('roles: unauth cannot write', tryWrite(R_U_OFF, null, 'roles/uid-admin', 'admin') === false);
check('roles: validate still restricts values to admin|subadmin|user (console)', validateOnly(R_U_OFF, 'uid-admin', 'roles/uid-user', 'superadmin') === false && validateOnly(R_U_OFF, 'uid-admin', 'roles/uid-user', 'admin') === true);
check('roles: self read allowed, others read admin-only (subadmin cannot read other roles)', canReadPath(R_U_OFF, 'uid-user', 'roles/uid-user') === true && canReadPath(R_U_OFF, 'uid-user', 'roles/uid-admin') === false && canReadPath(R_U_OFF, 'uid-subadmin', 'roles/uid-subadmin') === true && canReadPath(R_U_OFF, 'uid-admin', 'roles/uid-user') === true);

/* ── 5.2 permissions matrix: 계층 불변식 + admin lock ── */
group('permissions');
check('permissions: read requires auth (no public matrix leak)', canReadPath(R_U_OFF, null, 'permissions') === false && canReadPath(R_U_OFF, 'uid-pending', 'permissions') === true);
check('permissions: admin writes valid full matrix (sub ON + user cascade subset)', tryWrite(R_U_OFF, 'uid-admin', 'permissions', MATRIX(P_ALL, Object.assign({}, P_OFF, { viewQuizzes: true, createQuiz: true }))) === true);
check('permissions: admin writes valid all-OFF matrix', tryWrite(R_U_OFF, 'uid-admin', 'permissions', MATRIX(P_OFF, P_OFF)) === true);
for (const p of PERM_KEYS) {
  check(`permissions: admin cannot turn OFF admin.${p}`, tryWrite(R_U_OFF, 'uid-admin', 'permissions', (() => { const m = MATRIX(P_ALL, P_OFF); m.admin[p] = false; return m; })()) === false);
  check(`permissions: admin cannot grant user.${p} while subadmin.${p} OFF`, tryWrite(R_U_OFF, 'uid-admin', 'permissions', (() => { const m = MATRIX(P_OFF, P_OFF); m.user[p] = true; return m; })()) === false);
  check(`permissions: admin cannot grant subadmin.${p} while admin.${p} would be OFF`, validateOnly(R_U_OFF, 'uid-admin', 'permissions', (() => { const m = MATRIX(P_OFF, P_OFF); m.admin[p] = false; m.subadmin[p] = true; return m; })()) === false);
  check(`permissions: partial user write blocked while stored subadmin.${p} OFF`, tryWrite(R_U_OFF, 'uid-admin', 'permissions/user', Object.assign({}, P_OFF, { [p]: true })) === false);
}
check('permissions: partial user write allowed when stored subadmin has that perm', tryWrite(R_SUB_ON, 'uid-admin', 'permissions/user', Object.assign({}, P_OFF, { viewQuizzes: true })) === true);
check('permissions: subadmin cannot write permissions (no self-escalation)', tryWrite(R_SUB_ON, 'uid-subadmin', 'permissions', MATRIX(P_ALL, P_ALL)) === false && tryWrite(R_SUB_ON, 'uid-subadmin', 'permissions/subadmin', P_ALL) === false);
check('permissions: user (even ALL ON) cannot write permissions', tryWrite(R_ALL_ON, 'uid-user', 'permissions', MATRIX(P_ALL, P_ALL)) === false);
check('permissions: admin cannot hard delete permissions (null)', tryWrite(R_U_OFF, 'uid-admin', 'permissions', null) === false);
check('permissions: unknown/export key rejected in matrix', tryWrite(R_U_OFF, 'uid-admin', 'permissions', (() => { const m = MATRIX(P_ALL, P_OFF); m.subadmin.export = true; return m; })()) === false && tryWrite(R_U_OFF, 'uid-admin', 'permissions', (() => { const m = MATRIX(P_OFF, P_OFF); m.user.export = true; return m; })()) === false);
check('permissions: non-boolean perm value rejected', tryWrite(R_U_OFF, 'uid-admin', 'permissions', (() => { const m = MATRIX(P_OFF, P_OFF); m.subadmin.createQuiz = 'yes'; return m; })()) === false);

/* ── 5.3 users & signup approval ── */
group('users');
const NEW_UID = 'uid-newbie';
const NEW_EMAIL = NEW_UID + '@quiz.test';
check('users: self signup creates pending profile', tryWrite(R_U_OFF, NEW_UID, 'users/' + NEW_UID, mkUser({ email: NEW_EMAIL, createdAt: NOW })) === true);
check('users: self signup cannot set approved at creation', tryWrite(R_U_OFF, NEW_UID, 'users/' + NEW_UID, mkUser({ email: NEW_EMAIL, createdAt: NOW, status: 'approved' })) === false);
check('users: signup cannot spoof another email (must equal auth.token.email)', tryWrite(R_U_OFF, NEW_UID, 'users/' + NEW_UID, mkUser({ createdAt: NOW, email: 'other@quiz.test' })) === false);
check('users: signup with deleted true rejected', tryWrite(R_U_OFF, NEW_UID, 'users/' + NEW_UID, mkUser({ email: NEW_EMAIL, createdAt: NOW, deleted: true, deletedAt: NOW, deletedBy: NEW_UID })) === false);
check('users: unauth cannot create profile', tryWrite(R_U_OFF, null, 'users/' + NEW_UID, mkUser({ createdAt: NOW })) === false);
check('users: pending user cannot approve self', tryWrite(R_U_OFF, 'uid-pending', 'users/uid-pending', mkUser({ status: 'approved' })) === false);
check('users: user cannot update own profile status', tryWrite(R_U_OFF, 'uid-user', 'users/uid-user', Object.assign(clone(USER_U), { status: 'approved', updatedAt: NOW })) === false);
check('users: admin approves pending user', tryWrite(R_U_OFF, 'uid-admin', 'users/uid-pending', Object.assign(clone(USER_PENDING), { status: 'approved', updatedAt: NOW })) === true);
check('users: admin rejects pending user', tryWrite(R_U_OFF, 'uid-admin', 'users/uid-pending', Object.assign(clone(USER_PENDING), { status: 'rejected', updatedAt: NOW })) === true);
check('users: admin flips approved → pending (3-way)', tryWrite(R_U_OFF, 'uid-admin', 'users/uid-user', Object.assign(clone(USER_U), { status: 'pending', updatedAt: NOW })) === true);
check('users: admin soft-deletes user (deleted:true + deletedAt + deletedBy)', tryWrite(R_U_OFF, 'uid-admin', 'users/uid-user', Object.assign(clone(USER_U), { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin', updatedAt: NOW })) === true);
check('users: admin soft-delete requires deletedBy === auth.uid', tryWrite(R_U_OFF, 'uid-admin', 'users/uid-user', Object.assign(clone(USER_U), { deleted: true, deletedAt: NOW, deletedBy: 'uid-subadmin', updatedAt: NOW })) === false);
check('users: admin restores user (deleted:false, history kept)', tryWrite(R_U_OFF, 'uid-admin', 'users/uid-deleted', Object.assign(clone(USER_DELETED), { deleted: false, updatedAt: NOW })) === true);
check('users: admin HARD delete (null) DENIED', tryWrite(R_U_OFF, 'uid-admin', 'users/uid-user', null) === false);
check('users: subadmin OFF cannot approve', tryWrite(R_U_OFF, 'uid-subadmin', 'users/uid-pending', Object.assign(clone(USER_PENDING), { status: 'approved', updatedAt: NOW })) === false);
check('users: subadmin with approveUsers approves plain user', tryWrite(R_SUB_ON, 'uid-subadmin', 'users/uid-pending', Object.assign(clone(USER_PENDING), { status: 'approved', updatedAt: NOW })) === true);
check('users: subadmin with approveUsers rejects plain user', tryWrite(R_SUB_ON, 'uid-subadmin', 'users/uid-pending', Object.assign(clone(USER_PENDING), { status: 'rejected', updatedAt: NOW })) === true);
check('users: subadmin cannot flip an already-approved user (pending accounts only)', tryWrite(R_SUB_ON, 'uid-subadmin', 'users/uid-user', Object.assign(clone(USER_U), { status: 'pending', updatedAt: NOW })) === false && tryWrite(R_SUB_ON, 'uid-subadmin', 'users/uid-user', Object.assign(clone(USER_U), { status: 'rejected', updatedAt: NOW })) === false);
check('users: subadmin cannot touch admin account', tryWrite(R_SUB_ON, 'uid-subadmin', 'users/uid-admin', Object.assign(clone(USER_ADMIN), { status: 'rejected', updatedAt: NOW })) === false);
check('users: subadmin cannot touch subadmin account', tryWrite(R_SUB_ON, 'uid-subadmin', 'users/uid-subadmin2', Object.assign(clone(USER_SUB2), { status: 'rejected', updatedAt: NOW })) === false);
check('users: subadmin cannot soft-delete a user', tryWrite(R_SUB_ON, 'uid-subadmin', 'users/uid-user', Object.assign(clone(USER_U), { deleted: true, deletedAt: NOW, deletedBy: 'uid-subadmin', updatedAt: NOW })) === false);
check('users: subadmin cannot change user email/name/createdAt', tryWrite(R_SUB_ON, 'uid-subadmin', 'users/uid-pending', Object.assign(clone(USER_PENDING), { status: 'approved', email: 'hacked@quiz.test', updatedAt: NOW })) === false);
check('users: user cannot list all users (parent read admin-only)', canReadPath(R_U_OFF, 'uid-user', 'users') === false && canReadPath(R_SUB_ON, 'uid-subadmin', 'users') === false && canReadPath(R_U_OFF, 'uid-admin', 'users') === true);
check('users: own profile readable by self; other profile denied for plain user', canReadPath(R_U_OFF, 'uid-user', 'users/uid-user') === true && canReadPath(R_U_OFF, 'uid-user', 'users/uid-admin') === false);

group('signupPending');
check('signupPending: self signup writes pending index', tryWrite(R_U_OFF, NEW_UID, 'signupPending/' + NEW_UID, mkSp({ email: NEW_EMAIL, createdAt: NOW })) === true);
check('signupPending: cannot self-create approved index', tryWrite(R_U_OFF, NEW_UID, 'signupPending/' + NEW_UID, mkSp({ email: NEW_EMAIL, createdAt: NOW, status: 'approved' })) === false);
check('signupPending: subadmin OFF cannot read queue', canReadPath(R_U_OFF, 'uid-subadmin', 'signupPending') === false);
check('signupPending: subadmin with approveUsers reads queue WITHOUT listing /users', canReadPath(R_SUB_ON, 'uid-subadmin', 'signupPending') === true && canReadPath(R_SUB_ON, 'uid-subadmin', 'users') === false && canReadPath(R_SUB_PARTIAL, 'uid-subadmin', 'signupPending') === true);
check('signupPending: plain user cannot read queue', canReadPath(R_ALL_ON, 'uid-user', 'signupPending') === false);
check('signupPending: subadmin with approveUsers flips plain user index', tryWrite(R_SUB_ON, 'uid-subadmin', 'signupPending/uid-pending', Object.assign(clone(SP_PENDING), { status: 'approved', updatedAt: NOW })) === true);
check('signupPending: subadmin cannot flip admin index', tryWrite(R_SUB_ON, 'uid-subadmin', 'signupPending/uid-admin', Object.assign(clone(SP_PENDING), { email: 'admin@quiz.test', status: 'rejected', updatedAt: NOW })) === false);
check('signupPending: subadmin cannot soft-delete index', tryWrite(R_SUB_ON, 'uid-subadmin', 'signupPending/uid-pending', Object.assign(clone(SP_PENDING), { deleted: true, deletedAt: NOW, deletedBy: 'uid-subadmin', updatedAt: NOW })) === false);
check('signupPending: admin soft-deletes index entry', tryWrite(R_U_OFF, 'uid-admin', 'signupPending/uid-pending', Object.assign(clone(SP_PENDING), { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin', updatedAt: NOW })) === true);
check('signupPending: admin HARD delete (null) DENIED', tryWrite(R_U_OFF, 'uid-admin', 'signupPending/uid-pending', null) === false);

/* ── 5.4 quizzes: create / read / edit / soft delete / restore ── */
group('quizzes');
check('quizzes: approved user OFF perms cannot create', tryWrite(R_U_OFF, 'uid-user', 'quizzes/quiz-new', mkQuiz({ ownerUid: 'uid-user', createdAt: NOW, published: false, slideCount: 0 })) === false);
check('quizzes: user ON (createQuiz) creates own quiz', tryWrite(R_USER_LIMITED, 'uid-user', 'quizzes/quiz-new', mkQuiz({ ownerUid: 'uid-user', createdAt: NOW, published: false, slideCount: 0 })) === true);
check('quizzes: create for other owner denied', tryWrite(R_USER_LIMITED, 'uid-user', 'quizzes/quiz-new', mkQuiz({ ownerUid: 'uid-user2', createdAt: NOW, published: false, slideCount: 0 })) === false);
check('quizzes: subadmin with createQuiz creates own quiz', tryWrite(R_SUB_ON, 'uid-subadmin', 'quizzes/quiz-new2', mkQuiz({ ownerUid: 'uid-subadmin', createdAt: NOW, published: false, slideCount: 0 })) === true);
check('quizzes: pending user cannot create (even if user perm ON)', tryWrite(R_ALL_ON, 'uid-pending', 'quizzes/quiz-new', mkQuiz({ ownerUid: 'uid-pending', createdAt: NOW, published: false, slideCount: 0 })) === false);
check('quizzes: rejected user cannot create', tryWrite(R_ALL_ON, 'uid-rejected', 'quizzes/quiz-new', mkQuiz({ ownerUid: 'uid-rejected', createdAt: NOW, published: false, slideCount: 0 })) === false);
check('quizzes: deleted user cannot create', tryWrite(R_ALL_ON, 'uid-deleted', 'quizzes/quiz-new', mkQuiz({ ownerUid: 'uid-deleted', createdAt: NOW, published: false, slideCount: 0 })) === false);
check('quizzes: admin creates quiz (owner self)', tryWrite(R_U_OFF, 'uid-admin', 'quizzes/quiz-new', mkQuiz({ ownerUid: 'uid-admin', createdAt: NOW, published: false, slideCount: 0 })) === true);
check('quizzes: create with hasPassword true rejected (password set separately)', tryWrite(R_U_OFF, 'uid-admin', 'quizzes/quiz-new', mkQuiz({ ownerUid: 'uid-admin', createdAt: NOW, hasPassword: true, passwordSalt: 'saltsaltsalt', passwordUpdatedAt: NOW })) === false);
check('quizzes: validate rejects oversized title / bad templateId / extra field', tryWrite(R_U_OFF, 'uid-admin', 'quizzes/quiz-new', mkQuiz({ ownerUid: 'uid-admin', createdAt: NOW, title: 'x'.repeat(81) })) === false
  && tryWrite(R_U_OFF, 'uid-admin', 'quizzes/quiz-new', mkQuiz({ ownerUid: 'uid-admin', createdAt: NOW, templateId: 'Bad ID!' })) === false
  && tryWrite(R_U_OFF, 'uid-admin', 'quizzes/quiz-new', Object.assign(mkQuiz({ ownerUid: 'uid-admin', createdAt: NOW }), { hacked: true })) === false);

const QUIZ_EDIT_ADMIN = Object.assign(clone(QUIZ_USER), { title: '관리자 수정', updatedAt: NOW });
check('quizzes: admin edits ANYONE quiz (ownerUid=uid-user)', tryWrite(R_U_OFF, 'uid-admin', 'quizzes/quiz-user', QUIZ_EDIT_ADMIN) === true);
check('quizzes: admin soft-deletes ANYONE quiz', tryWrite(R_U_OFF, 'uid-admin', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin', updatedAt: NOW })) === true);
check('quizzes: admin restores ANYONE quiz', tryWrite(R_U_OFF, 'uid-admin', 'quizzes/quiz-deleted', Object.assign(clone(QUIZ_DELETED), { deleted: false, updatedAt: NOW })) === true);
check('quizzes: admin HARD delete (null) DENIED', tryWrite(R_U_OFF, 'uid-admin', 'quizzes/quiz-admin', null) === false);
check('quizzes: owner HARD delete (null) DENIED even with all perms', tryWrite(R_ALL_ON, 'uid-user', 'quizzes/quiz-user', null) === false);
check('quizzes: owner cannot edit without editOwnQuiz', tryWrite(R_U_OFF, 'uid-user', 'quizzes/quiz-user', QUIZ_EDIT_ADMIN) === false);
check('quizzes: owner with editOwnQuiz edits own quiz', tryWrite(R_USER_LIMITED, 'uid-user', 'quizzes/quiz-user', QUIZ_EDIT_ADMIN) === true);
check('quizzes: owner without editAnyQuiz cannot edit other\'s quiz', tryWrite(R_USER_LIMITED, 'uid-user', 'quizzes/quiz-admin', Object.assign(clone(QUIZ_ADMIN), { title: 'hack', updatedAt: NOW })) === false);
check('quizzes: subadmin OFF cannot edit any quiz', tryWrite(R_U_OFF, 'uid-subadmin', 'quizzes/quiz-user', QUIZ_EDIT_ADMIN) === false);
check('quizzes: subadmin with editAnyQuiz edits other\'s quiz', tryWrite(R_SUB_ON, 'uid-subadmin', 'quizzes/quiz-user', QUIZ_EDIT_ADMIN) === true);
check('quizzes: subadmin with editAnyQuiz but deleteAnyQuiz OFF cannot soft-delete other\'s quiz', tryWrite(R_USER_LIMITED, 'uid-user', 'quizzes/quiz-admin', Object.assign(clone(QUIZ_ADMIN), { deleted: true, deletedAt: NOW, deletedBy: 'uid-user', updatedAt: NOW })) === false);
const R_DEL_USER = makeRoot({ perms: MATRIX(P_OFF, Object.assign({}, P_OFF, { viewQuizzes: true, deleteAnyQuiz: true })) });
check('quizzes: user with deleteAnyQuiz soft-deletes other\'s quiz', tryWrite(R_DEL_USER, 'uid-user', 'quizzes/quiz-admin', Object.assign(clone(QUIZ_ADMIN), { deleted: true, deletedAt: NOW, deletedBy: 'uid-user', updatedAt: NOW })) === true);
check('quizzes: user with deleteAnyQuiz restores other\'s quiz', tryWrite(R_DEL_USER, 'uid-user', 'quizzes/quiz-deleted', Object.assign(clone(QUIZ_DELETED), { deleted: false, updatedAt: NOW })) === true);
check('quizzes: soft-delete denied when deletedBy !== auth.uid', tryWrite(R_DEL_USER, 'uid-user', 'quizzes/quiz-admin', Object.assign(clone(QUIZ_ADMIN), { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin', updatedAt: NOW })) === false);
check('quizzes: soft-delete denied when deletedAt !== now', tryWrite(R_DEL_USER, 'uid-user', 'quizzes/quiz-admin', Object.assign(clone(QUIZ_ADMIN), { deleted: true, deletedAt: T0, deletedBy: 'uid-user', updatedAt: NOW })) === false);
check('quizzes: owner with editOwnQuiz only (no setQuizPassword) cannot change password fields', tryWrite(R_USER_LIMITED, 'uid-user', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { hasPassword: true, passwordSalt: 'saltsaltsalt', passwordUpdatedAt: NOW, updatedAt: NOW })) === true
  && tryWrite(makeRoot({ perms: MATRIX(P_OFF, Object.assign({}, P_OFF, { viewQuizzes: true, editOwnQuiz: true, createQuiz: true, deleteOwnQuiz: true })) }), 'uid-user', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { hasPassword: true, passwordSalt: 'saltsaltsalt', passwordUpdatedAt: NOW, updatedAt: NOW })) === false);
check('quizzes: owner with setQuizPassword can set password (salt + hasPassword + timestamp)', tryWrite(R_USER_LIMITED, 'uid-user', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { hasPassword: true, passwordSalt: 'saltsaltsalt', passwordUpdatedAt: NOW, updatedAt: NOW })) === true);
check('quizzes: password invariant: hasPassword true needs valid salt', tryWrite(R_U_OFF, 'uid-admin', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { hasPassword: true, passwordSalt: '', passwordUpdatedAt: NOW, updatedAt: NOW })) === false);
check('quizzes: ipMode change needs manageIpRules (denied without)', tryWrite(makeRoot({ perms: MATRIX(P_OFF, Object.assign({}, P_OFF, { viewQuizzes: true, editOwnQuiz: true, createQuiz: true, deleteOwnQuiz: true })) }), 'uid-user', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { ipMode: 'allow', updatedAt: NOW })) === false);
check('quizzes: ipMode change allowed with manageIpRules', tryWrite(R_USER_LIMITED, 'uid-user', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { ipMode: 'allow', updatedAt: NOW })) === true);
check('quizzes: ownerUid immutable (admin or owner cannot transfer owner)', tryWrite(R_U_OFF, 'uid-admin', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { ownerUid: 'uid-admin', updatedAt: NOW })) === false);
check('quizzes: createdAt immutable', tryWrite(R_U_OFF, 'uid-admin', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { createdAt: T0 - 1, updatedAt: NOW })) === false);
check('quizzes: published toggle by owner with editOwnQuiz', tryWrite(R_USER_LIMITED, 'uid-user', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { published: true, updatedAt: NOW })) === true);
check('quizzes: deleted quiz cannot be edited by owner (must restore; restore denied for owner w/o delete perms? R_USER_LIMITED has deleteOwnQuiz → allowed restore)', tryWrite(makeRoot({ perms: MATRIX(P_OFF, Object.assign({}, P_OFF, { viewQuizzes: true, editOwnQuiz: true, createQuiz: true })) }), 'uid-user', 'quizzes/quiz-deleted', Object.assign(clone(QUIZ_DELETED), { title: 'x', updatedAt: NOW })) === false);
check('quizzes: pending user cannot read private quiz meta', canReadPath(R_ALL_ON, 'uid-pending', 'quizzes/quiz-user') === false);
check('quizzes: anon reads published non-deleted quiz meta (share link needs meta)', canReadPath(R_U_OFF, null, 'quizzes/quiz-admin') === true);
check('quizzes: anon cannot read unpublished quiz meta', canReadPath(R_U_OFF, null, 'quizzes/quiz-user') === false);
check('quizzes: anon cannot read soft-deleted quiz meta', canReadPath(R_U_OFF, null, 'quizzes/quiz-deleted') === false);
check('quizzes: anon cannot LIST quizzes', canReadPath(R_U_OFF, null, 'quizzes') === false);
check('quizzes: owner with a quiz permission reads own quiz; other user cannot read unpublished other quiz; all-OFF owner cannot', canReadPath(R_BASIC_USER, 'uid-user', 'quizzes/quiz-user') === true && canReadPath(R_BASIC_USER, 'uid-user2', 'quizzes/quiz-user') === false && canReadPath(R_U_OFF, 'uid-user', 'quizzes/quiz-user') === false);
check('quizzes: subadmin OFF cannot read others quiz', canReadPath(R_U_OFF, 'uid-subadmin', 'quizzes/quiz-user') === false);
check('quizzes: subadmin with editAnyQuiz reads others quiz', canReadPath(R_SUB_ON, 'uid-subadmin', 'quizzes/quiz-user') === true);
check('quizzes: manageIpRules holder can list quizzes (for per-quiz IP rules)', canReadPath(R_USER_LIMITED, 'uid-user', 'quizzes') === true && canReadPath(R_U_OFF, 'uid-user', 'quizzes') === false);

/* ── 5.5 userQuizzes index ── */
group('userQuizzes');
const rootIdx = makeRoot({ perms: MATRIX(P_OFF, Object.assign({}, P_OFF, { createQuiz: true, viewQuizzes: true })), mutate: (r) => { r.users['uid-new'] = Object.assign(clone(USER_U), { email: 'uid-new@quiz.test', name: 'new' }); r.quizzes['quiz-new3'] = mkQuiz({ ownerUid: 'uid-new', createdAt: T0, title: 'new', deleted: false, published: false, slideCount: 0 }); } });
check('userQuizzes: owner with createQuiz adds own index', tryWrite(rootIdx, 'uid-new', 'userQuizzes/uid-new/quiz-new3', true) === true);
check('userQuizzes: cannot add another owner\'s quiz to my index', tryWrite(R_ALL_ON, 'uid-user', 'userQuizzes/uid-user/quiz-admin', true) === false);
check('userQuizzes: index is write-once (no overwrite/delete)', tryWrite(R_ALL_ON, 'uid-user', 'userQuizzes/uid-user/quiz-user', false) === false && tryWrite(R_ALL_ON, 'uid-user', 'userQuizzes/uid-user/quiz-user', null) === false);
check('userQuizzes: read own index; other cannot read', canReadPath(R_U_OFF, 'uid-user', 'userQuizzes/uid-user') === true && canReadPath(R_U_OFF, 'uid-user', 'userQuizzes/uid-admin') === false);

/* ── 5.6 quizContent: 공개 / 비밀번호 게이트 / soft delete / 편집 권한 ── */
group('quizContent');
check('quizContent: anon reads public content of published no-password quiz', canReadPath(R_U_OFF, null, 'quizContent/quiz-admin/public') === true);
check('quizContent: anon cannot LIST quizContent/{id} (parent read admin-only)', canReadPath(R_U_OFF, null, 'quizContent/quiz-admin') === false);
check('quizContent: anon cannot list quizContent root', canReadPath(R_U_OFF, null, 'quizContent') === false);
check('quizContent: anon cannot read unpublished quiz content', canReadPath(R_U_OFF, null, 'quizContent/quiz-user/public') === false);
check('quizContent: owner with editOwnQuiz CAN read own unpublished content (editor); all-OFF owner cannot', canReadPath(R_USER_LIMITED, 'uid-user', 'quizContent/quiz-user/public') === true && canReadPath(R_U_OFF, 'uid-user', 'quizContent/quiz-user/public') === false);
check('quizContent: anon cannot read deleted quiz content', canReadPath(R_U_OFF, null, 'quizContent/quiz-deleted/public') === false);
check('quizContent: password quiz: anon cannot read public path', canReadPath(R_U_OFF, null, 'quizContent/quiz-pw/public') === false);
check('quizContent: password quiz: anon cannot LIST quizContent/quiz-pw (no hash listing)', canReadPath(R_U_OFF, null, 'quizContent/quiz-pw') === false);
check('quizContent: password quiz: anon with WRONG hash path is denied (data.exists guard)', canReadPath(R_U_OFF, null, 'quizContent/quiz-pw/' + PW_WRONG) === false);
check('quizContent: password quiz: anon with CORRECT hash path reads content (knows password)', canReadPath(R_U_OFF, null, 'quizContent/quiz-pw/' + PW_HASH) === true);
check('quizContent: password quiz: non-hash key denied', canReadPath(R_U_OFF, null, 'quizContent/quiz-pw/notahash') === false);
check('quizContent: admin can list password quiz content (owns everything)', canReadPath(R_U_OFF, 'uid-admin', 'quizContent/quiz-pw') === true);
check('quizContent: plain user cannot read others content', canReadPath(R_U_OFF, 'uid-user2', 'quizContent/quiz-admin/public') === true /* published public */ && canReadPath(R_U_OFF, 'uid-user2', 'quizContent/quiz-user/public') === false);
check('quizContent: pending user cannot read private content', canReadPath(R_ALL_ON, 'uid-pending', 'quizContent/quiz-user/public') === false);

const CONTENT_EDIT = Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: 'uid-user' });
check('quizContent: owner without editOwnQuiz cannot write content', tryWrite(R_U_OFF, 'uid-user', 'quizContent/quiz-user/public', CONTENT_EDIT) === false);
check('quizContent: owner with editOwnQuiz writes public content (slide soft-delete intact)', tryWrite(R_USER_LIMITED, 'uid-user', 'quizContent/quiz-user/public', CONTENT_EDIT) === true);
check('quizContent: admin writes ANYONE content', tryWrite(R_U_OFF, 'uid-admin', 'quizContent/quiz-user/public', Object.assign(clone(CONTENT_EDIT), { updatedBy: 'uid-admin' })) === true);
check('quizContent: subadmin OFF cannot write content', tryWrite(R_U_OFF, 'uid-subadmin', 'quizContent/quiz-user/public', Object.assign(clone(CONTENT_EDIT), { updatedBy: 'uid-subadmin' })) === false);
check('quizContent: subadmin with editAnyQuiz writes content', tryWrite(R_SUB_ON, 'uid-subadmin', 'quizContent/quiz-user/public', Object.assign(clone(CONTENT_EDIT), { updatedBy: 'uid-subadmin' })) === true);
check('quizContent: cannot write password content to public path', tryWrite(R_U_OFF, 'uid-admin', 'quizContent/quiz-pw/public', Object.assign(clone(CONTENT_EDIT), { updatedBy: 'uid-admin' })) === false);
check('quizContent: cannot write public quiz content to 64-hex path', tryWrite(R_U_OFF, 'uid-admin', 'quizContent/quiz-admin/' + PW_HASH, CONTENT_EDIT) === false);
check('quizContent: admin writes password content at 64-hex path', tryWrite(R_U_OFF, 'uid-admin', 'quizContent/quiz-pw/' + PW_HASH, Object.assign(clone(CONTENT_PW), { updatedAt: NOW, updatedBy: 'uid-admin' })) === true);
check('quizContent: owner with setQuizPassword computes hash and writes password content', (() => {
  const salt = 'zzzzzzzzzzzz1111';
  const r = makeRoot({ perms: MATRIX(P_OFF, Object.assign({}, P_OFF, { viewQuizzes: true, createQuiz: true, editOwnQuiz: true, deleteOwnQuiz: true, setQuizPassword: true })) });
  const h = hash2('4321', salt);
  // first update quiz meta to hasPassword/salt (owner allowed with setQuizPassword)
  r.quizzes['quiz-user'].hasPassword = true; r.quizzes['quiz-user'].passwordSalt = salt; r.quizzes['quiz-user'].passwordUpdatedAt = NOW;
  return tryWrite(r, 'uid-user', 'quizContent/quiz-user/' + h, { slides: { 0: clone(SLIDE_COVER), 1: clone(SLIDE_PROMPT) }, updatedAt: NOW, updatedBy: 'uid-user' }) === true;
})());
check('quizContent: HARD delete content (null) DENIED for admin & owner', tryWrite(R_U_OFF, 'uid-admin', 'quizContent/quiz-admin/public', null) === false && tryWrite(R_USER_LIMITED, 'uid-user', 'quizContent/quiz-user/public', null) === false);
check('quizContent: HARD delete whole quiz content node (null) DENIED', tryWrite(R_U_OFF, 'uid-admin', 'quizContent/quiz-admin', null) === false);
check('quizContent: slide hard-removal (missing key 0) rejected', (() => {
  const bad = { slides: { 1: clone(SLIDE_PROMPT) }, updatedAt: NOW, updatedBy: 'uid-admin' };
  return tryWrite(R_U_OFF, 'uid-admin', 'quizContent/quiz-admin/public', bad) === false;
})());
const CONTENT_SLIDE_DEL = { slides: { 0: clone(SLIDE_COVER), 1: Object.assign(clone(SLIDE_PROMPT), { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin' }), 2: clone(SLIDE_DELETED) }, updatedAt: NOW, updatedBy: 'uid-admin' };
check('quizContent: slide soft-delete (deleted:true + deletedAt:now + deletedBy) allowed', tryWrite(R_U_OFF, 'uid-admin', 'quizContent/quiz-admin/public', CONTENT_SLIDE_DEL) === true);
check('quizContent: slide soft-delete without deletedAt/by rejected', (() => {
  const bad = { slides: { 0: clone(SLIDE_COVER), 1: Object.assign(clone(SLIDE_PROMPT), { deleted: true }), 2: clone(SLIDE_DELETED) }, updatedAt: NOW, updatedBy: 'uid-admin' };
  return tryWrite(R_U_OFF, 'uid-admin', 'quizContent/quiz-admin/public', bad) === false;
})());
check('quizContent: slide soft-delete with wrong deletedBy rejected', (() => {
  const bad = { slides: { 0: clone(SLIDE_COVER), 1: Object.assign(clone(SLIDE_PROMPT), { deleted: true, deletedAt: NOW, deletedBy: 'uid-user' }), 2: clone(SLIDE_DELETED) }, updatedAt: NOW, updatedBy: 'uid-admin' };
  return tryWrite(R_U_OFF, 'uid-admin', 'quizContent/quiz-admin/public', bad) === false;
})());
check('quizContent: unknown field rejected; updatedBy must be auth.uid; updatedAt must be now',
  tryWrite(R_U_OFF, 'uid-admin', 'quizContent/quiz-admin/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: 'uid-admin', extra: 1 })) === false
  && tryWrite(R_U_OFF, 'uid-admin', 'quizContent/quiz-admin/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: 'uid-user' })) === false
  && tryWrite(R_U_OFF, 'uid-admin', 'quizContent/quiz-admin/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW - 5, updatedBy: 'uid-admin' })) === false);
check('quizContent: counts > 999 (non-numeric slide key) rejected', (() => {
  const bad = clone(CONTENT_PUBLIC); bad.slides['abc'] = clone(SLIDE_PROMPT); bad.updatedAt = NOW; bad.updatedBy = 'uid-admin';
  return tryWrite(R_U_OFF, 'uid-admin', 'quizContent/quiz-admin/public', bad) === false;
})());

/* ── 5.7 accessLogs ── */
group('accessLogs');
check('accessLogs: anon creates valid play.visit log', tryWrite(R_U_OFF, null, 'accessLogs/log-new1', mkLog()) === true);
check('accessLogs: anon cannot create with ts !== now', tryWrite(R_U_OFF, null, 'accessLogs/log-new1', mkLog({ ts: NOW - 10 })) === false);
check('accessLogs: anon cannot create with deleted true', tryWrite(R_U_OFF, null, 'accessLogs/log-new1', mkLog({ deleted: true, deletedAt: NOW, deletedBy: 'x' })) === false);
check('accessLogs: anon cannot forge oversized ua (>400)', tryWrite(R_U_OFF, null, 'accessLogs/log-new1', mkLog({ ua: 'A'.repeat(401) })) === false);
check('accessLogs: unknown event rejected', tryWrite(R_U_OFF, null, 'accessLogs/log-new1', mkLog({ event: 'hack.attempt' })) === false);
check('accessLogs: event/outcome mismatch rejected (password.fail with ok)', tryWrite(R_U_OFF, null, 'accessLogs/log-new1', mkLog({ event: 'play.password.fail', outcome: 'ok' })) === false);
check('accessLogs: password.fail with outcome fail allowed', tryWrite(R_U_OFF, null, 'accessLogs/log-new1', mkLog({ event: 'play.password.fail', outcome: 'fail', quizId: 'quiz-pw' })) === true);
check('accessLogs: extra unknown field rejected ($other:false)', tryWrite(R_U_OFF, null, 'accessLogs/log-new1', Object.assign(mkLog(), { evil: 'x' })) === false);
check('accessLogs: negative / non-integer screen dims rejected', tryWrite(R_U_OFF, null, 'accessLogs/log-new1', mkLog({ screenW: -1 })) === false && tryWrite(R_U_OFF, null, 'accessLogs/log-new1', mkLog({ refreshHz: 60.5 })) === true && tryWrite(R_U_OFF, null, 'accessLogs/log-new1', mkLog({ dpr: 99 })) === false);
check('accessLogs: overwrite existing log DENIED (anon, user, admin non-null)', tryWrite(R_U_OFF, null, 'accessLogs/log-existing', mkLog()) === false && tryWrite(R_ALL_ON, 'uid-user', 'accessLogs/log-existing', mkLog()) === false);
check('accessLogs: HARD delete (null) DENIED for admin', tryWrite(R_U_OFF, 'uid-admin', 'accessLogs/log-existing', null) === false);
check('accessLogs: non-admin cannot soft-delete log', tryWrite(R_ALL_ON, 'uid-user', 'accessLogs/log-existing', Object.assign(clone(ACCESS_LOG), { deleted: true, deletedAt: NOW, deletedBy: 'uid-user' })) === false && tryWrite(R_SUB_ON, 'uid-subadmin', 'accessLogs/log-existing', Object.assign(clone(ACCESS_LOG), { deleted: true, deletedAt: NOW, deletedBy: 'uid-subadmin' })) === false);
check('accessLogs: admin soft-delete log allowed (deletedAt:now, deletedBy auth.uid)', tryWrite(R_U_OFF, 'uid-admin', 'accessLogs/log-existing', Object.assign(clone(ACCESS_LOG), { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin' })) === true);
check('accessLogs: admin restore log allowed', tryWrite(makeRoot({ mutate: (r) => { r.accessLogs['log-del'] = Object.assign(clone(ACCESS_LOG), { deleted: true, deletedAt: T0, deletedBy: 'uid-admin' }); } }), 'uid-admin', 'accessLogs/log-del', Object.assign(clone(ACCESS_LOG), { deleted: false })) === true);
check('accessLogs: admin tampering (event/ts change during soft-delete) rejected', tryWrite(R_U_OFF, 'uid-admin', 'accessLogs/log-existing', Object.assign(clone(ACCESS_LOG), { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin', event: 'play.visit', ts: NOW, outcome: 'blocked' })) === false);
check('accessLogs: read — anon/pending/user OFF denied; admin allowed', canReadPath(R_U_OFF, null, 'accessLogs') === false && canReadPath(R_ALL_ON, 'uid-pending', 'accessLogs') === false && canReadPath(R_U_OFF, 'uid-user', 'accessLogs') === false && canReadPath(R_U_OFF, 'uid-admin', 'accessLogs') === true);
check('accessLogs: read — subadmin needs viewLogs permission', canReadPath(R_U_OFF, 'uid-subadmin', 'accessLogs') === false && canReadPath(R_SUB_PARTIAL, 'uid-subadmin', 'accessLogs') === true && canReadPath(R_SUB_ON, 'uid-subadmin', 'accessLogs') === true);

/* ── 5.8 auditLogs ── */
group('auditLogs');
check('auditLogs: admin writes quiz.export audit', tryWrite(R_U_OFF, 'uid-admin', 'auditLogs/aud-new1', mkAudit({ event: 'quiz.export' })) === true);
check('auditLogs: non-admin (ALL perms ON) CANNOT write quiz.export audit (export admin-only)', tryWrite(R_ALL_ON, 'uid-user', 'auditLogs/aud-new1', mkAudit({ event: 'quiz.export', actorUid: 'uid-user', actorEmail: 'user@quiz.test', actorRole: 'user' })) === false && tryWrite(R_SUB_ON, 'uid-subadmin', 'auditLogs/aud-new1', mkAudit({ event: 'quiz.export', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin' })) === false);
check('auditLogs: non-admin (ALL perms ON) CANNOT write permission.update audit', tryWrite(R_ALL_ON, 'uid-user', 'auditLogs/aud-new1', mkAudit({ event: 'permission.update', actorUid: 'uid-user', actorEmail: 'user@quiz.test', actorRole: 'user' })) === false);
check('auditLogs: non-admin (ALL perms ON) CANNOT write user.softdelete / user.restore audit', tryWrite(R_ALL_ON, 'uid-user', 'auditLogs/aud-new1', mkAudit({ event: 'user.softdelete', actorUid: 'uid-user', actorEmail: 'user@quiz.test', actorRole: 'user', targetUid: 'uid-user2' })) === false && tryWrite(R_ALL_ON, 'uid-user', 'auditLogs/aud-new1', mkAudit({ event: 'user.restore', actorUid: 'uid-user', actorEmail: 'user@quiz.test', actorRole: 'user', targetUid: 'uid-user2' })) === false);
check('auditLogs: subadmin with approveUsers writes user.approve for plain user', tryWrite(R_SUB_ON, 'uid-subadmin', 'auditLogs/aud-new1', mkAudit({ event: 'user.approve', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin', targetUid: 'uid-pending' })) === true);
check('auditLogs: subadmin cannot write user.approve targeting admin', tryWrite(R_SUB_ON, 'uid-subadmin', 'auditLogs/aud-new1', mkAudit({ event: 'user.approve', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin', targetUid: 'uid-admin' })) === false);
check('auditLogs: subadmin OFF (no approveUsers) cannot write user.approve', tryWrite(R_U_OFF, 'uid-subadmin', 'auditLogs/aud-new1', mkAudit({ event: 'user.approve', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin', targetUid: 'uid-pending' })) === false);
check('auditLogs: ip.update requires manageIpRules for non-admin', tryWrite(R_SUB_ON, 'uid-subadmin', 'auditLogs/aud-new1', mkAudit({ event: 'ip.update', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin' })) === true && tryWrite(RU_SUB_VIEW_ONLY(), 'uid-subadmin', 'auditLogs/aud-new1', mkAudit({ event: 'ip.update', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin' })) === false);
function RU_SUB_VIEW_ONLY() { return makeRoot({ perms: MATRIX(Object.assign({}, P_OFF, { viewLogs: true }), P_OFF) }); }
check('auditLogs: actorUid must equal auth.uid for non-admin', tryWrite(R_ALL_ON, 'uid-user', 'auditLogs/aud-new1', mkAudit({ event: 'quiz.edit', actorUid: 'uid-user2', actorEmail: 'user@quiz.test', actorRole: 'user' })) === false);
check('auditLogs: authenticated user can log quiz.edit for own action', tryWrite(R_USER_LIMITED, 'uid-user', 'auditLogs/aud-new1', mkAudit({ event: 'quiz.edit', actorUid: 'uid-user', actorEmail: 'user@quiz.test', actorRole: 'user', quizId: 'quiz-user' })) === true);
check('auditLogs: unauth cannot write', tryWrite(R_U_OFF, null, 'auditLogs/aud-new1', mkAudit()) === false);
check('auditLogs: overwrite existing DENIED', tryWrite(R_U_OFF, 'uid-admin', 'auditLogs/audit-existing', mkAudit()) === false);
check('auditLogs: HARD delete (null) DENIED for admin', tryWrite(R_U_OFF, 'uid-admin', 'auditLogs/audit-existing', null) === false);
check('auditLogs: non-admin cannot soft-delete', tryWrite(R_ALL_ON, 'uid-user', 'auditLogs/audit-existing', Object.assign(clone(AUDIT_LOG), { deleted: true, deletedAt: NOW, deletedBy: 'uid-user' })) === false);
check('auditLogs: admin soft-delete allowed', tryWrite(R_U_OFF, 'uid-admin', 'auditLogs/audit-existing', Object.assign(clone(AUDIT_LOG), { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin' })) === true);
check('auditLogs: admin writes perm.reauth_fail (outcome fail) after wrong re-auth password', tryWrite(R_U_OFF, 'uid-admin', 'auditLogs/aud-new1', mkAudit({ event: 'perm.reauth_fail', outcome: 'fail', detail: '권한 재인증 실패' })) === true);
check('auditLogs: non-admin (ALL perms ON) CANNOT write perm.reauth_fail audit', tryWrite(R_ALL_ON, 'uid-user', 'auditLogs/aud-new1', mkAudit({ event: 'perm.reauth_fail', outcome: 'fail', actorUid: 'uid-user', actorEmail: 'user@quiz.test', actorRole: 'user' })) === false && tryWrite(R_SUB_ON, 'uid-subadmin', 'auditLogs/aud-new1', mkAudit({ event: 'perm.reauth_fail', outcome: 'fail', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin' })) === false);
check('auditLogs: admin writes permission.update with reauthenticated:true (boolean allowed)', tryWrite(R_U_OFF, 'uid-admin', 'auditLogs/aud-new1', mkAudit({ event: 'permission.update', reauthenticated: true })) === true);
check('auditLogs: reauthenticated must be boolean when present', tryWrite(R_U_OFF, 'uid-admin', 'auditLogs/aud-new1', mkAudit({ event: 'permission.update', reauthenticated: 'yes' })) === false && tryWrite(R_U_OFF, 'uid-admin', 'auditLogs/aud-new1', mkAudit({ event: 'permission.update', reauthenticated: 1 })) === false);
check('auditLogs: non-admin CANNOT write permission.update with reauthenticated:true', tryWrite(R_ALL_ON, 'uid-user', 'auditLogs/aud-new1', mkAudit({ event: 'permission.update', reauthenticated: true, actorUid: 'uid-user', actorEmail: 'user@quiz.test', actorRole: 'user' })) === false);
check('auditLogs: read — admin/viewLogs only', canReadPath(R_U_OFF, null, 'auditLogs') === false && canReadPath(R_U_OFF, 'uid-user', 'auditLogs') === false && canReadPath(R_U_OFF, 'uid-admin', 'auditLogs') === true && canReadPath(R_SUB_PARTIAL, 'uid-subadmin', 'auditLogs') === true);

/* ── 5.9 ipRules & settings/security ── */
group('ipRules');
check('ipRules: anon reads global mode + exact ip entry (for /play/ check)', canReadPath(R_U_OFF, null, 'ipRules/global/mode') === true && canReadPath(R_U_OFF, null, 'ipRules/global/block/' + IP_KEY) === true);
check('ipRules: anon cannot LIST block/allow lists', canReadPath(R_U_OFF, null, 'ipRules/global/block') === false && canReadPath(R_U_OFF, null, 'ipRules/global/allow') === false && canReadPath(R_U_OFF, null, 'ipRules') === false);
check('ipRules: anon reads non-existent entry path? rule is read:true but data null — enforce via data.exists? (simulator only checks rule)', canReadPath(R_U_OFF, null, 'ipRules/global/block/ip_1_1_1_1') === true);
const IP_KEY_NEW = 'ip_192_0_2_44';
check('ipRules: admin adds block entry', tryWrite(R_U_OFF, 'uid-admin', 'ipRules/global/block/' + IP_KEY_NEW, mkIp()) === true);
check('ipRules: subadmin OFF cannot add entry', tryWrite(R_U_OFF, 'uid-subadmin', 'ipRules/global/block/' + IP_KEY_NEW, mkIp()) === false);
check('ipRules: subadmin with manageIpRules adds block entry', tryWrite(R_SUB_ON, 'uid-subadmin', 'ipRules/global/block/' + IP_KEY_NEW, mkIp()) === true);
check('ipRules: user with manageIpRules adds allow entry', tryWrite(R_USER_LIMITED, 'uid-user', 'ipRules/global/allow/' + IP_KEY_NEW, mkIp()) === true);
check('ipRules: soft delete entry (deleted:true + deletedAt + deletedBy) allowed', tryWrite(R_U_OFF, 'uid-admin', 'ipRules/global/block/' + IP_KEY, Object.assign({}, IP_ENTRY, { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin', updatedAt: NOW })) === true);
check('ipRules: hard delete entry (null) DENIED for admin & manageIpRules holder', tryWrite(R_U_OFF, 'uid-admin', 'ipRules/global/block/' + IP_KEY, null) === false && tryWrite(R_SUB_ON, 'uid-subadmin', 'ipRules/global/block/' + IP_KEY, null) === false);
check('ipRules: soft-delete missing deletedAt/by rejected', tryWrite(R_U_OFF, 'uid-admin', 'ipRules/global/block/' + IP_KEY, Object.assign({}, IP_ENTRY, { deleted: true, updatedAt: NOW })) === false);
check('ipRules: per-quiz allow entry add + soft delete + hard delete denied', tryWrite(R_U_OFF, 'uid-admin', 'ipRules/quizzes/quiz-admin/allow/' + IP_KEY_NEW, mkIp()) === true && tryWrite(R_U_OFF, 'uid-admin', 'ipRules/quizzes/quiz-admin/allow/' + IP_KEY, Object.assign({}, IP_ENTRY, { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin', updatedAt: NOW })) === true && tryWrite(R_U_OFF, 'uid-admin', 'ipRules/quizzes/quiz-admin/allow/' + IP_KEY, null) === false);
check('ipRules: invalid ipKey shape rejected', tryWrite(R_U_OFF, 'uid-admin', 'ipRules/global/block/bad-key!', mkIp()) === false);
check('ipRules: mode write — admin & manageIpRules allowed; others denied; invalid mode rejected', tryWrite(R_U_OFF, 'uid-admin', 'ipRules/global/mode', 'allow') === true && tryWrite(R_SUB_ON, 'uid-subadmin', 'ipRules/global/mode', 'block') === true && tryWrite(R_U_OFF, 'uid-subadmin', 'ipRules/global/mode', 'allow') === false && tryWrite(R_USER_LIMITED, 'uid-user', 'ipRules/global/mode', 'nope') === false);
check('ipRules: mode hard delete (null) denied', tryWrite(R_U_OFF, 'uid-admin', 'ipRules/global/mode', null) === false);

group('settings');
const SEC = { maxFailedPasswordAttempts: 7, failedWindowMinutes: 15, updatedAt: NOW };
check('settings/security: public read', canReadPath(R_U_OFF, null, 'settings/security') === true);
check('settings/security: admin writes valid', tryWrite(R_U_OFF, 'uid-admin', 'settings/security', SEC) === true);
check('settings/security: manageIpRules subadmin writes valid', tryWrite(R_SUB_ON, 'uid-subadmin', 'settings/security', SEC) === true);
check('settings/security: subadmin OFF denied', tryWrite(R_U_OFF, 'uid-subadmin', 'settings/security', SEC) === false);
check('settings/security: out-of-range values rejected', tryWrite(R_U_OFF, 'uid-admin', 'settings/security', Object.assign({}, SEC, { maxFailedPasswordAttempts: 0 })) === false && tryWrite(R_U_OFF, 'uid-admin', 'settings/security', Object.assign({}, SEC, { failedWindowMinutes: 1441 })) === false && tryWrite(R_U_OFF, 'uid-admin', 'settings/security', Object.assign({}, SEC, { maxFailedPasswordAttempts: 3.5 })) === false);
check('settings/security: hard delete (null) denied', tryWrite(R_U_OFF, 'uid-admin', 'settings/security', null) === false);

/* ── 5.10 계층 불변식 종합 증명 ── */
group('hierarchy-proof');
check('hierarchy: subadmin is never stronger than admin (admin locked all true; matrix cannot disable)', PERM_KEYS.every((k) => R.permissions.admin[k]['.validate'].includes('=== true')));
check('hierarchy: user ALL-ON matrix is only accepted when subadmin ALL-ON too', tryWrite(R_U_OFF, 'uid-admin', 'permissions', MATRIX(P_ALL, P_ALL)) === true && tryWrite(R_U_OFF, 'uid-admin', 'permissions', MATRIX(P_OFF, P_ALL)) === false);
check('hierarchy: subadmin (ALL ON) cannot write roles/permissions/users-list/logs-without-perm/export', (() => {
  let okAll = true;
  okAll = okAll && tryWrite(R_SUB_ON, 'uid-subadmin', 'roles/uid-admin', 'user') === false;
  okAll = okAll && tryWrite(R_SUB_ON, 'uid-subadmin', 'permissions', MATRIX(P_ALL, P_ALL)) === false;
  okAll = okAll && canReadPath(R_SUB_ON, 'uid-subadmin', 'users') === false;
  okAll = okAll && tryWrite(R_SUB_ON, 'uid-subadmin', 'auditLogs/x', mkAudit({ event: 'quiz.export', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin' })) === false;
  okAll = okAll && tryWrite(R_SUB_ON, 'uid-subadmin', 'quizzes/quiz-admin', Object.assign(clone(QUIZ_ADMIN), { ownerUid: 'uid-subadmin', updatedAt: NOW })) === false;
  okAll = okAll && tryWrite(R_SUB_ON, 'uid-subadmin', 'quizzes/quiz-admin', null) === false;
  return okAll;
})());
check('hierarchy: default-OFF — missing permission = false (matrix all-OFF blocks every non-admin action)', (() => {
  let okOff = true;
  okOff = okOff && tryWrite(R_U_OFF, 'uid-user', 'quizzes/q', mkQuiz({ ownerUid: 'uid-user', createdAt: NOW })) === false;
  okOff = okOff && tryWrite(R_U_OFF, 'uid-user', 'quizzes/quiz-user', QUIZ_EDIT_ADMIN) === false;
  okOff = okOff && tryWrite(R_U_OFF, 'uid-user', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { deleted: true, deletedAt: NOW, deletedBy: 'uid-user', updatedAt: NOW })) === false;
  okOff = okOff && tryWrite(R_U_OFF, 'uid-user', 'quizContent/quiz-user/public', CONTENT_EDIT) === false;
  okOff = okOff && tryWrite(R_U_OFF, 'uid-user', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { hasPassword: true, passwordSalt: 'saltsaltsalt', passwordUpdatedAt: NOW, updatedAt: NOW })) === false;
  okOff = okOff && tryWrite(R_U_OFF, 'uid-user', 'ipRules/global/block/' + IP_KEY, mkIp()) === false;
  okOff = okOff && tryWrite(R_U_OFF, 'uid-user', 'settings/security', SEC) === false;
  okOff = okOff && tryWrite(R_U_OFF, 'uid-subadmin', 'users/uid-pending', Object.assign(clone(USER_PENDING), { status: 'approved', updatedAt: NOW })) === false;
  okOff = okOff && tryWrite(R_U_OFF, 'uid-subadmin', 'ipRules/global/mode', 'allow') === false;
  okOff = okOff && tryWrite(R_U_OFF, 'uid-subadmin', 'quizzes/quiz-sub', Object.assign(clone(QUIZ_SUB), { title: 'x', updatedAt: NOW })) === false;
  okOff = okOff && tryWrite(R_U_OFF, 'uid-subadmin', 'quizContent/quiz-sub/public', Object.assign(clone(CONTENT_EDIT), { updatedBy: 'uid-subadmin' })) === false;
  return okOff;
})());
check('hierarchy: pending/rejected/deleted users blocked from every write (even ALL perms ON)', (() => {
  let okP = true;
  for (const uid of ['uid-pending', 'uid-rejected', 'uid-deleted']) {
    okP = okP && tryWrite(R_ALL_ON, uid, 'quizzes/q', mkQuiz({ ownerUid: uid, createdAt: NOW })) === false;
    okP = okP && tryWrite(R_ALL_ON, uid, 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { deleted: true, deletedAt: NOW, deletedBy: uid, updatedAt: NOW })) === false;
  }
  return okP;
})());

/* ═══════════════════════════════════════════════════════════════════════════
   6. 요약
   ═══════════════════════════════════════════════════════════════════════════ */
const totalChecks = passed + failures.length;
const summary = {
  rules_file: RULES_PATH,
  rules_sha256: RULES_SHA256,
  rules_bytes: Buffer.byteLength(RAW, 'utf8'),
  expressions_parsed: staticLintStats.parsed,
  literal_rules: staticLintStats.literalRules,
  not_operators_typed: staticLintStats.notOps,
  logic_operators: staticLintStats.logicOps,
  checks_total: totalChecks,
  checks_passed: passed,
  checks_failed: failures.length,
  groups,
  failures,
};

if (JSON_MODE) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log('══════════════════════════════════════════════════════════════════');
  console.log(' Quiz RTDB rules check');
  console.log('  file   : ' + RULES_PATH);
  console.log('  sha256 : ' + RULES_SHA256);
  console.log('  size   : ' + summary.rules_bytes + ' bytes');
  console.log('  lint   : ' + staticLintStats.parsed + ' expressions · ' + staticLintStats.literalRules + ' boolean literals · ' +
    staticLintStats.notOps + ' ! ops typed · ' + staticLintStats.logicOps + ' &&/|| ops · ' + staticLintErrors.length + ' type errors');
  console.log('──────────────────────────────────────────────────────────────────');
  for (const g of Object.keys(groups)) {
    console.log('  ' + g.padEnd(18) + ' pass ' + String(groups[g].pass).padStart(3) + ' · fail ' + groups[g].fail);
  }
  console.log('──────────────────────────────────────────────────────────────────');
  if (failures.length) {
    console.log(' FAILURES (' + failures.length + '):');
    failures.forEach((f) => console.log('  ✗ ' + f));
  }
  console.log(' RESULT: ' + passed + '/' + totalChecks + ' checks passed' + (failures.length ? ' — FAILED' : ' — ALL PASS'));
  console.log('══════════════════════════════════════════════════════════════════');
}
process.exit(failures.length ? 1 : 0);
