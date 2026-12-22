/* ==========================================================================
   Quiz — Firebase 설정 (지금은 자리표시자 placeholder)
   --------------------------------------------------------------------------
   FIREBASE_CONFIG 안의 YOUR_... 값들을 Firebase 콘솔에서 복사한 실제 값으로
   바꿔 주세요. (자리표시자 상태에서는 앱이 설정 안내 배너를 띄우고
   어떤 가짜 쓰기도 하지 않습니다.)

   1) Firebase 콘솔 → 프로젝트 만들기
   2) Authentication → Sign-in method → 이메일/비밀번호 사용 설정
   3) Realtime Database → 데이터베이스 만들기 (asia-southeast1 권장)
   4) 프로젝트 설정 → 내 앱(웹) 추가 → 구성 값 복사
   5) Realtime Database → 규칙 → database.rules.json 내용 붙여넣고 게시
   6) 첫 관리자: Realtime Database 데이터 탭에서
        roles/{내 UID} = "admin"  직접 추가 (콘솔은 규칙을 우회합니다)
   ========================================================================== */
const firebaseConfig = {
  apiKey: "AIzaSyAR5EBoXr8F3FrWoYy-S-aPd_OgmLUi_Xg",
  authDomain: "quiz-75889.firebaseapp.com",
  databaseURL: "https://quiz-75889-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "quiz-75889",
  storageBucket: "quiz-75889.firebasestorage.app",
  messagingSenderId: "17318325365",
  appId: "1:17318325365:web:6f573995f6e62d7401dc3c",
  measurementId: "G-6HSWWT5R48"
};
window.QUIZ_FIREBASE_CONFIG = firebaseConfig;

/* /play/ 접속 IP 확인용 (2.5초 타임아웃으로 병렬 조회) */
window.QUIZ_IP_ENDPOINTS = {
  v4: 'https://api.ipify.org?format=json',
  v64: 'https://api64.ipify.org?format=json',
};
window.QUIZ_IP_TIMEOUT_MS = 2500;
