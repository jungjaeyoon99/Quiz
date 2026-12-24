#!/usr/bin/env python3
"""
Quiz 플랫폼 Firebase RTDB 규칙 생성 스크립트.

  python3 scripts/build_rules.py   →  database.rules.json (pretty, 2-space)

원칙
  · roles/{uid} 는 오직 Firebase 콘솔에서만 편집(.write: false 무조건).
  · 계층 불변식: admin > subadmin > user.
      - admin 권한은 항상 ON(검증으로 강제), 끌 수 없음.
      - subadmin === true 가 아니면 user 는 절대 true 불가(부모 OFF → 자식 OFF).
      - export 는 권한 매트릭스에 아예 없음(관리자 전용).
  · permissions/subadmin · user 기본값 OFF: 명시적 true 만 허용.
  · 승인된 사용자만(users/{uid}.status === 'approved' && deleted !== true) 활동.
  · 모든 삭제는 soft delete: 모든 쓰기에는 newData.exists() 가 필요하고
    하드 삭제(null)는 admin 을 포함해 누구도 불가.
  · accessLogs / auditLogs 는 생성 후 불변, admin 만 soft delete/restore.
  · 비밀번호 퀴즈 내용은 SHA-256 해시 경로에만 존재하며, 부모 목록 읽기는 금지.
"""
import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(os.path.dirname(HERE), "database.rules.json")

EMAIL_RE = r"^[^@\s]+@[^@\s]+\.[^@\s]+$"

PERMS = [
    "viewQuizzes",
    "createQuiz",
    "editOwnQuiz",
    "deleteOwnQuiz",
    "editAnyQuiz",
    "deleteAnyQuiz",
    "setQuizPassword",
    "manageIpRules",
    "approveUsers",
    "timeoutUser",
    "banUser",
    "viewLogs",
    # 실시간 원격 제어 (2026-12-24) — admin 고정 ON · subadmin 토글 가능 · user 는 절대 불가(강제 false)
    "remoteControl",
]
# user 역할에는 절대 위임되지 않는 권한 (matrix 검증에서 강제 false)
USER_NEVER_PERMS = ["remoteControl"]

ADMIN = "auth != null && root.child('roles').child(auth.uid).val() === 'admin'"
ROLE_SUB = "(root.child('roles').child(auth.uid).val() === 'subadmin')"
ROLE_USER = "(root.child('roles').child(auth.uid).val() !== 'admin' && root.child('roles').child(auth.uid).val() !== 'subadmin')"
APPROVED = (
    "auth != null && root.child('users').child(auth.uid).child('status').val() === 'approved' "
    "&& root.child('users').child(auth.uid).child('deleted').val() !== true"
)
SELF_APPROVED = (
    "root.child('users').child(auth.uid).child('status').val() === 'approved' "
    "&& root.child('users').child(auth.uid).child('deleted').val() !== true"
)


def perm(p):
    """subadmin/user 권한(둘 중 하나라도 true). admin 은 별도."""
    return (
        f"(({ROLE_SUB} && root.child('permissions').child('subadmin').child('{p}').val() === true) "
        f"|| ({ROLE_USER} && root.child('permissions').child('user').child('{p}').val() === true))"
    )


def can(p):
    """승인된 subadmin/user 가 권한 p 를 가진 경우(관리자 제외)."""
    return f"({APPROVED} && {perm(p)})"


def can_admin(p):
    return f"({ADMIN} || {can(p)})"


# ── 제재(userModeration) 활성 상태 ─────────────────────────────────────────
# 차단: banned === true && (banUntil === 0(영구) || banUntil > now)
# 타임아웃: timeoutUntil > now
#
# ⚠ 실제 Firebase RTDB 규칙에서 존재하지 않는 노드/타입이 다른 값과의 순서 비교(<, <=, >, >=)는
#   타입 오류(→ false → PERMISSION_DENIED)다. userModeration/{uid} 레코드가 없는 평범한 사용자는
#   timeoutUntil.val() 이 null 이므로, 가드 없이 `.val() <= now` 를 쓰면 모든 비관리자가 거부된다
#   (2026-12-24 공유 퀴즈 저장 실패의 원인). 반드시 exists()/isNumber() 로 먼저 가드하고
#   truthiness `!x.val()` 가드는 쓰지 않는다.
MOD_SELF = "root.child('userModeration').child(auth.uid)"
MOD_BAN_EXPIRED = (
    f"({MOD_SELF}.child('banUntil').isNumber() && {MOD_SELF}.child('banUntil').val() > 0 "
    f"&& {MOD_SELF}.child('banUntil').val() <= now)"
)
MOD_TIMEOUT_CLEAR = (
    f"(!{MOD_SELF}.child('timeoutUntil').exists() "
    f"|| ({MOD_SELF}.child('timeoutUntil').isNumber() && {MOD_SELF}.child('timeoutUntil').val() <= now))"
)
MOD_BLOCK_CHECK = (
    f"(({MOD_SELF}.child('banned').val() !== true || {MOD_BAN_EXPIRED}) "
    f"&& {MOD_TIMEOUT_CLEAR})"
)
ACTOR_NOT_BLOCKED = f"({ADMIN} || {MOD_BLOCK_CHECK})"


def can_remote():
    """실시간 원격 제어 권한: 승인된 subadmin 중 permissions/subadmin/remoteControl === true 인 경우만.
    user 역할은 절대 불가(permissions/user/remoteControl 은 matrix 에서도 강제 false)."""
    return f"({APPROVED} && {ROLE_SUB} && root.child('permissions').child('subadmin').child('remoteControl').val() === true)"


# 원격 제어 컨트롤러 = ADMIN 또는 (remoteControl ON 인 승인된 subadmin && 제재(차단·타임아웃) 중이 아닐 것).
# 차단·타임아웃된 subadmin 은 liveSessions/remoteCommands 읽기·명령 전송·세션 비활성화가 모두 막힌다.
REMOTE_CTL = f"({ADMIN} || ({can_remote()} && {MOD_BLOCK_CHECK}))"
AUTO_APPROVE_ON = "root.child('settings').child('autoApproveSignup').val() === true"
ADMIN_UID_GUARD = "root.child('roles').child($uid).val() !== 'admin'"


# ── 반복되는 검증 조각 ─────────────────────────────────────────────────────
def js_arr(items):
    return "[" + ",".join("'" + i + "'" for i in items) + "]"


def lit(fields):
    """허용 필드의 리터럴 규칙(빈 객체 = 통과). 부모 .validate 가 형식을 검증한다."""
    return {f: {} for f in fields}


def is_str_le(max_len, min_len=0):
    if min_len > 0:
        return f"(newData.isString() && newData.val().length >= {min_len} && newData.val().length <= {max_len})"
    return f"(newData.isString() && newData.val().length <= {max_len})"


def is_int(lo, hi):
    return f"(newData.isNumber() && newData.val() >= {lo} && newData.val() <= {hi} && newData.val() % 1 === 0)"


def is_timestamp():
    return "(newData.isNumber() && newData.val() > 0)"


def child_int(field, lo, hi):
    return f"(newData.child('{field}').isNumber() && newData.child('{field}').val() >= {lo} && newData.child('{field}').val() <= {hi} && newData.child('{field}').val() % 1 === 0)"


# ── roles ──────────────────────────────────────────────────────────────────
roles = {
    ".read": ADMIN,
    ".write": False,
    "$uid": {
        ".read": "auth != null && (auth.uid === $uid || " + ADMIN + ")",
        ".write": False,
        ".validate": "newData.isString() && (newData.val() === 'admin' || newData.val() === 'subadmin' || newData.val() === 'user')",
    },
}

# ── permissions ────────────────────────────────────────────────────────────
perm_flags = "[" + ",".join(f"'{p}'" for p in PERMS) + "]"

admin_perms_node = {}
for p in PERMS:
    # 엄격한 리터럴 true: false · 문자열 · 누락 모두 거부 (관리자 권한은 절대 낮출 수 없다)
    admin_perms_node[p] = {".validate": "newData.val() === true"}
admin_perms_node["$other"] = {".validate": False}

sub_cascade = " && ".join(
    f"(newData.child('subadmin').child('{p}').val() !== true || newData.child('admin').child('{p}').val() === true)" for p in PERMS
)
user_cascade_new = " && ".join(
    f"(newData.child('user').child('{p}').val() !== true || newData.child('subadmin').child('{p}').val() === true)" for p in PERMS
)
user_cascade_root = " && ".join(
    f"(newData.child('{p}').val() !== true || root.child('permissions').child('subadmin').child('{p}').val() === true)"
    for p in PERMS
)
user_never = " && ".join(
    f"(newData.child('user').child('{p}').val() !== true)" for p in USER_NEVER_PERMS
)
sub_cascade_root = " && ".join(
    f"(newData.child('{p}').val() !== true || root.child('permissions').child('admin').child('{p}').val() === true)"
    for p in PERMS
)
sub_children = "newData.hasChildren(" + "[" + ",".join(f"'{p}'" for p in PERMS) + "])"
sub_bool = " && ".join(f"newData.child('{p}').isBoolean()" for p in PERMS)
admin_all_true = " && ".join(f"newData.child('admin').child('{p}').val() === true" for p in PERMS)

perm_state_rules = (
    "newData.exists() "
    f"&& newData.hasChildren(['admin','subadmin','user']) "
    f"&& newData.child('admin').hasChildren({perm_flags}) "
    f"&& {admin_all_true} "
    f"&& newData.child('subadmin').hasChildren({perm_flags}) "
    f"&& newData.child('user').hasChildren({perm_flags}) "
    f"&& ({sub_cascade}) "
    f"&& ({user_cascade_new}) "
    f"&& ({user_never})"
)
# .write 노드가 '쓰기 후 전체 상태(merged newData)'를 검사한다.
# → /permissions 통째 쓰기든 /permissions/user 부분 쓰기든 계층 불변식이 항상 강제된다.
permissions = {
    ".read": "auth != null",
    ".write": "auth != null && root.child('roles').child(auth.uid).val() === 'admin' && " + perm_state_rules,
    ".validate": perm_state_rules,
    "admin": admin_perms_node,
    "subadmin": {
        ".validate": f"{sub_children} && {sub_bool}",
        **{p: {".validate": "newData.isBoolean()"} for p in PERMS},
        "$other": {".validate": False},
    },
    "user": {
        ".validate": f"{sub_children} && {sub_bool}",
        **{p: {".validate": "newData.isBoolean()"} for p in PERMS},
        "$other": {".validate": False},
    },
    "$other": {".validate": False},
}

# ── users ──────────────────────────────────────────────────────────────────
USER_FIELDS = ["email", "name", "status", "createdAt", "updatedAt", "deleted"]
USER_STATUS_ENUM = "['pending','approved','rejected']"

# 자가 가입(최초 생성) 분기:
#   a) 일반 가입: status=pending, autoApproved 없음
#   b) 회원가입 자동 승인 ON: status=approved + autoApproved:true (settings/autoApproveSignup === true 일 때만)
SELF_SIGNUP_CREATE = (
    "(auth.uid === $uid && data.exists() === false && newData.child('deleted').val() === false && ("
    "(newData.child('status').val() === 'pending' && newData.child('autoApproved').val() !== true) "
    f"|| ({AUTO_APPROVE_ON} && newData.child('status').val() === 'approved' && newData.child('autoApproved').val() === true)"
    "))"
)

