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
- **중요 권한 재인증**: `권한 관리`에서 `editAnyQuiz · deleteAnyQuiz · setQuizPassword · manageIpRules · approveUsers · timeoutUser · banUser · viewLogs` 중 하나라도 바뀌면(켜짐/꺼짐) 저장 전에 관리자 비밀번호로 재인증(`reauthenticateWithCredential`)해요. 오답이면 `비밀번호가 올바르지 않아요` 인라인 오류 + `auditLogs` 에 `perm.reauth_fail` 기록, 저장은 보류돼요. 성공 시 `permission.update` 감사 로그에 `reauthenticated: true` 가 남습니다.

## 관리자 전용 퀴즈 공유 (보기 · 편집 · 삭제)

관리자(`roles/{uid} === 'admin'`)는 **어떤 퀴즈든**(본인 소유·다른 사용자 소유 모두) 다른 사용자에게 공유할 수 있어요.
공유 UI 는 관리자에게만 보이고(퀴즈 카드의 `👥 공유` 버튼 · 편집기 헤더의 `👥 공유` 버튼), 비관리자는 공유를 만들거나 다른 사람의 공유 기록을 읽을 수 없어요(규칙으로도 차단).

- **대상 검색**: 관리자 모달에서 **이메일 또는 UID**(대소문자 무시 부분일치 + 정확한 UID 직접 조회)로 사용자를 찾아요.
- **공유 권한은 정확히 3개** — `보기(view)` · `편집(edit)` · `삭제(delete)`. 편집·삭제를 켜면 보기는 자동으로 포함(체크 고정)돼요.
  - `보기`: 퀴즈 메타·내용을 읽기 전용으로 열람(받은 사람의 `/admin/` → **공유받은 퀴즈** 섹션, 편집기 읽기 전용 · 저장/순서 변경 불가).
  - `편집`: 퀴즈 메타(게시 상태 포함)·내용·슬라이드 순서 편집/저장. `ownerUid` · `createdAt` · 비밀번호 필드 · `ipMode`(권한 없을 때)는 바꿀 수 없어요.
  - `삭제`: 퀴즈 soft delete(`deleted:true + deletedAt + deletedBy`) 와 복구. 삭제만 있는 사용자는 제목·내용·슬라이드를 바꿀 수 없어요(규칙에서 다른 필드 불변 강제).
  - 비밀번호 퀴즈를 공유 편집할 때는 비밀번호를 입력해 기존 64-hex 해시 경로에 그대로 저장하고 `hasPassword/passwordSalt/passwordUpdatedAt` 는 유지돼요.
- **공유 해제는 soft delete**: `quizShares/{quizId}/{targetUid}` 와 `userSharedQuizzes/{targetUid}/{quizId}` 에 `deleted:true + deletedAt + deletedBy` 를 기록(하드 삭제 불가). 같은 대상을 다시 공유하면 같은 레코드를 `deleted:false` 로 재활성화하며 원래 `createdAt/createdBy` 는 유지돼요.
- **받은 사람 목록**: 비관리자는 `/quizzes` 전체 목록(관리자 전용)을 읽지 않고, 자기 인덱스 `userSharedQuizzes/{uid}` 로 공유받은 퀴즈 id 만 받아 `quizzes/{id}` · `quizContent/{id}/{key}` 를 개별 읽기 해요(활성 공유: `deleted === false && (view || edit || delete)`). 해제된 공유는 목록에 뜨지 않고 읽기/쓰기 모두 거부돼요.
- **감사 로그**: `quiz.share` · `quiz.share_update` · `quiz.share_revoke` — 관리자만 기록 가능(비관리자 위조 차단).
- **관리자 전권 유지**: 관리자는 공유 여부와 무관하게 모든 퀴즈를 편집·저장·순서 변경·soft delete·복구할 수 있어요.

### 슬라이드 순서 조절

편집기의 슬라이드 목록에서 **↑ / ↓ 버튼** 과 **드래그 앤 드롭**(데스크톱 HTML5 드래그, 모바일·터치에서는 `⋮⋮` 핸들 드래그)으로 순서를 바꿔요. 저장하면 활성 슬라이드는 `order: 0, 1, 2, …` 로 순차 기록되고, 숨겨진 휴지통 슬라이드는 그 뒤 번호로 남아 `deletedAt/deletedBy` 가 깨지지 않아요. 공유 `보기` 전용 편집기에서는 버튼·드래그가 모두 비활성화돼요.

#### 순서 바꾸기 방식 4단계 (사용자별 저장 · `userPreferences/{uid}/slideReorderMode`)

편집기의 슬라이드 목록 위 **↕ 순서 바꾸기 방식** 셀렉트로 네 가지를 고를 수 있어요. 선택은 로그인한 사용자마다 Firebase RTDB `userPreferences/{uid} = { slideReorderMode, updatedAt }` 에 저장되고, 리로드·다른 기기에서도 그대로 불러와요(규칙: 본인 또는 관리자만 읽기/쓰기, 엄격 enum `both | buttons | drag | off`, `updatedAt === now`, 하드 삭제 불가).

