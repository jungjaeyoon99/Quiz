# Quiz — 온라인 퀴즈 송출 플랫폼

> 템플릿(배경 이미지) 위에 글씨만 얹어(오버레이) 퀴즈를 만들고, 링크·QR 하나로 교실 TV에 바로 송출하는 정적 웹 앱.
> 순수 HTML/CSS/JS (번들러 없음 · GitHub Pages) + Firebase Auth(이메일/비밀번호) + Firebase Realtime Database.

## 페이지

| 경로 | 설명 |
| --- | --- |
| `/` (`index.html`) | 이메일/비밀번호 로그인 + 회원가입 + 승인 대기 상태 |
| `/admin/` (`admin/index.html`) | 콘솔: 퀴즈 관리(빌더·미리보기·공유·QR·내보내기) · 권한 관리 · 회원가입 승인 · IP 접근 제어 · 접속/운영 로그 · 템플릿 목록 |
| `/play/` (`play/index.html?q={quizId}`) | 공유 가능한 16:9 라이브 송출 플레이어 (비밀번호 게이트 · IP 제한 · 키보드/스와이프 · 전체 보기 · 타이머 · 진행 바 · QR) |

## 폴더 구조

```
index.html · admin/index.html · play/index.html
css/       base.css · auth.css · admin.css · overlay.css · play.css
js/        firebase-config.js · common.js · overlay.js · presets.js · pptx.js · auth.js · admin.js · play.js · qrcode-generator.js
templates/ manifest.json
           relay-quiz/  manifest.json · cover.png · content.png · end.png
           charades/    manifest.json · cover.png · info.png · rules.png · prompt-a.png · prompt-b.png · end.png
fonts/     Galmuri11(.woff2) · Galmuri11-Bold.woff2 · DungGeunMo.woff2 · 210-8bit-Bold.otf · 210-Nemojin-UltraBold.otf · 210-Nemojin-Bold.otf · ArcadeGamer-Regular.otf
scripts/   build_rules.py · check_rules.js · rule_engine.js · extract_fonts.py · extract_charades_bg.py · mock_firebase.js · ui_smoke.py
database.rules.json
```

## 설정 체크리스트 (Jaeyun 용)

1. **Firebase 프로젝트**: Authentication → Sign-in method → **이메일/비밀번호** 사용 설정. Realtime Database 만들기(asia-southeast1 권장).
2. **`js/firebase-config.js`**: Firebase 콘솔 → 프로젝트 설정 → 내 앱(웹) 구성 값을 붙여넣기.
   Firebase 콘솔의 표준 스니펫(`const firebaseConfig = { ... };`)을 그대로 붙여넣어도 인식됩니다.
   (`window.QUIZ_FIREBASE_CONFIG` 가 있으면 우선 사용하고, 없으면 `const firebaseConfig` 전역을 자동으로 읽어요. 기존 `window.FIREBASE_CONFIG` 도 호환.)
   자리표시자(`YOUR_...`) 상태에서는 앱이 설정 안내 배너만 띄우고 **어떤 가짜 쓰기도 하지 않습니다.**
3. **규칙 게시**: `database.rules.json` 내용을 Firebase 콘솔 → Realtime Database → 규칙에 붙여넣고 **게시**.
   (저장소에 있는 규칙 파일은 GitHub Pages가 파일로만 서빙할 뿐, DB에 자동 적용되지 않아요. 반드시 콘솔에서 게시!)
4. **첫 관리자 지정**: 콘솔은 규칙을 우회하므로, Realtime Database → 데이터 탭에서
   `roles/{내 UID}` = `"admin"` 을 직접 추가. (`roles/{uid}` 는 규칙에서 `.write: false` 라서 콘솔에서만 편집 가능)
5. **GitHub Pages**: `Quiz` 저장소는 현재 `PRIVATE` 상태라 GitHub Pages는 Pro/Enterprise 플랜에서만 켤 수 있어요. 공개 저장소로 바꾸거나 Pages 설정을 확인한 뒤 `main` 브랜치 → `/ (root)` 로 배포하면 됩니다.
6. 첫 로그인 후 `/admin/` → **권한 관리**에서 부관리자/사용자 권한을 켜고, **템플릿** 탭에서 템플릿을 확인하세요.

## 템플릿 추가하기 (GitHub 에 바로 배포)

1. `templates/<id>/` 폴더에 글자 없는 **16:9 배경 PNG** 업로드
2. 같은 폴더에 `manifest.json` 작성 (`backgrounds`, `layouts`, 각 필드의 `box`(무대 대비 %), `size`(가로 % 기준), `color`, `stroke`, `card` 등)
3. `templates/manifest.json` 의 `templates` 배열에 항목 하나 추가 → push. 코드 수정은 필요 없습니다.
4. 빌더나 `/play/` 는 `templates/manifest.json` 을 읽어 자동으로 새 템플릿을 표시합니다.

### 오버레이 토큰

`{title} {subtitle} {brand} {category} {categoryDot} {prompt} {answer} {hint} {source} {body} {bodyLine1..3} {index} {indexRaw} {total} {endTitle} {page}`

### 레이아웃 키

`cover` · `info` · `rules` · `prompt`(또는 `promptVariants` 예: `["promptA","promptB"]`) · `end`

## 권한 모델 (요약)