users_uid_write = (
    "newData.exists() && auth != null && ("
    # 1) 관리자: 승인/거부/대기/soft delete/restore 포함 전체 관리 (users/{uid} 행 없이도)
    + ADMIN + " "
    # 2) 비관리자는 admin 레코드를 절대 수정/승인/거부/삭제할 수 없다 (roles/{uid} === 'admin' 차단)
    "|| (root.child('roles').child($uid).val() !== 'admin' && ("
    # 2a) 본인 가입(최초 생성): pending 또는 자동 승인 ON 시 approved+autoApproved
    + SELF_SIGNUP_CREATE + " "
    # 2b) 승인 권한을 받은 subadmin: 승인 대기 중 일반 사용자만 status 변경 가능
    "|| (auth != null && " + ROLE_SUB + f" && root.child('permissions').child('subadmin').child('approveUsers').val() === true && {SELF_APPROVED} "
    "&& data.exists() === true && data.child('status').val() === 'pending' && root.child('roles').child($uid).val() !== 'subadmin')"
    "))"
    ")"
)

users_uid_validate = (
    "$uid.matches(/^[A-Za-z0-9_-]{1,64}$/) && newData.exists() "
    f"&& newData.hasChildren(" + js_arr(USER_FIELDS) + ") "
    "&& (newData.child('email').isString() && newData.child('email').val().length <= 160 && newData.child('email').val().matches(/" + EMAIL_RE + "/)) "
    "&& (newData.child('name').isString() && newData.child('name').val().length <= 60) "
    "&& newData.child('status').isString() && (newData.child('status').val() === 'pending' || newData.child('status').val() === 'approved' || newData.child('status').val() === 'rejected') "
    "&& newData.child('deleted').isBoolean() "
    "&& newData.child('updatedAt').isNumber() && newData.child('updatedAt').val() === now "
    # 자동 승인 표시(선택): 존재하면 반드시 boolean true (false/문자열 불가)
    "&& (!newData.child('autoApproved').exists() || newData.child('autoApproved').val() === true) "
    # 공통 필드 형식
    "&& newData.child('createdAt').isNumber() && newData.child('createdAt').val() > 0 "
    "&& (!newData.child('deletedAt').exists() || (newData.child('deletedAt').isNumber() && newData.child('deletedAt').val() > 0)) "
    "&& (!newData.child('deletedBy').exists() || (newData.child('deletedBy').isString() && newData.child('deletedBy').val().length <= 128)) "
    "&& (newData.child('deleted').val() === false || (newData.child('deleted').val() === true && newData.child('deletedAt').isNumber() && newData.child('deletedBy').isString() && ((data.exists() === true && data.child('deleted').val() === true) || (newData.child('deletedAt').val() === now && newData.child('deletedBy').val() === auth.uid)))) "
    # 관리자 역할(roles/{uid} === 'admin')은 절대 잠글 수 없다:
    # 어떤 쓰기에서도 status=approved · deleted=false 만 허용 (본인/다른 관리자 모두 강등·거부·휴지통 이동 불가)
    "&& (root.child('roles').child($uid).val() !== 'admin' || (newData.child('status').val() === 'approved' && newData.child('deleted').val() === false)) "
    # 생성 vs 수정
    # 최초 생성(data.exists() === false):
    #   · ADMIN 은 기존 users/{uid} 행이 없어도 status(approved 포함)를 직접 지정해 만들 수 있다
    #     (autoApproveAdmin · 대리 승인 등). 의무 필드 형식(createdAt===now, deleted===false, deletedAt/By 없음)은 그대로.
    #   · 그 외(본인 가입)는 반드시 status=pending && email === auth.token.email 이어야 한다.
    "&& (data.exists() === false ? ("
    "newData.child('createdAt').val() === now && newData.child('deleted').val() === false "
    "&& !newData.child('deletedAt').exists() && !newData.child('deletedBy').exists() "
    f"&& ({ADMIN} "
    "|| (newData.child('status').val() === 'pending' && newData.child('email').val() === auth.token.email && newData.child('autoApproved').val() !== true) "
    f"|| ({AUTO_APPROVE_ON} && newData.child('status').val() === 'approved' && newData.child('email').val() === auth.token.email && newData.child('autoApproved').val() === true))"
    ") : ("
    "newData.child('createdAt').val() === data.child('createdAt').val() "
    "&& newData.child('email').val() === data.child('email').val() "
    "&& newData.child('name').val() === data.child('name').val() "
    # autoApproved 는 생성 이후 불변 (있으면 값 유지, 없으면 계속 없음)
    "&& newData.child('autoApproved').val() === data.child('autoApproved').val() "
    # soft delete 메타: 새로 삭제할 때만 now / auth.uid, 이미 삭제된 항목은 값 유지 또는 restore
    "&& (newData.child('deleted').val() !== true || data.child('deleted').val() === true || (newData.child('deletedAt').val() === now && newData.child('deletedBy').val() === auth.uid)) "
    # subadmin 은 status 만 변경 가능(삭제 상태/메타 불변)
    f"&& ({ROLE_SUB} !== true || (newData.child('deleted').val() === data.child('deleted').val() && newData.child('deletedAt').val() === data.child('deletedAt').val() && newData.child('deletedBy').val() === data.child('deletedBy').val() && newData.child('status').val() !== data.child('status').val())) "
    "))"
)

users = {
    ".read": ADMIN,
    "$uid": {
        ".read": "auth != null && (auth.uid === $uid || " + ADMIN + ")",
        ".write": users_uid_write,
        ".validate": users_uid_validate,
        **lit(USER_FIELDS + ["deletedAt", "deletedBy", "autoApproved"]),
        "$other": {".validate": False},
    },
}

# ── signupPending ──────────────────────────────────────────────────────────
SP_FIELDS = "['email','name','status','createdAt','updatedAt','deleted']"
# /signupPending 부모 목록 읽기는 ADMIN 전용 — 비관리자에게 admin 레코드가 섞인 전체 목록을 절대 열어주지 않는다.
# 부관리자는 signupPending/$uid 를 (admin·subadmin 이 아닌) 대상만 개별 읽고, uid 목록은 signupQueue 인덱스로 받는다.
sp_read_parent = ADMIN
sp_uid_read = (
    "auth != null && ("
    + ADMIN + " "
    "|| (auth.uid === $uid) "
    + f"|| ({ROLE_SUB} && root.child('permissions').child('subadmin').child('approveUsers').val() === true && {SELF_APPROVED} "
    "&& root.child('roles').child($uid).val() !== 'admin' && root.child('roles').child($uid).val() !== 'subadmin')"
    ")"
)
sp_uid_write = (
    "newData.exists() && auth != null && ("
    + ADMIN + " "
    "|| (root.child('roles').child($uid).val() !== 'admin' && ("
    "(auth.uid === $uid && data.exists() === false && newData.child('status').val() === 'pending' && newData.child('deleted').val() === false) "
    "|| (auth != null && " + ROLE_SUB + f" && root.child('permissions').child('subadmin').child('approveUsers').val() === true && {SELF_APPROVED} "
    "&& data.exists() === true && data.child('status').val() === 'pending' && root.child('roles').child($uid).val() !== 'subadmin')"
    "))"
    ")"
)
sp_uid_validate = (
    "$uid.matches(/^[A-Za-z0-9_-]{1,64}$/) && newData.exists() "
    f"&& newData.hasChildren({SP_FIELDS}) "
    "&& (newData.child('email').isString() && newData.child('email').val().length <= 160 && newData.child('email').val().matches(/" + EMAIL_RE + "/)) "
    "&& (newData.child('name').isString() && newData.child('name').val().length <= 60) "
    "&& newData.child('status').isString() && (newData.child('status').val() === 'pending' || newData.child('status').val() === 'approved' || newData.child('status').val() === 'rejected') "
    "&& newData.child('deleted').isBoolean() "
    "&& newData.child('updatedAt').isNumber() && newData.child('updatedAt').val() === now "
    "&& newData.child('createdAt').isNumber() && newData.child('createdAt').val() > 0 "
    "&& (!newData.child('deletedAt').exists() || (newData.child('deletedAt').isNumber() && newData.child('deletedAt').val() > 0)) "
    "&& (!newData.child('deletedBy').exists() || (newData.child('deletedBy').isString() && newData.child('deletedBy').val().length <= 128)) "
    "&& (newData.child('deleted').val() === false || (newData.child('deleted').val() === true && newData.child('deletedAt').isNumber() && newData.child('deletedBy').isString() && ((data.exists() === true && data.child('deleted').val() === true) || (newData.child('deletedAt').val() === now && newData.child('deletedBy').val() === auth.uid)))) "
    # 관리자 역할(roles/{uid} === 'admin')은 절대 잠글 수 없다 (status=approved · deleted=false 만 허용)
    "&& (root.child('roles').child($uid).val() !== 'admin' || (newData.child('status').val() === 'approved' && newData.child('deleted').val() === false)) "
    "&& (data.exists() === false ? ("
    "newData.child('createdAt').val() === now && newData.child('deleted').val() === false "
    "&& !newData.child('deletedAt').exists() && !newData.child('deletedBy').exists() "
    f"&& ({ADMIN} || (newData.child('status').val() === 'pending' && newData.child('email').val() === auth.token.email))"
    ") : ("
    "newData.child('createdAt').val() === data.child('createdAt').val() "
    "&& newData.child('email').val() === data.child('email').val() "
    "&& newData.child('name').val() === data.child('name').val() "
    "&& (newData.child('deleted').val() !== true || data.child('deleted').val() === true || (newData.child('deletedAt').val() === now && newData.child('deletedBy').val() === auth.uid)) "
    f"&& ({ROLE_SUB} !== true || (newData.child('deleted').val() === data.child('deleted').val() && newData.child('deletedAt').val() === data.child('deletedAt').val() && newData.child('deletedBy').val() === data.child('deletedBy').val() && newData.child('status').val() !== data.child('status').val())) "
    "))"
)
signupPending = {
    ".read": sp_read_parent,
    "$uid": {
        ".read": sp_uid_read,
        ".write": sp_uid_write,
        ".validate": sp_uid_validate,
        **lit(["email", "name", "status", "createdAt", "updatedAt", "deleted", "deletedAt", "deletedBy"]),
        "$other": {".validate": False},
    },
}

