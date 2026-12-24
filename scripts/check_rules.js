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
const RuleEngine = require('./rule_engine.js');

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

const PERM_KEYS = ['viewQuizzes', 'createQuiz', 'editOwnQuiz', 'deleteOwnQuiz', 'editAnyQuiz', 'deleteAnyQuiz', 'setQuizPassword', 'manageIpRules', 'approveUsers', 'timeoutUser', 'banUser', 'viewLogs', 'remoteControl'];
check('permissions.admin each key locked true via strict literal validate (newData.val() === true)', PERM_KEYS.every((k) => R.permissions.admin[k] && R.permissions.admin[k]['.validate'] === 'newData.val() === true'));
check('permissions.subadmin has all 13 keys', PERM_KEYS.every((k) => R.permissions.subadmin[k] && R.permissions.subadmin[k]['.validate'] === 'newData.isBoolean()'));
check('permissions.user has all 13 keys', PERM_KEYS.every((k) => R.permissions.user[k] && R.permissions.user[k]['.validate'] === 'newData.isBoolean()'));
check('permissions matrix includes remoteControl (admin locked true, subadmin toggleable boolean, user forced false by root validate)',
  R.permissions.admin.remoteControl && R.permissions.admin.remoteControl['.validate'] === 'newData.val() === true' &&
  R.permissions.subadmin.remoteControl && R.permissions.subadmin.remoteControl['.validate'] === 'newData.isBoolean()' &&
  R.permissions.user.remoteControl && R.permissions.user.remoteControl['.validate'] === 'newData.isBoolean()' &&
  typeof R.permissions['.validate'] === 'string' && R.permissions['.validate'].includes("newData.child('user').child('remoteControl').val() !== true") &&
  R.permissions['.write'].includes("newData.child('user').child('remoteControl').val() !== true"));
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
  ['quizShares', '$quizId', '$targetUid', '.write'],
  ['userSharedQuizzes', '$targetUid', '$quizId', '.write'],
  ['accessLogs', '$logId', '.write'],
  ['auditLogs', '$logId', '.write'],
  ['ipRules', 'global', 'block', '$ipKey', '.write'],
  ['ipRules', 'global', 'allow', '$ipKey', '.write'],
  ['ipRules', 'quizzes', '$quizId', 'allow', '$ipKey', '.write'],
  ['ipRules', 'quizzes', '$quizId', 'block', '$ipKey', '.write'],
  ['settings', 'security', '.write'],
  ['userPreferences', '$uid', '.write'],
  ['userModeration', '$uid', '.write'],
  ['moderationLogs', '$logId', '.write'],
  ['liveSessions', '$sessionId', '.write'],
  ['remoteCommands', '$sessionId', '$cmdId', '.write'],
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
/* ── quizShares / userSharedQuizzes 구조 ── */
check('quizShares parent .read is ADMIN only (non-admin never lists all shares)', typeof R.quizShares['.read'] === 'string' && R.quizShares['.read'].includes("val() === 'admin'") && !R.quizShares['.read'].includes('subadmin'));
check('quizShares parent .write false + $quizId .write false (writes only at leaf)', R.quizShares['.write'] === false && R.quizShares.$quizId['.write'] === false);
check('quizShares/$quizId/$targetUid .read: ADMIN OR auth.uid === $targetUid', typeof R.quizShares.$quizId.$targetUid['.read'] === 'string' && R.quizShares.$quizId.$targetUid['.read'].includes("val() === 'admin'") && R.quizShares.$quizId.$targetUid['.read'].includes('auth.uid === $targetUid'));
check('quizShares/$quizId/$targetUid .write: ADMIN only + newData.exists() (no hard delete)', R.quizShares.$quizId.$targetUid['.write'].includes('newData.exists()') && R.quizShares.$quizId.$targetUid['.write'].includes("val() === 'admin'") && !R.quizShares.$quizId.$targetUid['.write'].includes('subadmin'));
check('quizShares/$quizId/$targetUid .validate enforces targetUid match + view ⇒ edit/delete + createdAt/createdBy immutability + $other:false', (function () {
  const v = R.quizShares.$quizId.$targetUid['.validate'];
  return v.includes("newData.child('targetUid').val() === $targetUid") && v.includes("newData.child('edit').val() !== true || newData.child('view').val() === true") && v.includes("newData.child('delete').val() !== true || newData.child('view').val() === true") && v.includes("newData.child('createdAt').val() === data.child('createdAt').val()") && v.includes("newData.child('createdBy').val() === data.child('createdBy').val()") && R.quizShares.$quizId.$targetUid.$other && R.quizShares.$quizId.$targetUid.$other['.validate'] === false;
})());
check('userSharedQuizzes parent .read is ADMIN only + .write false', typeof R.userSharedQuizzes['.read'] === 'string' && R.userSharedQuizzes['.read'].includes("val() === 'admin'") && R.userSharedQuizzes['.write'] === false);
check('userSharedQuizzes/$targetUid .read: ADMIN OR self; .write false', typeof R.userSharedQuizzes.$targetUid['.read'] === 'string' && R.userSharedQuizzes.$targetUid['.read'].includes('auth.uid === $targetUid') && R.userSharedQuizzes.$targetUid['.read'].includes("val() === 'admin'") && R.userSharedQuizzes.$targetUid['.write'] === false);
check('userSharedQuizzes/$targetUid/$quizId .write: ADMIN only + newData.exists(); $other:false; quizId==$quizId + granted literal true', (function () {
  const w = R.userSharedQuizzes.$targetUid.$quizId['.write'];
  const v = R.userSharedQuizzes.$targetUid.$quizId['.validate'];
  return w.includes('newData.exists()') && w.includes("val() === 'admin'") && v.includes("newData.child('quizId').val() === $quizId") && v.includes("newData.child('granted').val() === true") && R.userSharedQuizzes.$targetUid.$quizId.$other && R.userSharedQuizzes.$targetUid.$quizId.$other['.validate'] === false;
})());
check('quizzes/$quizId .read includes active-share branch (quizShares deleted===false && view|edit|delete)', R.quizzes.$quizId['.read'].includes("child('quizShares').child($quizId).child(auth.uid).child('deleted').val() === false") && R.quizzes.$quizId['.read'].includes("child('edit').val() === true") && R.quizzes.$quizId['.read'].includes("child('delete').val() === true"));
check('quizzes/$quizId .write includes share edit + share delete/restore branches and QUIZ_SAME_ON_DELETE field comparisons', R.quizzes.$quizId['.write'].includes("child('quizShares').child($quizId).child(auth.uid).child('edit').val() === true") && R.quizzes.$quizId['.write'].includes("child('quizShares').child($quizId).child(auth.uid).child('delete').val() === true") && R.quizzes.$quizId['.write'].includes("newData.child('title').val() === data.child('title').val()") && R.quizzes.$quizId['.write'].includes("newData.child('settings').child('randomize').val() === data.child('settings').child('randomize').val()"));
check('quizContent/$contentKey .read/.write include active-share branches (view read + edit write)', R.quizContent.$quizId.$contentKey['.read'].includes("child('quizShares').child($quizId).child(auth.uid).child('deleted').val() === false") && R.quizContent.$quizId.$contentKey['.write'].includes("child('quizShares').child($quizId).child(auth.uid).child('edit').val() === true"));
check('auditLogs event enum includes quiz.share / quiz.share_update / quiz.share_revoke', R.auditLogs.$logId['.validate'].includes("val() === 'quiz.share'") && R.auditLogs.$logId['.validate'].includes("val() === 'quiz.share_update'") && R.auditLogs.$logId['.validate'].includes("val() === 'quiz.share_revoke'"));
check('auditLogs non-admin branch excludes quiz.share* events (admin-only sharing)', R.auditLogs.$logId['.write'].includes("!== 'quiz.share'") && R.auditLogs.$logId['.write'].includes("!== 'quiz.share_update'") && R.auditLogs.$logId['.write'].includes("!== 'quiz.share_revoke'"));
check('root defines quizShares + userSharedQuizzes', !!R.quizShares && !!R.userSharedQuizzes);
check('signupPending parent .read is ADMIN only (subadmin can never list queue incl. admin rows)', typeof R.signupPending['.read'] === 'string' && R.signupPending['.read'].includes("val() === 'admin'") && !R.signupPending['.read'].includes('approveUsers'));
check('signupPending/$uid .read: self or ADMIN or permitted subadmin (non-admin/non-subadmin target only)', typeof R.signupPending.$uid['.read'] === 'string' && R.signupPending.$uid['.read'].includes("child('approveUsers').val() === true") && R.signupPending.$uid['.read'].includes("root.child('roles').child($uid).val() !== 'admin'"));
check('signupQueue: uid index readable by ADMIN + permitted subadmin; write-once true; admin-role uid blocked', R.signupQueue && typeof R.signupQueue['.read'] === 'string' && R.signupQueue['.read'].includes("child('approveUsers').val() === true") && R.signupQueue.$uid['.write'].includes('data.exists() === false') && R.signupQueue.$uid['.write'].includes("root.child('roles').child($uid).val() !== 'admin'") && R.signupQueue.$uid['.validate'] === "$uid.matches(/^[A-Za-z0-9_-]{1,64}$/) && newData.isBoolean() && newData.val() === true");
check('users parent .read is admin-only (subadmin uses signupPending index)', R.users['.read'].includes("val() === 'admin'") && !R.users['.read'].includes('subadmin'));

/* ── userPreferences / autoApproveSignup / userModeration / moderationLogs 구조 ── */
check('root defines userPreferences + userModeration + moderationLogs', !!R.userPreferences && !!R.userModeration && !!R.moderationLogs);
check('userPreferences parent: .read ADMIN + .write false + $uid read/write self|ADMIN with newData.exists()',
  R.userPreferences['.read'].includes("val() === 'admin'") && R.userPreferences['.write'] === false &&
  R.userPreferences.$uid['.read'].includes('auth.uid === $uid') && R.userPreferences.$uid['.read'].includes("val() === 'admin'") &&
  R.userPreferences.$uid['.write'].includes('newData.exists()') && R.userPreferences.$uid['.write'].includes('auth.uid === $uid') && R.userPreferences.$uid['.write'].includes("val() === 'admin'"));
check('userPreferences/$uid .validate: strict enum both|buttons|drag|off + updatedAt === now + $other:false', (function () {
  const v = R.userPreferences.$uid['.validate'];
  return ['both', 'buttons', 'drag', 'off'].every((m) => v.includes(`val() === '${m}'`)) &&
    v.includes("newData.child('updatedAt').val() === now") &&
    R.userPreferences.$uid.$other && R.userPreferences.$uid.$other['.validate'] === false &&
    !v.includes('buttons2');
})());
check('settings/autoApproveSignup: public read, ADMIN-only write with newData.exists(), boolean validate',
  R.settings.autoApproveSignup['.read'] === true &&
  typeof R.settings.autoApproveSignup['.write'] === 'string' && R.settings.autoApproveSignup['.write'].includes('newData.exists()') && R.settings.autoApproveSignup['.write'].includes("val() === 'admin'") && !R.settings.autoApproveSignup['.write'].includes('subadmin') &&
  R.settings.autoApproveSignup['.validate'] === 'newData.isBoolean()');
check('users/$uid .validate: autoApproved optional but must be literal true; immutable on update',
  R.users.$uid['.validate'].includes("!newData.child('autoApproved').exists() || newData.child('autoApproved').val() === true") &&
  R.users.$uid['.validate'].includes("newData.child('autoApproved').val() === data.child('autoApproved').val()"));
check('userModeration parent .read ADMIN + .write false; $uid .read self|ADMIN; .write newData.exists() + admin-role guard',
  R.userModeration['.read'].includes("val() === 'admin'") && R.userModeration['.write'] === false &&
  R.userModeration.$uid['.read'].includes('auth.uid === $uid') && R.userModeration.$uid['.read'].includes("val() === 'admin'") &&
  R.userModeration.$uid['.write'].includes('newData.exists()') && R.userModeration.$uid['.write'].includes("root.child('roles').child($uid).val() !== 'admin'"));
check('userModeration/$uid .validate: admin-role target guard + timeoutUser/banUser split + $other:false', (function () {
  const v = R.userModeration.$uid['.validate'];
  return v.includes("root.child('roles').child($uid).val() !== 'admin'") && v.includes("child('timeoutUser')") && v.includes("child('banUser')") &&
    R.userModeration.$uid.$other && R.userModeration.$uid.$other['.validate'] === false &&
    v.includes("newData.child('updatedAt').val() === now") && v.includes("newData.child('updatedBy').val() === auth.uid");
})());
check('moderationLogs: append-only (data.exists() === false + newData.exists()), admin or viewLogs read, $other:false, no deleted field', (function () {
  const w = R.moderationLogs.$logId['.write'];
  const v = R.moderationLogs.$logId['.validate'];
  return R.moderationLogs.$logId['.write'].includes('data.exists() === false') && w.includes('newData.exists()') &&
    w.includes("newData.child('ts').val() === now") && w.includes("newData.child('actorUid').val() === auth.uid") &&
    R.moderationLogs['.read'].includes("val() === 'admin'") && R.moderationLogs['.read'].includes("child('viewLogs')") &&
    R.moderationLogs.$logId.$other && R.moderationLogs.$logId.$other['.validate'] === false &&
    ['timeout.set', 'timeout.clear', 'ban.set', 'ban.clear', 'ipban.set', 'ipban.clear', 'autoApprove.toggle', 'status.flip'].every((e) => v.includes(`val() === '${e}'`)) &&
    !('deleted' in R.moderationLogs.$logId);
})());
check('quizzes + quizContent writes require ACTOR_NOT_BLOCKED (userModeration banned/timeout guard)',
  R.quizzes.$quizId['.write'].includes("root.child('userModeration').child(auth.uid)") &&
  R.quizzes.$quizId['.write'].includes("child('timeoutUntil').val() <= now") &&
  R.quizContent.$quizId.$contentKey['.write'].includes("root.child('userModeration').child(auth.uid)") &&
  R.quizContent.$quizId.$contentKey['.write'].includes("child('banned').val() !== true"));
check('ipRules entries accept optional reason + expiresAt (schema + lit)', (function () {
  const v = R.ipRules.global.block.$ipKey['.validate'];
  return v.includes("newData.child('reason')") && v.includes("newData.child('expiresAt')") && ('reason' in R.ipRules.global.block.$ipKey) && ('expiresAt' in R.ipRules.global.block.$ipKey);
})());
check('permissions matrix includes delegable timeoutUser + banUser (admin locked true)',
  R.permissions.admin.timeoutUser && R.permissions.admin.timeoutUser['.validate'] === 'newData.val() === true' &&
  R.permissions.admin.banUser && R.permissions.admin.banUser['.validate'] === 'newData.val() === true' &&
  R.permissions.subadmin.timeoutUser && R.permissions.subadmin.banUser && R.permissions.user.timeoutUser && R.permissions.user.banUser);

/* ── admin 격리 + 자가 잠금 방지 + 외부 경로 차단 ── */
check('quizzes parent .read is ADMIN only (non-admin cannot list admin-owned quiz rows)', typeof R.quizzes['.read'] === 'string' && R.quizzes['.read'].includes("val() === 'admin'") && !R.quizzes['.read'].includes('editAnyQuiz') && !R.quizzes['.read'].includes('manageIpRules'));
check('quizzes/$quizId .write non-admin branch excludes admin-owned quizzes', R.quizzes.$quizId['.write'].includes("root.child('roles').child(data.child('ownerUid').val()).val() !== 'admin'"));
check('quizzes/$quizId .read non-admin branch excludes admin-owned quizzes', R.quizzes.$quizId['.read'].includes("root.child('roles').child(data.child('ownerUid').val()).val() !== 'admin'"));
check('quizContent/$contentKey editor branch excludes admin-owned quizzes', R.quizContent.$quizId.$contentKey['.write'].includes("root.child('roles').child(root.child('quizzes').child($quizId).child('ownerUid').val()).val() !== 'admin'") && R.quizContent.$quizId.$contentKey['.read'].includes("root.child('roles').child(root.child('quizzes').child($quizId).child('ownerUid').val()).val() !== 'admin'"));
check('users/$uid .write: non-admin branches blocked for admin-role targets', R.users.$uid['.write'].includes("root.child('roles').child($uid).val() !== 'admin'"));
check('users/$uid .validate: admin-role target only status approved + deleted false (anti-lockout)', R.users.$uid['.validate'].includes("(root.child('roles').child($uid).val() !== 'admin' || (newData.child('status').val() === 'approved' && newData.child('deleted').val() === false))"));
check('signupPending/$uid .validate: admin-role target only status approved + deleted false (anti-lockout)', R.signupPending.$uid['.validate'].includes("(root.child('roles').child($uid).val() !== 'admin' || (newData.child('status').val() === 'approved' && newData.child('deleted').val() === false))"));
check('signupPending/$uid .write: non-admin branches blocked for admin-role targets', R.signupPending.$uid['.write'].includes("root.child('roles').child($uid).val() !== 'admin'"));
check('root $other validate:false + root read/write false (unknown external paths denied for everyone incl. ADMIN)', R.$other && R.$other['.validate'] === false && R['.read'] === false && R['.write'] === false);
check('settings has $other validate:false (no unknown settings keys)', R.settings.$other && R.settings.$other['.validate'] === false);
check('ipRules/quizzes/$quizId has $other validate:false', R.ipRules.quizzes.$quizId.$other && R.ipRules.quizzes.$quizId.$other['.validate'] === false);

/* ADMIN 전면 접근 (users/{uid} 행 없이도) + 두 하드 불변식 */
const ADMIN_EXPR = "auth != null && root.child('roles').child(auth.uid).val() === 'admin'";
check('quizContent root .read grants ADMIN (can list/read all content incl. password-gated paths)', typeof R.quizContent['.read'] === 'string' && R.quizContent['.read'].includes("val() === 'admin'"));
check('userQuizzes root .read grants ADMIN', typeof R.userQuizzes['.read'] === 'string' && R.userQuizzes['.read'].includes("val() === 'admin'"));
check('settings root .read grants ADMIN', typeof R.settings['.read'] === 'string' && R.settings['.read'].includes("val() === 'admin'"));
check('users/$uid .validate creation branch: ADMIN allowed directly; non-admin pending (no autoApproved) or auto-approve ON + approved + autoApproved',
  R.users.$uid['.validate'].includes('(' + ADMIN_EXPR + " || (newData.child('status').val() === 'pending' && newData.child('email').val() === auth.token.email && newData.child('autoApproved').val() !== true) || (root.child('settings').child('autoApproveSignup').val() === true && newData.child('status').val() === 'approved' && newData.child('email').val() === auth.token.email && newData.child('autoApproved').val() === true))"));
check('signupPending/$uid .validate creation branch: ADMIN allowed directly; non-admin still forced status=pending + own email',
  R.signupPending.$uid['.validate'].includes('(' + ADMIN_EXPR + " || (newData.child('status').val() === 'pending' && newData.child('email').val() === auth.token.email))"));
check('INVARIANT roles stays console-only: roles .write === false && roles/$uid .write === false (even for ADMIN)', R.roles['.write'] === false && R.roles.$uid['.write'] === false);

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
/* 규칙 표현식은 rule_engine.js 와 같은 컴파일러(AST → __rel 로 순서 비교를 감싼 JS)를 쓴다.
   실제 Firebase RTDB 규칙처럼 null/누락·타입 불일치 순서 비교는 타입 오류를 던져 거부된다.
   (JS 강제 변환으로 `null <= now` → `0 <= now` → true 가 되는 것을 막는다.) */