- 역할: `roles/{uid}` = `admin` | `subadmin` | `user` (없으면 user). **콘솔 전용, 클라이언트 쓰기 불가.**
- 계층: `admin > subadmin > user`. 부모가 끈 권한은 자식이 절대 가질 수 없음 (UI 자동 연쇄 OFF + 규칙에서 강제).
- `admin` 권한은 항상 ON (끌 수 없음). 모든 퀴즈 편집·soft delete·restore 가능.
- **관리자 자동 승인**: `roles/{uid} === 'admin'` 인 계정은 첫 로그인 때 `users/{uid}` 행이 없어도 곧바로 `status:'approved' · deleted:false` 프로필이 만들어지고 콘솔로 들어가요(승인 대기 화면 없음). 새로 가입할 때 이미 admin 역할이 부여돼 있어도 pending 을 거치지 않고 바로 승인돼요.
- **관리자 격리 + 자가 잠금 방지**: 비관리자(부관리자 포함, 모든 권한 ON 이어도)는 admin 계정의 `users` · `signupPending` · `roles` 레코드를 읽거나 쓰거나 승인·거부·휴지통 처리할 수 없고, admin 소유의 퀴즈·콘텐츠는 편집·삭제·복구할 수 없어요(`/quizzes` 전체 목록도 admin 전용). 부관리자 승인 대기 목록은 uid 인덱스 `signupQueue/{uid}`(admin 레코드 미포함)로만 받아요. admin 역할의 레코드는 어떤 쓰기에서도 `status:'approved' · deleted:false` 만 허용되고, `permissions/admin/*` 는 엄격한 `newData.val() === true` 로 고정돼 본인의 권한을 낮출 수 없어요. `/admin/` 사용자 관리에서는 admin 행에 `🔒 관리자 계정은 잠글 수 없어요` 잠금 표시만 보이고 거부·대기·휴지통 버튼이 없어요.
- **외부/알 수 없는 경로 차단**: 규칙에 정의되지 않은 최상위 경로(`/unknownNode`)와 알려진 객체 노드의 알 수 없는 필드는 `$other: { ".validate": false }` 로 admin 포함 누구도 읽거나 쓸 수 없어요.
- 기본값 OFF: 권한 매트릭스에 명시적 `true` 가 있어야 동작. 승인(`users/{uid}.status === 'approved'`)된 계정만.
- **내보내기(.pptx · PDF · JSON)는 관리자 전용** — 매트릭스에 없음, 규칙에서 admin 외 거부.
- **모든 삭제는 soft delete**: UI 는 `remove()`/`null` 쓰기를 쓰지 않고 `deleted:true + deletedAt + deletedBy` 를 기록.
  규칙은 모든 레코드 쓰기에 `newData.exists()` 를 요구해 admin 을 포함한 하드 삭제를 거부합니다.
- 비밀번호 퀴즈: 내용은 `quizContent/{id}/{SHA-256(salt+비밀번호)}` 에만 저장. 원문 비밀번호는 어디에도 저장하지 않음.
  `quizContent/{id}` 목록 읽기는 admin 전용, 특정 해시 경로만 `data.exists()` 와 함께 읽힘.
- **중요 권한 재인증**: `권한 관리`에서 `editAnyQuiz · deleteAnyQuiz · setQuizPassword · manageIpRules · approveUsers · viewLogs` 중 하나라도 바뀌면(켜짐/꺼짐) 저장 전에 관리자 비밀번호로 재인증(`reauthenticateWithCredential`)해요. 오답이면 `비밀번호가 올바르지 않아요` 인라인 오류 + `auditLogs` 에 `perm.reauth_fail` 기록, 저장은 보류돼요. 성공 시 `permission.update` 감사 로그에 `reauthenticated: true` 가 남습니다.

## 기본 폰트

- 사이트 크롬(`/`, `/admin/`, `/play/` 컨트롤·게이트·모달)은 중계 온과 같은 **Pretendard**(`pretendard-dynamic-subset.css`)를 사용해요.
- 픽셀 폰트(Galmuri11 · 210 8비트 · DungGeunMo 등)는 **퀴즈 무대(`.stage`) 안에서만** 쓰이고, 새 퀴즈의 기본 폰트도 `pretendard` 예요. 폰트는 퀴즈를 만들 때 편집기의 **폰트** 선택에서만 바꿔요.

## 검증 스크립트

```bash
# 규칙: 구조 검사 + AST 정적 타입 린터 + 역할/계층/soft-delete 시뮬레이션 (DB 미사용)
node scripts/check_rules.js
# 규칙 재생성 (database.rules.json)
python3 scripts/build_rules.py
# PPTX 내장 폰트 추출 + 한글 커버리지 측정
python3 scripts/extract_fonts.py
# 몸으로 말해요 템플릿 배경 PNG(글자 없음) 추출
python3 scripts/extract_charades_bg.py
# UI 스모크 테스트 (Playwright + 로컬 mock Firebase — 실제 DB 미사용)
#   mock Firebase 는 scripts/rule_engine.js 로 실제 database.rules.json 을 모든 읽기/쓰기마다 평가하며,
#   규칙이 거부할 작업(PERMISSION_DENIED)이 하나라도 있으면 해당 테스트가 실패합니다.
python3 scripts/ui_smoke.py
```