# ── signupQueue (부관리자 승인 대기 uid 인덱스, write-once) ────────────────
# /signupPending 전체 목록은 부관리자에게 열지 않는다(admin 레코드 은닉).
# 부관리자는 이 인덱스로 uid 목록만 받고, 일반 사용자 signupPending/{uid} 만 개별 조회한다.
# admin 역할 uid 는 인덱스에도 쓸 수 없다.
sq_parent_read = (
    "auth != null && (root.child('roles').child(auth.uid).val() === 'admin' "
    + f"|| ({ROLE_SUB} && root.child('permissions').child('subadmin').child('approveUsers').val() === true && {SELF_APPROVED}))"
)
signupQueue = {
    ".read": sq_parent_read,
    ".write": False,
    "$uid": {
        ".read": (
            "auth != null && (root.child('roles').child(auth.uid).val() === 'admin' || auth.uid === $uid "
            + f"|| ({ROLE_SUB} && root.child('permissions').child('subadmin').child('approveUsers').val() === true && {SELF_APPROVED}))"
        ),
        ".write": (
            "newData.exists() && auth != null && data.exists() === false "
            "&& (auth.uid === $uid || " + ADMIN + ") "
            "&& root.child('roles').child($uid).val() !== 'admin'"
        ),
        ".validate": "$uid.matches(/^[A-Za-z0-9_-]{1,64}$/) && newData.isBoolean() && newData.val() === true",
    },
}

# ── quizShares / userSharedQuizzes (관리자 전용 퀴즈 공유) ─────────────────
# 공유는 admin 만 만들고/고치고/해제(soft delete)할 수 있다.
# 받은 사람(targetUid)은 자기 공유 레코드와 자기 인덱스만 읽을 수 있고,
# 인덱스(userSharedQuizzes/{targetUid})로 자기에게 공유된 퀴즈 id 목록만 받는다.
# 모든 공유 해제는 soft delete(deleted:true + deletedAt + deletedBy)이며 하드 삭제 불가.
SHARE_FIELDS = [
    "targetUid", "view", "edit", "delete", "deleted",
    "createdAt", "updatedAt", "createdBy", "updatedBy",
]
SHARE_REF = "root.child('quizShares').child($quizId).child(auth.uid)"
SHARE_ACTIVE = f"({SHARE_REF}.child('deleted').val() === false)"
SHARE_VIEW = (
    f"({SHARE_ACTIVE} && ({SHARE_REF}.child('view').val() === true "
    f"|| {SHARE_REF}.child('edit').val() === true || {SHARE_REF}.child('delete').val() === true))"
)
SHARE_EDIT = f"({SHARE_ACTIVE} && {SHARE_REF}.child('edit').val() === true)"
SHARE_DELETE = f"({SHARE_ACTIVE} && {SHARE_REF}.child('delete').val() === true)"

share_validate = (
    "$quizId.matches(/^[A-Za-z0-9_-]{1,64}$/) && $targetUid.matches(/^[A-Za-z0-9_-]{1,64}$/) && newData.exists() "
    f"&& newData.hasChildren({js_arr(SHARE_FIELDS)}) "
    "&& (newData.child('targetUid').isString() && newData.child('targetUid').val() === $targetUid) "
    "&& newData.child('view').isBoolean() && newData.child('edit').isBoolean() && newData.child('delete').isBoolean() "
    "&& newData.child('deleted').isBoolean() "
    "&& newData.child('createdAt').isNumber() && newData.child('createdAt').val() > 0 "
    "&& newData.child('updatedAt').isNumber() && newData.child('updatedAt').val() === now "
    "&& (newData.child('createdBy').isString() && newData.child('createdBy').val().length >= 1 && newData.child('createdBy').val().length <= 128) "
    "&& (newData.child('updatedBy').isString() && newData.child('updatedBy').val() === auth.uid) "
    "&& (!newData.child('deletedAt').exists() || (newData.child('deletedAt').isNumber() && newData.child('deletedAt').val() > 0)) "
    "&& (!newData.child('deletedBy').exists() || (newData.child('deletedBy').isString() && newData.child('deletedBy').val().length <= 128)) "
    # 활성 공유 불변식: 보기(view)가 기본, 편집·삭제는 보기를 포함한다.
    "&& (newData.child('deleted').val() === true || newData.child('view').val() === true) "
    "&& (newData.child('edit').val() !== true || newData.child('view').val() === true) "
    "&& (newData.child('delete').val() !== true || newData.child('view').val() === true) "
    # soft delete 메타: 새로 해제할 때만 now/auth.uid, 이미 해제된 항목은 값 유지 또는 재활성화
    "&& (newData.child('deleted').val() === false || (newData.child('deleted').val() === true && newData.child('deletedAt').isNumber() && newData.child('deletedBy').isString() && ((data.exists() === true && data.child('deleted').val() === true) || (newData.child('deletedAt').val() === now && newData.child('deletedBy').val() === auth.uid)))) "
    # 생성 vs 수정(createdAt · createdBy · targetUid 불변)
    "&& (data.exists() === false ? ("
    "newData.child('createdAt').val() === now && newData.child('createdBy').val() === auth.uid && newData.child('deleted').val() === false "
    "&& !newData.child('deletedAt').exists() && !newData.child('deletedBy').exists() "
    ") : ("
    "newData.child('createdAt').val() === data.child('createdAt').val() "
    "&& newData.child('createdBy').val() === data.child('createdBy').val() "
    "&& newData.child('targetUid').val() === data.child('targetUid').val() "
    "))"
)

quizShares = {
    ".read": ADMIN,
    ".write": False,
    "$quizId": {
        ".write": False,
        "$targetUid": {
            ".read": "auth != null && (auth.uid === $targetUid || " + ADMIN + ")",
            ".write": "newData.exists() && " + ADMIN,
            ".validate": share_validate,
            **lit(SHARE_FIELDS + ["deletedAt", "deletedBy"]),
            "$other": {".validate": False},
        },
    },
}

USQ_FIELDS = ["quizId", "granted", "deleted", "updatedAt", "updatedBy"]
usq_validate = (
    "$targetUid.matches(/^[A-Za-z0-9_-]{1,64}$/) && $quizId.matches(/^[A-Za-z0-9_-]{1,64}$/) && newData.exists() "
    f"&& newData.hasChildren({js_arr(USQ_FIELDS)}) "
    "&& (newData.child('quizId').isString() && newData.child('quizId').val() === $quizId) "
    "&& newData.child('granted').isBoolean() && newData.child('granted').val() === true "
    "&& newData.child('deleted').isBoolean() "
    "&& newData.child('updatedAt').isNumber() && newData.child('updatedAt').val() === now "
    "&& newData.child('updatedBy').isString() && newData.child('updatedBy').val() === auth.uid"
)

userSharedQuizzes = {
    ".read": ADMIN,
    ".write": False,
    "$targetUid": {
        ".read": "auth != null && (auth.uid === $targetUid || " + ADMIN + ")",
        ".write": False,
        "$quizId": {
            ".write": "newData.exists() && " + ADMIN,
            ".validate": usq_validate,
            **lit(USQ_FIELDS),
            "$other": {".validate": False},
        },
    },
}

# ── quizzes ────────────────────────────────────────────────────────────────
QUIZ_FIELDS = [
    "title", "subtitle", "brand", "templateId", "fontFamily", "ownerUid",
    "published", "hasPassword", "passwordSalt", "passwordUpdatedAt", "ipMode",
    "slideCount", "settings", "createdAt", "updatedAt", "deleted",
]


def _quiz_read():
    own = (
        "((" + ROLE_SUB + " && (root.child('permissions').child('subadmin').child('viewQuizzes').val() === true "
        "|| root.child('permissions').child('subadmin').child('createQuiz').val() === true "
        "|| root.child('permissions').child('subadmin').child('editOwnQuiz').val() === true "
        "|| root.child('permissions').child('subadmin').child('deleteOwnQuiz').val() === true)) "
        "|| (" + ROLE_USER + " && (root.child('permissions').child('user').child('viewQuizzes').val() === true "
        "|| root.child('permissions').child('user').child('createQuiz').val() === true "
        "|| root.child('permissions').child('user').child('editOwnQuiz').val() === true "
        "|| root.child('permissions').child('user').child('deleteOwnQuiz').val() === true)))"
    )
    anyq = f"({perm('editAnyQuiz')} || {perm('deleteAnyQuiz')})"
    return (
        "(data.child('published').val() === true && data.child('deleted').val() !== true) "
        "|| (auth != null && root.child('roles').child(auth.uid).val() === 'admin') "
        f"|| (auth != null && {APPROVED} && root.child('roles').child(data.child('ownerUid').val()).val() !== 'admin' && ((data.child('ownerUid').val() === auth.uid && {own}) || {anyq})) "
        # 공유받은 사람(활성 공유: deleted:false && view|edit|delete)은 admin 소유 퀴즈라도 읽을 수 있다
        f"|| (auth != null && {APPROVED} && {SHARE_VIEW})"
    )


# 공유 '삭제' 권한만 있는 사람은 deleted/deletedAt/deletedBy 메타만 바꿀 수 있고
# 제목·내용·설정 등 나머지 필드는 data 와 완전히 같아야 한다(임의 편집 차단).
QUIZ_SAME_ON_DELETE = " && ".join(
    f"newData.child('{f}').val() === data.child('{f}').val()"
    for f in ["title", "subtitle", "brand", "templateId", "fontFamily", "ownerUid",
              "published", "hasPassword", "passwordSalt", "passwordUpdatedAt", "ipMode", "slideCount"]
) + " && " + " && ".join(
    f"newData.child('settings').child('{f}').val() === data.child('settings').child('{f}').val()"
    for f in ["timerSeconds", "revealMode", "showProgress", "randomize"]
)

# 비밀번호/ IP모드 변경 가드 — 비관리자 권한 지점과 공유 지점 모두에 적용한다
# (admin 지점은 위에서 이미 허용되므로 별도 가드 없음).
quiz_pw_ip_guards = (
    f"&& ((newData.child('hasPassword').val() === data.child('hasPassword').val() && newData.child('passwordSalt').val() === data.child('passwordSalt').val() && newData.child('passwordUpdatedAt').val() === data.child('passwordUpdatedAt').val()) || {perm('setQuizPassword')}) "
    f"&& (newData.child('ipMode').val() === data.child('ipMode').val() || {perm('manageIpRules')})"
)

