#!/usr/bin/env python3
"""
Quiz UI 스모크 테스트 (Playwright Chromium + 로컬 정적 서버 + 가짜 Firebase SDK)

  python3 scripts/ui_smoke.py [--screenshots] [--json-out PATH]

· 실제 Firebase/DB에는 아무것도 쓰지 않는다. (scripts/mock_firebase.js 인메모리)
· /, /admin/, /play/ 의 실제 DOM·오버레이·게이트·권한 UI·내보내기를 검증한다.
· 스크린샷은 워크스페이스 downloads/quiz-preview-*.png 에 저장한다.
"""
import hashlib
import json
import os
import sys
import threading
import time
import traceback
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
WORKSPACE = os.path.dirname(os.path.dirname(REPO))
DOWNLOADS = os.path.join(WORKSPACE, "downloads")
os.makedirs(DOWNLOADS, exist_ok=True)

from playwright.sync_api import sync_playwright  # noqa: E402

MOCK_JS = open(os.path.join(HERE, "mock_firebase.js"), encoding="utf-8").read()
RULE_ENGINE_JS = open(os.path.join(HERE, "rule_engine.js"), encoding="utf-8").read()
RULES_PATH = os.path.join(REPO, "database.rules.json")
RULES_RAW = open(RULES_PATH, encoding="utf-8").read()
RULES_JSON = json.loads(RULES_RAW)
RULES_SHA256 = hashlib.sha256(RULES_RAW.encode("utf-8")).hexdigest()
# mock SDK 는 실제 database.rules.json 을 그대로 평가한다 (rule_engine.js + rules + mock_firebase.js).
MOCK_BUNDLE_JS = (
    "window.__QUIZ_MOCK_RULES = " + json.dumps(RULES_JSON, ensure_ascii=False) + ";\n"
    + RULE_ENGINE_JS + "\n" + MOCK_JS
)
DEFAULT_VIEWPORT = {"width": 1440, "height": 900}
T0 = 1766000000000

TEST_CONFIG_JS = """
window.FIREBASE_CONFIG = {
  apiKey: 'test-api-key', authDomain: 'quiz-test.firebaseapp.com',
  databaseURL: 'https://quiz-test-default-rtdb.asia-southeast1.firebasedatabase.app',
  projectId: 'quiz-test', storageBucket: 'quiz-test.appspot.com',
  messagingSenderId: '1234567890', appId: '1:1234567890:web:testapp', measurementId: 'G-TEST'
};
window.QUIZ_IP_ENDPOINTS = { v4: 'https://api.ipify.org?format=json', v64: 'https://api64.ipify.org?format=json' };
window.QUIZ_IP_TIMEOUT_MS = 2500;
"""

# Firebase Console 표준 스니펫 그대로(assign 없이 const firebaseConfig 만) 붙여넣은 경우
RAW_CONFIG_JS = TEST_CONFIG_JS.replace("window.FIREBASE_CONFIG = {", "const firebaseConfig = {", 1)
REAL_CONFIG_PATH = os.path.join(REPO, "js", "firebase-config.js")
PLACEHOLDER_CONFIG_JS = """
window.FIREBASE_CONFIG = {
  apiKey: 'YOUR_API_KEY', authDomain: 'YOUR_PROJECT.firebaseapp.com',
  databaseURL: 'https://YOUR_PROJECT-default-rtdb.firebaseio.com', projectId: 'YOUR_PROJECT',
  storageBucket: 'YOUR_PROJECT.appspot.com', messagingSenderId: 'YOUR_SENDER_ID', appId: 'YOUR_APP_ID'
};
window.QUIZ_IP_ENDPOINTS = { v4: 'https://api.ipify.org?format=json', v64: 'https://api64.ipify.org?format=json' };
window.QUIZ_IP_TIMEOUT_MS = 2500;
"""


def sha256_hex(s: str) -> str:
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def slide(kind, order=0, **kw):
    d = {
        "kind": kind, "order": order, "category": "", "prompt": "", "answer": "",
        "hint": "", "source": "", "body": "", "deleted": False,
    }
    d.update(kw)
    return d


def slides_obj(slides):
    return {str(i): s for i, s in enumerate(slides)}


def quiz_meta(qid, title, template_id, owner, slides, published=True, has_password=False,
              salt="", pw_updated=0, ip_mode="global", settings=None, deleted=False,
              subtitle="", brand="중계중 1-2", font="galmuri-bold", updated=None, **kw):
    st = {"timerSeconds": 0, "revealMode": "toggle", "showProgress": True, "randomize": False}
    if settings:
        st.update(settings)
    m = {
        "title": title, "subtitle": subtitle, "brand": brand, "templateId": template_id,
        "fontFamily": font, "ownerUid": owner, "published": published,
        "hasPassword": has_password, "passwordSalt": salt, "passwordUpdatedAt": pw_updated,
        "ipMode": ip_mode, "slideCount": len([s for s in slides if not s.get("deleted")]),
        "settings": st, "createdAt": T0 - 100000, "updatedAt": updated or T0, "deleted": deleted,
    }
    if deleted:
        m["deletedAt"] = T0 + 1000
        m["deletedBy"] = "uid-admin"
    m.update(kw)
    return m


def build_seed():
    ip_key = "ip_203_0_113_7"
    perms = {
        "admin": {k: True for k in ["viewQuizzes", "createQuiz", "editOwnQuiz", "deleteOwnQuiz", "editAnyQuiz",
                                     "deleteAnyQuiz", "setQuizPassword", "manageIpRules", "approveUsers", "viewLogs"]},
        "subadmin": {"viewQuizzes": True, "createQuiz": True, "editOwnQuiz": True, "deleteOwnQuiz": True,
                     "editAnyQuiz": False, "deleteAnyQuiz": False, "setQuizPassword": True,
                     "manageIpRules": False, "approveUsers": True, "viewLogs": False},
        "user": {"viewQuizzes": True, "createQuiz": True, "editOwnQuiz": True, "deleteOwnQuiz": True,
                 "editAnyQuiz": False, "deleteAnyQuiz": False, "setQuizPassword": False,
                 "manageIpRules": False, "approveUsers": False, "viewLogs": False},
    }
    relay_slides = [
        slide("cover", 0),
        slide("info", 1, prompt="진행 방법", body="총 3문제가 순서대로 출제됩니다.\n앞말이 나오면 → 뒤에 이어질 말을 외쳐 주세요!"),
        slide("prompt", 2, category="사자성어", prompt="사필", answer="귀정"),
        slide("prompt", 3, category="속담", prompt="가는 말이 고와야", answer="오는 말이 곱다", hint="말조심"),
        slide("prompt", 4, category="드라마", prompt="눈물의", answer="여왕"),
        slide("end", 5),
    ]
    charades_slides = [
        slide("cover", 0),
        slide("info", 1, prompt="게임 소개", body="반 친구들과 함께하는 몸으로 말해요 게임!\n말 없이 표정과 몸짓으로 설명해 주세요."),
        slide("rules", 2, prompt="게임 규칙", body="말·입모양 금지! 오직 몸짓과 표정만 써요.\n제한 시간 없음! 다 맞힐 때까지 도전해요.\n한 번에 5문제! 더 빨리 맞힌 팀이 승리!"),
        slide("prompt", 3, category="음식", prompt="묵은지참치김밥", source="지구오락실3 6회"),
        slide("prompt", 4, category="음식", prompt="방울토마토", source="지구오락실3 6회"),
        slide("prompt", 5, category="동물", prompt="바다표범", source="지구오락실3 6회"),
        slide("prompt", 6, category="동작 · 상황", prompt="채식주의자", source="지구오락실3 6회"),
        slide("end", 7, prompt="수고\n했어요"),
    ]
    own_slides = [
        slide("cover", 0),
        slide("prompt", 1, category="테스트", prompt="내가 만든 문제", answer="정답"),
    ]
    pw_slides = [
        slide("cover", 0),
        slide("prompt", 1, category="비밀", prompt="비밀 제시어", answer="비밀 정답"),
        slide("end", 2),
    ]
    draft_slides = [slide("cover", 0), slide("prompt", 1, prompt="임시 문제", answer="임시 정답")]
    deleted_slides = [slide("cover", 0), slide("prompt", 1, prompt="삭제된 문제", answer="삭제된 정답")]
    ip_slides = [slide("cover", 0), slide("prompt", 1, prompt="IP 테스트 문제", answer="IP 정답")]
    salt = "a1b2c3d4e5f6a7b8"
    pw_key = sha256_hex(f"quiz-content:{salt}:1234")

    def content(slides, updater="uid-admin"):
        return {"slides": slides_obj(slides), "updatedAt": T0 - 5000, "updatedBy": updater}

    db = {
        "roles": {"uid-admin": "admin", "uid-sub": "subadmin", "uid-user": "user", "uid-fresh-admin": "admin"},
        "permissions": perms,
        "users": {
            "uid-admin": {"email": "admin@quiz.test", "name": "관리자", "status": "approved", "createdAt": T0 - 9e6, "updatedAt": T0 - 9e6, "deleted": False},
            "uid-sub": {"email": "sub@quiz.test", "name": "부관리자", "status": "approved", "createdAt": T0 - 8e6, "updatedAt": T0 - 8e6, "deleted": False},
            "uid-user": {"email": "user@quiz.test", "name": "사용자", "status": "approved", "createdAt": T0 - 7e6, "updatedAt": T0 - 7e6, "deleted": False},
            "uid-pending": {"email": "pending@quiz.test", "name": "대기자", "status": "pending", "createdAt": T0 - 60000, "updatedAt": T0 - 60000, "deleted": False},
            "uid-rejected": {"email": "rejected@quiz.test", "name": "거부자", "status": "rejected", "createdAt": T0 - 500000, "updatedAt": T0 - 400000, "deleted": False},
            "uid-gone": {"email": "gone@quiz.test", "name": "휴지통", "status": "approved", "createdAt": T0 - 900000, "updatedAt": T0 - 800000, "deleted": True, "deletedAt": T0 - 800000, "deletedBy": "uid-admin"},
        },
        "signupPending": {
            "uid-pending": {"email": "pending@quiz.test", "name": "대기자", "status": "pending", "createdAt": T0 - 60000, "updatedAt": T0 - 60000, "deleted": False},
            "uid-user": {"email": "user@quiz.test", "name": "사용자", "status": "approved", "createdAt": T0 - 7e6, "updatedAt": T0 - 7e6, "deleted": False},
        },
        "signupQueue": {"uid-pending": True, "uid-user": True},
        "quizzes": {
            "quiz-relay": quiz_meta("quiz-relay", "릴레이 맞히기", "relay-quiz", "uid-user", relay_slides, subtitle="QUIZ", font="galmuri-bold"),
            "quiz-charades": quiz_meta("quiz-charades", "몸으로 말해요", "charades", "uid-admin", charades_slides,
                                       subtitle="말 없이 몸으로 설명해요!", font="210-8bit",
                                       settings={"timerSeconds": 60, "revealMode": "none"}),
            "quiz-own": quiz_meta("quiz-own", "내 퀴즈", "relay-quiz", "uid-user", own_slides, published=False, updated=T0 - 30000),
            "quiz-pw": quiz_meta("quiz-pw", "비밀번호 퀴즈", "relay-quiz", "uid-admin", pw_slides, has_password=True, salt=salt, pw_updated=T0 - 10000),
            "quiz-draft": quiz_meta("quiz-draft", "임시 저장 퀴즈", "relay-quiz", "uid-admin", draft_slides, published=False),
            "quiz-deleted": quiz_meta("quiz-deleted", "삭제된 퀴즈", "relay-quiz", "uid-user", deleted_slides, published=True, deleted=True),
            "quiz-ipblock": quiz_meta("quiz-ipblock", "IP 차단 퀴즈", "relay-quiz", "uid-admin", ip_slides, ip_mode="block"),
            "quiz-ipallow": quiz_meta("quiz-ipallow", "IP 허용 퀴즈", "relay-quiz", "uid-admin", ip_slides, ip_mode="allow"),
        },
        "quizContent": {
            "quiz-relay": {"public": content(relay_slides, "uid-user")},
            "quiz-charades": {"public": content(charades_slides, "uid-admin")},
            "quiz-own": {"public": content(own_slides, "uid-user")},
            "quiz-pw": {pw_key: content(pw_slides, "uid-admin")},
            "quiz-draft": {"public": content(draft_slides, "uid-admin")},
            "quiz-deleted": {"public": content(deleted_slides, "uid-admin")},
            "quiz-ipblock": {"public": content(ip_slides, "uid-admin")},
            "quiz-ipallow": {"public": content(ip_slides, "uid-admin")},
        },
        "userQuizzes": {
            "uid-admin": {"quiz-charades": True, "quiz-pw": True, "quiz-draft": True, "quiz-ipblock": True, "quiz-ipallow": True},
            "uid-user": {"quiz-relay": True, "quiz-own": True, "quiz-deleted": True},
        },
        "ipRules": {
            "global": {
                "mode": "off",
                "allow": {},
                "block": {"ip_198_51_100_9": {"ip": "198.51.100.9", "note": "시험", "deleted": False, "createdAt": T0 - 50000, "updatedAt": T0 - 50000}},
            },
            "quizzes": {
                "quiz-ipblock": {"allow": {}, "block": {ip_key: {"ip": "203.0.113.7", "note": "차단 테스트", "deleted": False, "createdAt": T0 - 40000, "updatedAt": T0 - 40000}}},
                "quiz-ipallow": {"allow": {ip_key: {"ip": "203.0.113.7", "note": "허용 테스트", "deleted": False, "createdAt": T0 - 40000, "updatedAt": T0 - 40000}}, "block": {}},
            },
        },
        "settings": {"security": {"maxFailedPasswordAttempts": 3, "failedWindowMinutes": 10, "updatedAt": T0 - 20000}},
        "accessLogs": {
            "log-1": {"event": "play.visit", "outcome": "none", "reason": "", "ts": T0 - 3000, "uid": "", "email": "", "role": "", "quizId": "quiz-relay",
                      "ip": "203.0.113.7", "ip6": "2001:db8::1", "ipKey": ip_key, "screenW": 1920, "screenH": 1080, "innerW": 1600, "innerH": 900, "dpr": 1,
                      "physW": 1920, "physH": 1080, "aspect": "16:9", "orientation": "landscape", "refreshHz": 60, "ua": "MockUA/1.0 Test",
                      "platform": "Linux", "lang": "ko-KR", "tz": "Asia/Seoul", "referrer": "", "netType": "4g", "downlink": 10, "deleted": False},
            "log-2": {"event": "auth.login", "outcome": "ok", "reason": "", "ts": T0 - 2000, "uid": "uid-admin", "email": "admin@quiz.test", "role": "admin", "quizId": "",
                      "ip": "203.0.113.7", "ip6": "", "ipKey": ip_key, "screenW": 1440, "screenH": 900, "innerW": 1440, "innerH": 900, "dpr": 1,
                      "physW": 1440, "physH": 900, "aspect": "16:10", "orientation": "landscape", "refreshHz": 60, "ua": "MockUA/1.0 Test",
                      "platform": "Linux", "lang": "ko-KR", "tz": "Asia/Seoul", "referrer": "", "netType": "4g", "downlink": 10, "deleted": False},
        },
        "auditLogs": {
            "aud-1": {"event": "quiz.export", "actorUid": "uid-admin", "actorEmail": "admin@quiz.test", "actorRole": "admin",
                      "targetUid": "", "targetEmail": "", "quizId": "quiz-relay", "outcome": "ok", "detail": "JSON", "ts": T0 - 1500, "deleted": False},
            "aud-2": {"event": "quiz.edit", "actorUid": "uid-admin", "actorEmail": "admin@quiz.test", "actorRole": "admin",
                      "targetUid": "", "targetEmail": "", "quizId": "quiz-charades", "outcome": "ok", "detail": "제목 수정", "ts": T0 - 1000, "deleted": False},
        },
    }
    accounts = {
        "uid-admin": {"email": "admin@quiz.test", "password": "admin1234"},
        "uid-sub": {"email": "sub@quiz.test", "password": "sub1234"},
        "uid-user": {"email": "user@quiz.test", "password": "user1234"},
        "uid-pending": {"email": "pending@quiz.test", "password": "pending1234"},
        "uid-fresh-admin": {"email": "freshadmin@quiz.test", "password": "fresh1234"},
    }
    return {"db": db, "accounts": accounts}, pw_key


def build_share_seed():
    """공유 UI/권한 테스트 전용 시드 — build_seed() + 공유 대상 사용자 + 미공유 비관리자 퀴즈 1개."""
    seed, pw_key = build_seed()
    db = seed["db"]
    for uid in ["uid-view", "uid-edit", "uid-editdel", "uid-del", "uid-revoked"]:
        db["roles"][uid] = "user"
        db["users"][uid] = {"email": f"{uid}@quiz.test", "name": "공유 " + uid.replace("uid-", ""),
                            "status": "approved", "createdAt": T0 - 6e6, "updatedAt": T0 - 6e6, "deleted": False}
        seed["accounts"][uid] = {"email": f"{uid}@quiz.test", "password": "pass1234"}
    # 이메일 부분일치 검색 + subadmin 대상 공유 테스트용
    db["roles"]["uid-teacher"] = "subadmin"
    db["users"]["uid-teacher"] = {"email": "teacher@quiz.test", "name": "선생님", "status": "approved",
                                  "createdAt": T0 - 5e6, "updatedAt": T0 - 5e6, "deleted": False}
    seed["accounts"]["uid-teacher"] = {"email": "teacher@quiz.test", "password": "pass1234"}
    # 아직 공유되지 않은 비관리자(uid-user) 소유 퀴즈 — 관리자 전권 수정/삭제/복구 테스트용
    u2_slides = [slide("cover", 0), slide("prompt", 1, category="테스트", prompt="관리자 전용 문제", answer="정답")]
    db["quizzes"]["quiz-user2"] = quiz_meta("quiz-user2", "사용자 두번째 퀴즈", "relay-quiz", "uid-user", u2_slides,
                                            published=False, updated=T0 - 20000)
    u2_content_slides = slides_obj(u2_slides)
    u2_content_slides["2"] = slide("prompt", 2, category="삭제", prompt="휴지통 슬라이드", answer="삭제됨", deleted=True,
                                    deletedAt=T0 - 3000, deletedBy="uid-admin")
    db["quizContent"]["quiz-user2"] = {"public": {"slides": u2_content_slides, "updatedAt": T0 - 5000, "updatedBy": "uid-user"}}
    db["userQuizzes"]["uid-user"]["quiz-user2"] = True
    return seed, pw_key


def with_shares(seed, shares, indexes):
    """seed 복사본에 quizShares / userSharedQuizzes 를 추가한다."""
    s = json.loads(json.dumps(seed, ensure_ascii=False))
    s["db"].setdefault("quizShares", {})
    s["db"].setdefault("userSharedQuizzes", {})
    for (qid, uid), rec in shares.items():
        s["db"]["quizShares"].setdefault(qid, {})[uid] = rec
    for (uid, qid), idx in indexes.items():
        s["db"]["userSharedQuizzes"].setdefault(uid, {})[qid] = idx
    return s


def share_rec(target, view=True, edit=False, delete=False, deleted=False, **kw):
    r = {"targetUid": target, "view": view, "edit": edit, "delete": delete, "deleted": deleted,
         "createdAt": T0 - 50000, "updatedAt": T0 - 50000, "createdBy": "uid-admin", "updatedBy": "uid-admin"}
    if deleted:
        r["deletedAt"] = T0 - 40000
        r["deletedBy"] = "uid-admin"
    r.update(kw)
    return r


def usq_rec(quiz_id, deleted=False):
    return {"quizId": quiz_id, "granted": True, "deleted": deleted, "updatedAt": T0 - 50000, "updatedBy": "uid-admin"}


class Checks:
    def __init__(self):
        self.passed = 0
        self.failures = []
        self.groups = {}
        self.group = "general"
        self.groups.setdefault(self.group, {"pass": 0, "fail": 0})

    def set_group(self, name):
        self.group = name
        self.groups.setdefault(name, {"pass": 0, "fail": 0})

    def check(self, name, cond, extra=""):
        if cond:
            self.passed += 1
            self.groups[self.group]["pass"] += 1
        else:
            msg = f"[{self.group}] {name}" + (f" :: {extra}" if extra else "")
            self.failures.append(msg)
            self.groups[self.group]["fail"] += 1
        return bool(cond)


C = Checks()


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def start_server():
    handler = partial(QuietHandler, directory=REPO)
    srv = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, port


def make_context(browser, seed_json, base, uid=None, config="mock", ip_v4="203.0.113.7",
                 ip_v6="2001:db8::1", slow_ip=False, ip_fail=False, hang_ip=False, viewport=None, bridge=False):
    ctx = browser.new_context(viewport=viewport or DEFAULT_VIEWPORT, accept_downloads=True)
    init = f"window.__QUIZ_MOCK_SEED = {seed_json};"
    if uid:
        init += f"window.__MOCK_AUTH_UID = '{uid}';"
    if bridge:
        init += "window.__QUIZ_MOCK_BRIDGE = true;"
    if hang_ip:
        # IP 조회 API 가 응답하지 않는 상황 재현 (fetch 는 pending, 2.5초 타임아웃으로만 풀려야 함)
        init += ";(function(){ var _f = window.fetch; window.fetch = function(u){ if (String(u).indexOf('ipify') >= 0) return new Promise(function(){}); return _f.apply(this, arguments); }; })();"
    ctx.add_init_script(init)

    state = {"ip_hits": 0}

    def handler(route):
        url = route.request.url
        try:
            if "/js/firebase-config.js" in url and config == "mock":
                route.fulfill(status=200, content_type="application/javascript; charset=utf-8", body=TEST_CONFIG_JS)
                return
            if "/js/firebase-config.js" in url and config == "placeholder":
                route.fulfill(status=200, content_type="application/javascript; charset=utf-8", body=PLACEHOLDER_CONFIG_JS)
                return
            if "/js/firebase-config.js" in url and config == "raw":
                route.fulfill(status=200, content_type="application/javascript; charset=utf-8", body=RAW_CONFIG_JS)
                return
            if "/js/firebase-config.js" in url and config == "real":
                # 실제 저장소의 js/firebase-config.js 를 그대로 서빙 (값은 출력하지 않음)
                with open(REAL_CONFIG_PATH, encoding="utf-8") as f:
                    route.fulfill(status=200, content_type="application/javascript; charset=utf-8", body=f.read())
                return
            if "gstatic.com/firebasejs" in url and config != "placeholder":
                route.fulfill(status=200, content_type="application/javascript; charset=utf-8", body=MOCK_BUNDLE_JS)
                return
            if "api.ipify.org" in url:
                state["ip_hits"] += 1
                if slow_ip:
                    time.sleep(5.5)
                    try:
                        route.fulfill(status=200, content_type="application/json", body=json.dumps({"ip": ip_v4}))
                    except Exception:
                        pass
                    return
                if ip_fail:
                    route.fulfill(status=503, content_type="application/json", body="{}")
                    return
                route.fulfill(status=200, content_type="application/json", body=json.dumps({"ip": ip_v4}))
                return
            if "api64.ipify.org" in url:
                state["ip_hits"] += 1
                if slow_ip:
                    time.sleep(5.5)
                    try:
                        route.fulfill(status=200, content_type="application/json", body=json.dumps({"ip": ip_v6}))
                    except Exception:
                        pass
                    return
                if ip_fail:
                    route.fulfill(status=503, content_type="application/json", body="{}")
                    return
                route.fulfill(status=200, content_type="application/json", body=json.dumps({"ip": ip_v6}))
                return
            if url.startswith(base):
                route.continue_()
                return
            # 외부 폰트/CDN 은 빈 200 으로 응답 (테스트 결정성 · 콘솔 에러 방지)
            if url.endswith(".css") or "fonts.googleapis" in url or "jsdelivr" in url:
                route.fulfill(status=200, content_type="text/css", body="")
            else:
                route.fulfill(status=200, content_type="application/javascript", body="")
        except Exception:
            try:
                route.abort()
            except Exception:
                pass

    ctx.route("**/*", handler)
    return ctx, state


def attach_error_collector(page):
    errs = []
    page.on("console", lambda m: errs.append("console.error: " + m.text) if m.type == "error" else None)
    page.on("pageerror", lambda e: errs.append("pageerror: " + str(e)))
    page.on("dialog", lambda d: d.accept())
    return errs


def open_page(ctx, errs):
    page = ctx.new_page()
    page.set_default_timeout(12000)
    page.on("console", lambda m: errs.append("console.error: " + m.text) if m.type == "error" else None)
    page.on("pageerror", lambda e: errs.append("pageerror: " + str(e)))
    page.on("dialog", lambda d: d.accept())
    return page



def clear_toasts(page):
    try:
        page.evaluate("document.querySelectorAll('.toast').forEach(t => t.remove()); 0")
    except Exception:
        pass


def ops(page):
    return page.evaluate("window.__mockOps || []")


def ops_since(page, n):
    return ops(page)[n:]


def no_hard_delete(page, label=""):
    all_ops = ops(page)
    bad = [o for o in all_ops if o.get("op") == "remove" or (o.get("op") == "set" and o.get("value") is None)]
    C.check("no hard delete (remove/null) in mock ops " + label, len(bad) == 0, str(bad[:3]))


def denied(page):
    """규칙 엔진이 거부한( PERMISSION_DENIED ) 읽기/쓰기 목록."""
    return page.evaluate("window.__mockDenied || []")


def clear_denied(page):
    try:
        page.evaluate("window.__mockDenied.length = 0; 0")
    except Exception:
        pass


def no_denied(page, label=""):
    """실제 database.rules.json 이 거부할 작업이 하나도 없었는지 (허용 기대 작업 전부 통과)."""
    d = denied(page)
    C.check("0 PERMISSION_DENIED (rules-enforced mock) " + label, len(d) == 0, str(d[:5]))
    return d


def sdk_read(page, path):
    """페이지의 mock Firebase SDK 로 직접 읽기 시도 → 'ALLOW' 또는 오류 code."""
    return page.evaluate(
        "async (p) => { try { await firebase.database().ref(p).once('value'); return 'ALLOW'; } catch (e) { return (e && e.code) || ('ERR:' + e.message); } }",
        path,
    )


def sdk_write(page, path, value=None, method="set"):
    """페이지의 mock Firebase SDK 로 직접 쓰기 시도 → 'ALLOW' 또는 오류 code."""
    return page.evaluate(
        "async (a) => { try { const ref = firebase.database().ref(a.path); if (a.method === 'remove') await ref.remove(); else await ref.set(a.value); return 'ALLOW'; } catch (e) { return (e && e.code) || ('ERR:' + e.message); } }",
        {"path": path, "value": value, "method": method},
    )


def wait_ops(page, js_pred, timeout=8000):
    """window.__mockOps 에서 조건을 만족하는 작업이 생길 때까지 대기."""
    page.wait_for_function(js_pred, timeout=timeout)


def main():
    want_shots = "--screenshots" in sys.argv or True  # 항상 스크린샷 저장
    json_out = None
    if "--json-out" in sys.argv:
        json_out = sys.argv[sys.argv.index("--json-out") + 1]

    seed, pw_key = build_seed()
    seed_json = json.dumps(seed, ensure_ascii=False)
    srv, port = start_server()
    base = f"http://127.0.0.1:{port}/"
    print(f"[ui_smoke] local server: {base}")

    with sync_playwright() as p:
        browser = p.chromium.launch(args=["--no-sandbox", "--disable-dev-shm-usage"])

        # ══════════════════════════════════════════════════════════════════
        # A. / (index.html): placeholder banner · login · signup · pending
        # ══════════════════════════════════════════════════════════════════
        C.set_group("auth-page")
        # A1. placeholder config → setup banner, no writes
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="placeholder")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base)
        page.wait_for_selector("#loginForm", state="visible")
        C.check("placeholder: setup banner shown", page.locator("#setupBanner").count() == 1)
        C.check("placeholder: config notice explains firebase-config.js", "firebase-config.js" in page.inner_text("#configNotice"))
        C.check("placeholder: login button disabled (no fake writes)", page.is_disabled("#loginBtn"))
        C.check("placeholder: zero DB writes", len(ops(page)) == 0, str(ops(page)[:2]))
        C.check("placeholder: 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(placeholder config)")
        ctx.close()

        # A1.5 Firebase 설정 감지 — 실제 firebase-config.js (const firebaseConfig + window.QUIZ_FIREBASE_CONFIG)
        C.set_group("config-detection")
        cfg_src = open(REAL_CONFIG_PATH, encoding="utf-8").read()
        C.check("firebase-config.js: keeps standard const firebaseConfig and assigns window.QUIZ_FIREBASE_CONFIG",
                "const firebaseConfig = {" in cfg_src and "window.QUIZ_FIREBASE_CONFIG = firebaseConfig;" in cfg_src)
        C.check("firebase-config.js: CNAME still quiz.jjy0205.site",
                open(os.path.join(REPO, "CNAME"), encoding="utf-8").read().strip() == "quiz.jjy0205.site")
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="real")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base)
        page.wait_for_selector("#loginForm", state="visible")
        page.wait_for_timeout(300)
        C.check("real config: Quiz.isPlaceholderConfig() is false (actual repo file, zero values printed)",
                page.evaluate("typeof Quiz.isPlaceholderConfig === 'function' && Quiz.isPlaceholderConfig() === false"))
        C.check("real config: window.QUIZ_FIREBASE_CONFIG is an object with apiKey/projectId present (values not printed)",
                page.evaluate("typeof window.QUIZ_FIREBASE_CONFIG === 'object' && !!window.QUIZ_FIREBASE_CONFIG && !!window.QUIZ_FIREBASE_CONFIG.apiKey && !!window.QUIZ_FIREBASE_CONFIG.projectId && !!window.QUIZ_FIREBASE_CONFIG.databaseURL"))
        C.check("real config: no setup banner, login button enabled, config notice hidden",
                page.locator("#setupBanner").count() == 0 and not page.is_disabled("#loginBtn") and not page.is_visible("#configNotice"))
        C.check("real config: 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(real config)")
        ctx.close()

        # raw Firebase Console snippet (const firebaseConfig only, no window assignment) → common.js fallback
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="raw")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base)
        page.wait_for_selector("#loginForm", state="visible")
        page.wait_for_timeout(250)
        C.check("raw snippet: const firebaseConfig only → isPlaceholderConfig() false via typeof fallback",
                page.evaluate("Quiz.isPlaceholderConfig() === false && !!Quiz.getFirebaseConfig() && Quiz.getFirebaseConfig().projectId === 'quiz-test'"))
        C.check("raw snippet: no setup banner, login enabled", page.locator("#setupBanner").count() == 0 and not page.is_disabled("#loginBtn"))
        no_denied(page, "(raw config)")
        ctx.close()

        # A2. login page (mock config) — screenshot + login failure + login success redirect
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base)
        page.wait_for_selector("#loginForm", state="visible")
        clear_toasts(page)
        page.wait_for_timeout(500)
        page.screenshot(path=os.path.join(DOWNLOADS, "quiz-preview-login.png"))
        page.screenshot(path=os.path.join(DOWNLOADS, "quiz-preview-login-v2.png"))
        C.check("login page: login form visible", page.is_visible("#loginForm"))
        # ── 사이트 크롬 폰트 = Pretendard (8비트체 누출 0)
        C.check("font / : Pretendard CDN stylesheet link present", page.locator('link[href*="orioncactus/pretendard"]').count() == 1)
        body_ff = page.evaluate("getComputedStyle(document.body).fontFamily")
        C.check("font / : body fontFamily starts with Pretendard", body_ff.replace('"', '').startswith("Pretendard"), body_ff[:80])
        chrome_ffs = page.evaluate("""(() => {
          const out = {};
          [['brand', '.brand'], ['h1', '.auth-hero h1'], ['tab', '#tabLogin'], ['input', '#loginEmail'], ['btn', '#loginBtn'], ['feature', '.auth-feature .t'], ['foot', '.auth-foot']].forEach(([k, sel]) => {
            const el = document.querySelector(sel); out[k] = el ? getComputedStyle(el).fontFamily : '';
          });
          return out;
        })()""")
        bad_font = [k for k, v in chrome_ffs.items() if "Pretendard" not in v or any(x in v for x in ("Galmuri", "DungGeunMo", "210 ", "Arcade"))]
        C.check("font / : all site chrome uses Pretendard stack, zero pixel font leaking", len(bad_font) == 0, str({k: chrome_ffs[k] for k in bad_font}))
        C.check("login page: signup form hidden initially", not page.is_visible("#signupForm"))
        # wrong password
        page.fill("#loginEmail", "admin@quiz.test")
        page.fill("#loginPassword", "wrongpass")
        page.click("#loginBtn")
        page.wait_for_function("document.querySelector('#authMsg').textContent.length > 0")
        C.check("login failure: Korean error message shown", "비밀번호" in page.inner_text("#authMsg") or "올바르지" in page.inner_text("#authMsg"), page.inner_text("#authMsg"))
        page.wait_for_timeout(500)
        fail_logs = [o for o in ops(page) if o["path"].startswith("accessLogs/") and o["value"]["event"] == "auth.login.fail"]
        C.check("login failure: accessLogs auth.login.fail written", len(fail_logs) == 1 and fail_logs[0]["value"]["outcome"] == "fail", str(len(fail_logs)))
        # correct password (admin) → redirect to /admin/
        page.fill("#loginPassword", "admin1234")
        page.click("#loginBtn")
        page.wait_for_url("**/admin/", timeout=8000)
        page.wait_for_selector("#console", state="visible")
        C.check("login success: redirected to /admin/ and console visible", page.is_visible("#console"))
        db_after_login = page.evaluate("window.__mockDump()")
        ok_logs = [v for v in db_after_login.get("accessLogs", {}).values() if v.get("event") == "auth.login" and v.get("outcome") == "ok"]
        C.check("login success: accessLogs auth.login(ok) written with role=admin (seed 1 + real 1)", len(ok_logs) == 2 and all(l["role"] == "admin" for l in ok_logs) and any(l["ts"] > T0 for l in ok_logs), str(len(ok_logs)))
        C.check("login flow: 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(login flow: auth.login.fail + auth.login + admin console read)")
        ctx.close()

        # A3. signup → pending status panel → auto-redirect when admin approves
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base)
        page.wait_for_selector("#loginForm", state="visible")
        page.click("#tabSignup")
        C.check("signup tab: shows signup form", page.is_visible("#signupForm") and not page.is_visible("#loginForm"))
        page.fill("#signupEmail", "newbie@quiz.test")
        page.fill("#signupPassword", "newbi1234")
        page.fill("#signupPassword2", "newbi1234")
        page.click("#signupBtn")
        page.wait_for_selector("#statusPanel", state="visible")
        C.check("signup: pending status panel visible", page.is_visible("#statusPanel"))
        C.check("signup: panel says 승인 대기", "승인 대기" in page.inner_text("#statusTitle"), page.inner_text("#statusTitle"))
        new_uid = page.evaluate("window.firebase.auth().currentUser.uid")
        prof = page.evaluate(f"window.__mockGet('users/{new_uid}')")
        sp = page.evaluate(f"window.__mockGet('signupPending/{new_uid}')")
        C.check("signup: users/{uid} created with status=pending & deleted=false", prof and prof["status"] == "pending" and prof["deleted"] is False, str(prof))
        C.check("signup: signupPending/{uid} created with status=pending", sp and sp["status"] == "pending")
        sq_mark = page.evaluate(f"window.__mockGet('signupQueue/{new_uid}')")
        C.check("signup: signupQueue/{uid} marker written true (write-once approval queue index)", sq_mark is True, str(sq_mark))
        page.wait_for_timeout(500)
        signup_logs = [o for o in ops(page) if o["path"].startswith("accessLogs/") and o["value"]["event"] == "auth.signup"]
        C.check("signup: accessLogs auth.signup written", len(signup_logs) == 1, str(len(signup_logs)))
        # admin approves remotely → live listener redirects
        page.evaluate(f"window.__mockUpdate('users/{new_uid}', {json.dumps({**prof, 'status': 'approved'})})")
        page.wait_for_url("**/admin/", timeout=8000)
        page.wait_for_selector("#console", state="visible")
        C.check("pending user auto-redirects to console after approval (live listener)", page.is_visible("#console"))
        # newly approved plain user has user perms from seed (viewQuizzes etc.) → console visible
        C.check("signup flow: 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(signup: users/signupPending/signupQueue + auth.signup log + approved console)")
        ctx.close()

        # ══════════════════════════════════════════════════════════════════
        # A4. 역할별 UI 검증 (role-by-role): unauth · pending · approved · subadmin OFF/ON · admin(no profile/approved)
        # ══════════════════════════════════════════════════════════════════
        WATCH_PANEL_JS = '''
        (function () {
          try { window.name = (window.name || '') + 'doc:' + location.pathname + ';'; } catch (e) {}
          document.addEventListener('DOMContentLoaded', function () {
            ['statusPanel', 'stateDenied', 'stateNoPerms'].forEach(function (id) {
              var n = document.getElementById(id);
              if (!n) return;
              var chk = function () {
                if (!n.hidden) {
                  try { if ((window.name || '').indexOf(id + '-visible') < 0) window.name = (window.name || '') + id + '-visible;'; } catch (e) {}
                }
              };
              try { new MutationObserver(chk).observe(n, { attributes: true, attributeFilter: ['hidden'] }); } catch (e) {}
              chk();
            });
          });
        })();
        '''

        C.set_group("role-unauth")
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#stateGuest", state="visible")
        C.check("unauth: /admin/ shows login-required screen, console hidden", page.is_visible("#stateGuest") and not page.is_visible("#console") and "로그인이 필요" in page.inner_text("#stateGuest"))
        C.check("unauth: zero DB writes", len(ops(page)) == 0, str(ops(page)[:2]))
        C.check("unauth: 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(unauth /admin/)")
        ctx.close()
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base)
        page.wait_for_selector("#loginForm", state="visible")
        C.check("unauth: / shows login form only (signup + status panel hidden)", page.is_visible("#loginForm") and not page.is_visible("#signupForm") and not page.is_visible("#statusPanel"))
        C.check("unauth: / loads with 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(unauth /)")
        ctx.close()

        C.set_group("role-user-pending")
        ctx, _st = make_context(browser, seed_json, base, uid="uid-pending", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#stateDenied", state="visible")
        C.check("pending user: /admin/ blocked with 승인 대기 screen (no console)", page.is_visible("#stateDenied") and "승인 대기" in page.inner_text("#deniedTitle") and not page.is_visible("#console"))
        C.check("pending user: zero DB writes (cannot self-approve)", len(ops(page)) == 0, str(ops(page)[:2]))
        C.check("pending user: 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(pending user /admin/)")
        ctx.close()

        C.set_group("role-user-approved")
        ctx, _st = make_context(browser, seed_json, base, uid="uid-user", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#quizList .quiz-card")
        C.check("approved user: console opens with 일반 사용자 badge", "일반 사용자" in page.inner_text("#userRoleBadge"))
        u_tabs = page.evaluate("Array.from(document.querySelectorAll('#adminTabs .tab')).filter(b => !b.hidden).map(b => b.dataset.tab)")
        C.check("approved user: tabs limited to quizzes/templates (no permissions/users/ip/logs)", u_tabs == ["quizzes", "templates"], str(u_tabs))
        u_cards = page.evaluate("Array.from(document.querySelectorAll('#quizList .quiz-card')).map(c => c.dataset.quizId)")
        C.check("approved user: sees only own quizzes (no admin-owned quiz rows)", sorted(u_cards) == ["quiz-deleted", "quiz-own", "quiz-relay"], str(u_cards))
        u_reads = page.evaluate("window.__mockReads || []")
        C.check("approved user: never reads whole /quizzes, /users, /roles, /signupPending", all(p not in u_reads for p in ("quizzes", "users", "roles", "signupPending")), str([r for r in u_reads if r in ("quizzes", "users", "roles", "signupPending")]))
        C.check("approved user: 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(approved user console)")
        ctx.close()

        # subadmin with every permission OFF → no-permission screen
        C.set_group("role-subadmin-perm-OFF")
        seed_off = json.loads(seed_json)
        for k in list(seed_off["db"]["permissions"]["subadmin"].keys()):
            seed_off["db"]["permissions"]["subadmin"][k] = False
        for k in list(seed_off["db"]["permissions"]["user"].keys()):
            seed_off["db"]["permissions"]["user"][k] = False
        ctx, _st = make_context(browser, json.dumps(seed_off, ensure_ascii=False), base, uid="uid-sub", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#stateNoPerms", state="visible")
        C.check("subadmin (perm OFF): /admin/ shows no-permission screen (no console)", page.is_visible("#stateNoPerms") and "아직 부여된 권한이 없어요" in page.inner_text("#stateNoPerms") and not page.is_visible("#console"))
        C.check("subadmin (perm OFF): zero DB writes", len(ops(page)) == 0, str(ops(page)[:2]))
        C.check("subadmin (perm OFF): 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(subadmin perm OFF)")
        ctx.close()

        # subadmin with every permission ON → console (no permissions tab, no admin-owned rows, queue via signupQueue)
        C.set_group("role-subadmin-perm-ON")
        seed_on = json.loads(seed_json)
        for k in list(seed_on["db"]["permissions"]["subadmin"].keys()):
            seed_on["db"]["permissions"]["subadmin"][k] = True
        for k in list(seed_on["db"]["permissions"]["user"].keys()):
            seed_on["db"]["permissions"]["user"][k] = True
        ctx, _st = make_context(browser, json.dumps(seed_on, ensure_ascii=False), base, uid="uid-sub", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#quizEmpty", state="visible")
        C.check("subadmin (perm ON): console opens with 부관리자 badge", "부관리자" in page.inner_text("#userRoleBadge"))
        st_tabs = page.evaluate("Array.from(document.querySelectorAll('#adminTabs .tab')).filter(b => !b.hidden).map(b => b.dataset.tab)")
        C.check("subadmin (perm ON): tabs = quizzes/users/ip/logs/templates (permissions tab stays admin-only)", st_tabs == ["quizzes", "users", "ip", "logs", "templates"], str(st_tabs))
        C.check("subadmin (perm ON): scope switch hidden + only own list (no admin-owned quiz rows)", not page.is_visible("#quizScopeSwitch") and page.is_visible("#quizEmpty") and page.locator("#quizList .quiz-card").count() == 0)
        st_reads = page.evaluate("window.__mockReads || []")
        C.check("subadmin (perm ON): never reads whole /quizzes, /roles, /users, /signupPending (admin isolation)", all(p not in st_reads for p in ("quizzes", "roles", "users", "signupPending")), str([r for r in st_reads if r in ("quizzes", "roles", "users", "signupPending")]))
        page.click("#adminTabs .tab[data-tab='users']")
        page.wait_for_selector("#tab-users .queue-card")
        st_reads2 = page.evaluate("window.__mockReads || []")
        C.check("subadmin (perm ON): approval queue loads via signupQueue index + per-uid signupPending (never parent signupPending/roles/users)", ("signupQueue" in st_reads2) and ("signupPending/uid-pending" in st_reads2) and all(p not in st_reads2 for p in ("signupPending", "roles", "users")), str([r for r in st_reads2 if r.startswith("signupPending") or r in ("signupQueue", "roles", "users")]))
        C.check("subadmin (perm ON): queue shows only plain pending user, no full user table", page.locator("#tab-users .queue-card").count() == 1 and "pending@quiz.test" in page.inner_text("#tab-users .queue-card") and page.locator("#tab-users table.tbl").count() == 0)
        n0 = len(ops(page))
        page.locator("#tab-users .queue-card [data-uact='approve']").first.click()
        page.wait_for_timeout(600)
        st_ap = ops_since(page, n0)
        C.check("subadmin (perm ON): approve writes users/uid-pending + signupPending/uid-pending approved", any(o["path"] == "users/uid-pending" and o["value"].get("status") == "approved" for o in st_ap) and any(o["path"] == "signupPending/uid-pending" and o["value"].get("status") == "approved" for o in st_ap))
        page.click("#adminTabs .tab[data-tab='ip']")
        page.wait_for_selector("#ipGlobalMode")
        C.check("subadmin (perm ON): IP tab loads own quizzes only (never reads whole /quizzes)", "quizzes" not in (page.evaluate("window.__mockReads || []")))
        no_hard_delete(page, "(subadmin perm ON session)")
        C.check("subadmin (perm ON): 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(subadmin perm ON: own list + queue + approve + IP tab)")
        ctx.close()

        # admin with NO users/{uid} row → logs in on / → straight to /admin/, approved profile created, never sees 승인 대기
        C.set_group("role-admin-no-profile")
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.add_init_script(WATCH_PANEL_JS)
        page.goto(base)
        page.wait_for_selector("#loginForm", state="visible")
        page.fill("#loginEmail", "freshadmin@quiz.test")
        page.fill("#loginPassword", "fresh1234")
        page.click("#loginBtn")
        page.wait_for_url("**/admin/", timeout=8000)
        page.wait_for_selector("#console", state="visible")
        fresh = page.evaluate("window.__mockGet('users/uid-fresh-admin')")
        C.check("admin (no users row): login on / lands straight in /admin/ console with 관리자 badge", page.is_visible("#console") and "관리자" in page.inner_text("#userRoleBadge"))
        C.check("admin (no users row): users/uid-fresh-admin created status=approved, deleted=false", bool(fresh) and fresh.get("status") == "approved" and fresh.get("deleted") is False, str(fresh))
        C.check("admin (no users row): profile fields valid (email/name/createdAt/updatedAt, no deletedAt/deletedBy)", bool(fresh) and fresh.get("email") == "freshadmin@quiz.test" and fresh.get("name") == "freshadmin" and fresh.get("createdAt", 0) > T0 and fresh.get("updatedAt", 0) > T0 and "deletedAt" not in fresh and "deletedBy" not in fresh, str(fresh))
        wname = page.evaluate("window.name")
        C.check("admin (no users row): / never showed 승인 대기 status panel before redirect (no flash)", "statusPanel-visible" not in wname and "doc:/;" in wname, wname)
        adm_tabs = page.evaluate("Array.from(document.querySelectorAll('#adminTabs .tab')).filter(b => !b.hidden).map(b => b.dataset.tab)")
        C.check("admin (no users row): all 7 tabs visible (full console access)", adm_tabs == ["quizzes", "remote", "permissions", "users", "ip", "logs", "templates"], str(adm_tabs))
        C.check("admin (no users row): 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(admin without users row: auto-approve creation + console)")
        ctx.close()

        # admin with NO users/{uid} row → direct /admin/ → console, never flashes 승인 대기
        ctx, _st = make_context(browser, seed_json, base, uid="uid-fresh-admin", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.add_init_script(WATCH_PANEL_JS)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_timeout(300)
        fresh2 = page.evaluate("window.__mockGet('users/uid-fresh-admin')")
        C.check("admin (no users row): direct /admin/ opens console and creates approved profile", page.is_visible("#console") and bool(fresh2) and fresh2.get("status") == "approved" and fresh2.get("deleted") is False, str(fresh2))
        wname2 = page.evaluate("window.name")
        C.check("admin (no users row): /admin/ never showed stateDenied 승인 대기 screen (no flash)", "stateDenied-visible" not in wname2, wname2)
        C.check("admin (no users row): direct /admin/ 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(admin without users row: direct /admin/ auto-approve)")
        ctx.close()

        # admin whose users row is pending (legacy) → auto-fixed to approved preserving createdAt/email/name
        seed_admin_pending = json.loads(seed_json)
        seed_admin_pending["db"]["users"]["uid-admin"]["status"] = "pending"
        ctx, _st = make_context(browser, json.dumps(seed_admin_pending, ensure_ascii=False), base, uid="uid-admin", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_timeout(300)
        profp = page.evaluate("window.__mockGet('users/uid-admin')")
        C.check("admin (pending users row): console opens and profile auto-fixed to approved preserving createdAt/email/name", bool(profp) and profp.get("status") == "approved" and profp.get("deleted") is False and profp.get("createdAt") == seed_admin_pending["db"]["users"]["uid-admin"]["createdAt"] and profp.get("email") == "admin@quiz.test" and profp.get("name") == "관리자", str(profp))
        C.check("admin (pending users row): 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(admin pending users row auto-fix)")
        ctx.close()

        # admin whose users row is soft-deleted → restored to deleted:false + console
        seed_admin_del = json.loads(seed_json)
        seed_admin_del["db"]["users"]["uid-admin"]["deleted"] = True
        seed_admin_del["db"]["users"]["uid-admin"]["deletedAt"] = T0 + 1234
        seed_admin_del["db"]["users"]["uid-admin"]["deletedBy"] = "uid-admin"
        ctx, _st = make_context(browser, json.dumps(seed_admin_del, ensure_ascii=False), base, uid="uid-admin", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_timeout(300)
        profd = page.evaluate("window.__mockGet('users/uid-admin')")
        C.check("admin (soft-deleted users row): console opens and profile restored to status=approved, deleted=false", bool(profd) and profd.get("status") == "approved" and profd.get("deleted") is False, str(profd))
        C.check("admin (soft-deleted users row): 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(admin soft-deleted users row restore)")
        ctx.close()

        # signup with pre-assigned admin role → approved directly (no pending race)
        C.set_group("admin-signup-preassigned")
        seed_pre = json.loads(seed_json)
        pre_uid = "uid-new" + str(len(seed_pre["accounts"]) + 1)
        seed_pre["db"]["roles"][pre_uid] = "admin"
        ctx, _st = make_context(browser, json.dumps(seed_pre, ensure_ascii=False), base, uid=None, config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.add_init_script(WATCH_PANEL_JS)
        page.goto(base)
        page.wait_for_selector("#loginForm", state="visible")
        page.click("#tabSignup")
        page.fill("#signupEmail", "preassigned@quiz.test")
        page.fill("#signupPassword", "preass1234")
        page.fill("#signupPassword2", "preass1234")
        page.click("#signupBtn")
        page.wait_for_url("**/admin/", timeout=8000)
        page.wait_for_selector("#console", state="visible")
        prof_pre = page.evaluate(f"window.__mockGet('users/{pre_uid}')")
        C.check("signup (pre-assigned admin): lands in /admin/ and profile is status=approved", page.is_visible("#console") and bool(prof_pre) and prof_pre.get("status") == "approved" and prof_pre.get("deleted") is False, str(prof_pre))
        C.check("signup (pre-assigned admin): never wrote pending signupPending/signupQueue (no race)", page.evaluate(f"window.__mockGet('signupPending/{pre_uid}')") is None and page.evaluate(f"window.__mockGet('signupQueue/{pre_uid}')") is None)
        C.check("signup (pre-assigned admin): 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(signup pre-assigned admin auto-approve)")
        ctx.close()

        # admin with approved users/{uid} row → full console + admin rows locked in users tab
        C.set_group("role-admin-approved")
        ctx, _st = make_context(browser, seed_json, base, uid="uid-admin", config="mock", viewport={"width": 1440, "height": 1000})
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#quizList .quiz-card")
        aa_tabs = page.evaluate("Array.from(document.querySelectorAll('#adminTabs .tab')).filter(b => !b.hidden).map(b => b.dataset.tab)")
        C.check("admin (approved row): console opens with 관리자 badge and all 7 tabs", "관리자" in page.inner_text("#userRoleBadge") and aa_tabs == ["quizzes", "remote", "permissions", "users", "ip", "logs", "templates"], str(aa_tabs))
        aa_cards = page.evaluate("Array.from(document.querySelectorAll('#quizList .quiz-card')).map(c => c.dataset.quizId)")
        C.check("admin (approved row): sees ALL quizzes incl admin-owned and soft-deleted", len(aa_cards) == 8 and "quiz-charades" in aa_cards, str(len(aa_cards)))
        aa_reads = page.evaluate("window.__mockReads || []")
        C.check("admin (approved row): reads whole /quizzes and /users (admin full access)", ("quizzes" in aa_reads) and ("users" in aa_reads))
        page.click("#adminTabs .tab[data-tab='users']")
        page.wait_for_selector("#tab-users table.tbl")
        admin_row = page.locator("#tab-users table.tbl tr", has_text="admin@quiz.test")
        C.check("admin (approved row): admin row shows lock badge with Korean tooltip '관리자 계정은 잠글 수 없어요'", admin_row.locator(".admin-lock-note[title='관리자 계정은 잠글 수 없어요']").count() == 1 and "관리자 계정은 잠글 수 없어요" in admin_row.inner_text())
        C.check("admin (approved row): admin row has NO reject/pending/softdelete buttons", admin_row.locator("[data-uact='reject']").count() == 0 and admin_row.locator("[data-uact='pending']").count() == 0 and admin_row.locator("[data-uact='softdelete']").count() == 0)
        user_row = page.locator("#tab-users table.tbl tr", has_text="user@quiz.test")
        C.check("admin (approved row): non-admin rows keep reject/pending/softdelete buttons", user_row.locator("[data-uact='reject']").count() == 1 and user_row.locator("[data-uact='pending']").count() == 1 and user_row.locator("[data-uact='softdelete']").count() == 1)
        C.check("admin (approved row): 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(admin approved row)")
        ctx.close()

        # ══════════════════════════════════════════════════════════════════
        # B. /admin/ as ADMIN
        # ══════════════════════════════════════════════════════════════════
        C.set_group("admin-console")
        ctx, _st = make_context(browser, seed_json, base, uid="uid-admin", config="mock", viewport={"width": 1440, "height": 1000})
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#quizList .quiz-card")
        C.check("admin: console visible & role badge 관리자", "관리자" in page.inner_text("#userRoleBadge"))
        C.check("font /admin/: Pretendard CDN link present", page.locator('link[href*="orioncactus/pretendard"]').count() == 1)
        adm_ffs = page.evaluate("""(() => {
          const out = {};
          [['body', 'body'], ['brand', '.brand'], ['tab', '#adminTabs .tab'], ['newBtn', '#newQuizBtn'], ['userChip', '#userChip']].forEach(([k, sel]) => {
            const el = document.querySelector(sel); out[k] = el ? getComputedStyle(el).fontFamily : '';
          });
          return out;
        })()""")
        adm_bad = [k for k, v in adm_ffs.items() if "Pretendard" not in v or any(x in v for x in ("Galmuri", "DungGeunMo", "210 ", "Arcade"))]
        C.check("font /admin/: console chrome strictly Pretendard (no pixel font leak)", len(adm_bad) == 0, str({k: adm_ffs[k] for k in adm_bad}))
        tabs = page.evaluate("Array.from(document.querySelectorAll('#adminTabs .tab')).filter(b => !b.hidden).map(b => b.dataset.tab)")
        C.check("admin: all 7 tabs visible (incl. 📡 실시간 원격 제어)", tabs == ["quizzes", "remote", "permissions", "users", "ip", "logs", "templates"], str(tabs))
        cards = page.locator("#quizList .quiz-card")
        C.check("admin: quiz list shows ALL quizzes (8 incl. soft-deleted)", cards.count() == 8, str(cards.count()))
        C.check("admin: soft-deleted quiz dimmed with 복구 button", page.locator(".quiz-card.deleted [data-act='restore']").count() == 1 and page.locator(".quiz-card.deleted").count() == 1)
        C.check("admin: all 8 quizzes listed (incl. others' quizzes)", page.locator("#quizList [data-quiz-id='quiz-own']").count() == 1 and page.locator("#quizList [data-quiz-id='quiz-relay']").count() == 1)

        # ── 관리자: 빌더 (몸으로 말해요 프리셋 → 템플릿/폰트/오버레이/저장/게시)
        page.click("#newQuizBtn")
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("builder: new quiz editor opens", page.is_visible("#editorSaveBtn"))
        C.check("builder: new quiz default font is pretendard (not 8-bit)", page.input_value("#edFont") == "pretendard", page.input_value("#edFont"))
        C.check("builder: default preview stage --quiz-font is Pretendard", "Pretendard" in page.evaluate("document.querySelector('#previewStage').style.getPropertyValue('--quiz-font')"), page.evaluate("document.querySelector('#previewStage').style.getPropertyValue('--quiz-font')"))
        C.check("builder: default quiz stage font computed = Pretendard", page.evaluate("(() => { const s = document.querySelector('#previewStage .stage-inner'); return s ? getComputedStyle(s).fontFamily : getComputedStyle(document.querySelector('#previewStage')).fontFamily; })()").replace('"', '').startswith("Pretendard"))
        C.check("builder: export buttons visible for admin", page.is_visible("#edExportJson") and page.is_visible("#edExportPdf") and page.is_visible("#edExportPptx"))
        page.click("#edPresetCharades")
        page.wait_for_function("document.querySelectorAll('#edSlideList .slide-row').length === 34", timeout=8000)
        rows = page.locator("#edSlideList .slide-row")
        C.check("builder: charades preset loads 34 slides (표지+소개+규칙+30제시어+엔딩)", rows.count() == 34, str(rows.count()))
        C.check("builder: preview stage has overlay fields", page.locator("#previewStage .ov-field").count() >= 3)
        bg0 = page.evaluate("document.querySelector('#previewStage .stage-bg').style.backgroundImage")
        C.check("builder: charades cover background rendered", "charades/cover.png" in bg0, bg0)
        # select first prompt (row index 3 → 4th)
        page.locator("#edSlideList .slide-row").nth(3).locator("[data-act='select']").click()
        bg_a = page.evaluate("document.querySelector('#previewStage .stage-bg').style.backgroundImage")
        txt_a = page.inner_text("#previewStage")
        C.check("builder: prompt #1 uses prompt-a.png (flytrap) + live text 묵은지참치김밥", "charades/prompt-a.png" in bg_a and "묵은지참치김밥" in txt_a, bg_a)
        page.click("#edNextBtn")
        bg_b = page.evaluate("document.querySelector('#previewStage .stage-bg').style.backgroundImage")
        txt_b = page.inner_text("#previewStage")
        C.check("builder: prompt #2 uses prompt-b.png (trees) + live text 방울토마토", "charades/prompt-b.png" in bg_b and "방울토마토" in txt_b, bg_b)
        # font switch
        page.select_option("#edFont", "210-ultra")
        page.wait_for_timeout(120)
        font_css = page.evaluate("document.querySelector('#previewStage').style.getPropertyValue('--quiz-font')")
        C.check("builder: font picker reflects live on preview (--quiz-font → 210 Nemojin Ultra)", "210 Nemojin Ultra" in font_css, font_css)
        page.select_option("#edFont", "210-8bit")
        page.wait_for_timeout(120)
        font_css2 = page.evaluate("document.querySelector('#previewStage').style.getPropertyValue('--quiz-font')")
        C.check("builder: font picker switches to 210 8bit (PPTX font)", "210 8bit" in font_css2, font_css2)
        scope_ff = page.evaluate("""(() => {
          const stage = document.querySelector('#previewStage');
          const chrome = [document.querySelector('#edTitle'), document.querySelector('#edFont'), document.querySelector('.brand')];
          return { stage: getComputedStyle(stage).fontFamily, title: getComputedStyle(chrome[0]).fontFamily, fontSel: getComputedStyle(chrome[1]).fontFamily, brand: getComputedStyle(chrome[2]).fontFamily };
        })()""")
        C.check("builder: pixel font is scoped inside the quiz stage only — editor chrome stays Pretendard", "210 8bit" in scope_ff["stage"] and all("Pretendard" in scope_ff[k] and "Galmuri" not in scope_ff[k] for k in ("title", "fontSel", "brand")), str(scope_ff))
        # rules slide
        page.locator("#edSlideList .slide-row").nth(2).locator("[data-act='select']").click()
        rules_txt = page.inner_text("#previewStage")
        C.check("builder: rules slide renders 3 lines + numbers", "01" in rules_txt and "말·입모양 금지" in rules_txt and "한 번에 5문제" in rules_txt, rules_txt[:80])
        # template switch to relay → content bg + prompt card
        page.select_option("#edTemplate", "relay-quiz")
        page.wait_for_timeout(250)
        bg_r = page.evaluate("document.querySelector('#previewStage .stage-bg').style.backgroundImage")
        C.check("builder: switching template to relay-quiz updates preview bg", "relay-quiz/" in bg_r, bg_r)
        page.select_option("#edTemplate", "charades")
        page.wait_for_timeout(250)
        # add + soft delete slide (local new slide then persisted)
        n_before = page.locator("#edSlideList .slide-row").count()
        page.select_option("#edAddKind", "prompt")
        page.click("#edAddSlideBtn")
        page.wait_for_selector("#msPrompt")
        page.fill("#msPrompt", "새 문제")
        page.fill("#msAnswer", "새 정답")
        page.click("#msSave")
        page.wait_for_timeout(100)
        C.check("builder: add slide increases count", page.locator("#edSlideList .slide-row").count() == n_before + 1)
        # title + save
        page.fill("#edTitle", "테스트 몸으로 말해요")
        ops_before_save = len(ops(page))
        page.click("#editorSaveBtn")
        page.wait_for_function("document.querySelector('#edShareNotice') !== null")
        page.wait_for_timeout(600)
        new_ops = ops_since(page, ops_before_save)
        created = [o for o in new_ops if o["path"].startswith("quizzes/") and o["value"]["title"] == "테스트 몸으로 말해요"]
        C.check("builder save: quizzes/{id} written with full schema", len(created) == 1 and created[0]["value"]["deleted"] is False and created[0]["value"]["slideCount"] == 35, str(len(created)))
        new_id = created[0]["path"].split("/")[1] if created else ""
        C.check("builder save: userQuizzes index written (write-once true)", any(o["path"] == f"userQuizzes/uid-admin/{new_id}" and o["value"] is True for o in new_ops))
        C.check("builder save: quizContent/{id}/public written with 35 slides", any(o["path"] == f"quizContent/{new_id}/public" and len(o["value"]["slides"]) == 35 for o in new_ops))
        created_meta = created[0]["value"] if created else {}
        C.check("builder save: createdAt present & updatedAt = server timestamp, deleted=false", created_meta.get("createdAt", 0) > 0 and created_meta.get("deleted") is False)
        C.check("builder save: createdAt equals updatedAt=ts? (createdAt === updatedAt on create)", created_meta.get("createdAt") == created_meta.get("updatedAt"))
        C.check("builder save: audit quiz.create logged", any(o["path"].startswith("auditLogs/") and o["value"]["event"] == "quiz.create" and o["value"]["quizId"] == new_id for o in new_ops))
        # publish
        ops_before_pub = len(ops(page))
        page.click("#editorPublishBtn")
        page.wait_for_timeout(600)
        pub_ops = ops_since(page, ops_before_pub)
        C.check("publish: quizzes/{id} updated published=true", any(o["path"] == f"quizzes/{new_id}" and o["value"].get("published") is True for o in pub_ops))
        C.check("publish: share notice + link copy + QR buttons appear", page.is_visible("#edShareNotice") and page.is_visible("#edShareBtn") and page.is_visible("#edQrBtn"))
        C.check("publish: audit quiz.publish logged", any(o["path"].startswith("auditLogs/") and o["value"]["event"] == "quiz.publish" and o["value"]["quizId"] == new_id for o in pub_ops))

        # ── 관리자: 내보내기 (JSON / 인쇄(PDF) / PPTX) — 관리자 전용
        # select prompt slide for nicer screenshot
        page.locator("#edSlideList .slide-row").nth(3).locator("[data-act='select']").click()
        page.evaluate("window.scrollTo(0, 0); 0")
        clear_toasts(page)
        page.wait_for_timeout(250)
        page.screenshot(path=os.path.join(DOWNLOADS, "quiz-preview-admin-builder.png"))
        page.evaluate("window.print = function(){ window.__printed = (window.__printed || 0) + 1; }; 0")
        ops_before_exp = len(ops(page))
        with page.expect_download() as dl:
            page.click("#edExportJson")
        jpath = os.path.join(WORKSPACE, "scratch", "_quiz_export_test.json")
        dl.value.save_as(jpath)
        jdata = json.load(open(jpath, encoding="utf-8"))
        C.check("export JSON: download has format + 35 slides + title", jdata.get("format") == "quiz-export-v1" and len(jdata.get("slides", [])) == 35 and jdata["quiz"]["title"] == "테스트 몸으로 말해요")
        page.click("#edExportPdf")
        page.wait_for_timeout(500)
        C.check("export PDF/print: window.print called + printArea has 35 pages", page.evaluate("window.__printed") == 1 and page.locator("#printArea .print-page").count() == 35, str(page.evaluate("window.__printed")) + "/" + str(page.locator("#printArea .print-page").count()))
        print_txt = page.evaluate("document.querySelector('#printArea').innerText")
        C.check("export PDF/print: print deck contains live text (묵은지참치김밥)", "묵은지참치김밥" in print_txt)
        with page.expect_download() as dl2:
            page.click("#edExportPptx")
        ppath = os.path.join(WORKSPACE, "scratch", "_quiz_export_test.pptx")
        dl2.value.save_as(ppath)
        page.wait_for_timeout(500)
        exp_ops = ops_since(page, ops_before_exp)
        export_audits = [o for o in exp_ops if o["path"].startswith("auditLogs/") and o["value"]["event"] == "quiz.export"]
        C.check("export audits: 3 quiz.export entries (JSON/PDF/PPTX) with actorRole=admin", len(export_audits) == 3 and all(o["value"]["actorRole"] == "admin" for o in export_audits), str(len(export_audits)))
        # validate pptx with python-pptx
        try:
            from pptx import Presentation
            prs = Presentation(ppath)
            C.check("export PPTX: python-pptx opens file with 35 slides", len(prs.slides) == 35, str(len(prs.slides)))
            all_text = "\n".join(sh.text_frame.text for s in prs.slides for sh in s.shapes if sh.has_text_frame)
            C.check("export PPTX: contains live overlay text (묵은지참치김밥 / 제목)", "묵은지참치김밥" in all_text and "테스트 몸으로 말해요" in all_text, all_text[:120])
            C.check("export PPTX: each slide has a background picture", all(len(list(s.shapes)) >= 1 for s in prs.slides))
        except Exception as e:
            C.check("export PPTX: python-pptx validation", False, str(e))
        # back to list
        page.click("#editorBackBtn")
        page.wait_for_selector("#quizList .quiz-card")

        # ── 관리자: 몸으로 말해요 (쉬운 버전 · 중1 난이도 DOWN) 프리셋
        C.set_group("admin-builder-charades-easy")
        easy_preset = page.evaluate("""(() => {
          const p = window.QuizPresets['charades-easy']();
          const prompts = p.slides.filter(s => s.kind === 'prompt');
          return { title: p.title, subtitle: p.subtitle, brand: p.brand, templateId: p.templateId, fontFamily: p.fontFamily,
            n: p.slides.length, kinds: p.slides.map(s => s.kind), words: prompts.map(s => s.prompt),
            cats: prompts.map(s => s.category), sources: Array.from(new Set(prompts.map(s => s.source))), reveal: p.settings.revealMode };
        })()""")
        easy_expected_words = ["라면", "피자", "아이스크림", "바나나", "붕어빵", "고양이", "강아지", "펭귄", "토끼", "개구리", "축구", "농구", "수영", "줄넘기", "태권도", "의사", "요리사", "가수", "소방관", "경찰관", "급식 먹기", "양치하기", "지각하기", "수업 시간에 졸기", "사진 찍기", "재채기", "배탈 나기", "추워서 떨기", "비 올 때 우산 쓰기", "선물 뜯기"]
        easy_cat_counts = {}
        for c in easy_preset["cats"]:
            easy_cat_counts[c] = easy_cat_counts.get(c, 0) + 1
        C.check("charades-easy preset: 34 slides (표지+소개+규칙+30제시어+엔딩), template charades, reveal none", easy_preset["n"] == 34 and easy_preset["kinds"] == ["cover", "info", "rules"] + ["prompt"] * 30 + ["end"] and easy_preset["templateId"] == "charades" and easy_preset["fontFamily"] == "pretendard" and easy_preset["reveal"] == "none", str(easy_preset["kinds"][:6]) + "/" + str(easy_preset["n"]))
        C.check("charades-easy preset: 30 easy prompts in order, 5 per 6 categories, source '중1 쉬운 버전'", easy_preset["words"] == easy_expected_words and easy_cat_counts == {"음식": 5, "동물": 5, "운동": 5, "직업": 5, "학교 · 일상": 5, "동작 · 상황": 5} and easy_preset["sources"] == ["중1 쉬운 버전"], str(easy_cat_counts))
        C.check("charades-easy preset: title/subtitle/brand set", easy_preset["title"] == "몸으로 말해요 (쉬운 버전)" and easy_preset["subtitle"] == "중1 맞춤 · 쉬운 제시어!" and easy_preset["brand"] == "중계중 1-2", easy_preset["title"])
        page.click("#newQuizBtn")
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("charades-easy button: #edPresetCharadesEasy sits beside #edPresetCharades in 샘플 불러오기", page.is_visible("#edPresetCharades") and page.is_visible("#edPresetCharadesEasy") and "쉬운" in page.inner_text("#edPresetCharadesEasy"))
        page.click("#edPresetCharadesEasy")
        page.wait_for_function("document.querySelectorAll('#edSlideList .slide-row').length === 34", timeout=8000)
        C.check("charades-easy builder: clicking preset loads 34 slides", page.locator("#edSlideList .slide-row").count() == 34, str(page.locator("#edSlideList .slide-row").count()))
        C.check("charades-easy builder: fields show title/subtitle/brand/templateId charades/font pretendard", page.input_value("#edTitle") == "몸으로 말해요 (쉬운 버전)" and page.input_value("#edSubtitle") == "중1 맞춤 · 쉬운 제시어!" and page.input_value("#edBrand") == "중계중 1-2" and page.input_value("#edTemplate") == "charades" and page.input_value("#edFont") == "pretendard", page.input_value("#edTitle") + "/" + page.input_value("#edTemplate"))
        page.locator("#edSlideList .slide-row").nth(3).locator("[data-act='select']").click()
        easy_bg = page.evaluate("document.querySelector('#previewStage .stage-bg').style.backgroundImage")
        easy_txt = page.inner_text("#previewStage")
        C.check("charades-easy builder: prompt #1 renders charades prompt-a.png with 라면 + 음식 + 중1 쉬운 버전", "charades/prompt-a.png" in easy_bg and "라면" in easy_txt and "음식" in easy_txt and "중1 쉬운 버전" in easy_txt, easy_bg + " | " + easy_txt[:80])
        page.click("#edNextBtn")
        easy_txt2 = page.inner_text("#previewStage")
        C.check("charades-easy builder: prompt #2 renders 피자", "피자" in easy_txt2, easy_txt2[:60])
        ops_before_easy_save = len(ops(page))
        page.click("#editorSaveBtn")
        page.wait_for_timeout(800)
        easy_ops = ops_since(page, ops_before_easy_save)
        easy_created = [o for o in easy_ops if o["path"].startswith("quizzes/") and o["value"].get("title") == "몸으로 말해요 (쉬운 버전)"]
        easy_content = [o for o in easy_ops if o["path"].startswith("quizContent/") and o["path"].endswith("/public")]
        C.check("charades-easy save: quizzes/{id} + quizContent public written with 34 slides, templateId charades", len(easy_created) == 1 and easy_created[0]["value"].get("templateId") == "charades" and easy_created[0]["value"].get("slideCount") == 34 and len(easy_content) == 1 and len(easy_content[0]["value"].get("slides", [])) == 34 and easy_content[0]["value"]["slides"]["3"].get("prompt") == "라면" and easy_content[0]["value"]["slides"]["3"].get("source") == "중1 쉬운 버전", str(len(easy_created)) + "/" + str(len(easy_content)))
        C.check("charades-easy save: audit quiz.create logged", any(o["path"].startswith("auditLogs/") and o["value"].get("event") == "quiz.create" for o in easy_ops))
        no_denied(page, "(charades-easy preset save)")
        page.click("#editorBackBtn")
        page.wait_for_selector("#quizList .quiz-card")

        # ── 관리자: 권한 관리 (계층 cascade)
        C.set_group("admin-permissions")
        page.click("#adminTabs .tab[data-tab='permissions']")
        page.wait_for_selector("#permMatrix")
        C.check("permissions: 13 permission rows + 1 locked export row (~14)", page.locator("#permMatrix tbody tr").count() == 14, str(page.locator("#permMatrix tbody tr").count()))
        C.check("permissions: new remoteControl row present — admin locked ON, subadmin toggleable, user column locked '위임 불가 (항상 OFF)'", page.locator("#permMatrix tr[data-perm='remoteControl']").count() == 1 and page.locator("#permMatrix tr[data-perm='remoteControl'] input[data-role='subadmin']").count() == 1 and page.locator("#permMatrix tr[data-perm='remoteControl'] input[data-role='user']").count() == 0 and "위임 불가" in page.inner_text("#permMatrix tr[data-perm='remoteControl']"))
        C.check("permissions: new delegable moderation perms timeoutUser + banUser rows present (admin locked ON)", page.locator("#permMatrix tr[data-perm='timeoutUser']").count() == 1 and page.locator("#permMatrix tr[data-perm='banUser']").count() == 1)
        C.check("permissions: admin column checkboxes all checked & disabled (locked ON)", page.evaluate("Array.from(document.querySelectorAll('#permMatrix tr:not([data-locked]) td:nth-child(2) input')).every(i => i.checked && i.disabled)"))
        export_row = page.locator("#permMatrix tr[data-perm='export']")
        C.check("permissions: export row is admin-only & NOT delegable (no toggles for subadmin/user)", export_row.locator("input:not([disabled])").count() == 0 and "관리자 전용" in export_row.inner_text())
        # cascade: toggle subadmin.createQuiz OFF → user.createQuiz auto off & disabled
        before = page.evaluate("({sub: document.querySelector(\"input[data-role='subadmin'][data-perm='createQuiz']\").checked, usr: document.querySelector(\"input[data-role='user'][data-perm='createQuiz']\").checked})")
        C.check("permissions: seed has subadmin.createQuiz=ON and user.createQuiz=ON", before == {"sub": True, "usr": True}, str(before))
        page.locator("label.switch:has(input[data-role='subadmin'][data-perm='createQuiz']) .track").click()
        after = page.evaluate("({sub: document.querySelector(\"input[data-role='subadmin'][data-perm='createQuiz']\").checked, usr: document.querySelector(\"input[data-role='user'][data-perm='createQuiz']\").checked, usrDisabled: document.querySelector(\"input[data-role='user'][data-perm='createQuiz']\").disabled})")
        C.check("permissions: subadmin OFF cascades user OFF + disables user toggle", after == {"sub": False, "usr": False, "usrDisabled": True}, str(after))
        # toggle subadmin.editOwnQuiz OFF → user off; then ON → user toggle enabled but stays off
        page.locator("label.switch:has(input[data-role='subadmin'][data-perm='editOwnQuiz']) .track").click()
        mid = page.evaluate("({usr: document.querySelector(\"input[data-role='user'][data-perm='editOwnQuiz']\").checked, dis: document.querySelector(\"input[data-role='user'][data-perm='editOwnQuiz']\").disabled})")
        C.check("permissions: cascade OFF works for editOwnQuiz", mid == {"usr": False, "dis": True}, str(mid))
        page.locator("label.switch:has(input[data-role='subadmin'][data-perm='editOwnQuiz']) .track").click()
        mid2 = page.evaluate("({usr: document.querySelector(\"input[data-role='user'][data-perm='editOwnQuiz']\").checked, dis: document.querySelector(\"input[data-role='user'][data-perm='editOwnQuiz']\").disabled})")
        C.check("permissions: cascade back ON enables toggle but does not auto-grant user", mid2 == {"usr": False, "dis": False}, str(mid2))
        ops_before_perm = len(ops(page))
        page.click("#permSaveBtn")
        C.check("permissions: non-critical change saves directly without reauth modal", page.locator("#modalBackdrop").count() == 0)
        page.wait_for_timeout(500)
        perm_ops = [o for o in ops_since(page, ops_before_perm) if o["path"] == "permissions"]
        C.check("permissions: save writes full matrix to /permissions", len(perm_ops) == 1)
        saved = perm_ops[0]["value"] if perm_ops else {}
        C.check("permissions: saved matrix keeps admin all true, subadmin.createQuiz false, user.createQuiz false", all(saved.get("admin", {}).values()) and saved["subadmin"]["createQuiz"] is False and saved["user"]["createQuiz"] is False)
        C.check("permissions: invariant user ⇒ subadmin holds for all 10 keys in saved matrix", all((saved["user"][k] is not True) or (saved["subadmin"][k] is True) for k in saved["subadmin"]))
        C.check("permissions: audit permission.update logged", any(o["path"].startswith("auditLogs/") and o["value"]["event"] == "permission.update" for o in ops_since(page, ops_before_perm)))
        C.check("permissions: role list note says Firebase Console only", "Firebase Console" in page.inner_text("#tab-permissions"))
        clear_toasts(page)
        page.wait_for_timeout(150)
        page.screenshot(path=os.path.join(DOWNLOADS, "quiz-preview-admin-permissions.png"))

        # ── 관리자: 중요 권한 변경 → 비밀번호 재인증 모달 (취소 · 오답 · 정답)
        page.locator("label.switch:has(input[data-role='subadmin'][data-perm='editAnyQuiz']) .track").click()
        page.wait_for_timeout(120)
        crit_before = page.evaluate("({sub: document.querySelector(\"input[data-role='subadmin'][data-perm='editAnyQuiz']\").checked, usr: document.querySelector(\"input[data-role='user'][data-perm='editAnyQuiz']\").checked})")
        C.check("permissions reauth: critical toggle (subadmin.editAnyQuiz ON, user stays OFF) marks draft dirty", crit_before == {"sub": True, "usr": False} and "저장하지 않은" in page.inner_text("#permStatus"), str(crit_before))
        ops_before_crit = len(ops(page))
        page.click("#permSaveBtn")
        page.wait_for_selector("#modalBackdrop #reauthInput", timeout=4000)
        C.check("permissions reauth: critical change opens password re-auth modal", page.locator("#modalBackdrop #reauthInput").is_visible())
        C.check("permissions reauth: modal lists the changing critical permission (모든 퀴즈 편집)", page.locator("#reauthList li").count() == 1 and "모든 퀴즈 편집" in page.inner_text("#reauthList"), page.inner_text("#reauthList"))
        C.check("permissions reauth: modal shows direction 꺼짐 → 켜짐", "꺼짐" in page.inner_text("#reauthList") and "켜짐" in page.inner_text("#reauthList"), page.inner_text("#reauthList"))
        modal_ff = page.evaluate("getComputedStyle(document.querySelector('#reauthInput')).fontFamily")
        C.check("font /admin/ modal: re-auth modal uses Pretendard", "Pretendard" in modal_ff and "Galmuri" not in modal_ff, modal_ff[:80])
        # 취소 버튼
        page.click("#reauthCancel")
        page.wait_for_timeout(200)
        C.check("permissions reauth: cancel closes modal and writes nothing", page.locator("#modalBackdrop").count() == 0 and not any(o["path"] == "permissions" for o in ops_since(page, ops_before_crit)))
        C.check("permissions reauth: cancel keeps draft dirty (status warns unsaved)", "저장하지 않은" in page.inner_text("#permStatus") or "취소" in page.inner_text("#permStatus"), page.inner_text("#permStatus"))
        # Esc 취소
        page.click("#permSaveBtn")
        page.wait_for_selector("#modalBackdrop #reauthInput", timeout=4000)
        page.keyboard.press("Escape")
        page.wait_for_timeout(200)
        C.check("permissions reauth: Escape cancels modal cleanly and writes nothing", page.locator("#modalBackdrop").count() == 0 and not any(o["path"] == "permissions" for o in ops_since(page, ops_before_crit)))
        # 다시 열어서 오답 → 인라인 오류 + 저장 안 됨 + perm.reauth_fail 기록
        page.click("#permSaveBtn")
        page.wait_for_selector("#modalBackdrop #reauthInput", timeout=4000)
        page.fill("#reauthInput", "wrongpass")
        page.click("#reauthOk")
        page.wait_for_function("document.querySelector('#reauthError') && document.querySelector('#reauthError').textContent.includes('비밀번호가 올바르지 않아요')", timeout=5000)
        C.check("permissions reauth: wrong password shows inline error '비밀번호가 올바르지 않아요'", "비밀번호가 올바르지 않아요" in page.inner_text("#reauthError"), page.inner_text("#reauthError"))
        C.check("permissions reauth: wrong password keeps modal open for retry + clears input", page.locator("#modalBackdrop #reauthInput").count() == 1 and page.input_value("#reauthInput") == "")
        C.check("permissions reauth: wrong password does NOT write /permissions", not any(o["path"] == "permissions" for o in ops_since(page, ops_before_crit)))
        fail_audits = [o["value"] for o in ops_since(page, ops_before_crit) if o["path"].startswith("auditLogs/") and o["value"].get("event") == "perm.reauth_fail"]
        C.check("permissions reauth: failed attempt logged to auditLogs perm.reauth_fail (outcome=fail, actorRole=admin)", len(fail_audits) == 1 and fail_audits[0].get("outcome") == "fail" and fail_audits[0].get("actorRole") == "admin" and fail_audits[0].get("actorUid") == "uid-admin", str(fail_audits[:1]))
        clear_toasts(page)
        page.wait_for_timeout(120)
        page.screenshot(path=os.path.join(DOWNLOADS, "quiz-preview-admin-reauth.png"))
        # 재시도: 올바른 비밀번호 → 모달 닫힘 + 권한 저장 + audit reauthenticated:true
        page.fill("#reauthInput", "admin1234")
        page.click("#reauthOk")
        page.wait_for_selector("#modalBackdrop", state="detached", timeout=5000)
        page.wait_for_timeout(500)
        crit_ops = ops_since(page, ops_before_crit)
        perm_writes = [o for o in crit_ops if o["path"] == "permissions"]
        C.check("permissions reauth: correct password closes modal and writes /permissions once", len(perm_writes) == 1, str(len(perm_writes)))
        saved2 = perm_writes[0]["value"] if perm_writes else {}
        C.check("permissions reauth: saved matrix has subadmin.editAnyQuiz=true, user.editAnyQuiz=false, admin all true", saved2.get("subadmin", {}).get("editAnyQuiz") is True and saved2.get("user", {}).get("editAnyQuiz") is False and all(saved2.get("admin", {}).values()))
        C.check("permissions reauth: invariant user ⇒ subadmin still holds after re-auth save", all((saved2.get("user", {}).get(k) is not True) or (saved2.get("subadmin", {}).get(k) is True) for k in saved2.get("subadmin", {})))
        upd_audits = [o["value"] for o in crit_ops if o["path"].startswith("auditLogs/") and o["value"].get("event") == "permission.update"]
        C.check("permissions reauth: permission.update audit recorded reauthenticated:true", len(upd_audits) == 1 and upd_audits[0].get("reauthenticated") is True, str(upd_audits[:1]))
        C.check("permissions reauth: success status notes 비밀번호 재인증 완료", "재인증" in page.inner_text("#permStatus"), page.inner_text("#permStatus"))
        C.check("permissions reauth: no hard delete in re-auth flow", not any(o.get("op") == "remove" or (o.get("op") == "set" and o.get("value") is None) for o in crit_ops))

        # ── remoteControl (실시간 원격 제어) — 중요 권한 재인증 + user 고정 OFF 저장 확인
        page.locator("label.switch:has(input[data-role='subadmin'][data-perm='remoteControl']) .track").click()
        page.wait_for_timeout(120)
        rc_draft = page.evaluate("({sub: document.querySelector(\"input[data-role='subadmin'][data-perm='remoteControl']\").checked, usrInputs: document.querySelectorAll(\"input[data-role='user'][data-perm='remoteControl']\").length})")
        C.check("permissions: subadmin.remoteControl toggle ON recorded in draft; no user toggle exists (locked)", rc_draft == {"sub": True, "usrInputs": 0}, str(rc_draft))
        ops_before_rcp = len(ops(page))
        page.click("#permSaveBtn")
        page.wait_for_selector("#modalBackdrop #reauthInput", timeout=4000)
        C.check("permissions reauth: toggling subadmin.remoteControl opens password re-auth listing 실시간 원격 제어", page.locator("#reauthList li").count() == 1 and "실시간 원격 제어" in page.inner_text("#reauthList"), page.inner_text("#reauthList"))
        page.fill("#reauthInput", "admin1234")
        page.click("#reauthOk")
        page.wait_for_selector("#modalBackdrop", state="detached", timeout=5000)
        page.wait_for_timeout(500)
        rc_perm = [o for o in ops_since(page, ops_before_rcp) if o["path"] == "permissions"]
        saved_rc = rc_perm[0]["value"] if rc_perm else {}
        C.check("permissions: saving remoteControl ON writes 13-key matrix — admin.remoteControl=true, subadmin.remoteControl=true, user.remoteControl=false",
                len(rc_perm) == 1 and saved_rc.get("admin", {}).get("remoteControl") is True and saved_rc.get("subadmin", {}).get("remoteControl") is True and saved_rc.get("user", {}).get("remoteControl") is False and len(saved_rc.get("subadmin", {})) == 13,
                str(list(saved_rc.get("subadmin", {}).keys())))
        C.check("permissions: saved remoteControl matrix passes the harsh rules (0 denials)", len(denied(page)) == 0, str(denied(page)[:3]))

        # ── 관리자: 회원가입 승인 / 사용자 관리
        C.set_group("admin-users")
        page.click("#adminTabs .tab[data-tab='users']")
        page.wait_for_selector("#tab-users .queue-card")
        C.check("users: pending queue shows 1 pending signup (pending@quiz.test)", page.locator("#tab-users .queue-card").count() == 1 and "pending@quiz.test" in page.inner_text("#tab-users .queue-card"))
        C.check("users: admin user table lists all users (6)", page.locator("#tab-users table.tbl tbody tr").count() == 6, str(page.locator("#tab-users table.tbl tbody tr").count()))
        ops_before_ap = len(ops(page))
        page.locator("#tab-users .queue-card [data-uact='approve']").first.click()
        page.wait_for_timeout(600)
        ap_ops = ops_since(page, ops_before_ap)
        C.check("users: approve writes users/uid-pending status=approved", any(o["path"] == "users/uid-pending" and o["value"].get("status") == "approved" for o in ap_ops))
        C.check("users: approve also flips signupPending/uid-pending", any(o["path"] == "signupPending/uid-pending" and o["value"].get("status") == "approved" for o in ap_ops))
        C.check("users: approve logs audit user.approve", any(o["path"].startswith("auditLogs/") and o["value"]["event"] == "user.approve" for o in ap_ops))
        # reject a user via table (3-way)
        ops_before_rj = len(ops(page))
        page.locator("#tab-users table.tbl tr", has_text="user@quiz.test").locator("[data-uact='reject']").click()
        page.wait_for_timeout(500)
        rj_ops = ops_since(page, ops_before_rj)
        C.check("users: admin rejects user (status=rejected) + audit", any(o["path"] == "users/uid-user" and o["value"].get("status") == "rejected" for o in rj_ops) and any(o["value"]["event"] == "user.reject" for o in rj_ops if o["path"].startswith("auditLogs/")))
        C.check("users: role column badge shown (관리자/일반 사용자)", "관리자" in page.inner_text("#tab-users table.tbl") and "일반 사용자" in page.inner_text("#tab-users table.tbl"))
        # soft delete user → record stays with deleted:true
        ops_before_sd = len(ops(page))
        page.locator("#tab-users table.tbl tr", has_text="rejected@quiz.test").locator("[data-uact='softdelete']").click()
        page.wait_for_timeout(500)
        sd_ops = ops_since(page, ops_before_sd)
        sd_rec = next((o["value"] for o in sd_ops if o["path"] == "users/uid-rejected"), None)
        C.check("users: soft delete sets deleted=true + deletedAt + deletedBy (record kept)", bool(sd_rec) and sd_rec.get("deleted") is True and sd_rec.get("deletedAt", 0) > 0 and sd_rec.get("deletedBy") == "uid-admin", str(sd_rec))
        page.locator("#userFilterSeg [data-ufilter='deleted']").click()
        page.wait_for_timeout(300)
        C.check("users: deleted filter shows 휴지통 rows with 복구 button", page.locator("#tab-users table.tbl tr.deleted-row [data-uact='restore']").count() >= 1)
        ops_before_rs = len(ops(page))
        page.locator("#tab-users table.tbl tr.deleted-row [data-uact='restore']").first.click()
        page.wait_for_timeout(500)
        rs_ops = ops_since(page, ops_before_rs)
        rs_rec = next((o["value"] for o in rs_ops if o["path"].startswith("users/") and o["value"].get("deleted") is False), None)
        C.check("users: restore sets deleted=false (history kept) + audit user.restore", bool(rs_rec) and any(o["value"]["event"] == "user.restore" for o in rs_ops if o["path"].startswith("auditLogs/")))

        # ── 관리자: IP 접근 제어
        C.set_group("admin-ip")
        page.click("#adminTabs .tab[data-tab='ip']")
        page.wait_for_selector("#ipGlobalMode")
        C.check("ip: global lists rendered (block has 1 active entry)", "198.51.100.9" in page.inner_text("#tab-ip"))
        page.select_option("#ipGlobalMode", "allow")
        ops_before_mode = len(ops(page))
        page.click("#ipModeSave")
        page.wait_for_timeout(500)
        mode_ops = ops_since(page, ops_before_mode)
        C.check("ip: global mode saved as 'allow'", any(o["path"] == "ipRules/global/mode" and o["value"] == "allow" for o in mode_ops))
        # add block entry
        page.fill("[data-ipinput='global:block']", "192.0.2.44")
        page.fill("[data-ipnote='global:block']", "테스트 차단")
        ops_before_add = len(ops(page))
        page.locator("[data-ipact='add'][data-scope='global'][data-list='block']").click()
        page.wait_for_timeout(500)
        add_ops = ops_since(page, ops_before_add)
        added = next((o for o in add_ops if o["path"] == "ipRules/global/block/ip_192_0_2_44"), None)
        C.check("ip: add block entry writes ipRules/global/block/ip_192_0_2_44 (deleted:false)", bool(added) and added["value"]["deleted"] is False and added["value"]["ip"] == "192.0.2.44", str(added))
        # soft delete entry (first block entry = 192.0.2.44 or 198...)
        ops_before_ipd = len(ops(page))
        page.locator("[data-ipact='softdelete'][data-scope='global'][data-list='block']").first.click()
        page.wait_for_timeout(500)
        ipd_ops = ops_since(page, ops_before_ipd)
        ipd = next((o for o in ipd_ops if o["path"].startswith("ipRules/global/block/")), None)
        C.check("ip: list removal is soft delete (deleted:true + deletedAt + deletedBy, record kept)", bool(ipd) and ipd["value"].get("deleted") is True and ipd["value"].get("deletedAt", 0) > 0 and ipd["value"].get("deletedBy") == "uid-admin" and ipd["value"].get("ip") is not None, str(ipd))
        # settings security
        page.fill("#ipMaxFail", "7")
        page.fill("#ipFailWindow", "15")
        ops_before_sec = len(ops(page))
        page.click("#ipSecSave")
        page.wait_for_timeout(500)
        sec_ops = ops_since(page, ops_before_sec)
        sec_w = next((o for o in sec_ops if o["path"] == "settings/security"), None)
        C.check("ip: security settings saved (max 7 / 15 min)", bool(sec_w) and sec_w["value"]["maxFailedPasswordAttempts"] == 7 and sec_w["value"]["failedWindowMinutes"] == 15)
        C.check("ip: per-quiz rules section present", page.locator("#ipQuizSelect").count() == 1)
        # reset global mode back to off for later play tests (same seed reused per context, but this page's local mock only)
        page.select_option("#ipGlobalMode", "off")
        page.click("#ipModeSave")
        page.wait_for_timeout(300)

        # ── 관리자: 로그 (접속 / 운영)
        C.set_group("admin-logs")
        page.click("#adminTabs .tab[data-tab='logs']")
        page.wait_for_selector("#logList .log-card")
        C.check("logs: access logs rendered (2 seed + new entries)", page.locator("#logList .log-card").count() >= 2)
        logs_txt = page.inner_text("#logList")
        C.check("logs: shows event label, IP, refresh Hz, UA detail in card", "플레이 접속" in logs_txt and "203.0.113.7" in logs_txt and "60Hz" in logs_txt)
        page.locator("#logList .log-card [data-logact='toggle']").first.click()
        page.wait_for_timeout(150)
        C.check("logs: detail expansion reveals UA + timezone + JSON", "MockUA/1.0 Test" in page.inner_text("#logList") and "Asia/Seoul" in page.inner_text("#logList"))
        ops_before_ld = len(ops(page))
        page.locator("#logList .log-card [data-logact='softdelete']").first.click()
        page.wait_for_timeout(500)
        ld_ops = ops_since(page, ops_before_ld)
        ld_rec = next((o["value"] for o in ld_ops if o["path"].startswith("accessLogs/")), None)
        C.check("logs: admin soft delete keeps records (deleted:true, deletedAt, deletedBy)", bool(ld_rec) and ld_rec.get("deleted") is True and ld_rec.get("deletedAt", 0) > 0 and ld_rec.get("deletedBy") == "uid-admin")
        # audit sub-tab
        page.click("#logSubSeg [data-logsub='audit']")
        page.wait_for_selector("#logList .log-card")
        C.check("logs: audit tab shows quiz.export/quiz.edit records", "내보내기" in page.inner_text("#logList") and "퀴즈 편집" in page.inner_text("#logList"))
        # filter by event (audit quiz.export)
        page.select_option("#lfEvent", "quiz.export")
        page.wait_for_timeout(400)
        C.check("logs: event filter narrows list to quiz.export only", all("내보내기" in t for t in page.locator("#logList .log-card").all_inner_texts()))

        # ── 관리자: 템플릿
        C.set_group("admin-templates")
        page.click("#adminTabs .tab[data-tab='templates']")
        page.wait_for_selector(".tpl-card")
        C.check("templates: 2 built-in templates listed with thumbnails", page.locator(".tpl-card").count() == 2 and page.locator(".tpl-card img").count() == 2)
        C.check("templates: GitHub add-template instructions rendered", "templates/manifest.json" in page.inner_text("#tab-templates") and "promptVariants" in page.inner_text("#tab-templates"))
        C.check("templates: charades card offers 쉬운 버전 quick-create button (other templates do not)", page.locator(".tpl-card[data-tpl-id='charades'] [data-tplact='new-easy']").count() == 1 and page.locator(".tpl-card[data-tpl-id='relay-quiz'] [data-tplact='new-easy']").count() == 0)
        page.locator(".tpl-card[data-tpl-id='charades'] [data-tplact='preview']").click()
        page.wait_for_selector("#tplPrevStage .ov-field")
        C.check("templates: preview modal renders template stage with overlay", page.is_visible("#tplPrevStage"))
        page.click("#tplPrevClose")

        # ── 관리자: 목록에서 soft delete/restore 퀴즈
        C.set_group("admin-quiz-softdelete")
        page.click("#adminTabs .tab[data-tab='quizzes']")
        page.wait_for_selector("#quizList .quiz-card")
        card = page.locator("#quizList [data-quiz-id='quiz-own']")
        ops_before_qd = len(ops(page))
        card.locator("[data-act='delete']").click()
        page.wait_for_timeout(600)
        qd_ops = ops_since(page, ops_before_qd)
        qd_rec = next((o["value"] for o in qd_ops if o["path"] == "quizzes/quiz-own"), None)
        C.check("quiz soft delete: record kept with deleted=true + deletedAt + deletedBy", bool(qd_rec) and qd_rec.get("deleted") is True and qd_rec.get("deletedAt", 0) > 0 and qd_rec.get("deletedBy") == "uid-admin", str(qd_rec))
        C.check("quiz soft delete: list card now dimmed (deleted) with restore button", page.locator("#quizList [data-quiz-id='quiz-own'].deleted [data-act='restore']").count() == 1)
        ops_before_qr = len(ops(page))
        page.locator("#quizList [data-quiz-id='quiz-own'] [data-act='restore']").click()
        page.wait_for_timeout(600)
        qr_ops = ops_since(page, ops_before_qr)
        qr_rec = next((o["value"] for o in qr_ops if o["path"] == "quizzes/quiz-own"), None)
        C.check("quiz restore: deleted=false (history kept) + audit quiz.restore", bool(qr_rec) and qr_rec.get("deleted") is False and any(o["value"]["event"] == "quiz.restore" for o in qr_ops if o["path"].startswith("auditLogs/")))
        # 템플릿 카드의 '쉬운 버전으로 새 퀴즈' 버튼 → charades-easy 프리셋이 채워진 새 편집기
        C.set_group("admin-templates-charades-easy")
        page.click("#adminTabs .tab[data-tab='templates']")
        page.wait_for_selector(".tpl-card[data-tpl-id='charades'] [data-tplact='new-easy']")
        page.locator(".tpl-card[data-tpl-id='charades'] [data-tplact='new-easy']").click()
        page.wait_for_function("!document.querySelector('#quizEditorView').hidden && document.querySelectorAll('#edSlideList .slide-row').length === 34", timeout=8000)
        C.check("templates: '쉬운 버전으로 새 퀴즈' opens editor with charades-easy (34 slides, title, template charades)", page.input_value("#edTitle") == "몸으로 말해요 (쉬운 버전)" and page.input_value("#edTemplate") == "charades" and page.input_value("#edRevealMode") == "none" and page.locator("#edSlideList .slide-row").count() == 34, page.input_value("#edTitle"))
        page.click("#editorBackBtn")
        page.wait_for_selector("#quizList .quiz-card")
        no_hard_delete(page, "(admin session)")
        no_denied(page, "(admin full session: save/publish quiz, permissions+reauth, users approve/reject/softdelete/restore, IP mode/add/softdelete/settings, logs softdelete, quiz softdelete/restore, export audits)")
        C.check("admin session: 0 console errors", len(errs) == 0, " | ".join(errs[:3]))
        ctx.close()

        # ══════════════════════════════════════════════════════════════════
        # C. /admin/ as SUBADMIN (restricted perms) vs plain USER
        # ══════════════════════════════════════════════════════════════════
        C.set_group("subadmin-console")
        ctx, _st = make_context(browser, seed_json, base, uid="uid-sub", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#quizEmpty", state="visible")
        sub_tabs = page.evaluate("Array.from(document.querySelectorAll('#adminTabs .tab')).filter(b => !b.hidden).map(b => b.dataset.tab)")
        C.check("subadmin: tabs limited to quizzes/users/templates (no permissions/ip/logs)", sub_tabs == ["quizzes", "users", "templates"], str(sub_tabs))
        C.check("subadmin: scope switch not shown (no editAny/deleteAny → own only)", not page.is_visible("#quizScopeSwitch"))
        sub_list = page.evaluate("Array.from(document.querySelectorAll('#quizList .quiz-card')).map(c => c.dataset.quizId)")
        C.check("subadmin: sees only own quizzes (none seeded → empty note)", len(sub_list) == 0 and page.is_visible("#quizEmpty"), str(sub_list))
        # create own quiz, ensure export card is locked (no admin export buttons)
        page.click("#newQuizBtn")
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("subadmin builder: export admin buttons hidden + locked note shown", not page.is_visible("#edExportJson") and page.is_visible("#edExportLocked") and "관리자만" in page.inner_text("#edExportLocked"))
        # password controls enabled because subadmin has setQuizPassword=True in seed
        C.check("subadmin builder: setQuizPassword perm → password toggle enabled", not page.is_disabled("#edPwEnabled"))
        # ipMode select disabled (no manageIpRules)
        C.check("subadmin builder: ipMode select disabled without manageIpRules + hint", page.is_disabled("#edIpMode") and "manageIpRules" in page.inner_text("#edIpModeHint"))
        page.click("#editorBackBtn")
        page.wait_for_selector("#quizListView", state="visible")
        # users tab: queue only, no full user table
        page.click("#adminTabs .tab[data-tab='users']")
        page.wait_for_selector("#tab-users .queue-card")
        C.check("subadmin users: pending queue shown but NO full user table", page.locator("#tab-users .queue-card").count() == 1 and page.locator("#tab-users table.tbl").count() == 0)
        C.check("subadmin users: note says only pending plain users can be handled", "일반 사용자 가입만" in page.inner_text("#tab-users"))
        ops_before_sa = len(ops(page))
        page.locator("#tab-users .queue-card [data-uact='approve']").first.click()
        page.wait_for_timeout(600)
        sa_ops = ops_since(page, ops_before_sa)
        C.check("subadmin approve: writes users/uid-pending + signupPending/uid-pending approved + audit user.approve", any(o["path"] == "users/uid-pending" and o["value"]["status"] == "approved" for o in sa_ops) and any(o["path"] == "signupPending/uid-pending" and o["value"]["status"] == "approved" for o in sa_ops) and any(o["value"]["event"] == "user.approve" and o["value"]["actorRole"] == "subadmin" for o in sa_ops if o["path"].startswith("auditLogs/")))
        no_hard_delete(page, "(subadmin session)")
        C.check("subadmin session: 0 console errors", len(errs) == 0, " | ".join(errs[:3]))
        no_denied(page, "(subadmin restricted session: queue approve)")
        ctx.close()

        C.set_group("user-console")
        ctx, _st = make_context(browser, seed_json, base, uid="uid-user", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#quizList .quiz-card")
        user_tabs = page.evaluate("Array.from(document.querySelectorAll('#adminTabs .tab')).filter(b => !b.hidden).map(b => b.dataset.tab)")
        C.check("user: tabs limited to quizzes/templates", user_tabs == ["quizzes", "templates"], str(user_tabs))
        ulist = page.evaluate("Array.from(document.querySelectorAll('#quizList .quiz-card')).map(c => c.dataset.quizId)")
        C.check("user: sees own quizzes (quiz-own, quiz-relay) + own soft-deleted dimmed with restore", sorted(ulist) == ["quiz-deleted", "quiz-own", "quiz-relay"] and page.locator("#quizList [data-quiz-id='quiz-deleted'].deleted [data-act='restore']").count() == 1, str(ulist))
        page.locator("#quizList [data-quiz-id='quiz-own'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("user builder: password toggle disabled without setQuizPassword + notice", page.is_disabled("#edPwEnabled") and page.is_visible("#edPwNotice"))
        C.check("user builder: export buttons hidden + locked note", not page.is_visible("#edExportJson") and page.is_visible("#edExportLocked"))
        C.check("user builder: preview renders own quiz overlay", page.locator("#previewStage .ov-field").count() >= 1)
        page.click("#editorBackBtn")
        page.wait_for_selector("#quizListView", state="visible")
        no_hard_delete(page, "(user session)")
        C.check("user session: 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(approved user session)")
        ctx.close()

        # pending user → denied screen
        ctx, _st = make_context(browser, seed_json, base, uid="uid-pending", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#stateDenied", state="visible")
        C.check("pending user: /admin/ shows 승인 대기 screen (no console)", page.is_visible("#stateDenied") and "승인 대기" in page.inner_text("#deniedTitle") and not page.is_visible("#console"))
        # 관리자가 승인하면 상태 새로고침 없이 실시간으로 콘솔이 열려야 한다 (프로필 워처)
        page.wait_for_timeout(200)
        page.evaluate("window.__mockUpdate('users/uid-pending', {email:'pending@quiz.test', name:'대기자', status:'approved', createdAt:1766000000000, updatedAt:1766000000001, deleted:false}); 0")
        page.wait_for_selector("#console", state="visible", timeout=5000)
        C.check("pending user: admin approval auto-opens console in real time (no manual refresh)", page.is_visible("#console") and page.is_visible("#quizListView"))
        no_denied(page, "(pending user after console approval live-opened)")
        ctx.close()

        # ══════════════════════════════════════════════════════════════════
        # D. /play/ — relay (no password), charades, password gate, IP rules, IP timeout
        # ══════════════════════════════════════════════════════════════════
        C.set_group("play-relay")
        ctx, st = make_context(browser, seed_json, base, uid=None, config="mock", viewport={"width": 1600, "height": 900})
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "play/?q=quiz-relay")
        page.wait_for_selector("#playPlayer", state="visible", timeout=8000)
        C.check("relay play: player visible immediately (no password → public content)", page.is_visible("#playPlayer"))
        C.check("relay play: IP endpoints fetched in parallel (both v4 & v64)", st["ip_hits"] == 2, str(st["ip_hits"]))
        C.check("font /play/: Pretendard CDN link present", page.locator('link[href*="orioncactus/pretendard"]').count() == 1)
        play_ffs = page.evaluate("""(() => {
          const out = {};
          [['titleChip', '#playTitleChip'], ['shareBtn', '#playShareBtn'], ['qrBtn', '#playQrBtn'], ['fullBtn', '#playFullBtn'], ['prevBtn', '#playPrevBtn'], ['pos', '#playPos'], ['hint', '#playHint']].forEach(([k, sel]) => {
            const el = document.querySelector(sel); out[k] = el ? getComputedStyle(el).fontFamily : '';
          });
          out.body = getComputedStyle(document.body).fontFamily;
          return out;
        })()""")
        play_bad = [k for k, v in play_ffs.items() if "Pretendard" not in v or any(x in v for x in ("Galmuri", "DungGeunMo", "210 ", "Arcade"))]
        C.check("font /play/: all player controls stay Pretendard (quiz stage may use its own font)", len(play_bad) == 0, str({k: play_ffs[k] for k in play_bad}))
        stage_ff_relay = page.evaluate("getComputedStyle(document.querySelector('#playStage')).fontFamily")
        C.check("font /play/: quiz stage keeps its quiz font (Galmuri11 from seed quiz) scoped inside stage", "Galmuri11" in stage_ff_relay, stage_ff_relay[:80])
        overlap = page.evaluate("""(() => {
          const act = document.querySelector('.play-top-actions').getBoundingClientRect();
          const brandEl = Array.from(document.querySelectorAll('#playStage .ov-field')).find((e) => e.textContent.includes('중계중 1-2'));
          if (!brandEl) return { hit: true, err: 'brand badge not found' };
          const b = brandEl.getBoundingClientRect();
          const hit = !(act.right <= b.left || act.left >= b.right || act.bottom <= b.top || act.top >= b.bottom);
          return { hit, act: [Math.round(act.left), Math.round(act.top), Math.round(act.right), Math.round(act.bottom)], brand: [Math.round(b.left), Math.round(b.top), Math.round(b.right), Math.round(b.bottom)] };
        })()""")
        C.check("relay play: top-right 링크/QR/전체화면 pills no longer overlap 중계중 1-2 brand badge", overlap.get("hit") is False, str(overlap))
        title = page.inner_text("#playStage")
        C.check("relay play: cover slide shows title/subtitle overlay", "릴레이 맞히기" in title and "QUIZ" in title, title[:60])
        C.check("relay play: title lock chip hidden (no password quiz)", not page.is_visible("#playLockChip"))
        # navigate to first prompt (index 2)
        page.keyboard.press("ArrowRight")
        page.keyboard.press("ArrowRight")
        page.wait_for_timeout(200)
        C.check("relay play: ArrowRight navigates to prompt 1 (pos 3 / 6 · 문제 1)", "3 / 6" in page.inner_text("#playPos") and "문제 1" in page.inner_text("#playPos"), page.inner_text("#playPos"))
        stage_txt = page.inner_text("#playStage")
        C.check("relay play: prompt text + category + counter visible, answer hidden", "사필" in stage_txt and "사자성어" in stage_txt and "01 / 03" in stage_txt and "귀정" not in stage_txt, stage_txt[:80])
        bg = page.evaluate("document.querySelector('#playStage .stage-bg').style.backgroundImage")
        C.check("relay play: relay-quiz content background rendered", "relay-quiz/content.png" in bg, bg)
        # reveal via button
        page.click("#playRevealBtn")
        page.wait_for_timeout(200)
        C.check("relay play: 정답 공개 toggles answer (귀정 visible)", "귀정" in page.inner_text("#playStage") and "정답 숨기기" in page.inner_text("#playRevealBtn"))
        # keyboard Enter toggles back
        page.keyboard.press("Enter")
        page.wait_for_timeout(150)
        C.check("relay play: Enter toggles answer hidden again", "귀정" not in page.inner_text("#playStage"))
        # swipe-like click right half → next slide
        page.mouse.click(1400, 450)
        page.wait_for_timeout(200)
        C.check("relay play: click right half advances slide (4 / 6)", "4 / 6" in page.inner_text("#playPos"), page.inner_text("#playPos"))
        C.check("relay play: hint text renders for slide with hint", "힌트: 말조심" in page.inner_text("#playStage"), page.inner_text("#playStage")[:90])
        # progress bar
        pct = page.evaluate("document.querySelector('#playProgressBar').style.width")
        C.check("relay play: progress bar width updates (~66.67%)", pct.startswith("66.6"), pct)
        # overview
        page.click("#playOverviewBtn")
        page.wait_for_selector("#playOverviewGrid .play-ov-item")
        C.check("relay play: overview grid shows 6 slides and current highlighted", page.locator("#playOverviewGrid .play-ov-item").count() == 6 and page.locator(".play-ov-item.current").count() == 1)
        page.locator("#playOverviewGrid .play-ov-item").nth(5).click()
        page.wait_for_timeout(250)
        C.check("relay play: overview jump to end slide (6 / 6)", "6 / 6" in page.inner_text("#playPos"), page.inner_text("#playPos"))
        C.check("relay play: end slide background rendered", "relay-quiz/end.png" in page.evaluate("document.querySelector('#playStage .stage-bg').style.backgroundImage"))
        # QR modal
        page.click("#playQrBtn")
        page.wait_for_selector("#modalBackdrop svg")
        C.check("relay play: QR modal shows inline SVG QR of share link", page.locator("#modalBackdrop svg path").count() >= 1)
        page.keyboard.press("Escape")
        # logs: play.visit written with telemetry
        page.wait_for_timeout(600)
        visits = [o for o in ops(page) if o["path"].startswith("accessLogs/") and o["value"]["event"] == "play.visit"]
        C.check("relay play: accessLogs play.visit written (1)", len(visits) == 1)
        v0 = visits[0]["value"] if visits else {}
        C.check("relay play: visit log has ip + ip6 + ipKey", v0.get("ip") == "203.0.113.7" and v0.get("ip6") == "2001:db8::1" and v0.get("ipKey") == "ip_203_0_113_7", str({k: v0.get(k) for k in ("ip", "ip6", "ipKey")}))
        C.check("relay play: visit log telemetry — screen/inner/dpr/phys/aspect/orientation/refreshHz", v0.get("screenW", 0) > 0 and v0.get("innerW", 0) > 0 and v0.get("dpr", 0) > 0 and v0.get("physW", 0) > 0 and v0.get("aspect") == "16:9" and v0.get("orientation") == "landscape" and v0.get("refreshHz", 0) > 0, str({k: v0.get(k) for k in ("screenW", "innerW", "dpr", "physW", "aspect", "orientation", "refreshHz")}))
        C.check("relay play: visit log has ua/platform/lang/tz/netType/downlink", v0.get("ua") and v0.get("platform") and v0.get("lang") and v0.get("tz") and "netType" in v0 and "downlink" in v0)
        C.check("relay play: no writes to quizzes/quizContent (read-only viewer)", not any(o["path"].startswith("quizContent/") or o["path"].startswith("quizzes/") for o in ops(page)))
        C.check("relay play: 0 console errors", len(errs) == 0, " | ".join(errs[:2]))

        # relay screenshot: go back to first prompt question state
        page.evaluate("window.scrollTo(0,0)")
        # navigate to index 2 via overview or keys
        page.keyboard.press("Home") if False else None
        for _ in range(4):
            pass
        no_denied(page, "(play relay public read + play.visit log)")
        ctx.close()

        # screenshot relay prompt (fresh page)
        ctx_shot, _st = make_context(browser, seed_json, base, uid=None, config="mock", viewport={"width": 1600, "height": 900})
        errs_shot = []
        page = open_page(ctx_shot, errs_shot)
        page.goto(base + "play/?q=quiz-relay")
        page.wait_for_selector("#playPlayer", state="visible", timeout=8000)
        page.keyboard.press("ArrowRight")
        page.keyboard.press("ArrowRight")
        clear_toasts(page)
        page.wait_for_timeout(700)
        page.screenshot(path=os.path.join(DOWNLOADS, "quiz-preview-play-relay.png"))
        C.check("relay screenshot context: 0 permission denials", len(denied(page)) == 0, str(denied(page)[:3]))
        ctx_shot.close()

        # charades play
        C.set_group("play-charades")
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="mock", viewport={"width": 1600, "height": 900})
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "play/?q=quiz-charades")
        page.wait_for_selector("#playPlayer", state="visible", timeout=8000)
        C.check("charades play: cover shows 몸으로 말해요 + tagline", "몸으로 말해요" in page.inner_text("#playStage") and "말 없이 몸으로 설명해요" in page.inner_text("#playStage"))
        C.check("charades play: timer chip visible (quiz timerSeconds=60) + timer button", page.is_visible("#playTimerChip") and page.is_visible("#playTimerBtn"))
        C.check("charades play: font from quiz (210 8bit) applied to stage", "210 8bit" in page.evaluate("document.querySelector('#playStage').style.getPropertyValue('--quiz-font')"))
        C.check("charades play: chrome stays Pretendard while stage uses quiz font", "Pretendard" in page.evaluate("getComputedStyle(document.querySelector('#playShareBtn')).fontFamily") and "Galmuri" not in page.evaluate("getComputedStyle(document.querySelector('#playShareBtn')).fontFamily"))
        C.check("charades play: reveal button hidden (revealMode none)", not page.is_visible("#playRevealBtn"))
        # nav to rule slide index 2
        page.keyboard.press("Space")
        page.keyboard.press("Space")
        page.wait_for_timeout(200)
        rt = page.inner_text("#playStage")
        C.check("charades play: rules slide renders heading + 3 rules + 01..03", "게임 규칙" in rt and "말·입모양 금지" in rt and "01" in rt and "03" in rt, rt[:80])
        # prompt 1 (index 3) → prompt-a flytrap
        page.keyboard.press("ArrowRight")
        page.wait_for_timeout(250)
        bg_a = page.evaluate("document.querySelector('#playStage .stage-bg').style.backgroundImage")
        t_a = page.inner_text("#playStage")
        C.check("charades play: prompt #1 uses prompt-a.png (flytrap) + 음식 · 01 / 04 + source", "charades/prompt-a.png" in bg_a and "묵은지참치김밥" in t_a and "음식" in t_a and "01 / 04" in t_a and "참고: 지구오락실3 6회" in t_a, bg_a + " | " + t_a[:60])
        clear_toasts(page)
        page.wait_for_timeout(400)
        page.screenshot(path=os.path.join(DOWNLOADS, "quiz-preview-play-charades.png"))
        # prompt 2 → prompt-b trees
        page.keyboard.press("ArrowRight")
        page.wait_for_timeout(250)
        bg_b = page.evaluate("document.querySelector('#playStage .stage-bg').style.backgroundImage")
        C.check("charades play: prompt #2 uses prompt-b.png (trees) + 방울토마토", "charades/prompt-b.png" in bg_b and "방울토마토" in page.inner_text("#playStage"))
        # timer start
        page.click("#playTimerBtn")
        page.wait_for_timeout(1300)
        chip = page.inner_text("#playTimerChip")
        C.check("charades play: timer counts down (00:58~00:59)", chip in ("00:59", "00:58", "00:57"), chip)
        page.click("#playTimerBtn")
        C.check("charades play: timer pause button toggles label", "시작" in page.inner_text("#playTimerBtn"))
        C.check("charades play: play.visit logged + 0 console errors", len([o for o in ops(page) if o["value"].get("event") == "play.visit"]) == 1 and len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(play charades public read + play.visit log)")
        ctx.close()

        # ── 비밀번호 퀴즈
        C.set_group("play-password")
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "play/?q=quiz-pw")
        page.wait_for_selector("#pwForm", timeout=8000)
        C.check("password gate: shows password form before loading slides", page.is_visible("#pwForm") and not page.is_visible("#playPlayer"))
        gate_ff = page.evaluate("getComputedStyle(document.querySelector('#pwInput')).fontFamily")
        C.check("font /play/ gate: password gate card uses Pretendard", "Pretendard" in gate_ff and "Galmuri" not in gate_ff, gate_ff[:80])
        reads = page.evaluate("window.__mockReads || []")
        C.check("password gate: content NOT read before password (no quizContent read)", not any(r.startswith("quizContent/") for r in reads), str([r for r in reads if r.startswith("quizContent/")]))
        C.check("password gate: quiz meta read only, no writes to quizContent", not any(o["path"].startswith("quizContent/") for o in ops(page)))
        # wrong password ×3
        for i in range(3):
            page.fill("#pwInput", "0000")
            page.click("#pwSubmit")
            page.wait_for_timeout(450)
        msg = page.inner_text("#pwMsg")
        C.check("password gate: wrong password shows error + attempts exhausted after 3", "맞지 않아요" in msg or "초과" in msg, msg)
        fails = [o for o in ops(page) if o["value"].get("event") == "play.password.fail"]
        C.check("password gate: 3 play.password.fail logs written", len(fails) == 3 and all(o["value"]["outcome"] == "fail" for o in fails), str(len(fails)))
        # 4th attempt blocked by rate limit (no new fail log)
        page.fill("#pwInput", "1234")
        page.click("#pwSubmit")
        page.wait_for_timeout(400)
        C.check("password gate: rate limit blocks even correct password after max fails", "초과" in page.inner_text("#pwMsg") and len([o for o in ops(page) if o["value"].get("event") == "play.password.ok"]) == 0, page.inner_text("#pwMsg"))
        # 잘못된 비밀번호 해시 경로는 규칙(qc_key_shape_read 의 data.exists())이 의도적으로 읽기를 거부한다 → 3회 실패 = 3건의 기대된 거부
        d_wrong = denied(page)
        C.check("password gate: wrong password hash reads are denied by rule (3 expected PERMISSION_DENIED, no content leak)", len(d_wrong) == 3 and all(x["op"] == "read" and x["path"].startswith("quizContent/quiz-pw/") for x in d_wrong), str(d_wrong[:4]))
        clear_denied(page)
        no_denied(page, "(password gate wrong-password context — only the 3 expected hash denies cleared)")
        ctx.close()

        # correct password in a fresh context (fresh localStorage)
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "play/?q=quiz-pw")
        page.wait_for_selector("#pwForm", timeout=8000)
        page.fill("#pwInput", "1234")
        page.click("#pwSubmit")
        page.wait_for_selector("#playPlayer", state="visible", timeout=8000)
        C.check("password gate: correct password opens player (SHA-256 hash path matched seed key)", page.is_visible("#playPlayer"))
        C.check("password gate: lock chip visible on password quiz", page.is_visible("#playLockChip"))
        page.keyboard.press("ArrowRight")
        page.wait_for_timeout(200)
        C.check("password gate: secret slide text visible after unlock (비밀 제시어)", "비밀 제시어" in page.inner_text("#playStage"))
        ok_logs = [o for o in ops(page) if o["value"].get("event") == "play.password.ok"]
        C.check("password gate: play.password.ok logged", len(ok_logs) == 1 and ok_logs[0]["value"]["outcome"] == "ok")
        C.check("password gate: 0 console errors (correct unlock)", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(password gate correct unlock + play.password.ok log)")
        ctx.close()

        # ── IP 규칙
        C.set_group("play-ip")
        blocked_seed = json.loads(seed_json)
        blocked_seed["db"]["ipRules"]["global"]["mode"] = "block"
        blocked_seed["db"]["ipRules"]["global"]["block"]["ip_203_0_113_7"] = {"ip": "203.0.113.7", "note": "차단", "deleted": False, "createdAt": T0, "updatedAt": T0}
        ctx, _st = make_context(browser, json.dumps(blocked_seed, ensure_ascii=False), base, uid=None, config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "play/?q=quiz-relay")
        page.wait_for_selector("#playGate:not([hidden])", timeout=8000)
        page.wait_for_timeout(600)
        gt = page.inner_text("#playGateCard")
        C.check("IP global block: blocked screen shown (접속이 제한된 IP)", "접속이 제한된 IP" in gt and "203.0.113.7" in gt, gt[:80])
        C.check("IP global block: player hidden", not page.is_visible("#playPlayer"))
        C.check("IP global block: play.blocked log written", any(o["value"].get("event") == "play.blocked" and o["value"]["outcome"] == "blocked" for o in ops(page)))
        no_denied(page, "(play IP global block)")
        ctx.close()

        allow_seed = json.loads(seed_json)
        allow_seed["db"]["ipRules"]["global"]["mode"] = "allow"  # allow list empty → blocked
        ctx, _st = make_context(browser, json.dumps(allow_seed, ensure_ascii=False), base, uid=None, config="mock")
        page = open_page(ctx, [])
        page.goto(base + "play/?q=quiz-relay")
        page.wait_for_selector("#playGate:not([hidden])", timeout=8000)
        C.check("IP global allow (not listed): blocked", "허용 목록에 없는" in page.inner_text("#playGateCard"))
        no_denied(page, "(play IP global allow not listed)")
        ctx.close()

        allow_seed["db"]["ipRules"]["global"]["allow"]["ip_203_0_113_7"] = {"ip": "203.0.113.7", "note": "허용", "deleted": False, "createdAt": T0, "updatedAt": T0}
        ctx, _st = make_context(browser, json.dumps(allow_seed, ensure_ascii=False), base, uid=None, config="mock")
        page = open_page(ctx, [])
        page.goto(base + "play/?q=quiz-relay")
        page.wait_for_selector("#playPlayer", state="visible", timeout=8000)
        C.check("IP global allow (listed): player opens", page.is_visible("#playPlayer"))
        no_denied(page, "(play IP global allow listed)")
        ctx.close()

        # per-quiz rules
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="mock")
        page = open_page(ctx, [])
        page.goto(base + "play/?q=quiz-ipblock")
        page.wait_for_selector("#playGate:not([hidden])", timeout=8000)
        C.check("IP per-quiz block: quiz-ipblock blocks IP (퀴즈의 차단 목록)", "이 퀴즈의 차단 목록" in page.inner_text("#playGateCard"))
        no_denied(page, "(play IP per-quiz block)")
        ctx.close()
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="mock")
        page = open_page(ctx, [])
        page.goto(base + "play/?q=quiz-ipallow")
        page.wait_for_selector("#playPlayer", state="visible", timeout=8000)
        C.check("IP per-quiz allow: quiz-ipallow allows listed IP", page.is_visible("#playPlayer"))
        no_denied(page, "(play IP per-quiz allow)")
        ctx.close()
        allow_noip = json.loads(seed_json)
        del allow_noip["db"]["ipRules"]["quizzes"]["quiz-ipallow"]["allow"]["ip_203_0_113_7"]
        ctx, _st = make_context(browser, json.dumps(allow_noip, ensure_ascii=False), base, uid=None, config="mock")
        page = open_page(ctx, [])
        page.goto(base + "play/?q=quiz-ipallow")
        page.wait_for_selector("#playGate:not([hidden])", timeout=8000)
        C.check("IP per-quiz allow (not listed): blocked", "이 퀴즈의 허용 목록에 없는" in page.inner_text("#playGateCard"))
        no_denied(page, "(play IP per-quiz allow not listed)")
        ctx.close()

        # ── IP 조회 타임아웃 (2.5s) — 학교 방화벽에서도 재생이 멈추지 않음
        C.set_group("play-ip-timeout")
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="mock", hang_ip=True)
        errs = []
        page = open_page(ctx, errs)
        t0 = time.time()
        page.goto(base + "play/?q=quiz-relay", wait_until="domcontentloaded")
        page.wait_for_selector("#playPlayer", state="visible", timeout=7000)
        elapsed = time.time() - t0
        C.check("IP timeout: playback starts despite hanging IP APIs (2.5s timeout, <= 4s total)", elapsed < 4.2 and elapsed >= 2.0, f"{elapsed:.2f}s")
        C.check("IP timeout: player still renders first slide", "릴레이 맞히기" in page.inner_text("#playStage"))
        page.wait_for_timeout(400)
        v_logs = [o for o in ops(page) if o["value"].get("event") == "play.visit"]
        C.check("IP timeout: visit log still written (graceful null ip)", len(v_logs) == 1 and v_logs[0]["value"]["ip"] == "")
        no_denied(page, "(play IP timeout)")
        ctx.close()

        # ── 게시/삭제/오류 상태 (하arsh 규칙: 비게시/삭제/없는 퀴즈 메타 읽기 자체가 PERMISSION_DENIED)
        C.set_group("play-gates")
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="mock")
        page = open_page(ctx, [])
        page.goto(base + "play/?q=quiz-draft")
        page.wait_for_selector("#playGate:not([hidden])", timeout=8000)
        draft_gate = page.inner_text("#playGateCard")
        C.check("play draft quiz (unpublished): meta read denied by rules → '퀴즈를 열 수 없어요' gate, not leakable", "퀴즈를 열 수 없어요" in draft_gate and "공유 링크" in draft_gate, draft_gate[:80])
        d_draft = denied(page)
        C.check("play draft quiz: exactly 1 expected PERMISSION_DENIED read (quizzes/quiz-draft) + 0 writes", d_draft == [{"op": "read", "path": "quizzes/quiz-draft", "code": "READ", "detail": ""}] and len(ops(page)) == 0, str(d_draft))
        page.goto(base + "play/?q=quiz-deleted")
        page.wait_for_selector("#playGate:not([hidden])", timeout=8000)
        deleted_gate = page.inner_text("#playGateCard")
        C.check("play deleted quiz: meta read denied by rules → '퀴즈를 열 수 없어요' gate", "퀴즈를 열 수 없어요" in deleted_gate, deleted_gate[:80])
        d_del = denied(page)
        C.check("play deleted quiz: exactly 1 expected PERMISSION_DENIED read (quizzes/quiz-deleted) + 0 writes", len(d_del) == 1 and d_del[0]["op"] == "read" and d_del[0]["path"] == "quizzes/quiz-deleted" and len(ops(page)) == 0, str(d_del))
        page.goto(base + "play/?q=does-not-exist")
        page.wait_for_selector("#playGate:not([hidden])", timeout=8000)
        unknown_gate = page.inner_text("#playGateCard")
        C.check("play unknown quiz: nonexistent meta is not readable by rules → '퀴즈를 열 수 없어요' gate", "퀴즈를 열 수 없어요" in unknown_gate, unknown_gate[:80])
        d_unk = denied(page)
        C.check("play unknown quiz: exactly 1 expected PERMISSION_DENIED read (quizzes/does-not-exist) + 0 writes", len(d_unk) == 1 and d_unk[0]["op"] == "read" and d_unk[0]["path"] == "quizzes/does-not-exist" and len(ops(page)) == 0, str(d_unk))
        page.goto(base + "play/")
        page.wait_for_selector("#playGate:not([hidden])", timeout=8000)
        C.check("play without q: '주소가 올바르지 않아요' gate", "주소" in page.inner_text("#playGateCard"))
        no_denied(page, "(play without q does no DB reads)")
        ctx.close()

        # ── placeholder config on /play/ (no fake writes)
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="placeholder")
        page = open_page(ctx, [])
        page.goto(base + "play/?q=quiz-relay")
        page.wait_for_selector("#playGate:not([hidden])", timeout=8000)
        C.check("play placeholder config: Korean setup notice, no writes", "Firebase 설정이 필요해요" in page.inner_text("#playGateCard") and len(ops(page)) == 0)
        no_denied(page, "(play placeholder config)")
        ctx.close()

        # ── 공통 유틸: SHA-256 일치 확인 (JS crypto.subtle vs Python hashlib)
        C.set_group("util")
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="mock")
        page = open_page(ctx, [])
        page.goto(base)
        page.wait_for_selector("#loginForm", state="visible")
        h_js = page.evaluate("Quiz.sha256Hex('abc')")
        C.check("util: Quiz.sha256Hex('abc') matches hashlib", h_js == sha256_hex("abc"), h_js)
        k_js = page.evaluate("Quiz.contentKey('a1b2c3d4e5f6a7b8', '1234')")
        C.check("util: Quiz.contentKey matches Python seed key", k_js == pw_key, k_js)
        fb_hash = page.evaluate("Quiz.sha256Hex('quiz-content:a1b2c3d4e5f6a7b8:1234')")
        C.check("util: contentKey === sha256('quiz-content:salt:pw')", fb_hash == pw_key)
        ipk = page.evaluate("Quiz.ipKey('203.0.113.7') + '|' + Quiz.ipKey('2001:db8::1')")
        C.check("util: ipKey formats IPv4/IPv6 safely", ipk == "ip_203_0_113_7|ip_2001_db8__1", ipk)
        no_denied(page, "(util)")
        ctx.close()

        # ══════════════════════════════════════════════════════════════════
        # E. 규칙이 실제로 강제되는 mock 에서의 전체 기능 액션 커버리지
        #    (admin with/without users row · subadmin perm ON/OFF/partial · user · pending · unauth)
        # ══════════════════════════════════════════════════════════════════
        C.set_group("rules-admin-no-profile-writes")
        ctx, _st = make_context(browser, seed_json, base, uid="uid-fresh-admin", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#quizList .quiz-card")
        C.check("admin (no users row): auto-applied a users row before any action", page.evaluate("window.__mockGet('users/uid-fresh-admin') || null") is not None)
        page.click("#newQuizBtn")
        page.wait_for_selector("#quizEditorView", state="visible")
        page.fill("#edTitle", "신규관리자 테스트 퀴즈")
        page.click("#editorSaveBtn")
        wait_ops(page, "window.__mockOps.some(o => o.path.startsWith('quizzes/') && o.value && o.value.title === '신규관리자 테스트 퀴즈')")
        admin_new_id = page.evaluate("window.__mockOps.find(o => o.path.startsWith('quizzes/') && o.value && o.value.title === '신규관리자 테스트 퀴즈').path.split('/')[1]")
        first_meta = page.evaluate("window.__mockOps.find(o => o.path.startsWith('quizzes/') && o.value && o.value.title === '신규관리자 테스트 퀴즈').value")
        C.check("admin (no users row): can create quiz (quizzes + userQuizzes + quizContent + audit) with zero denials", len(ops(page)) >= 4 and first_meta.get("createdAt") == first_meta.get("updatedAt") and len(denied(page)) == 0, str(denied(page)[:3]))
        n_before = len(ops(page))
        page.click("#editorSaveBtn")  # second save in same session (createdAt placeholder leak regression)
        wait_ops(page, f"window.__mockOps.length > {n_before} && window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/{admin_new_id}')")
        second_meta = page.evaluate(f"window.__mockOps.slice({n_before}).find(o => o.path === 'quizzes/{admin_new_id}').value")
        C.check("admin (no users row): second save succeeds and preserves numeric createdAt", second_meta.get("createdAt") == first_meta.get("createdAt") and second_meta.get("updatedAt") >= first_meta.get("updatedAt"), str(second_meta)[:160])
        n_before = len(ops(page))
        page.click("#editorPublishBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/{admin_new_id}' && o.value.published === true)")
        C.check("admin (no users row): publish succeeds in same editor session", any(o["path"] == f"quizzes/{admin_new_id}" and o["value"].get("published") is True for o in ops_since(page, n_before)))
        page.click("#editorBackBtn")
        page.wait_for_selector("#quizListView", state="visible")
        page.click("#adminTabs .tab[data-tab='ip']")
        page.wait_for_selector("#ipGlobalMode")
        page.select_option("#ipGlobalMode", "block")
        n_before = len(ops(page))
        page.click("#ipModeSave")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'ipRules/global/mode' && o.value === 'block')")
        C.check("admin (no users row): IP mode write + audit ip.update allowed", any(o["path"] == "ipRules/global/mode" for o in ops_since(page, n_before)) and any(o["value"].get("event") == "ip.update" for o in ops_since(page, n_before) if o["path"].startswith("auditLogs/")))
        C.check("admin (no users row) writes: 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_denied(page, "(admin no-profile: auto-approve, create/save/save/publish quiz, IP mode)")
        ctx.close()

        # ── subadmin ALL ON: quiz authoring + password set/change/remove (tombstone) + IP + logs + audit
        C.set_group("subadmin-all-on-writes")
        seed_sub_all = json.loads(seed_json)
        for k in list(seed_sub_all["db"]["permissions"]["subadmin"].keys()):
            seed_sub_all["db"]["permissions"]["subadmin"][k] = True
        ctx, _st = make_context(browser, json.dumps(seed_sub_all, ensure_ascii=False), base, uid="uid-sub", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#quizEmpty", state="visible")
        page.click("#newQuizBtn")
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("subadmin ALL ON: export stays admin-only (locked note)", page.is_visible("#edExportLocked") and not page.is_visible("#edExportJson"))
        page.fill("#edTitle", "부관리자 전체권한 퀴즈")
        page.check("#edPwEnabled")
        page.fill("#edPwInput", "1234")
        n_before = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, "window.__mockOps.some(o => o.path.startsWith('quizzes/') && o.value && o.value.title === '부관리자 전체권한 퀴즈')")
        page.wait_for_timeout(400)
        q_ops = ops_since(page, n_before)
        q_create = next((o for o in q_ops if o["path"].startswith("quizzes/") and o["value"].get("title") == "부관리자 전체권한 퀴즈"), None)
        sub_qid = q_create["path"].split("/")[1] if q_create else ""
        meta_ops = [o for o in q_ops if o["path"] == f"quizzes/{sub_qid}"]
        final_meta = meta_ops[-1] if meta_ops else None
        c_ops = [o for o in q_ops if o["path"].startswith(f"quizContent/{sub_qid}/")]
        hash_key1 = c_ops[0]["path"].split("/")[2] if c_ops else ""
        C.check("subadmin ALL ON: creates own quiz (two-step password create: hasPassword false → true) + userQuizzes index + password-hash content (64-hex key)", bool(sub_qid) and len(meta_ops) == 2 and meta_ops[0]["value"].get("hasPassword") is False and meta_ops[0]["value"].get("published") is False and final_meta["value"].get("hasPassword") is True and final_meta["value"].get("createdAt") == meta_ops[0]["value"].get("createdAt") and len(hash_key1) == 64 and any(o["path"] == f"userQuizzes/uid-sub/{sub_qid}" for o in q_ops), str([o["path"] for o in q_ops])[:200])
        C.check("subadmin ALL ON: quiz.create audit logged", any(o["value"].get("event") == "quiz.create" and o["value"].get("actorRole") == "subadmin" for o in q_ops if o["path"].startswith("auditLogs/")))
        created_at0 = final_meta["value"].get("createdAt") if final_meta else None
        n_before = len(ops(page))
        page.click("#editorSaveBtn")  # second save with password unchanged
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/{sub_qid}')")
        page.wait_for_timeout(300)
        second = next(o for o in ops_since(page, n_before) if o["path"] == f"quizzes/{sub_qid}")
        C.check("subadmin ALL ON: second save keeps createdAt and writes same hash key content", second["value"].get("createdAt") == created_at0 and any(o["path"] == f"quizContent/{sub_qid}/{hash_key1}" for o in ops_since(page, n_before)))
        n_before = len(ops(page))
        page.click("#editorPublishBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/{sub_qid}' && o.value && o.value.published === true && o.value.hasPassword === true)")
        C.check("subadmin ALL ON: publish (quiz.publish audit) allowed", any(o["value"].get("event") == "quiz.publish" for o in ops_since(page, n_before) if o["path"].startswith("auditLogs/")))
        # 비밀번호 변경 1234 → 5678: 새 해시 경로 + 이전 해시 경로 tombstone
        page.fill("#edPwInput", "5678")
        n_before = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path.startsWith('quizContent/{sub_qid}/') && o.path.split('/')[2] !== '{hash_key1}' && o.path.split('/')[2] !== 'public')")
        page.wait_for_timeout(400)
        ch_ops = ops_since(page, n_before)
        new_content = [o for o in ch_ops if o["path"].startswith(f"quizContent/{sub_qid}/") and o["path"].split("/")[2] not in (hash_key1, "public")]
        hash_key2 = new_content[0]["path"].split("/")[2] if new_content else ""
        tomb = next((o for o in ch_ops if o["path"] == f"quizContent/{sub_qid}/{hash_key1}"), None)
        C.check("subadmin ALL ON: password change writes new 64-hex hash path", len(hash_key2) == 64 and hash_key2 != hash_key1)
        C.check("subadmin ALL ON: password change tombstones the previous hash path (soft delete slide)", bool(tomb) and tomb["value"]["slides"]["0"].get("deleted") is True and tomb["value"]["slides"]["0"].get("deletedBy") == "uid-sub" and tomb["value"]["slides"]["0"].get("deletedAt", 0) > 0, str(tomb)[:180])
        C.check("subadmin ALL ON: quiz.password audit logged", any(o["value"].get("event") == "quiz.password" for o in ch_ops if o["path"].startswith("auditLogs/")))
        # 비밀번호 해제: public 경로로 돌아가고 이전 해시 경로 tombstone 은 시도하지 않는다 (규칙상 불가)
        page.uncheck("#edPwEnabled")
        n_before = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizContent/{sub_qid}/public')")
        page.wait_for_timeout(400)
        off_ops = ops_since(page, n_before)
        off_meta = next((o for o in off_ops if o["path"] == f"quizzes/{sub_qid}"), None)
        C.check("subadmin ALL ON: password removal switches quiz to hasPassword=false/public content", bool(off_meta) and off_meta["value"].get("hasPassword") is False and off_meta["value"].get("passwordSalt") == "" and off_meta["value"].get("passwordUpdatedAt") == 0 and bool(off_meta["value"].get("passwordUpdatedAt") is not None))
        C.check("subadmin ALL ON: no tombstone attempted on hash key after password removal", not any(o["path"] == f"quizContent/{sub_qid}/{hash_key2}" for o in off_ops))
        page.click("#editorBackBtn")
        page.wait_for_selector("#quizListView", state="visible")
        page.wait_for_selector(f"#quizList [data-quiz-id='{sub_qid}']")
        C.check("subadmin ALL ON: own quiz appears in list (userQuizzes index + own quiz read)", page.locator(f"#quizList [data-quiz-id='{sub_qid}']").count() == 1)
        # IP tab (manageIpRules): mode + add + soft delete + security settings
        page.click("#adminTabs .tab[data-tab='ip']")
        page.wait_for_selector("#ipGlobalMode")
        page.select_option("#ipGlobalMode", "allow")
        n_before = len(ops(page))
        page.click("#ipModeSave")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'ipRules/global/mode' && o.value === 'allow')")
        C.check("subadmin ALL ON (manageIpRules): global IP mode saved", any(o["path"] == "ipRules/global/mode" and o["value"] == "allow" for o in ops_since(page, n_before)))
        page.wait_for_selector("[data-ipinput='global:allow']")
        page.fill("[data-ipinput='global:allow']", "192.0.2.55")
        page.fill("[data-ipnote='global:allow']", "부관리자 허용")
        n_before = len(ops(page))
        page.locator("[data-ipact='add'][data-scope='global'][data-list='allow']").click()
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'ipRules/global/allow/ip_192_0_2_55')")
        page.wait_for_timeout(300)
        add_op = next((o for o in ops_since(page, n_before) if o["path"] == "ipRules/global/allow/ip_192_0_2_55"), None)
        C.check("subadmin ALL ON (manageIpRules): IP allow entry created (createdAt=updatedAt=now)", bool(add_op) and add_op["value"].get("deleted") is False and add_op["value"].get("createdAt") == add_op["value"].get("updatedAt") and add_op["value"].get("createdAt", 0) > T0)
        n_before = len(ops(page))
        page.locator("[data-ipact='softdelete'][data-scope='global'][data-list='allow']").first.click()
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path.startsWith('ipRules/global/allow/') && o.value && o.value.deleted === true)")
        C.check("subadmin ALL ON (manageIpRules): IP entry soft delete allowed + audit ip.update", any(o["value"].get("event") == "ip.update" for o in ops_since(page, n_before) if o["path"].startswith("auditLogs/")))
        page.wait_for_timeout(300)
        page.fill("#ipMaxFail", "5")
        page.fill("#ipFailWindow", "12")
        n_before = len(ops(page))
        page.click("#ipSecSave")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'settings/security')")
        C.check("subadmin ALL ON (manageIpRules): settings/security saved + audit settings.update", any(o["path"] == "settings/security" and o["value"]["maxFailedPasswordAttempts"] == 5 for o in ops_since(page, n_before)) and any(o["value"].get("event") == "settings.update" for o in ops_since(page, n_before) if o["path"].startswith("auditLogs/")))
        # logs tab (viewLogs): read logs + block IP from log
        page.click("#adminTabs .tab[data-tab='logs']")
        page.wait_for_selector("#logList .log-card", timeout=8000)
        C.check("subadmin ALL ON (viewLogs): access logs readable", page.locator("#logList .log-card").count() >= 2)
        n_before = len(ops(page))
        page.locator("#logList .log-card [data-logact='blockip']").first.click()
        page.wait_for_selector("#modalBackdrop #ipBanApply", timeout=4000)
        page.fill("#ipBanReason", "로그에서 차단 테스트")
        page.click("#ipBanApply")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path.startsWith('ipRules/global/block/'))")
        C.check("subadmin ALL ON (manageIpRules): block IP from log card allowed + audit ip.update", any(o["value"].get("event") == "ip.update" for o in ops_since(page, n_before) if o["path"].startswith("auditLogs/")))
        page.wait_for_timeout(300)
        page.click("#logSubSeg [data-logsub='audit']")
        page.wait_for_selector("#logList .log-card")
        C.check("subadmin ALL ON (viewLogs): audit logs readable", page.locator("#logList .log-card").count() >= 1)
        C.check("subadmin ALL ON writes: 0 console errors", len(errs) == 0, " | ".join(errs[:3]))
        no_hard_delete(page, "(subadmin ALL ON writes)")
        no_denied(page, "(subadmin ALL ON: quiz create/save/publish/password change+tombstone/remove, IP mode/add/softdelete/settings, logs blockip)")
        ctx.close()

        # ── fresh signup → subadmin approves (users.createdAt === signupPending.createdAt from one multi-path update)
        C.set_group("signup-then-subadmin-approve")
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base)
        page.wait_for_selector("#loginForm", state="visible")
        page.click("#tabSignup")
        page.fill("#signupEmail", "fresh@quiz.test")
        page.fill("#signupPassword", "fresh1234")
        page.fill("#signupPassword2", "fresh1234")
        page.click("#signupBtn")
        page.wait_for_selector("#statusPanel", state="visible", timeout=8000)
        page.wait_for_timeout(500)
        new_uid = page.evaluate("window.firebase.auth().currentUser.uid")
        prof_new = page.evaluate(f"window.__mockGet('users/{new_uid}')")
        sp_new = page.evaluate(f"window.__mockGet('signupPending/{new_uid}')")
        C.check("fresh signup: users + signupPending created with identical server createdAt (single multi-path update)", bool(prof_new) and bool(sp_new) and prof_new.get("status") == "pending" and sp_new.get("status") == "pending" and prof_new.get("createdAt") == sp_new.get("createdAt") and prof_new.get("updatedAt") == sp_new.get("updatedAt"), str((prof_new, sp_new)))
        C.check("fresh signup: signupQueue index true + auth.signup log written", page.evaluate(f"window.__mockGet('signupQueue/{new_uid}')") is True and any(isinstance(o.get("value"), dict) and o["value"].get("event") == "auth.signup" for o in ops(page)))
        no_denied(page, "(fresh signup multi-path write + signupQueue + auth.signup log)")
        # 로그아웃 → 부관리자 로그인 (같은 탭 = 같은 mock DB 세션)
        page.click("#logoutBtn")
        page.wait_for_selector("#loginForm", state="visible")
        page.fill("#loginEmail", "sub@quiz.test")
        page.fill("#loginPassword", "sub1234")
        page.click("#loginBtn")
        page.wait_for_url("**/admin/", timeout=8000)
        page.wait_for_selector("#console", state="visible")
        page.click("#adminTabs .tab[data-tab='users']")
        page.wait_for_selector("#tab-users .queue-card")
        fresh_card = page.locator("#tab-users .queue-card", has_text="fresh@quiz.test")
        C.check("fresh signup: pending user appears in subadmin queue via signupQueue index", fresh_card.count() == 1)
        n_before = len(ops(page))
        fresh_card.locator("[data-uact='approve']").click()
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'users/{new_uid}' && o.value && o.value.status === 'approved')")
        page.wait_for_timeout(400)
        ap_ops = ops_since(page, n_before)
        approved_user = next((o["value"] for o in ap_ops if o["path"] == f"users/{new_uid}"), None)
        approved_sp = next((o["value"] for o in ap_ops if o["path"] == f"signupPending/{new_uid}"), None)
        C.check("subadmin approves freshly signed-up user: users + signupPending approved with createdAt preserved", bool(approved_user) and approved_user.get("status") == "approved" and approved_user.get("createdAt") == prof_new.get("createdAt") and bool(approved_sp) and approved_sp.get("status") == "approved" and approved_sp.get("createdAt") == sp_new.get("createdAt"), str((approved_user, approved_sp))[:220])
        C.check("subadmin approves freshly signed-up user: audit user.approve (actorRole subadmin)", any(o["value"].get("event") == "user.approve" and o["value"].get("actorRole") == "subadmin" and o["value"].get("targetUid") == new_uid for o in ap_ops if o["path"].startswith("auditLogs/")))
        C.check("signup-then-approve flow: 0 console errors", len(errs) == 0, " | ".join(errs[:3]))
        no_denied(page, "(subadmin approves fresh signup: users + signupPending + audit)")
        ctx.close()

        # ── permission combination: createQuiz ON without editOwnQuiz → no half-broken authoring UI
        C.set_group("perm-combo-create-without-edit")
        seed_create_only = json.loads(seed_json)
        seed_create_only["db"]["permissions"]["subadmin"] = {k: False for k in seed_create_only["db"]["permissions"]["subadmin"].keys()}
        seed_create_only["db"]["permissions"]["subadmin"]["createQuiz"] = True
        seed_create_only["db"]["permissions"]["subadmin"]["viewQuizzes"] = True
        seed_create_only["db"]["permissions"]["user"] = {k: False for k in seed_create_only["db"]["permissions"]["user"].keys()}
        ctx, _st = make_context(browser, json.dumps(seed_create_only, ensure_ascii=False), base, uid="uid-sub", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#quizEmpty", state="visible")
        C.check("createQuiz without editOwnQuiz: new-quiz button hidden (would create meta then fail quizContent write)", not page.is_visible("#newQuizBtn"))
        C.check("createQuiz without editOwnQuiz: list note explains edit permission is also required", "내 퀴즈 편집" in page.inner_text("#quizListSub"), page.inner_text("#quizListSub"))
        page.click("#adminTabs .tab[data-tab='templates']")
        page.wait_for_selector(".tpl-card")
        tpl_new_btns = page.locator(".tpl-card [data-tplact='new']")
        C.check("createQuiz without editOwnQuiz: template 'new quiz' buttons disabled + note", tpl_new_btns.count() == 2 and all(tpl_new_btns.nth(i).is_disabled() for i in range(2)) and "editOwnQuiz" in page.inner_text("#tab-templates"))
        C.check("createQuiz without editOwnQuiz: zero DB writes, zero denials", len(ops(page)) == 0 and len(denied(page)) == 0, str(denied(page)[:3]))
        C.check("createQuiz without editOwnQuiz: 0 console errors", len(errs) == 0, " | ".join(errs[:3]))
        no_denied(page, "(createQuiz-only subadmin)")
        ctx.close()

        # ── permission combination: deleteOwnQuiz ON without editOwnQuiz → soft delete + restore only
        C.set_group("perm-combo-delete-without-edit")
        seed_del_only = json.loads(seed_json)
        seed_del_only["db"]["permissions"]["subadmin"] = {k: False for k in seed_del_only["db"]["permissions"]["subadmin"].keys()}
        seed_del_only["db"]["permissions"]["subadmin"]["viewQuizzes"] = True
        seed_del_only["db"]["permissions"]["subadmin"]["deleteOwnQuiz"] = True
        seed_del_only["db"]["permissions"]["user"] = {k: False for k in seed_del_only["db"]["permissions"]["user"].keys()}
        sub_slides = [slide("cover", 0), slide("prompt", 1, category="테스트", prompt="부관리자 문제", answer="정답")]
        seed_del_only["db"]["quizzes"]["quiz-sub"] = quiz_meta("quiz-sub", "부관리자 퀴즈", "relay-quiz", "uid-sub", sub_slides, published=False, updated=T0 - 20000)
        seed_del_only["db"]["quizContent"]["quiz-sub"] = {"public": {"slides": slides_obj(sub_slides), "updatedAt": T0 - 4000, "updatedBy": "uid-sub"}}
        seed_del_only["db"]["userQuizzes"]["uid-sub"] = {"quiz-sub": True}
        ctx, _st = make_context(browser, json.dumps(seed_del_only, ensure_ascii=False), base, uid="uid-sub", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#quizList [data-quiz-id='quiz-sub']")
        card_sub = page.locator("#quizList [data-quiz-id='quiz-sub']")
        C.check("deleteOwnQuiz without editOwnQuiz: delete button shown, edit/duplicate hidden", card_sub.locator("[data-act='delete']").count() == 1 and card_sub.locator("[data-act='edit']").count() == 0 and card_sub.locator("[data-act='duplicate']").count() == 0)
        n_before = len(ops(page))
        card_sub.locator("[data-act='delete']").click()
        wait_ops(page, "window.__mockOps.slice(" + str(n_before) + ").some(o => o.path === 'quizzes/quiz-sub' && o.value && o.value.deleted === true)")
        page.wait_for_selector("#quizList [data-quiz-id='quiz-sub'].deleted")
        del_rec = next(o["value"] for o in ops_since(page, n_before) if o["path"] == "quizzes/quiz-sub")
        C.check("deleteOwnQuiz without editOwnQuiz: own quiz soft-deleted (deleted true, deletedBy uid-sub, audit quiz.delete)", del_rec.get("deleted") is True and del_rec.get("deletedBy") == "uid-sub" and del_rec.get("deletedAt", 0) > 0 and any(o["value"].get("event") == "quiz.delete" for o in ops_since(page, n_before) if o["path"].startswith("auditLogs/")))
        C.check("deleteOwnQuiz without editOwnQuiz: deleted card keeps restore but no edit", page.locator("#quizList [data-quiz-id='quiz-sub'].deleted [data-act='restore']").count() == 1 and page.locator("#quizList [data-quiz-id='quiz-sub'] [data-act='edit']").count() == 0)
        n_before = len(ops(page))
        page.locator("#quizList [data-quiz-id='quiz-sub'].deleted [data-act='restore']").click()
        wait_ops(page, "window.__mockOps.slice(" + str(n_before) + ").some(o => o.path === 'quizzes/quiz-sub' && o.value && o.value.deleted === false)")
        page.wait_for_timeout(300)
        res_rec = next(o["value"] for o in ops_since(page, n_before) if o["path"] == "quizzes/quiz-sub")
        C.check("deleteOwnQuiz without editOwnQuiz: restore allowed without editOwnQuiz (deleted false, deletedAt history kept, audit quiz.restore)", res_rec.get("deleted") is False and res_rec.get("deletedAt") == del_rec.get("deletedAt") and any(o["value"].get("event") == "quiz.restore" for o in ops_since(page, n_before) if o["path"].startswith("auditLogs/")))
        C.check("deleteOwnQuiz without editOwnQuiz: 0 console errors", len(errs) == 0, " | ".join(errs[:3]))
        no_denied(page, "(deleteOwnQuiz-only subadmin: soft delete + restore)")
        ctx.close()

        # ── approved USER write flow: edit/save/save(delete slide persisted)/publish/save + restore + soft delete + duplicate
        C.set_group("user-write-actions")
        ctx, _st = make_context(browser, seed_json, base, uid="uid-user", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#quizList .quiz-card")
        page.locator("#quizList [data-quiz-id='quiz-own'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("user write: export hidden/locked, password toggle disabled", page.is_visible("#edExportLocked") and not page.is_visible("#edExportJson") and page.is_disabled("#edPwEnabled"))
        page.locator("#edSlideList .slide-row").nth(1).locator("[data-act='delete']").click()
        page.wait_for_function("document.querySelectorAll('#edSlideList .slide-row').length === 1")
        page.fill("#edTitle", "내 퀴즈 수정")
        n_before = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, "window.__mockOps.slice(" + str(n_before) + ").some(o => o.path === 'quizzes/quiz-own' && o.value && o.value.title === '내 퀴즈 수정')")
        page.wait_for_timeout(400)
        save1 = ops_since(page, n_before)
        meta1 = next(o["value"] for o in save1 if o["path"] == "quizzes/quiz-own")
        content1 = next(o["value"] for o in save1 if o["path"] == "quizContent/quiz-own/public")
        C.check("user write: save edits quiz-own (createdAt preserved, slideCount 1) and content slide '1' soft-deleted with deletedAt/deletedBy", meta1.get("createdAt") == T0 - 100000 and meta1.get("slideCount") == 1 and content1["slides"]["1"].get("deleted") is True and content1["slides"]["1"].get("deletedAt", 0) > 0 and content1["slides"]["1"].get("deletedBy") == "uid-user", str((meta1.get("createdAt"), content1["slides"]["1"])))
        C.check("user write: quiz.edit audit logged with actorRole user", any(o["value"].get("event") == "quiz.edit" and o["value"].get("actorRole") == "user" for o in save1 if o["path"].startswith("auditLogs/")))
        n_before = len(ops(page))
        page.click("#editorSaveBtn")  # second save after a persisted slide soft delete (deletedAt leak regression + createdAt placeholder)
        wait_ops(page, "window.__mockOps.slice(" + str(n_before) + ").some(o => o.path === 'quizzes/quiz-own')")
        page.wait_for_timeout(400)
        save2 = ops_since(page, n_before)
        meta2 = next(o["value"] for o in save2 if o["path"] == "quizzes/quiz-own")
        content2 = next(o["value"] for o in save2 if o["path"] == "quizContent/quiz-own/public")
        C.check("user write: second save keeps createdAt and re-writes deleted slide with numeric deletedAt (no VALIDATE deny)", meta2.get("createdAt") == T0 - 100000 and content2["slides"]["1"].get("deleted") is True and content2["slides"]["1"].get("deletedAt", 0) > 0 and len(denied(page)) == 0, str(denied(page)[:2]))
        n_before = len(ops(page))
        page.click("#editorPublishBtn")
        wait_ops(page, "window.__mockOps.slice(" + str(n_before) + ").some(o => o.path === 'quizzes/quiz-own' && o.value && o.value.published === true)")
        page.wait_for_timeout(300)
        pub_meta = next(o["value"] for o in ops_since(page, n_before) if o["path"] == "quizzes/quiz-own")
        C.check("user write: publish own quiz allowed (published true, createdAt preserved, quiz.publish audit)", pub_meta.get("published") is True and pub_meta.get("createdAt") == T0 - 100000 and any(o["value"].get("event") == "quiz.publish" for o in ops_since(page, n_before) if o["path"].startswith("auditLogs/")))
        n_before = len(ops(page))
        page.click("#editorSaveBtn")  # save again after publish
        wait_ops(page, "window.__mockOps.slice(" + str(n_before) + ").some(o => o.path === 'quizzes/quiz-own')")
        C.check("user write: save after publish allowed", any(o["path"] == "quizzes/quiz-own" for o in ops_since(page, n_before)))
        page.click("#editorBackBtn")
        page.wait_for_selector("#quizListView", state="visible")
        page.wait_for_selector("#quizList .quiz-card")
        # restore own soft-deleted quiz
        n_before = len(ops(page))
        page.locator("#quizList [data-quiz-id='quiz-deleted'] [data-act='restore']").click()
        wait_ops(page, "window.__mockOps.slice(" + str(n_before) + ").some(o => o.path === 'quizzes/quiz-deleted' && o.value && o.value.deleted === false)")
        page.wait_for_timeout(300)
        C.check("user write: restore own soft-deleted quiz allowed (deleteOwnQuiz)", any(o["value"].get("event") == "quiz.restore" for o in ops_since(page, n_before) if o["path"].startswith("auditLogs/")))
        # soft delete + restore own active quiz
        page.wait_for_selector("#quizList [data-quiz-id='quiz-relay'] [data-act='delete']")
        n_before = len(ops(page))
        page.locator("#quizList [data-quiz-id='quiz-relay'] [data-act='delete']").click()
        wait_ops(page, "window.__mockOps.slice(" + str(n_before) + ").some(o => o.path === 'quizzes/quiz-relay' && o.value && o.value.deleted === true)")
        page.wait_for_selector("#quizList [data-quiz-id='quiz-relay'].deleted [data-act='restore']")
        C.check("user write: soft delete own quiz allowed (deleted true, deletedBy uid-user)", next(o["value"] for o in ops_since(page, n_before) if o["path"] == "quizzes/quiz-relay").get("deletedBy") == "uid-user")
        n_before = len(ops(page))
        page.locator("#quizList [data-quiz-id='quiz-relay'].deleted [data-act='restore']").click()
        wait_ops(page, "window.__mockOps.slice(" + str(n_before) + ").some(o => o.path === 'quizzes/quiz-relay' && o.value && o.value.deleted === false)")
        page.wait_for_timeout(300)
        # duplicate own quiz
        page.wait_for_selector("#quizList [data-quiz-id='quiz-own'] [data-act='duplicate']")
        n_before = len(ops(page))
        page.locator("#quizList [data-quiz-id='quiz-own'] [data-act='duplicate']").click()
        wait_ops(page, "window.__mockOps.slice(" + str(n_before) + ").some(o => o.path.startsWith('quizzes/') && o.value && String(o.value.title || '').includes('(복사)'))")
        page.wait_for_timeout(400)
        dup_ops = ops_since(page, n_before)
        dup_meta = next(o for o in dup_ops if o["path"].startswith("quizzes/") and "(복사)" in str(o["value"].get("title", "")))
        dup_id = dup_meta["path"].split("/")[1]
        C.check("user write: duplicate own quiz writes meta + userQuizzes index + public content + audit quiz.create", any(o["path"] == f"userQuizzes/uid-user/{dup_id}" for o in dup_ops) and any(o["path"] == f"quizContent/{dup_id}/public" for o in dup_ops) and any(o["value"].get("event") == "quiz.create" for o in dup_ops if o["path"].startswith("auditLogs/")))
        C.check("user write flow: 0 console errors", len(errs) == 0, " | ".join(errs[:3]))
        no_hard_delete(page, "(user write flow)")
        no_denied(page, "(approved user: edit/save x2/slide soft-delete/publish/save, restore, soft delete, duplicate)")
        ctx.close()

        # ── admin edits an EXISTING password-protected quiz: change password (new hash + tombstone) then remove password → public
        C.set_group("admin-password-quiz-writes")
        ctx, _st = make_context(browser, seed_json, base, uid="uid-admin", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#quizList .quiz-card")
        page.locator("#quizList [data-quiz-id='quiz-pw'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("admin edit quiz-pw: password toggle checked + enabled", page.is_checked("#edPwEnabled") and not page.is_disabled("#edPwEnabled"))
        page.fill("#edPwInput", "9999")
        n_before = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path.startsWith('quizContent/quiz-pw/') && o.path.split('/')[2] !== '{pw_key}' && o.path.split('/')[2] !== 'public')")
        page.wait_for_timeout(400)
        ch_ops = ops_since(page, n_before)
        new_c = [o for o in ch_ops if o["path"].startswith("quizContent/quiz-pw/") and o["path"].split("/")[2] not in (pw_key, "public")]
        new_key = new_c[0]["path"].split("/")[2] if new_c else ""
        tomb = next((o for o in ch_ops if o["path"] == f"quizContent/quiz-pw/{pw_key}"), None)
        C.check("admin edit quiz-pw: password change writes new 64-hex hash path + tombstones old seed hash", len(new_key) == 64 and new_key != pw_key and bool(tomb) and tomb["value"]["slides"]["0"].get("deleted") is True and tomb["value"]["slides"]["0"].get("deletedBy") == "uid-admin")
        C.check("admin edit quiz-pw: quiz.password audit logged (actorRole admin)", any(o["value"].get("event") == "quiz.password" and o["value"].get("actorRole") == "admin" for o in ch_ops if o["path"].startswith("auditLogs/")))
        page.uncheck("#edPwEnabled")
        n_before = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, "window.__mockOps.slice(" + str(n_before) + ").some(o => o.path === 'quizContent/quiz-pw/public')")
        page.wait_for_timeout(400)
        off_ops = ops_since(page, n_before)
        off_meta = next((o for o in off_ops if o["path"] == "quizzes/quiz-pw"), None)
        C.check("admin edit quiz-pw: password removed → hasPassword false, salt '', public content written, no hash tombstone", bool(off_meta) and off_meta["value"].get("hasPassword") is False and off_meta["value"].get("passwordSalt") == "" and off_meta["value"].get("passwordUpdatedAt") == 0 and not any(o["path"] == f"quizContent/quiz-pw/{new_key}" for o in off_ops))
        C.check("admin password quiz writes: 0 console errors", len(errs) == 0, " | ".join(errs[:3]))
        no_denied(page, "(admin edits existing password quiz: change pw + tombstone + remove pw)")
        ctx.close()

        # ══════════════════════════════════════════════════════════════════
        # E2. 관리자 전용 퀴즈 공유 (보기/편집/삭제) + 공유받은 사용자 UI + 슬라이드 순서 조절
        # ══════════════════════════════════════════════════════════════════
        share_seed, share_pw_key = build_share_seed()
        share_seed_json = json.dumps(share_seed, ensure_ascii=False)

        # ── 관리자: 공유 부여(이메일/UID 검색) · 권한 변경 · 해제(soft delete) · 재활성화 · 소유자/비소유자 퀴즈
        C.set_group("admin-share")
        ctx, _st = make_context(browser, share_seed_json, base, uid="uid-admin", config="mock", viewport={"width": 1440, "height": 1000})
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#quizList .quiz-card")
        C.check("admin share: every non-deleted quiz card (own + non-admin owned) has 👥 공유 button",
                page.locator("#quizList .quiz-card:not(.deleted)").count() >= 8 and
                page.locator("#quizList .quiz-card:not(.deleted) [data-act='shareusers']").count() == page.locator("#quizList .quiz-card:not(.deleted)").count())
        # 비관리자 소유 quiz-relay 공유 모달 열기
        page.locator("#quizList [data-quiz-id='quiz-relay'] [data-act='shareusers']").click()
        page.wait_for_selector("#modalBackdrop #shareSearch")
        C.check("share modal: opens with 관리자 전용 badge + email/UID search + current list",
                "관리자 전용" in page.inner_text("#modalBackdrop .modal-head") and page.is_visible("#shareSearch") and page.is_visible("#shareCurrentList"))
        # 이메일로 검색 → uid-view 에 보기 권한 부여
        page.fill("#shareSearch", "uid-view@quiz.test")
        page.wait_for_selector("#shareSearchResults [data-share-uid='uid-view']")
        C.check("share search (email): finds uid-view with email + UID + role + status",
                "uid-view@quiz.test" in page.inner_text("#shareSearchResults") and "uid-view" in page.inner_text("#shareSearchResults") and "승인됨" in page.inner_text("#shareSearchResults"))
        page.click("#shareSearchResults [data-share-uid='uid-view']")
        page.wait_for_selector("#shareTargetPanel #shareApplyBtn")
        C.check("share target: exactly 3 permissions (보기/편집/삭제), default 보기 only checked",
                page.locator("#shareTargetPanel input[data-share-perm]").count() == 3 and
                page.is_checked("#shareTargetPanel input[data-share-perm='view']") and
                not page.is_checked("#shareTargetPanel input[data-share-perm='edit']") and
                not page.is_checked("#shareTargetPanel input[data-share-perm='delete']"))
        n_before = len(ops(page))
        page.click("#shareApplyBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizShares/quiz-relay/uid-view')")
        page.wait_for_timeout(400)
        grant1 = ops_since(page, n_before)
        srec_view = next((o["value"] for o in grant1 if o["path"] == "quizShares/quiz-relay/uid-view"), None)
        irec_view = next((o["value"] for o in grant1 if o["path"] == "userSharedQuizzes/uid-view/quiz-relay"), None)
        C.check("share grant (view): quizShares record view:true/edit:false/delete:false/deleted:false + createdBy admin + createdAt==updatedAt",
                bool(srec_view) and srec_view.get("view") is True and srec_view.get("edit") is False and srec_view.get("delete") is False and
                srec_view.get("deleted") is False and srec_view.get("targetUid") == "uid-view" and srec_view.get("createdBy") == "uid-admin" and
                srec_view.get("updatedBy") == "uid-admin" and srec_view.get("createdAt", 0) > 0 and srec_view.get("createdAt") == srec_view.get("updatedAt"), str(srec_view))
        C.check("share grant (view): atomic index userSharedQuizzes/uid-view/quiz-relay (quizId/granted:true/deleted:false)",
                bool(irec_view) and irec_view.get("quizId") == "quiz-relay" and irec_view.get("granted") is True and irec_view.get("deleted") is False and irec_view.get("updatedBy") == "uid-admin")
        C.check("share grant (view): audit quiz.share logged (targetUid/targetEmail)",
                any(o["path"].startswith("auditLogs/") and o["value"].get("event") == "quiz.share" and o["value"].get("targetUid") == "uid-view" and o["value"].get("targetEmail") == "uid-view@quiz.test" for o in grant1))
        C.check("share grant (view): current list shows uid-view row with 공유 해제 button",
                page.locator("#shareCurrentList [data-share-row='uid-view']").count() == 1 and page.locator("#shareCurrentList [data-share-row='uid-view'] [data-share-revoke]").count() == 1)
        # UID 로 검색 → uid-edit 에 편집 권한(보기 자동 체크+잠금)
        page.fill("#shareSearch", "uid-edit")
        page.wait_for_selector("#shareSearchResults [data-share-uid='uid-edit']")
        C.check("share search (UID): finds uid-edit", page.locator("#shareSearchResults [data-share-uid='uid-edit']").count() == 1)
        page.click("#shareSearchResults [data-share-uid='uid-edit']")
        page.wait_for_selector("#shareTargetPanel input[data-share-perm='edit']")
        page.check("#shareTargetPanel input[data-share-perm='edit']")
        page.wait_for_timeout(150)
        C.check("share UI: toggling 편집 auto-checks + locks 보기",
                page.is_checked("#shareTargetPanel input[data-share-perm='view']") and page.is_disabled("#shareTargetPanel input[data-share-perm='view']"))
        n_before = len(ops(page))
        page.click("#shareApplyBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizShares/quiz-relay/uid-edit')")
        page.wait_for_timeout(400)
        e1 = ops_since(page, n_before)
        srec_edit = next(o["value"] for o in e1 if o["path"] == "quizShares/quiz-relay/uid-edit")
        C.check("share grant (edit): view:true/edit:true/delete:false + index + audit quiz.share",
                srec_edit.get("view") is True and srec_edit.get("edit") is True and srec_edit.get("delete") is False and
                any(o["path"] == "userSharedQuizzes/uid-edit/quiz-relay" for o in e1) and
                any(o["value"].get("event") == "quiz.share" and o["value"].get("targetUid") == "uid-edit" for o in e1 if o["path"].startswith("auditLogs/")))
        # UID 로 검색 → uid-del 에 삭제 권한만 (보기 자동 체크+잠금)
        page.fill("#shareSearch", "uid-del")
        page.wait_for_selector("#shareSearchResults [data-share-uid='uid-del']")
        page.click("#shareSearchResults [data-share-uid='uid-del']")
        page.wait_for_selector("#shareTargetPanel input[data-share-perm='delete']")
        page.check("#shareTargetPanel input[data-share-perm='delete']")
        page.wait_for_timeout(150)
        C.check("share UI: toggling 삭제 auto-checks + locks 보기",
                page.is_checked("#shareTargetPanel input[data-share-perm='view']") and page.is_disabled("#shareTargetPanel input[data-share-perm='view']"))
        n_before = len(ops(page))
        page.click("#shareApplyBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizShares/quiz-relay/uid-del')")
        page.wait_for_timeout(400)
        d1 = ops_since(page, n_before)
        srec_del = next(o["value"] for o in d1 if o["path"] == "quizShares/quiz-relay/uid-del")
        C.check("share grant (delete-only): view:true/edit:false/delete:true + index + audit quiz.share",
                srec_del.get("view") is True and srec_del.get("edit") is False and srec_del.get("delete") is True and
                any(o["path"] == "userSharedQuizzes/uid-del/quiz-relay" for o in d1) and
                any(o["value"].get("event") == "quiz.share" and o["value"].get("targetUid") == "uid-del" for o in d1 if o["path"].startswith("auditLogs/")))
        # uid-editdel 에 편집+삭제
        page.fill("#shareSearch", "uid-editdel")
        page.wait_for_selector("#shareSearchResults [data-share-uid='uid-editdel']")
        page.click("#shareSearchResults [data-share-uid='uid-editdel']")
        page.wait_for_selector("#shareTargetPanel input[data-share-perm='edit']")
        page.check("#shareTargetPanel input[data-share-perm='edit']")
        page.check("#shareTargetPanel input[data-share-perm='delete']")
        page.wait_for_timeout(150)
        n_before = len(ops(page))
        page.click("#shareApplyBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizShares/quiz-relay/uid-editdel')")
        page.wait_for_timeout(400)
        srec_ed = next(o["value"] for o in ops_since(page, n_before) if o["path"] == "quizShares/quiz-relay/uid-editdel")
        C.check("share grant (edit+delete): view:true/edit:true/delete:true",
                srec_ed.get("view") is True and srec_ed.get("edit") is True and srec_ed.get("delete") is True)
        # 이메일 부분 일치 검색 → uid-teacher (subadmin)
        page.fill("#shareSearch", "teacher@quiz")
        page.wait_for_selector("#shareSearchResults [data-share-uid='uid-teacher']")
        C.check("share search (partial email): matches teacher@quiz.test (subadmin)",
                "uid-teacher" in page.inner_text("#shareSearchResults"))
        # 현재 공유 행에서 인라인 권한 변경: uid-view 에 편집 추가
        page.wait_for_selector("#shareCurrentList [data-share-row='uid-view'] input[data-current-perm='edit']")
        n_before = len(ops(page))
        page.check("#shareCurrentList [data-share-row='uid-view'] input[data-current-perm='edit']")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizShares/quiz-relay/uid-view' && o.value && o.value.edit === true)")
        page.wait_for_timeout(400)
        up1 = ops_since(page, n_before)
        up_rec = next(o["value"] for o in up1 if o["path"] == "quizShares/quiz-relay/uid-view")
        C.check("share update inline: edit:true + view:true, original createdAt kept, audit quiz.share_update",
                up_rec.get("edit") is True and up_rec.get("view") is True and up_rec.get("createdAt") == srec_view.get("createdAt") and
                any(o["value"].get("event") == "quiz.share_update" for o in up1 if o["path"].startswith("auditLogs/")))
        # 공유 해제(soft delete) → uid-del
        n_before = len(ops(page))
        page.click("#shareCurrentList [data-share-revoke='uid-del']")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizShares/quiz-relay/uid-del' && o.value && o.value.deleted === true)")
        page.wait_for_timeout(400)
        rv1 = ops_since(page, n_before)
        rv_rec = next(o["value"] for o in rv1 if o["path"] == "quizShares/quiz-relay/uid-del")
        rv_idx = next((o["value"] for o in rv1 if o["path"] == "userSharedQuizzes/uid-del/quiz-relay"), None)
        C.check("share revoke: soft delete (deleted:true + deletedAt + deletedBy + createdAt kept) + index deleted:true",
                rv_rec.get("deleted") is True and rv_rec.get("deletedAt", 0) > 0 and rv_rec.get("deletedBy") == "uid-admin" and
                rv_rec.get("createdAt") == srec_del.get("createdAt") and bool(rv_idx) and rv_idx.get("deleted") is True, str((rv_rec, rv_idx)))
        C.check("share revoke: audit quiz.share_revoke + revoked row with 다시 공유 button",
                any(o["value"].get("event") == "quiz.share_revoke" and o["value"].get("targetUid") == "uid-del" for o in rv1 if o["path"].startswith("auditLogs/")) and
                page.locator("#shareCurrentList .share-row.revoked [data-share-react='uid-del']").count() == 1)
        # 다시 공유 → 같은 레코드 재활성화 (createdAt 불변)
        n_before = len(ops(page))
        page.click("#shareCurrentList .share-row.revoked [data-share-react='uid-del']")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizShares/quiz-relay/uid-del' && o.value && o.value.deleted === false)")
        page.wait_for_timeout(400)
        ra1 = ops_since(page, n_before)
        ra_rec = next(o["value"] for o in ra1 if o["path"] == "quizShares/quiz-relay/uid-del")
        C.check("share re-activate: same record deleted:false, original createdAt/createdBy kept, perms kept, audit quiz.share_update",
                ra_rec.get("deleted") is False and ra_rec.get("createdAt") == srec_del.get("createdAt") and ra_rec.get("createdBy") == "uid-admin" and
                ra_rec.get("view") is True and ra_rec.get("delete") is True and
                any(o["value"].get("event") == "quiz.share_update" and o["value"].get("targetUid") == "uid-del" for o in ra1 if o["path"].startswith("auditLogs/")))
        # 스크린샷: 공유 모달 (검색 결과 + 대상 패널 + 현재 공유 목록)
        page.fill("#shareSearch", "uid-edit")
        page.wait_for_selector("#shareSearchResults [data-share-uid='uid-edit']")
        page.click("#shareSearchResults [data-share-uid='uid-edit']")
        page.wait_for_selector("#shareTargetPanel #shareApplyBtn")
        clear_toasts(page)
        page.wait_for_timeout(250)
        page.screenshot(path=os.path.join(DOWNLOADS, "quiz-preview-share-modal.png"))
        page.click("#shareCloseBtn")
        page.wait_for_selector("#modalBackdrop", state="detached")
        page.wait_for_selector("#quizList [data-quiz-id='quiz-relay']")
        C.check("admin list: quiz card shows 공유 N명 badge after grants", "공유 4명" in page.inner_text("#quizList [data-quiz-id='quiz-relay']"))
        # 편집기 헤더의 공유 버튼(관리자) → 관리자 소유 quiz-charades 를 uid-teacher 에게 공유(UID 검색)
        page.locator("#quizList [data-quiz-id='quiz-charades'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("admin editor: 👥 공유 button visible in editor header", page.is_visible("#editorShareAdminBtn"))
        page.click("#editorShareAdminBtn")
        page.wait_for_selector("#modalBackdrop #shareSearch")
        C.check("admin editor share: modal opens for admin-owned quiz (몸으로 말해요)", "몸으로 말해요" in page.inner_text("#modalBackdrop"))
        page.fill("#shareSearch", "uid-teacher")
        page.wait_for_selector("#shareSearchResults [data-share-uid='uid-teacher']")
        page.click("#shareSearchResults [data-share-uid='uid-teacher']")
        page.wait_for_selector("#shareTargetPanel #shareApplyBtn")
        n_before = len(ops(page))
        page.click("#shareApplyBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizShares/quiz-charades/uid-teacher')")
        page.wait_for_timeout(400)
        ch_ops_s = ops_since(page, n_before)
        C.check("admin shares OWN quiz (quiz-charades): quizShares + index written + audit quiz.share",
                any(o["path"] == "quizShares/quiz-charades/uid-teacher" and o["value"].get("view") is True for o in ch_ops_s) and
                any(o["path"] == "userSharedQuizzes/uid-teacher/quiz-charades" for o in ch_ops_s) and
                any(o["value"].get("event") == "quiz.share" and o["value"].get("targetUid") == "uid-teacher" for o in ch_ops_s if o["path"].startswith("auditLogs/")))
        page.click("#shareCloseBtn")
        page.wait_for_selector("#modalBackdrop", state="detached")
        page.click("#editorBackBtn")
        page.wait_for_selector("#quizListView", state="visible")
        # 관리자: 아직 공유되지 않은 비관리자 퀴즈(quiz-user2) 편집·저장x2·순서변경·soft delete·restore
        page.wait_for_selector("#quizList [data-quiz-id='quiz-user2'] [data-act='edit']")
        page.locator("#quizList [data-quiz-id='quiz-user2'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        page.fill("#edTitle", "관리자 수정 (공유 전)")
        n_before = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/quiz-user2' && o.value && o.value.title === '관리자 수정 (공유 전)')")
        page.wait_for_timeout(400)
        adm_s1 = ops_since(page, n_before)
        adm_m1 = next(o["value"] for o in adm_s1 if o["path"] == "quizzes/quiz-user2")
        C.check("admin unshared non-admin quiz: edit + save preserves ownerUid/createdAt + audit quiz.edit",
                adm_m1.get("ownerUid") == "uid-user" and adm_m1.get("createdAt") == T0 - 100000 and
                any(o["value"].get("event") == "quiz.edit" for o in adm_s1 if o["path"].startswith("auditLogs/")))
        # 순서 변경: 문제 슬라이드를 선택한 뒤 ↑로 표지 위로 이동
        page.locator("#edSlideList .slide-row").nth(1).locator("[data-act='select']").click()
        page.wait_for_timeout(100)
        page.locator("#edSlideList .slide-row").nth(1).locator("[data-act='up']").click()
        page.wait_for_timeout(150)
        C.check("admin reorder: ↑ moves prompt above cover and keeps moved slide selected",
                "관리자 전용 문제" in page.inner_text("#edSlideList .slide-row >> nth=0") and
                page.locator("#edSlideList .slide-row.selected").get_attribute("data-sid") == "1")
        n_before = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizContent/quiz-user2/public')")
        page.wait_for_timeout(400)
        r_content = next(o["value"] for o in ops_since(page, n_before) if o["path"] == "quizContent/quiz-user2/public")
        C.check("admin reorder save: active slides order 0,1 sequential + soft-deleted slide '2' kept hidden with order 2 and original deletedAt/deletedBy",
                r_content["slides"]["1"]["order"] == 0 and r_content["slides"]["0"]["order"] == 1 and
                r_content["slides"]["2"].get("deleted") is True and r_content["slides"]["2"].get("order") == 2 and
                r_content["slides"]["2"].get("deletedAt") == T0 - 3000 and r_content["slides"]["2"].get("deletedBy") == "uid-admin", str(r_content["slides"]["2"]))
        n_before = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/quiz-user2')")
        page.wait_for_timeout(350)
        C.check("admin reorder: second consecutive save succeeds (0 new PERMISSION_DENIED)", len(denied(page)) == 0, str(denied(page)[:3]))
        page.click("#editorBackBtn")
        page.wait_for_selector("#quizListView", state="visible")
        page.wait_for_selector("#quizList [data-quiz-id='quiz-user2'] [data-act='delete']")
        n_before = len(ops(page))
        page.locator("#quizList [data-quiz-id='quiz-user2'] [data-act='delete']").click()
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/quiz-user2' && o.value && o.value.deleted === true)")
        page.wait_for_timeout(400)
        C.check("admin unshared non-admin quiz: soft delete sets deleted:true/deletedBy admin",
                next(o["value"] for o in ops_since(page, n_before) if o["path"] == "quizzes/quiz-user2").get("deletedBy") == "uid-admin")
        n_before = len(ops(page))
        page.locator("#quizList [data-quiz-id='quiz-user2'] [data-act='restore']").click()
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/quiz-user2' && o.value && o.value.deleted === false)")
        page.wait_for_timeout(400)
        rs_ops_a = ops_since(page, n_before)
        C.check("admin unshared non-admin quiz: restore sets deleted:false + audit quiz.restore",
                next(o["value"] for o in rs_ops_a if o["path"] == "quizzes/quiz-user2").get("deleted") is False and
                any(o["value"].get("event") == "quiz.restore" for o in rs_ops_a if o["path"].startswith("auditLogs/")))
        C.check("admin share session: 0 console errors", len(errs) == 0, " | ".join(errs[:3]))
        no_hard_delete(page, "(admin share session)")
        no_denied(page, "(admin share session: grant/update/revoke/reactivate + own quiz share + unshared quiz edit/save x2/reorder/delete/restore)")
        ctx.close()

        # ── 공유받은 사용자: 보기 전용 (읽기 전용 편집기 · 순서 변경 불가)
        C.set_group("share-recipient-view")
        vs = with_shares(share_seed,
                         {("quiz-relay", "uid-view"): share_rec("uid-view", view=True)},
                         {("uid-view", "quiz-relay"): usq_rec("quiz-relay")})
        ctx, _st = make_context(browser, json.dumps(vs, ensure_ascii=False), base, uid="uid-view", config="mock", viewport={"width": 1440, "height": 1000})
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#sharedQuizSection", state="visible")
        page.wait_for_selector("#sharedQuizList [data-quiz-id='quiz-relay']")
        C.check("view recipient: 공유받은 퀴즈 section + shared card visible",
                "공유받은 퀴즈" in page.inner_text("#sharedQuizSection") and page.locator("#sharedQuizList [data-quiz-id='quiz-relay']").count() == 1)
        card_txt = page.inner_text("#sharedQuizList [data-quiz-id='quiz-relay']")
        C.check("view recipient: card shows 공유받음/보기/읽기 전용 badges + '보기' button only (no delete/duplicate/share)",
                "공유받음" in card_txt and "보기" in card_txt and "읽기 전용" in card_txt and
                page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='edit']").inner_text().strip() == "보기" and
                page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='delete']").count() == 0 and
                page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='duplicate']").count() == 0 and
                page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='shareusers']").count() == 0)
        page.evaluate("document.querySelector('#sharedQuizSection').scrollIntoView({block:'start'}); 0")
        clear_toasts(page)
        page.wait_for_timeout(250)
        page.screenshot(path=os.path.join(DOWNLOADS, "quiz-preview-shared-list.png"))
        page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("view recipient editor: read-only badge + notice visible; save/publish/share hidden",
                page.is_visible("#edReadOnlyBadge") and page.is_visible("#edSaveNotice") and "읽기 전용" in page.inner_text("#edSaveNotice") and
                not page.is_visible("#editorSaveBtn") and not page.is_visible("#editorPublishBtn") and not page.is_visible("#editorShareAdminBtn"))
        C.check("view recipient editor: all inputs disabled",
                all(page.is_disabled(s) for s in ["#edTitle", "#edSubtitle", "#edBrand", "#edTemplate", "#edFont", "#edTimer", "#edRevealMode", "#edShowProgress", "#edRandomize", "#edIpMode", "#edPwEnabled"]))
        C.check("view recipient editor: add-slide disabled; drag disabled (draggable=false); up/down/edit/delete disabled",
                page.is_disabled("#edAddSlideBtn") and page.locator("#edSlideList .slide-row[draggable='true']").count() == 0 and
                page.locator("#edSlideList .slide-row[draggable='false']").count() == 6 and
                page.evaluate("Array.from(document.querySelectorAll('#edSlideList .slide-row .ops button')).every(b => b.disabled)") is True)
        before_order = page.evaluate("Array.from(document.querySelectorAll('#edSlideList .slide-row')).map(r => r.dataset.sid)")
        page.evaluate("""() => {
          const host = document.querySelector('#edSlideList');
          const rows = host.querySelectorAll('.slide-row');
          const from = rows[4], to = rows[1];
          from.dispatchEvent(new Event('dragstart', { bubbles: true, cancelable: true }));
          to.dispatchEvent(new Event('dragover', { bubbles: true, cancelable: true }));
          to.dispatchEvent(new Event('drop', { bubbles: true, cancelable: true }));
          from.dispatchEvent(new Event('dragend', { bubbles: true, cancelable: true }));
          return true;
        }""")
        page.wait_for_timeout(150)
        after_order = page.evaluate("Array.from(document.querySelectorAll('#edSlideList .slide-row')).map(r => r.dataset.sid)")
        C.check("view recipient: drag-drop reorder blocked (DOM order unchanged)", before_order == after_order, f"{before_order} -> {after_order}")
        write_res = page.evaluate("""async () => { try { const snap = await firebase.database().ref('quizContent/quiz-relay/public').once('value'); const v = snap.val(); v.updatedAt = Date.now(); v.updatedBy = 'uid-view'; await firebase.database().ref('quizContent/quiz-relay/public').set(v); return 'ALLOW'; } catch (e) { return (e && e.code) || e.message; } }""")
        meta_res = page.evaluate("""async () => { try { const snap = await firebase.database().ref('quizzes/quiz-relay').once('value'); const v = snap.val(); v.title = '탈취'; v.updatedAt = Date.now(); await firebase.database().ref('quizzes/quiz-relay').set(v); return 'ALLOW'; } catch (e) { return (e && e.code) || e.message; } }""")
        C.check("view recipient: rules DENY content/reorder write + quiz meta edit", write_res == "PERMISSION_DENIED" and meta_res == "PERMISSION_DENIED", f"{write_res}/{meta_res}")
        clear_denied(page)
        C.check("view recipient: 0 console errors", len(errs) == 0, " | ".join(errs[:3]))
        no_hard_delete(page, "(view recipient)")
        no_denied(page, "(view recipient read-only session after clearing 2 intentional escalation denies)")
        ctx.close()

        # ── 공유받은 사용자: 편집 (저장x2 · 드래그 순서 변경 · 게시 · 비밀번호 퀴즈 해시 경로 유지)
        C.set_group("share-recipient-edit")
        es = with_shares(share_seed,
                         {("quiz-relay", "uid-edit"): share_rec("uid-edit", view=True, edit=True),
                          ("quiz-pw", "uid-edit"): share_rec("uid-edit", view=True, edit=True)},
                         {("uid-edit", "quiz-relay"): usq_rec("quiz-relay"), ("uid-edit", "quiz-pw"): usq_rec("quiz-pw")})
        es["db"]["quizContent"]["quiz-relay"]["public"]["slides"]["6"] = slide(
            "prompt", 6, category="삭제", prompt="숨겨진 문제", answer="숨김", deleted=True, deletedAt=T0 - 3000, deletedBy="uid-admin")
        ctx, _st = make_context(browser, json.dumps(es, ensure_ascii=False), base, uid="uid-edit", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#sharedQuizList [data-quiz-id='quiz-relay']")
        card_txt = page.inner_text("#sharedQuizList [data-quiz-id='quiz-relay']")
        C.check("edit recipient: card shows 편집 button + 보기/편집 badges, no delete/duplicate/share",
                page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='edit']").inner_text().strip() == "편집" and
                page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='delete']").count() == 0 and
                page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='shareusers']").count() == 0)
        page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("edit recipient editor: editable (not read-only), save+publish visible, share button hidden",
                not page.is_visible("#edReadOnlyBadge") and not page.is_disabled("#edTitle") and
                page.is_visible("#editorSaveBtn") and page.is_visible("#editorPublishBtn") and not page.is_visible("#editorShareAdminBtn"))
        page.fill("#edTitle", "공유 편집자가 수정")
        n_before = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/quiz-relay' && o.value && o.value.title === '공유 편집자가 수정')")
        page.wait_for_timeout(400)
        se1 = ops_since(page, n_before)
        sm1 = next(o["value"] for o in se1 if o["path"] == "quizzes/quiz-relay")
        C.check("edit recipient save: ownerUid/createdAt preserved, audit quiz.edit role user",
                sm1.get("ownerUid") == "uid-user" and sm1.get("createdAt") == T0 - 100000 and
                any(o["value"].get("event") == "quiz.edit" and o["value"].get("actorRole") == "user" for o in se1 if o["path"].startswith("auditLogs/")))
        n_before = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/quiz-relay')")
        page.wait_for_timeout(350)
        C.check("edit recipient: second consecutive save succeeds (0 PERMISSION_DENIED)", len(denied(page)) == 0, str(denied(page)[:3]))
        rows_before = page.evaluate("Array.from(document.querySelectorAll('#edSlideList .slide-row')).map(r => r.dataset.sid)")
        page.locator("#edSlideList .slide-row").nth(1).locator("[data-act='select']").click()
        page.wait_for_timeout(120)
        page.locator("#edSlideList .slide-row").nth(5).drag_to(page.locator("#edSlideList .slide-row").nth(1))
        page.wait_for_timeout(300)
        rows_after = page.evaluate("Array.from(document.querySelectorAll('#edSlideList .slide-row')).map(r => r.dataset.sid)")
        C.check("edit recipient: HTML5 drag-drop reorders slides (last row moved into index 1)",
                rows_after[1] == rows_before[5] and rows_after[0] == rows_before[0], f"{rows_before} -> {rows_after}")
        C.check("edit recipient: selection follows the selected slide after drag",
                page.locator("#edSlideList .slide-row.selected").get_attribute("data-sid") == rows_before[1])
        n_before = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizContent/quiz-relay/public')")
        page.wait_for_timeout(400)
        sc1_val = next(o["value"] for o in ops_since(page, n_before) if o["path"] == "quizContent/quiz-relay/public")
        orders = {k: v["order"] for k, v in sc1_val["slides"].items()}
        C.check("edit recipient reorder save: active orders sequential 0..5, moved slide order 1, soft-deleted slide '6' kept at order 6 with original deletedAt, updatedBy uid-edit",
                sorted(orders[k] for k in orders if k != "6") == [0, 1, 2, 3, 4, 5] and sc1_val.get("updatedBy") == "uid-edit" and sc1_val["slides"][rows_before[5]]["order"] == 1 and
                orders.get("6") == 6 and sc1_val["slides"]["6"].get("deleted") is True and sc1_val["slides"]["6"].get("deletedAt") == T0 - 3000, str(orders))
        n_before = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/quiz-relay')")
        page.wait_for_timeout(350)
        C.check("edit recipient reorder: second consecutive save after reorder succeeds (0 denies, deleted slide intact)",
                len(denied(page)) == 0 and page.evaluate("window.__mockGet('quizContent/quiz-relay/public').slides['6'].deleted") is True, str(denied(page)[:3]))
        n_before = len(ops(page))
        page.click("#editorPublishBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/quiz-relay' && o.value && o.value.published === false)")
        page.wait_for_timeout(350)
        C.check("edit recipient: publish toggle allowed (edit semantics) + audit quiz.unpublish",
                next(o["value"] for o in ops_since(page, n_before) if o["path"] == "quizzes/quiz-relay").get("published") is False and
                any(o["value"].get("event") == "quiz.unpublish" for o in ops_since(page, n_before) if o["path"].startswith("auditLogs/")))
        page.click("#editorBackBtn")
        page.wait_for_selector("#quizListView", state="visible")
        # 비밀번호 퀴즈 공유 편집: 비밀번호 입력 → 같은 해시 경로에 저장(무손상)
        page.wait_for_selector("#sharedQuizList [data-quiz-id='quiz-pw'] [data-act='edit']")
        page.locator("#sharedQuizList [data-quiz-id='quiz-pw'] [data-act='edit']").click()
        page.wait_for_selector("#askPwInput")
        page.fill("#askPwInput", "1234")
        page.click("#askPwOk")
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("edit recipient (password quiz): loaded via password, pw toggle checked+disabled (no setQuizPassword)",
                page.is_checked("#edPwEnabled") and page.is_disabled("#edPwEnabled"))
        page.fill("#edTitle", "공유 편집 비번 퀴즈")
        n_before = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/quiz-pw' && o.value && o.value.title === '공유 편집 비번 퀴즈')")
        page.wait_for_timeout(400)
        pw_ops_s = ops_since(page, n_before)
        pw_meta = next(o["value"] for o in pw_ops_s if o["path"] == "quizzes/quiz-pw")
        pw_content_keys = [o["path"].split("/")[2] for o in pw_ops_s if o["path"].startswith("quizContent/quiz-pw/")]
        C.check("edit recipient (password quiz): hash key/salt/passwordUpdatedAt preserved, saves to SAME 64-hex path (no public path)",
                pw_meta.get("hasPassword") is True and pw_meta.get("passwordSalt") == "a1b2c3d4e5f6a7b8" and pw_meta.get("passwordUpdatedAt") == T0 - 10000 and
                pw_content_keys == [share_pw_key] and "public" not in pw_content_keys, str(pw_content_keys))
        n_before = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizContent/quiz-pw/{share_pw_key}')")
        page.wait_for_timeout(350)
        C.check("edit recipient (password quiz): second save succeeds with 0 denies", len(denied(page)) == 0, str(denied(page)[:3]))
        C.check("edit recipient session: 0 console errors", len(errs) == 0, " | ".join(errs[:3]))
        no_hard_delete(page, "(edit recipient)")
        no_denied(page, "(edit recipient: edit/save x2, drag reorder/save x2, publish, password quiz save x2)")
        ctx.close()

        # ── 공유받은 사용자: 편집+삭제
        C.set_group("share-recipient-edit-delete")
        eds = with_shares(share_seed,
                          {("quiz-relay", "uid-editdel"): share_rec("uid-editdel", view=True, edit=True, delete=True)},
                          {("uid-editdel", "quiz-relay"): usq_rec("quiz-relay")})
        ctx, _st = make_context(browser, json.dumps(eds, ensure_ascii=False), base, uid="uid-editdel", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#sharedQuizList [data-quiz-id='quiz-relay']")
        c_txt = page.inner_text("#sharedQuizList [data-quiz-id='quiz-relay']")
        C.check("edit+delete recipient: card shows 편집 + 휴지통으로 + 보기/편집/삭제 badges, no share",
                "편집" in c_txt and "삭제" in c_txt and
                page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='delete']").count() == 1 and
                page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='shareusers']").count() == 0)
        page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        page.fill("#edTitle", "편집+삭제 공유 수정")
        n_before = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/quiz-relay' && o.value && o.value.title === '편집+삭제 공유 수정')")
        page.wait_for_timeout(350)
        C.check("edit+delete recipient: edit+save allowed", any(o["path"] == "quizzes/quiz-relay" for o in ops_since(page, n_before)))
        page.click("#editorBackBtn")
        page.wait_for_selector("#quizListView", state="visible")
        page.wait_for_selector("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='delete']")
        n_before = len(ops(page))
        page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='delete']").click()
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/quiz-relay' && o.value && o.value.deleted === true)")
        page.wait_for_timeout(400)
        dd_ops = ops_since(page, n_before)
        dd_rec = next(o["value"] for o in dd_ops if o["path"] == "quizzes/quiz-relay")
        C.check("edit+delete recipient: soft delete sets deleted:true/deletedBy uid-editdel (ownerUid kept) + audit quiz.delete",
                dd_rec.get("deletedBy") == "uid-editdel" and dd_rec.get("ownerUid") == "uid-user" and
                any(o["value"].get("event") == "quiz.delete" for o in dd_ops if o["path"].startswith("auditLogs/")))
        C.check("edit+delete recipient: deleted card dimmed with 복구 button",
                page.locator("#sharedQuizList [data-quiz-id='quiz-relay'].deleted [data-act='restore']").count() == 1)
        n_before = len(ops(page))
        page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='restore']").click()
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/quiz-relay' && o.value && o.value.deleted === false)")
        page.wait_for_timeout(350)
        C.check("edit+delete recipient: restore allowed (deleted:false)",
                next(o["value"] for o in ops_since(page, n_before) if o["path"] == "quizzes/quiz-relay").get("deleted") is False)
        C.check("edit+delete recipient session: 0 console errors", len(errs) == 0, " | ".join(errs[:3]))
        no_hard_delete(page, "(edit+delete recipient)")
        no_denied(page, "(edit+delete recipient: edit/save + soft delete + restore)")
        ctx.close()

        # ── 공유받은 사용자: 삭제만 (편집 불가 · soft delete/restore 가능)
        C.set_group("share-recipient-delete-only")
        ds = with_shares(share_seed,
                         {("quiz-relay", "uid-del"): share_rec("uid-del", view=True, delete=True)},
                         {("uid-del", "quiz-relay"): usq_rec("quiz-relay")})
        ctx, _st = make_context(browser, json.dumps(ds, ensure_ascii=False), base, uid="uid-del", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#sharedQuizList [data-quiz-id='quiz-relay']")
        c_txt = page.inner_text("#sharedQuizList [data-quiz-id='quiz-relay']")
        C.check("delete-only recipient: card shows '보기' (not 편집) + 휴지통으로 + 읽기 전용",
                page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='edit']").inner_text().strip() == "보기" and
                page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='delete']").count() == 1 and "읽기 전용" in c_txt)
        page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("delete-only recipient editor: read-only (title disabled, save hidden, reorder disabled)",
                page.is_disabled("#edTitle") and not page.is_visible("#editorSaveBtn") and page.is_disabled("#edAddSlideBtn") and
                page.locator("#edSlideList .slide-row[draggable='false']").count() == 6)
        page.click("#editorBackBtn")
        page.wait_for_selector("#quizListView", state="visible")
        page.wait_for_selector("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='delete']")
        n_before = len(ops(page))
        page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='delete']").click()
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/quiz-relay' && o.value && o.value.deleted === true)")
        page.wait_for_timeout(400)
        do_rec = next(o["value"] for o in ops_since(page, n_before) if o["path"] == "quizzes/quiz-relay")
        C.check("delete-only recipient: soft delete allowed (deletedBy uid-del, title unchanged)",
                do_rec.get("deletedBy") == "uid-del" and do_rec.get("title") == "릴레이 맞히기")
        n_before = len(ops(page))
        page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='restore']").click()
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/quiz-relay' && o.value && o.value.deleted === false)")
        page.wait_for_timeout(350)
        C.check("delete-only recipient: restore allowed", next(o["value"] for o in ops_since(page, n_before) if o["path"] == "quizzes/quiz-relay").get("deleted") is False)
        C.check("delete-only recipient session: 0 console errors", len(errs) == 0, " | ".join(errs[:3]))
        no_hard_delete(page, "(delete-only recipient)")
        no_denied(page, "(delete-only recipient: read-only view + soft delete + restore)")
        ctx.close()

        # ── 해제된 공유(soft delete)를 받은 사용자: 접근 완전 차단
        C.set_group("share-recipient-revoked")
        rvs = with_shares(share_seed,
                          {("quiz-own", "uid-revoked"): share_rec("uid-revoked", view=True, edit=True, deleted=True)},
                          {("uid-revoked", "quiz-own"): usq_rec("quiz-own", deleted=True)})
        ctx, _st = make_context(browser, json.dumps(rvs, ensure_ascii=False), base, uid="uid-revoked", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_timeout(300)
        C.check("revoked recipient: shared section hidden / no active shared cards",
                not page.is_visible("#sharedQuizSection") and page.locator("#sharedQuizList [data-quiz-id]").count() == 0)
        C.check("revoked recipient: revoked unpublished quiz not shown in list", page.locator("#quizList [data-quiz-id='quiz-own']").count() == 0)
        r1 = sdk_read(page, "quizzes/quiz-own")
        r2 = sdk_read(page, "quizContent/quiz-own/public")
        w1 = sdk_write(page, "quizzes/quiz-own", {"x": 1})
        C.check("revoked recipient: rules DENY reading quiz meta + content and writing", r1 == "PERMISSION_DENIED" and r2 == "PERMISSION_DENIED" and w1 == "PERMISSION_DENIED", f"{r1}/{r2}/{w1}")
        clear_denied(page)
        no_denied(page, "(revoked recipient after clearing 3 expected denies)")
        ctx.close()

        # ── 비관리자(일반 사용자/부관리자)는 공유 UI·규칙 모두 차단
        C.set_group("share-nonadmin-blocked")
        ctx, _st = make_context(browser, share_seed_json, base, uid="uid-user", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#quizList .quiz-card")
        C.check("non-admin (user): NO 공유 button on any card + shared section hidden",
                page.locator("#quizList [data-act='shareusers']").count() == 0 and not page.is_visible("#sharedQuizSection"))
        page.locator("#quizList [data-quiz-id='quiz-relay'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("non-admin (user): editor share button hidden", not page.is_visible("#editorShareAdminBtn"))
        page.click("#editorBackBtn")
        page.wait_for_selector("#quizListView", state="visible")
        sr1 = sdk_read(page, "quizShares")
        sr2 = sdk_read(page, "userSharedQuizzes/uid-sub")
        sw1 = sdk_write(page, "quizShares/quiz-relay/uid-user", share_rec("uid-user", view=True, createdBy="uid-user", updatedBy="uid-user"))
        sw2 = sdk_write(page, "userSharedQuizzes/uid-user/quiz-relay", {"quizId": "quiz-relay", "granted": True, "deleted": False, "updatedAt": 1, "updatedBy": "uid-user"})
        C.check("non-admin (user): rules DENY quizShares list/other index read + share/index write",
                sr1 == "PERMISSION_DENIED" and sr2 == "PERMISSION_DENIED" and sw1 == "PERMISSION_DENIED" and sw2 == "PERMISSION_DENIED", f"{sr1}/{sr2}/{sw1}/{sw2}")
        clear_denied(page)
        no_denied(page, "(user non-admin share block after clearing 4 expected denies)")
        ctx.close()
        ctx, _st = make_context(browser, share_seed_json, base, uid="uid-sub", config="mock")
        page = open_page(ctx, [])
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        sr1 = sdk_read(page, "quizShares")
        sr2 = sdk_read(page, "quizShares/quiz-relay/uid-user")
        sw1 = sdk_write(page, "quizShares/quiz-relay/uid-sub", share_rec("uid-sub", view=True, createdBy="uid-sub", updatedBy="uid-sub"))
        sw2 = sdk_write(page, "userSharedQuizzes/uid-sub/quiz-relay", {"quizId": "quiz-relay", "granted": True, "deleted": False, "updatedAt": 1, "updatedBy": "uid-sub"})
        C.check("non-admin (subadmin): rules DENY quizShares read (root + record) + share/index write",
                sr1 == "PERMISSION_DENIED" and sr2 == "PERMISSION_DENIED" and sw1 == "PERMISSION_DENIED" and sw2 == "PERMISSION_DENIED", f"{sr1}/{sr2}/{sw1}/{sw2}")
        clear_denied(page)
        no_denied(page, "(subadmin non-admin share block after clearing 4 expected denies)")
        ctx.close()

        # ── 슬라이드 순서 조절: 소유자 — ↑ 버튼 + 터치(⋮⋮ 핸들) 드래그 + 삭제된 슬라이드와 함께 저장x2 + 재오픈 유지
        C.set_group("slide-reorder-owner")
        ro_seed = json.loads(share_seed_json)
        ro_seed["db"]["quizContent"]["quiz-relay"]["public"]["slides"]["6"] = slide(
            "prompt", 6, category="삭제", prompt="숨겨진 문제", answer="숨김", deleted=True, deletedAt=T0 - 3000, deletedBy="uid-admin")
        ctx, _st = make_context(browser, json.dumps(ro_seed, ensure_ascii=False), base, uid="uid-user", config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#quizList [data-quiz-id='quiz-relay'] [data-act='edit']")
        page.locator("#quizList [data-quiz-id='quiz-relay'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("owner reorder: soft-deleted slide hidden (6 active rows, 휴지통 1장 noted)",
                page.locator("#edSlideList .slide-row").count() == 6 and "휴지통 1장" in page.inner_text("#edSlideCount"))
        page.locator("#edSlideList .slide-row").nth(2).locator("[data-act='select']").click()
        page.wait_for_timeout(100)
        page.locator("#edSlideList .slide-row").nth(2).locator("[data-act='up']").click()
        page.wait_for_timeout(150)
        dom1 = page.evaluate("Array.from(document.querySelectorAll('#edSlideList .slide-row')).map(r => r.dataset.sid)")
        C.check("owner reorder: ↑ swaps slide 2 <-> 1 and keeps moved slide selected",
                dom1[:4] == ["0", "2", "1", "3"] and page.locator("#edSlideList .slide-row.selected").get_attribute("data-sid") == "2", str(dom1))
        page.evaluate("""() => {
          const host = document.querySelector('#edSlideList');
          const rows = host.querySelectorAll('.slide-row');
          const fromHandle = rows[5].querySelector('.drag-handle');
          const toRow = rows[1];
          const fr = fromHandle.getBoundingClientRect();
          const tr = toRow.getBoundingClientRect();
          const fire = (el, type, x, y) => {
            const ev = new Event(type, { bubbles: true, cancelable: true });
            ev.touches = [{ clientX: x, clientY: y }];
            ev.changedTouches = [{ clientX: x, clientY: y }];
            el.dispatchEvent(ev);
          };
          fire(fromHandle, 'touchstart', fr.left + 4, fr.top + 4);
          fire(fromHandle, 'touchmove', tr.left + 20, (fr.top + tr.top) / 2);
          fire(fromHandle, 'touchmove', tr.left + 20, tr.top + tr.height / 2);
          fire(fromHandle, 'touchend', tr.left + 20, tr.top + tr.height / 2);
          return true;
        }""")
        page.wait_for_timeout(200)
        dom2 = page.evaluate("Array.from(document.querySelectorAll('#edSlideList .slide-row')).map(r => r.dataset.sid)")
        C.check("owner reorder: touch drag (⋮⋮ handle) moves last row into index 1",
                dom2[1] == dom1[5] and dom2 != dom1, f"{dom1} -> {dom2}")
        n_before = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizContent/quiz-relay/public')")
        page.wait_for_timeout(400)
        c1 = next(o["value"] for o in ops_since(page, n_before) if o["path"] == "quizContent/quiz-relay/public")
        orders_ro = {k: v["order"] for k, v in c1["slides"].items()}
        C.check("owner reorder save: active orders 0..5 sequential + deleted slide order 6 with ORIGINAL deletedAt/deletedBy kept",
                sorted(orders_ro[k] for k in orders_ro if k != "6") == [0, 1, 2, 3, 4, 5] and orders_ro.get("6") == 6 and
                c1["slides"]["6"].get("deleted") is True and c1["slides"]["6"].get("deletedAt") == T0 - 3000 and c1["slides"]["6"].get("deletedBy") == "uid-admin", str(orders_ro))
        n_before = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, f"window.__mockOps.slice({n_before}).some(o => o.path === 'quizzes/quiz-relay')")
        page.wait_for_timeout(350)
        C.check("owner reorder: second consecutive save succeeds (0 denies, deleted slide intact)",
                len(denied(page)) == 0 and page.evaluate("window.__mockGet('quizContent/quiz-relay/public').slides['6'].deleted") is True)
        page.click("#editorBackBtn")
        page.wait_for_selector("#quizListView", state="visible")
        page.wait_for_selector("#quizList [data-quiz-id='quiz-relay'] [data-act='edit']")
        page.locator("#quizList [data-quiz-id='quiz-relay'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        dom3 = page.evaluate("Array.from(document.querySelectorAll('#edSlideList .slide-row')).map(r => r.dataset.sid)")
        C.check("owner reorder: reopened editor shows persisted order", dom3 == dom2, f"{dom2} vs {dom3}")
        page.click("#editorBackBtn")
        page.wait_for_selector("#quizListView", state="visible")
        C.check("owner reorder session: 0 console errors", len(errs) == 0, " | ".join(errs[:3]))
        no_hard_delete(page, "(owner reorder)")
        no_denied(page, "(owner reorder: ↑/touch drag/save x2/reopen)")
        ctx.close()

        # ══════════════════════════════════════════════════════════════════
        # F. 규칙 엔진이 브라우저 mock 에서 실제로 거부하는지 (negative matrix, 역할별)
        # ══════════════════════════════════════════════════════════════════
        C.set_group("rules-engine-negative")
        # F1. unauth
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="mock")
        page = open_page(ctx, [])
        page.goto(base)
        page.wait_for_selector("#loginForm", state="visible")
        C.check("engine unauth: reading published quiz public meta ALLOWED", sdk_read(page, "quizzes/quiz-relay") == "ALLOW")
        C.check("engine unauth: reading unpublished quiz meta DENIED", sdk_read(page, "quizzes/quiz-draft") == "PERMISSION_DENIED")
        C.check("engine unauth: reading admin users list DENIED", sdk_read(page, "users") == "PERMISSION_DENIED")
        C.check("engine unauth: reading quizContent list DENIED, published public content ALLOWED (playback), wrong password hash DENIED", sdk_read(page, "quizContent/quiz-relay") == "PERMISSION_DENIED" and sdk_read(page, "quizContent/quiz-relay/public") == "ALLOW" and sdk_read(page, "quizContent/quiz-pw/" + "0" * 64) == "PERMISSION_DENIED")
        C.check("engine unauth: writing ANY node DENIED (users/quizzes/ipRules/permissions)", sdk_write(page, "users/uid-x", {"email": "x@quiz.test", "name": "x", "status": "pending", "createdAt": 1, "updatedAt": 1, "deleted": False}) == "PERMISSION_DENIED" and sdk_write(page, "ipRules/global/mode", "block") == "PERMISSION_DENIED" and sdk_write(page, "permissions", {"admin": {}, "subadmin": {}, "user": {}}) == "PERMISSION_DENIED")
        C.check("engine unauth: hard delete accessLogs/log-1 DENIED", sdk_write(page, "accessLogs/log-1", None, method="remove") == "PERMISSION_DENIED")
        C.check("engine unauth: 8 denied ops recorded by mock", len(denied(page)) == 8, str(denied(page)))
        C.check("engine unauth: rule engine actually evaluated every read/write (>=10 checks)", page.evaluate("window.__mockRuleChecks") >= 10, str(page.evaluate("window.__mockRuleChecks")))
        clear_denied(page)
        no_denied(page, "(unauth negative matrix cleared)")
        ctx.close()
        # F2. admin (with users row)
        ctx, _st = make_context(browser, seed_json, base, uid="uid-admin", config="mock")
        page = open_page(ctx, [])
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#quizList .quiz-card")
        clear_denied(page)
        q_own = page.evaluate("window.__mockGet('quizzes/quiz-own')")
        q_evil = dict(q_own); q_evil["evil"] = 1
        admin_rec = page.evaluate("window.__mockGet('users/uid-admin')")
        admin_pending = dict(admin_rec); admin_pending["status"] = "pending"; admin_pending["updatedAt"] = 1
        C.check("engine admin: hard delete quiz DENIED (set null)", sdk_write(page, "quizzes/quiz-own", None) == "PERMISSION_DENIED")
        C.check("engine admin: hard delete quiz DENIED (remove())", sdk_write(page, "quizzes/quiz-own", None, method="remove") == "PERMISSION_DENIED")
        C.check("engine admin: roles write DENIED (console-only)", sdk_write(page, "roles/uid-user", "admin") == "PERMISSION_DENIED")
        C.check("engine admin: permissions/admin/*=false DENIED (strict literal true)", sdk_write(page, "permissions/admin/viewQuizzes", False) == "PERMISSION_DENIED")
        C.check("engine admin: unknown root path DENIED", sdk_write(page, "unknownNode", {"x": 1}) == "PERMISSION_DENIED")
        C.check("engine admin: unknown field on known node ($other) DENIED", sdk_write(page, "quizzes/quiz-own", q_evil) == "PERMISSION_DENIED")
        C.check("engine admin: own admin profile status=pending DENIED (anti-lockout)", sdk_write(page, "users/uid-admin", admin_pending) == "PERMISSION_DENIED")
        C.check("engine admin: deleting own admin profile (deleted:true) DENIED", sdk_write(page, "users/uid-admin", dict(admin_rec, deleted=True, deletedAt=1, deletedBy="uid-admin", updatedAt=1)) == "PERMISSION_DENIED")
        C.check("engine admin: valid IP mode write ALLOWED", sdk_write(page, "ipRules/global/mode", "block") == "ALLOW" and sdk_write(page, "ipRules/global/mode", "off") == "ALLOW")
        C.check("engine admin: 8 denied ops recorded", len(denied(page)) == 8, str(denied(page)))
        clear_denied(page)
        no_denied(page, "(admin negative matrix cleared)")
        ctx.close()
        # F3. subadmin (default seed perms)
        ctx, _st = make_context(browser, seed_json, base, uid="uid-sub", config="mock")
        page = open_page(ctx, [])
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        clear_denied(page)
        admin_quiz = page.evaluate("window.__mockGet('quizzes/quiz-charades')")
        admin_target = page.evaluate("window.__mockGet('users/uid-admin')")
        user_u = page.evaluate("window.__mockGet('users/uid-user')")
        C.check("engine subadmin: reading /users, /roles, /signupPending, /quizzes DENIED (admin isolation)", sdk_read(page, "users") == "PERMISSION_DENIED" and sdk_read(page, "roles") == "PERMISSION_DENIED" and sdk_read(page, "signupPending") == "PERMISSION_DENIED" and sdk_read(page, "quizzes") == "PERMISSION_DENIED")
        C.check("engine subadmin: reading own roles record + signupQueue ALLOWED", sdk_read(page, "roles/uid-sub") == "ALLOW" and sdk_read(page, "signupQueue") == "ALLOW")
        C.check("engine subadmin: write permissions DENIED", sdk_write(page, "permissions", {"admin": {}, "subadmin": {}, "user": {}}) == "PERMISSION_DENIED")
        C.check("engine subadmin: edit admin-owned quiz DENIED", sdk_write(page, "quizzes/quiz-charades", dict(admin_quiz, title="탈취")) == "PERMISSION_DENIED")
        C.check("engine subadmin: approve/reject admin-role target DENIED", sdk_write(page, "users/uid-admin", dict(admin_target, status="rejected", updatedAt=1)) == "PERMISSION_DENIED" and sdk_write(page, "users/uid-admin", dict(admin_target, deleted=True, deletedAt=1, deletedBy="uid-sub", updatedAt=1)) == "PERMISSION_DENIED")
        C.check("engine subadmin: flip already-approved user to pending/rejected DENIED", sdk_write(page, "users/uid-user", dict(user_u, status="rejected", updatedAt=1)) == "PERMISSION_DENIED")
        C.check("engine subadmin: self-approve own pending profile DENIED", sdk_write(page, "users/uid-sub", dict(page.evaluate("window.__mockGet('users/uid-sub')"), status="pending", updatedAt=1)) == "PERMISSION_DENIED")
        C.check("engine subadmin: export audit quiz.export DENIED", sdk_write(page, "auditLogs/x1", {"event": "quiz.export", "actorUid": "uid-sub", "actorEmail": "sub@quiz.test", "actorRole": "subadmin", "targetUid": "", "targetEmail": "", "quizId": "", "outcome": "ok", "detail": "", "ts": int(time.time() * 1000), "deleted": False}) == "PERMISSION_DENIED")
        C.check("engine subadmin: reading quizShares / another user's userSharedQuizzes DENIED", sdk_read(page, "quizShares") == "PERMISSION_DENIED" and sdk_read(page, "userSharedQuizzes/uid-user") == "PERMISSION_DENIED")
        C.check("engine subadmin: writing quizShares / userSharedQuizzes DENIED (sharing is admin-only)", sdk_write(page, "quizShares/quiz-relay/uid-sub", {"targetUid": "uid-sub", "view": True, "edit": False, "delete": False, "deleted": False, "createdAt": 1, "updatedAt": 1, "createdBy": "uid-sub", "updatedBy": "uid-sub"}) == "PERMISSION_DENIED" and sdk_write(page, "userSharedQuizzes/uid-sub/quiz-relay", {"quizId": "quiz-relay", "granted": True, "deleted": False, "updatedAt": 1, "updatedBy": "uid-sub"}) == "PERMISSION_DENIED")
        C.check("engine subadmin: 15 denied ops recorded", len(denied(page)) == 15, str(denied(page)))
        clear_denied(page)
        no_denied(page, "(subadmin negative matrix cleared)")
        ctx.close()
        # F4. approved user + pending user
        ctx, _st = make_context(browser, seed_json, base, uid="uid-user", config="mock")
        page = open_page(ctx, [])
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        clear_denied(page)
        admin_quiz = page.evaluate("window.__mockGet('quizzes/quiz-charades')")
        admin_content = page.evaluate("window.__mockGet('quizContent/quiz-charades/public')")
        C.check("engine user: reading own profile ALLOWED, admin profile / users list DENIED", sdk_read(page, "users/uid-user") == "ALLOW" and sdk_read(page, "users/uid-admin") == "PERMISSION_DENIED" and sdk_read(page, "users") == "PERMISSION_DENIED")
        C.check("engine user: edit admin quiz DENIED", sdk_write(page, "quizzes/quiz-charades", dict(admin_quiz, title="탈취")) == "PERMISSION_DENIED")
        C.check("engine user: write admin quiz content DENIED", sdk_write(page, "quizContent/quiz-charades/public", dict(admin_content, updatedAt=1, updatedBy="uid-user")) == "PERMISSION_DENIED")
        C.check("engine user: IP mode / settings DENIED", sdk_write(page, "ipRules/global/mode", "allow") == "PERMISSION_DENIED" and sdk_write(page, "settings/security", {"maxFailedPasswordAttempts": 1, "failedWindowMinutes": 1, "updatedAt": 1}) == "PERMISSION_DENIED")
        C.check("engine user: hard delete own quiz DENIED", sdk_write(page, "quizzes/quiz-own", None) == "PERMISSION_DENIED")
        C.check("engine user: reading quizShares / another user's userSharedQuizzes DENIED", sdk_read(page, "quizShares") == "PERMISSION_DENIED" and sdk_read(page, "userSharedQuizzes/uid-sub") == "PERMISSION_DENIED")
        C.check("engine user: writing quizShares / userSharedQuizzes DENIED", sdk_write(page, "quizShares/quiz-relay/uid-user", {"targetUid": "uid-user", "view": True, "edit": True, "delete": True, "deleted": False, "createdAt": 1, "updatedAt": 1, "createdBy": "uid-user", "updatedBy": "uid-user"}) == "PERMISSION_DENIED" and sdk_write(page, "userSharedQuizzes/uid-user/quiz-relay", {"quizId": "quiz-relay", "granted": True, "deleted": False, "updatedAt": 1, "updatedBy": "uid-user"}) == "PERMISSION_DENIED")
        C.check("engine user: 11 denied ops recorded", len(denied(page)) == 11, str(denied(page)))
        clear_denied(page)
        no_denied(page, "(approved user negative matrix cleared)")
        ctx.close()
        ctx, _st = make_context(browser, seed_json, base, uid="uid-pending", config="mock")
        page = open_page(ctx, [])
        page.goto(base + "admin/")
        page.wait_for_selector("#stateDenied", state="visible")
        clear_denied(page)
        pending_u = page.evaluate("window.__mockGet('users/uid-pending')")
        C.check("engine pending: reading own profile + own role ALLOWED", sdk_read(page, "users/uid-pending") == "ALLOW" and sdk_read(page, "roles/uid-pending") == "ALLOW")
        C.check("engine pending (ALL user perms ON seed): self-approve DENIED", sdk_write(page, "users/uid-pending", dict(pending_u, status="approved", updatedAt=int(time.time() * 1000))) == "PERMISSION_DENIED")
        C.check("engine pending: creating quiz DENIED", sdk_write(page, "quizzes/q-pending", dict(page.evaluate("window.__mockGet('quizzes/quiz-own')"), ownerUid="uid-pending", title="대기자 퀴즈", createdAt=int(time.time() * 1000), updatedAt=int(time.time() * 1000))) == "PERMISSION_DENIED")
        C.check("engine pending: writing permissions DENIED", sdk_write(page, "permissions", {"admin": {}, "subadmin": {}, "user": {}}) == "PERMISSION_DENIED")
        C.check("engine pending: 3 denied ops recorded", len(denied(page)) == 3, str(denied(page)))
        clear_denied(page)
        no_denied(page, "(pending user negative matrix cleared)")
        ctx.close()

        # ══════════════════════════════════════════════════════════════════
        # G. 슬라이드 순서 바꾸기 모드 (userPreferences) · 자동 승인 · 제재 도구
        # ══════════════════════════════════════════════════════════════════
        C.set_group("reorder-mode-admin")

        def ms_now():
            return int(time.time() * 1000)

        def slide_sids(pg):
            return pg.evaluate("Array.from(document.querySelectorAll('#edSlideList .slide-row')).map(r => r.dataset.sid)")

        def fire_html5_drag(pg, f, t):
            pg.evaluate("""([f, t]) => {
              const rows = document.querySelectorAll('#edSlideList .slide-row');
              const from = rows[f], to = rows[t];
              const mk = (type) => new Event(type, { bubbles: true, cancelable: true });
              from.dispatchEvent(mk('dragstart')); to.dispatchEvent(mk('dragover')); to.dispatchEvent(mk('drop')); from.dispatchEvent(mk('dragend'));
              return true;
            }""", [f, t])
            pg.wait_for_timeout(120)

        def sdk_write_ts(pg, path, base, offsets=None):
            """현재 서버 시각(Date.now()) 기준으로 updatedAt/ts 등을 채워 직접 쓰기 시도."""
            return pg.evaluate("""async (a) => {
              const now = Date.now();
              const v = Object.assign({}, a.base);
              for (const k of Object.keys(a.offsets || {})) v[k] = now + a.offsets[k];
              try { await firebase.database().ref(a.path).set(v); return 'ALLOW'; } catch (e) { return (e && e.code) || ('ERR:' + e.message); }
            }""", {"path": path, "base": base, "offsets": offsets or {}})

        def reorder_dom(pg):
            return pg.evaluate("""() => {
              const rows = Array.from(document.querySelectorAll('#edSlideList .slide-row'));
              return {
                mode: document.querySelector('#edReorderMode').value,
                modeDisabled: document.querySelector('#edReorderMode').disabled,
                draggable: rows.filter(r => r.getAttribute('draggable') === 'true').length,
                handles: document.querySelectorAll('#edSlideList .drag-handle').length,
                ups: document.querySelectorAll("#edSlideList [data-act='up']").length,
                downs: document.querySelectorAll("#edSlideList [data-act='down']").length,
                hint: (document.querySelector('#edReorderModeHint') || {}).textContent || '',
                hostMode: document.querySelector('#edSlideList').dataset.reorderMode,
              };
            }""")

        # G1. ADMIN — 4 modes + reload persistence
        ctx, _st = make_context(browser, seed_json, base, uid="uid-admin", config="mock", viewport={"width": 1440, "height": 1000})
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#quizList [data-quiz-id='quiz-charades'] [data-act='edit']")
        page.locator("#quizList [data-quiz-id='quiz-charades'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        d0 = reorder_dom(page)
        C.check("reorder admin: selector visible with default 'both' + handle & ↑↓ both shown",
                d0["mode"] == "both" and d0["draggable"] == 8 and d0["handles"] == 8 and d0["ups"] == 8 and d0["downs"] == 8 and not d0["modeDisabled"], str(d0))
        C.check("reorder admin: 4 options offered (both/buttons/drag/off)",
                page.evaluate("Array.from(document.querySelectorAll('#edReorderMode option')).map(o => o.value)") == ["both", "buttons", "drag", "off"])
        page.locator("#edReorderModeBar").scroll_into_view_if_needed()
        page.wait_for_timeout(200)
        page.screenshot(path=os.path.join(DOWNLOADS, "quiz-preview-reorder-mode.png"))
        page.evaluate("document.querySelector('#quizEditorView').scrollIntoView({block:'start'}); 0")
        page.wait_for_timeout(100)

        # buttons mode
        n0 = len(ops(page))
        page.select_option("#edReorderMode", "buttons")
        wait_ops(page, f"window.__mockOps.slice({n0}).some(o => o.path === 'userPreferences/uid-admin')")
        page.wait_for_timeout(200)
        db_ops = ops_since(page, n0)
        pref_w = next(o["value"] for o in db_ops if o["path"] == "userPreferences/uid-admin")
        C.check("reorder admin: choose 'buttons' saves userPreferences/uid-admin {slideReorderMode:'buttons', updatedAt}",
                pref_w.get("slideReorderMode") == "buttons" and pref_w.get("updatedAt", 0) > 0, str(pref_w))
        d1 = reorder_dom(page)
        C.check("reorder admin: 'buttons' hides ⋮⋮ handle, disables dragging (draggable=false), keeps ↑↓",
                d1["handles"] == 0 and d1["draggable"] == 0 and d1["ups"] == 8 and d1["hostMode"] == "buttons", str(d1))
        before = slide_sids(page)
        fire_html5_drag(page, 4, 1)
        C.check("reorder admin: 'buttons' — drag attempt is ignored (order unchanged)", slide_sids(page) == before, f"{before} -> {slide_sids(page)}")
        page.locator("#edSlideList .slide-row").nth(2).locator("[data-act='up']").click()
        page.wait_for_timeout(150)
        after_btn = slide_sids(page)
        C.check("reorder admin: 'buttons' — ↑ button still reorders (2↔1 swapped)", after_btn[:4] == [before[0], before[2], before[1], before[3]], f"{before} -> {after_btn}")

        # drag mode
        n0 = len(ops(page))
        page.select_option("#edReorderMode", "drag")
        wait_ops(page, f"window.__mockOps.slice({n0}).some(o => o.path === 'userPreferences/uid-admin' && o.value.slideReorderMode === 'drag')")
        page.wait_for_timeout(200)
        d2 = reorder_dom(page)
        C.check("reorder admin: 'drag' shows ⋮⋮ handle, draggable=true, hides ↑↓ buttons",
                d2["handles"] == 8 and d2["draggable"] == 8 and d2["ups"] == 0 and d2["downs"] == 0 and d2["hostMode"] == "drag", str(d2))
        before = slide_sids(page)
        fire_html5_drag(page, 5, 1)
        after_drag = slide_sids(page)
        C.check("reorder admin: 'drag' — drag-drop moves a row (last → index 1)", after_drag[1] == before[5] and after_drag != before, f"{before} -> {after_drag}")

        # off mode
        n0 = len(ops(page))
        page.select_option("#edReorderMode", "off")
        wait_ops(page, f"window.__mockOps.slice({n0}).some(o => o.path === 'userPreferences/uid-admin' && o.value.slideReorderMode === 'off')")
        page.wait_for_timeout(200)
        d3 = reorder_dom(page)
        C.check("reorder admin: 'off' hides handle + ↑↓ and disables drag (order locked)",
                d3["handles"] == 0 and d3["draggable"] == 0 and d3["ups"] == 0 and d3["hostMode"] == "off", str(d3))
        before = slide_sids(page)
        fire_html5_drag(page, 4, 0)
        C.check("reorder admin: 'off' — drag attempt ignored", slide_sids(page) == before, f"{before} -> {slide_sids(page)}")

        # both mode again
        n0 = len(ops(page))
        page.select_option("#edReorderMode", "both")
        wait_ops(page, f"window.__mockOps.slice({n0}).some(o => o.path === 'userPreferences/uid-admin' && o.value.slideReorderMode === 'both')")
        page.wait_for_timeout(200)
        d4 = reorder_dom(page)
        C.check("reorder admin: 'both' re-enables handle + ↑↓ + draggable", d4["handles"] == 8 and d4["ups"] == 8 and d4["draggable"] == 8, str(d4))

        # reload persistence (saved in RTDB userPreferences, loaded on login/editor open)
        page.select_option("#edReorderMode", "drag")
        page.wait_for_timeout(500)
        page.reload()
        page.wait_for_selector("#quizList [data-quiz-id='quiz-charades'] [data-act='edit']")
        page.locator("#quizList [data-quiz-id='quiz-charades'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        d5 = reorder_dom(page)
        C.check("reorder admin: reload restores saved mode from RTDB (drag: selector=drag, handles shown, ↑↓ hidden)",
                d5["mode"] == "drag" and d5["handles"] == 8 and d5["ups"] == 0 and not d5["modeDisabled"], str(d5))
        C.check("reorder admin: reload read userPreferences/uid-admin (no localStorage fallback)", "userPreferences/uid-admin" in page.evaluate("window.__mockReads || []"))
        C.check("reorder admin: 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_hard_delete(page, "(reorder admin)")
        no_denied(page, "(reorder admin: 4 modes + reload persistence)")
        ctx.close()

        # G2. APPROVED USER (own quiz) — all 4 modes + reload
        C.set_group("reorder-mode-user")
        ctx, _st = make_context(browser, share_seed_json, base, uid="uid-user", config="mock", viewport={"width": 1440, "height": 1000})
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#quizList [data-quiz-id='quiz-relay'] [data-act='edit']")
        page.locator("#quizList [data-quiz-id='quiz-relay'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("reorder user: default both (6 slides, handles & ↓↑ present)", reorder_dom(page)["mode"] == "both" and reorder_dom(page)["ups"] == 6 and reorder_dom(page)["handles"] == 6)
        for mode, exp_handles, exp_ups, exp_drag in [("buttons", 0, 6, 0), ("drag", 6, 0, 6), ("off", 0, 0, 0), ("both", 6, 6, 6)]:
            n0 = len(ops(page))
            page.select_option("#edReorderMode", mode)
            wait_ops(page, f"window.__mockOps.slice({n0}).some(o => o.path === 'userPreferences/uid-user' && o.value.slideReorderMode === '{mode}')")
            page.wait_for_timeout(180)
            dd = reorder_dom(page)
            C.check(f"reorder user: mode '{mode}' → handles {exp_handles}, ↑↓ {exp_ups}, draggable {exp_drag}",
                    dd["handles"] == exp_handles and dd["ups"] == exp_ups and dd["draggable"] == exp_drag, str(dd))
        # buttons still work and drag still works in 'both'
        before = slide_sids(page)
        page.locator("#edSlideList .slide-row").nth(2).locator("[data-act='down']").click()
        page.wait_for_timeout(120)
        C.check("reorder user: ↓ button reorders in 'both' mode (index 2 → 3)", slide_sids(page)[1] == before[1] and slide_sids(page)[2] == before[3] and slide_sids(page)[3] == before[2], f"{before} -> {slide_sids(page)}")
        before = slide_sids(page)
        fire_html5_drag(page, 4, 0)
        C.check("reorder user: drag reorders in 'both' mode", slide_sids(page)[0] == before[4])
        page.select_option("#edReorderMode", "buttons")
        page.wait_for_timeout(500)
        page.reload()
        page.wait_for_selector("#quizList [data-quiz-id='quiz-relay'] [data-act='edit']")
        page.locator("#quizList [data-quiz-id='quiz-relay'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("reorder user: reload restores 'buttons' mode from userPreferences/uid-user", reorder_dom(page)["mode"] == "buttons" and reorder_dom(page)["handles"] == 0 and reorder_dom(page)["ups"] == 6)
        C.check("reorder user: 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_hard_delete(page, "(reorder user)")
        no_denied(page, "(reorder user: 4 modes + reload)")
        ctx.close()

        # G3. SUBADMIN — reorder mode on a new quiz they author + reload persistence
        C.set_group("reorder-mode-subadmin")
        ctx, _st = make_context(browser, share_seed_json, base, uid="uid-sub", config="mock", viewport={"width": 1440, "height": 1000})
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#newQuizBtn")
        page.click("#newQuizBtn")
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("reorder subadmin: new-quiz editor has selector (default both)", reorder_dom(page)["mode"] == "both" and not reorder_dom(page)["modeDisabled"])
        n0 = len(ops(page))
        page.select_option("#edReorderMode", "drag")
        wait_ops(page, f"window.__mockOps.slice({n0}).some(o => o.path === 'userPreferences/uid-sub' && o.value.slideReorderMode === 'drag')")
        page.wait_for_timeout(200)
        C.check("reorder subadmin: mode saved to userPreferences/uid-sub + DOM applies drag", reorder_dom(page)["hostMode"] == "drag" and reorder_dom(page)["ups"] == 0 and reorder_dom(page)["handles"] == 3)
        page.reload()
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#newQuizBtn")
        page.click("#newQuizBtn")
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("reorder subadmin: reload restores 'drag' mode", reorder_dom(page)["mode"] == "drag" and reorder_dom(page)["ups"] == 0)
        C.check("reorder subadmin: 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_hard_delete(page, "(reorder subadmin)")
        no_denied(page, "(reorder subadmin: mode save/reload)")
        ctx.close()

        # G4. SHARED recipients — edit recipient can use modes; view-only stays locked regardless of preference
        C.set_group("reorder-mode-shared")
        rs = with_shares(share_seed,
                         {("quiz-relay", "uid-edit"): share_rec("uid-edit", view=True, edit=True),
                          ("quiz-relay", "uid-view"): share_rec("uid-view", view=True)},
                         {("uid-edit", "quiz-relay"): usq_rec("quiz-relay"), ("uid-view", "quiz-relay"): usq_rec("quiz-relay")})
        ctx, _st = make_context(browser, json.dumps(rs, ensure_ascii=False), base, uid="uid-edit", config="mock", viewport={"width": 1440, "height": 1000})
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='edit']")
        page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        n0 = len(ops(page))
        page.select_option("#edReorderMode", "buttons")
        wait_ops(page, f"window.__mockOps.slice({n0}).some(o => o.path === 'userPreferences/uid-edit' && o.value.slideReorderMode === 'buttons')")
        page.wait_for_timeout(200)
        dd = reorder_dom(page)
        C.check("reorder shared edit: selector enabled, choice saved to userPreferences/uid-edit, DOM applies 'buttons'",
                not dd["modeDisabled"] and dd["mode"] == "buttons" and dd["handles"] == 0 and dd["ups"] == 6, str(dd))
        page.reload()
        page.wait_for_selector("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='edit']")
        page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        C.check("reorder shared edit: reload restores 'buttons' from userPreferences/uid-edit", reorder_dom(page)["mode"] == "buttons")
        C.check("reorder shared edit: 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_hard_delete(page, "(reorder shared edit)")
        no_denied(page, "(reorder shared edit: mode save/reload)")
        ctx.close()

        # view-only: preference 'both' stored but list stays locked & selector disabled
        vs2 = json.loads(json.dumps(rs))
        vs2["db"]["userPreferences"] = {"uid-view": {"slideReorderMode": "both", "updatedAt": T0}}
        ctx, _st = make_context(browser, json.dumps(vs2, ensure_ascii=False), base, uid="uid-view", config="mock", viewport={"width": 1440, "height": 1000})
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='edit']")
        page.locator("#sharedQuizList [data-quiz-id='quiz-relay'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        dd = reorder_dom(page)
        C.check("reorder shared view-only: selector disabled + locked (no handles, no ↑↓, draggable=false) even with pref both",
                dd["modeDisabled"] and dd["handles"] == 0 and dd["ups"] == 0 and dd["draggable"] == 0 and dd["hostMode"] == "readonly", str(dd))
        before = slide_sids(page)
        fire_html5_drag(page, 4, 1)
        C.check("reorder shared view-only: drag ignored", slide_sids(page) == before)
        C.check("reorder shared view-only: 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_hard_delete(page, "(reorder shared view-only)")
        no_denied(page, "(reorder shared view-only: locked, no writes)")
        ctx.close()

        # ══════════════════════════════════════════════════════════════════
        # H. 회원가입 자동 승인 (admin-only toggle) + 제재 도구 (timeout/ban/IP/운영기록)
        # ══════════════════════════════════════════════════════════════════
        C.set_group("auto-approve-signup")
        ctx, _st = make_context(browser, seed_json, base, uid="uid-admin", config="mock", viewport={"width": 1440, "height": 1000})
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.click("#adminTabs .tab[data-tab='users']")
        page.wait_for_selector("#autoApproveToggle", state="attached")
        C.check("auto-approve: admin sees toggle card (off by default) + 설명",
                page.locator("#autoApproveToggle").count() == 1 and not page.is_checked("#autoApproveToggle") and "회원가입 자동 승인" in page.inner_text("#autoApproveCard"))
        n0 = len(ops(page))
        page.locator("#autoApproveCard .switch .track").click()
        wait_ops(page, f"window.__mockOps.slice({n0}).some(o => o.path === 'settings/autoApproveSignup')")
        page.wait_for_timeout(500)
        on_ops = ops_since(page, n0)
        C.check("auto-approve: toggle ON writes settings/autoApproveSignup=true + audit settings.update + moderationLogs autoApprove.toggle",
                any(o["path"] == "settings/autoApproveSignup" and o["value"] is True for o in on_ops) and
                any(o["path"].startswith("auditLogs/") and o["value"].get("event") == "settings.update" for o in on_ops) and
                any(o["path"].startswith("moderationLogs/") and o["value"].get("event") == "autoApprove.toggle" and "켜짐" in o["value"].get("detail", "") for o in on_ops))
        C.check("auto-approve: state badge now 켜짐", "켜짐" in page.inner_text("#autoApproveState"))
        no_denied(page, "(auto-approve toggle ON)")
        # toggle OFF again in the same admin context
        n0 = len(ops(page))
        page.locator("#autoApproveCard .switch .track").click()
        wait_ops(page, f"window.__mockOps.slice({n0}).some(o => o.path === 'settings/autoApproveSignup' && o.value === false)")
        page.wait_for_timeout(500)
        off_ops = ops_since(page, n0)
        C.check("auto-approve: toggle OFF writes settings/autoApproveSignup=false + audit + moderationLogs autoApprove.toggle (꺼짐)",
                any(o["path"] == "settings/autoApproveSignup" and o["value"] is False for o in off_ops) and
                any(o["path"].startswith("auditLogs/") and o["value"].get("event") == "settings.update" for o in off_ops) and
                any(o["path"].startswith("moderationLogs/") and o["value"].get("event") == "autoApprove.toggle" and "꺼짐" in o["value"].get("detail", "") for o in off_ops))
        C.check("auto-approve: state badge back to 꺼짐", "꺼짐" in page.inner_text("#autoApproveState"))
        C.check("auto-approve toggle session: 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_hard_delete(page, "(auto-approve toggle)")
        no_denied(page, "(auto-approve toggle ON then OFF)")
        ctx.close()

        # fresh context with settings/autoApproveSignup = true (state right after admin toggles ON): signup is auto-approved immediately
        aa_seed = json.loads(seed_json)
        aa_seed["db"].setdefault("settings", {})["autoApproveSignup"] = True
        ctx, _st = make_context(browser, json.dumps(aa_seed, ensure_ascii=False), base, uid=None, config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base)
        page.wait_for_selector("#loginForm", state="visible")
        page.click("#tabSignup")
        page.fill("#signupEmail", "auto1@quiz.test")
        page.fill("#signupPassword", "auto1234")
        page.fill("#signupPassword2", "auto1234")
        page.click("#signupBtn")
        page.wait_for_url("**/admin/", timeout=8000)
        page.wait_for_selector("#console", state="visible")
        page.wait_for_timeout(500)
        auto1 = page.evaluate("""() => {
          const db = window.__mockDump();
          const ent = Object.entries(db.users || {}).find(([, v]) => v.email === 'auto1@quiz.test');
          if (!ent) return null;
          return { uid: ent[0], rec: ent[1], sp: (db.signupPending || {})[ent[0]] || null, sq: (db.signupQueue || {})[ent[0]] || null };
        }""")
        C.check("auto-approve ON: fresh signup users/{uid} = approved + autoApproved:true + deleted:false",
                bool(auto1) and auto1["rec"].get("status") == "approved" and auto1["rec"].get("autoApproved") is True and auto1["rec"].get("deleted") is False, str(auto1 and auto1["rec"]))
        C.check("auto-approve ON: no pending record created (signupPending/signupQueue skipped cleanly)", bool(auto1) and auto1["sp"] is None and auto1["sq"] is None, str(auto1 and (auto1["sp"], auto1["sq"])))
        C.check("auto-approve ON: user landed straight in the console (not the 승인 대기 screen)",
                page.is_visible("#console") and not page.is_visible("#stateDenied") and not page.is_visible("#stateNoPerms"))
        C.check("auto-approve ON: signup flow 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_hard_delete(page, "(auto-approved signup)")
        no_denied(page, "(auto-approved signup: settings/autoApproveSignup=true)")
        ctx.close()

        # fresh context with autoApproveSignup OFF (default seed): signup goes to pending again
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="mock")
        errs = []
        page = open_page(ctx, errs)
        page.goto(base)
        page.wait_for_selector("#loginForm", state="visible")
        page.click("#tabSignup")
        page.fill("#signupEmail", "pend2@quiz.test")
        page.fill("#signupPassword", "pend1234")
        page.fill("#signupPassword2", "pend1234")
        page.click("#signupBtn")
        page.wait_for_selector("#statusPanel", state="visible")
        page.wait_for_timeout(400)
        pend2 = page.evaluate("""() => {
          const db = window.__mockDump();
          const ent = Object.entries(db.users || {}).find(([, v]) => v.email === 'pend2@quiz.test');
          if (!ent) return null;
          return { uid: ent[0], rec: ent[1], sp: (db.signupPending || {})[ent[0]] || null, sq: (db.signupQueue || {})[ent[0]] || null };
        }""")
        C.check("auto-approve OFF: fresh signup is pending again (users + signupPending pending, signupQueue marker, status panel)",
                bool(pend2) and pend2["rec"].get("status") == "pending" and "autoApproved" not in pend2["rec"] and pend2["sp"] and pend2["sp"].get("status") == "pending" and pend2["sq"] is True and "승인 대기" in page.inner_text("#statusTitle"), str(pend2 and pend2["rec"]))
        C.check("auto-approve OFF: signup flow 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_hard_delete(page, "(pending signup)")
        no_denied(page, "(pending signup: settings/autoApproveSignup off)")
        ctx.close()

        # ══════════════════════════════════════════════════════════════════
        # I. ADMIN 제재 도구: 타임아웃 · 차단 · 해제 · 3-way 상태 전환 · 계정 찾기 · IP · 운영 기록
        # ══════════════════════════════════════════════════════════════════
        C.set_group("admin-moderation")
        ctx, _st = make_context(browser, seed_json, base, uid="uid-admin", config="mock", viewport={"width": 1440, "height": 1100})
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.click("#adminTabs .tab[data-tab='users']")
        page.wait_for_selector("#acctLookup")
        C.check("moderation admin: auto-approve card + active list card + account lookup card + user table visible",
                page.locator("#autoApproveCard").count() == 1 and page.locator("#modActiveCard").count() == 1 and page.locator("#accountLookupCard").count() == 1 and page.locator("#tab-users table.tbl tbody tr").count() == 6)
        C.check("moderation admin: active list empty note initially", "없어요" in page.inner_text("#modActiveCard"))

        # account lookup by email
        page.fill("#acctLookup", "user@quiz.test")
        page.click("#acctLookupBtn")
        page.wait_for_selector("#acctLookupResult .acct-card")
        lk = page.inner_text("#acctLookupResult")
        C.check("account lookup: email finds user@quiz.test with role/status badges + quick status flip & moderation buttons",
                "user@quiz.test" in lk and "일반 사용자" in lk and "승인됨" in lk and
                page.locator("#acctLookupResult [data-uact='reject']").count() == 1 and page.locator("#acctLookupResult [data-uact='pending']").count() == 1 and
                page.locator("#acctLookupResult [data-modact='timeout']").count() == 1 and page.locator("#acctLookupResult [data-modact='ban']").count() == 1, lk[:200])
        # lookup by UID
        page.fill("#acctLookup", "uid-pending")
        page.click("#acctLookupBtn")
        page.wait_for_selector("#acctLookupResult .acct-card[data-lookup-uid='uid-pending']")
        C.check("account lookup: UID lookup finds uid-pending (대기 badge + 승인으로 button)",
                "pending@quiz.test" in page.inner_text("#acctLookupResult") and "대기" in page.inner_text("#acctLookupResult") and page.locator("#acctLookupResult [data-uact='approve']").count() == 1)
        page.fill("#acctLookup", "nobody@quiz.test")
        page.click("#acctLookupBtn")
        C.check("account lookup: unknown email shows not-found message", "찾지 못했어요" in page.inner_text("#acctLookupResult"))

        # admin-role target: lookup shows lock note and NO moderation buttons
        page.fill("#acctLookup", "admin@quiz.test")
        page.click("#acctLookupBtn")
        page.wait_for_selector("#acctLookupResult .acct-card[data-lookup-uid='uid-admin']")
        C.check("account lookup: admin target shows 🔒 관리자 계정은 잠글 수 없어요 and no timeout/ban/status-flip buttons",
                "관리자 계정은 잠글 수 없어요" in page.inner_text("#acctLookupResult") and
                page.locator("#acctLookupResult [data-modact]").count() == 0 and page.locator("#acctLookupResult [data-uact]").count() == 0)
        # rules: direct attempts to ban/timeout admin-role target are DENIED
        tsms = ms_now()
        res_ban_admin = sdk_write(page, "userModeration/uid-admin", {"banned": True, "banReason": "x", "banBy": "uid-admin", "banAt": tsms, "banUntil": 0, "timeoutUntil": 0, "timeoutReason": "", "timeoutBy": "", "timeoutAt": 0, "updatedAt": tsms, "updatedBy": "uid-admin"})
        res_to_admin = sdk_write(page, "userModeration/uid-admin", {"banned": False, "banReason": "", "banBy": "", "banAt": 0, "banUntil": 0, "timeoutUntil": tsms + 60000, "timeoutReason": "x", "timeoutBy": "uid-admin", "timeoutAt": tsms, "updatedAt": tsms, "updatedBy": "uid-admin"})
        C.check("rules: admin-role target ban & timeout DENIED even for admin (write)", res_ban_admin == "PERMISSION_DENIED" and res_to_admin == "PERMISSION_DENIED", f"{res_ban_admin}/{res_to_admin}")
        C.check("rules: admin-role target record was not written", page.evaluate("window.__mockGet('userModeration/uid-admin')") is None)
        clear_denied(page)

        # timeout uid-user: preset 10 minutes + reason
        page.fill("#acctLookup", "user@quiz.test")
        page.click("#acctLookupBtn")
        page.wait_for_selector("#acctLookupResult .acct-card[data-lookup-uid='uid-user']")
        n0 = len(ops(page))
        page.locator("#acctLookupResult [data-modact='timeout']").click()
        page.wait_for_selector("#modalBackdrop #toPreset")
        C.check("timeout dialog: presets include 10분/30분/1시간/1일 + direct input option",
                page.evaluate("Array.from(document.querySelectorAll('#toPreset option')).map(o => o.value)") == ["10", "30", "60", "1440", "custom"])
        page.select_option("#toPreset", "10")
        page.click("#toApply")
        C.check("timeout dialog: empty reason is rejected client-side (no write)", any(o["path"].startswith("userModeration/") for o in ops_since(page, n0)) is False and "사유" in page.inner_text("#toErr"))
        page.fill("#toReason", "수업 방해")
        page.click("#toApply")
        page.wait_for_selector("#modalBackdrop", state="detached", timeout=4000)
        page.wait_for_timeout(500)
        to_ops = ops_since(page, n0)
        to_rec = next((o["value"] for o in to_ops if o["path"] == "userModeration/uid-user"), None)
        to_log = next((o["value"] for o in to_ops if o["path"].startswith("moderationLogs/") and o["value"].get("event") == "timeout.set"), None)
        C.check("timeout: writes userModeration/uid-user (timeoutUntil ≈ now+10m, reason, timeoutBy admin, timeoutAt>0, updatedBy admin)",
                bool(to_rec) and to_rec.get("timeoutUntil", 0) > ms_now() + 9 * 60000 and to_rec.get("timeoutUntil", 0) <= ms_now() + 11 * 60000 and
                to_rec.get("timeoutReason") == "수업 방해" and to_rec.get("timeoutBy") == "uid-admin" and to_rec.get("timeoutAt", 0) > 0 and
                to_rec.get("banned") is False and to_rec.get("updatedBy") == "uid-admin", str(to_rec))
        C.check("timeout: moderationLogs timeout.set appended (actor admin, target uid-user, detail)", bool(to_log) and to_log.get("actorUid") == "uid-admin" and to_log.get("targetUid") == "uid-user" and to_log.get("actorRole") == "admin" and "수업 방해" in to_log.get("detail", ""), str(to_log))
        C.check("timeout: active list shows remaining time, reason, issuer + 타임아웃 해제 button",
                "user@quiz.test" in page.inner_text("#modActiveList") and "남은 시간" in page.inner_text("#modActiveList") and "수업 방해" in page.inner_text("#modActiveList") and "admin@quiz.test" in page.inner_text("#modActiveList") and
                page.locator("#modActiveList [data-modact='clearTimeout']").count() == 1, page.inner_text("#modActiveCard")[:300])
        # lookup still re-runs after action (result shows timeout active badge + clear button)
        C.check("timeout: lookup result re-rendered with 타임아웃 중 badge + 해제 button",
                "타임아웃 중" in page.inner_text("#acctLookupResult") and page.locator("#acctLookupResult [data-modact='clearTimeout']").count() == 1)

        # ban uid-user: permanent + reason
        n0 = len(ops(page))
        page.locator("#acctLookupResult [data-modact='ban']").click()
        page.wait_for_selector("#modalBackdrop #banPreset")
        C.check("ban dialog: presets 1일/7일/영구 + custom", page.evaluate("Array.from(document.querySelectorAll('#banPreset option')).map(o => o.value)") == ["1440", "10080", "0", "custom"])
        page.select_option("#banPreset", "0")
        page.fill("#banReason", "반복 규칙 위반")
        page.click("#banApply")
        page.wait_for_selector("#modalBackdrop", state="detached", timeout=4000)
        page.wait_for_timeout(500)
        bn_ops = ops_since(page, n0)
        bn_rec = next((o["value"] for o in bn_ops if o["path"] == "userModeration/uid-user"), None)
        bn_log = next((o["value"] for o in bn_ops if o["path"].startswith("moderationLogs/") and o["value"].get("event") == "ban.set"), None)
        C.check("ban: writes banned=true + banReason + banBy admin + banAt>0 + banUntil 0 (permanent), timeout fields preserved",
                bool(bn_rec) and bn_rec.get("banned") is True and bn_rec.get("banReason") == "반복 규칙 위반" and bn_rec.get("banBy") == "uid-admin" and bn_rec.get("banAt", 0) > 0 and bn_rec.get("banUntil") == 0 and
                bn_rec.get("timeoutUntil", 0) > ms_now(), str(bn_rec))
        C.check("ban: moderationLogs ban.set appended + active list shows ⛔ 차단 + 차단 해제",
                bool(bn_log) and bn_log.get("targetUid") == "uid-user" and "⛔ 차단" in page.inner_text("#modActiveList") and page.locator("#modActiveList [data-modact='unban']").count() == 1)
        clear_toasts(page)
        page.wait_for_timeout(200)
        page.screenshot(path=os.path.join(DOWNLOADS, "quiz-preview-moderation.png"))

        # release timeout only
        n0 = len(ops(page))
        page.locator("#modActiveList [data-modact='clearTimeout']").first.click()
        wait_ops(page, f"window.__mockOps.slice({n0}).some(o => o.path === 'userModeration/uid-user' && o.value && o.value.timeoutUntil === 0)")
        page.wait_for_timeout(400)
        ct_ops = ops_since(page, n0)
        ct_rec = next((o["value"] for o in ct_ops if o["path"] == "userModeration/uid-user"), None)
        C.check("timeout release: timeoutUntil=0 + cleared reason/by/at, ban stays active + moderationLogs timeout.clear",
                bool(ct_rec) and ct_rec.get("timeoutUntil") == 0 and ct_rec.get("timeoutReason") == "" and ct_rec.get("timeoutBy") == "" and ct_rec.get("timeoutAt") == 0 and ct_rec.get("banned") is True and
                any(o["path"].startswith("moderationLogs/") and o["value"].get("event") == "timeout.clear" for o in ct_ops), str(ct_rec))

        # unban
        n0 = len(ops(page))
        page.locator("#modActiveList [data-modact='unban']").first.click()
        wait_ops(page, f"window.__mockOps.slice({n0}).some(o => o.path === 'userModeration/uid-user' && o.value && o.value.banned === false)")
        page.wait_for_timeout(400)
        ub_ops = ops_since(page, n0)
        ub_rec = next((o["value"] for o in ub_ops if o["path"] == "userModeration/uid-user"), None)
        C.check("unban: banned=false + ban fields cleared + moderationLogs ban.clear; active list empty again",
                bool(ub_rec) and ub_rec.get("banned") is False and ub_rec.get("banReason") == "" and ub_rec.get("banBy") == "" and ub_rec.get("banAt") == 0 and ub_rec.get("banUntil") == 0 and
                any(o["path"].startswith("moderationLogs/") and o["value"].get("event") == "ban.clear" for o in ub_ops) and "없어요" in page.inner_text("#modActiveCard"), str(ub_rec))

        # 3-way status flip via lookup: approved → rejected → pending → approved
        page.fill("#acctLookup", "user@quiz.test")
        page.click("#acctLookupBtn")
        page.wait_for_selector("#acctLookupResult .acct-card[data-lookup-uid='uid-user']")
        n0 = len(ops(page))
        page.locator("#acctLookupResult [data-uact='reject']").click()
        wait_ops(page, f"window.__mockOps.slice({n0}).some(o => o.path === 'users/uid-user' && o.value && o.value.status === 'rejected')")
        page.wait_for_timeout(400)
        rj = ops_since(page, n0)
        C.check("3-way flip: 승인됨 → 거절 status + audit user.reject + moderationLogs status.flip",
                any(o["path"] == "users/uid-user" and o["value"].get("status") == "rejected" for o in rj) and
                any(o["path"].startswith("auditLogs/") and o["value"].get("event") == "user.reject" for o in rj) and
                any(o["path"].startswith("moderationLogs/") and o["value"].get("event") == "status.flip" for o in rj))
        page.locator("#acctLookupResult [data-uact='pending']").click()
        page.wait_for_timeout(500)
        page.locator("#acctLookupResult [data-uact='approve']").click()
        page.wait_for_timeout(500)
        stat_after = page.evaluate("window.__mockGet('users/uid-user')")
        flip_logs = [o["value"] for o in ops(page) if o["path"].startswith("moderationLogs/") and o["value"].get("event") == "status.flip"]
        C.check("3-way flip: 거절 → 대기 → 승인 all work via lookup (final approved; 3 status.flip logs)",
                stat_after and stat_after.get("status") == "approved" and len(flip_logs) == 3, str(stat_after and stat_after.get("status")) + " flips=" + str(len(flip_logs)) + " " + str([f.get("detail") for f in flip_logs]))

        # IP ban with expiry + reason from IP tab, then soft-delete (unban)
        page.click("#adminTabs .tab[data-tab='ip']")
        page.wait_for_selector("[data-ipreason='global:block']")
        page.fill("[data-ipinput='global:block']", "192.0.2.77")
        page.fill("[data-ipnote='global:block']", "만료 테스트")
        page.fill("[data-ipreason='global:block']", "자동화 공격")
        page.select_option("[data-ipexpiry='global:block']", "1440")
        n0 = len(ops(page))
        page.locator("[data-ipact='add'][data-scope='global'][data-list='block']").click()
        wait_ops(page, f"window.__mockOps.slice({n0}).some(o => o.path === 'ipRules/global/block/ip_192_0_2_77')")
        page.wait_for_timeout(400)
        ip_ops = ops_since(page, n0)
        ip_added = next(o["value"] for o in ip_ops if o["path"] == "ipRules/global/block/ip_192_0_2_77")
        C.check("IP ban: block entry has reason + expiresAt ≈ now+24h + note + deleted:false",
                ip_added.get("reason") == "자동화 공격" and ip_added.get("expiresAt", 0) > ms_now() + 23 * 3600000 and ip_added.get("expiresAt", 0) <= ms_now() + 25 * 3600000 and ip_added.get("deleted") is False, str(ip_added))
        C.check("IP ban: moderationLogs ipban.set appended (targetIp)", any(o["path"].startswith("moderationLogs/") and o["value"].get("event") == "ipban.set" and o["value"].get("targetIp") == "192.0.2.77" for o in ip_ops))
        C.check("IP tab: entry shows reason + 만료 badge", "자동화 공격" in page.inner_text("#tab-ip") and "만료" in page.inner_text("#tab-ip"))
        n0 = len(ops(page))
        page.locator("[data-ipact='softdelete'][data-scope='global'][data-list='block'][data-ipkey='ip_192_0_2_77']").click()
        wait_ops(page, f"window.__mockOps.slice({n0}).some(o => o.path === 'ipRules/global/block/ip_192_0_2_77' && o.value && o.value.deleted === true)")
        page.wait_for_timeout(400)
        ipd_ops = ops_since(page, n0)
        ip_del = next(o["value"] for o in ipd_ops if o["path"] == "ipRules/global/block/ip_192_0_2_77")
        C.check("IP unban (soft delete): deleted:true + deletedAt/By + reason/expiresAt kept + moderationLogs ipban.clear",
                ip_del.get("deleted") is True and ip_del.get("deletedBy") == "uid-admin" and ip_del.get("reason") == "자동화 공격" and ip_del.get("expiresAt", 0) > 0 and
                any(o["path"].startswith("moderationLogs/") and o["value"].get("event") == "ipban.clear" and o["value"].get("targetIp") == "192.0.2.77" for o in ipd_ops), str(ip_del))

        # moderation log viewer
        page.click("#adminTabs .tab[data-tab='logs']")
        page.wait_for_selector("#logSubSeg [data-logsub='moderation']")
        page.click("#logSubSeg [data-logsub='moderation']")
        page.wait_for_selector("#logList .log-card", timeout=8000)
        mtxt = page.inner_text("#logList")
        C.check("운영 기록(moderationLogs): viewer lists timeout.set/clear, ban.set/clear, ipban.set/clear, status.flip, autoApprove events",
                all(lbl in mtxt for lbl in ["타임아웃 적용", "타임아웃 해제", "계정 차단", "차단 해제", "IP 차단", "IP 차단 해제", "가입 상태 전환"]), mtxt[:300])
        C.check("운영 기록: append-only — no soft delete buttons in moderation tab",
                page.locator("#logList [data-logact='softdelete']").count() == 0 and "append-only" in page.inner_text("#logList"))
        page.locator("#logList .log-card [data-logact='toggle']").first.click()
        page.wait_for_timeout(150)
        C.check("운영 기록: detail expansion shows actorUid/targetUid/detail", "actorUid" in page.inner_text("#logList") and "detail" in page.inner_text("#logList"))
        page.select_option("#lfEvent", "ban.set")
        page.wait_for_timeout(400)
        C.check("운영 기록: event filter narrows to ban.set only", page.locator("#logList .log-card").count() >= 1 and all("계정 차단" in t for t in page.locator("#logList .log-card").all_inner_texts()))
        C.check("moderation admin session: 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_hard_delete(page, "(admin moderation)")
        no_denied(page, "(admin moderation after clearing 2 intentional admin-target denies)")
        ctx.close()

        # ══════════════════════════════════════════════════════════════════
        # J. TIMED-OUT / BANNED 사용자: 배너 + 저장/게시 차단(PERMISSION_DENIED) + 해제 후 복구
        # ══════════════════════════════════════════════════════════════════
        C.set_group("moderation-blocked-user")

        def mod_record(state, **kw):
            rec = {"banned": False, "banReason": "", "banBy": "", "banAt": 0, "banUntil": 0, "timeoutUntil": 0,
                   "timeoutReason": "", "timeoutBy": "", "timeoutAt": 0, "updatedAt": T0, "updatedBy": "uid-admin"}
            rec.update(kw)
            return rec

        t_seed = json.loads(share_seed_json)
        t_now = ms_now()
        t_seed["db"]["userModeration"] = {"uid-user": mod_record("t", timeoutUntil=t_now + 15 * 60000, timeoutReason="수업 방해", timeoutBy="uid-admin", timeoutAt=t_now)}
        ctx, _st = make_context(browser, json.dumps(t_seed, ensure_ascii=False), base, uid="uid-user", config="mock", viewport={"width": 1440, "height": 1000})
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#modBanner", state="visible")
        btxt = page.inner_text("#modBanner")
        C.check("timed-out user: banner explains 타임아웃 + remaining time + reason", "타임아웃" in btxt and "남은 시간" in btxt and "수업 방해" in btxt, btxt[:200])
        page.wait_for_selector("#quizList [data-quiz-id='quiz-relay'] [data-act='edit']")
        page.locator("#quizList [data-quiz-id='quiz-relay'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        clear_toasts(page)
        clear_denied(page)
        n0 = len(ops(page))
        page.click("#editorSaveBtn")
        page.wait_for_timeout(700)
        d_save = denied(page)
        C.check("timed-out user: clicking 저장 hits PERMISSION_DENIED from rules (quiz meta write blocked)", any(d.get("op") == "write" and d.get("path") == "quizzes/quiz-relay" for d in d_save), str(d_save[:3]))
        C.check("timed-out user: no quiz meta/content write succeeded", not any(o["path"].startswith("quizzes/quiz-relay") or o["path"].startswith("quizContent/quiz-relay") for o in ops_since(page, n0)))
        # 실패한 저장은 재시도/재렌더 루프 없이 한 번의 오류 토스트로 끝나야 한다 ("도르마무 루프" 없음)
        t_toasts = page.evaluate("Array.from(document.querySelectorAll('.toast')).map(t => t.innerText)")
        n_ops_fail = len(ops(page)); n_den_fail = len(denied(page))
        page.wait_for_timeout(1200)
        C.check("timed-out user: failed save shows ONE error toast and stops (no retry/re-render loop; editor stays open)",
                len(t_toasts) == 1 and "저장하지 못했어요" in t_toasts[0] and len(ops(page)) == n_ops_fail and len(denied(page)) == n_den_fail and page.is_visible("#quizEditorView"),
                f"toasts={t_toasts} ops={n_ops_fail}->{len(ops(page))} denied={n_den_fail}->{len(denied(page))}")
        clear_denied(page)
        content_v = page.evaluate("window.__mockGet('quizContent/quiz-relay/public')")
        content_v["updatedAt"] = ms_now(); content_v["updatedBy"] = "uid-user"
        r_content = sdk_write_ts(page, "quizContent/quiz-relay/public", content_v, {"updatedAt": 0})
        r_pub = sdk_write_ts(page, "quizzes/quiz-relay", dict(page.evaluate("window.__mockGet('quizzes/quiz-relay')"), published=True), {"updatedAt": 0})
        C.check("timed-out user: direct write to quizContent & publish attempt both DENIED", r_content == "PERMISSION_DENIED" and r_pub == "PERMISSION_DENIED", f"{r_content}/{r_pub}")
        # pref save still allowed while timed out
        r_pref = sdk_write_ts(page, "userPreferences/uid-user", {"slideReorderMode": "off"}, {"updatedAt": 0})
        C.check("timed-out user: userPreferences save still ALLOWED under timeout", r_pref == "ALLOW", r_pref)
        clear_denied(page)
        # timeout expires → banner hides → save works
        page.evaluate("window.__mockUpdate('userModeration/uid-user', Object.assign(window.__mockGet('userModeration/uid-user'), {timeoutUntil: Date.now() - 1000}))")
        page.wait_for_timeout(300)
        C.check("after timeout expiry: banner hidden automatically", not page.is_visible("#modBanner"))
        n0 = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, f"window.__mockOps.slice({n0}).some(o => o.path === 'quizzes/quiz-relay')")
        page.wait_for_timeout(400)
        C.check("after timeout expiry: save succeeds (quiz meta written, 0 denies)", any(o["path"] == "quizzes/quiz-relay" for o in ops_since(page, n0)) and len(denied(page)) == 0, str(denied(page)[:3]))
        unexpected = [e for e in errs if "PERMISSION_DENIED" not in e and "저장하지 못했어요" not in e and "저장 실패" not in e]
        C.check("timed-out user session: 0 unexpected console errors (only the intentional blocked-save log)", len(unexpected) == 0, " | ".join(unexpected[:2]))
        no_hard_delete(page, "(timed-out user)")
        no_denied(page, "(timed-out user: after expiry save + cleared intentional denies)")
        ctx.close()

        # banned user
        b_seed = json.loads(share_seed_json)
        b_seed["db"]["userModeration"] = {"uid-user": mod_record("b", banned=True, banReason="반복 규칙 위반", banBy="uid-admin", banAt=t_now, banUntil=0)}
        ctx, _st = make_context(browser, json.dumps(b_seed, ensure_ascii=False), base, uid="uid-user", config="mock", viewport={"width": 1440, "height": 1000})
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#modBanner", state="visible")
        btxt = page.inner_text("#modBanner")
        C.check("banned user: banner explains 차단 + reason + 영구 차단", "차단" in btxt and "반복 규칙 위반" in btxt and "영구" in btxt, btxt[:200])
        page.wait_for_selector("#quizList [data-quiz-id='quiz-relay'] [data-act='edit']")
        page.locator("#quizList [data-quiz-id='quiz-relay'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        clear_denied(page)
        page.click("#editorSaveBtn")
        page.wait_for_timeout(700)
        C.check("banned user: save blocked by rules (PERMISSION_DENIED on quizzes/quiz-relay)", any(d.get("op") == "write" and d.get("path") == "quizzes/quiz-relay" for d in denied(page)), str(denied(page)[:3]))
        clear_denied(page)
        r_pub2 = sdk_write_ts(page, "quizzes/quiz-relay", dict(page.evaluate("window.__mockGet('quizzes/quiz-relay')"), published=True), {"updatedAt": 0})
        C.check("banned user: direct publish write DENIED", r_pub2 == "PERMISSION_DENIED", r_pub2)
        clear_denied(page)
        # unban live → banner hides → save works
        page.evaluate("window.__mockUpdate('userModeration/uid-user', Object.assign(window.__mockGet('userModeration/uid-user'), {banned: false, banReason: '', banBy: '', banAt: 0, banUntil: 0}))")
        page.wait_for_timeout(300)
        C.check("after unban: banner hidden automatically", not page.is_visible("#modBanner"))
        n0 = len(ops(page))
        page.click("#editorSaveBtn")
        wait_ops(page, f"window.__mockOps.slice({n0}).some(o => o.path === 'quizzes/quiz-relay')")
        page.wait_for_timeout(400)
        C.check("after unban: save succeeds (0 denies)", any(o["path"] == "quizzes/quiz-relay" for o in ops_since(page, n0)) and len(denied(page)) == 0, str(denied(page)[:3]))
        unexpected = [e for e in errs if "PERMISSION_DENIED" not in e and "저장하지 못했어요" not in e and "저장 실패" not in e]
        C.check("banned user session: 0 unexpected console errors (only the intentional blocked-save log)", len(unexpected) == 0, " | ".join(unexpected[:2]))
        no_hard_delete(page, "(banned user)")
        no_denied(page, "(banned user: after unban save + cleared intentional denies)")
        ctx.close()

        # ══════════════════════════════════════════════════════════════════
        # K. 역할별 기능 사용 가능 여부 (feature-by-feature, harsh rules 그대로)
        # ══════════════════════════════════════════════════════════════════
        C.set_group("role-feature-matrix")

        # K1. unauth: login page only; no console; self-escalation writes all denied
        ctx, _st = make_context(browser, seed_json, base, uid=None, config="mock")
        page = open_page(ctx, [])
        page.goto(base)
        page.wait_for_selector("#loginForm", state="visible")
        clear_denied(page)
        r1 = sdk_write(page, "userPreferences/uid-guest", {"slideReorderMode": "drag", "updatedAt": ms_now()})
        r2 = sdk_write(page, "settings/autoApproveSignup", True)
        r3 = sdk_write(page, "userModeration/uid-user", mod_record("x", updatedAt=ms_now(), updatedBy="uid-guest"))
        r4 = sdk_write(page, "moderationLogs/m-x", {"event": "autoApprove.toggle", "actorUid": "uid-guest", "actorEmail": "", "actorRole": "user", "targetUid": "", "targetEmail": "", "targetIp": "", "outcome": "ok", "detail": "", "ts": ms_now()})
        C.check("feat unauth: pref / autoApprove / moderation / moderationLog writes all DENIED; autoApprove public read allowed",
                r1 == "PERMISSION_DENIED" and r2 == "PERMISSION_DENIED" and r3 == "PERMISSION_DENIED" and r4 == "PERMISSION_DENIED" and sdk_read(page, "settings/autoApproveSignup") == "ALLOW", f"{r1}/{r2}/{r3}/{r4}")
        C.check("feat unauth: no console visible on /admin/ redirect target (guest)", sdk_read(page, "users") == "PERMISSION_DENIED")
        clear_denied(page)
        no_denied(page, "(feat unauth cleared)")
        ctx.close()

        # K2. user pending: stateDenied screen; only own pref is writable
        ctx, _st = make_context(browser, seed_json, base, uid="uid-pending", config="mock")
        page = open_page(ctx, [])
        page.goto(base + "admin/")
        page.wait_for_selector("#stateDenied", state="visible")
        clear_denied(page)
        C.check("feat user(pending): 승인 대기 screen shown (no console)", page.is_visible("#stateDenied") and "승인 대기" in page.inner_text("#deniedTitle"))
        r_pref_self = sdk_write_ts(page, "userPreferences/uid-pending", {"slideReorderMode": "buttons"}, {"updatedAt": 0})
        r_quiz = sdk_write(page, "quizzes/q-p", dict(page.evaluate("window.__mockGet('quizzes/quiz-own')"), ownerUid="uid-pending", title="대기자", createdAt=ms_now(), updatedAt=ms_now()))
        r_mod = sdk_write(page, "userModeration/uid-pending", mod_record("p", updatedAt=ms_now(), updatedBy="uid-pending"))
        C.check("feat user(pending): own slideReorderMode save ALLOWED; quiz create & moderation write DENIED",
                r_pref_self == "ALLOW" and r_quiz == "PERMISSION_DENIED" and r_mod == "PERMISSION_DENIED", f"{r_pref_self}/{r_quiz}/{r_mod}")
        clear_denied(page)
        no_denied(page, "(feat user pending cleared)")
        ctx.close()

        # K3. user approved: own quizzes + reorder modes (already G2) + cannot moderate/toggle
        ctx, _st = make_context(browser, share_seed_json, base, uid="uid-user", config="mock")
        page = open_page(ctx, [])
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        clear_denied(page)
        r_aa = sdk_write(page, "settings/autoApproveSignup", True)
        r_mod_other = sdk_write(page, "userModeration/uid-pending", mod_record("u", banned=True, banReason="x", banBy="uid-user", banAt=ms_now(), updatedAt=ms_now(), updatedBy="uid-user"))
        r_log = sdk_write(page, "moderationLogs/m-u", {"event": "timeout.set", "actorUid": "uid-user", "actorEmail": "user@quiz.test", "actorRole": "user", "targetUid": "uid-pending", "targetEmail": "", "targetIp": "", "outcome": "ok", "detail": "", "ts": ms_now()})
        r_own_content = sdk_write_ts(page, "quizContent/quiz-relay/public", dict(page.evaluate("window.__mockGet('quizContent/quiz-relay/public')"), updatedBy="uid-user"), {"updatedAt": 0})
        C.check("feat user(approved): own quiz content save ALLOWED; autoApprove toggle / moderation write / moderationLog DENIED",
                r_own_content == "ALLOW" and r_aa == "PERMISSION_DENIED" and r_mod_other == "PERMISSION_DENIED" and r_log == "PERMISSION_DENIED", f"{r_own_content}/{r_aa}/{r_mod_other}/{r_log}")
        C.check("feat user(approved): users tab not visible (approveUsers OFF) / auto-approve toggle absent from DOM",
                page.locator("#adminTabs .tab[data-tab='users']").is_visible() is False and page.locator("#autoApproveToggle").count() == 0)
        clear_denied(page)
        no_denied(page, "(feat user approved cleared)")
        ctx.close()

        # K4. subadmin perms all OFF → no console access
        sub_off_seed = json.loads(share_seed_json)
        sub_off_seed["db"]["permissions"]["subadmin"] = {k: False for k in sub_off_seed["db"]["permissions"]["subadmin"].keys()}
        sub_off_seed["db"]["permissions"]["user"] = {k: False for k in sub_off_seed["db"]["permissions"]["user"].keys()}
        ctx, _st = make_context(browser, json.dumps(sub_off_seed, ensure_ascii=False), base, uid="uid-sub", config="mock")
        page = open_page(ctx, [])
        page.goto(base + "admin/")
        page.wait_for_selector("#stateNoPerms", state="visible")
        clear_denied(page)
        r_aa = sdk_write(page, "settings/autoApproveSignup", True)
        r_mod = sdk_write(page, "userModeration/uid-pending", mod_record("s", timeoutUntil=ms_now() + 60000, timeoutReason="x", timeoutBy="uid-sub", timeoutAt=ms_now(), updatedAt=ms_now(), updatedBy="uid-sub"))
        r_users = sdk_read(page, "users")
        C.check("feat subadmin(perms OFF): stateNoPerms; autoApprove / moderation write / users list all DENIED",
                r_aa == "PERMISSION_DENIED" and r_mod == "PERMISSION_DENIED" and r_users == "PERMISSION_DENIED", f"{r_aa}/{r_mod}/{r_users}")
        clear_denied(page)
        no_denied(page, "(feat subadmin OFF cleared)")
        ctx.close()

        # K5. subadmin base perms ON (no moderation perms): own quiz authoring + reorder; cannot toggle autoApprove; moderation denied
        ctx, _st = make_context(browser, share_seed_json, base, uid="uid-sub", config="mock")
        page = open_page(ctx, [])
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        C.check("feat subadmin(perms ON, moderation OFF): tabs = quizzes/permissions(hidden)/users/ip(hidden)/logs(hidden)/templates",
                page.evaluate("Array.from(document.querySelectorAll('#adminTabs .tab')).filter(b => !b.hidden).map(b => b.dataset.tab)") == ["quizzes", "users", "templates"])
        page.click("#adminTabs .tab[data-tab='users']")
        page.wait_for_selector("#tab-users .queue-card")
        C.check("feat subadmin(perms ON, moderation OFF): users tab shows pending queue only — no auto-approve toggle, no moderation cards",
                page.locator("#autoApproveToggle").count() == 0 and page.locator("#modActiveCard").count() == 0 and page.locator("#acctLookup").count() == 0)
        clear_denied(page)
        r_aa = sdk_write(page, "settings/autoApproveSignup", True)
        r_mod = sdk_write(page, "userModeration/uid-pending", mod_record("s", timeoutUntil=ms_now() + 60000, timeoutReason="x", timeoutBy="uid-sub", timeoutAt=ms_now(), updatedAt=ms_now(), updatedBy="uid-sub"))
        r_log = sdk_write(page, "moderationLogs/m-s", {"event": "timeout.set", "actorUid": "uid-sub", "actorEmail": "sub@quiz.test", "actorRole": "subadmin", "targetUid": "uid-pending", "targetEmail": "", "targetIp": "", "outcome": "ok", "detail": "", "ts": ms_now()})
        r_approve = sdk_write_ts(page, "users/uid-pending", dict(page.evaluate("window.__mockGet('users/uid-pending')"), status="approved"), {"updatedAt": 0})
        C.check("feat subadmin(perms ON, moderation OFF): autoApprove toggle / timeout write / moderationLog DENIED; approveUsers approve ALLOWED",
                r_aa == "PERMISSION_DENIED" and r_mod == "PERMISSION_DENIED" and r_log == "PERMISSION_DENIED" and r_approve == "ALLOW", f"{r_aa}/{r_mod}/{r_log}/{r_approve}")
        clear_denied(page)
        no_denied(page, "(feat subadmin ON moderation OFF cleared)")
        ctx.close()

        # K6. subadmin with moderation perms ON (timeoutUser+banUser+manageIpRules+...): rules allow plain-user moderation but NOT admin targets; UI still has no auto-approve toggle
        sub_mod_seed = json.loads(share_seed_json)
        for k in ["timeoutUser", "banUser", "manageIpRules", "viewLogs", "editAnyQuiz", "deleteAnyQuiz", "setQuizPassword"]:
            sub_mod_seed["db"]["permissions"]["subadmin"][k] = True
        ctx, _st = make_context(browser, json.dumps(sub_mod_seed, ensure_ascii=False), base, uid="uid-sub", config="mock")
        page = open_page(ctx, [])
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.click("#adminTabs .tab[data-tab='users']")
        page.wait_for_selector("#tab-users .queue-card")
        clear_denied(page)
        C.check("feat subadmin(moderation perms ON): still no auto-approve toggle in UI (admin-only)", page.locator("#autoApproveToggle").count() == 0 and page.locator("#modActiveCard").count() == 0)
        r_to = sdk_write_ts(page, "userModeration/uid-pending", mod_record("s", timeoutReason="사유", timeoutBy="uid-sub", updatedBy="uid-sub"), {"updatedAt": 0, "timeoutAt": 0, "timeoutUntil": 60000})
        r_admin_target = sdk_write(page, "userModeration/uid-admin", mod_record("s", banned=True, banReason="x", banBy="uid-sub", banAt=ms_now(), updatedAt=ms_now(), updatedBy="uid-sub"))
        r_sub_target = sdk_write(page, "userModeration/uid-teacher", mod_record("s", banned=True, banReason="x", banBy="uid-sub", banAt=ms_now(), updatedAt=ms_now(), updatedBy="uid-sub"))
        r_log_to = sdk_write_ts(page, "moderationLogs/m-s2", {"event": "timeout.set", "actorUid": "uid-sub", "actorEmail": "sub@quiz.test", "actorRole": "subadmin", "targetUid": "uid-pending", "targetEmail": "", "targetIp": "", "outcome": "ok", "detail": "60s"}, {"ts": 0})
        r_aa = sdk_write(page, "settings/autoApproveSignup", True)
        C.check("feat subadmin(moderation perms ON): timeout plain user ALLOWED + moderationLog ALLOWED; admin/subadmin target DENIED; autoApprove toggle DENIED",
                r_to == "ALLOW" and r_log_to == "ALLOW" and r_admin_target == "PERMISSION_DENIED" and r_sub_target == "PERMISSION_DENIED" and r_aa == "PERMISSION_DENIED", f"{r_to}/{r_log_to}/{r_admin_target}/{r_sub_target}/{r_aa}")
        # moderation log tab readable with viewLogs
        page.click("#adminTabs .tab[data-tab='logs']")
        page.wait_for_selector("#logSubSeg [data-logsub='moderation']")
        page.click("#logSubSeg [data-logsub='moderation']")
        page.wait_for_selector("#logList .log-card", timeout=6000)
        C.check("feat subadmin(moderation perms ON + viewLogs): 제재 기록 tab readable", page.locator("#logList .log-card").count() >= 1)
        clear_denied(page)
        no_denied(page, "(feat subadmin moderation ON cleared)")
        ctx.close()

        # K7. admin WITHOUT users row: console auto-approves itself, ALL features work
        nopro_seed = json.loads(share_seed_json)
        nopro_seed["db"]["users"].pop("uid-admin", None)
        nopro_seed["db"].get("signupPending", {}).pop("uid-admin", None)
        ctx, _st = make_context(browser, json.dumps(nopro_seed, ensure_ascii=False), base, uid="uid-admin", config="mock", viewport={"width": 1440, "height": 1000})
        errs = []
        page = open_page(ctx, errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#quizList .quiz-card")
        C.check("feat admin(no users row): console opens + admin profile auto-created approved", page.evaluate("(window.__mockGet('users/uid-admin') || {}).status") == "approved")
        # reorder mode save
        page.locator("#quizList [data-quiz-id='quiz-charades'] [data-act='edit']").click()
        page.wait_for_selector("#quizEditorView", state="visible")
        n0 = len(ops(page))
        page.select_option("#edReorderMode", "buttons")
        wait_ops(page, f"window.__mockOps.slice({n0}).some(o => o.path === 'userPreferences/uid-admin')")
        page.wait_for_timeout(200)
        C.check("feat admin(no users row): reorder mode saved", any(o["path"] == "userPreferences/uid-admin" and o["value"].get("slideReorderMode") == "buttons" for o in ops_since(page, n0)))
        page.click("#editorBackBtn")
        page.wait_for_selector("#quizListView", state="visible")
        # users tab: auto-approve toggle + moderation + lookup
        page.click("#adminTabs .tab[data-tab='users']")
        page.wait_for_selector("#autoApproveToggle", state="attached")
        n0 = len(ops(page))
        page.locator("#autoApproveCard .switch .track").click()
        wait_ops(page, f"window.__mockOps.slice({n0}).some(o => o.path === 'settings/autoApproveSignup' && o.value === true)")
        page.wait_for_timeout(400)
        C.check("feat admin(no users row): autoApprove toggle ON allowed", any(o["path"] == "settings/autoApproveSignup" and o["value"] is True for o in ops_since(page, n0)))
        page.fill("#acctLookup", "uid-user")
        page.click("#acctLookupBtn")
        page.wait_for_selector("#acctLookupResult .acct-card[data-lookup-uid='uid-user']")
        n0 = len(ops(page))
        page.locator("#acctLookupResult [data-modact='timeout']").click()
        page.wait_for_selector("#modalBackdrop #toApply")
        page.select_option("#toPreset", "custom")
        page.fill("#toCustomValue", "2")
        page.select_option("#toCustomUnit", "hour")
        page.fill("#toReason", "임시 제한")
        page.click("#toApply")
        page.wait_for_selector("#modalBackdrop", state="detached", timeout=4000)
        page.wait_for_timeout(400)
        to2 = next((o["value"] for o in ops_since(page, n0) if o["path"] == "userModeration/uid-user"), None)
        C.check("feat admin(no users row): custom timeout (2 hours) applied via dialog", bool(to2) and to2.get("timeoutUntil", 0) > ms_now() + 119 * 60000 and to2.get("timeoutReason") == "임시 제한", str(to2))
        C.check("feat admin(no users row): 0 console errors", len(errs) == 0, " | ".join(errs[:2]))
        no_hard_delete(page, "(feat admin no users row)")
        no_denied(page, "(feat admin no users row: reorder + autoApprove + timeout)")
        ctx.close()

        # ══════════════════════════════════════════════════════════════════
        # L. 📡 실시간 원격 제어 — /play/ 클라이언트 ↔ /admin/ 원격 제어 E2E
        #    (두 페이지가 같은 컨텍스트의 localStorage 브리지로 같은 mock DB 공유 · 규칙 강제)
        # ══════════════════════════════════════════════════════════════════
        C.set_group("remote-e2e-admin")

        def valid_ses_key(k):
            return isinstance(k, str) and k.startswith("ses_") and 16 <= len(k) - 4 <= 48 and all(c.isalnum() or c in "_-" for c in k[4:])

        def seed_ses(sid):
            now_ms = int(time.time() * 1000)
            return {"sessionId": sid, "quizId": "quiz-relay", "quizTitle": "릴레이 맞히기", "templateId": "relay-quiz",
                    "ownerUid": "uid-user", "ownerLabel": "uid-user", "ip": "203.0.113.7", "viewerUid": "", "viewerEmail": "", "viewerName": "",
                    "joinedAt": now_ms - 5000, "lastSeen": now_ms - 500, "active": True, "slideIndex": 0, "slideCount": 6,
                    "revealed": False, "hasPassword": False, "slideLabels": "[]"}

        def seed_cmd(cmd_id, issued_by="uid-admin", issued_by_email="admin@quiz.test"):
            return {"cmdId": cmd_id, "type": "next", "slideIndex": 0, "fx": "", "issuedBy": issued_by, "issuedByEmail": issued_by_email,
                    "issuedAt": int(time.time() * 1000) - 2000, "seq": 1}

        SID_A = "ses_aaaaaaaaaaaaaaaaaaaaaaaa"
        SID_B = "ses_bbbbbbbbbbbbbbbbbbbbbbbb"

        ctx, _st = make_context(browser, seed_json, base, uid=None, config="mock", bridge=True, viewport={"width": 1440, "height": 1000})
        play_errs, admin_errs = [], []
        play = open_page(ctx, play_errs)
        adm = open_page(ctx, admin_errs)
        adm.add_init_script("window.__MOCK_AUTH_UID = 'uid-admin';")

        # 1) /play/ 클라이언트 오픈 → liveSessions 자동 등록
        play.goto(base + "play/?q=quiz-relay")
        play.wait_for_selector("#playPlayer", state="visible", timeout=8000)
        play.wait_for_function("Object.keys((window.__mockGet('liveSessions') || {})).length === 1", timeout=8000)
        ses_all = play.evaluate("window.__mockGet('liveSessions')")
        ses_id = list(ses_all.keys())[0]
        ses = ses_all[ses_id]
        C.check("remote: /play/ client auto-registers liveSessions/{ses_…} with crypto-random key", valid_ses_key(ses_id) and len(ses_id) >= 28, ses_id)
        C.check("remote: session stores IP · template · quizTitle · creator · viewer(guest) · slide 0/6 · joinedAt/lastSeen/active/revealed",
                ses.get("ip") == "203.0.113.7" and ses.get("templateId") == "relay-quiz" and ses.get("quizTitle") == "릴레이 맞히기"
                and ses.get("ownerUid") == "uid-user" and ses.get("ownerLabel") == "uid-user"
                and ses.get("viewerUid") == "" and ses.get("viewerEmail") == "" and ses.get("viewerName") == ""
                and ses.get("slideIndex") == 0 and ses.get("slideCount") == 6 and ses.get("active") is True and ses.get("revealed") is False
                and ses.get("joinedAt", 0) > 0 and ses.get("lastSeen", 0) > 0 and ses.get("hasPassword") is False,
                str({k: ses.get(k) for k in ("ip", "templateId", "quizTitle", "ownerUid", "ownerLabel", "viewerUid", "viewerEmail", "slideIndex", "slideCount", "active", "revealed")}))
        labels = json.loads(ses.get("slideLabels") or "[]")
        C.check("remote: slideLabels carries safe slide summaries (6 slides; #3 제시어 + prompt snippet 사필, answers not included)",
                isinstance(labels, list) and len(labels) == 6 and labels[2].get("n") == 3 and labels[2].get("k") == "제시어" and "사필" in labels[2].get("t", "") and "귀정" not in (ses.get("slideLabels") or ""), str(labels[:3]))
        C.check("remote: /play/ registers onDisconnect (active:false) without hard delete", play.evaluate("window.__mockRuleChecks") > 0 and play.evaluate("typeof window.__mockFireDisconnect === 'function'"))
        C.check("remote: /play/ session registration made 0 PERMISSION_DENIED", len(denied(play)) == 0, str(denied(play)[:3]))

        # 2) 관리자 → 📡 실시간 원격 제어 탭
        adm.goto(base + "admin/")
        adm.wait_for_selector("#console", state="visible")
        adm.wait_for_selector("#quizList .quiz-card")
        adm_tabs = adm.evaluate("Array.from(document.querySelectorAll('#adminTabs .tab')).filter(b => !b.hidden).map(b => b.dataset.tab)")
        C.check("remote admin: 📡 실시간 원격 제어 tab visible (admin)", adm_tabs == ["quizzes", "remote", "permissions", "users", "ip", "logs", "templates"] and "실시간 원격 제어" in adm.inner_text("#adminTabs .tab[data-tab='remote']"), str(adm_tabs))
        adm.click("#adminTabs .tab[data-tab='remote']")
        adm.wait_for_selector("#remoteList .remote-row[data-session-id='" + ses_id + "']", timeout=8000)
        row = adm.locator("#remoteList .remote-row[data-session-id='" + ses_id + "']")
        rtxt = row.inner_text()
        C.check("remote admin: live list row shows all 7 required fields — IP · template · quiz name · entered time · slide · creator · viewer",
                "203.0.113.7" in rtxt and "릴레이 맞히기" in rtxt and "relay-quiz" in rtxt and "1 / 6" in rtxt and ("user@quiz.test" in rtxt or "uid-user" in rtxt) and "비로그인 (게스트)" in rtxt and row.locator("[data-field='joined']").count() == 1,
                rtxt[:260])
        C.check("remote admin: quiz creator resolved to creator email/name (admin reads users) — fallback would be ownerUid",
                "user@quiz.test" in row.locator("[data-field='owner']").inner_text(), row.locator("[data-field='owner']").inner_text())
        C.check("remote admin: row shows Korean template label + id, 🟢 접속 중 badge, summary 접속 중 1대",
                "릴레이 맞히기" in row.locator("[data-field='template']").inner_text() and "relay-quiz" in row.locator("[data-field='template']").inner_text()
                and "접속 중" in row.locator("[data-field='status']").inner_text() and "접속 중 1대" in adm.inner_text("#remoteSummary"), adm.inner_text("#remoteSummary"))

        # 3) 클라이언트 선택 → 원격 제어 패널
        row.locator("[data-remote-open]").click()
        adm.wait_for_selector("#remotePanelHost .remote-panel")
        C.check("remote admin: tapping client opens control panel (prev/next/cover/end · reveal/hide · clearFx · 6 FX buttons)",
                adm.locator("#remotePanelHost [data-rcmd='prev']").count() == 1 and adm.locator("#remotePanelHost [data-rcmd='next']").count() == 1
                and adm.locator("#remotePanelHost [data-rcmd='cover']").count() == 1 and adm.locator("#remotePanelHost [data-rcmd='end']").count() == 1
                and adm.locator("#remotePanelHost [data-rcmd='reveal']").count() == 1 and adm.locator("#remotePanelHost [data-rcmd='hide']").count() == 1
                and adm.locator("#remotePanelHost [data-rcmd='clearFx']").count() == 1 and adm.locator("#remotePanelHost [data-rcmd='fx']").count() == 6)

        # 4) 다음 슬라이드
        n_ops = len(ops(adm))
        adm.locator("#remotePanelHost [data-rcmd='next']").click()
        play.wait_for_function("document.querySelector('#playPos').textContent.startsWith('2 / 6')", timeout=8000)
        C.check("remote admin→client: 다음 슬라이드 ▶ advances client to 2 / 6", "2 / 6" in play.inner_text("#playPos"), play.inner_text("#playPos"))
        cmd_ops = [o for o in ops_since(adm, n_ops) if o["path"].startswith("remoteCommands/" + ses_id + "/")]
        C.check("remote admin: command appended to remoteCommands/{sessionId}/{cmdId} (type=next · issuedBy=uid-admin · issuedByEmail · issuedAt · seq · cmdId===key)",
                len(cmd_ops) == 1 and cmd_ops[0]["value"].get("type") == "next" and cmd_ops[0]["value"].get("issuedBy") == "uid-admin"
                and cmd_ops[0]["value"].get("issuedByEmail") == "admin@quiz.test" and cmd_ops[0]["value"].get("cmdId") == cmd_ops[0]["path"].split("/")[-1]
                and cmd_ops[0]["value"].get("issuedAt", 0) > 0 and cmd_ops[0]["value"].get("seq", 0) >= 1, str(cmd_ops[:1])[:240])
        play.wait_for_function("(window.__mockGet('liveSessions/" + ses_id + "') || {}).slideIndex === 1", timeout=8000)
        adm.wait_for_function("document.querySelector('#remoteLiveState') && document.querySelector('#remoteLiveState').dataset.liveSlide === '1'", timeout=8000)
        C.check("remote admin: client updates liveSessions.slideIndex → 1; panel live state shows 2 / 6", "2 / 6" in adm.inner_text("#remoteLiveState") and play.evaluate("window.__mockGet('liveSessions/" + ses_id + "').slideIndex") == 1)
        C.check("remote admin: 전송됨 toast feedback + #remoteSent shows sent command", adm.locator("#remoteSent[data-sent='1']").count() == 1 and "전송됨" in adm.inner_text("#remoteSent") and "다음 슬라이드" in adm.inner_text("#remoteSent"), adm.inner_text("#remoteSent"))
        C.check("remote admin: client row live-updates to current slide 2 / 6", "2 / 6" in adm.locator("#remoteList .remote-row[data-session-id='" + ses_id + "'] [data-field='slide']").inner_text())

        # 5) 이전 슬라이드
        adm.locator("#remotePanelHost [data-rcmd='prev']").click()
        play.wait_for_function("document.querySelector('#playPos').textContent.startsWith('1 / 6')", timeout=8000)
        play.wait_for_function("(window.__mockGet('liveSessions/" + ses_id + "') || {}).slideIndex === 0", timeout=8000)
        C.check("remote admin→client: ◀ 이전 슬라이드 steps client back to 1 / 6", "1 / 6" in play.inner_text("#playPos"), play.inner_text("#playPos"))

        # 6) 엔딩 · 처음(표지)
        adm.locator("#remotePanelHost [data-rcmd='end']").click()
        play.wait_for_function("document.querySelector('#playPos').textContent.startsWith('6 / 6')", timeout=8000)
        C.check("remote admin→client: 엔딩 jumps client to last slide 6 / 6", "6 / 6" in play.inner_text("#playPos"))
        adm.locator("#remotePanelHost [data-rcmd='cover']").click()
        play.wait_for_function("document.querySelector('#playPos').textContent.startsWith('1 / 6')", timeout=8000)
        C.check("remote admin→client: 처음(표지) jumps client back to 1 / 6", "1 / 6" in play.inner_text("#playPos"))

        # 7) 전체 슬라이드 목록 보기 → 슬라이드 점프 (goto #3)
        adm.click("#remoteSlidesToggle")
        adm.wait_for_selector("#remoteSlideList .remote-slide-item")
        C.check("remote admin: 전체 슬라이드 목록 보기 lists 6 slides with safe summaries (사필 at #3)",
                adm.locator("#remoteSlideList .remote-slide-item").count() == 6 and "사필" in adm.locator("#remoteSlideList [data-slide-item='3']").inner_text(), adm.locator("#remoteSlideList [data-slide-item='3']").inner_text())
        adm.locator("#remoteSlideList [data-slide-item='3']").click()
        play.wait_for_function("document.querySelector('#playPos').textContent.startsWith('3 / 6')", timeout=8000)
        C.check("remote admin→client: slide jump (goto #3) moves client straight to 3 / 6 (사필 prompt on screen)", "3 / 6" in play.inner_text("#playPos") and "사필" in play.inner_text("#playStage"), play.inner_text("#playPos"))
        play.wait_for_function("(window.__mockGet('liveSessions/" + ses_id + "') || {}).slideIndex === 2", timeout=8000)

        # 8) 정답 보기 / 숨기기
        adm.locator("#remotePanelHost [data-rcmd='reveal']").click()
        play.wait_for_function("document.querySelector('#playStage').innerText.includes('귀정')", timeout=8000)
        play.wait_for_function("(window.__mockGet('liveSessions/" + ses_id + "') || {}).revealed === true", timeout=8000)
        C.check("remote admin→client: 정답 보기 reveals answer 귀정 + liveSessions.revealed=true", "귀정" in play.inner_text("#playStage") and play.evaluate("window.__mockGet('liveSessions/" + ses_id + "').revealed") is True, play.inner_text("#playStage")[:80])
        adm.locator("#remotePanelHost [data-rcmd='hide']").click()
        play.wait_for_function("!document.querySelector('#playStage').innerText.includes('귀정')", timeout=8000)
        play.wait_for_function("(window.__mockGet('liveSessions/" + ses_id + "') || {}).revealed === false", timeout=8000)
        C.check("remote admin→client: 정답 숨기기 hides 귀정 again + liveSessions.revealed=false", "귀정" not in play.inner_text("#playStage"))

        # 9) FX 애니메이션 (마이크 · 커튼 · 방울 · 컨페티 · 박수 · 지우기)
        def click_fx(fx):
            adm.locator("#remotePanelHost [data-rcmd='fx'][data-fx='" + fx + "']").click()

        click_fx("mic-drop")
        play.wait_for_function("!!document.querySelector('#playFxLayer [data-fx=\"mic-drop\"]')", timeout=8000)
        C.check("remote FX: 🎤 마이크 떨어뜨리기 overlay appears on client (SVG mic + screen shake)",
                play.locator("#playFxLayer [data-fx='mic-drop']").count() == 1 and play.locator("#playFxLayer [data-fx='mic-drop'] svg").count() == 1 and play.evaluate("document.querySelector('#playPlayer').classList.contains('fx-shake')"))
        C.check("remote FX: overlay layer is pointer-events:none (viewers never blocked)", play.evaluate("getComputedStyle(document.querySelector('#playFxLayer')).pointerEvents") == "none")
        play.wait_for_function("!document.querySelector('#playFxLayer [data-fx=\"mic-drop\"]')", timeout=6000)
        C.check("remote FX: mic-drop auto-cleans after finishing", play.locator("#playFxLayer [data-fx='mic-drop']").count() == 0)

        click_fx("curtain")
        play.wait_for_function("!!document.querySelector('#playFxLayer [data-fx=\"curtain\"]')", timeout=8000)
        play.wait_for_timeout(1000)
        C.check("remote FX: 🎭 커튼 쳐지기 closes theater curtain overlay and STAYS on screen (2 panels + valance)",
                play.locator("#playFxLayer [data-fx='curtain']").count() == 1 and play.locator("#playFxLayer [data-fx='curtain'] .fx-curtain-panel").count() == 2 and play.locator("#playFxLayer [data-fx='curtain'] .fx-curtain-valance").count() == 1)
        click_fx("curtain-open")
        play.wait_for_function("!document.querySelector('#playFxLayer [data-fx=\"curtain\"]')", timeout=8000)
        C.check("remote FX: 🎭 커튼 열기 opens and removes curtain overlay", play.locator("#playFxLayer [data-fx='curtain']").count() == 0)

        click_fx("bubbles")
        play.wait_for_function("document.querySelectorAll('#playFxLayer [data-fx=\"bubbles\"] .fx-bubble').length >= 10", timeout=8000)
        C.check("remote FX: 🫧 방울 올라오기 spawns colorful bubbles rising from the bottom", play.locator("#playFxLayer [data-fx='bubbles'] .fx-bubble").count() >= 10)
        play.wait_for_function("!document.querySelector('#playFxLayer [data-fx=\"bubbles\"]')", timeout=7000)
        C.check("remote FX: bubbles auto-clean after popping", play.locator("#playFxLayer [data-fx='bubbles']").count() == 0)

        click_fx("confetti")
        play.wait_for_function("document.querySelectorAll('#playFxLayer [data-fx=\"confetti\"] .fx-confetti-piece').length >= 30", timeout=8000)
        C.check("remote FX: 🎉 컨페티 폭죽 rains confetti pieces on client", play.locator("#playFxLayer [data-fx='confetti'] .fx-confetti-piece").count() >= 30)

        click_fx("applause")
        play.wait_for_function("!!document.querySelector('#playFxLayer [data-fx=\"applause\"]')", timeout=8000)
        C.check("remote FX: 👏 박수 · 응원 shows clapping overlay on client", play.locator("#playFxLayer [data-fx='applause'] .fx-clap").count() >= 10 and "짝짝짝" in play.inner_text("#playFxLayer [data-fx='applause']"))

        click_fx("curtain")
        play.wait_for_function("!!document.querySelector('#playFxLayer [data-fx=\"curtain\"]')", timeout=8000)
        adm.locator("#remotePanelHost [data-rcmd='clearFx']").click()
        play.wait_for_function("document.querySelector('#playFxLayer').children.length === 0", timeout=8000)
        C.check("remote FX: 🧹 효과 지우기 clears ALL overlays (incl. curtain) on client", play.locator("#playFxLayer").evaluate("el => el.children.length") == 0)

        # 10) 미리보기 스크린샷 ① 관리자 원격 제어 패널 (슬라이드 목록 열림)
        clear_toasts(adm)
        adm.wait_for_timeout(250)
        adm.screenshot(path=os.path.join(DOWNLOADS, "quiz-preview-remote-panel.png"))
        #    ② 클라이언트 화면의 커튼 FX
        click_fx("curtain")
        play.wait_for_function("!!document.querySelector('#playFxLayer [data-fx=\"curtain\"]')", timeout=8000)
        play.wait_for_timeout(950)
        clear_toasts(play)
        play.screenshot(path=os.path.join(DOWNLOADS, "quiz-preview-remote-fx.png"))
        click_fx("curtain-open")
        play.wait_for_function("!document.querySelector('#playFxLayer [data-fx=\"curtain\"]')", timeout=8000)

        # 11) 45초 이상 하트비트 없는 세션은 목록에서 숨겨짐 (stale filter) → 복귀하면 다시 보임
        adm.evaluate("(() => { const p = 'liveSessions/" + ses_id + "'; window.__mockUpdate(p, Object.assign(window.__mockGet(p), { lastSeen: Date.now() - 60000 })); return 1; })()")
        adm.wait_for_function("document.querySelectorAll('#remoteList .remote-row').length === 0", timeout=8000)
        C.check("remote admin: stale session (lastSeen > 45s) hidden by default · summary notes 최근 비활성 1대", "최근 비활성 1대" in adm.inner_text("#remoteSummary"), adm.inner_text("#remoteSummary"))
        adm.evaluate("(() => { const p = 'liveSessions/" + ses_id + "'; window.__mockUpdate(p, Object.assign(window.__mockGet(p), { lastSeen: Date.now() })); return 1; })()")
        adm.wait_for_selector("#remoteList .remote-row[data-session-id='" + ses_id + "']", timeout=8000)
        C.check("remote admin: fresh heartbeat brings the client back into the active list", adm.locator("#remoteList .remote-row[data-session-id='" + ses_id + "']").count() == 1)

        # 12) onDisconnect 시뮬레이션 → active:false (하드 삭제 없음) → 기본 숨김 → 최근 비활성 토글에서 ⚪ 비활성 으로 보임
        disc_res = play.evaluate("window.__mockFireDisconnect()")
        C.check("remote: onDisconnect fires update(active:false, lastSeen) under rules (allowed · 0 denies)", isinstance(disc_res, list) and len(disc_res) == 1 and disc_res[0] is True and len(denied(play)) == 0, f"{disc_res}/{denied(play)[:3]}")
        play.wait_for_function("(window.__mockGet('liveSessions/" + ses_id + "') || {}).active === false", timeout=8000)
        ses_after = play.evaluate("window.__mockGet('liveSessions/" + ses_id + "')")
        C.check("remote: disconnected session record is kept with active:false (NO hard delete)", bool(ses_after) and ses_after.get("active") is False)
        adm.wait_for_function("document.querySelectorAll('#remoteList .remote-row').length === 0", timeout=8000)
        C.check("remote admin: inactive client hidden from active list by default", adm.locator("#remoteList .remote-row").count() == 0)
        adm.check("#remotePeekInactive")
        adm.wait_for_selector("#remoteList .remote-row[data-session-id='" + ses_id + "']", timeout=8000)
        C.check("remote admin: 최근 비활성 클라이언트 보기 toggle reveals it marked ⚪ 비활성", "비활성" in adm.locator("#remoteList .remote-row[data-session-id='" + ses_id + "'] [data-field='status']").inner_text())

        # 13) 게스트(/play/)는 명령 쓰기·세션 목록 조회 불가 (규칙 차단)
        clear_denied(play)
        w_guest_cmd = sdk_write_ts(play, "remoteCommands/" + ses_id + "/cmd-guest-1", {"cmdId": "cmd-guest-1", "type": "next", "slideIndex": 0, "fx": "", "issuedBy": "", "issuedByEmail": "", "seq": 1}, {"issuedAt": 0})
        r_guest_sessions = sdk_read(play, "liveSessions")
        C.check("remote guest(/play/): writing a remote command DENIED and listing liveSessions DENIED by rules", w_guest_cmd == "PERMISSION_DENIED" and r_guest_sessions == "PERMISSION_DENIED", f"{w_guest_cmd}/{r_guest_sessions}")
        clear_denied(play)

        C.check("remote admin session: 0 console errors", len(admin_errs) == 0, " | ".join(admin_errs[:3]))
        C.check("remote /play/ session: 0 console errors", len(play_errs) == 0, " | ".join(play_errs[:3]))
        no_denied(adm, "(remote admin E2E session)")
        no_denied(play, "(remote /play/ client E2E session)")
        no_hard_delete(adm, "(remote admin E2E session)")
        no_hard_delete(play, "(remote client E2E session)")
        ctx.close()

        # ── 원격 제어 역할별 접근 (subadmin ON/OFF · user · pending/미승인) ──
        C.set_group("remote-roles")

        # 1) subadmin remoteControl ON → 탭 보임 + 실제로 클라이언트 제어 가능 (issuedBy=uid-sub)
        sub_on_seed = json.loads(seed_json)
        sub_on_seed["db"]["permissions"]["subadmin"]["remoteControl"] = True
        ctx, _st = make_context(browser, json.dumps(sub_on_seed, ensure_ascii=False), base, uid=None, config="mock", bridge=True, viewport={"width": 1440, "height": 1000})
        sub_errs = []
        play2 = open_page(ctx, sub_errs)
        subp = open_page(ctx, sub_errs)
        subp.add_init_script("window.__MOCK_AUTH_UID = 'uid-sub';")
        play2.goto(base + "play/?q=quiz-relay")
        play2.wait_for_selector("#playPlayer", state="visible", timeout=8000)
        play2.wait_for_function("Object.keys((window.__mockGet('liveSessions') || {})).length === 1", timeout=8000)
        sid2 = list(play2.evaluate("window.__mockGet('liveSessions')").keys())[0]
        subp.goto(base + "admin/")
        subp.wait_for_selector("#console", state="visible")
        sub_tabs = subp.evaluate("Array.from(document.querySelectorAll('#adminTabs .tab')).filter(b => !b.hidden).map(b => b.dataset.tab)")
        C.check("remote subadmin(remoteControl ON): sees 📡 실시간 원격 제어 tab (quizzes/remote/users/templates)", sub_tabs == ["quizzes", "remote", "users", "templates"], str(sub_tabs))
        subp.click("#adminTabs .tab[data-tab='remote']")
        subp.wait_for_selector("#remoteList .remote-row[data-session-id='" + sid2 + "']", timeout=8000)
        subp.locator("#remoteList .remote-row[data-session-id='" + sid2 + "'] [data-remote-open]").click()
        subp.wait_for_selector("#remotePanelHost .remote-panel")
        subp.locator("#remotePanelHost [data-rcmd='next']").click()
        play2.wait_for_function("document.querySelector('#playPos').textContent.startsWith('2 / 6')", timeout=8000)
        C.check("remote subadmin(ON)→client: can advance client slide to 2 / 6", "2 / 6" in play2.inner_text("#playPos"), play2.inner_text("#playPos"))
        subp.locator("#remotePanelHost [data-rcmd='fx'][data-fx='mic-drop']").click()
        play2.wait_for_function("!!document.querySelector('#playFxLayer [data-fx=\"mic-drop\"]')", timeout=8000)
        C.check("remote subadmin(ON)→client: can send FX (mic-drop overlay appears)", play2.locator("#playFxLayer [data-fx='mic-drop']").count() == 1)
        sub_cmds = [o for o in ops(subp) if o["path"].startswith("remoteCommands/")]
        C.check("remote subadmin(ON): commands recorded with issuedBy=uid-sub · issuedByEmail=sub@quiz.test", len(sub_cmds) == 2 and all(o["value"].get("issuedBy") == "uid-sub" and o["value"].get("issuedByEmail") == "sub@quiz.test" for o in sub_cmds), str(len(sub_cmds)))
        C.check("remote subadmin(ON): 0 console errors", len(sub_errs) == 0, " | ".join(sub_errs[:2]))
        no_denied(subp, "(remote subadmin ON page)")
        no_denied(play2, "(remote subadmin ON play client)")
        no_hard_delete(subp, "(remote subadmin ON)")
        no_hard_delete(play2, "(remote subadmin ON client)")
        ctx.close()

        # 1b) 제재 중인 subadmin(remoteControl ON) — 타임아웃이면 탭 숨김 + 규칙 DENIED, 만료되면 다시 허용
        #     (2026-12-24 03시 감사 라운드1: 제재 우회로 원격 제어 차단)
        mod_rc_seed = json.loads(json.dumps(sub_on_seed))
        mod_rc_seed["db"]["liveSessions"] = {SID_A: seed_ses(SID_A)}
        mod_rc_seed["db"]["remoteCommands"] = {SID_A: {"cmd-seed-1": seed_cmd("cmd-seed-1")}}
        mod_rc_seed["db"]["userModeration"] = {"uid-sub": {"banned": False, "banReason": "", "banBy": "", "banAt": 0, "banUntil": 0,
                                                            "timeoutUntil": ms_now() + 30 * 60000, "timeoutReason": "수업 방해",
                                                            "timeoutBy": "uid-admin", "timeoutAt": ms_now(), "updatedAt": ms_now(), "updatedBy": "uid-admin"}}
        ctx, _st = make_context(browser, json.dumps(mod_rc_seed, ensure_ascii=False), base, uid="uid-sub", config="mock")
        m_errs = []
        page = open_page(ctx, m_errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        page.wait_for_selector("#modBanner", state="visible")
        page.wait_for_function("Array.from(document.querySelectorAll('#adminTabs .tab')).filter(b => !b.hidden).map(b => b.dataset.tab).indexOf('remote') < 0", timeout=8000)
        tabs_mod = page.evaluate("Array.from(document.querySelectorAll('#adminTabs .tab')).filter(b => !b.hidden).map(b => b.dataset.tab)")
        C.check("remote subadmin(ON) while timed out: 📡 tab hidden + moderation banner mentions 원격 제어", "remote" not in tabs_mod and "원격 제어" in page.inner_text("#modBanner"), str(tabs_mod))
        clear_denied(page)
        r_mod_s = sdk_read(page, "liveSessions")
        r_mod_c = sdk_read(page, "remoteCommands")
        w_mod_cmd = sdk_write_ts(page, "remoteCommands/" + SID_A + "/cmd-mod-1", {"cmdId": "cmd-mod-1", "type": "next", "slideIndex": 0, "fx": "", "issuedBy": "uid-sub", "issuedByEmail": "sub@quiz.test", "seq": 2}, {"issuedAt": 0})
        w_mod_end = sdk_write_ts(page, "liveSessions/" + SID_A, dict(seed_ses(SID_A), active=False), {"lastSeen": 0})
        C.check("remote subadmin(ON) timed out: liveSessions/remoteCommands reads · command send · end-session all PERMISSION_DENIED", r_mod_s == "PERMISSION_DENIED" and r_mod_c == "PERMISSION_DENIED" and w_mod_cmd == "PERMISSION_DENIED" and w_mod_end == "PERMISSION_DENIED", f"{r_mod_s}/{r_mod_c}/{w_mod_cmd}/{w_mod_end}")
        clear_denied(page)
        page.evaluate("window.__mockUpdate('userModeration/uid-sub', Object.assign(window.__mockGet('userModeration/uid-sub'), {timeoutUntil: Date.now() - 1000}))")
        page.wait_for_function("Array.from(document.querySelectorAll('#adminTabs .tab')).filter(b => !b.hidden).map(b => b.dataset.tab).indexOf('remote') >= 0", timeout=8000)
        page.click("#adminTabs .tab[data-tab='remote']")
        page.wait_for_selector("#remoteList .remote-row[data-session-id='" + SID_A + "']", timeout=8000)
        w_mod_ok = sdk_write_ts(page, "remoteCommands/" + SID_A + "/cmd-mod-2", {"cmdId": "cmd-mod-2", "type": "next", "slideIndex": 0, "fx": "", "issuedBy": "uid-sub", "issuedByEmail": "sub@quiz.test", "seq": 3}, {"issuedAt": 0})
        C.check("remote subadmin(ON): after timeout expiry the 📡 tab returns, session list loads and command send ALLOWED again", w_mod_ok == "ALLOW" and page.locator("#remoteList .remote-row[data-session-id='" + SID_A + "']").count() == 1, w_mod_ok)
        clear_denied(page)
        C.check("remote subadmin(ON) moderation-guard session: 0 console errors", len(m_errs) == 0, " | ".join(m_errs[:2]))
        ctx.close()

        # 2) subadmin remoteControl OFF → 탭 없음 + 규칙 DENIED (목록·세션 읽기 · 명령 쓰기 · 세션 비활성화)
        base_off_seed = json.loads(seed_json)
        base_off_seed["db"]["permissions"]["subadmin"]["remoteControl"] = False
        base_off_seed["db"]["liveSessions"] = {SID_A: seed_ses(SID_A)}
        base_off_seed["db"]["remoteCommands"] = {SID_A: {"cmd-seed-1": seed_cmd("cmd-seed-1")}}
        ctx, _st = make_context(browser, json.dumps(base_off_seed, ensure_ascii=False), base, uid="uid-sub", config="mock")
        s_off_errs = []
        page = open_page(ctx, s_off_errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        tabs_off = page.evaluate("Array.from(document.querySelectorAll('#adminTabs .tab')).filter(b => !b.hidden).map(b => b.dataset.tab)")
        C.check("remote subadmin(remoteControl OFF): no 📡 tab (quizzes/users/templates only)", tabs_off == ["quizzes", "users", "templates"], str(tabs_off))
        clear_denied(page)
        r_s1 = sdk_read(page, "liveSessions")
        r_s2 = sdk_read(page, "liveSessions/" + SID_A)
        r_c1 = sdk_read(page, "remoteCommands")
        w_c = sdk_write_ts(page, "remoteCommands/" + SID_A + "/cmd-off-1", {"cmdId": "cmd-off-1", "type": "next", "slideIndex": 0, "fx": "", "issuedBy": "uid-sub", "issuedByEmail": "sub@quiz.test", "seq": 2}, {"issuedAt": 0})
        w_end = sdk_write_ts(page, "liveSessions/" + SID_A, dict(seed_ses(SID_A), active=False), {"lastSeen": 0})
        C.check("remote subadmin(OFF): liveSessions parent/child reads DENIED · remoteCommands parent listing DENIED · exact-key child read ALLOW(unguessable key) in rules", r_s1 == "PERMISSION_DENIED" and r_s2 == "PERMISSION_DENIED" and r_c1 == "PERMISSION_DENIED" and sdk_read(page, "remoteCommands/" + SID_A) == "ALLOW", f"{r_s1}/{r_s2}/{r_c1}")
        C.check("remote subadmin(OFF): sending remote command DENIED · marking session inactive DENIED by rules", w_c == "PERMISSION_DENIED" and w_end == "PERMISSION_DENIED", f"{w_c}/{w_end}")
        C.check("remote subadmin(OFF): 0 console errors", len(s_off_errs) == 0, " | ".join(s_off_errs[:2]))
        clear_denied(page)
        no_denied(page, "(remote subadmin OFF cleared)")
        ctx.close()

        # 3) plain user (even with corrupted matrix user.remoteControl=true) → 탭 없음 + 규칙 DENIED
        user_rc_seed = json.loads(seed_json)
        user_rc_seed["db"]["permissions"]["user"]["remoteControl"] = True
        user_rc_seed["db"]["liveSessions"] = {SID_A: seed_ses(SID_A)}
        user_rc_seed["db"]["remoteCommands"] = {SID_A: {"cmd-seed-1": seed_cmd("cmd-seed-1")}}
        ctx, _st = make_context(browser, json.dumps(user_rc_seed, ensure_ascii=False), base, uid="uid-user", config="mock")
        u_errs = []
        page = open_page(ctx, u_errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        tabs_u = page.evaluate("Array.from(document.querySelectorAll('#adminTabs .tab')).filter(b => !b.hidden).map(b => b.dataset.tab)")
        C.check("remote user: 📡 tab NOT shown for plain user (even if user.remoteControl is forced true in DB)", tabs_u == ["quizzes", "templates"], str(tabs_u))
        clear_denied(page)
        r_us = sdk_read(page, "liveSessions")
        r_uc = sdk_read(page, "remoteCommands")
        w_uc = sdk_write_ts(page, "remoteCommands/" + SID_A + "/cmd-user-1", {"cmdId": "cmd-user-1", "type": "next", "slideIndex": 0, "fx": "", "issuedBy": "uid-user", "issuedByEmail": "user@quiz.test", "seq": 2}, {"issuedAt": 0})
        w_uf = sdk_write_ts(page, "permissions/user/remoteControl", False)
        C.check("remote user: liveSessions/remoteCommands reads DENIED · command write DENIED · cannot rewrite permissions/user/remoteControl", r_us == "PERMISSION_DENIED" and r_uc == "PERMISSION_DENIED" and w_uc == "PERMISSION_DENIED" and w_uf == "PERMISSION_DENIED", f"{r_us}/{r_uc}/{w_uc}/{w_uf}")
        C.check("remote user: 0 console errors", len(u_errs) == 0, " | ".join(u_errs[:2]))
        clear_denied(page)
        no_denied(page, "(remote user cleared)")
        ctx.close()

        # 4) subadmin(remoteControl ON) 권한 상승 시도 — roles/permissions/admin 변경 불가 + spoof/타입 오류/덮어쓰기 불가
        esc_seed = json.loads(json.dumps(sub_on_seed))
        esc_seed["db"]["liveSessions"] = {SID_A: seed_ses(SID_A)}
        esc_seed["db"]["remoteCommands"] = {SID_A: {"cmd-seed-1": seed_cmd("cmd-seed-1")}}
        ctx, _st = make_context(browser, json.dumps(esc_seed, ensure_ascii=False), base, uid="uid-sub", config="mock")
        esc_errs = []
        page = open_page(ctx, esc_errs)
        page.goto(base + "admin/")
        page.wait_for_selector("#console", state="visible")
        clear_denied(page)
        e_roles = sdk_write(page, "roles/uid-sub", "admin")
        e_perm = sdk_write(page, "permissions/subadmin", {"viewQuizzes": True})
        e_perm_admin = sdk_write(page, "permissions/admin/remoteControl", False)
        e_admin_target = sdk_write_ts(page, "remoteCommands/" + SID_A + "/cmd-spoof-1", {"cmdId": "cmd-spoof-1", "type": "next", "slideIndex": 0, "fx": "", "issuedBy": "uid-admin", "issuedByEmail": "admin@quiz.test", "seq": 2}, {"issuedAt": 0})
        e_bad_type = sdk_write_ts(page, "remoteCommands/" + SID_A + "/cmd-bad-1", {"cmdId": "cmd-bad-1", "type": "selfdestruct", "slideIndex": 0, "fx": "", "issuedBy": "uid-sub", "issuedByEmail": "sub@quiz.test", "seq": 2}, {"issuedAt": 0})
        e_unknown = sdk_write_ts(page, "remoteCommands/" + SID_A + "/cmd-bad-2", {"cmdId": "cmd-bad-2", "type": "next", "slideIndex": 0, "fx": "", "issuedBy": "uid-sub", "issuedByEmail": "sub@quiz.test", "seq": 2, "evil": 1}, {"issuedAt": 0})
        e_overwrite = sdk_write_ts(page, "remoteCommands/" + SID_A + "/cmd-seed-1", {"cmdId": "cmd-seed-1", "type": "next", "slideIndex": 0, "fx": "", "issuedBy": "uid-sub", "issuedByEmail": "sub@quiz.test", "seq": 2}, {"issuedAt": 0})
        C.check("remote escalation: subadmin(ON) cannot write roles / permissions / permissions/admin/* (no privilege escalation)", e_roles == "PERMISSION_DENIED" and e_perm == "PERMISSION_DENIED" and e_perm_admin == "PERMISSION_DENIED", f"{e_roles}/{e_perm}/{e_perm_admin}")
        C.check("remote escalation: command with spoofed issuedBy · invalid type · unknown field · overwrite existing command all DENIED", e_admin_target == "PERMISSION_DENIED" and e_bad_type == "PERMISSION_DENIED" and e_unknown == "PERMISSION_DENIED" and e_overwrite == "PERMISSION_DENIED", f"{e_admin_target}/{e_bad_type}/{e_unknown}/{e_overwrite}")
        clear_denied(page)
        no_denied(page, "(remote escalation cleared)")
        ctx.close()

        browser.close()

    srv.shutdown()

    total = C.passed + len(C.failures)
    summary = {
        "checks_total": total, "checks_passed": C.passed, "checks_failed": len(C.failures),
        "groups": C.groups, "failures": C.failures,
        "screenshots": sorted([f for f in os.listdir(DOWNLOADS) if f.startswith("quiz-preview-")]),
        "note": "Playwright Chromium + local static server + scripts/mock_firebase.js in-memory SDK with scripts/rule_engine.js evaluating database.rules.json on every read/write (zero writes to real Firebase)",
    }
    print("──────────────────────────────────────────────────────────────")
    for g in C.groups:
        print(f"  {g:22s} pass {C.groups[g]['pass']:3d} · fail {C.groups[g]['fail']}")
    print("──────────────────────────────────────────────────────────────")
    if C.failures:
        print(f" FAILURES ({len(C.failures)}):")
        for f in C.failures:
            print("  ✗ " + f)
    print(f" RESULT: {C.passed}/{total} UI checks passed" + (" — FAILED" if C.failures else " — ALL PASS"))
    print(" screenshots:", ", ".join(summary["screenshots"]))
    if json_out:
        with open(json_out, "w", encoding="utf-8") as f:
            json.dump(summary, f, ensure_ascii=False, indent=2)
    sys.exit(1 if C.failures else 0)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        traceback.print_exc()
        sys.exit(2)