| 값 | 동작 |
| --- | --- |
| `both` (기본) | ↑ ↓ 버튼 + 드래그 앤 드롭(⋮⋮) 모두 사용 |
| `buttons` | ↑ ↓ 버튼만 — ⋮⋮ 숨김, 드래그 비활성 |
| `drag` | 드래그만 — ⋮⋮ 표시, ↑ ↓ 버튼 숨김 |
| `off` | 순서 바꾸기 끄기 — 둘 다 숨김 + 드래그/클릭 잠금 |

관리자 · 부관리자 · 승인된 사용자(공유 `편집` 받은 사람 포함) 모두 사용할 수 있고, 공유 `보기` 전용은 설정과 무관하게 항상 읽기 전용으로 잠겨요.

## 회원가입 자동 승인 · 제재(타임아웃 · 차단)

- **회원가입 자동 승인** (`settings/autoApproveSignup`): `회원가입 승인` 탭의 스위치 — **관리자 전용**(규칙에서도 admin 외 거부, boolean, 하드 삭제 불가). 켜면 새 가입이 승인 없이 바로 `users/{uid} = { status:'approved', autoApproved:true }` 로 만들어지고 `signupPending/signupQueue` 는 건너뛰어 대기 배지가 정확하게 유지돼요. 끄면 기존 승인 대기 흐름 그대로예요. 토글할 때마다 `auditLogs`(`settings.update`) + `moderationLogs`(`autoApprove.toggle`) 에 기록돼요.
- **사용자 제재 상태** (`userModeration/{uid}`): `banned · banReason · banBy · banAt · banUntil · timeoutUntil · timeoutReason · timeoutBy · timeoutAt · updatedAt · updatedBy`. 본인은 자기 기록만 읽을 수 있고 쓰기는 절대 불가, 목록은 관리자만 읽어요. **admin 역할 계정은 누구도 차단·타임아웃할 수 없어요**(쓰기·검증 이중 차단).
- **적용 중인 사용자는 규칙에서 막혀요**: 차단(`banned === true && (banUntil === 0 || banUntil > now)`) 또는 타임아웃(`timeoutUntil > now`)인 계정은 `quizzes` · `quizContent` 쓰기(저장 · 게시 · 슬라이드 저장)가 `PERMISSION_DENIED` 로 거부되고, `remoteControl` 이 켜진 부관리자라도 제재 중에는 실시간 원격 제어(`liveSessions` · `remoteCommands` 읽기/명령 전송/세션 종료)가 모두 거부되며 `📡 실시간 원격 제어` 탭도 숨겨져요. `/admin/` 상단 배너에 사유 · 남은 시간 · 해제 예정이 표시돼요. 만료되거나 해제되면 바로 다시 저장 · 제어할 수 있어요(배너·탭은 실시간으로 반영돼요).
- **관리자 콘솔 도구** (`회원가입 승인 · 사용자 관리` 탭): `🔎 계정 찾기`(이메일/UID), `⏳ 타임아웃`(10분 · 30분 · 1시간 · 1일 + 직접 입력 분/시간 + 사유), `⛔ 계정 차단`(1일 · 7일 · 영구 + 직접 입력 + 사유), `활성 타임아웃 · 차단 목록`(남은 시간 · 사유 · 발급자 + 빠른 해제), 3단계 상태 전환(승인 ↔ 대기 ↔ 거절), 휴지통/복구.
- **IP 차단 확장** (`ipRules`): 항목에 `reason` · `expiresAt`(0 = 무기한) 선택 필드가 추가됐고, 접속 로그의 `이 IP 차단` 버튼은 기간·사유를 묻는 모달을 열어요. `/play/` 는 만료된 차단 항목을 무시해요.
- **제재 · 운영 기록** (`moderationLogs`): `timeout.set/clear · ban.set/clear · ipban.set/clear · autoApprove.toggle · status.flip` — **append-only(수정·삭제 불가)**, 읽기는 관리자 또는 `viewLogs` 권한. `접속 · 운영 로그` 탭의 `제재 기록` 세그먼트에서 볼 수 있어요.
- **위임 권한**: `권한 관리` 매트릭스에 `timeoutUser`(이용 제한) · `banUser`(계정 차단/해제) 가 추가됐어요(기본 OFF, admin 고정 ON, 계층 불변식 적용, 변경 시 재인증). 비관리자는 일반 사용자(user 역할) 계정만, 위임받은 해당 권한 범위에서만 다룰 수 있고 admin·부관리자 계정은 절대 불가예요.

## 📡 실시간 원격 제어 · FX 애니메이션 (2026-12-24)

관리자가 `/play/` 로 열린 송출 화면을 실시간으로 보고, 클라이언트를 선택해 원격으로 조작해요.