quiz_write = (
    "auth != null && newData.exists() && " + ACTOR_NOT_BLOCKED + " && ("
    # 생성: admin 또는 createQuiz 권한자, ownerUid 는 본인
    f"(data.exists() === false && root.child('roles').child(auth.uid).val() === 'admin' && newData.child('ownerUid').val() === auth.uid) "
    f"|| (data.exists() === false && {can('createQuiz')} && newData.child('ownerUid').val() === auth.uid) "
    # 수정: admin 전권 (모든 퀴즈 편집/soft delete/restore)
    f"|| (data.exists() === true && root.child('roles').child(auth.uid).val() === 'admin') "
    # 수정: 승인된 subadmin/user — 계층/권한 가드 (관리자 소유 퀴즈는 절대 편집·삭제·복구 불가)
    f"|| (data.exists() === true && auth != null && {APPROVED} && root.child('roles').child(data.child('ownerUid').val()).val() !== 'admin' && ("
    f"(data.child('deleted').val() !== true && ({perm('editAnyQuiz')} || (data.child('ownerUid').val() === auth.uid && {perm('editOwnQuiz')})) && newData.child('deleted').val() === false) "
    f"|| (data.child('deleted').val() !== true && newData.child('deleted').val() === true && ({perm('deleteAnyQuiz')} || (data.child('ownerUid').val() === auth.uid && {perm('deleteOwnQuiz')})) && newData.child('deletedAt').val() === now && newData.child('deletedBy').val() === auth.uid) "
    f"|| (data.child('deleted').val() === true && newData.child('deleted').val() === false && ({perm('deleteAnyQuiz')} || (data.child('ownerUid').val() === auth.uid && {perm('deleteOwnQuiz')}))) "
    f") {quiz_pw_ip_guards}) "
    # 공유받은 사람 — admin 소유 퀴즈라도 admin 이 명시적으로 부여한 권한만큼만 쓴다 (admin 격리 예외 아님: 공유 자체가 admin 승인)
    f"|| (data.exists() === true && auth != null && {APPROVED} && ("
    f"(data.child('deleted').val() !== true && newData.child('deleted').val() === false && {SHARE_EDIT}) "
    f"|| (data.child('deleted').val() !== true && newData.child('deleted').val() === true && {SHARE_DELETE} && newData.child('deletedAt').val() === now && newData.child('deletedBy').val() === auth.uid && {QUIZ_SAME_ON_DELETE}) "
    f"|| (data.child('deleted').val() === true && newData.child('deleted').val() === false && {SHARE_DELETE} && {QUIZ_SAME_ON_DELETE}) "
    f") {quiz_pw_ip_guards}) "
    ")"
)

quiz_validate = (
    "$quizId.matches(/^[A-Za-z0-9_-]{1,64}$/) && newData.exists() "
    f"&& newData.hasChildren({js_arr(QUIZ_FIELDS)}) "
    "&& (newData.child('title').isString() && newData.child('title').val().length >= 1 && newData.child('title').val().length <= 80) "
    "&& " + "(newData.child('subtitle').isString() && newData.child('subtitle').val().length <= 120) "
    "&& (newData.child('brand').isString() && newData.child('brand').val().length <= 40) "
    "&& (newData.child('templateId').isString() && newData.child('templateId').val().matches(/^[a-z0-9-]{1,32}$/)) "
    "&& (newData.child('fontFamily').isString() && newData.child('fontFamily').val().length >= 1 && newData.child('fontFamily').val().length <= 64) "
    "&& (newData.child('ownerUid').isString() && newData.child('ownerUid').val().length >= 1 && newData.child('ownerUid').val().length <= 128) "
    "&& newData.child('published').isBoolean() "
    "&& newData.child('hasPassword').isBoolean() "
    "&& (newData.child('passwordSalt').isString() && newData.child('passwordSalt').val().length <= 64) "
    "&& (newData.child('passwordUpdatedAt').isNumber() && newData.child('passwordUpdatedAt').val() >= 0) "
    "&& newData.child('ipMode').isString() && (newData.child('ipMode').val() === 'global' || newData.child('ipMode').val() === 'allow' || newData.child('ipMode').val() === 'block') "
    "&& (newData.child('slideCount').isNumber() && newData.child('slideCount').val() >= 0 && newData.child('slideCount').val() <= 500 && newData.child('slideCount').val() % 1 === 0) "
    "&& newData.child('settings').hasChildren(['timerSeconds','revealMode','showProgress','randomize']) "
    "&& (newData.child('settings').child('timerSeconds').isNumber() && newData.child('settings').child('timerSeconds').val() >= 0 && newData.child('settings').child('timerSeconds').val() <= 3600 && newData.child('settings').child('timerSeconds').val() % 1 === 0) "
    "&& newData.child('settings').child('revealMode').isString() && (newData.child('settings').child('revealMode').val() === 'toggle' || newData.child('settings').child('revealMode').val() === 'none') "
    "&& newData.child('settings').child('showProgress').isBoolean() "
    "&& newData.child('settings').child('randomize').isBoolean() "
    "&& newData.child('createdAt').isNumber() && newData.child('createdAt').val() > 0 "
    "&& newData.child('updatedAt').isNumber() && newData.child('updatedAt').val() === now "
    "&& newData.child('deleted').isBoolean() "
    "&& (!newData.child('deletedAt').exists() || (newData.child('deletedAt').isNumber() && newData.child('deletedAt').val() > 0 && newData.child('deletedAt').val() <= now)) "
    "&& (!newData.child('deletedBy').exists() || (newData.child('deletedBy').isString() && newData.child('deletedBy').val().length <= 128)) "
    # 비밀번호 상태 불변식
    "&& (newData.child('hasPassword').val() === true ? (newData.child('passwordSalt').val().matches(/^[A-Za-z0-9_-]{8,64}$/) && newData.child('passwordUpdatedAt').val() > 0) : (newData.child('passwordSalt').val() === '' && newData.child('passwordUpdatedAt').val() === 0)) "
    # 삭제 상태 불변식
    "&& (newData.child('deleted').val() === false || (newData.child('deleted').val() === true && newData.child('deletedAt').isNumber() && newData.child('deletedBy').isString() && ((data.exists() === true && data.child('deleted').val() === true) || (newData.child('deletedAt').val() === now && newData.child('deletedBy').val() === auth.uid)))) "
    # 생성 vs 수정
    "&& (data.exists() === false ? ("
    "newData.child('createdAt').val() === now && newData.child('ownerUid').val() === auth.uid && newData.child('deleted').val() === false "
    "&& newData.child('hasPassword').val() === false "
    "&& !newData.child('deletedAt').exists() && !newData.child('deletedBy').exists() "
    ") : ("
    "newData.child('createdAt').val() === data.child('createdAt').val() "
    "&& newData.child('ownerUid').val() === data.child('ownerUid').val() "
    "))"
)

# 전체 퀴즈 목록(/quizzes) 읽기는 ADMIN 전용 — 비관리자는 admin 소유 퀴즈가 섞인 목록을 열람할 수 없다.
# 비관리자는 자기 userQuizzes/{uid} 인덱스 + 개별 quizzes/{id} 읽기(아래 _quiz_read)만 사용한다.
quizzes_read_parent = ADMIN

quizzes = {
    ".read": quizzes_read_parent,
    "$quizId": {
        ".read": _quiz_read(),
        ".write": quiz_write,
        ".validate": quiz_validate,
        **lit(QUIZ_FIELDS + ["deletedAt", "deletedBy"]),
        "settings": {**lit(["timerSeconds", "revealMode", "showProgress", "randomize"]), "$other": {".validate": False}},
        "$other": {".validate": False},
    },
}

# ── quizContent ────────────────────────────────────────────────────────────
qc_has_pw = "root.child('quizzes').child($quizId).child('hasPassword').val() === true"
qc_pub_ok = (
    "root.child('quizzes').child($quizId).child('published').val() === true "
    "&& root.child('quizzes').child($quizId).child('deleted').val() !== true"
)
qc_editor = (
    f"({APPROVED} && root.child('roles').child(root.child('quizzes').child($quizId).child('ownerUid').val()).val() !== 'admin' && (({ROLE_SUB} && (root.child('permissions').child('subadmin').child('editAnyQuiz').val() === true "
    "|| (root.child('quizzes').child($quizId).child('ownerUid').val() === auth.uid && root.child('permissions').child('subadmin').child('editOwnQuiz').val() === true))) "
    "|| (" + ROLE_USER + " && (root.child('permissions').child('user').child('editAnyQuiz').val() === true "
    "|| (root.child('quizzes').child($quizId).child('ownerUid').val() === auth.uid && root.child('permissions').child('user').child('editOwnQuiz').val() === true)))))"
)
qc_key_shape = (
    f"((!({qc_has_pw}) && $contentKey === 'public') "
    f"|| ({qc_has_pw} && $contentKey !== 'public' && $contentKey.matches(/^[a-f0-9]{{64}}$/)))"
)
qc_key_shape_read = (
    f"((!({qc_has_pw}) && $contentKey === 'public') "
    f"|| ({qc_has_pw} && $contentKey !== 'public' && $contentKey.matches(/^[a-f0-9]{{64}}$/) && data.exists()))"
)
qc_read_key = (
    f"({qc_pub_ok} && {qc_key_shape_read}) "
    "|| (auth != null && root.child('roles').child(auth.uid).val() === 'admin') "
    f"|| (auth != null && {qc_editor}) "
    # 공유받은 사람(활성 공유: 보기/편집/삭제)은 키 모양을 지킨 경로만 읽는다 (해시 목록 열거 불가)
    f"|| (auth != null && {APPROVED} && {SHARE_VIEW} && {qc_key_shape_read})"
)
qc_write_key = (
    "newData.exists() && auth != null && " + ACTOR_NOT_BLOCKED + " && "
    f"(root.child('roles').child(auth.uid).val() === 'admin' || {qc_editor} || ({APPROVED} && {SHARE_EDIT})) "
    f"&& {qc_key_shape}"
)
slide_validate = (
    "$slideId.matches(/^(0|[1-9][0-9]{0,2})$/) && newData.exists() "
    "&& newData.hasChildren(['kind','order','category','prompt','answer','hint','source','body','deleted']) "
    "&& newData.child('kind').isString() && (newData.child('kind').val() === 'cover' || newData.child('kind').val() === 'info' || newData.child('kind').val() === 'rules' || newData.child('kind').val() === 'prompt' || newData.child('kind').val() === 'end') "
    "&& (newData.child('order').isNumber() && newData.child('order').val() >= 0 && newData.child('order').val() <= 999 && newData.child('order').val() % 1 === 0) "
    "&& (newData.child('category').isString() && newData.child('category').val().length <= 40) "
    "&& (newData.child('prompt').isString() && newData.child('prompt').val().length <= 300) "
    "&& (newData.child('answer').isString() && newData.child('answer').val().length <= 200) "
    "&& (newData.child('hint').isString() && newData.child('hint').val().length <= 120) "
    "&& (newData.child('source').isString() && newData.child('source').val().length <= 80) "
    "&& (newData.child('body').isString() && newData.child('body').val().length <= 600) "
    "&& newData.child('deleted').isBoolean() "
    "&& (!newData.child('deletedAt').exists() || (newData.child('deletedAt').isNumber() && newData.child('deletedAt').val() > 0)) "
    "&& (!newData.child('deletedBy').exists() || (newData.child('deletedBy').isString() && newData.child('deletedBy').val().length <= 128)) "
    "&& (newData.child('deleted').val() === false || (newData.child('deleted').val() === true && newData.child('deletedAt').isNumber() && newData.child('deletedBy').isString() && ((data.exists() === true && data.child('deleted').val() === true) || (newData.child('deletedAt').val() === now && newData.child('deletedBy').val() === auth.uid)))) "
    "&& (data.exists() === false ? (newData.child('deleted').val() === false && !newData.child('deletedAt').exists() && !newData.child('deletedBy').exists()) "
    ": (newData.child('deleted').val() !== true || data.child('deleted').val() === true || (newData.child('deletedAt').val() === now && newData.child('deletedBy').val() === auth.uid)))"
)
content_validate = (
    "($contentKey === 'public' || $contentKey.matches(/^[a-f0-9]{64}$/)) "
    "&& newData.exists() && newData.hasChildren(['slides','updatedAt','updatedBy']) "
    "&& newData.child('slides').hasChildren(['0']) "
    "&& newData.child('updatedAt').isNumber() && newData.child('updatedAt').val() === now "
    "&& newData.child('updatedBy').isString() && newData.child('updatedBy').val() === auth.uid"
)
slides_validate = "newData.exists() && newData.hasChildren(['0'])"
quizContent = {
    # ADMIN 은 모든 퀴즈 콘텐츠(비밀번호 해시 경로 포함)를 읽을 수 있다. 공개 읽기는 $contentKey 규칙이 따로 허용.
    ".read": ADMIN,
    ".write": False,
    "$quizId": {
        ".read": "auth != null && root.child('roles').child(auth.uid).val() === 'admin'",
        ".write": False,
        "$contentKey": {
            ".read": qc_read_key,
            ".write": qc_write_key,
            ".validate": content_validate,
            "slides": {
                ".validate": slides_validate,
                "$slideId": {
                    ".validate": slide_validate,
                    **lit(["kind", "order", "category", "prompt", "answer", "hint", "source", "body", "deleted", "deletedAt", "deletedBy"]),
                    "$other": {".validate": False},
                },
            },
            "updatedAt": {".validate": "newData.isNumber() && newData.val() === now"},
            "updatedBy": {".validate": "newData.isString() && newData.val() === auth.uid"},
            "$other": {".validate": False},
        },
    },
}