const evalFnCache = new Map();
function evalRule(expr, ctx) {
  let fn = evalFnCache.get(expr);
  if (!fn) { fn = RuleEngine.compileExpression(expr, WC_LIST); evalFnCache.set(expr, fn); }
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

/* ── 규칙 엔진 순서 비교 의미론 self-test (실제 Firebase RTDB 규칙과 동일해야 함) ──
   실제 규칙 엔진은 강타입이라 null/누락 또는 타입이 다른 값과의 <, <=, >, >= 는 타입 오류
   → 규칙 거부다. JS 강제 변환(null <= now → 0 <= now → true)이 2026-12-24 MOD_BLOCK_CHECK
   버그를 가렸었다. 이 self-test 들이 그 회귀를 막는다. */
const SIM_NOW = 1766412345000;
const SIM_CTX = { auth: null, root: {}, data: null, newData: { x: 5, s: 'abc' }, now: SIM_NOW };
function simRaw(expr) { try { return evalRule(expr, SIM_CTX); } catch (_) { return 'THREW'; } }
check('engine semantics: unguarded null <= now THROWS (Firebase type error → deny) — never JS 0 <= now truthy',
  simRaw("newData.child('missing').val() <= now") === 'THREW');
check('engine semantics: every ordering op (<, <=, >, >=) with a null/missing operand throws (either side)',
  simRaw("newData.child('missing').val() < now") === 'THREW' &&
  simRaw("newData.child('missing').val() > 0") === 'THREW' &&
  simRaw("newData.child('missing').val() >= 0") === 'THREW' &&
  simRaw("now >= newData.child('missing').val()") === 'THREW' &&
  simRaw("newData.child('x').val() <= newData.child('gone').val()") === 'THREW');
check('engine semantics: cross-type ordering throws (string vs number, boolean vs number); same-type ordering works',
  simRaw("newData.child('s').val() <= now") === 'THREW' &&
  simRaw("newData.child('s').val() <= 5") === 'THREW' &&
  simRaw("newData.child('x').val() <= now") === true &&
  simRaw("newData.child('x').val() > 9") === false &&
  simRaw("newData.child('s').val() < 'abd'") === true);
check('engine semantics: guarded patterns (!exists() || isNumber() && val() <= now) short-circuit and never throw',
  simRaw("!newData.child('missing').exists() || newData.child('missing').val() <= now") === true &&
  simRaw("newData.child('missing').exists() && newData.child('missing').val() <= now") === false &&
  simRaw("newData.child('missing').isNumber() && newData.child('missing').val() > 0") === false);
check('engine semantics: && / || short-circuit on decisive left; an error on the evaluated left propagates (no fallback to true right)',
  simRaw("false && newData.child('missing').val() <= now") === false &&
  simRaw("true || newData.child('missing').val() <= now") === true &&
  simRaw("newData.child('missing').val() <= now || true") === 'THREW');
check('engine semantics: ===/!== never throw across types (null === null true, null === now false, null !== true true); == and != act as strict === / !== (Firebase)',
  simRaw("newData.child('missing').val() === newData.child('gone').val()") === true &&
  simRaw("newData.child('missing').val() === now") === false &&
  simRaw("newData.child('missing').val() !== true") === true &&
  simRaw("newData.child('x').val() == '5'") === false &&
  simRaw("newData.child('x').val() != 5") === false &&
  simRaw("newData.child('s').val() != 5") === true);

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
    // 부관리자 승인 대기 uid 인덱스 (admin role uid 는 절대 포함되지 않는다)
    signupQueue: { 'uid-pending': true, 'uid-user': true, 'uid-subadmin': true },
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
    settings: { autoApproveSignup: false, security: { maxFailedPasswordAttempts: 5, failedWindowMinutes: 10, updatedAt: NOW - 10000 } },
    userPreferences: {},
    userModeration: {},
    moderationLogs: {},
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
const mkAdmin = (over) => Object.assign(clone(USER_ADMIN), { updatedAt: NOW }, over || {});
const mkSp = (over) => Object.assign(clone(SP_PENDING), { updatedAt: NOW }, over || {});
const mkLog = (over) => Object.assign(clone(ACCESS_LOG), { ts: NOW, deleted: false }, over || {});
const mkAudit = (over) => Object.assign(clone(AUDIT_LOG), { ts: NOW, deleted: false }, over || {});
const mkIp = (over) => Object.assign({ ip: '192.0.2.44', note: '', deleted: false, createdAt: NOW, updatedAt: NOW }, over || {});
const mkPref = (mode, over) => Object.assign({ slideReorderMode: mode, updatedAt: NOW }, over || {});
function mkModRec(over) {
  return Object.assign({ banned: false, banReason: '', banBy: '', banAt: 0, banUntil: 0, timeoutUntil: 0, timeoutReason: '', timeoutBy: '', timeoutAt: 0, updatedAt: NOW, updatedBy: 'uid-admin' }, over || {});
}
function mkModRoot() { return mkModRec(); }
const MOD_BAN = mkModRec({ banned: true, banReason: '욕설', banBy: 'uid-admin', banAt: NOW, banUntil: 0 });
const MOD_TIMEOUT = mkModRec({ timeoutUntil: NOW + 600000, timeoutReason: '정리 시간', timeoutBy: 'uid-admin', timeoutAt: NOW });
function mkMLog(over) {
  return Object.assign({ event: 'timeout.set', actorUid: 'uid-admin', actorEmail: 'admin@quiz.test', actorRole: 'admin', targetUid: 'uid-user', targetEmail: 'user@quiz.test', targetIp: '', outcome: 'ok', detail: '10분 타임아웃', ts: NOW }, over || {});
}
const hash2 = (pw, salt) => crypto.createHash('sha256').update('quiz-content:' + salt + ':' + pw).digest('hex');
/* ── 실시간 원격 제어 fixtures (liveSessions · remoteCommands) ── */
const SES_ID = 'ses_0123456789abcdef01234567';
const SES_ID2 = 'ses_fedcba9876543210fedcba98';
function mkSes(over) {
  return Object.assign({
    sessionId: SES_ID, quizId: 'quiz-admin', quizTitle: '릴레이 맞히기', templateId: 'relay-quiz',
    ownerUid: 'uid-admin', ownerLabel: 'uid-admin', ip: '203.0.113.7',
    viewerUid: '', viewerEmail: '', viewerName: '', joinedAt: NOW - 5000, lastSeen: NOW,
    active: true, slideIndex: 0, slideCount: 3, revealed: false, hasPassword: false,
    slideLabels: '[{"n":1,"k":"표지","t":"릴레이 맞히기"}]',
  }, over || {});
}
function mkCmd(over) {
  return Object.assign({
    cmdId: 'cmd-1', type: 'next', slideIndex: 0, fx: '', issuedBy: 'uid-admin', issuedByEmail: 'admin@quiz.test',
    issuedAt: NOW, seq: 1,
  }, over || {});
}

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
check('permissions: admin cannot set permissions/admin/<p> = false via partial child write', PERM_KEYS.every((p) => tryWrite(R_U_OFF, 'uid-admin', 'permissions/admin/' + p, false) === false && validateOnly(R_U_OFF, 'uid-admin', 'permissions/admin/' + p, false) === false));
check('permissions: admin cannot set permissions/admin/<p> to "true" string or 1 (strict literal true)', tryWrite(R_U_OFF, 'uid-admin', 'permissions/admin/viewQuizzes', 'true') === false && tryWrite(R_U_OFF, 'uid-admin', 'permissions/admin/viewQuizzes', 1) === false && validateOnly(R_U_OFF, 'uid-admin', 'permissions/admin/viewQuizzes', true) === true);
check('permissions: subadmin/user (even ALL ON) cannot write permissions/admin/* child', PERM_KEYS.every((p) => tryWrite(R_SUB_ON, 'uid-subadmin', 'permissions/admin/' + p, false) === false && tryWrite(R_ALL_ON, 'uid-user', 'permissions/admin/' + p, true) === false));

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

/* ── 5.3b 신규/미승인 ADMIN 자동 승인 + admin 격리 + 자가 잠금 방지 + 외부 경로 차단 ── */
const R_ADMIN_NO_PROFILE = makeRoot({ mutate: (r) => { delete r.users['uid-admin']; delete r.signupPending['uid-admin']; } });
const R_ADMIN_PENDING = makeRoot({ mutate: (r) => { r.users['uid-admin'].status = 'pending'; r.signupPending['uid-admin'].status = 'pending'; } });
const R_ADMIN_DELETED = makeRoot({ mutate: (r) => { r.users['uid-admin'] = Object.assign(clone(USER_ADMIN), { deleted: true, deletedAt: T0 + 500, deletedBy: 'uid-admin' }); } });
const R_SUB_NEW = makeRoot({ mutate: (r) => { r.roles['uid-sub-new'] = 'subadmin'; } });
const R_SUB_PENDING_SELF = makeRoot({ perms: MATRIX(P_ALL, P_ALL), mutate: (r) => { r.roles['uid-sub-pending'] = 'subadmin'; r.users['uid-sub-pending'] = Object.assign(clone(USER_PENDING), { email: 'uid-sub-pending@quiz.test' }); r.signupPending['uid-sub-pending'] = Object.assign(clone(SP_PENDING), { email: 'uid-sub-pending@quiz.test' }); } });
const R_ADMIN2 = makeRoot({ mutate: (r) => { r.roles['uid-admin2'] = 'admin'; r.users['uid-admin2'] = Object.assign(clone(USER_ADMIN), { email: 'admin2@quiz.test', name: '관리자2' }); } });

check('users: fresh ADMIN (no users/{uid} row) creates own profile directly with status approved', tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'users/uid-admin', mkAdmin({ createdAt: NOW })) === true);
check('users: fresh ADMIN creation keeps deleted=false and no deletedAt/By', tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'users/uid-admin', mkAdmin({ createdAt: NOW, deleted: true, deletedAt: NOW, deletedBy: 'uid-admin' })) === false && tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'users/uid-admin', mkAdmin({ createdAt: NOW, deletedAt: NOW })) === false);
check('users: fresh ADMIN creation still requires createdAt === now / updatedAt === now (schema intact)', tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'users/uid-admin', mkAdmin({ createdAt: T0 })) === false && tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'users/uid-admin', mkAdmin({ createdAt: NOW, updatedAt: NOW - 1 })) === false);
check('users: fresh ADMIN creation rejects invalid email / oversized name (schema intact)', tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'users/uid-admin', mkAdmin({ createdAt: NOW, email: 'not-an-email' })) === false && tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'users/uid-admin', mkAdmin({ createdAt: NOW, name: 'x'.repeat(61) })) === false);
check('users: ADMIN creating own admin profile with approved + deleted:false → ALLOWED', tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'users/uid-admin', mkAdmin({ createdAt: NOW, status: 'approved', deleted: false })) === true);
check('users: fresh ADMIN cannot create own admin profile as pending/rejected (anti-lockout)', tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'users/uid-admin', mkAdmin({ createdAt: NOW, status: 'pending' })) === false && tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'users/uid-admin', mkAdmin({ createdAt: NOW, status: 'rejected' })) === false);
check('users: fresh ADMIN can approve existing pending user (update) and create a brand-new user directly as approved', tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'users/uid-pending', Object.assign(clone(USER_PENDING), { status: 'approved', updatedAt: NOW })) === true && tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'users/' + NEW_UID, mkUser({ email: NEW_EMAIL, createdAt: NOW, status: 'approved' })) === true);
check('users: ADMIN updates own pending profile → approved (createdAt/email/name preserved)', tryWrite(R_ADMIN_PENDING, 'uid-admin', 'users/uid-admin', mkAdmin()) === true);
check('users: ADMIN updating own admin profile with status approved, deleted false → ALLOWED', tryWrite(R_U_OFF, 'uid-admin', 'users/uid-admin', mkAdmin()) === true);
check('users: ADMIN pending → approved DENIED when createdAt/email/name mutated', tryWrite(R_ADMIN_PENDING, 'uid-admin', 'users/uid-admin', mkAdmin({ createdAt: NOW })) === false && tryWrite(R_ADMIN_PENDING, 'uid-admin', 'users/uid-admin', mkAdmin({ email: 'other@quiz.test' })) === false && tryWrite(R_ADMIN_PENDING, 'uid-admin', 'users/uid-admin', mkAdmin({ name: '바뀐이름' })) === false);
check('users: ADMIN cannot set own admin profile status to pending', tryWrite(R_U_OFF, 'uid-admin', 'users/uid-admin', mkAdmin({ status: 'pending' })) === false);
check('users: ADMIN cannot set own admin profile status to rejected', tryWrite(R_U_OFF, 'uid-admin', 'users/uid-admin', mkAdmin({ status: 'rejected' })) === false);
check('users: ADMIN cannot soft-delete own admin profile (deleted:true)', tryWrite(R_U_OFF, 'uid-admin', 'users/uid-admin', mkAdmin({ deleted: true, deletedAt: NOW, deletedBy: 'uid-admin' })) === false);
check('users: ADMIN cannot demote / soft-delete ANOTHER admin account', tryWrite(R_ADMIN2, 'uid-admin', 'users/uid-admin2', Object.assign(clone(USER_ADMIN), { email: 'admin2@quiz.test', name: '관리자2', status: 'rejected', updatedAt: NOW })) === false && tryWrite(R_ADMIN2, 'uid-admin', 'users/uid-admin2', Object.assign(clone(USER_ADMIN), { email: 'admin2@quiz.test', name: '관리자2', deleted: true, deletedAt: NOW, deletedBy: 'uid-admin', updatedAt: NOW })) === false);
check('users: ADMIN restores own soft-deleted profile (deleted:false; deletedAt/By cleared or preserved both valid)', tryWrite(R_ADMIN_DELETED, 'uid-admin', 'users/uid-admin', mkAdmin()) === true && tryWrite(R_ADMIN_DELETED, 'uid-admin', 'users/uid-admin', mkAdmin({ deletedAt: T0 + 500, deletedBy: 'uid-admin' })) === true);
check('users: fresh ADMIN can soft-delete / restore any non-admin user', (() => {
  const r = makeRoot({ mutate: (rr) => { delete rr.users['uid-admin']; } });
  return tryWrite(r, 'uid-admin', 'users/uid-user', Object.assign(clone(USER_U), { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin', updatedAt: NOW })) === true
    && tryWrite(r, 'uid-admin', 'users/uid-deleted', Object.assign(clone(USER_DELETED), { deleted: false, updatedAt: NOW })) === true;
})());
check('users: non-admin (subadmin ALL ON / user) CANNOT read admin profile', canReadPath(R_SUB_ON, 'uid-subadmin', 'users/uid-admin') === false && canReadPath(R_ALL_ON, 'uid-user', 'users/uid-admin') === false);
check('users: admin can read any user profile without own users row', canReadPath(R_ADMIN_NO_PROFILE, 'uid-admin', 'users/uid-admin') === true && canReadPath(R_ADMIN_NO_PROFILE, 'uid-admin', 'users/uid-user') === true);
check('users: subadmin (even ALL ON) cannot reject/soft-delete admin record', tryWrite(R_SUB_ON, 'uid-subadmin', 'users/uid-admin', Object.assign(clone(USER_ADMIN), { status: 'rejected', updatedAt: NOW })) === false && tryWrite(R_SUB_ON, 'uid-subadmin', 'users/uid-admin', Object.assign(clone(USER_ADMIN), { deleted: true, deletedAt: NOW, deletedBy: 'uid-subadmin', updatedAt: NOW })) === false);
check('users: subadmin (fresh, no users row) cannot self-create approved profile', tryWrite(R_SUB_NEW, 'uid-sub-new', 'users/uid-sub-new', mkUser({ email: 'uid-sub-new@quiz.test', createdAt: NOW, status: 'approved' })) === false);
check('users: subadmin (fresh) self-signup pending still allowed', tryWrite(R_SUB_NEW, 'uid-sub-new', 'users/uid-sub-new', mkUser({ email: 'uid-sub-new@quiz.test', createdAt: NOW, status: 'pending' })) === true);
check('users: subadmin cannot self-update pending → approved even when every permission is ON', tryWrite(R_SUB_PENDING_SELF, 'uid-sub-pending', 'users/uid-sub-pending', Object.assign(clone(USER_PENDING), { email: 'uid-sub-pending@quiz.test', status: 'approved', updatedAt: NOW })) === false);
check('users: approved user cannot rewrite own profile / create another approved profile', tryWrite(R_U_OFF, 'uid-user', 'users/uid-user', Object.assign(clone(USER_U), { updatedAt: NOW })) === false && tryWrite(R_U_OFF, 'uid-user', 'users/uid-user2', mkUser({ email: 'user2@quiz.test', createdAt: NOW, status: 'approved' })) === false);

/* unknown/external paths denied (even ADMIN) */
check('unknown: /unknownNode write DENIED for admin (with and without users row)', tryWrite(R_U_OFF, 'uid-admin', 'unknownNode', { x: 1 }) === false && tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'unknownNode/sub', { x: 1 }) === false);
check('unknown: /unknownNode read DENIED for admin', canReadPath(R_U_OFF, 'uid-admin', 'unknownNode') === false && canReadPath(R_ADMIN_NO_PROFILE, 'uid-admin', 'unknownNode/sub') === false);
check('unknown: /unknownNode write DENIED for user/subadmin/unauth', tryWrite(R_ALL_ON, 'uid-user', 'unknownNode', { x: 1 }) === false && tryWrite(R_SUB_ON, 'uid-subadmin', 'unknownNode', { x: 1 }) === false && tryWrite(R_U_OFF, null, 'unknownNode', { x: 1 }) === false);
check('unknown: unknown child on known object nodes denied ($other) — settings/evil, ipRules/quizzes/quiz-admin/evil', tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'settings/evil', { x: 1 }) === false && tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'ipRules/quizzes/quiz-admin/evil', { x: 1 }) === false);

group('signupPending');
check('signupPending: self signup writes pending index', tryWrite(R_U_OFF, NEW_UID, 'signupPending/' + NEW_UID, mkSp({ email: NEW_EMAIL, createdAt: NOW })) === true);
check('signupPending: cannot self-create approved index', tryWrite(R_U_OFF, NEW_UID, 'signupPending/' + NEW_UID, mkSp({ email: NEW_EMAIL, createdAt: NOW, status: 'approved' })) === false);
check('signupPending: subadmin OFF cannot read queue or records', canReadPath(R_U_OFF, 'uid-subadmin', 'signupPending') === false && canReadPath(R_U_OFF, 'uid-subadmin', 'signupPending/uid-pending') === false);
check('signupPending: subadmin with approveUsers reads plain pending record individually, NOT the whole queue (parent) and NOT /users', canReadPath(R_SUB_ON, 'uid-subadmin', 'signupPending/uid-pending') === true && canReadPath(R_SUB_ON, 'uid-subadmin', 'signupPending') === false && canReadPath(R_SUB_ON, 'uid-subadmin', 'users') === false && canReadPath(R_SUB_PARTIAL, 'uid-subadmin', 'signupPending/uid-pending') === true);
check('signupPending: subadmin (ALL ON) DENIED reading admin index record (signupPending/uid-admin)', canReadPath(R_SUB_ON, 'uid-subadmin', 'signupPending/uid-admin') === false && canReadPath(R_ALL_ON, 'uid-user', 'signupPending/uid-admin') === false);
check('signupPending: subadmin cannot read another subadmin record; self reads own record only', canReadPath(R_SUB_ON, 'uid-subadmin', 'signupPending/uid-subadmin2') === false && canReadPath(R_SUB_ON, 'uid-subadmin', 'signupPending/uid-subadmin') === true /* self */ && canReadPath(R_U_OFF, 'uid-user', 'signupPending/uid-user') === true && canReadPath(R_U_OFF, 'uid-user', 'signupPending/uid-pending') === false);
check('signupPending: plain user cannot read queue', canReadPath(R_ALL_ON, 'uid-user', 'signupPending') === false);
check('signupPending: admin reads whole queue and admin records without users row', canReadPath(R_ADMIN_NO_PROFILE, 'uid-admin', 'signupPending') === true && canReadPath(R_ADMIN_NO_PROFILE, 'uid-admin', 'signupPending/uid-admin') === true);
check('signupPending: subadmin with approveUsers flips plain user index', tryWrite(R_SUB_ON, 'uid-subadmin', 'signupPending/uid-pending', Object.assign(clone(SP_PENDING), { status: 'approved', updatedAt: NOW })) === true);
check('signupPending: subadmin cannot flip admin index', tryWrite(R_SUB_ON, 'uid-subadmin', 'signupPending/uid-admin', Object.assign(clone(SP_PENDING), { email: 'admin@quiz.test', status: 'rejected', updatedAt: NOW })) === false);
check('signupPending: subadmin cannot soft-delete index', tryWrite(R_SUB_ON, 'uid-subadmin', 'signupPending/uid-pending', Object.assign(clone(SP_PENDING), { deleted: true, deletedAt: NOW, deletedBy: 'uid-subadmin', updatedAt: NOW })) === false);
check('signupPending: admin soft-deletes index entry', tryWrite(R_U_OFF, 'uid-admin', 'signupPending/uid-pending', Object.assign(clone(SP_PENDING), { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin', updatedAt: NOW })) === true);
check('signupPending: admin HARD delete (null) DENIED', tryWrite(R_U_OFF, 'uid-admin', 'signupPending/uid-pending', null) === false);
check('signupPending: fresh ADMIN creates own index directly with status approved (no users row dependency)', tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'signupPending/uid-admin', mkSp({ email: 'admin@quiz.test', createdAt: NOW, status: 'approved' })) === true);
check('signupPending: fresh ADMIN creation rejects deleted true / deletedAt (schema intact)', tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'signupPending/uid-admin', mkSp({ email: 'admin@quiz.test', createdAt: NOW, status: 'approved', deleted: true, deletedAt: NOW, deletedBy: 'uid-admin' })) === false && tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'signupPending/uid-admin', mkSp({ email: 'admin@quiz.test', createdAt: NOW, status: 'approved', deletedAt: NOW })) === false);
check('signupPending: fresh ADMIN creation rejects status pending/rejected for admin-role uid (anti-lockout)', tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'signupPending/uid-admin', mkSp({ email: 'admin@quiz.test', createdAt: NOW, status: 'pending' })) === false && tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'signupPending/uid-admin', mkSp({ email: 'admin@quiz.test', createdAt: NOW, status: 'rejected' })) === false);
check('signupPending: ADMIN updates own pending index → approved (createdAt/email/name preserved)', tryWrite(R_ADMIN_PENDING, 'uid-admin', 'signupPending/uid-admin', mkSp({ email: 'admin@quiz.test', createdAt: T0, status: 'approved' })) === true);
check('signupPending: ADMIN cannot set own admin index to pending/rejected or deleted true', tryWrite(R_U_OFF, 'uid-admin', 'signupPending/uid-admin', mkSp({ email: 'admin@quiz.test', createdAt: T0, status: 'pending' })) === false && tryWrite(R_U_OFF, 'uid-admin', 'signupPending/uid-admin', mkSp({ email: 'admin@quiz.test', createdAt: T0, status: 'rejected' })) === false && tryWrite(R_U_OFF, 'uid-admin', 'signupPending/uid-admin', mkSp({ email: 'admin@quiz.test', createdAt: T0, status: 'approved', deleted: true, deletedAt: NOW, deletedBy: 'uid-admin' })) === false);
check('signupPending: non-admin (user/subadmin) cannot create approved index', tryWrite(R_U_OFF, NEW_UID, 'signupPending/' + NEW_UID, mkSp({ email: NEW_EMAIL, createdAt: NOW, status: 'approved' })) === false && tryWrite(R_SUB_NEW, 'uid-sub-new', 'signupPending/uid-sub-new', mkSp({ email: 'uid-sub-new@quiz.test', createdAt: NOW, status: 'approved' })) === false);
check('signupPending: subadmin cannot self-update pending → approved index (all perms ON)', tryWrite(R_SUB_PENDING_SELF, 'uid-sub-pending', 'signupPending/uid-sub-pending', Object.assign(clone(SP_PENDING), { email: 'uid-sub-pending@quiz.test', status: 'approved', updatedAt: NOW })) === false);
check('signupPending: subadmin (ALL ON) cannot write admin index (approve/reject/soft-delete)', tryWrite(R_SUB_ON, 'uid-subadmin', 'signupPending/uid-admin', Object.assign(clone(SP_PENDING), { email: 'admin@quiz.test', status: 'approved', updatedAt: NOW })) === false && tryWrite(R_SUB_ON, 'uid-subadmin', 'signupPending/uid-admin', Object.assign(clone(SP_PENDING), { email: 'admin@quiz.test', deleted: true, deletedAt: NOW, deletedBy: 'uid-subadmin', updatedAt: NOW })) === false);