- **접근 권한** (`permissions/{role}.remoteControl`): **관리자 고정 ON** · **부관리자는 관리자가 `권한 관리` 에서 켰을 때만**(기본 OFF) · **일반 사용자(user) 는 항상 OFF**(매트릭스에서 위임 불가, 규칙에서도 `user.remoteControl !== true` 강제). 중요 권한이라 토글 변경 시 관리자 비밀번호 재인증을 요구해요.
- **`/admin/` 의 새 탭 `📡 실시간 원격 제어`**: 접속 중인 클라이언트 목록을 실시간(`on('value')`)으로 받아요.
  - 각 행에 ① IP ② 템플릿(`릴레이 맞히기` / `몸으로 말해요` + templateId) ③ 퀴즈 이름 ④ 입장 시각 ⑤ 현재 슬라이드(`n / 전체`) ⑥ 퀴즈 제작자 ⑦ 로그인 시청자(없으면 `비로그인 (게스트)`)를 표시.
  - 기본은 `active !== false` 이고 `now - lastSeen <= 45초` 인 활성 클라이언트만 보여요. `최근 비활성 클라이언트 보기` 체크박스로 최근 비활성을 확인할 수 있어요.
- **원격 제어 패널** (클라이언트 선택): `◀ 이전 슬라이드` · `다음 슬라이드 ▶` · `처음(표지)` · `엔딩` · `전체 슬라이드 목록 보기`(번호 + 종류 + 짧은 제시어로 원하는 슬라이드 바로 `goto`) · `정답 보기` / `정답 숨기기` / `정답 토글` · `효과 지우기`. 명령을 보내면 `전송됨` 토스트와 `#remoteSent` 피드백이 남고, 슬라이드·정답 상태는 실시간으로 갱신돼요.
- **FX 애니메이션** (`/play/` 의 `#playFxLayer`, 순수 CSS + SVG/DOM, `pointer-events: none`):
  - 🎤 `mic-drop` 마이크가 떨어져 착지·바운스 + 화면 흔들림 (자동 정리)
  - 🎭 `curtain` / `curtain-open` 극장 커튼이 닫히고 **열거나 효과를 지울 때까지 유지**
  - 🫧 `bubbles` 방울이 아래에서 올라오며 터짐 (자동 정리) · 🎉 `confetti` 컨페티 폭죽 · 👏 `applause` 박수/응원 (자동 정리)
- **RTDB 구조와 규칙** (하드 삭제 없음 · 모두 `$other: {".validate": false}`):
  - `liveSessions/{sessionId}` — 키 `^ses_[A-Za-z0-9_-]{16,48}$`(crypto 랜덤 `ses_`+24 hex). `/play/` 가 입장 시 등록하고 15초 하트비트(`lastSeen`) · 슬라이드/정답 변경 시 상태를 갱신하며, `onDisconnect().update({ active:false, lastSeen })` 로 끊김을 표시해요. 규칙은 생성 시 `joinedAt/lastSeen === now · active:true · revealed:false · slideIndex:0 · 실제 존재하는 삭제되지 않은 '게시된' 퀴즈` + `quizTitle/templateId/ownerUid/hasPassword/slideCount 가 그 퀴즈 레코드와 일치`(제목 · 제작자·템플릿·비밀번호 여부·슬라이드 수 스푸핑·미게시 퀴즈 존재 오라클 차단) + `ownerLabel 은 ownerUid · users/{ownerUid}.email · (소유자 본인) auth.token.email 중 하나` + `viewerName 은 게스트 '' / 로그인 시청자는 '' 또는 본인 users/{uid}.name` + `비밀번호 퀴즈의 slideLabels 는 숫자-only JSON([{"n":1},…])만` 허용해요. 갱신 시 메타(세션ID·퀴즈·제목·템플릿·제작자·IP·시청자·joinedAt·슬라이드 수·비밀번호 여부·슬라이드 라벨) 불변 + `lastSeen === now` + 뷰어 신원 유지(로그인 시 `viewerUid === auth.uid`, 게스트는 `''`)를 강제해요. 읽기는 관리자 또는 `remoteControl` 이 켜진 승인된(제재 중이 아닌) 부관리자만. 컨트롤러는 기존 세션을 `active:false` 로 내리는 것만 가능해요.
  - `remoteCommands/{sessionId}/{cmdId}` — append-only(`data.exists() === false` 에서만 생성). 부모 읽기는 컨트롤러만, 자식(`{sessionId}`) 읽기는 정확한 추측 불가 세션 키를 아는 `/play/` 클라이언트만. 쓰기는 `ADMIN` 또는 `remoteControl` 이 켜진 승인된(제재 중이 아닌) 부관리자만(비로그인·일반 사용자·권한 OFF 부관리자 불가). 필드는 `cmdId · type(prev|next|goto|reveal|hide|toggleReveal|fx|clearFx|cover|end) · slideIndex · fx(""|mic-drop|curtain|curtain-open|bubbles|confetti|applause) · issuedBy · issuedByEmail · issuedAt · seq`, `issuedBy === auth.uid` · `issuedByEmail === auth.token.email` · `issuedAt === now` · `seq >= 1` 강제.
  - 비밀번호 퀴즈는 `slideLabels` 에 슬라이드 번호만 담아(제목·제시어 비노출) 목록에서도 번호로 점프할 수 있어요.
- **미리보기**: `downloads/quiz-preview-remote-panel.png` (관리자 패널) · `downloads/quiz-preview-remote-fx.png` (클라이언트 커튼 FX).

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