# ── userQuizzes (소유 인덱스, write-once) ──────────────────────────────────
# 소유 인덱스: write-once(data.exists() === false) · 하드 삭제/덮어쓰기 불가.
# ADMIN 은 기존 프로필 행과 무관하게, 소유자(quizzes/{quizId}.ownerUid === $uid)의 빠진 인덱스 항목을 추가할 수 있다.
uq_write = (
    "auth != null && newData.exists() && data.exists() === false "
    "&& newData.isBoolean() && newData.val() === true "
    "&& root.child('quizzes').child($quizId).child('ownerUid').val() === $uid "
    "&& root.child('quizzes').child($quizId).child('deleted').val() === false "
    f"&& ((auth.uid === $uid && {can('createQuiz')}) || {ADMIN})"
)
userQuizzes = {
    ".read": ADMIN,
    "$uid": {
        ".read": "auth != null && (auth.uid === $uid || " + ADMIN + ")",
        "$quizId": {
            ".write": uq_write,
            ".validate": "newData.isBoolean() && newData.val() === true",
        },
    },
}

# ── 공통 로그 스키마 헬퍼 ──────────────────────────────────────────────────
ACCESS_FIELDS = [
    "event", "outcome", "reason", "ts", "uid", "email", "role", "quizId",
    "ip", "ip6", "ipKey", "screenW", "screenH", "innerW", "innerH", "dpr",
    "physW", "physH", "aspect", "orientation", "refreshHz", "ua", "platform",
    "lang", "tz", "referrer", "netType", "downlink", "deleted",
]
AUDIT_FIELDS = [
    "event", "actorUid", "actorEmail", "actorRole", "targetUid", "targetEmail",
    "quizId", "outcome", "detail", "ts", "deleted",
]
ACCESS_EVENTS = [
    "play.visit", "play.password.ok", "play.password.fail", "play.blocked",
    "auth.login", "auth.login.fail", "auth.signup",
]
AUDIT_EVENTS = [
    "quiz.create", "quiz.edit", "quiz.delete", "quiz.restore", "quiz.export",
    "quiz.password", "quiz.publish", "quiz.unpublish",
    "quiz.share", "quiz.share_update", "quiz.share_revoke", "user.approve",
    "user.reject", "user.pending", "user.softdelete", "user.restore",
    "permission.update", "perm.reauth_fail", "ip.update", "settings.update", "auth.login", "auth.signup",
]


def enum_expr(field, values):
    return f"newData.child('{field}').isString() && (" + " || ".join(f"newData.child('{field}').val() === '{v}'" for v in values) + ")"


accessLogs_validate = (
    "$logId.matches(/^[A-Za-z0-9_-]{1,64}$/) && newData.exists() "
    f"&& newData.hasChildren({js_arr(ACCESS_FIELDS)}) "
    "&& " + enum_expr("event", ACCESS_EVENTS) + " "
    "&& newData.child('outcome').isString() && (newData.child('outcome').val() === 'ok' || newData.child('outcome').val() === 'fail' || newData.child('outcome').val() === 'blocked' || newData.child('outcome').val() === 'none') "
    "&& " + is_str_le(80).replace("newData", "newData.child('reason')") + " "
    "&& " + is_str_le(128).replace("newData", "newData.child('uid')") + " "
    "&& " + is_str_le(160).replace("newData", "newData.child('email')") + " "
    "&& newData.child('role').isString() && (newData.child('role').val() === 'admin' || newData.child('role').val() === 'subadmin' || newData.child('role').val() === 'user' || newData.child('role').val() === '') "
    "&& " + is_str_le(64).replace("newData", "newData.child('quizId')") + " "
    "&& " + is_str_le(64).replace("newData", "newData.child('ip')") + " "
    "&& " + is_str_le(64).replace("newData", "newData.child('ip6')") + " "
    "&& " + is_str_le(80).replace("newData", "newData.child('ipKey')") + " "
    "&& " + child_int("screenW", 0, 20000) + " "
    "&& " + child_int("screenH", 0, 20000) + " "
    "&& " + child_int("innerW", 0, 20000) + " "
    "&& " + child_int("innerH", 0, 20000) + " "
    "&& (newData.child('dpr').isNumber() && newData.child('dpr').val() >= 0 && newData.child('dpr').val() <= 10) "
    "&& " + child_int("physW", 0, 40000) + " "
    "&& " + child_int("physH", 0, 40000) + " "
    "&& " + is_str_le(16).replace("newData", "newData.child('aspect')") + " "
    "&& newData.child('orientation').isString() && (newData.child('orientation').val() === 'landscape' || newData.child('orientation').val() === 'portrait' || newData.child('orientation').val() === 'square' || newData.child('orientation').val() === '') "
    "&& (newData.child('refreshHz').isNumber() && newData.child('refreshHz').val() >= 0 && newData.child('refreshHz').val() <= 360) "
    "&& " + is_str_le(400).replace("newData", "newData.child('ua')") + " "
    "&& " + is_str_le(80).replace("newData", "newData.child('platform')") + " "
    "&& " + is_str_le(32).replace("newData", "newData.child('lang')") + " "
    "&& " + is_str_le(64).replace("newData", "newData.child('tz')") + " "
    "&& " + is_str_le(400).replace("newData", "newData.child('referrer')") + " "
    "&& " + is_str_le(32).replace("newData", "newData.child('netType')") + " "
    "&& (newData.child('downlink').isNumber() && newData.child('downlink').val() >= 0 && newData.child('downlink').val() <= 10000) "
    "&& newData.child('deleted').isBoolean() "
    "&& (!newData.child('deletedAt').exists() || (newData.child('deletedAt').isNumber() && newData.child('deletedAt').val() > 0)) "
    "&& (!newData.child('deletedBy').exists() || (newData.child('deletedBy').isString() && newData.child('deletedBy').val().length <= 128)) "
    # 이벤트 ↔ outcome 결합
    "&& (newData.child('event').val() !== 'play.password.ok' || newData.child('outcome').val() === 'ok') "
    "&& (newData.child('event').val() !== 'play.password.fail' || newData.child('outcome').val() === 'fail') "
    "&& (newData.child('event').val() !== 'play.blocked' || newData.child('outcome').val() === 'blocked') "
    "&& (newData.child('event').val() !== 'auth.login.fail' || newData.child('outcome').val() === 'fail') "
    "&& (newData.child('event').val() !== 'auth.login' || newData.child('outcome').val() === 'ok') "
    "&& (newData.child('event').val() !== 'auth.signup' || newData.child('outcome').val() === 'ok') "
    # 생성 vs 수정(관리자 soft delete / restore)
    "&& (data.exists() === false ? ("
    "newData.child('ts').isNumber() && newData.child('ts').val() === now "
    "&& newData.child('deleted').val() === false "
    "&& !newData.child('deletedAt').exists() && !newData.child('deletedBy').exists() "
    ") : ("
    "newData.child('ts').val() === data.child('ts').val() "
    "&& newData.child('event').val() === data.child('event').val() "
    "&& newData.child('ipKey').val() === data.child('ipKey').val() "
    "&& newData.child('uid').val() === data.child('uid').val() "
    "&& newData.child('quizId').val() === data.child('quizId').val() "
    "&& newData.child('outcome').val() === data.child('outcome').val() "
    "&& (newData.child('deleted').val() !== true || data.child('deleted').val() === true || (newData.child('deletedAt').val() === now && newData.child('deletedBy').val() === auth.uid)) "
    "))"
)
accessLogs = {
    ".read": f"auth != null && (root.child('roles').child(auth.uid).val() === 'admin' || ({APPROVED} && ({perm('viewLogs')})))",
    ".write": False,
    "$logId": {
        ".write": (
            "newData.exists() && ("
            "(data.exists() === false && newData.child('deleted').val() === false && newData.child('ts').val() === now) "
            "|| (data.exists() === true && " + ADMIN + ")"
            ")"
        ),
        ".validate": accessLogs_validate,
        **lit(ACCESS_FIELDS + ["deletedAt", "deletedBy"]),
        "$other": {".validate": False},
    },
}