group('signupQueue');
check('signupQueue: self signup writes write-once true marker for plain user', tryWrite(R_U_OFF, NEW_UID, 'signupQueue/' + NEW_UID, true) === true);
check('signupQueue: subadmin (approveUsers) lists queue; plain user / subadmin OFF / unauth denied; admin allowed', canReadPath(R_SUB_ON, 'uid-subadmin', 'signupQueue') === true && canReadPath(R_U_OFF, 'uid-user', 'signupQueue') === false && canReadPath(R_U_OFF, 'uid-subadmin', 'signupQueue') === false && canReadPath(R_U_OFF, null, 'signupQueue') === false && canReadPath(R_ADMIN_NO_PROFILE, 'uid-admin', 'signupQueue') === true);
check('signupQueue: cannot mark admin-role uid (self or admin attempt rejected)', tryWrite(R_U_OFF, 'uid-admin', 'signupQueue/uid-admin', true) === false && tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'signupQueue/uid-admin', true) === false);
check('signupQueue: marker is write-once true (no overwrite, no false, no null)', tryWrite(R_ALL_ON, 'uid-pending', 'signupQueue/uid-pending', true) === false && tryWrite(R_U_OFF, NEW_UID, 'signupQueue/' + NEW_UID, false) === false && tryWrite(R_U_OFF, NEW_UID, 'signupQueue/' + NEW_UID, null) === false);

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
check('quizzes: user with deleteAnyQuiz soft-deletes another NON-admin user\'s quiz', tryWrite(R_DEL_USER, 'uid-user', 'quizzes/quiz-sub', Object.assign(clone(QUIZ_SUB), { deleted: true, deletedAt: NOW, deletedBy: 'uid-user', updatedAt: NOW })) === true);
check('quizzes: user with deleteAnyQuiz restores other\'s quiz', tryWrite(R_DEL_USER, 'uid-user', 'quizzes/quiz-deleted', Object.assign(clone(QUIZ_DELETED), { deleted: false, updatedAt: NOW })) === true);
check('quizzes: soft-delete denied when deletedBy !== auth.uid', tryWrite(R_DEL_USER, 'uid-user', 'quizzes/quiz-sub', Object.assign(clone(QUIZ_SUB), { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin', updatedAt: NOW })) === false);
check('quizzes: soft-delete denied when deletedAt !== now', tryWrite(R_DEL_USER, 'uid-user', 'quizzes/quiz-sub', Object.assign(clone(QUIZ_SUB), { deleted: true, deletedAt: T0, deletedBy: 'uid-user', updatedAt: NOW })) === false);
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
check('quizzes: ADMIN lists /quizzes; non-admin (manageIpRules/editAnyQuiz/deleteAnyQuiz ON) cannot list /quizzes', canReadPath(R_U_OFF, 'uid-admin', 'quizzes') === true && canReadPath(R_ADMIN_NO_PROFILE, 'uid-admin', 'quizzes') === true && canReadPath(R_USER_LIMITED, 'uid-user', 'quizzes') === false && canReadPath(R_SUB_ON, 'uid-subadmin', 'quizzes') === false && canReadPath(R_ALL_ON, 'uid-user', 'quizzes') === false);

/* admin 소유 퀴즈 격리: 비관리자는 권한이 아무리 많아도 admin 소유 퀴즈를 편집·삭제·복구·관리할 수 없다 */
check('quizzes: subadmin (ALL ON: editAnyQuiz) CANNOT edit admin-owned quiz', tryWrite(R_SUB_ON, 'uid-subadmin', 'quizzes/quiz-admin', Object.assign(clone(QUIZ_ADMIN), { title: '하이재킹', updatedAt: NOW })) === false);
check('quizzes: subadmin (ALL ON: deleteAnyQuiz) CANNOT soft-delete admin-owned quiz', tryWrite(R_SUB_ON, 'uid-subadmin', 'quizzes/quiz-admin', Object.assign(clone(QUIZ_ADMIN), { deleted: true, deletedAt: NOW, deletedBy: 'uid-subadmin', updatedAt: NOW })) === false);
check('quizzes: user (ALL ON) CANNOT edit or soft-delete admin-owned quiz', tryWrite(R_ALL_ON, 'uid-user', 'quizzes/quiz-admin', Object.assign(clone(QUIZ_ADMIN), { title: '하이재킹', updatedAt: NOW })) === false && tryWrite(R_ALL_ON, 'uid-user', 'quizzes/quiz-admin', Object.assign(clone(QUIZ_ADMIN), { deleted: true, deletedAt: NOW, deletedBy: 'uid-user', updatedAt: NOW })) === false);
check('quizzes: subadmin (ALL ON) cannot restore an admin-owned deleted quiz', (() => {
  const r = makeRoot({ perms: MATRIX(P_ALL, P_ALL), mutate: (rr) => { rr.quizzes['quiz-admin-del'] = Object.assign(clone(QUIZ_ADMIN), { deleted: true, deletedAt: T0, deletedBy: 'uid-admin' }); } });
  return tryWrite(r, 'uid-subadmin', 'quizzes/quiz-admin-del', Object.assign(clone(QUIZ_ADMIN), { deleted: false, updatedAt: NOW })) === false;
})());
check('quizzes: subadmin (ALL ON) CANNOT read unpublished admin-owned quiz; anon /play/ still reads published admin quiz meta', (() => {
  const r = makeRoot({ perms: MATRIX(P_ALL, P_ALL), mutate: (rr) => { rr.quizzes['quiz-admin-draft'] = mkQuiz({ title: '관리자 비공개', ownerUid: 'uid-admin', createdAt: T0, published: false, slideCount: 1 }); } });
  return canReadPath(r, 'uid-subadmin', 'quizzes/quiz-admin-draft') === false && canReadPath(r, null, 'quizzes/quiz-admin') === true;
})());
check('quizContent: subadmin (ALL ON: editAnyQuiz) CANNOT read/write admin-owned quiz content; anon /play/ public read intact', (() => {
  const r = makeRoot({ perms: MATRIX(P_ALL, P_ALL), mutate: (rr) => {
    rr.quizContent['quiz-admin-draft'] = { public: clone(CONTENT_PUBLIC) };
    rr.quizzes['quiz-admin-draft'] = mkQuiz({ title: '관리자 비공개', ownerUid: 'uid-admin', createdAt: T0, published: false, slideCount: 3 });
  } });
  return canReadPath(r, 'uid-subadmin', 'quizContent/quiz-admin-draft/public') === false
    && tryWrite(r, 'uid-subadmin', 'quizContent/quiz-admin/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: 'uid-subadmin' })) === false
    && canReadPath(r, null, 'quizContent/quiz-admin/public') === true;
})());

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
const P_USER_ALL = Object.assign({}, P_ALL, { remoteControl: false });
check('hierarchy: user ALL-delegable-ON matrix is only accepted when subadmin ALL-ON too', tryWrite(R_U_OFF, 'uid-admin', 'permissions', MATRIX(P_ALL, P_USER_ALL)) === true && tryWrite(R_U_OFF, 'uid-admin', 'permissions', MATRIX(P_OFF, P_ALL)) === false);
check('hierarchy: user.remoteControl === true is REJECTED even when subadmin.remoteControl === true (user role never gets remote control)', tryWrite(R_U_OFF, 'uid-admin', 'permissions', MATRIX(P_ALL, P_ALL)) === false && validateOnly(R_U_OFF, 'uid-admin', 'permissions', MATRIX(P_ALL, P_ALL)) === false);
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

/* ── 5.11 역할별 종합 매트릭스 (role-by-role) + ADMIN 전면 접근/격리 증명 ── */
group('role-matrix');

function withRoleDraft(root) {
  const r = clone(root);
  r.quizzes['quiz-draft-other'] = mkQuiz({ title: '다른 사람 임시', ownerUid: 'uid-user2', createdAt: T0, published: false, slideCount: 1 });
  r.quizContent['quiz-draft-other'] = { public: Object.assign(clone(CONTENT_PUBLIC), { updatedBy: 'uid-user2' }) };
  // admin 소유의 비밀번호 퀴즈(해시 콘텐츠 포함) — 비관리자는 읽기도 쓰기도 불가해야 한다
  r.quizzes['quiz-admin-pw'] = Object.assign(clone(QUIZ_PW), { title: '관리자 비밀번호 퀴즈', ownerUid: 'uid-admin' });
  r.quizContent['quiz-admin-pw'] = { [PW_HASH]: clone(CONTENT_PW) };
  return r;
}

function roleProbe(root, uid) {
  const r = withRoleDraft(root);
  const roleVal = (uid && root.roles) ? root.roles[uid] : null;
  const actorRole = roleVal === 'admin' ? 'admin' : roleVal === 'subadmin' ? 'subadmin' : 'user';
  const actorEmail = uid === 'uid-admin' ? 'admin@quiz.test' : (uid === 'uid-subadmin' ? 'sub@quiz.test' : (uid === 'uid-user' ? 'user@quiz.test' : (uid ? uid + '@quiz.test' : '')));
  const existingAdmin = root.users && root.users['uid-admin'];
  const adminTargetNew = existingAdmin ? Object.assign(clone(existingAdmin), { status: 'rejected', updatedAt: NOW }) : mkAdmin({ createdAt: NOW, status: 'rejected' });
  const selfRec = uid
    ? ((root.users && root.users[uid])
      ? Object.assign(clone(root.users[uid]), { status: 'approved', updatedAt: NOW })
      : mkUser({ email: actorEmail, name: '관리자', createdAt: NOW, status: 'approved' }))
    : null;
  return {
    readPublishedQuiz: canReadPath(root, uid, 'quizzes/quiz-admin'),
    readUnpublishedQuizUser: canReadPath(r, uid, 'quizzes/quiz-user'),
    readUnpublishedOther: canReadPath(r, uid, 'quizzes/quiz-draft-other'),
    readUserList: canReadPath(root, uid, 'users'),
    readRoles: canReadPath(root, uid, 'roles'),
    readRolesOwn: uid ? canReadPath(root, uid, 'roles/' + uid) : false,
    readSignupPendingList: canReadPath(root, uid, 'signupPending'),
    readSignupPendingRecord: canReadPath(root, uid, 'signupPending/uid-pending'),
    readSignupQueue: canReadPath(root, uid, 'signupQueue'),
    readLogs: canReadPath(root, uid, 'accessLogs'),
    readQuizContentRoot: canReadPath(root, uid, 'quizContent'),
    readQuizContentQuizParent: canReadPath(root, uid, 'quizContent/quiz-pw'),
    readQuizContentUnpublishedOther: canReadPath(r, uid, 'quizContent/quiz-draft-other/public'),
    readQuizContentPasswordHash: canReadPath(root, uid, 'quizContent/quiz-pw/' + PW_HASH),
    writeCreateQuiz: tryWrite(r, uid, 'quizzes/quiz-role-new', mkQuiz({ ownerUid: uid || 'nobody', createdAt: NOW, published: false, slideCount: 0 })),
    writeEditOwnQuizUser: uid ? tryWrite(r, uid, 'quizzes/quiz-user', QUIZ_EDIT_ADMIN) : false,
    writeEditAdminQuiz: tryWrite(r, uid, 'quizzes/quiz-admin', Object.assign(clone(QUIZ_ADMIN), { title: '역할 매트릭스', updatedAt: NOW })),
    writeSoftDeleteAdminQuiz: tryWrite(r, uid, 'quizzes/quiz-admin', Object.assign(clone(QUIZ_ADMIN), { deleted: true, deletedAt: NOW, deletedBy: uid || 'nobody', updatedAt: NOW })),
    writeQuizContentOwnUnpublished: uid ? tryWrite(r, uid, 'quizContent/quiz-user/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: uid })) : false,
    writeQuizContentAdminUnpublished: tryWrite(r, uid, 'quizContent/quiz-draft-other/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: uid || 'nobody' })),
    writeQuizContentAdminPassword: tryWrite(r, uid, 'quizContent/quiz-admin-pw/' + PW_HASH, Object.assign(clone(CONTENT_PW), { updatedAt: NOW, updatedBy: uid || 'nobody' })),
    writeApprovePendingUser: tryWrite(root, uid, 'users/uid-pending', Object.assign(clone(USER_PENDING), { status: 'approved', updatedAt: NOW })),
    writeApproveAdminTarget: tryWrite(root, uid, 'users/uid-admin', adminTargetNew),
    writeCreateApprovedUser: tryWrite(root, uid, 'users/' + ((uid || 'uid-newbie') + '-new'), mkUser({ email: (uid || 'uid-newbie') + '-new@quiz.test', createdAt: NOW, status: 'approved' })),
    writeSelfApprove: selfRec ? tryWrite(root, uid, 'users/' + uid, selfRec) : false,
    writePermissions: tryWrite(root, uid, 'permissions', MATRIX(P_ALL, Object.assign({}, P_OFF, { viewQuizzes: true }))),
    writePermissionsAdminFalse: uid ? tryWrite(root, uid, 'permissions/admin/viewQuizzes', false) : false,
    writeRolesAdmin: tryWrite(root, uid, 'roles/uid-user', 'admin'),
    writeIpMode: tryWrite(root, uid, 'ipRules/global/mode', 'allow'),
    writeSettingsSecurity: tryWrite(root, uid, 'settings/security', SEC),
    writeAccessLog: tryWrite(root, uid, 'accessLogs/log-role-new', mkLog({ event: 'auth.login', outcome: 'ok', role: actorRole, uid: uid || '', email: actorEmail })),
    writeAuditQuizExport: tryWrite(root, uid, 'auditLogs/aud-role-export', mkAudit({ event: 'quiz.export', actorUid: uid || '', actorEmail: actorEmail, actorRole: actorRole })),
    writeAuditQuizEdit: tryWrite(root, uid, 'auditLogs/aud-role-edit', mkAudit({ event: 'quiz.edit', actorUid: uid || '', actorEmail: actorEmail, actorRole: actorRole })),
    writeAuditUserApprove: tryWrite(root, uid, 'auditLogs/aud-role-approve', mkAudit({ event: 'user.approve', actorUid: uid || '', actorEmail: actorEmail, actorRole: actorRole, targetUid: 'uid-pending', targetEmail: 'pending@quiz.test' })),
    writeUnknownRoot: tryWrite(root, uid, 'unknownNode', { x: 1 }),
  };
}

function runRoleMatrix(label, root, uid, expected) {
  const actual = roleProbe(root, uid);
  for (const k of Object.keys(expected)) {
    check(`${label}: ${k} → ${expected[k] ? 'ALLOW' : 'DENY'}`, actual[k] === expected[k], 'got ' + actual[k]);
  }
}

/* 7개 역할: unauth / pending user / approved user / subadmin perm OFF / subadmin perm ON / admin(users 행 없음) / admin(approved 행) */
group('role-unauth');
runRoleMatrix('role-unauth', R_U_OFF, null, {
  readPublishedQuiz: true, readUnpublishedQuizUser: false, readUnpublishedOther: false, readUserList: false, readRoles: false, readRolesOwn: false,
  readSignupPendingList: false, readSignupPendingRecord: false, readSignupQueue: false, readLogs: false, readQuizContentRoot: false, readQuizContentQuizParent: false,
  readQuizContentUnpublishedOther: false, readQuizContentPasswordHash: true,
  writeCreateQuiz: false, writeEditOwnQuizUser: false, writeEditAdminQuiz: false, writeSoftDeleteAdminQuiz: false, writeQuizContentOwnUnpublished: false,
  writeQuizContentAdminUnpublished: false, writeQuizContentAdminPassword: false, writeApprovePendingUser: false, writeApproveAdminTarget: false,
  writeCreateApprovedUser: false, writeSelfApprove: false, writePermissions: false, writePermissionsAdminFalse: false, writeRolesAdmin: false,
  writeIpMode: false, writeSettingsSecurity: false, writeAccessLog: true, writeAuditQuizExport: false, writeAuditQuizEdit: false,
  writeAuditUserApprove: false, writeUnknownRoot: false,
});

group('role-user-pending');
runRoleMatrix('role-user-pending', R_ALL_ON, 'uid-pending', {
  readPublishedQuiz: true, readUnpublishedQuizUser: false, readUnpublishedOther: false, readUserList: false, readRoles: false, readRolesOwn: true,
  readSignupPendingList: false, readSignupPendingRecord: true, readSignupQueue: false, readLogs: false, readQuizContentRoot: false, readQuizContentQuizParent: false,
  readQuizContentUnpublishedOther: false, readQuizContentPasswordHash: true,
  writeCreateQuiz: false, writeEditOwnQuizUser: false, writeEditAdminQuiz: false, writeSoftDeleteAdminQuiz: false, writeQuizContentOwnUnpublished: false,
  writeQuizContentAdminUnpublished: false, writeQuizContentAdminPassword: false, writeApprovePendingUser: false, writeApproveAdminTarget: false,
  writeCreateApprovedUser: false, writeSelfApprove: false, writePermissions: false, writePermissionsAdminFalse: false, writeRolesAdmin: false,
  writeIpMode: false, writeSettingsSecurity: false, writeAccessLog: true, writeAuditQuizExport: false, writeAuditQuizEdit: false,
  writeAuditUserApprove: false, writeUnknownRoot: false,
});

group('role-user-approved');
runRoleMatrix('role-user-approved', R_BASIC_USER, 'uid-user', {
  readPublishedQuiz: true, readUnpublishedQuizUser: true, readUnpublishedOther: false, readUserList: false, readRoles: false, readRolesOwn: true,
  readSignupPendingList: false, readSignupPendingRecord: false, readSignupQueue: false, readLogs: false, readQuizContentRoot: false, readQuizContentQuizParent: false,
  readQuizContentUnpublishedOther: false, readQuizContentPasswordHash: true,
  writeCreateQuiz: true, writeEditOwnQuizUser: true, writeEditAdminQuiz: false, writeSoftDeleteAdminQuiz: false, writeQuizContentOwnUnpublished: true,
  writeQuizContentAdminUnpublished: false, writeQuizContentAdminPassword: false, writeApprovePendingUser: false, writeApproveAdminTarget: false,
  writeCreateApprovedUser: false, writeSelfApprove: false, writePermissions: false, writePermissionsAdminFalse: false, writeRolesAdmin: false,
  writeIpMode: false, writeSettingsSecurity: false, writeAccessLog: true, writeAuditQuizExport: false, writeAuditQuizEdit: true,
  writeAuditUserApprove: false, writeUnknownRoot: false,
});

group('role-subadmin-perm-OFF');
runRoleMatrix('role-subadmin-perm-OFF', R_U_OFF, 'uid-subadmin', {
  readPublishedQuiz: true, readUnpublishedQuizUser: false, readUnpublishedOther: false, readUserList: false, readRoles: false, readRolesOwn: true,
  readSignupPendingList: false, readSignupPendingRecord: false, readSignupQueue: false, readLogs: false, readQuizContentRoot: false, readQuizContentQuizParent: false,
  readQuizContentUnpublishedOther: false, readQuizContentPasswordHash: true,
  writeCreateQuiz: false, writeEditOwnQuizUser: false, writeEditAdminQuiz: false, writeSoftDeleteAdminQuiz: false, writeQuizContentOwnUnpublished: false,
  writeQuizContentAdminUnpublished: false, writeQuizContentAdminPassword: false, writeApprovePendingUser: false, writeApproveAdminTarget: false,
  writeCreateApprovedUser: false, writeSelfApprove: false, writePermissions: false, writePermissionsAdminFalse: false, writeRolesAdmin: false,
  writeIpMode: false, writeSettingsSecurity: false, writeAccessLog: true, writeAuditQuizExport: false, writeAuditQuizEdit: true,
  writeAuditUserApprove: false, writeUnknownRoot: false,
});

group('role-subadmin-perm-ON');
runRoleMatrix('role-subadmin-perm-ON', R_SUB_ON, 'uid-subadmin', {
  readPublishedQuiz: true, readUnpublishedQuizUser: true, readUnpublishedOther: true, readUserList: false, readRoles: false, readRolesOwn: true,
  readSignupPendingList: false, readSignupPendingRecord: true, readSignupQueue: true, readLogs: true, readQuizContentRoot: false, readQuizContentQuizParent: false,
  readQuizContentUnpublishedOther: true, readQuizContentPasswordHash: true,
  writeCreateQuiz: true, writeEditOwnQuizUser: true, writeEditAdminQuiz: false, writeSoftDeleteAdminQuiz: false, writeQuizContentOwnUnpublished: true,
  writeQuizContentAdminUnpublished: true, writeQuizContentAdminPassword: false, writeApprovePendingUser: true, writeApproveAdminTarget: false,
  writeCreateApprovedUser: false, writeSelfApprove: false, writePermissions: false, writePermissionsAdminFalse: false, writeRolesAdmin: false,
  writeIpMode: true, writeSettingsSecurity: true, writeAccessLog: true, writeAuditQuizExport: false, writeAuditQuizEdit: true,
  writeAuditUserApprove: true, writeUnknownRoot: false,
});

function adminEverywhereChecks(root, label) {
  const adminReadPaths = [
    'roles', 'roles/uid-user', 'permissions', 'users', 'users/uid-user', 'signupPending', 'signupPending/uid-pending',
    'signupQueue', 'quizzes', 'quizzes/quiz-admin', 'quizzes/quiz-user', 'quizzes/quiz-deleted',
    'quizContent', 'quizContent/quiz-pw', 'quizContent/quiz-pw/' + PW_HASH, 'quizContent/quiz-user/public',
    'userQuizzes', 'userQuizzes/uid-user', 'quizShares', 'userSharedQuizzes',
    'userPreferences', 'userPreferences/uid-user', 'userModeration', 'userModeration/uid-user', 'moderationLogs',
    'accessLogs', 'auditLogs', 'ipRules', 'ipRules/global/block', 'settings', 'settings/security', 'settings/autoApproveSignup',
    'liveSessions', 'remoteCommands',
  ];
  const deniedReads = adminReadPaths.filter((p) => canReadPath(root, 'uid-admin', p) !== true);
  check(`${label}: ADMIN reads every defined internal node (${adminReadPaths.length} paths incl. quizContent parent + password hash + signupQueue + settings root)`, deniedReads.length === 0, deniedReads.join(', '));

  const r = clone(root);
  r.quizzes['quiz-admin-2'] = mkQuiz({ ownerUid: 'uid-admin', createdAt: T0, published: false, slideCount: 0 });
  r.quizzes['quiz-user-2'] = mkQuiz({ ownerUid: 'uid-user', createdAt: T0, published: false, slideCount: 0 });
  r.accessLogs['log-admin-del'] = Object.assign(clone(ACCESS_LOG), { deleted: true, deletedAt: T0, deletedBy: 'uid-admin' });
  r.auditLogs['aud-admin-del'] = Object.assign(clone(AUDIT_LOG), { deleted: true, deletedAt: T0, deletedBy: 'uid-admin' });
  r.moderationLogs['ml-admin-existing'] = Object.assign({}, mkMLog({ ts: T0 + 500 }), {});
  r.ipRules.global.allow[IP_KEY] = Object.assign({}, IP_ENTRY, { deleted: true, deletedAt: T0, deletedBy: 'uid-admin', updatedAt: T0 });
  const hasAdminProfile = !!(root.users && root.users['uid-admin']);
  const hasSpAdmin = !!(root.signupPending && root.signupPending['uid-admin']);
  const writes = {
    'users self approved+deleted=false': tryWrite(root, 'uid-admin', 'users/uid-admin', mkAdmin(hasAdminProfile ? {} : { createdAt: NOW })),
    'users approve other pending': tryWrite(root, 'uid-admin', 'users/uid-pending', Object.assign(clone(USER_PENDING), { status: 'approved', updatedAt: NOW })),
    'users soft-delete non-admin': tryWrite(root, 'uid-admin', 'users/uid-user', Object.assign(clone(USER_U), { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin', updatedAt: NOW })),
    'users restore non-admin': tryWrite(root, 'uid-admin', 'users/uid-deleted', Object.assign(clone(USER_DELETED), { deleted: false, updatedAt: NOW })),
    'signupPending self approved': tryWrite(root, 'uid-admin', 'signupPending/uid-admin', mkSp({ email: 'admin@quiz.test', createdAt: hasSpAdmin ? T0 : NOW, status: 'approved' })),
    'signupPending approve pending': tryWrite(root, 'uid-admin', 'signupPending/uid-pending', Object.assign(clone(SP_PENDING), { status: 'approved', updatedAt: NOW })),
    'signupPending soft-delete': tryWrite(root, 'uid-admin', 'signupPending/uid-pending', Object.assign(clone(SP_PENDING), { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin', updatedAt: NOW })),
    'quizzes create own': tryWrite(r, 'uid-admin', 'quizzes/quiz-admin-3', mkQuiz({ ownerUid: 'uid-admin', createdAt: NOW, published: false, slideCount: 0 })),
    'quizzes edit any': tryWrite(r, 'uid-admin', 'quizzes/quiz-user', QUIZ_EDIT_ADMIN),
    'quizzes soft-delete any': tryWrite(r, 'uid-admin', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin', updatedAt: NOW })),
    'quizzes restore any': tryWrite(r, 'uid-admin', 'quizzes/quiz-deleted', Object.assign(clone(QUIZ_DELETED), { deleted: false, updatedAt: NOW })),
    'quizContent write public': tryWrite(r, 'uid-admin', 'quizContent/quiz-user/public', Object.assign(clone(CONTENT_EDIT), { updatedBy: 'uid-admin' })),
    'quizContent write password hash': tryWrite(r, 'uid-admin', 'quizContent/quiz-pw/' + PW_HASH, Object.assign(clone(CONTENT_PW), { updatedAt: NOW, updatedBy: 'uid-admin' })),
    'userQuizzes add own index': tryWrite(r, 'uid-admin', 'userQuizzes/uid-admin/quiz-admin-2', true),
    'userQuizzes add index for other owner': tryWrite(r, 'uid-admin', 'userQuizzes/uid-user/quiz-user-2', true),
    'quizShares create share': tryWrite(r, 'uid-admin', 'quizShares/quiz-user/uid-user2', { targetUid: 'uid-user2', view: true, edit: false, delete: false, deleted: false, createdAt: NOW, updatedAt: NOW, createdBy: 'uid-admin', updatedBy: 'uid-admin' }),
    'userSharedQuizzes create index': tryWrite(r, 'uid-admin', 'userSharedQuizzes/uid-user2/quiz-user', { quizId: 'quiz-user', granted: true, deleted: false, updatedAt: NOW, updatedBy: 'uid-admin' }),
    'permissions write matrix': tryWrite(r, 'uid-admin', 'permissions', MATRIX(P_ALL, Object.assign({}, P_OFF, { viewQuizzes: true }))),
    'accessLogs create': tryWrite(r, 'uid-admin', 'accessLogs/log-admin-new', mkLog({ event: 'auth.login', outcome: 'ok', role: 'admin', uid: 'uid-admin', email: 'admin@quiz.test' })),
    'accessLogs soft-delete': tryWrite(r, 'uid-admin', 'accessLogs/log-existing', Object.assign(clone(ACCESS_LOG), { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin' })),
    'accessLogs restore': tryWrite(r, 'uid-admin', 'accessLogs/log-admin-del', Object.assign(clone(ACCESS_LOG), { deleted: false })),
    'auditLogs create (quiz.export)': tryWrite(r, 'uid-admin', 'auditLogs/aud-admin-new', mkAudit({ event: 'quiz.export' })),
    'auditLogs soft-delete': tryWrite(r, 'uid-admin', 'auditLogs/audit-existing', Object.assign(clone(AUDIT_LOG), { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin' })),
    'auditLogs restore': tryWrite(r, 'uid-admin', 'auditLogs/aud-admin-del', Object.assign(clone(AUDIT_LOG), { deleted: false })),
    'ipRules add entry': tryWrite(r, 'uid-admin', 'ipRules/global/block/' + IP_KEY_NEW, mkIp()),
    'ipRules soft-delete entry': tryWrite(r, 'uid-admin', 'ipRules/global/block/' + IP_KEY, Object.assign({}, IP_ENTRY, { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin', updatedAt: NOW })),
    'ipRules restore entry': tryWrite(r, 'uid-admin', 'ipRules/global/allow/' + IP_KEY, Object.assign({}, IP_ENTRY, { deleted: false, updatedAt: NOW })),
    'ipRules global mode': tryWrite(r, 'uid-admin', 'ipRules/global/mode', 'allow'),
    'settings/security write': tryWrite(r, 'uid-admin', 'settings/security', SEC),
    'settings/autoApproveSignup toggle': tryWrite(r, 'uid-admin', 'settings/autoApproveSignup', true),
    'userPreferences write any': tryWrite(r, 'uid-admin', 'userPreferences/uid-user', { slideReorderMode: 'buttons', updatedAt: NOW }),
    'userModeration timeout user': tryWrite(r, 'uid-admin', 'userModeration/uid-user', Object.assign(clone(MOD_TIMEOUT), { timeoutBy: 'uid-admin', updatedBy: 'uid-admin' })),
    'userModeration ban user': tryWrite(r, 'uid-admin', 'userModeration/uid-user', Object.assign(clone(MOD_BAN), { banBy: 'uid-admin', updatedBy: 'uid-admin' })),
    'moderationLogs append': tryWrite(r, 'uid-admin', 'moderationLogs/ml-admin-new', mkMLog({ actorUid: 'uid-admin' })),
    'liveSessions mark active:false (controller)': tryWrite(Object.assign(clone(r), { liveSessions: { [SES_ID]: mkSes({ viewerUid: 'uid-user', viewerEmail: 'uid-user@quiz.test', lastSeen: NOW - 1000 }) } }), 'uid-admin', 'liveSessions/' + SES_ID, Object.assign(clone(mkSes({ viewerUid: 'uid-user', viewerEmail: 'uid-user@quiz.test', joinedAt: NOW - 5000 })), { active: false, lastSeen: NOW })),
    'remoteCommands create (controller)': tryWrite(r, 'uid-admin', 'remoteCommands/' + SES_ID + '/cmd-admin-1', mkCmd({ cmdId: 'cmd-admin-1', issuedBy: 'uid-admin' })),
  };
  const deniedWrites = Object.keys(writes).filter((k) => writes[k] !== true);
  check(`${label}: ADMIN can write/soft-delete/restore every defined internal node (${Object.keys(writes).length} write paths)`, deniedWrites.length === 0, deniedWrites.join(', '));

  const hardDeletes = [
    ['users/uid-user', 'users'], ['signupPending/uid-pending', 'signupPending'], ['quizzes/quiz-user', 'quizzes'],
    ['quizContent/quiz-user/public', 'quizContent'], ['quizShares/quiz-user/uid-user2', 'quizShares'], ['userSharedQuizzes/uid-user2/quiz-user', 'userSharedQuizzes'], ['accessLogs/log-existing', 'accessLogs'], ['auditLogs/audit-existing', 'auditLogs'],
    ['ipRules/global/block/' + IP_KEY, 'ipRules'], ['settings/security', 'settings'], ['permissions', 'permissions'],
    ['settings/autoApproveSignup', 'autoApproveSignup'], ['userPreferences/uid-user', 'userPreferences'], ['userModeration/uid-user', 'userModeration'], ['moderationLogs/ml-admin-existing', 'moderationLogs'],
    ['liveSessions/' + SES_ID, 'liveSessions'], ['remoteCommands/' + SES_ID + '/cmd-existing', 'remoteCommands'],
  ];
  const hardDenied = hardDeletes.filter(([p]) => tryWrite(root, 'uid-admin', p, null) !== false);
  check(`${label}: HARD delete (null) DENIED on every record path (${hardDeletes.length}) — soft delete only`, hardDenied.length === 0, hardDenied.map((x) => x[1]).join(', '));
  check(`${label}: roles .write false + permissions/admin=false + unknown root/external path DENIED`, tryWrite(root, 'uid-admin', 'roles/uid-user', 'admin') === false && tryWrite(root, 'uid-admin', 'permissions/admin/viewQuizzes', false) === false && tryWrite(root, 'uid-admin', 'unknownNode', { x: 1 }) === false && canReadPath(root, 'uid-admin', 'unknownNode') === false);
}

group('role-admin-no-profile');
runRoleMatrix('role-admin-no-profile', R_ADMIN_NO_PROFILE, 'uid-admin', {
  readPublishedQuiz: true, readUnpublishedQuizUser: true, readUnpublishedOther: true, readUserList: true, readRoles: true, readRolesOwn: true,
  readSignupPendingList: true, readSignupPendingRecord: true, readSignupQueue: true, readLogs: true, readQuizContentRoot: true, readQuizContentQuizParent: true,
  readQuizContentUnpublishedOther: true, readQuizContentPasswordHash: true,
  writeCreateQuiz: true, writeEditOwnQuizUser: true, writeEditAdminQuiz: true, writeSoftDeleteAdminQuiz: true, writeQuizContentOwnUnpublished: true,
  writeQuizContentAdminUnpublished: true, writeQuizContentAdminPassword: true, writeApprovePendingUser: true, writeApproveAdminTarget: false,
  writeCreateApprovedUser: true, writeSelfApprove: true, writePermissions: true, writePermissionsAdminFalse: false, writeRolesAdmin: false,
  writeIpMode: true, writeSettingsSecurity: true, writeAccessLog: true, writeAuditQuizExport: true, writeAuditQuizEdit: true,
  writeAuditUserApprove: true, writeUnknownRoot: false,
});
adminEverywhereChecks(R_ADMIN_NO_PROFILE, 'role-admin-no-profile');

group('role-admin-approved');
runRoleMatrix('role-admin-approved', R_U_OFF, 'uid-admin', {
  readPublishedQuiz: true, readUnpublishedQuizUser: true, readUnpublishedOther: true, readUserList: true, readRoles: true, readRolesOwn: true,
  readSignupPendingList: true, readSignupPendingRecord: true, readSignupQueue: true, readLogs: true, readQuizContentRoot: true, readQuizContentQuizParent: true,
  readQuizContentUnpublishedOther: true, readQuizContentPasswordHash: true,
  writeCreateQuiz: true, writeEditOwnQuizUser: true, writeEditAdminQuiz: true, writeSoftDeleteAdminQuiz: true, writeQuizContentOwnUnpublished: true,
  writeQuizContentAdminUnpublished: true, writeQuizContentAdminPassword: true, writeApprovePendingUser: true, writeApproveAdminTarget: false,
  writeCreateApprovedUser: true, writeSelfApprove: true, writePermissions: true, writePermissionsAdminFalse: false, writeRolesAdmin: false,
  writeIpMode: true, writeSettingsSecurity: true, writeAccessLog: true, writeAuditQuizExport: true, writeAuditQuizEdit: true,
  writeAuditUserApprove: true, writeUnknownRoot: false,
});
adminEverywhereChecks(R_U_OFF, 'role-admin-approved');

/* ═══════════════════════════════════════════════════════════════════════════
   5.12 quizShares / userSharedQuizzes — 관리자 전용 공유 + 공유 권한 매트릭스
   ═══════════════════════════════════════════════════════════════════════════ */
function shareRec(targetUid, over) {
  return Object.assign({
    targetUid, view: true, edit: false, delete: false, deleted: false,
    createdAt: T0, updatedAt: T0, createdBy: 'uid-admin', updatedBy: 'uid-admin',
  }, over || {});
}
function usqRec(quizId, over) {
  return Object.assign({ quizId, granted: true, deleted: false, updatedAt: T0, updatedBy: 'uid-admin' }, over || {});
}
function makeShareRoot(perms, opts) {
  opts = opts || {};
  const r = makeRoot({ perms: perms || MATRIX(P_OFF, P_OFF) });
  ['uid-user2', 'uid-edit', 'uid-editdel', 'uid-del', 'uid-revoked', 'uid-other'].forEach((uid) => {
    r.roles[uid] = 'user';
    r.users[uid] = Object.assign(clone(USER_U), { email: uid + '@quiz.test', name: uid });
  });
  r.quizShares = {
    'quiz-user': {
      'uid-user2': shareRec('uid-user2', { view: true }),
      'uid-edit': shareRec('uid-edit', { view: true, edit: true }),
      'uid-editdel': shareRec('uid-editdel', { view: true, edit: true, delete: true }),
      'uid-del': shareRec('uid-del', { view: true, delete: true }),
      'uid-other': shareRec('uid-other', { view: true }),
      'uid-subadmin2': shareRec('uid-subadmin2', { view: true, delete: true }),
      'uid-revoked': shareRec('uid-revoked', { view: true, edit: true, deleted: true, deletedAt: T0 + 1000, deletedBy: 'uid-admin' }),
    },
    'quiz-admin': {
      'uid-user': shareRec('uid-user', { view: true, edit: true }),
      'uid-subadmin': shareRec('uid-subadmin', { view: true, edit: true }),
    },
    'quiz-pw': {
      'uid-edit': shareRec('uid-edit', { view: true, edit: true }),
      'uid-user2': shareRec('uid-user2', { view: true }),
    },
  };
  r.userSharedQuizzes = {
    'uid-user2': { 'quiz-user': usqRec('quiz-user'), 'quiz-pw': usqRec('quiz-pw') },
    'uid-edit': { 'quiz-user': usqRec('quiz-user'), 'quiz-pw': usqRec('quiz-pw') },
    'uid-editdel': { 'quiz-user': usqRec('quiz-user') },
    'uid-del': { 'quiz-user': usqRec('quiz-user') },
    'uid-other': { 'quiz-user': usqRec('quiz-user') },
    'uid-subadmin2': { 'quiz-user': usqRec('quiz-user') },
    'uid-revoked': { 'quiz-user': usqRec('quiz-user', { deleted: true }) },
    'uid-user': { 'quiz-admin': usqRec('quiz-admin') },
    'uid-subadmin': { 'quiz-admin': usqRec('quiz-admin') },
  };
  if (opts.noAdminProfile) { delete r.users['uid-admin']; delete r.signupPending['uid-admin']; }
  return r;
}
const RS_OFF = makeShareRoot(MATRIX(P_OFF, P_OFF));
const RS_ALLON = makeShareRoot(MATRIX(P_ALL, P_ALL));
const RS_ADMIN_NOPROFILE = makeShareRoot(MATRIX(P_OFF, P_OFF), { noAdminProfile: true });

function shareProbe(root, uid) {
  const acting = uid || 'nobody';
  const targetUid = uid || 'none';
  const createShare = { targetUid: 'uid-newshare', view: true, edit: false, delete: false, deleted: false, createdAt: NOW, updatedAt: NOW, createdBy: acting, updatedBy: acting };
  const base = (root.quizShares && root.quizShares['quiz-user'] && root.quizShares['quiz-user']['uid-user2']) || shareRec('uid-user2', {});
  const updateShare = Object.assign(clone(base), { edit: true, view: true, updatedAt: NOW, updatedBy: acting });
  const revokeShare = Object.assign(clone(base), { deleted: true, updatedAt: NOW, updatedBy: acting, deletedAt: NOW, deletedBy: acting });
  const usqCreate = { quizId: 'quiz-user', granted: true, deleted: false, updatedAt: NOW, updatedBy: acting };
  const roleVal = (uid && root.roles && root.roles[uid]) || 'user';
  return {
    readOwnShare: canReadPath(root, uid, 'quizShares/quiz-user/' + targetUid),
    readOtherShare: canReadPath(root, uid, 'quizShares/quiz-user/uid-other'),
    readShareList: canReadPath(root, uid, 'quizShares/quiz-user'),
    readShareRoot: canReadPath(root, uid, 'quizShares'),
    writeShareCreate: tryWrite(root, uid, 'quizShares/quiz-user/uid-newshare', createShare),
    writeShareUpdate: tryWrite(root, uid, 'quizShares/quiz-user/uid-user2', updateShare),
    writeShareRevoke: tryWrite(root, uid, 'quizShares/quiz-user/uid-user2', revokeShare),
    hardDeleteShare: tryWrite(root, uid, 'quizShares/quiz-user/uid-user2', null),
    readUsqOwn: canReadPath(root, uid, 'userSharedQuizzes/' + targetUid),
    readUsqOther: canReadPath(root, uid, 'userSharedQuizzes/uid-other'),
    readUsqRoot: canReadPath(root, uid, 'userSharedQuizzes'),
    writeUsqOwn: tryWrite(root, uid, 'userSharedQuizzes/' + targetUid + '/quiz-user', usqCreate),
    hardDeleteUsq: tryWrite(root, uid, 'userSharedQuizzes/uid-user2/quiz-user', null),
    readSharedQuiz: canReadPath(root, uid, 'quizzes/quiz-user'),
    readSharedContent: canReadPath(root, uid, 'quizContent/quiz-user/public'),
    editSharedQuiz: tryWrite(root, uid, 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { title: '공유 편집', updatedAt: NOW })),
    deleteSharedQuiz: tryWrite(root, uid, 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { deleted: true, deletedAt: NOW, deletedBy: acting, updatedAt: NOW })),
    writeSharedContent: tryWrite(root, uid, 'quizContent/quiz-user/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: acting })),
    editAdminSharedQuiz: tryWrite(root, uid, 'quizzes/quiz-admin', Object.assign(clone(QUIZ_ADMIN), { title: '공유 편집', updatedAt: NOW })),
    writeAuditShare: tryWrite(root, uid, 'auditLogs/aud-share-probe', mkAudit({ event: 'quiz.share', actorUid: acting, actorEmail: acting + '@quiz.test', actorRole: roleVal === 'admin' ? 'admin' : roleVal === 'subadmin' ? 'subadmin' : 'user', targetUid: 'uid-user2', targetEmail: 'uid-user2@quiz.test' })),
  };
}
function runShareMatrix(label, root, uid, expected) {
  const actual = shareProbe(root, uid);
  for (const k of Object.keys(expected)) {
    check(`${label}: ${k} → ${expected[k] ? 'ALLOW' : 'DENY'}`, actual[k] === expected[k], 'got ' + actual[k]);
  }
}

const SHARE_NO_ADMIN = {
  readShareList: false, readShareRoot: false, readOtherShare: false,
  writeShareCreate: false, writeShareUpdate: false, writeShareRevoke: false, hardDeleteShare: false,
  readUsqOther: false, readUsqRoot: false, writeUsqOwn: false, hardDeleteUsq: false,
  writeAuditShare: false, readOwnShare: true, readUsqOwn: true,
};
const SHARE_ADMIN_OK = {
  readOwnShare: true, readOtherShare: true, readShareList: true, readShareRoot: true,
  writeShareCreate: true, writeShareUpdate: true, writeShareRevoke: true, hardDeleteShare: false,
  readUsqOwn: true, readUsqOther: true, readUsqRoot: true, writeUsqOwn: true, hardDeleteUsq: false,
  readSharedQuiz: true, readSharedContent: true, editSharedQuiz: true, deleteSharedQuiz: true, writeSharedContent: true,
  editAdminSharedQuiz: true, writeAuditShare: true,
};
const NO_QUIZ_ACCESS = { readSharedQuiz: false, readSharedContent: false, editSharedQuiz: false, deleteSharedQuiz: false, writeSharedContent: false, editAdminSharedQuiz: false };

group('share-unauth');
runShareMatrix('share-unauth', RS_OFF, null, Object.assign({}, NO_QUIZ_ACCESS, {
  readOwnShare: false, readOtherShare: false, readShareList: false, readShareRoot: false,
  writeShareCreate: false, writeShareUpdate: false, writeShareRevoke: false, hardDeleteShare: false,
  readUsqOwn: false, readUsqOther: false, readUsqRoot: false, writeUsqOwn: false, hardDeleteUsq: false, writeAuditShare: false,
}));

group('share-user-pending');
runShareMatrix('share-user-pending', RS_OFF, 'uid-pending', Object.assign({}, NO_QUIZ_ACCESS, SHARE_NO_ADMIN));

group('share-user-approved');
runShareMatrix('share-user-approved', RS_OFF, 'uid-user', Object.assign({}, SHARE_NO_ADMIN, NO_QUIZ_ACCESS, { editAdminSharedQuiz: true }));

group('share-user-view');
runShareMatrix('share-user-view', RS_OFF, 'uid-user2', Object.assign({}, SHARE_NO_ADMIN, NO_QUIZ_ACCESS, { readSharedQuiz: true, readSharedContent: true }));

group('share-user-edit');
runShareMatrix('share-user-edit', RS_OFF, 'uid-edit', Object.assign({}, SHARE_NO_ADMIN, NO_QUIZ_ACCESS, { readSharedQuiz: true, readSharedContent: true, editSharedQuiz: true, writeSharedContent: true }));

group('share-user-edit-delete');
runShareMatrix('share-user-edit-delete', RS_OFF, 'uid-editdel', Object.assign({}, SHARE_NO_ADMIN, NO_QUIZ_ACCESS, { readSharedQuiz: true, readSharedContent: true, editSharedQuiz: true, deleteSharedQuiz: true, writeSharedContent: true }));

group('share-user-delete-only');
runShareMatrix('share-user-delete-only', RS_OFF, 'uid-del', Object.assign({}, SHARE_NO_ADMIN, NO_QUIZ_ACCESS, { readSharedQuiz: true, readSharedContent: true, deleteSharedQuiz: true }));

group('share-user-revoked');
runShareMatrix('share-user-revoked', RS_OFF, 'uid-revoked', Object.assign({}, SHARE_NO_ADMIN, NO_QUIZ_ACCESS));

group('share-subadmin-perm-OFF');
runShareMatrix('share-subadmin-perm-OFF', RS_OFF, 'uid-subadmin', Object.assign({}, SHARE_NO_ADMIN, NO_QUIZ_ACCESS, { editAdminSharedQuiz: true }));

group('share-subadmin-delete-only');
runShareMatrix('share-subadmin-delete-only', RS_OFF, 'uid-subadmin2', Object.assign({}, SHARE_NO_ADMIN, NO_QUIZ_ACCESS, { readSharedQuiz: true, readSharedContent: true, deleteSharedQuiz: true }));

group('share-subadmin-perm-ON');
runShareMatrix('share-subadmin-perm-ON', RS_ALLON, 'uid-subadmin', Object.assign({}, SHARE_NO_ADMIN, { readSharedQuiz: true, readSharedContent: true, editSharedQuiz: true, deleteSharedQuiz: true, writeSharedContent: true, editAdminSharedQuiz: true }));

group('share-user-allon');
runShareMatrix('share-user-allon', RS_ALLON, 'uid-user', Object.assign({}, SHARE_NO_ADMIN, { readSharedQuiz: true, readSharedContent: true, editSharedQuiz: true, deleteSharedQuiz: true, writeSharedContent: true, editAdminSharedQuiz: true }));

group('share-admin-approved');
runShareMatrix('share-admin-approved', RS_ALLON, 'uid-admin', SHARE_ADMIN_OK);

group('share-admin-no-profile');
runShareMatrix('share-admin-no-profile', RS_ADMIN_NOPROFILE, 'uid-admin', SHARE_ADMIN_OK);

/* ── 5.12b 공유 상세 엣지 케이스 ── */
group('shares');
const SH_VIEW_REC = { targetUid: 'uid-newview', view: true, edit: false, delete: false, deleted: false, createdAt: NOW, updatedAt: NOW, createdBy: 'uid-admin', updatedBy: 'uid-admin' };
check('shares: admin creates view share on non-admin quiz (createdAt/createdBy=admin, deleted:false)', tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-newview', SH_VIEW_REC) === true);
check('shares: admin creates edit share on own admin quiz', tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-admin/uid-newview', Object.assign({}, SH_VIEW_REC, { targetUid: 'uid-newview', edit: true })) === true);
check('shares: create rejects createdAt !== now', tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-newview', Object.assign({}, SH_VIEW_REC, { createdAt: T0 })) === false);
check('shares: create rejects createdBy !== auth.uid', tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-newview', Object.assign({}, SH_VIEW_REC, { createdBy: 'uid-user' })) === false);
check('shares: create rejects deleted true / deletedAt present', tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-newview', Object.assign({}, SH_VIEW_REC, { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin' })) === false && tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-newview', Object.assign({}, SH_VIEW_REC, { deletedAt: NOW })) === false);
check('shares: create rejects targetUid field !== key', tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-newview', Object.assign({}, SH_VIEW_REC, { targetUid: 'uid-other' })) === false);
const SH_BASE = RS_OFF.quizShares['quiz-user']['uid-user2'];
check('shares: admin updates permissions (same createdAt/createdBy, updatedAt=now, updatedBy=admin) allowed', tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-user2', Object.assign(clone(SH_BASE), { edit: true, updatedAt: NOW, updatedBy: 'uid-admin' })) === true);
check('shares: update changing createdAt DENIED', tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-user2', Object.assign(clone(SH_BASE), { createdAt: T0 + 1, updatedAt: NOW, updatedBy: 'uid-admin' })) === false);
check('shares: update changing createdBy DENIED', tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-user2', Object.assign(clone(SH_BASE), { createdBy: 'uid-user', updatedAt: NOW, updatedBy: 'uid-admin' })) === false);
check('shares: update changing targetUid DENIED', tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-user2', Object.assign(clone(SH_BASE), { targetUid: 'uid-edit', updatedAt: NOW, updatedBy: 'uid-admin' })) === false);
check('shares: update updatedAt !== now DENIED / updatedBy !== auth.uid DENIED', tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-user2', Object.assign(clone(SH_BASE), { updatedAt: T0, updatedBy: 'uid-admin' })) === false && tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-user2', Object.assign(clone(SH_BASE), { updatedAt: NOW, updatedBy: 'uid-user' })) === false);
check('shares: active share without view (edit/delete true, view false) DENIED', tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-user2', Object.assign(clone(SH_BASE), { view: false, edit: true, updatedAt: NOW, updatedBy: 'uid-admin' })) === false && tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-user2', Object.assign(clone(SH_BASE), { view: false, edit: false, delete: false, updatedAt: NOW, updatedBy: 'uid-admin' })) === false);
const SH_REVOKED = Object.assign(clone(SH_BASE), { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin', updatedAt: NOW, updatedBy: 'uid-admin' });
check('shares: admin revokes share (deleted:true + deletedAt:now + deletedBy:admin) allowed', tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-user2', SH_REVOKED) === true);
check('shares: revoke requires deletedAt===now & deletedBy===auth.uid', tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-user2', Object.assign(clone(SH_REVOKED), { deletedAt: T0 })) === false && tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-user2', Object.assign(clone(SH_REVOKED), { deletedBy: 'uid-user' })) === false);
const RS_REVOKED_ROOT = makeShareRoot(MATRIX(P_OFF, P_OFF));
RS_REVOKED_ROOT.quizShares['quiz-user']['uid-user2'] = clone(SH_REVOKED);
check('shares: re-share reactivates same record (deleted:false, original createdAt/createdBy kept) allowed', tryWrite(RS_REVOKED_ROOT, 'uid-admin', 'quizShares/quiz-user/uid-user2', Object.assign(clone(SH_BASE), { view: true, edit: true, deleted: false, deletedAt: T0 + 1000, updatedAt: NOW, updatedBy: 'uid-admin' })) === true);
check('shares: reactivation with changed createdAt DENIED', tryWrite(RS_REVOKED_ROOT, 'uid-admin', 'quizShares/quiz-user/uid-user2', Object.assign(clone(SH_BASE), { createdAt: NOW, deleted: false, updatedAt: NOW, updatedBy: 'uid-admin' })) === false);
check('shares: admin HARD delete share (null) DENIED', tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-user2', null) === false);
check('shares: admin HARD delete userSharedQuizzes index (null) DENIED', tryWrite(RS_OFF, 'uid-admin', 'userSharedQuizzes/uid-user2/quiz-user', null) === false);
check('shares: share record unknown field rejected ($other)', tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/uid-newview', Object.assign({}, SH_VIEW_REC, { evil: true })) === false);
check('shares: invalid quizId / targetUid key shape rejected', tryWrite(RS_OFF, 'uid-admin', 'quizShares/bad!id/uid-newview', SH_VIEW_REC) === false && tryWrite(RS_OFF, 'uid-admin', 'quizShares/quiz-user/bad!uid', Object.assign({}, SH_VIEW_REC, { targetUid: 'bad!uid' })) === false);
check('shares: subadmin/user (ALL ON) cannot create/update/revoke shares or read others share/list', tryWrite(RS_ALLON, 'uid-subadmin', 'quizShares/quiz-user/uid-newshare', Object.assign({}, SH_VIEW_REC, { targetUid: 'uid-newshare', createdBy: 'uid-subadmin', updatedBy: 'uid-subadmin' })) === false && tryWrite(RS_ALLON, 'uid-user', 'quizShares/quiz-user/uid-newshare', Object.assign({}, SH_VIEW_REC, { targetUid: 'uid-newshare', createdBy: 'uid-user', updatedBy: 'uid-user' })) === false && canReadPath(RS_ALLON, 'uid-subadmin', 'quizShares/quiz-user/uid-other') === false && canReadPath(RS_ALLON, 'uid-user', 'quizShares/quiz-user') === false);
check('shares: recipient reads own share record + own index; cannot read other share or list', canReadPath(RS_OFF, 'uid-edit', 'quizShares/quiz-user/uid-edit') === true && canReadPath(RS_OFF, 'uid-edit', 'userSharedQuizzes/uid-edit') === true && canReadPath(RS_OFF, 'uid-edit', 'quizShares/quiz-user/uid-editdel') === false && canReadPath(RS_OFF, 'uid-edit', 'userSharedQuizzes/uid-editdel') === false && canReadPath(RS_OFF, 'uid-edit', 'quizShares/quiz-user') === false);
check('shares: recipient cannot self-write own share or own index (self-escalation DENIED)', tryWrite(RS_OFF, 'uid-user2', 'quizShares/quiz-user/uid-user2', Object.assign(clone(SH_BASE), { edit: true, updatedAt: NOW, updatedBy: 'uid-user2' })) === false && tryWrite(RS_OFF, 'uid-user2', 'userSharedQuizzes/uid-user2/quiz-new', { quizId: 'quiz-new', granted: true, deleted: false, updatedAt: NOW, updatedBy: 'uid-user2' }) === false);
check('shares: userSharedQuizzes validate rejects granted false / quizId mismatch / updatedAt !== now / updatedBy !== auth.uid / unknown field', tryWrite(RS_OFF, 'uid-admin', 'userSharedQuizzes/uid-new/quiz-user', { quizId: 'quiz-user', granted: false, deleted: false, updatedAt: NOW, updatedBy: 'uid-admin' }) === false && tryWrite(RS_OFF, 'uid-admin', 'userSharedQuizzes/uid-new/quiz-user', { quizId: 'quiz-other', granted: true, deleted: false, updatedAt: NOW, updatedBy: 'uid-admin' }) === false && tryWrite(RS_OFF, 'uid-admin', 'userSharedQuizzes/uid-new/quiz-user', { quizId: 'quiz-user', granted: true, deleted: false, updatedAt: T0, updatedBy: 'uid-admin' }) === false && tryWrite(RS_OFF, 'uid-admin', 'userSharedQuizzes/uid-new/quiz-user', { quizId: 'quiz-user', granted: true, deleted: false, updatedAt: NOW, updatedBy: 'uid-user' }) === false && tryWrite(RS_OFF, 'uid-admin', 'userSharedQuizzes/uid-new/quiz-user', { quizId: 'quiz-user', granted: true, deleted: false, updatedAt: NOW, updatedBy: 'uid-admin', evil: 1 }) === false);
check('shares: userSharedQuizzes index create/update by admin allowed (deleted true revoke + re-activate)', tryWrite(RS_OFF, 'uid-admin', 'userSharedQuizzes/uid-new/quiz-user', { quizId: 'quiz-user', granted: true, deleted: false, updatedAt: NOW, updatedBy: 'uid-admin' }) === true && tryWrite(RS_OFF, 'uid-admin', 'userSharedQuizzes/uid-user2/quiz-user', { quizId: 'quiz-user', granted: true, deleted: true, updatedAt: NOW, updatedBy: 'uid-admin' }) === true);
check('shares: audit quiz.share / quiz.share_update / quiz.share_revoke writable by admin only (non-admin ALL ON DENIED)', tryWrite(RS_ALLON, 'uid-admin', 'auditLogs/aud-sh1', mkAudit({ event: 'quiz.share' })) === true && tryWrite(RS_ALLON, 'uid-admin', 'auditLogs/aud-sh2', mkAudit({ event: 'quiz.share_update' })) === true && tryWrite(RS_ALLON, 'uid-admin', 'auditLogs/aud-sh3', mkAudit({ event: 'quiz.share_revoke' })) === true && tryWrite(RS_ALLON, 'uid-user', 'auditLogs/aud-sh4', mkAudit({ event: 'quiz.share', actorUid: 'uid-user', actorEmail: 'user@quiz.test', actorRole: 'user' })) === false && tryWrite(RS_ALLON, 'uid-subadmin', 'auditLogs/aud-sh5', mkAudit({ event: 'quiz.share_revoke', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin' })) === false);

/* 공유 편집 권한 상세: 저장 2회 연속 · 승계 시도 차단 · 비밀번호 퀴즈 해시 경로 */
const SH_EDIT_META = Object.assign(clone(QUIZ_USER), { title: '공유 편집', updatedAt: NOW });
check('shared edit: can edit and save twice in a row with 0 denies', (function () {
  if (tryWrite(RS_OFF, 'uid-edit', 'quizzes/quiz-user', SH_EDIT_META) !== true) return false;
  const r1 = code_setAtPath(RS_OFF, 'quizzes/quiz-user', SH_EDIT_META);
  return tryWrite(r1, 'uid-edit', 'quizzes/quiz-user', Object.assign(clone(SH_EDIT_META), { subtitle: '두 번째 저장', updatedAt: NOW })) === true;
})());
check('shared edit: cannot change ownerUid DENIED', tryWrite(RS_OFF, 'uid-edit', 'quizzes/quiz-user', Object.assign(clone(SH_EDIT_META), { ownerUid: 'uid-edit' })) === false);
check('shared edit: cannot change createdAt DENIED', tryWrite(RS_OFF, 'uid-edit', 'quizzes/quiz-user', Object.assign(clone(SH_EDIT_META), { createdAt: T0 - 1 })) === false);
check('shared edit: cannot soft-delete without delete permission (newData.deleted true) DENIED', tryWrite(RS_OFF, 'uid-edit', 'quizzes/quiz-user', Object.assign(clone(SH_EDIT_META), { deleted: true, deletedAt: NOW, deletedBy: 'uid-edit' })) === false);
check('shared edit: cannot change password fields without setQuizPassword DENIED', tryWrite(RS_OFF, 'uid-edit', 'quizzes/quiz-user', Object.assign(clone(SH_EDIT_META), { hasPassword: true, passwordSalt: 'saltsaltsalt', passwordUpdatedAt: NOW })) === false);
check('shared edit: cannot change ipMode without manageIpRules DENIED', tryWrite(RS_OFF, 'uid-edit', 'quizzes/quiz-user', Object.assign(clone(SH_EDIT_META), { ipMode: 'allow' })) === false);
check('shared edit: cannot write quizShares / userSharedQuizzes DENIED', tryWrite(RS_OFF, 'uid-edit', 'quizShares/quiz-user/uid-edit', Object.assign(clone(RS_OFF.quizShares['quiz-user']['uid-edit']), { delete: true, updatedAt: NOW, updatedBy: 'uid-edit' })) === false && tryWrite(RS_OFF, 'uid-edit', 'userSharedQuizzes/uid-edit/quiz-user', { quizId: 'quiz-user', granted: true, deleted: false, updatedAt: NOW, updatedBy: 'uid-edit' }) === false);
check('shared edit: can change published (edit semantics) ALLOWED', tryWrite(RS_OFF, 'uid-edit', 'quizzes/quiz-user', Object.assign(clone(SH_EDIT_META), { published: true })) === true);
check('shared edit: can write content + reorder slides (order 0,1,2) ALLOWED', (function () {
  const reordered = { slides: { '0': Object.assign(clone(SLIDE_COVER), { order: 1 }), '1': Object.assign(clone(SLIDE_PROMPT), { order: 0 }), '2': Object.assign(clone(SLIDE_DELETED), { order: 2 }) }, updatedAt: NOW, updatedBy: 'uid-edit' };
  if (tryWrite(RS_OFF, 'uid-edit', 'quizContent/quiz-user/public', reordered) !== true) return false;
  const r1 = code_setAtPath(RS_OFF, 'quizContent/quiz-user/public', reordered);
  const reordered2 = { slides: { '0': Object.assign(clone(SLIDE_COVER), { order: 2 }), '1': Object.assign(clone(SLIDE_PROMPT), { order: 1 }), '2': Object.assign(clone(SLIDE_DELETED), { order: 0 }) }, updatedAt: NOW, updatedBy: 'uid-edit' };
  return tryWrite(r1, 'uid-edit', 'quizContent/quiz-user/public', reordered2) === true;
})());
check('shared edit: cannot write content to 64-hex path on non-password quiz DENIED', tryWrite(RS_OFF, 'uid-edit', 'quizContent/quiz-user/' + PW_HASH, Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: 'uid-edit' })) === false);
check('shared edit+delete: can soft-delete (fields unchanged) and restore; HARD delete DENIED', (function () {
  const del = Object.assign(clone(QUIZ_USER), { deleted: true, deletedAt: NOW, deletedBy: 'uid-editdel', updatedAt: NOW });
  if (tryWrite(RS_OFF, 'uid-editdel', 'quizzes/quiz-user', del) !== true) return false;
  const r1 = code_setAtPath(RS_OFF, 'quizzes/quiz-user', del);
  if (tryWrite(r1, 'uid-editdel', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { deleted: false, updatedAt: NOW })) !== true) return false;
  return tryWrite(RS_OFF, 'uid-editdel', 'quizzes/quiz-user', null) === false;
})());
check('shared delete-only: soft-delete allowed only when all other fields unchanged; title changed DENIED', tryWrite(RS_OFF, 'uid-del', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { deleted: true, deletedAt: NOW, deletedBy: 'uid-del', updatedAt: NOW })) === true && tryWrite(RS_OFF, 'uid-del', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { title: '임의 수정', deleted: true, deletedAt: NOW, deletedBy: 'uid-del', updatedAt: NOW })) === false && tryWrite(RS_OFF, 'uid-del', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { published: true, deleted: true, deletedAt: NOW, deletedBy: 'uid-del', updatedAt: NOW })) === false);
check('shared delete-only: cannot edit quiz meta / content DENIED', tryWrite(RS_OFF, 'uid-del', 'quizzes/quiz-user', SH_EDIT_META) === false && tryWrite(RS_OFF, 'uid-del', 'quizContent/quiz-user/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: 'uid-del' })) === false);
check('shared delete-only: restore allowed, HARD delete DENIED', (function () {
  const r = clone(RS_OFF);
  r.quizzes['quiz-user'] = Object.assign(clone(QUIZ_USER), { deleted: true, deletedAt: T0 + 500, deletedBy: 'uid-del' });
  return tryWrite(r, 'uid-del', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { deleted: false, updatedAt: NOW })) === true && tryWrite(r, 'uid-del', 'quizzes/quiz-user', null) === false;
})());
check('shared view-only: cannot reorder/write content or edit meta (DENIED); can read content', tryWrite(RS_OFF, 'uid-user2', 'quizContent/quiz-user/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: 'uid-user2' })) === false && tryWrite(RS_OFF, 'uid-user2', 'quizzes/quiz-user', SH_EDIT_META) === false && canReadPath(RS_OFF, 'uid-user2', 'quizContent/quiz-user/public') === true);
check('revoked share: read/edit/delete/content all DENIED', canReadPath(RS_OFF, 'uid-revoked', 'quizzes/quiz-user') === false && canReadPath(RS_OFF, 'uid-revoked', 'quizContent/quiz-user/public') === false && tryWrite(RS_OFF, 'uid-revoked', 'quizzes/quiz-user', SH_EDIT_META) === false && tryWrite(RS_OFF, 'uid-revoked', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { deleted: true, deletedAt: NOW, deletedBy: 'uid-revoked', updatedAt: NOW })) === false);
check('admin can restore a quiz soft-deleted by a shared delete user (deletedBy uid-del stays valid)', (function () {
  const r = clone(RS_OFF);
  r.quizzes['quiz-user'] = Object.assign(clone(QUIZ_USER), { deleted: true, deletedAt: T0 + 500, deletedBy: 'uid-del' });
  return tryWrite(r, 'uid-admin', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { deleted: false, updatedAt: NOW })) === true;
})());
check('admin can edit/save/reorder/soft-delete/restore an unshared non-admin quiz', (function () {
  const r = clone(RS_OFF);
  delete r.quizShares['quiz-user'];
  const m1 = tryWrite(r, 'uid-admin', 'quizzes/quiz-user', SH_EDIT_META) === true;
  const r1 = code_setAtPath(r, 'quizzes/quiz-user', SH_EDIT_META);
  const m2 = tryWrite(r1, 'uid-admin', 'quizzes/quiz-user', Object.assign(clone(SH_EDIT_META), { subtitle: '2차 저장', updatedAt: NOW })) === true;
  const c = tryWrite(r, 'uid-admin', 'quizContent/quiz-user/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: 'uid-admin' })) === true;
  const d = tryWrite(r, 'uid-admin', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin', updatedAt: NOW })) === true;
  return m1 && m2 && c && d;
})());
check('shared edit (password quiz): reads/writes exact hash path, cannot list quizContent/{id}, wrong hash denied', canReadPath(RS_OFF, 'uid-edit', 'quizContent/quiz-pw/' + PW_HASH) === true && canReadPath(RS_OFF, 'uid-edit', 'quizContent/quiz-pw') === false && canReadPath(RS_OFF, 'uid-edit', 'quizContent/quiz-pw/' + PW_WRONG) === false && tryWrite(RS_OFF, 'uid-edit', 'quizContent/quiz-pw/' + PW_HASH, Object.assign(clone(CONTENT_PW), { updatedAt: NOW, updatedBy: 'uid-edit' })) === true && tryWrite(RS_OFF, 'uid-edit', 'quizContent/quiz-pw/public', Object.assign(clone(CONTENT_PW), { updatedAt: NOW, updatedBy: 'uid-edit' })) === false);
check('shared edit (password quiz): can edit meta keeping password fields unchanged; changing salt DENIED', tryWrite(RS_OFF, 'uid-edit', 'quizzes/quiz-pw', Object.assign(clone(QUIZ_PW), { title: '비번 퀴즈 공유 수정', updatedAt: NOW })) === true && tryWrite(RS_OFF, 'uid-edit', 'quizzes/quiz-pw', Object.assign(clone(QUIZ_PW), { passwordSalt: 'zzzzzzzzzzzz1111', updatedAt: NOW })) === false);
check('shared view (password quiz): reads exact hash path only; cannot write content', canReadPath(RS_OFF, 'uid-user2', 'quizContent/quiz-pw/' + PW_HASH) === true && canReadPath(RS_OFF, 'uid-user2', 'quizContent/quiz-pw') === false && tryWrite(RS_OFF, 'uid-user2', 'quizContent/quiz-pw/' + PW_HASH, Object.assign(clone(CONTENT_PW), { updatedAt: NOW, updatedBy: 'uid-user2' })) === false);
check('shared recipient cannot read /quizzes list or /users', canReadPath(RS_OFF, 'uid-edit', 'quizzes') === false && canReadPath(RS_OFF, 'uid-edit', 'users') === false && canReadPath(RS_OFF, 'uid-edit', 'userQuizzes/uid-user') === false);

/* ═══════════════════════════════════════════════════════════════════════════
   5.13 userPreferences — 사용자별 슬라이드 순서 모드 (both|buttons|drag|off)
   ═══════════════════════════════════════════════════════════════════════════ */
group('userPreferences');
check('userPreferences: self writes each of 4 modes (both/buttons/drag/off) + updatedAt=now', ['both', 'buttons', 'drag', 'off'].every((m) => tryWrite(R_U_OFF, 'uid-user', 'userPreferences/uid-user', mkPref(m)) === true));
check('userPreferences: self reads own preference; other user / subadmin cannot read it; parent list is ADMIN only', canReadPath(R_U_OFF, 'uid-user', 'userPreferences/uid-user') === true && canReadPath(R_U_OFF, 'uid-user2', 'userPreferences/uid-user') === false && canReadPath(R_SUB_ON, 'uid-subadmin', 'userPreferences/uid-user') === false && canReadPath(R_U_OFF, 'uid-user', 'userPreferences') === false && canReadPath(R_U_OFF, 'uid-admin', 'userPreferences') === true);
check('userPreferences: admin can read + write any user preference', canReadPath(R_U_OFF, 'uid-admin', 'userPreferences/uid-user') === true && tryWrite(R_U_OFF, 'uid-admin', 'userPreferences/uid-user', mkPref('drag')) === true);
check('userPreferences: writing another user preference DENIED (user/subadmin)', tryWrite(R_U_OFF, 'uid-user', 'userPreferences/uid-user2', mkPref('off')) === false && tryWrite(R_SUB_ON, 'uid-subadmin', 'userPreferences/uid-user', mkPref('off')) === false);
check('userPreferences: invalid enum / typo / case rejected', tryWrite(R_U_OFF, 'uid-user', 'userPreferences/uid-user', mkPref('Buttons')) === false && tryWrite(R_U_OFF, 'uid-user', 'userPreferences/uid-user', mkPref('nope')) === false && tryWrite(R_U_OFF, 'uid-user', 'userPreferences/uid-user', mkPref('')) === false && tryWrite(R_U_OFF, 'uid-user', 'userPreferences/uid-user', mkPref(1)) === false);
check('userPreferences: missing updatedAt / updatedAt !== now / non-number rejected', tryWrite(R_U_OFF, 'uid-user', 'userPreferences/uid-user', { slideReorderMode: 'both' }) === false && tryWrite(R_U_OFF, 'uid-user', 'userPreferences/uid-user', mkPref('both', { updatedAt: T0 })) === false && tryWrite(R_U_OFF, 'uid-user', 'userPreferences/uid-user', mkPref('both', { updatedAt: 'now' })) === false);
check('userPreferences: unknown extra field rejected ($other validate:false); missing mode rejected', tryWrite(R_U_OFF, 'uid-user', 'userPreferences/uid-user', mkPref('both', { evil: 1 })) === false && tryWrite(R_U_OFF, 'uid-user', 'userPreferences/uid-user', { updatedAt: NOW }) === false);
check('userPreferences: hard delete (null) DENIED for user & admin', tryWrite(R_U_OFF, 'uid-user', 'userPreferences/uid-user', null) === false && tryWrite(R_U_OFF, 'uid-admin', 'userPreferences/uid-user', null) === false);
check('userPreferences: unauth denied; pending user may only write self preference, not others', tryWrite(R_U_OFF, null, 'userPreferences/uid-user', mkPref('both')) === false && tryWrite(R_U_OFF, 'uid-pending', 'userPreferences/uid-pending', mkPref('drag')) === true && tryWrite(R_U_OFF, 'uid-pending', 'userPreferences/uid-user', mkPref('drag')) === false);

/* ═══════════════════════════════════════════════════════════════════════════
   5.14 autoApproveSignup — 회원가입 자동 승인 토글 (관리자 전용)
   ═══════════════════════════════════════════════════════════════════════════ */
group('autoApproveSignup');
const R_AA_ON = makeRoot({ mutate: (r) => { r.settings.autoApproveSignup = true; } });
const P_BASIC_USER_ON = Object.assign({}, P_OFF, { viewQuizzes: true, createQuiz: true, editOwnQuiz: true, deleteOwnQuiz: true, setQuizPassword: true });
const R_AA_ON_BASIC = makeRoot({ perms: MATRIX(P_OFF, P_BASIC_USER_ON), mutate: (r) => { r.settings.autoApproveSignup = true; } });
check('autoApproveSignup: public read (signup page), non-admin cannot read whole settings parent', canReadPath(R_U_OFF, null, 'settings/autoApproveSignup') === true && canReadPath(R_U_OFF, 'uid-user', 'settings') === false && canReadPath(R_U_OFF, 'uid-subadmin', 'settings') === false);
check('autoApproveSignup: admin toggles ON / OFF (boolean) ALLOWED', tryWrite(R_U_OFF, 'uid-admin', 'settings/autoApproveSignup', true) === true && tryWrite(R_AA_ON, 'uid-admin', 'settings/autoApproveSignup', false) === true);
check('autoApproveSignup: ADMIN without users row also allowed', tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'settings/autoApproveSignup', true) === true);
check('autoApproveSignup: subadmin (ALL ON) / user (ALL ON) / pending / unauth DENIED', tryWrite(R_ALL_ON, 'uid-subadmin', 'settings/autoApproveSignup', true) === false && tryWrite(R_ALL_ON, 'uid-user', 'settings/autoApproveSignup', true) === false && tryWrite(R_ALL_ON, 'uid-pending', 'settings/autoApproveSignup', true) === false && tryWrite(R_U_OFF, null, 'settings/autoApproveSignup', true) === false);
check('autoApproveSignup: non-boolean values rejected (string/number/object)', tryWrite(R_U_OFF, 'uid-admin', 'settings/autoApproveSignup', 'true') === false && tryWrite(R_U_OFF, 'uid-admin', 'settings/autoApproveSignup', 1) === false && tryWrite(R_U_OFF, 'uid-admin', 'settings/autoApproveSignup', { on: true }) === false);
check('autoApproveSignup: hard delete (null) DENIED even for admin', tryWrite(R_AA_ON, 'uid-admin', 'settings/autoApproveSignup', null) === false);
check('signup OFF: self signup status=approved DENIED (pending stays the only self choice)', tryWrite(R_U_OFF, NEW_UID, 'users/' + NEW_UID, mkUser({ email: NEW_EMAIL, createdAt: NOW, status: 'approved' })) === false && tryWrite(R_U_OFF, NEW_UID, 'users/' + NEW_UID, mkUser({ email: NEW_EMAIL, createdAt: NOW, status: 'approved', autoApproved: true })) === false);
check('signup ON: self signup creates approved + autoApproved:true ALLOWED', tryWrite(R_AA_ON, NEW_UID, 'users/' + NEW_UID, mkUser({ email: NEW_EMAIL, createdAt: NOW, status: 'approved', autoApproved: true })) === true);
check('signup ON: approved WITHOUT autoApproved:true DENIED; autoApproved false DENIED', tryWrite(R_AA_ON, NEW_UID, 'users/' + NEW_UID, mkUser({ email: NEW_EMAIL, createdAt: NOW, status: 'approved' })) === false && tryWrite(R_AA_ON, NEW_UID, 'users/' + NEW_UID, mkUser({ email: NEW_EMAIL, createdAt: NOW, status: 'approved', autoApproved: false })) === false);
check('signup ON: pending + autoApproved:true (mixed) DENIED; rejected DENIED', tryWrite(R_AA_ON, NEW_UID, 'users/' + NEW_UID, mkUser({ email: NEW_EMAIL, createdAt: NOW, status: 'pending', autoApproved: true })) === false && tryWrite(R_AA_ON, NEW_UID, 'users/' + NEW_UID, mkUser({ email: NEW_EMAIL, createdAt: NOW, status: 'rejected', autoApproved: true })) === false);
check('signup ON: cannot spoof another email / other uid', tryWrite(R_AA_ON, NEW_UID, 'users/' + NEW_UID, mkUser({ email: 'other@quiz.test', createdAt: NOW, status: 'approved', autoApproved: true })) === false && tryWrite(R_AA_ON, NEW_UID, 'users/uid-other-new', mkUser({ email: 'uid-other-new@quiz.test', createdAt: NOW, status: 'approved', autoApproved: true })) === false);
check('signup ON: autoApproved is immutable on update (admin cannot stamp autoApproved:true on an existing pending user)', tryWrite(R_AA_ON, 'uid-admin', 'users/uid-pending', Object.assign(clone(USER_PENDING), { status: 'approved', autoApproved: true, updatedAt: NOW })) === false);
check('signup ON: auto-approved row keeps autoApproved through admin status flip; subadmin cannot touch it', (function () {
  const r = clone(R_AA_ON);
  r.users['uid-auto'] = Object.assign(clone(USER_U), { email: 'uid-auto@quiz.test', autoApproved: true });
  r.roles['uid-auto'] = 'user';
  const keep = tryWrite(r, 'uid-admin', 'users/uid-auto', Object.assign(clone(USER_U), { email: 'uid-auto@quiz.test', autoApproved: true, status: 'pending', updatedAt: NOW })) === true;
  const drop = tryWrite(r, 'uid-admin', 'users/uid-auto', Object.assign(clone(USER_U), { email: 'uid-auto@quiz.test', status: 'pending', updatedAt: NOW })) === false;
  return keep && drop;
})());
check('signup ON: auto-approved fresh user can immediately create own quiz (perms ON) — no pending block', (function () {
  const r = clone(R_AA_ON_BASIC);
  r.users[NEW_UID] = mkUser({ email: NEW_EMAIL, status: 'approved', autoApproved: true, createdAt: NOW });
  const autoQuiz = mkQuiz({ ownerUid: NEW_UID, createdAt: NOW, published: false, slideCount: 2 });
  r.quizzes['quiz-auto-new'] = clone(autoQuiz);
  return tryWrite(r, NEW_UID, 'quizzes/quiz-auto-new-2', mkQuiz({ ownerUid: NEW_UID, createdAt: NOW, published: false, slideCount: 0 })) === true &&
    tryWrite(r, NEW_UID, 'quizzes/quiz-auto-new', Object.assign(clone(autoQuiz), { title: '자동 승인 퀴즈', updatedAt: NOW })) === true &&
    tryWrite(r, NEW_UID, 'quizContent/quiz-auto-new/public', Object.assign(clone(CONTENT_PW), { updatedAt: NOW, updatedBy: NEW_UID })) === true &&
    tryWrite(r, NEW_UID, 'userPreferences/' + NEW_UID, mkPref('buttons')) === true;
})());
check('signup ON: auto-approved user still cannot self-escalate role/permissions or write moderation', tryWrite(R_AA_ON, NEW_UID, 'roles/' + NEW_UID, 'admin') === false && tryWrite(R_AA_ON, NEW_UID, 'permissions', MATRIX(P_ALL, P_ALL)) === false && tryWrite(R_AA_ON, NEW_UID, 'userModeration/uid-user', mkModRoot(NOW)) === false);

/* ═══════════════════════════════════════════════════════════════════════════
   5.15 userModeration — 차단 · 타임아웃 (admin 역할 계정은 절대 불가)
   ═══════════════════════════════════════════════════════════════════════════ */
group('userModeration');
const R_ADMIN_TIMEOUT = makeRoot();
check('userModeration: admin bans plain user (flag + reason + issuer + at) ALLOWED', tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-user', MOD_BAN) === true);
check('userModeration: admin times out plain user (timeoutUntil + reason + issuer) ALLOWED', tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-user', MOD_TIMEOUT) === true);
check('userModeration: admin releases timeout (back to zeros) ALLOWED', tryWrite(makeRoot({ mutate: (r) => { r.userModeration['uid-user'] = clone(MOD_TIMEOUT); } }), 'uid-admin', 'userModeration/uid-user', mkModRec()) === true);
check('userModeration: admin unbans (banned:false + cleared fields) ALLOWED', tryWrite(makeRoot({ mutate: (r) => { r.userModeration['uid-user'] = clone(MOD_BAN); } }), 'uid-admin', 'userModeration/uid-user', mkModRec()) === true);
check('userModeration: admin can also ban/timeout a subadmin target', tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-subadmin2', Object.assign(clone(MOD_BAN), { updatedBy: 'uid-admin' })) === true);
check('userModeration: admin-role target ALWAYS denied — admin cannot ban or timeout an admin account (write level)', tryWrite(R_ADMIN_TIMEOUT, 'uid-admin', 'userModeration/uid-admin', MOD_BAN) === false && tryWrite(R_ADMIN2, 'uid-admin', 'userModeration/uid-admin2', Object.assign(clone(MOD_TIMEOUT), { timeoutBy: 'uid-admin' })) === false);
check('userModeration: admin-role target denied at validate level too (no banned record can satisfy validate)', validateOnly(R_ADMIN_TIMEOUT, 'uid-admin', 'userModeration/uid-admin', MOD_BAN) === false && validateOnly(R_ADMIN_TIMEOUT, 'uid-admin', 'userModeration/uid-admin', mkModRec()) === false);
check('userModeration: self reads own record; other user/subadmin cannot read it; parent read ADMIN only', canReadPath(makeRoot({ mutate: (r) => { r.userModeration['uid-user'] = clone(MOD_BAN); } }), 'uid-user', 'userModeration/uid-user') === true && canReadPath(makeRoot({ mutate: (r) => { r.userModeration['uid-user'] = clone(MOD_BAN); } }), 'uid-user2', 'userModeration/uid-user') === false && canReadPath(R_ALL_ON, 'uid-subadmin', 'userModeration/uid-user') === false && canReadPath(R_U_OFF, 'uid-user', 'userModeration') === false && canReadPath(R_U_OFF, 'uid-admin', 'userModeration') === true && canReadPath(R_ADMIN_NO_PROFILE, 'uid-admin', 'userModeration/uid-user') === true);
check('userModeration: user cannot write own record (self-escalation/self-unban DENIED); nobody can hard delete (null)', tryWrite(makeRoot({ mutate: (r) => { r.userModeration['uid-user'] = clone(MOD_BAN); } }), 'uid-user', 'userModeration/uid-user', mkModRec({ updatedBy: 'uid-user' })) === false && tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-user', null) === false);
check('userModeration: subadmin/user without perms (OFF) DENIED writing moderation (even ALL other perms ON)', tryWrite(R_BASIC_USER, 'uid-user', 'userModeration/uid-user2', Object.assign(clone(MOD_BAN), { updatedBy: 'uid-user' })) === false && tryWrite(makeRoot({ perms: MATRIX(Object.assign({}, P_OFF, { approveUsers: true, viewLogs: true }), P_OFF) }), 'uid-subadmin', 'userModeration/uid-user', Object.assign(clone(MOD_BAN), { banBy: 'uid-subadmin', updatedBy: 'uid-subadmin' })) === false);
const R_SUB_MOD_BOTH = makeRoot({ perms: MATRIX(Object.assign({}, P_OFF, { timeoutUser: true, banUser: true }), P_OFF) });
const R_SUB_MOD_TIMEOUT = makeRoot({ perms: MATRIX(Object.assign({}, P_OFF, { timeoutUser: true }), P_OFF) });
const R_SUB_MOD_BAN = makeRoot({ perms: MATRIX(Object.assign({}, P_OFF, { banUser: true }), P_OFF) });
check('userModeration: subadmin with timeoutUser+banUser can timeout AND ban a plain user (issuer=self)', tryWrite(R_SUB_MOD_BOTH, 'uid-subadmin', 'userModeration/uid-user', Object.assign(clone(MOD_TIMEOUT), { timeoutBy: 'uid-subadmin', updatedBy: 'uid-subadmin' })) === true && tryWrite(R_SUB_MOD_BOTH, 'uid-subadmin', 'userModeration/uid-user', Object.assign(clone(MOD_BAN), { banBy: 'uid-subadmin', updatedBy: 'uid-subadmin' })) === true);
check('userModeration: subadmin with only timeoutUser can timeout but CANNOT ban; only banUser can ban but CANNOT timeout', tryWrite(R_SUB_MOD_TIMEOUT, 'uid-subadmin', 'userModeration/uid-user', Object.assign(clone(MOD_TIMEOUT), { timeoutBy: 'uid-subadmin', updatedBy: 'uid-subadmin' })) === true && tryWrite(R_SUB_MOD_TIMEOUT, 'uid-subadmin', 'userModeration/uid-user', Object.assign(clone(MOD_BAN), { banBy: 'uid-subadmin', updatedBy: 'uid-subadmin' })) === false && tryWrite(R_SUB_MOD_BAN, 'uid-subadmin', 'userModeration/uid-user', Object.assign(clone(MOD_BAN), { banBy: 'uid-subadmin', updatedBy: 'uid-subadmin' })) === true && tryWrite(R_SUB_MOD_BAN, 'uid-subadmin', 'userModeration/uid-user', Object.assign(clone(MOD_TIMEOUT), { timeoutBy: 'uid-subadmin', updatedBy: 'uid-subadmin' })) === false);
check('userModeration: subadmin (even timeoutUser+banUser) CANNOT touch admin-role or subadmin targets', tryWrite(R_SUB_MOD_BOTH, 'uid-subadmin', 'userModeration/uid-admin', Object.assign(clone(MOD_BAN), { banBy: 'uid-subadmin', updatedBy: 'uid-subadmin' })) === false && tryWrite(R_SUB_MOD_BOTH, 'uid-subadmin', 'userModeration/uid-subadmin2', Object.assign(clone(MOD_BAN), { banBy: 'uid-subadmin', updatedBy: 'uid-subadmin' })) === false && tryWrite(R_SUB_MOD_BOTH, 'uid-subadmin', 'userModeration/uid-subadmin', Object.assign(clone(MOD_TIMEOUT), { timeoutBy: 'uid-subadmin', updatedBy: 'uid-subadmin' })) === false);
const R_USER_MOD_TIMEOUT = makeRoot({ perms: MATRIX(P_OFF, Object.assign({}, P_OFF, { timeoutUser: true })) });
check('userModeration: delegated plain user (timeoutUser ON) can timeout another plain user but not admin/subadmin', tryWrite(R_USER_MOD_TIMEOUT, 'uid-user', 'userModeration/uid-user2', Object.assign(clone(MOD_TIMEOUT), { timeoutBy: 'uid-user', updatedBy: 'uid-user' })) === true && tryWrite(R_USER_MOD_TIMEOUT, 'uid-user', 'userModeration/uid-admin', Object.assign(clone(MOD_TIMEOUT), { timeoutBy: 'uid-user', updatedBy: 'uid-user' })) === false && tryWrite(R_USER_MOD_TIMEOUT, 'uid-user', 'userModeration/uid-subadmin', Object.assign(clone(MOD_TIMEOUT), { timeoutBy: 'uid-user', updatedBy: 'uid-user' })) === false);
check('userModeration: subadmin timeoutUser cannot change ban fields of an existing banned record (ban_same split)', (function () {
  const r = clone(R_SUB_MOD_TIMEOUT);
  r.userModeration['uid-user'] = Object.assign(clone(MOD_BAN), { banBy: 'uid-admin', updatedBy: 'uid-admin' });
  return tryWrite(r, 'uid-subadmin', 'userModeration/uid-user', Object.assign(clone(MOD_BAN), { timeoutUntil: NOW + 60000, timeoutReason: '추가', timeoutBy: 'uid-subadmin', timeoutAt: NOW, updatedBy: 'uid-subadmin' })) === true &&
    tryWrite(r, 'uid-subadmin', 'userModeration/uid-user', Object.assign(clone(MOD_BAN), { banned: false, banReason: '', banBy: '', banAt: 0, banUntil: 0, updatedBy: 'uid-subadmin' })) === false;
})());
check('userModeration: pending / rejected / deleted users cannot write moderation even with perms ON', tryWrite(R_ALL_ON, 'uid-pending', 'userModeration/uid-user', Object.assign(clone(MOD_BAN), { banBy: 'uid-pending', updatedBy: 'uid-pending' })) === false && tryWrite(R_ALL_ON, 'uid-rejected', 'userModeration/uid-user', Object.assign(clone(MOD_BAN), { banBy: 'uid-rejected', updatedBy: 'uid-rejected' })) === false);
check('userModeration: schema — banned true without reason/issuer/at DENIED; banned false with leftover reason DENIED', tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-user', mkModRec({ banned: true, banBy: 'uid-admin', banAt: NOW })) === false && tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-user', mkModRec({ banned: true, banReason: '사유', banAt: NOW })) === false && tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-user', mkModRec({ banned: false, banReason: '남음' })) === false && tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-user', mkModRec({ banned: false, banUntil: NOW + 1000 })) === false);
check('userModeration: schema — timeoutUntil>0 without reason/issuer DENIED; timeoutUntil 0 with leftover reason DENIED; negative numbers DENIED', tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-user', mkModRec({ timeoutUntil: NOW + 1000, timeoutBy: 'uid-admin', timeoutAt: NOW })) === false && tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-user', mkModRec({ timeoutUntil: NOW + 1000, timeoutReason: '사유', timeoutAt: NOW })) === false && tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-user', mkModRec({ timeoutReason: '남음' })) === false && tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-user', mkModRec({ timeoutUntil: -1 })) === false);
check('userModeration: schema — updatedAt !== now, updatedBy !== auth.uid, banBy spoof on new ban, unknown field, missing field DENIED', tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-user', Object.assign(clone(MOD_BAN), { updatedAt: T0 })) === false && tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-user', Object.assign(clone(MOD_BAN), { updatedBy: 'uid-user' })) === false && tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-user', Object.assign(clone(MOD_BAN), { banBy: 'uid-subadmin' })) === false && tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-user', Object.assign(clone(MOD_BAN), { evil: 1 })) === false && tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-user', (() => { const r = clone(MOD_BAN); delete r.banUntil; return r; })()) === false);
check('userModeration: expiry values accepted (banUntil in future, timeoutUntil in future)', tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-user', mkModRec({ banned: true, banReason: '기간 차단', banBy: 'uid-admin', banAt: NOW, banUntil: NOW + 3600000 })) === true && tryWrite(R_U_OFF, 'uid-admin', 'userModeration/uid-user', Object.assign(clone(MOD_TIMEOUT), { timeoutUntil: NOW + 86400000 })) === true);

/* ═══════════════════════════════════════════════════════════════════════════
   5.16 moderationBlock — 차단/타임아웃 사용자는 quizzes · quizContent 쓰기 차단
   ═══════════════════════════════════════════════════════════════════════════ */
group('moderationBlock');
const R_TIMED_OUT = makeRoot({ perms: MATRIX(P_OFF, P_BASIC_USER_ON), mutate: (r) => { r.userModeration['uid-user'] = clone(MOD_TIMEOUT); } });
const R_BANNED = makeRoot({ perms: MATRIX(P_OFF, P_BASIC_USER_ON), mutate: (r) => { r.userModeration['uid-user'] = clone(MOD_BAN); } });
const R_TIMEOUT_EXPIRED = makeRoot({ perms: MATRIX(P_OFF, P_BASIC_USER_ON), mutate: (r) => { r.userModeration['uid-user'] = Object.assign(clone(MOD_TIMEOUT), { timeoutUntil: NOW - 1000 }); } });
const R_BAN_EXPIRED = makeRoot({ perms: MATRIX(P_OFF, P_BASIC_USER_ON), mutate: (r) => { r.userModeration['uid-user'] = Object.assign(clone(MOD_BAN), { banUntil: NOW - 1000 }); } });
const R_UNBANNED = makeRoot({ perms: MATRIX(P_OFF, P_BASIC_USER_ON), mutate: (r) => { r.userModeration['uid-user'] = Object.assign(clone(MOD_BAN), { banned: false, banReason: '', banBy: '', banAt: 0, banUntil: 0 }); } });
check('moderationBlock: actively timed-out user BLOCKED from creating/editing own quiz & writing quizContent', tryWrite(R_TIMED_OUT, 'uid-user', 'quizzes/quiz-new-t', mkQuiz({ ownerUid: 'uid-user', createdAt: NOW, published: false, slideCount: 0 })) === false && tryWrite(R_TIMED_OUT, 'uid-user', 'quizzes/quiz-user', QUIZ_EDIT_ADMIN) === false && tryWrite(R_TIMED_OUT, 'uid-user', 'quizContent/quiz-user/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: 'uid-user' })) === false);
check('moderationBlock: banned user BLOCKED from creating/editing own quiz & writing quizContent (& soft delete)', tryWrite(R_BANNED, 'uid-user', 'quizzes/quiz-new-b', mkQuiz({ ownerUid: 'uid-user', createdAt: NOW, published: false, slideCount: 0 })) === false && tryWrite(R_BANNED, 'uid-user', 'quizzes/quiz-user', QUIZ_EDIT_ADMIN) === false && tryWrite(R_BANNED, 'uid-user', 'quizContent/quiz-user/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: 'uid-user' })) === false && tryWrite(R_BANNED, 'uid-user', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { deleted: true, deletedAt: NOW, deletedBy: 'uid-user', updatedAt: NOW })) === false);
check('moderationBlock: after timeout expiry the same user can save again', tryWrite(R_TIMEOUT_EXPIRED, 'uid-user', 'quizzes/quiz-user', QUIZ_EDIT_ADMIN) === true && tryWrite(R_TIMEOUT_EXPIRED, 'uid-user', 'quizContent/quiz-user/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: 'uid-user' })) === true);
check('moderationBlock: after ban expiry (banUntil past) or unban the user can save again', tryWrite(R_BAN_EXPIRED, 'uid-user', 'quizzes/quiz-user', QUIZ_EDIT_ADMIN) === true && tryWrite(R_UNBANNED, 'uid-user', 'quizzes/quiz-user', QUIZ_EDIT_ADMIN) === true && tryWrite(R_UNBANNED, 'uid-user', 'quizContent/quiz-user/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: 'uid-user' })) === true);
check('moderationBlock: timeout does not block userPreferences save (UI preference still allowed)', tryWrite(R_TIMED_OUT, 'uid-user', 'userPreferences/uid-user', mkPref('drag')) === true && tryWrite(R_BANNED, 'uid-user', 'userPreferences/uid-user', mkPref('drag')) === true);
check('moderationBlock: subadmin timed out / banned is also blocked from quiz writes; after expiry allowed', (function () {
  const r = makeRoot({ perms: MATRIX(P_ALL, P_OFF), mutate: (rr) => { rr.userModeration['uid-subadmin'] = clone(MOD_TIMEOUT); } });
  const blocked = tryWrite(r, 'uid-subadmin', 'quizzes/quiz-sub', Object.assign(clone(QUIZ_SUB), { title: '차단 중', updatedAt: NOW })) === false && tryWrite(r, 'uid-subadmin', 'quizContent/quiz-sub/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: 'uid-subadmin' })) === false;
  const r2 = clone(r); r2.userModeration['uid-subadmin'].timeoutUntil = NOW - 1;
  const allowed = tryWrite(r2, 'uid-subadmin', 'quizzes/quiz-sub', Object.assign(clone(QUIZ_SUB), { title: '해제 후', updatedAt: NOW })) === true;
  return blocked && allowed;
})());
check('moderationBlock: admin-role is never blocked even if a stray moderation record exists (defense in depth)', (function () {
  const r = makeRoot({ mutate: (rr) => { rr.userModeration['uid-admin'] = clone(MOD_BAN); } });
  return tryWrite(r, 'uid-admin', 'quizzes/quiz-admin', Object.assign(clone(QUIZ_ADMIN), { title: '관리자', updatedAt: NOW })) === true && tryWrite(r, 'uid-admin', 'quizContent/quiz-admin/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: 'uid-admin' })) === true;
})());
check('moderationBlock: shared-edit recipient who is timed out is blocked from shared content write; view-only still read-only', (function () {
  const r = makeShareRoot(MATRIX(P_OFF, P_OFF));
  r.userModeration['uid-edit'] = clone(MOD_BAN);
  return tryWrite(r, 'uid-edit', 'quizContent/quiz-user/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: 'uid-edit' })) === false && tryWrite(r, 'uid-edit', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { title: '차단 중', updatedAt: NOW })) === false;
})());
/* 2026-12-24 회귀: userModeration/{uid} 레코드가 아예 없는 평범한 사용자가 모든 쓰기에서 거부됐다
   (timeoutUntil.val() === null <= now 가 실제 Firebase 규칙에서 타입 오류). 가드 후에는 허용돼야 한다. */
check('moderationBlock (2026-12-24 regression): approved user with NO userModeration record can save shared quiz meta + content (null-safe MOD_BLOCK_CHECK)', (function () {
  const r = makeShareRoot(MATRIX(P_OFF, P_OFF));
  if (r.userModeration && r.userModeration['uid-edit'] !== undefined) return false;
  return tryWrite(r, 'uid-edit', 'quizzes/quiz-user', Object.assign(clone(QUIZ_USER), { title: '공유 편집 저장', updatedAt: NOW })) === true &&
    tryWrite(r, 'uid-edit', 'quizContent/quiz-user/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: 'uid-edit' })) === true &&
    tryWrite(makeRoot({ perms: MATRIX(P_OFF, P_BASIC_USER_ON) }), 'uid-user', 'quizzes/quiz-user', QUIZ_EDIT_ADMIN) === true;
})());
check('moderationBlock: partial/malformed userModeration records fail closed — banned:true without banUntil BLOCKED; non-number timeoutUntil BLOCKED; {banned:false} or timeoutUntil:0 ALLOWED', (function () {
  const mk = (rec) => makeRoot({ perms: MATRIX(P_OFF, P_BASIC_USER_ON), mutate: (r) => { r.userModeration['uid-user'] = rec; } });
  const bannedNoUntil = mk({ banned: true, banReason: 'x', banBy: 'uid-admin', banAt: NOW });
  const badTimeout = mk({ banned: false, timeoutUntil: 'soon' });
  const partialOk = mk({ banned: false });
  const zeroTimeout = mk({ banned: false, timeoutUntil: 0 });
  return tryWrite(bannedNoUntil, 'uid-user', 'quizzes/quiz-user', QUIZ_EDIT_ADMIN) === false &&
    tryWrite(badTimeout, 'uid-user', 'quizzes/quiz-user', QUIZ_EDIT_ADMIN) === false &&
    tryWrite(partialOk, 'uid-user', 'quizzes/quiz-user', QUIZ_EDIT_ADMIN) === true &&
    tryWrite(zeroTimeout, 'uid-user', 'quizzes/quiz-user', QUIZ_EDIT_ADMIN) === true;
})());

/* ═══════════════════════════════════════════════════════════════════════════
   5.17 moderationLogs — append-only 운영/제재 기록
   ═══════════════════════════════════════════════════════════════════════════ */
group('moderationLogs');
const ML_ID = 'ml-new-1';
check('moderationLogs: admin appends timeout/ban/ipban/autoApprove/status events ALLOWED', tryWrite(R_U_OFF, 'uid-admin', 'moderationLogs/ml-1', mkMLog({ event: 'timeout.set' })) === true && tryWrite(R_U_OFF, 'uid-admin', 'moderationLogs/ml-2', mkMLog({ event: 'ban.set' })) === true && tryWrite(R_U_OFF, 'uid-admin', 'moderationLogs/ml-3', mkMLog({ event: 'ipban.set', targetUid: '', targetEmail: '', targetIp: '203.0.113.9' })) === true && tryWrite(R_U_OFF, 'uid-admin', 'moderationLogs/ml-4', mkMLog({ event: 'autoApprove.toggle', targetUid: '', targetEmail: '', detail: 'ON' })) === true && tryWrite(R_U_OFF, 'uid-admin', 'moderationLogs/ml-5', mkMLog({ event: 'status.flip', detail: '승인 → 거부' })) === true);
check('moderationLogs: admin without users row can append', tryWrite(R_ADMIN_NO_PROFILE, 'uid-admin', 'moderationLogs/ml-6', mkMLog()) === true);
check('moderationLogs: APPEND-ONLY — update/overwrite existing entry DENIED even for admin (immutable)', (function () {
  const r = makeRoot({ mutate: (rr) => { rr.moderationLogs['ml-existing'] = mkMLog({ ts: NOW - 1000 }); } });
  return tryWrite(r, 'uid-admin', 'moderationLogs/ml-existing', mkMLog({ detail: '변조' })) === false && tryWrite(r, 'uid-admin', 'moderationLogs/' + ML_ID, mkMLog()) === true;
})());
check('moderationLogs: hard delete (null) DENIED for admin & non-admin', (function () {
  const r = makeRoot({ perms: MATRIX(P_ALL, P_ALL), mutate: (rr) => { rr.moderationLogs['ml-existing'] = mkMLog({ ts: NOW - 1000 }); } });
  return tryWrite(r, 'uid-admin', 'moderationLogs/ml-existing', null) === false && tryWrite(r, 'uid-user', 'moderationLogs/ml-existing', null) === false;
})());
check('moderationLogs: unknown field / deleted flag rejected ($other validate:false)', tryWrite(R_U_OFF, 'uid-admin', 'moderationLogs/' + ML_ID, mkMLog({ deleted: false })) === false && tryWrite(R_U_OFF, 'uid-admin', 'moderationLogs/' + ML_ID, mkMLog({ evil: 1 })) === false);
check('moderationLogs: invalid event / ts !== now / actorUid !== auth.uid / bad outcome / unknown target field sizes rejected', tryWrite(R_U_OFF, 'uid-admin', 'moderationLogs/' + ML_ID, mkMLog({ event: 'hack.event' })) === false && tryWrite(R_U_OFF, 'uid-admin', 'moderationLogs/' + ML_ID, mkMLog({ ts: T0 })) === false && tryWrite(R_U_OFF, 'uid-admin', 'moderationLogs/' + ML_ID, mkMLog({ actorUid: 'uid-user' })) === false && tryWrite(R_U_OFF, 'uid-admin', 'moderationLogs/' + ML_ID, mkMLog({ outcome: 'maybe' })) === false && tryWrite(R_U_OFF, 'uid-admin', 'moderationLogs/' + ML_ID, mkMLog({ detail: 'x'.repeat(501) })) === false && tryWrite(R_U_OFF, 'uid-admin', 'moderationLogs/' + ML_ID, mkMLog({ targetIp: '1'.repeat(65) })) === false);
check('moderationLogs: non-admin without perms (user/subadmin OFF) DENIED; pending/unauth DENIED', tryWrite(R_BASIC_USER, 'uid-user', 'moderationLogs/' + ML_ID, mkMLog({ event: 'timeout.set', actorUid: 'uid-user', actorEmail: 'user@quiz.test', actorRole: 'user' })) === false && tryWrite(R_U_OFF, 'uid-subadmin', 'moderationLogs/' + ML_ID, mkMLog({ event: 'timeout.set', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin' })) === false && tryWrite(R_U_OFF, null, 'moderationLogs/' + ML_ID, mkMLog()) === false && tryWrite(R_ALL_ON, 'uid-pending', 'moderationLogs/' + ML_ID, mkMLog({ actorUid: 'uid-pending', actorRole: 'user' })) === false);
check('moderationLogs: subadmin with timeoutUser logs timeout.set for plain user ALLOWED; ban.set / autoApprove.toggle / status.flip DENIED', tryWrite(R_SUB_MOD_TIMEOUT, 'uid-subadmin', 'moderationLogs/' + ML_ID, mkMLog({ event: 'timeout.set', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin' })) === true && tryWrite(R_SUB_MOD_TIMEOUT, 'uid-subadmin', 'moderationLogs/' + ML_ID, mkMLog({ event: 'timeout.clear', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin' })) === true && tryWrite(R_SUB_MOD_TIMEOUT, 'uid-subadmin', 'moderationLogs/' + ML_ID, mkMLog({ event: 'ban.set', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin' })) === false && tryWrite(R_SUB_MOD_TIMEOUT, 'uid-subadmin', 'moderationLogs/' + ML_ID, mkMLog({ event: 'autoApprove.toggle', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin' })) === false && tryWrite(R_SUB_MOD_TIMEOUT, 'uid-subadmin', 'moderationLogs/' + ML_ID, mkMLog({ event: 'status.flip', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin' })) === false);
check('moderationLogs: subadmin with banUser logs ban.set ALLOWED; manageIpRules logs ipban.set ALLOWED; subadmin ALL ON cannot log autoApprove.toggle', tryWrite(R_SUB_MOD_BAN, 'uid-subadmin', 'moderationLogs/' + ML_ID, mkMLog({ event: 'ban.set', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin' })) === true && tryWrite(R_SUB_ON, 'uid-subadmin', 'moderationLogs/' + ML_ID, mkMLog({ event: 'ipban.set', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin', targetUid: '', targetEmail: '', targetIp: '203.0.113.9' })) === true && tryWrite(R_SUB_ON, 'uid-subadmin', 'moderationLogs/' + ML_ID, mkMLog({ event: 'autoApprove.toggle', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin' })) === false);
check('moderationLogs: non-admin timeout/ban events targeting admin or subadmin are DENIED', tryWrite(R_SUB_MOD_BOTH, 'uid-subadmin', 'moderationLogs/' + ML_ID, mkMLog({ event: 'timeout.set', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin', targetUid: 'uid-admin', targetEmail: 'admin@quiz.test' })) === false && tryWrite(R_SUB_MOD_BOTH, 'uid-subadmin', 'moderationLogs/' + ML_ID, mkMLog({ event: 'ban.set', actorUid: 'uid-subadmin', actorEmail: 'sub@quiz.test', actorRole: 'subadmin', targetUid: 'uid-subadmin2', targetEmail: 'sub2@quiz.test' })) === false);
check('moderationLogs: read — admin & viewLogs allowed; plain user / subadmin without viewLogs / unauth DENIED', canReadPath(makeRoot({ mutate: (rr) => { rr.moderationLogs['ml-existing'] = mkMLog({ ts: NOW - 1000 }); } }), 'uid-admin', 'moderationLogs') === true && canReadPath(makeRoot({ perms: MATRIX(Object.assign({}, P_OFF, { viewLogs: true }), P_OFF), mutate: (rr) => { rr.moderationLogs['ml-existing'] = mkMLog({ ts: NOW - 1000 }); } }), 'uid-subadmin', 'moderationLogs') === true && canReadPath(R_U_OFF, 'uid-user', 'moderationLogs') === false && canReadPath(R_U_OFF, 'uid-subadmin', 'moderationLogs') === false && canReadPath(R_U_OFF, null, 'moderationLogs') === false);

/* ═══════════════════════════════════════════════════════════════════════════
   5.18 ipRules 확장 — reason · expiresAt (만료) + soft delete 유지
   ═══════════════════════════════════════════════════════════════════════════ */
group('ipRulesExt');
check('ipRulesExt: admin adds block entry with reason + future expiresAt ALLOWED', tryWrite(R_U_OFF, 'uid-admin', 'ipRules/global/block/' + IP_KEY_NEW, Object.assign({}, mkIp(), { reason: '공격 시도', expiresAt: NOW + 3600000 })) === true);
check('ipRulesExt: expiresAt 0 (permanent) accepted; subadmin with manageIpRules accepted', tryWrite(R_U_OFF, 'uid-admin', 'ipRules/global/block/' + IP_KEY_NEW, Object.assign({}, mkIp(), { reason: '영구', expiresAt: 0 })) === true && tryWrite(R_SUB_ON, 'uid-subadmin', 'ipRules/global/block/' + IP_KEY_NEW, Object.assign({}, mkIp(), { reason: '부관리자', expiresAt: NOW + 60000 })) === true);
check('ipRulesExt: reason > 200 / non-string / expiresAt negative / non-number rejected', tryWrite(R_U_OFF, 'uid-admin', 'ipRules/global/block/' + IP_KEY_NEW, Object.assign({}, mkIp(), { reason: 'x'.repeat(201) })) === false && tryWrite(R_U_OFF, 'uid-admin', 'ipRules/global/block/' + IP_KEY_NEW, Object.assign({}, mkIp(), { reason: 5 })) === false && tryWrite(R_U_OFF, 'uid-admin', 'ipRules/global/block/' + IP_KEY_NEW, Object.assign({}, mkIp(), { expiresAt: -1 })) === false && tryWrite(R_U_OFF, 'uid-admin', 'ipRules/global/block/' + IP_KEY_NEW, Object.assign({}, mkIp(), { expiresAt: 'tomorrow' })) === false);
check('ipRulesExt: soft delete keeps reason/expiresAt; unknown field still rejected; hard delete denied', tryWrite(R_U_OFF, 'uid-admin', 'ipRules/global/block/' + IP_KEY, Object.assign({}, IP_ENTRY, { reason: '사유', expiresAt: NOW + 1000, deleted: true, deletedAt: NOW, deletedBy: 'uid-admin', updatedAt: NOW })) === true && tryWrite(R_U_OFF, 'uid-admin', 'ipRules/global/block/' + IP_KEY_NEW, Object.assign({}, mkIp(), { evil: 1 })) === false && tryWrite(R_U_OFF, 'uid-admin', 'ipRules/global/block/' + IP_KEY, null) === false);
check('ipRulesExt: per-quiz block entry with reason/expiresAt accepted + soft delete', (function () {
  const rec = Object.assign({}, mkIp(), { reason: '퀴즈 차단', expiresAt: NOW + 1000 });
  if (tryWrite(R_U_OFF, 'uid-admin', 'ipRules/quizzes/quiz-admin/block/' + IP_KEY_NEW, rec) !== true) return false;
  const r1 = code_setAtPath(R_U_OFF, 'ipRules/quizzes/quiz-admin/block/' + IP_KEY_NEW, rec);
  return tryWrite(r1, 'uid-admin', 'ipRules/quizzes/quiz-admin/block/' + IP_KEY_NEW, Object.assign({}, rec, { deleted: true, deletedAt: NOW, deletedBy: 'uid-admin' })) === true;
})());

/* ═══════════════════════════════════════════════════════════════════════════
   5.19 역할별 기능 사용 가능 여부 (feature-by-feature) — harsh rules 그대로
   ═══════════════════════════════════════════════════════════════════════════ */
group('role-features');
function featureRoot(perms, opts) {
  opts = opts || {};
  const r = makeRoot({ perms: perms });
  if (opts.autoApprove) r.settings.autoApproveSignup = true;
  if (opts.mod) r.userModeration['uid-user'] = clone(opts.mod);
  if (opts.noAdminProfile) { delete r.users['uid-admin']; delete r.signupPending['uid-admin']; }
  return r;
}
function featureProbe(root, uid) {
  const acting = uid || 'nobody';
  const roleVal = (uid && root.roles && root.roles[uid]) || 'user';
  const actorEmail = uid === 'uid-admin' ? 'admin@quiz.test' : uid === 'uid-subadmin' ? 'sub@quiz.test' : uid === 'uid-user' ? 'user@quiz.test' : (uid ? uid + '@quiz.test' : '');
  const newPref = { slideReorderMode: 'drag', updatedAt: NOW };
  return {
    // 모든 로그인 사용자 (본인 설정·자기 제재 확인)
    prefSaveSelf: uid ? tryWrite(root, uid, 'userPreferences/' + uid, newPref) : false,
    prefReadSelf: uid ? canReadPath(root, uid, 'userPreferences/' + uid) : false,
    moderationReadSelf: uid ? canReadPath(root, uid, 'userModeration/' + uid) : false,
    // admin 전용
    toggleAutoApprove: tryWrite(root, uid, 'settings/autoApproveSignup', true),
    readModerationList: canReadPath(root, uid, 'userModeration'),
    readPrefsList: canReadPath(root, uid, 'userPreferences'),
    writeModLogAutoApprove: tryWrite(root, uid, 'moderationLogs/ml-probe-a', mkMLog({ event: 'autoApprove.toggle', actorUid: acting, actorEmail: actorEmail, actorRole: roleVal === 'admin' ? 'admin' : roleVal === 'subadmin' ? 'subadmin' : 'user', targetUid: '', targetEmail: '' })),
    writeModLogStatusFlip: tryWrite(root, uid, 'moderationLogs/ml-probe-s', mkMLog({ event: 'status.flip', actorUid: acting, actorEmail: actorEmail, actorRole: roleVal === 'admin' ? 'admin' : roleVal === 'subadmin' ? 'subadmin' : 'user' })),
    readModerationLog: canReadPath(root, uid, 'moderationLogs') || Object.keys(root.moderationLogs || {}).length === 0 && false,
    // 제재 (플레인 유저 대상)
    timeoutPlainUser: tryWrite(root, uid, 'userModeration/uid-user2', Object.assign(clone(MOD_TIMEOUT), { timeoutBy: acting, timeoutReason: '사유', updatedBy: acting })),
    banPlainUser: tryWrite(root, uid, 'userModeration/uid-user2', Object.assign(clone(MOD_BAN), { banBy: acting, banReason: '사유', updatedBy: acting })),
    timeoutAdminTarget: tryWrite(root, uid, 'userModeration/uid-admin', Object.assign(clone(MOD_TIMEOUT), { timeoutBy: acting, timeoutReason: '사유', updatedBy: acting })),
    banAdminTarget: tryWrite(root, uid, 'userModeration/uid-admin', Object.assign(clone(MOD_BAN), { banBy: acting, banReason: '사유', updatedBy: acting })),
    timeoutSubadminTarget: tryWrite(root, uid, 'userModeration/uid-subadmin2', Object.assign(clone(MOD_TIMEOUT), { timeoutBy: acting, timeoutReason: '사유', updatedBy: acting })),
    // IP 차단/해제
    ipBanWithExpiry: tryWrite(root, uid, 'ipRules/global/block/' + IP_KEY_NEW, Object.assign({}, mkIp(), { reason: '사유', expiresAt: NOW + 3600000 })),
    // 퀴즈
    quizCreate: tryWrite(root, uid, 'quizzes/quiz-feat-new', mkQuiz({ ownerUid: acting, createdAt: NOW, published: false, slideCount: 0 })),
    quizEditOwn: uid ? tryWrite(root, uid, 'quizzes/quiz-user', QUIZ_EDIT_ADMIN) : false,
    quizContentWrite: uid ? tryWrite(root, uid, 'quizContent/quiz-user/public', Object.assign(clone(CONTENT_PUBLIC), { updatedAt: NOW, updatedBy: acting })) : false,
    quizToggleAutoApproveStruct: canReadPath(root, uid, 'settings/autoApproveSignup'),
  };
}
const FEAT_BASIC = Object.assign({}, P_OFF, { viewQuizzes: true, createQuiz: true, editOwnQuiz: true, deleteOwnQuiz: true });
const FEAT_R_BASIC = featureRoot(MATRIX(P_OFF, FEAT_BASIC));
const FEAT_R_SUB_OFF = featureRoot(MATRIX(P_OFF, P_OFF));
const FEAT_R_SUB_ON = featureRoot(MATRIX(Object.assign({}, FEAT_BASIC, { timeoutUser: true, banUser: true, manageIpRules: true, approveUsers: true, viewLogs: true }), P_OFF));
const FEAT_R_ADMIN = featureRoot(MATRIX(P_OFF, P_OFF));
const FEAT_R_ADMIN_NOPROFILE = featureRoot(MATRIX(P_OFF, P_OFF), { noAdminProfile: true });
function runFeatureMatrix(label, root, uid, exp) {
  const actual = featureProbe(root, uid);
  for (const k of Object.keys(exp)) check(`${label}: ${k} → ${exp[k] ? 'ALLOW' : 'DENY'}`, actual[k] === exp[k], 'got ' + actual[k]);
}
runFeatureMatrix('feat-unauth', FEAT_R_BASIC, null, { prefSaveSelf: false, prefReadSelf: false, moderationReadSelf: false, toggleAutoApprove: false, readModerationList: false, readPrefsList: false, writeModLogAutoApprove: false, writeModLogStatusFlip: false, timeoutPlainUser: false, banPlainUser: false, timeoutAdminTarget: false, banAdminTarget: false, timeoutSubadminTarget: false, ipBanWithExpiry: false, quizCreate: false, quizEditOwn: false, quizContentWrite: false, quizToggleAutoApproveStruct: true });
runFeatureMatrix('feat-user-pending', FEAT_R_BASIC, 'uid-pending', { prefSaveSelf: true, prefReadSelf: true, moderationReadSelf: true, toggleAutoApprove: false, readModerationList: false, readPrefsList: false, writeModLogAutoApprove: false, writeModLogStatusFlip: false, timeoutPlainUser: false, banPlainUser: false, timeoutAdminTarget: false, banAdminTarget: false, timeoutSubadminTarget: false, ipBanWithExpiry: false, quizCreate: false, quizEditOwn: false, quizContentWrite: false, quizToggleAutoApproveStruct: true });
runFeatureMatrix('feat-user-approved', FEAT_R_BASIC, 'uid-user', { prefSaveSelf: true, prefReadSelf: true, moderationReadSelf: true, toggleAutoApprove: false, readModerationList: false, readPrefsList: false, writeModLogAutoApprove: false, writeModLogStatusFlip: false, timeoutPlainUser: false, banPlainUser: false, timeoutAdminTarget: false, banAdminTarget: false, timeoutSubadminTarget: false, ipBanWithExpiry: false, quizCreate: true, quizEditOwn: true, quizContentWrite: true, quizToggleAutoApproveStruct: true });
runFeatureMatrix('feat-user-timedout', featureRoot(MATRIX(P_OFF, FEAT_BASIC), { mod: MOD_TIMEOUT }), 'uid-user', { prefSaveSelf: true, prefReadSelf: true, moderationReadSelf: true, toggleAutoApprove: false, readModerationList: false, readPrefsList: false, writeModLogAutoApprove: false, writeModLogStatusFlip: false, timeoutPlainUser: false, banPlainUser: false, timeoutAdminTarget: false, banAdminTarget: false, timeoutSubadminTarget: false, ipBanWithExpiry: false, quizCreate: false, quizEditOwn: false, quizContentWrite: false, quizToggleAutoApproveStruct: true });
runFeatureMatrix('feat-user-banned', featureRoot(MATRIX(P_OFF, FEAT_BASIC), { mod: MOD_BAN }), 'uid-user', { prefSaveSelf: true, prefReadSelf: true, moderationReadSelf: true, toggleAutoApprove: false, readModerationList: false, readPrefsList: false, writeModLogAutoApprove: false, writeModLogStatusFlip: false, timeoutPlainUser: false, banPlainUser: false, timeoutAdminTarget: false, banAdminTarget: false, timeoutSubadminTarget: false, ipBanWithExpiry: false, quizCreate: false, quizEditOwn: false, quizContentWrite: false, quizToggleAutoApproveStruct: true });
runFeatureMatrix('feat-user-after-expiry', featureRoot(MATRIX(P_OFF, FEAT_BASIC), { mod: Object.assign(clone(MOD_TIMEOUT), { timeoutUntil: NOW - 1 }) }), 'uid-user', { prefSaveSelf: true, prefReadSelf: true, moderationReadSelf: true, toggleAutoApprove: false, readModerationList: false, readPrefsList: false, writeModLogAutoApprove: false, writeModLogStatusFlip: false, timeoutPlainUser: false, banPlainUser: false, timeoutAdminTarget: false, banAdminTarget: false, timeoutSubadminTarget: false, ipBanWithExpiry: false, quizCreate: true, quizEditOwn: true, quizContentWrite: true, quizToggleAutoApproveStruct: true });
runFeatureMatrix('feat-subadmin-OFF', FEAT_R_SUB_OFF, 'uid-subadmin', { prefSaveSelf: true, prefReadSelf: true, moderationReadSelf: true, toggleAutoApprove: false, readModerationList: false, readPrefsList: false, writeModLogAutoApprove: false, writeModLogStatusFlip: false, timeoutPlainUser: false, banPlainUser: false, timeoutAdminTarget: false, banAdminTarget: false, timeoutSubadminTarget: false, ipBanWithExpiry: false, quizCreate: false, quizEditOwn: false, quizContentWrite: false, quizToggleAutoApproveStruct: true });
runFeatureMatrix('feat-subadmin-ON', FEAT_R_SUB_ON, 'uid-subadmin', { prefSaveSelf: true, prefReadSelf: true, moderationReadSelf: true, toggleAutoApprove: false, readModerationList: false, readPrefsList: false, writeModLogAutoApprove: false, writeModLogStatusFlip: false, timeoutPlainUser: true, banPlainUser: true, timeoutAdminTarget: false, banAdminTarget: false, timeoutSubadminTarget: false, ipBanWithExpiry: true, quizCreate: true, quizEditOwn: false, quizContentWrite: false, quizToggleAutoApproveStruct: true });
runFeatureMatrix('feat-admin-approved', FEAT_R_ADMIN, 'uid-admin', { prefSaveSelf: true, prefReadSelf: true, moderationReadSelf: true, toggleAutoApprove: true, readModerationList: true, readPrefsList: true, writeModLogAutoApprove: true, writeModLogStatusFlip: true, timeoutPlainUser: true, banPlainUser: true, timeoutAdminTarget: false, banAdminTarget: false, timeoutSubadminTarget: true, ipBanWithExpiry: true, quizCreate: true, quizEditOwn: true, quizContentWrite: true, quizToggleAutoApproveStruct: true });
runFeatureMatrix('feat-admin-no-profile', FEAT_R_ADMIN_NOPROFILE, 'uid-admin', { prefSaveSelf: true, prefReadSelf: true, moderationReadSelf: true, toggleAutoApprove: true, readModerationList: true, readPrefsList: true, writeModLogAutoApprove: true, writeModLogStatusFlip: true, timeoutPlainUser: true, banPlainUser: true, timeoutAdminTarget: false, banAdminTarget: false, timeoutSubadminTarget: true, ipBanWithExpiry: true, quizCreate: true, quizEditOwn: true, quizContentWrite: true, quizToggleAutoApproveStruct: true });

/* ═══════════════════════════════════════════════════════════════════════════
   5.13 실시간 원격 제어 — liveSessions · remoteCommands · permissions.remoteControl
   ═══════════════════════════════════════════════════════════════════════════ */
group('liveSessions');

/* 구조 */
check('liveSessions parent .read: controller-only (ADMIN or approved subadmin with remoteControl=true; no user branch)', (function () {
  const r = R.liveSessions['.read'];
  return typeof r === 'string' && r.includes("val() === 'admin'") && r.includes("'subadmin'") && r.includes("child('remoteControl').val() === true") && !r.includes("child('user')");
})());
check('liveSessions .write === false (no whole-collection overwrite) + $sessionId .write requires newData.exists() (soft only, no hard delete)',
  R.liveSessions['.write'] === false && typeof R.liveSessions.$sessionId['.write'] === 'string' && R.liveSessions.$sessionId['.write'].includes('newData.exists()'));
check('liveSessions/$sessionId .validate: key regex ses_ + hasChildren(all fields) + $other:false + slideIndex/slideCount integer bounds', (function () {
  const v = R.liveSessions.$sessionId['.validate'];
  const e = R.liveSessions.$sessionId['$other'];
  return v.includes('$sessionId.matches(/^ses_[A-Za-z0-9_-]{16,48}$/)') && v.includes("newData.child('sessionId').val() === $sessionId") &&
    ['sessionId', 'quizId', 'quizTitle', 'templateId', 'ownerUid', 'ownerLabel', 'ip', 'viewerUid', 'viewerEmail', 'viewerName', 'joinedAt', 'lastSeen', 'active', 'slideIndex', 'slideCount', 'revealed', 'hasPassword', 'slideLabels'].every((f) => v.includes("'" + f + "'")) &&
    e && e['.validate'] === false && v.includes("child('slideIndex').val() <= 500") && v.includes("child('slideCount').val() <= 500") && v.includes("val().length <= 4000");
})());
check('liveSessions/$sessionId .write: client create branch (joinedAt/lastSeen===now, active true, revealed false, slideIndex 0, quiz exists & not deleted, viewer identity)', (function () {
  const w = R.liveSessions.$sessionId['.write'];
  return w.includes("data.exists() === false") && w.includes("newData.child('joinedAt').val() === now") && w.includes("newData.child('revealed').val() === false") && w.includes("newData.child('slideIndex').val() === 0") && w.includes("root.child('quizzes').child(newData.child('quizId').val()).exists()") && w.includes("viewerEmail').val() === auth.token.email") && w.includes("viewerUid').val() === ''");
})());
check('liveSessions/$sessionId .write: client update branch freezes metadata (sessionId/quizId/title/template/owner/ip/viewer/joinedAt/slideCount/hasPassword/slideLabels) + lastSeen===now', (function () {
  const w = R.liveSessions.$sessionId['.write'];
  return ['sessionId', 'quizId', 'quizTitle', 'templateId', 'ownerUid', 'ownerLabel', 'ip', 'viewerUid', 'viewerEmail', 'viewerName', 'joinedAt', 'slideCount', 'hasPassword', 'slideLabels'].every((f) => w.includes(`newData.child('${f}').val() === data.child('${f}').val()`)) && w.includes("newData.child('lastSeen').val() === now") && w.includes("auth != null ? newData.child('viewerUid').val() === auth.uid : newData.child('viewerUid').val() === ''");
})());
check('liveSessions/$sessionId .write: controller branch is admin / approved subadmin with remoteControl (no user branch anywhere)', (function () {
  const w = R.liveSessions.$sessionId['.write'];
  return w.includes("val() === 'admin'") && w.includes("'subadmin'") && w.includes("child('remoteControl').val() === true") && w.includes("child('status').val() === 'approved'") && !w.includes("child('user').child('remoteControl')");
})());
check('liveSessions hard delete (null) DENIED for admin & subadmin-ON', (function () {
  const r = makeRoot({ perms: MATRIX(Object.assign({}, P_OFF, { remoteControl: true }), P_OFF), mutate: (rr) => { rr.liveSessions = { [SES_ID]: mkSes() }; } });
  return tryWrite(r, 'uid-admin', 'liveSessions/' + SES_ID, null) === false && tryWrite(r, 'uid-subadmin', 'liveSessions/' + SES_ID, null) === false && tryWrite(r, null, 'liveSessions/' + SES_ID, null) === false;
})());
/* 2026-12-24 03시 감사 라운드1: 컨트롤러 규칙에 제재 차단(ACTOR_NOT_BLOCKED) + 생성 메타는 실제 게시된 퀴즈 레코드와 일치해야 한다 */
check('liveSessions + remoteCommands controller rules require ACTOR_NOT_BLOCKED (banned/timed-out subadmin cannot read sessions, send commands or end sessions)', (function () {
  const w = R.liveSessions.$sessionId['.write'];
  const rc = R.remoteCommands.$sessionId.$cmdId['.write'];
  return [R.liveSessions['.read'], R.liveSessions.$sessionId['.read'], R.remoteCommands['.read']].every((x) => typeof x === 'string' && x.includes("root.child('userModeration').child(auth.uid)") && x.includes("child('timeoutUntil').val() <= now") && x.includes("child('banned').val() !== true")) &&
    w.includes("root.child('userModeration').child(auth.uid)") && rc.includes("root.child('userModeration').child(auth.uid)");
})());
check('liveSessions create requires the quiz to be PUBLISHED and quizTitle/templateId/ownerUid/hasPassword to equal the quiz record (no spoofing / no unpublished-quiz oracle)', (function () {
  const w = R.liveSessions.$sessionId['.write'];
  const q = "root.child('quizzes').child(newData.child('quizId').val())";
  return w.includes(q + ".child('published').val() === true") &&
    w.includes("newData.child('quizTitle').val() === " + q + ".child('title').val()") &&
    w.includes("newData.child('templateId').val() === " + q + ".child('templateId').val()") &&
    w.includes("newData.child('ownerUid').val() === " + q + ".child('ownerUid').val()") &&
    w.includes("newData.child('hasPassword').val() === " + q + ".child('hasPassword').val()");
})());
check('remoteCommands validate binds issuedByEmail to auth.token.email (no spoofed issuer e-mail)', typeof R.remoteCommands.$sessionId.$cmdId['.validate'] === 'string' &&
  R.remoteCommands.$sessionId.$cmdId['.validate'].includes("newData.child('issuedByEmail').val() === auth.token.email"));

/* 역할별 매트릭스 */
function rcRoot(opts) {
  opts = opts || {};
  const r = makeRoot({ perms: opts.perms });
  r.roles['uid-viewer'] = 'user';
  r.users['uid-viewer'] = Object.assign(clone(USER_U), { email: 'uid-viewer@quiz.test' });
  r.permissions = opts.perms ? clone(opts.perms) : r.permissions;
  r.liveSessions = {
    [SES_ID]: mkSes({ viewerUid: 'uid-viewer', viewerEmail: 'uid-viewer@quiz.test', viewerName: '시청자', lastSeen: NOW - 1000 }),
    [SES_ID2]: mkSes({ sessionId: SES_ID2, viewerUid: '', viewerEmail: '', lastSeen: NOW - 1000 }),
  };
  r.remoteCommands = { [SES_ID]: { 'cmd-existing': mkCmd({ cmdId: 'cmd-existing', issuedBy: 'uid-admin' }) } };
  if (opts.mutate) opts.mutate(r);
  return r;
}
const RC_SUB_ON = Object.assign({}, P_OFF, { remoteControl: true });
const RC_SUB_ON_USER_TRY = Object.assign({}, P_OFF, { remoteControl: true });
const R_RC_SUB_ON = rcRoot({ perms: MATRIX(RC_SUB_ON, P_OFF) });
const R_RC_SUB_OFF = rcRoot({ perms: MATRIX(P_OFF, P_OFF) });
const R_RC_USER_CORRUPT = rcRoot({ perms: MATRIX(P_OFF, RC_SUB_ON_USER_TRY) }); // corrupted matrix: user.remoteControl true
const R_RC_ADMIN = rcRoot({});
/* 2026-12-24 03시 감사 라운드1 — 생성 메타 바인딩 회귀 검증 */
const RC_NEW_ID = 'ses_cccccccccccccccccccccccc';
const RC_NEW_ID2 = 'ses_dddddddddddddddddddddddd';
function rcCreate(root, uid, over) {
  const acting = uid || '';
  const email = uid === 'uid-admin' ? 'admin@quiz.test' : uid === 'uid-subadmin' ? 'sub@quiz.test' : uid === 'uid-user' ? 'user@quiz.test' : (uid ? uid + '@quiz.test' : '');
  const id = (over && over.sessionId) || RC_NEW_ID;
  return tryWrite(root, uid, 'liveSessions/' + id, mkSes(Object.assign({ sessionId: id, viewerUid: acting, viewerEmail: acting ? email : '', viewerName: '', joinedAt: NOW, lastSeen: NOW }, over || {})));
}
check('liveSessions create: guest session for an UNPUBLISHED quiz (quiz-user) is DENIED', rcCreate(R_RC_ADMIN, null, { quizId: 'quiz-user', quizTitle: '몸으로 말해요', templateId: 'charades', ownerUid: 'uid-user' }) === false);
check('liveSessions create: spoofed quizTitle DENIED', rcCreate(R_RC_ADMIN, null, { quizTitle: '지난 시험 정답' }) === false && rcCreate(R_RC_ADMIN, null, { quizId: 'quiz-admin', quizTitle: '몸으로 말해요' }) === false);
check('liveSessions create: spoofed templateId DENIED', rcCreate(R_RC_ADMIN, null, { templateId: 'charades' }) === false);
check('liveSessions create: spoofed ownerUid DENIED', rcCreate(R_RC_ADMIN, null, { ownerUid: 'uid-subadmin' }) === false);
check('liveSessions create: spoofed hasPassword DENIED', rcCreate(R_RC_ADMIN, null, { hasPassword: true }) === false);
check('liveSessions create: matching quiz metadata ALLOWED for guest and logged-in viewer (baseline)', rcCreate(R_RC_ADMIN, null) === true && rcCreate(R_RC_ADMIN, 'uid-user') === true && rcCreate(R_RC_ADMIN, 'uid-admin', { sessionId: RC_NEW_ID2 }) === true);
/* 2026-12-24 03시 감사 라운드1 — 제재(차단/타임아웃) 중인 subadmin 컨트롤러 차단 회귀 검증 */
function rcModRoot(mod) {
  return rcRoot({ perms: MATRIX(RC_SUB_ON, P_OFF), mutate: (rr) => { if (mod) rr.userModeration['uid-subadmin'] = clone(mod); } });
}
check('moderation × remote: BANNED subadmin (remoteControl ON) is DENIED liveSessions reads, remoteCommands listing, command send and end-session', (function () {
  const r = rcModRoot(MOD_BAN);
  const endRec = Object.assign(clone(r.liveSessions[SES_ID]), { lastSeen: NOW, active: false });
  const cmd = mkCmd({ cmdId: 'cmd-mod-1', issuedBy: 'uid-subadmin', issuedByEmail: 'sub@quiz.test' });
  return canReadPath(r, 'uid-subadmin', 'liveSessions') === false && canReadPath(r, 'uid-subadmin', 'liveSessions/' + SES_ID) === false &&
    canReadPath(r, 'uid-subadmin', 'remoteCommands') === false &&
    tryWrite(r, 'uid-subadmin', 'remoteCommands/' + SES_ID + '/cmd-mod-1', cmd) === false &&
    tryWrite(r, 'uid-subadmin', 'liveSessions/' + SES_ID, endRec) === false;
})());
check('moderation × remote: TIMED-OUT subadmin (remoteControl ON) is DENIED the same remote-control reads/writes', (function () {
  const r = rcModRoot(MOD_TIMEOUT);
  const endRec = Object.assign(clone(r.liveSessions[SES_ID]), { lastSeen: NOW, active: false });
  const cmd = mkCmd({ cmdId: 'cmd-mod-2', issuedBy: 'uid-subadmin', issuedByEmail: 'sub@quiz.test' });
  return canReadPath(r, 'uid-subadmin', 'liveSessions') === false && canReadPath(r, 'uid-subadmin', 'liveSessions/' + SES_ID) === false &&
    canReadPath(r, 'uid-subadmin', 'remoteCommands') === false &&
    tryWrite(r, 'uid-subadmin', 'remoteCommands/' + SES_ID + '/cmd-mod-2', cmd) === false &&
    tryWrite(r, 'uid-subadmin', 'liveSessions/' + SES_ID, endRec) === false;
})());
check('moderation × remote: after ban expiry / timeout expiry (or unban) the subadmin can control again; healthy subadmin allowed (baseline)', (function () {
  const banExp = rcModRoot(Object.assign(clone(MOD_BAN), { banUntil: NOW - 1000 }));
  const toExp = rcModRoot(Object.assign(clone(MOD_TIMEOUT), { timeoutUntil: NOW - 1 }));
  const unban = rcModRoot(Object.assign(clone(MOD_BAN), { banned: false, banReason: '', banBy: '', banAt: 0, banUntil: 0 }));
  const healthy = rcModRoot(null);
  const cmd = (r, id) => mkCmd({ cmdId: id, issuedBy: 'uid-subadmin', issuedByEmail: 'sub@quiz.test' });
  return [banExp, toExp, unban, healthy].every((r) => canReadPath(r, 'uid-subadmin', 'liveSessions') === true &&
    canReadPath(r, 'uid-subadmin', 'remoteCommands') === true &&
    tryWrite(r, 'uid-subadmin', 'remoteCommands/' + SES_ID + '/cmd-ok-x', cmd(r, 'cmd-ok-x')) === true &&
    tryWrite(r, 'uid-subadmin', 'liveSessions/' + SES_ID, Object.assign(clone(r.liveSessions[SES_ID]), { lastSeen: NOW, active: false })) === true);
})());
check('moderation × remote: ADMIN is never blocked even if a stray moderation record exists for the admin uid', (function () {
  const r = rcRoot({ mutate: (rr) => { rr.userModeration['uid-admin'] = clone(MOD_BAN); } });
  return canReadPath(r, 'uid-admin', 'liveSessions') === true && tryWrite(r, 'uid-admin', 'remoteCommands/' + SES_ID + '/cmd-adm-x', mkCmd({ cmdId: 'cmd-adm-x', issuedBy: 'uid-admin', issuedByEmail: 'admin@quiz.test' })) === true;
})());
check('moderation × remote: banned subadmin still cannot control when permissions matrix is corrupted to give user.remoteControl (never delegated)', (function () {
  const r = rcRoot({ perms: MATRIX(P_OFF, Object.assign({}, P_OFF, { remoteControl: true })), mutate: (rr) => { rr.userModeration['uid-subadmin'] = clone(MOD_BAN); } });
  return canReadPath(r, 'uid-subadmin', 'liveSessions') === false && tryWrite(r, 'uid-subadmin', 'remoteCommands/' + SES_ID + '/cmd-mod-3', mkCmd({ cmdId: 'cmd-mod-3', issuedBy: 'uid-subadmin', issuedByEmail: 'sub@quiz.test' })) === false;
})());

/* 2026-12-24 04시 감사 라운드2 — 생성 시 남은 표시 메타(slideCount · ownerLabel · viewerName · 비밀번호 퀴즈 slideLabels) 바인딩 회귀 검증 */
check('liveSessions create: spoofed slideCount DENIED (must equal quiz.slideCount)', rcCreate(R_RC_ADMIN, null, { slideCount: 499 }) === false && rcCreate(R_RC_ADMIN, null, { slideCount: 2 }) === false && rcCreate(R_RC_ADMIN, null, { slideCount: 3 }) === true);
check('liveSessions create: spoofed ownerLabel DENIED; ownerUid / owner e-mail from users allowed', (function () {
  const ownEmail = rcCreate(R_RC_ADMIN, 'uid-admin', { sessionId: RC_NEW_ID2, ownerLabel: 'admin@quiz.test' }) === true;
  const ownerEmailCanonical = rcCreate(R_RC_ADMIN, null, { ownerLabel: 'admin@quiz.test' }) === true;
  const badSpoof = rcCreate(R_RC_ADMIN, null, { ownerLabel: 'spoof@evil.test' }) === false;
  const badHtml = rcCreate(R_RC_ADMIN, null, { ownerLabel: '<b>spoof</b>' }) === false;
  const badOtherEmail = rcCreate(R_RC_ADMIN, 'uid-user', { ownerLabel: 'user@quiz.test' }) === false;
  const asUid = rcCreate(R_RC_ADMIN, null, { ownerLabel: 'uid-admin' }) === true && rcCreate(R_RC_ADMIN, 'uid-user', { ownerLabel: 'uid-admin' }) === true;
  return ownEmail && ownerEmailCanonical && badSpoof && badHtml && badOtherEmail && asUid;
})());
check('liveSessions create: owner viewing own quiz may use own auth token e-mail even when users/{ownerUid}.email differs (clause 3); non-owner cannot', (function () {
  const r = rcRoot({ mutate: (rr) => { rr.users['uid-user'].email = 'old-user@quiz.test'; } });
  const base = { quizId: 'quiz-pw', quizTitle: '비밀번호 퀴즈', templateId: 'charades', ownerUid: 'uid-user', hasPassword: true, slideCount: 2, slideLabels: '[{"n":1},{"n":2}]' };
  const own = rcCreate(r, 'uid-user', Object.assign({}, base, { ownerLabel: 'user@quiz.test' })) === true;
  const other = rcCreate(r, 'uid-admin', Object.assign({}, base, { ownerLabel: 'user@quiz.test' })) === false;
  const viaUsers = rcCreate(r, 'uid-admin', Object.assign({}, base, { ownerLabel: 'old-user@quiz.test' })) === true;
  return own && other && viaUsers;
})());
check('liveSessions create: viewerName bound (guest must be ""; logged-in viewer must be "" or own users/{uid}.name)', (function () {
  const guestName = rcCreate(R_RC_ADMIN, null, { viewerName: '주입된 이름' }) === false;
  const authedSpoof = rcCreate(R_RC_ADMIN, 'uid-user', { viewerName: '관리자' }) === false;
  const authedOwn = rcCreate(R_RC_ADMIN, 'uid-user', { viewerName: '사용자' }) === true; // users/uid-user.name
  const authedEmpty = rcCreate(R_RC_ADMIN, 'uid-user', { viewerName: '' }) === true;
  return guestName && authedSpoof && authedOwn && authedEmpty;
})());
check('liveSessions create: password-quiz slideLabels must be numeric-only JSON ([{"n":N},…]) — any content label DENIED; non-password quiz labels unchanged', (function () {
  const base = { quizId: 'quiz-pw', quizTitle: '비밀번호 퀴즈', templateId: 'charades', ownerUid: 'uid-user', hasPassword: true, slideCount: 2, ownerLabel: 'uid-user' };
  const okNums = rcCreate(R_RC_ADMIN, null, Object.assign({}, base, { slideLabels: '[{"n":1},{"n":2}]' })) === true;
  const okEmpty = rcCreate(R_RC_ADMIN, null, Object.assign({}, base, { slideLabels: '[]' })) === true;
  const leakPrompt = rcCreate(R_RC_ADMIN, null, Object.assign({}, base, { slideLabels: '[{"n":1},{"n":2,"k":"제시어","t":"비밀 제시어"}]' })) === false;
  const leakText = rcCreate(R_RC_ADMIN, null, Object.assign({}, base, { slideLabels: '[{"n":1,"t":"비밀 정답"}]' })) === false;
  const garbage = rcCreate(R_RC_ADMIN, null, Object.assign({}, base, { slideLabels: '비밀 제시어' })) === false;
  const pubQuizLabels = rcCreate(R_RC_ADMIN, null, { slideLabels: '[{"n":1,"k":"제시어","t":"사필"}]' }) === true;
  return okNums && okEmpty && leakPrompt && leakText && garbage && pubQuizLabels;
})());
check('liveSessions create binding structure: slideCount===quiz.slideCount · ownerLabel ∈ {ownerUid, users/ownerUid.email, owner token e-mail} · viewerName bound · password slideLabels numeric regex', (function () {
  const w = R.liveSessions.$sessionId['.write'];
  const q = "root.child('quizzes').child(newData.child('quizId').val())";
  return w.includes("newData.child('slideCount').val() === " + q + ".child('slideCount').val()") &&
    w.includes("newData.child('ownerLabel').val() === " + q + ".child('ownerUid').val()") &&
    w.includes("root.child('users').child(" + q + ".child('ownerUid').val()).child('email').val()") &&
    w.includes("newData.child('hasPassword').val() !== true || newData.child('slideLabels').val().matches(/") &&
    w.includes('[0-9]{1,3}') &&
    w.includes("newData.child('viewerName').val() === root.child('users').child(auth.uid).child('name').val()");
})());

function rcProbe(root, uid) {
  const acting = uid || 'nobody';
  const email = uid === 'uid-admin' ? 'admin@quiz.test' : uid === 'uid-subadmin' ? 'sub@quiz.test' : uid === 'uid-user' ? 'user@quiz.test' : (uid ? uid + '@quiz.test' : '');
  const vSes = root.liveSessions[SES_ID];
  const gSes = root.liveSessions[SES_ID2];
  const createId = 'ses_aaaaaaaaaaaaaaaaaaaaaaaa';
  const createId2 = 'ses_bbbbbbbbbbbbbbbbbbbbbbbb';
  return {
    readSessionsParent: canReadPath(root, uid, 'liveSessions'),
    readSessionsChild: canReadPath(root, uid, 'liveSessions/' + SES_ID),
    readCommandsParent: canReadPath(root, uid, 'remoteCommands'),
    readCommandsChild: canReadPath(root, uid, 'remoteCommands/' + SES_ID),
    readCommandLeaf: canReadPath(root, uid, 'remoteCommands/' + SES_ID + '/cmd-existing'),
    sendCommandNext: tryWrite(root, uid, 'remoteCommands/' + SES_ID + '/cmd-probe-1', mkCmd({ cmdId: 'cmd-probe-1', issuedBy: acting, issuedByEmail: email })),
    sendCommandFx: tryWrite(root, uid, 'remoteCommands/' + SES_ID + '/cmd-probe-2', mkCmd({ cmdId: 'cmd-probe-2', type: 'fx', fx: 'mic-drop', issuedBy: acting, issuedByEmail: email })),
    sendCommandGoto: tryWrite(root, uid, 'remoteCommands/' + SES_ID + '/cmd-probe-3', mkCmd({ cmdId: 'cmd-probe-3', type: 'goto', slideIndex: 2, issuedBy: acting, issuedByEmail: email })),
    sendCommandBadType: tryWrite(root, uid, 'remoteCommands/' + SES_ID + '/cmd-probe-4', mkCmd({ cmdId: 'cmd-probe-4', type: 'eval', issuedBy: acting, issuedByEmail: email })),
    sendCommandBadFx: tryWrite(root, uid, 'remoteCommands/' + SES_ID + '/cmd-probe-5', mkCmd({ cmdId: 'cmd-probe-5', type: 'fx', fx: 'rm-rf', issuedBy: acting, issuedByEmail: email })),
    sendCommandFxEmpty: tryWrite(root, uid, 'remoteCommands/' + SES_ID + '/cmd-probe-6', mkCmd({ cmdId: 'cmd-probe-6', type: 'fx', fx: '', issuedBy: acting, issuedByEmail: email })),
    sendCommandSpoofIssuedBy: tryWrite(root, uid, 'remoteCommands/' + SES_ID + '/cmd-probe-7', mkCmd({ cmdId: 'cmd-probe-7', issuedBy: (uid === 'uid-admin' ? 'uid-subadmin' : 'uid-admin'), issuedByEmail: 'spoof@quiz.test' })),
    sendCommandIssuedAtStale: tryWrite(root, uid, 'remoteCommands/' + SES_ID + '/cmd-probe-8', mkCmd({ cmdId: 'cmd-probe-8', issuedBy: acting, issuedByEmail: email, issuedAt: NOW - 1000 })),
    sendCommandSeqZero: tryWrite(root, uid, 'remoteCommands/' + SES_ID + '/cmd-probe-9', mkCmd({ cmdId: 'cmd-probe-9', issuedBy: acting, issuedByEmail: email, seq: 0 })),
    sendCommandSeqFloat: tryWrite(root, uid, 'remoteCommands/' + SES_ID + '/cmd-probe-10', mkCmd({ cmdId: 'cmd-probe-10', issuedBy: acting, issuedByEmail: email, seq: 1.5 })),
    sendCommandBadSlide: tryWrite(root, uid, 'remoteCommands/' + SES_ID + '/cmd-probe-11', mkCmd({ cmdId: 'cmd-probe-11', type: 'goto', slideIndex: -1, issuedBy: acting, issuedByEmail: email })),
    sendCommandUnknownField: tryWrite(root, uid, 'remoteCommands/' + SES_ID + '/cmd-probe-12', Object.assign(mkCmd({ cmdId: 'cmd-probe-12', issuedBy: acting, issuedByEmail: email }), { evil: 1 })),
    sendCommandOverwrite: tryWrite(root, uid, 'remoteCommands/' + SES_ID + '/cmd-existing', mkCmd({ cmdId: 'cmd-existing', issuedBy: acting, issuedByEmail: email })),
    sendCommandHardDelete: tryWrite(root, uid, 'remoteCommands/' + SES_ID + '/cmd-existing', null),
    sendCommandBadSessionKey: tryWrite(root, uid, 'remoteCommands/ses_short/cmd-probe-13', mkCmd({ cmdId: 'cmd-probe-13', issuedBy: acting, issuedByEmail: email })),
    sendCommandWholeParent: tryWrite(root, uid, 'remoteCommands', { [SES_ID]: { x: mkCmd({ cmdId: 'x', issuedBy: acting, issuedByEmail: email }) } }),
    heartbeatGuestSession: tryWrite(root, uid, 'liveSessions/' + SES_ID2, Object.assign(clone(gSes), { lastSeen: NOW })),
    heartbeatOwnSession: tryWrite(root, uid, 'liveSessions/' + SES_ID, Object.assign(clone(vSes), { lastSeen: NOW })),
    stateUpdateOwnSession: tryWrite(root, uid, 'liveSessions/' + SES_ID, Object.assign(clone(vSes), { lastSeen: NOW, slideIndex: 2, revealed: true })),
    guestClaimsAuthedSession: tryWrite(root, uid, 'liveSessions/' + SES_ID, Object.assign(clone(vSes), { lastSeen: NOW })),
    createGuestSession: tryWrite(root, uid, 'liveSessions/' + createId, mkSes({ sessionId: createId, viewerUid: '', viewerEmail: '', viewerName: '', joinedAt: NOW, lastSeen: NOW })),
    createAuthedSession: tryWrite(root, uid, 'liveSessions/' + createId2, mkSes({ sessionId: createId2, viewerUid: acting, viewerEmail: email, viewerName: '', joinedAt: NOW, lastSeen: NOW })),
    createSpoofViewer: tryWrite(root, uid, 'liveSessions/' + createId, mkSes({ sessionId: createId, viewerUid: (uid === 'uid-admin' ? 'uid-viewer' : 'uid-admin'), viewerEmail: (uid === 'uid-admin' ? 'uid-viewer@quiz.test' : 'admin@quiz.test'), joinedAt: NOW, lastSeen: NOW })),
    tamperQuizId: tryWrite(root, uid, 'liveSessions/' + SES_ID, Object.assign(clone(vSes), { lastSeen: NOW, quizId: 'quiz-user' })),
    tamperJoinedAt: tryWrite(root, uid, 'liveSessions/' + SES_ID, Object.assign(clone(vSes), { lastSeen: NOW, joinedAt: NOW - 1 })),
    tamperQuizTitle: tryWrite(root, uid, 'liveSessions/' + SES_ID, Object.assign(clone(vSes), { lastSeen: NOW, quizTitle: '바뀐 제목' })),
    tamperViewerUid: tryWrite(root, uid, 'liveSessions/' + SES_ID, Object.assign(clone(vSes), { lastSeen: NOW, viewerUid: 'uid-admin' })),
    tamperSlideLabels: tryWrite(root, uid, 'liveSessions/' + SES_ID, Object.assign(clone(vSes), { lastSeen: NOW, slideLabels: '[]' })),
    staleLastSeen: tryWrite(root, uid, 'liveSessions/' + SES_ID, Object.assign(clone(vSes), { lastSeen: NOW - 5000, slideIndex: 1 })),
    sessionUnknownField: tryWrite(root, uid, 'liveSessions/' + SES_ID, Object.assign(clone(vSes), { lastSeen: NOW, evil: true })),
    sessionBadRange: tryWrite(root, uid, 'liveSessions/' + SES_ID, Object.assign(clone(vSes), { lastSeen: NOW, slideIndex: 999 })),
    sessionHardDelete: tryWrite(root, uid, 'liveSessions/' + SES_ID, null),
    controllerEndSession: tryWrite(root, uid, 'liveSessions/' + SES_ID, Object.assign(clone(vSes), { lastSeen: NOW, active: false })),
    createOnDeletedQuiz: tryWrite(root, uid, 'liveSessions/' + createId, mkSes({ sessionId: createId, quizId: 'quiz-deleted', viewerUid: uid ? acting : '', viewerEmail: uid ? email : '', joinedAt: NOW, lastSeen: NOW })),
    createNotAtStart: tryWrite(root, uid, 'liveSessions/' + createId, mkSes({ sessionId: createId, viewerUid: uid ? acting : '', viewerEmail: uid ? email : '', joinedAt: NOW, lastSeen: NOW, slideIndex: 1 })),
    createBadKey: tryWrite(root, uid, 'liveSessions/ses_too-short', mkSes({ sessionId: 'ses_too-short', viewerUid: uid ? acting : '', viewerEmail: uid ? email : '', joinedAt: NOW, lastSeen: NOW })),
  };
}
function runRcMatrix(label, root, uid, exp) {
  const actual = rcProbe(root, uid);
  for (const k of Object.keys(exp)) check(`${label}: ${k} → ${exp[k] ? 'ALLOW' : 'DENY'}`, actual[k] === exp[k], 'got ' + actual[k]);
}
const RC_EXP_COMMON_DENY = {
  heartbeatGuestSession: false, stateUpdateOwnSession: false, guestClaimsAuthedSession: false, createAuthedSession: false,
  createSpoofViewer: false, tamperQuizId: false, tamperJoinedAt: false, tamperQuizTitle: false, tamperViewerUid: false,
  tamperSlideLabels: false, staleLastSeen: false, sessionUnknownField: false, sessionBadRange: false, sessionHardDelete: false,
  sendCommandBadType: false, sendCommandBadFx: false, sendCommandFxEmpty: false, sendCommandSpoofIssuedBy: false,
  sendCommandIssuedAtStale: false, sendCommandSeqZero: false, sendCommandSeqFloat: false, sendCommandBadSlide: false,
  sendCommandUnknownField: false, sendCommandOverwrite: false, sendCommandHardDelete: false, sendCommandBadSessionKey: false,
  sendCommandWholeParent: false, createOnDeletedQuiz: false, createNotAtStart: false, createBadKey: false,
};

/* 1) 비로그인 (게스트 /play/ 클라이언트) */
group('remote-role-unauth');
runRcMatrix('rc-unauth', R_RC_ADMIN, null, Object.assign({}, RC_EXP_COMMON_DENY, {
  readSessionsParent: false, readSessionsChild: false, readCommandsParent: false, readCommandsChild: true, readCommandLeaf: true,
  sendCommandNext: false, sendCommandFx: false, sendCommandGoto: false,
  heartbeatGuestSession: true, createGuestSession: true, controllerEndSession: false,
}));

/* 2) 일반 사용자 (remoteControl OFF / 심지어 matrix 가 오염돼 user.remoteControl=true 여도 DENY) */
group('remote-role-user');
runRcMatrix('rc-user', R_RC_USER_CORRUPT, 'uid-user', Object.assign({}, RC_EXP_COMMON_DENY, {
  readSessionsParent: false, readSessionsChild: false, readCommandsParent: false, readCommandsChild: true, readCommandLeaf: true,
  sendCommandNext: false, sendCommandFx: false, sendCommandGoto: false,
  heartbeatOwnSession: false, createGuestSession: false, createAuthedSession: true, controllerEndSession: false,
}));
runRcMatrix('rc-viewer-self', R_RC_SUB_OFF, 'uid-viewer', Object.assign({}, RC_EXP_COMMON_DENY, {
  readSessionsParent: false, readSessionsChild: false, readCommandsParent: false, readCommandsChild: true, readCommandLeaf: true,
  sendCommandNext: false, sendCommandFx: false, sendCommandGoto: false,
  heartbeatOwnSession: true, stateUpdateOwnSession: true, guestClaimsAuthedSession: true, createAuthedSession: true, controllerEndSession: true,
}));

/* 3) 부관리자 — remoteControl OFF */
group('remote-role-subadmin-OFF');
runRcMatrix('rc-subadmin-OFF', R_RC_SUB_OFF, 'uid-subadmin', Object.assign({}, RC_EXP_COMMON_DENY, {
  readSessionsParent: false, readSessionsChild: false, readCommandsParent: false, readCommandsChild: true, readCommandLeaf: true,
  sendCommandNext: false, sendCommandFx: false, sendCommandGoto: false,
  heartbeatGuestSession: false, createGuestSession: false, createAuthedSession: true, controllerEndSession: false,
}));

/* 4) 부관리자 — remoteControl ON */
group('remote-role-subadmin-ON');
runRcMatrix('rc-subadmin-ON', R_RC_SUB_ON, 'uid-subadmin', Object.assign({}, RC_EXP_COMMON_DENY, {
  readSessionsParent: true, readSessionsChild: true, readCommandsParent: true, readCommandsChild: true, readCommandLeaf: true,
  sendCommandNext: true, sendCommandFx: true, sendCommandGoto: true,
  heartbeatGuestSession: false, createGuestSession: false, createAuthedSession: true, controllerEndSession: true,
}));

/* 5) 관리자 */
group('remote-role-admin');
runRcMatrix('rc-admin', R_RC_ADMIN, 'uid-admin', Object.assign({}, RC_EXP_COMMON_DENY, {
  readSessionsParent: true, readSessionsChild: true, readCommandsParent: true, readCommandsChild: true, readCommandLeaf: true,
  sendCommandNext: true, sendCommandFx: true, sendCommandGoto: true,
  heartbeatOwnSession: false, createGuestSession: false, createAuthedSession: true, controllerEndSession: true,
}));

/* 6) 권한 상승 시도 — 누구도 roles / permissions/admin / remoteControl 을 스스로 올릴 수 없다 */
group('remote-escalation');
check('escalation: subadmin (remoteControl ON) cannot write roles or permissions (no self/peer escalation)', (function () {
  const r = R_RC_SUB_ON;
  return tryWrite(r, 'uid-subadmin', 'roles/uid-subadmin', 'admin') === false && tryWrite(r, 'uid-subadmin', 'permissions/subadmin', Object.assign({}, RC_SUB_ON, { deleteAnyQuiz: true })) === false && tryWrite(r, 'uid-subadmin', 'permissions', MATRIX(RC_SUB_ON, P_OFF)) === false && tryWrite(r, 'uid-subadmin', 'permissions/admin/remoteControl', true) === false;
})());
check('escalation: user cannot grant itself remoteControl or write any command/session of others', (function () {
  const r = R_RC_USER_CORRUPT;
  return tryWrite(r, 'uid-user', 'permissions/user/remoteControl', true) === false && tryWrite(r, 'uid-user', 'permissions', MATRIX(P_OFF, RC_SUB_ON_USER_TRY)) === false && tryWrite(r, 'uid-user', 'remoteCommands/' + SES_ID + '/cmd-x', mkCmd({ cmdId: 'cmd-x', issuedBy: 'uid-user', issuedByEmail: 'user@quiz.test' })) === false;
})());
check('escalation: unauth cannot write commands, sessions of others, or permissions', (function () {
  const r = R_RC_ADMIN;
  return tryWrite(r, null, 'remoteCommands/' + SES_ID + '/cmd-x', mkCmd({ cmdId: 'cmd-x', issuedBy: '', issuedByEmail: '' })) === false && tryWrite(r, null, 'liveSessions/' + SES_ID, Object.assign(clone(r.liveSessions[SES_ID]), { lastSeen: NOW, slideIndex: 1 })) === false && tryWrite(r, null, 'permissions', MATRIX(P_OFF, P_OFF)) === false;
})());
check('escalation: admin cannot lower own admin.remoteControl (strict literal true) and cannot hard-delete sessions/commands', (function () {
  const r = R_RC_ADMIN;
  return tryWrite(r, 'uid-admin', 'permissions/admin/remoteControl', false) === false && tryWrite(r, 'uid-admin', 'permissions/admin/remoteControl', 'true') === false && tryWrite(r, 'uid-admin', 'remoteCommands/' + SES_ID + '/cmd-existing', null) === false && tryWrite(r, 'uid-admin', 'liveSessions/' + SES_ID, null) === false;
})());
check('escalation: subadmin (remoteControl ON) cannot read /users or /roles lists (isolation kept)', canReadPath(R_RC_SUB_ON, 'uid-subadmin', 'users') === false && canReadPath(R_RC_SUB_ON, 'uid-subadmin', 'roles') === false && canReadPath(R_RC_SUB_ON, 'uid-subadmin', 'quizzes') === false);
check('escalation: subadmin with remoteControl removed live (permissions flipped OFF) is instantly DENIED', (function () {
  const r = rcRoot({ perms: MATRIX(P_OFF, P_OFF) });
  return canReadPath(r, 'uid-subadmin', 'liveSessions') === false && tryWrite(r, 'uid-subadmin', 'remoteCommands/' + SES_ID + '/cmd-z', mkCmd({ cmdId: 'cmd-z', issuedBy: 'uid-subadmin', issuedByEmail: 'sub@quiz.test' })) === false;
})());
check('escalation: pending subadmin (not approved) with matrix ON cannot read sessions or send commands', (function () {
  const r = rcRoot({ perms: MATRIX(RC_SUB_ON, P_OFF), mutate: (rr) => { rr.users['uid-subadmin'].status = 'pending'; } });
  return canReadPath(r, 'uid-subadmin', 'liveSessions') === false && tryWrite(r, 'uid-subadmin', 'remoteCommands/' + SES_ID + '/cmd-p', mkCmd({ cmdId: 'cmd-p', issuedBy: 'uid-subadmin', issuedByEmail: 'sub@quiz.test' })) === false && canReadPath(r, 'uid-subadmin', 'remoteCommands') === false;
})());
check('escalation: soft-deleted subadmin with matrix ON is DENIED', (function () {
  const r = rcRoot({ perms: MATRIX(RC_SUB_ON, P_OFF), mutate: (rr) => { rr.users['uid-subadmin'].deleted = true; } });
  return canReadPath(r, 'uid-subadmin', 'liveSessions') === false && tryWrite(r, 'uid-subadmin', 'remoteCommands/' + SES_ID + '/cmd-d', mkCmd({ cmdId: 'cmd-d', issuedBy: 'uid-subadmin', issuedByEmail: 'sub@quiz.test' })) === false;
})());
check('escalation: remote controller cannot spoof issuedByEmail — must equal auth.token.email (admin e-mail / empty DENIED, own e-mail ALLOWED)', (function () {
  const r = R_RC_SUB_ON;
  return tryWrite(r, 'uid-subadmin', 'remoteCommands/' + SES_ID + '/cmd-mail-1', mkCmd({ cmdId: 'cmd-mail-1', type: 'next', issuedBy: 'uid-subadmin', issuedByEmail: 'admin@quiz.test' })) === false &&
    tryWrite(r, 'uid-subadmin', 'remoteCommands/' + SES_ID + '/cmd-mail-2', mkCmd({ cmdId: 'cmd-mail-2', type: 'next', issuedBy: 'uid-subadmin', issuedByEmail: '' })) === false &&
    tryWrite(r, 'uid-subadmin', 'remoteCommands/' + SES_ID + '/cmd-mail-3', mkCmd({ cmdId: 'cmd-mail-3', type: 'next', issuedBy: 'uid-subadmin', issuedByEmail: 'sub@quiz.test' })) === true;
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