auditLogs_validate = (
    "$logId.matches(/^[A-Za-z0-9_-]{1,64}$/) && newData.exists() "
    f"&& newData.hasChildren({js_arr(AUDIT_FIELDS)}) "
    "&& " + enum_expr("event", AUDIT_EVENTS) + " "
    "&& " + is_str_le(128).replace("newData", "newData.child('actorUid')") + " "
    "&& " + is_str_le(160).replace("newData", "newData.child('actorEmail')") + " "
    "&& newData.child('actorRole').isString() && (newData.child('actorRole').val() === 'admin' || newData.child('actorRole').val() === 'subadmin' || newData.child('actorRole').val() === 'user') "
    "&& " + is_str_le(128).replace("newData", "newData.child('targetUid')") + " "
    "&& " + is_str_le(160).replace("newData", "newData.child('targetEmail')") + " "
    "&& " + is_str_le(64).replace("newData", "newData.child('quizId')") + " "
    "&& newData.child('outcome').isString() && (newData.child('outcome').val() === 'ok' || newData.child('outcome').val() === 'fail') "
    "&& " + is_str_le(500).replace("newData", "newData.child('detail')") + " "
    "&& newData.child('deleted').isBoolean() "
    "&& (!newData.child('deletedAt').exists() || (newData.child('deletedAt').isNumber() && newData.child('deletedAt').val() > 0)) "
    "&& (!newData.child('deletedBy').exists() || (newData.child('deletedBy').isString() && newData.child('deletedBy').val().length <= 128)) "
    "&& (!newData.child('reauthenticated').exists() || newData.child('reauthenticated').isBoolean()) "
    "&& (data.exists() === false ? ("
    "newData.child('ts').isNumber() && newData.child('ts').val() === now "
    "&& newData.child('deleted').val() === false "
    "&& !newData.child('deletedAt').exists() && !newData.child('deletedBy').exists() "
    "&& newData.child('actorUid').val() === auth.uid "
    ") : ("
    "newData.child('ts').val() === data.child('ts').val() "
    "&& newData.child('event').val() === data.child('event').val() "
    "&& newData.child('actorUid').val() === data.child('actorUid').val() "
    "&& newData.child('targetUid').val() === data.child('targetUid').val() "
    "&& newData.child('quizId').val() === data.child('quizId').val() "
    "&& (newData.child('deleted').val() === false || (newData.child('deleted').val() === true && data.child('deleted').val() !== true && newData.child('deletedAt').val() === now && newData.child('deletedBy').val() === auth.uid)) "
    "))"
)
audit_event = "newData.child('event').val()"
OTHER_ADMIN_TARGET = (
    "root.child('roles').child(newData.child('targetUid').val()).val() !== 'admin' "
    "&& root.child('roles').child(newData.child('targetUid').val()).val() !== 'subadmin'"
)
audit_non_admin = (
    f"({APPROVED} && ("
    f"(newData.child('event').val() !== 'quiz.export' && newData.child('event').val() !== 'permission.update' && newData.child('event').val() !== 'perm.reauth_fail' && newData.child('event').val() !== 'user.softdelete' && newData.child('event').val() !== 'user.restore' && newData.child('event').val() !== 'quiz.share' && newData.child('event').val() !== 'quiz.share_update' && newData.child('event').val() !== 'quiz.share_revoke') "
    f"&& (newData.child('event').val().beginsWith('user.') !== true || ({perm('approveUsers')} && {OTHER_ADMIN_TARGET})) "
    f"&& (newData.child('event').val() !== 'ip.update' || {perm('manageIpRules')}) "
    f"&& (newData.child('event').val() !== 'settings.update' || {perm('manageIpRules')})"
    "))"
)
auditLogs_write = (
    "newData.exists() && ("
    f"(data.exists() === true && {ADMIN}) "
    "|| (data.exists() === false && auth != null && newData.child('deleted').val() === false && newData.child('ts').val() === now && newData.child('actorUid').val() === auth.uid && ("
    f"{ADMIN} || {audit_non_admin}"
    "))"
    ")"
)
auditLogs = {
    ".read": f"auth != null && (root.child('roles').child(auth.uid).val() === 'admin' || ({APPROVED} && ({perm('viewLogs')})))",
    ".write": False,
    "$logId": {
        ".write": auditLogs_write,
        ".validate": auditLogs_validate,
        **lit(AUDIT_FIELDS + ["deletedAt", "deletedBy", "reauthenticated"]),
        "$other": {".validate": False},
    },
}

# ── ipRules ────────────────────────────────────────────────────────────────
IP_READ_ALL = f"auth != null && (root.child('roles').child(auth.uid).val() === 'admin' || ({APPROVED} && ({perm('manageIpRules')} || {perm('viewLogs')})))"
IP_WRITE_RULE = f"newData.exists() && auth != null && (root.child('roles').child(auth.uid).val() === 'admin' || ({APPROVED} && {perm('manageIpRules')}))"

ip_entry_write = (
    IP_WRITE_RULE + " && ("
    "data.exists() === false "
    "? (newData.child('deleted').val() === false && newData.child('createdAt').val() === now && newData.child('updatedAt').val() === now) "
    ": (newData.child('createdAt').val() === data.child('createdAt').val() && newData.child('updatedAt').val() === now "
    "&& (data.child('deleted').val() === true || newData.child('deleted').val() !== true || (newData.child('deletedAt').val() === now && newData.child('deletedBy').val() === auth.uid))) "
    ")"
)
ip_entry_validate = (
    "$ipKey.matches(/^ip_[A-Za-z0-9_]{2,70}$/) && newData.exists() "
    "&& newData.hasChildren(['ip','deleted','createdAt','updatedAt']) "
    "&& (newData.child('ip').isString() && newData.child('ip').val().length >= 3 && newData.child('ip').val().length <= 64) "
    "&& (!newData.child('note').exists() || (newData.child('note').isString() && newData.child('note').val().length <= 80)) "
    # 확장 필드(선택): 차단/해제 사유 · 만료 시각(0 = 영구/없음)
    "&& (!newData.child('reason').exists() || (newData.child('reason').isString() && newData.child('reason').val().length <= 200)) "
    "&& (!newData.child('expiresAt').exists() || (newData.child('expiresAt').isNumber() && newData.child('expiresAt').val() >= 0)) "
    "&& newData.child('deleted').isBoolean() "
    "&& newData.child('createdAt').isNumber() && newData.child('createdAt').val() > 0 "
    "&& newData.child('updatedAt').isNumber() && newData.child('updatedAt').val() === now "
    "&& (!newData.child('deletedAt').exists() || (newData.child('deletedAt').isNumber() && newData.child('deletedAt').val() > 0)) "
    "&& (!newData.child('deletedBy').exists() || (newData.child('deletedBy').isString() && newData.child('deletedBy').val().length <= 128)) "
    "&& (newData.child('deleted').val() === false || (newData.child('deleted').val() === true && newData.child('deletedAt').isNumber() && newData.child('deletedBy').isString() && ((data.exists() === true && data.child('deleted').val() === true) || (newData.child('deletedAt').val() === now && newData.child('deletedBy').val() === auth.uid)))) "
    "&& (data.exists() === false ? (newData.child('deleted').val() === false && !newData.child('deletedAt').exists() && !newData.child('deletedBy').exists()) : true)"
)


def ip_list_node():
    return {
        ".read": IP_READ_ALL,
        ".write": False,
        "$ipKey": {
            ".read": True,
            ".write": ip_entry_write,
            ".validate": ip_entry_validate,
            **lit(["ip", "note", "reason", "expiresAt", "deleted", "createdAt", "updatedAt", "deletedAt", "deletedBy"]),
            "$other": {".validate": False},
        },
    }


ipRules = {
    ".read": IP_READ_ALL,
    ".write": False,
    "global": {
        ".read": IP_READ_ALL,
        ".write": False,
        "mode": {
            ".read": True,
            ".write": IP_WRITE_RULE,
            ".validate": "newData.isString() && (newData.val() === 'off' || newData.val() === 'allow' || newData.val() === 'block')",
        },
        "allow": ip_list_node(),
        "block": ip_list_node(),
        "$other": {".validate": False},
    },
    "quizzes": {
        ".read": IP_READ_ALL,
        ".write": False,
        "$quizId": {
            ".read": IP_READ_ALL,
            ".write": False,
            "allow": ip_list_node(),
            "block": ip_list_node(),
            "$other": {".validate": False},
        },
    },
    "$other": {".validate": False},
}

# ── settings/security ──────────────────────────────────────────────────────
settings = {
    ".read": ADMIN,
    # 회원가입 자동 승인 토글 — 관리자 전용 쓰기 · boolean · 하드 삭제 불가
    #  .read: true — 가입 페이지가 가입 직후 승인 상태로 만들지 결정하려고 임기 (비밀 아님)
    "autoApproveSignup": {
        ".read": True,
        ".write": "newData.exists() && auth != null && root.child('roles').child(auth.uid).val() === 'admin'",
        ".validate": "newData.isBoolean()",
    },
    "security": {
        ".read": True,
        ".write": IP_WRITE_RULE,
        ".validate": (
            "newData.exists() && newData.hasChildren(['maxFailedPasswordAttempts','failedWindowMinutes','updatedAt']) "
            "&& " + child_int("maxFailedPasswordAttempts", 1, 100) + " "
            "&& " + child_int("failedWindowMinutes", 1, 1440) + " "
            "&& newData.child('updatedAt').isNumber() && newData.child('updatedAt').val() === now"
        ),
        "maxFailedPasswordAttempts": {".validate": "newData.isNumber() && newData.val() >= 1 && newData.val() <= 100 && newData.val() % 1 === 0"},
        "failedWindowMinutes": {".validate": "newData.isNumber() && newData.val() >= 1 && newData.val() <= 1440 && newData.val() % 1 === 0"},
        "updatedAt": {".validate": "newData.isNumber() && newData.val() === now"},
        "$other": {".validate": False},
    },
    "$other": {".validate": False},
}

# ── userPreferences (사용자별 UI 설정 — 슬라이드 순서 변경 모드) ─────────
# 본인(또는 ADMIN)만 읽고/쓰기 가능. 엄격한 enum 4값 + updatedAt === now.
# 하드 삭제(null) 불가(newData.exists()), 알 수 없는 필드 불가($other validate:false).
REORDER_MODES = ["both", "buttons", "drag", "off"]
REORDER_ENUM = "[" + ",".join("'" + m + "'" for m in REORDER_MODES) + "]"
REORDER_IS_ENUM = "(" + " || ".join(f"newData.val() === '{m}'" for m in REORDER_MODES) + ")"

userPreferences = {
    ".read": ADMIN,
    ".write": False,
    "$uid": {
        ".read": "auth != null && (auth.uid === $uid || " + ADMIN + ")",
        ".write": "newData.exists() && auth != null && (auth.uid === $uid || " + ADMIN + ")",
        ".validate": (
            "$uid.matches(/^[A-Za-z0-9_-]{1,64}$/) && newData.exists() "
            "&& newData.hasChildren(['slideReorderMode','updatedAt']) "
            "&& newData.child('slideReorderMode').isString() && "
            "(" + " || ".join(f"newData.child('slideReorderMode').val() === '{m}'" for m in REORDER_MODES) + ") "
            "&& newData.child('updatedAt').isNumber() && newData.child('updatedAt').val() === now"
        ),
        "slideReorderMode": {".validate": "newData.isString() && " + REORDER_IS_ENUM},
        "updatedAt": {".validate": "newData.isNumber() && newData.val() === now"},
        "$other": {".validate": False},
    },
}

# ── userModeration (사용자별 제재 상태: 차단 · 타임아웃) ───────────────
# · 본인은 자기 기록 읽기만 가능(사유·남은 시간 확인용) — 쓰기는 절대 불가.
# · ADMIN 만 목록(/userModeration) 읽기 가능.
# · admin 역할(roles/{uid} === 'admin') 계정은 누구도 차단·타임아웃 불가 (write · validate 모두 차단).
# · 비관리자(부관리자/위임 사용자)는 timeoutUser / banUser 권한이 있어야 해당 필드만 변경 가능하며,
#   일반 사용자(user 역할) 계정만 대상으로 합니다 (subadmin·admin 계정 불가).
# · 하드 삭제(null) 불가 · $other validate:false · 모든 차단 해제도 상태 변경(soft)으로만.
MOD_FIELDS = [
    "banned", "banReason", "banBy", "banAt", "banUntil",
    "timeoutUntil", "timeoutReason", "timeoutBy", "timeoutAt",
    "updatedAt", "updatedBy",
]
TIMEOUT_FIELDS = ["timeoutUntil", "timeoutReason", "timeoutBy", "timeoutAt"]
BAN_FIELDS = ["banned", "banReason", "banBy", "banAt", "banUntil"]

timeout_same = (
    "((data.exists() === false && newData.child('timeoutUntil').val() === 0 && newData.child('timeoutReason').val() === '' "
    "&& newData.child('timeoutBy').val() === '' && newData.child('timeoutAt').val() === 0) "
    "|| (data.exists() === true && "
    + " && ".join(f"newData.child('{f}').val() === data.child('{f}').val()" for f in TIMEOUT_FIELDS)
    + "))"
)
ban_same = (
    "((data.exists() === false && newData.child('banned').val() === false && newData.child('banReason').val() === '' "
    "&& newData.child('banBy').val() === '' && newData.child('banAt').val() === 0 && newData.child('banUntil').val() === 0) "
    "|| (data.exists() === true && "
    + " && ".join(f"newData.child('{f}').val() === data.child('{f}').val()" for f in BAN_FIELDS)
    + "))"
)
mod_write = (
    "newData.exists() && auth != null "
    "&& root.child('roles').child($uid).val() !== 'admin' "
    "&& (" + ADMIN + " "
    "|| (" + APPROVED + " && root.child('roles').child($uid).val() !== 'subadmin' "
    "&& (" + perm("timeoutUser") + " || " + perm("banUser") + ")))"
)
mod_validate = (
    "$uid.matches(/^[A-Za-z0-9_-]{1,64}$/) && newData.exists() "
    f"&& newData.hasChildren({js_arr(MOD_FIELDS)}) "
    "&& newData.child('banned').isBoolean() "
    "&& newData.child('banReason').isString() && newData.child('banReason').val().length <= 200 "
    "&& newData.child('banBy').isString() && newData.child('banBy').val().length <= 128 "
    "&& newData.child('banAt').isNumber() && newData.child('banAt').val() >= 0 "
    "&& newData.child('banUntil').isNumber() && newData.child('banUntil').val() >= 0 "
    "&& newData.child('timeoutUntil').isNumber() && newData.child('timeoutUntil').val() >= 0 "
    "&& newData.child('timeoutReason').isString() && newData.child('timeoutReason').val().length <= 200 "
    "&& newData.child('timeoutBy').isString() && newData.child('timeoutBy').val().length <= 128 "
    "&& newData.child('timeoutAt').isNumber() && newData.child('timeoutAt').val() >= 0 "
    "&& newData.child('updatedAt').isNumber() && newData.child('updatedAt').val() === now "
    "&& newData.child('updatedBy').isString() && newData.child('updatedBy').val() === auth.uid "
    # 상태 일관성: 차단 중이면 사유·발급자·시각 필수, 아니면 모두 초기값
    "&& (newData.child('banned').val() === true ? (newData.child('banReason').val().length >= 1 && newData.child('banBy').val().length >= 1 && newData.child('banAt').val() > 0) : (newData.child('banReason').val() === '' && newData.child('banBy').val() === '' && newData.child('banAt').val() === 0 && newData.child('banUntil').val() === 0)) "
    # 타임아웃 중이면 사유·발급자·시각 필수, 아니면 모두 초기값
    "&& (newData.child('timeoutUntil').val() > 0 ? (newData.child('timeoutReason').val().length >= 1 && newData.child('timeoutBy').val().length >= 1 && newData.child('timeoutAt').val() > 0) : (newData.child('timeoutReason').val() === '' && newData.child('timeoutBy').val() === '' && newData.child('timeoutAt').val() === 0)) "
    # 새로 발급하는 경우 발급자는 항상 auth.uid
    "&& (newData.child('banned').val() !== true || (data.exists() === true && data.child('banned').val() === true) || newData.child('banBy').val() === auth.uid) "
    "&& (newData.child('timeoutUntil').val() <= 0 || (data.exists() === true && data.child('timeoutUntil').isNumber() && data.child('timeoutUntil').val() > 0) || newData.child('timeoutBy').val() === auth.uid) "
    # admin 역할 계정은 차단·타임아웃 불가 (이중 가드)
    "&& root.child('roles').child($uid).val() !== 'admin' "
    # 권한 분리: 타임아웃 변경은 timeoutUser, 차단 변경은 banUser (ADMIN 은 전부 가능)
    "&& (" + timeout_same + " || " + ADMIN + " || " + perm("timeoutUser") + ") "
    "&& (" + ban_same + " || " + ADMIN + " || " + perm("banUser") + ")"
)

userModeration = {
    ".read": ADMIN,
    ".write": False,
    "$uid": {
        ".read": "auth != null && (auth.uid === $uid || " + ADMIN + ")",
        ".write": mod_write,
        ".validate": mod_validate,
        **lit(MOD_FIELDS),
        "$other": {".validate": False},
    },
}

# ── moderationLogs (운영 · 제재 기록: append-only, 생성 후 불변) ──────────
# · 추가 전용 — data.exists() === false 에서만 생성. 수정·삭제(soft 포함) 불가.
# · ADMIN 은 모든 이벤트, 비관리자는 자신이 위임받은 권한의 이벤트만 기록 가능.
# · 읽기: ADMIN 또는 viewLogs 권한.
MLOG_FIELDS = ["event", "actorUid", "actorEmail", "actorRole", "targetUid", "targetEmail", "targetIp", "outcome", "detail", "ts"]
MLOG_EVENTS = [
    "timeout.set", "timeout.clear", "ban.set", "ban.clear",
    "ipban.set", "ipban.clear", "autoApprove.toggle", "status.flip",
]
mlog_target_roles = "root.child('roles').child(newData.child('targetUid').val()).val()"
mlog_target_ok = f"({mlog_target_roles} !== 'admin' && {mlog_target_roles} !== 'subadmin')"
mlog_non_admin = (
    f"({APPROVED} && ("
    f"((newData.child('event').val() === 'timeout.set' || newData.child('event').val() === 'timeout.clear') && {perm('timeoutUser')} && {mlog_target_ok}) "
    f"|| ((newData.child('event').val() === 'ban.set' || newData.child('event').val() === 'ban.clear') && {perm('banUser')} && {mlog_target_ok}) "
    f"|| ((newData.child('event').val() === 'ipban.set' || newData.child('event').val() === 'ipban.clear') && {perm('manageIpRules')})"
    f"))"
)
moderationLogs_validate = (
    "$logId.matches(/^[A-Za-z0-9_-]{1,64}$/) && newData.exists() "
    f"&& newData.hasChildren({js_arr(MLOG_FIELDS)}) "
    "&& " + enum_expr("event", MLOG_EVENTS) + " "
    "&& " + is_str_le(128).replace("newData", "newData.child('actorUid')") + " "
    "&& " + is_str_le(160).replace("newData", "newData.child('actorEmail')") + " "
    "&& newData.child('actorRole').isString() && (newData.child('actorRole').val() === 'admin' || newData.child('actorRole').val() === 'subadmin' || newData.child('actorRole').val() === 'user') "
    "&& " + is_str_le(128).replace("newData", "newData.child('targetUid')") + " "
    "&& " + is_str_le(160).replace("newData", "newData.child('targetEmail')") + " "
    "&& " + is_str_le(64).replace("newData", "newData.child('targetIp')") + " "
    "&& newData.child('outcome').isString() && (newData.child('outcome').val() === 'ok' || newData.child('outcome').val() === 'fail') "
    "&& " + is_str_le(500).replace("newData", "newData.child('detail')") + " "
    "&& newData.child('ts').isNumber() && newData.child('ts').val() === now "
    "&& newData.child('actorUid').val() === auth.uid "
    # admin 역할 대상은 시간제한/차단 이벤트를 기록할 수 없다 (대상 가드)
    "&& (newData.child('event').val() === 'ipban.set' || newData.child('event').val() === 'ipban.clear' || newData.child('event').val() === 'autoApprove.toggle' || newData.child('event').val() === 'status.flip' || " + mlog_target_ok + ")"
    # 상태 이벤트의 대상/만료 기록 일관성: 없음
    ""
)
moderationLogs_write = (
    "newData.exists() && auth != null && data.exists() === false "
    "&& newData.child('ts').val() === now && newData.child('actorUid').val() === auth.uid "
    "&& (" + ADMIN + " || " + mlog_non_admin + ")"
)
moderationLogs = {
    ".read": f"auth != null && (root.child('roles').child(auth.uid).val() === 'admin' || ({APPROVED} && ({perm('viewLogs')})))",
    ".write": False,
    "$logId": {
        ".write": moderationLogs_write,
        ".validate": moderationLogs_validate,
        **lit(MLOG_FIELDS),
        "$other": {".validate": False},
    },
}

# ── liveSessions (실시간 접속 중인 /play/ 클라이언트 세션) ─────────────────────
# · 키: ses_ + 24자 이상 임의 문자열(추측 불가) — ^ses_[A-Za-z0-9_-]{16,48}$
# · 읽기: ADMIN 또는 remoteControl 이 켜진 승인된(제재 중이 아닌) 부관리자만 (부모 목록 읽기 포함).
# · 쓰기: newData.exists() 필수 — 하드 삭제(null)는 admin 포함 누구도 불가.
#     (1) /play/ 클라이언트의 생성 + 하트비트/슬라이드 상태 갱신 (비로그인 게스트 포함)
#         · 생성: joinedAt/lastSeen === now, active === true, revealed === false, slideIndex === 0,
#           실제 존재하는 삭제되지 않은 '게시된' 퀴즈만 + quizTitle/templateId/ownerUid/hasPassword/slideCount 는 그 퀴즈 레코드와 일치,
#           ownerLabel 은 ownerUid · users/{ownerUid}.email · (소유자 본인) auth.token.email 중 하나만,
#           비밀번호 퀴즈의 slideLabels 는 숫자-only JSON([{"n":1},…])만 허용(내용 비노출 불변식을 규칙으로 강제),
#           로그인 시 viewerUid === auth.uid · viewerEmail === auth.token.email · viewerName ∈ { '', 본인 users.name },
#           게스트는 viewerUid/viewerEmail/viewerName === ''.
#         · 갱신: 메타(세션ID·퀴즈·제목·템플릿·제작자·IP·시청자·joinedAt·슬라이드 수·비밀번호 여부·슬라이드 라벨) 불변,
#           lastSeen === now, 뷰어 신원 불변(로그인 시 viewerUid === auth.uid, 게스트는 '').
#     (2) ADMIN 또는 remoteControl 이 켜진 승인된 부관리자가 기존 세션을 active:false 로 내리는 경우만
#         (메타·슬라이드 상태 불변 · lastSeen === now — 그 어떤 다른 필드도 바꿀 수 없다).
# · 알 수 없는 필드는 $other validate:false 로 차단.
SES_KEY_RE = r"^ses_[A-Za-z0-9_-]{16,48}$"
SES_FIELDS = [
    "sessionId", "quizId", "quizTitle", "templateId", "ownerUid", "ownerLabel", "ip",
    "viewerUid", "viewerEmail", "viewerName", "joinedAt", "lastSeen", "active",
    "slideIndex", "slideCount", "revealed", "hasPassword", "slideLabels",
]
SES_IMMUTABLE = [
    "sessionId", "quizId", "quizTitle", "templateId", "ownerUid", "ownerLabel", "ip",
    "viewerUid", "viewerEmail", "viewerName", "joinedAt", "slideCount", "hasPassword", "slideLabels",
]
SES_EXISTING = "root.child('quizzes').child(newData.child('quizId').val())"
# 생성 시 세션 메타는 실제 게시된 퀴즈 레코드와 일치해야 한다 — unpublished 퀴즈 존재 오라클·제목/제작자/템플릿/비밀번호 여부 스푸핑 차단.
ses_quiz_meta = (
    f"{SES_EXISTING}.child('published').val() === true "
    f"&& newData.child('quizTitle').val() === {SES_EXISTING}.child('title').val() "
    f"&& newData.child('templateId').val() === {SES_EXISTING}.child('templateId').val() "
    f"&& newData.child('ownerUid').val() === {SES_EXISTING}.child('ownerUid').val() "
    f"&& newData.child('hasPassword').val() === {SES_EXISTING}.child('hasPassword').val()"
)
ses_validate = (
    "$sessionId.matches(/" + SES_KEY_RE + "/) && newData.exists() "
    f"&& newData.hasChildren({js_arr(SES_FIELDS)}) "
    "&& (newData.child('sessionId').isString() && newData.child('sessionId').val() === $sessionId) "
    "&& (newData.child('quizId').isString() && newData.child('quizId').val().matches(/^[A-Za-z0-9_-]{1,64}$/)) "
    "&& " + is_str_le(80).replace("newData", "newData.child('quizTitle')") + " "
    "&& " + is_str_le(40).replace("newData", "newData.child('templateId')") + " "
    "&& " + is_str_le(128).replace("newData", "newData.child('ownerUid')") + " "
    "&& " + is_str_le(160).replace("newData", "newData.child('ownerLabel')") + " "
    "&& " + is_str_le(64).replace("newData", "newData.child('ip')") + " "
    "&& " + is_str_le(128).replace("newData", "newData.child('viewerUid')") + " "
    "&& " + is_str_le(160).replace("newData", "newData.child('viewerEmail')") + " "
    "&& " + is_str_le(60).replace("newData", "newData.child('viewerName')") + " "
    "&& (newData.child('joinedAt').isNumber() && newData.child('joinedAt').val() > 0) "
    "&& (newData.child('lastSeen').isNumber() && newData.child('lastSeen').val() > 0) "
    "&& newData.child('active').isBoolean() && newData.child('revealed').isBoolean() && newData.child('hasPassword').isBoolean() "
    "&& " + child_int("slideIndex", 0, 500) + " "
    "&& " + child_int("slideCount", 0, 500) + " "
    "&& (newData.child('slideLabels').isString() && newData.child('slideLabels').val().length <= 4000)"
)
ses_same = " && ".join(f"newData.child('{f}').val() === data.child('{f}').val()" for f in SES_IMMUTABLE)
# 2026-12-24 감사 라운드2 — 생성 시 남은 표시 메타도 실제 레코드에 바인딩(원격 제어 패널 스푸핑 차단):
#   · slideCount === quizzes/{quizId}.slideCount (가짜 슬라이드 수·이동 버튼 스푸핑 차단)
#   · ownerLabel ∈ { ownerUid, users/{ownerUid}.email, (소유자 본인일 때) auth.token.email } — /play/ 가 채우는 값과 동일
#   · viewerName: 게스트는 '', 로그인 시청자는 본인 users/{uid}.name 또는 ''
#   · 비밀번호 퀴즈(hasPassword === true)의 slideLabels 는 숫자만 담은 JSON([{"n":1},…])만 허용 — '내용 비노출' 불변식을 규칙으로 강제
SES_OWNER = SES_EXISTING + ".child('ownerUid')"
SES_SECRET_LABELS_RE = r'^\[(\{"n":[0-9]{1,3}\})?(,\{"n":[0-9]{1,3}\})*\]$'
ses_create_bind = (
    f"newData.child('slideCount').val() === {SES_EXISTING}.child('slideCount').val() "
    f"&& (newData.child('ownerLabel').val() === {SES_OWNER}.val() "
    f"|| newData.child('ownerLabel').val() === root.child('users').child({SES_OWNER}.val()).child('email').val() "
    f"|| (auth != null && auth.uid === {SES_OWNER}.val() && newData.child('ownerLabel').val() === auth.token.email)) "
    "&& (auth != null ? (newData.child('viewerName').val() === '' || newData.child('viewerName').val() === root.child('users').child(auth.uid).child('name').val()) : newData.child('viewerName').val() === '') "
    "&& (newData.child('hasPassword').val() !== true || newData.child('slideLabels').val().matches(/" + SES_SECRET_LABELS_RE + "/))"
)
ses_client_create = (
    "(data.exists() === false "
    "&& newData.child('joinedAt').val() === now "
    "&& newData.child('lastSeen').val() === now "
    "&& newData.child('active').val() === true "
    "&& newData.child('revealed').val() === false "
    "&& newData.child('slideIndex').val() === 0 "
    "&& (auth != null ? (newData.child('viewerUid').val() === auth.uid && newData.child('viewerEmail').val() === auth.token.email) : (newData.child('viewerUid').val() === '' && newData.child('viewerEmail').val() === '')) "
    f"&& {SES_EXISTING}.exists() && {SES_EXISTING}.child('deleted').val() !== true && {ses_quiz_meta} && {ses_create_bind})"
)
ses_client_update = (
    "(data.exists() === true "
    f"&& {ses_same} "
    "&& newData.child('lastSeen').val() === now "
    "&& (auth != null ? newData.child('viewerUid').val() === auth.uid : newData.child('viewerUid').val() === ''))"
)
# 컨트롤러(ADMIN / remoteControl ON 인 승인된 부관리자): 기존 세션을 '비활성(active:false)'으로 내리는 것만 가능.
# 메타·슬라이드 상태는 바꿀 수 없고(current slide/revealed 동일), 새 세션을 만들 수 없다.
ses_ctl_update = (
    "(data.exists() === true "
    f"&& {ses_same} "
    "&& newData.child('active').val() === false "
    "&& newData.child('lastSeen').val() === now "
    "&& newData.child('slideIndex').val() === data.child('slideIndex').val() "
    "&& newData.child('revealed').val() === data.child('revealed').val())"
)
ses_write = "newData.exists() && (" + ses_client_create + " || " + ses_client_update + " || (" + REMOTE_CTL + " && " + ses_ctl_update + "))"

liveSessions = {
    ".read": REMOTE_CTL,
    ".write": False,
    "$sessionId": {
        ".read": REMOTE_CTL,
        ".write": ses_write,
        ".validate": ses_validate,
        **lit(SES_FIELDS),
        "$other": {".validate": False},
    },
}

# ── remoteCommands (원격 제어 명령 큐 — append-only) ────────────────────────
# · 부모(/remoteCommands) 읽기: ADMIN 또는 remoteControl 이 켜진 승인된 부관리자만.
# · 자식(/remoteCommands/{sessionId}) 읽기: 정확한 추측 불가 세션 키를 아는 클라이언트만
#   (비밀번호·퀴즈 내용·사용자 PII 없음 — 명령 종류/슬라이드 번호/발급자 라벨만).
# · 쓰기(명령 생성): ADMIN 또는 remoteControl 이 켜진 승인된(제재 중이 아닌) 부관리자만. 비로그인·일반 사용자·권한 꺼진 부관리자 불가.
# · append-only: data.exists() === false 에서만 생성, 수정·하드 삭제 불가(newData.exists()).
# · issuedBy === auth.uid · issuedByEmail === auth.token.email · issuedAt === now · 엄격 enum(type · fx) · $other validate:false.
CMD_TYPES = ["prev", "next", "goto", "reveal", "hide", "toggleReveal", "fx", "clearFx", "cover", "end"]
CMD_FX = ["", "mic-drop", "curtain", "curtain-open", "bubbles", "confetti", "applause"]
CMD_FIELDS = ["cmdId", "type", "slideIndex", "fx", "issuedBy", "issuedByEmail", "issuedAt", "seq"]
cmd_validate = (
    "$sessionId.matches(/" + SES_KEY_RE + "/) && $cmdId.matches(/^[A-Za-z0-9_-]{1,64}$/) && newData.exists() "
    f"&& newData.hasChildren({js_arr(CMD_FIELDS)}) "
    "&& (newData.child('cmdId').isString() && newData.child('cmdId').val() === $cmdId) "
    "&& " + enum_expr("type", CMD_TYPES) + " "
    "&& " + child_int("slideIndex", 0, 500) + " "
    "&& (newData.child('fx').isString() && (" + " || ".join(f"newData.child('fx').val() === '{v}'" for v in CMD_FX) + ")) "
    "&& (newData.child('issuedBy').isString() && newData.child('issuedBy').val() === auth.uid) "
    "&& (newData.child('issuedByEmail').isString() && newData.child('issuedByEmail').val() === auth.token.email) "
    "&& (newData.child('issuedAt').isNumber() && newData.child('issuedAt').val() === now) "
    "&& (newData.child('seq').isNumber() && newData.child('seq').val() >= 1 && newData.child('seq').val() <= 9000000000000 && newData.child('seq').val() % 1 === 0) "
    # type ↔ fx 결합: fx 명령은 fx 값이 반드시 있어야 하고, 다른 명령은 fx 가 비어 있어야 한다
    "&& (newData.child('type').val() !== 'fx' || newData.child('fx').val() !== '') "
    "&& (newData.child('type').val() === 'fx' || newData.child('fx').val() === '')"
)
cmd_write = (
    "newData.exists() && auth != null && data.exists() === false "
    "&& newData.child('issuedAt').val() === now && newData.child('issuedBy').val() === auth.uid "
    f"&& {REMOTE_CTL}"
)

remoteCommands = {
    ".read": REMOTE_CTL,
    ".write": False,
    "$sessionId": {
        ".read": "$sessionId.matches(/" + SES_KEY_RE + "/)",
        ".write": False,
        "$cmdId": {
            ".write": cmd_write,
            ".validate": cmd_validate,
            **lit(CMD_FIELDS),
            "$other": {".validate": False},
        },
    },
}

rules = {
    ".read": False,
    ".write": False,
    # 정의되지 않은 최상위(외부) 경로는 누구도(ADMIN 포함) 읽거나 쓸 수 없다.
    "$other": {".validate": False},
    "roles": roles,
    "permissions": permissions,
    "users": users,
    "signupPending": signupPending,
    "signupQueue": signupQueue,
    "quizzes": quizzes,
    "quizContent": quizContent,
    "userQuizzes": userQuizzes,
    "quizShares": quizShares,
    "userSharedQuizzes": userSharedQuizzes,
    "userPreferences": userPreferences,
    "userModeration": userModeration,
    "moderationLogs": moderationLogs,
    "accessLogs": accessLogs,
    "auditLogs": auditLogs,
    "ipRules": ipRules,
    "settings": settings,
    "liveSessions": liveSessions,
    "remoteCommands": remoteCommands,
}

with open(OUT, "w", encoding="utf-8") as f:
    json.dump({"rules": rules}, f, ensure_ascii=False, indent=2)
    f.write("\n")
print(f"wrote {OUT} ({os.path.getsize(OUT):,} bytes)")
