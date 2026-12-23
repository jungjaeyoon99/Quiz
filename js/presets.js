/* ==========================================================================
   Quiz — js/presets.js
   시작용 샘플 덱(로컬 프리셋). 불러오기만 해도 바로 저장/게시할 수 있어요.
   — 아무것도 자동으로 DB에 쓰지 않는다. 빌더의 "샘플 불러오기" 버튼에서만 사용.
   ========================================================================== */
(function () {
  'use strict';

  const RELAY_ITEMS = [
    // 사자성어 (8)
    ['사자성어', '사필', '귀정'], ['사자성어', '작심', '삼일'], ['사자성어', '전화', '위복'], ['사자성어', '유유', '상종'],
    ['사자성어', '동문', '서답'], ['사자성어', '일석', '이조'], ['사자성어', '고진', '감래'], ['사자성어', '자업', '자득'],
    // 속담 (11)
    ['속담', '가는 말이 고와야', '오는 말이 곱다'], ['속담', '낮말은 새가 듣고', '밤말은 쥐가 듣는다'], ['속담', '티끌 모아', '태산'],
    ['속담', '세 살 버릇', '여든까지 간다'], ['속담', '원숭이도', '나무에서 떨어진다'], ['속담', '꿩 먹고', '알 먹기'],
    ['속담', '소 잃고', '외양간 고친다'], ['속담', '등잔 밑이', '어둡다'], ['속담', '백지장도', '맞들면 낫다'],
    ['속담', '우물 안', '개구리'], ['속담', '돌다리도', '두들겨 보고 건너라'],
    // 드라마 제목 (10)
    ['드라마', '눈물의', '여왕'], ['드라마', '이상한 변호사', '우영우'], ['드라마', '사랑의', '불시착'], ['드라마', '호텔', '델루나'],
    ['드라마', '스물다섯', '스물하나'], ['드라마', '재벌집 막내', '아들'], ['드라마', '내 아이디는', '강남미인'],
    ['드라마', '김비서가 왜', '그럴까'], ['드라마', '힘쎈 여자', '도봉순'], ['드라마', '태양의', '후예'],
  ];

  const CHARADES_ITEMS = [
    ['음식', '묵은지참치김밥', '지구오락실3 6회'], ['음식', '방울토마토', '지구오락실3 6회'], ['음식', '차돌박이', '지구오락실3 6회'],
    ['음식', '감자탕', '지구오락실3 6회'], ['음식', '떡볶이', '신서유기 · 예능 단골'],
    ['방송 · 드라마', '중증외상센터', '지구오락실3 6회'], ['방송 · 드라마', '환승연애', '지구오락실3 6회'], ['방송 · 드라마', '오징어 게임', '예능 · 드라마'],
    ['방송 · 드라마', '더 글로리', '예능 · 드라마'], ['방송 · 드라마', '도깨비', '예능 · 드라마'],
    ['동물', '바다표범', '지구오락실3 6회'], ['동물', '퓨마', '지구오락실3 6회'], ['동물', '캥거루', '예능 단골'],
    ['동물', '고릴라', '예능 단골'], ['동물', '개미핥기', '예능 단골'],
    ['동작 · 상황', '채식주의자', '지구오락실3 6회'], ['동작 · 상황', '유기농', '지구오락실3 6회'], ['동작 · 상황', '매운 음식 먹기', '예능 단골'],
    ['동작 · 상황', '지각해서 뛰어가기', '예능 단골'], ['동작 · 상황', '빙판길 걷기', '예능 단골'],
    ['운동 · 직업', '변호사', '지구오락실3 6회'], ['운동 · 직업', '양궁', '예능 단골'], ['운동 · 직업', '피겨 스케이팅', '예능 단골'],
    ['운동 · 직업', '역도', '예능 단골'], ['운동 · 직업', '지휘자', '예능 단골'],
    ['예능 레전드', '강남역', '지구오락실3 6회'], ['예능 레전드', '노가리', '지구오락실3 6회'], ['예능 레전드', 'PPL', '지구오락실3 6회'],
    ['예능 레전드', '홍길동', '신서유기6'], ['예능 레전드', '스크린 타임', '지구오락실3 6회'],
  ];

  // 중1 난이도 DOWN — 누구나 바로 알 수 있는 쉬운 낱말 30개 (6개 분야 × 5개)
  const CHARADES_EASY_ITEMS = [
    ['음식', '라면'], ['음식', '피자'], ['음식', '아이스크림'], ['음식', '바나나'], ['음식', '붕어빵'],
    ['동물', '고양이'], ['동물', '강아지'], ['동물', '펭귄'], ['동물', '토끼'], ['동물', '개구리'],
    ['운동', '축구'], ['운동', '농구'], ['운동', '수영'], ['운동', '줄넘기'], ['운동', '태권도'],
    ['직업', '의사'], ['직업', '요리사'], ['직업', '가수'], ['직업', '소방관'], ['직업', '경찰관'],
    ['학교 · 일상', '급식 먹기'], ['학교 · 일상', '양치하기'], ['학교 · 일상', '지각하기'], ['학교 · 일상', '수업 시간에 졸기'], ['학교 · 일상', '사진 찍기'],
    ['동작 · 상황', '재채기'], ['동작 · 상황', '배탈 나기'], ['동작 · 상황', '추워서 떨기'], ['동작 · 상황', '비 올 때 우산 쓰기'], ['동작 · 상황', '선물 뜯기'],
  ];

  function slide(kind, over) {
    return Object.assign({ kind: kind, category: '', prompt: '', answer: '', hint: '', source: '', body: '' }, over || {});
  }

  function buildRelay() {
    const slides = [];
    slides.push(slide('cover'));
    slides.push(slide('info', {
      prompt: '게임 소개',
      body: '1. 사자성어 이어 말하기 (8문제)\n2. 속담 이어 말하기 (11문제)\n3. 드라마 제목 이어 말하기 (10문제)',
    }));
    slides.push(slide('info', {
      prompt: '진행 방법',
      body: '총 29문제가 순서대로 출제됩니다.\n앞말이 나오면 → 뒤에 이어질 말을\n가장 빠르고 정확하게 외쳐 주세요!\n사자성어 8 · 속담 11 · 드라마 제목 10',
    }));
    RELAY_ITEMS.forEach(([cat, front, back]) => slides.push(slide('prompt', { category: cat, prompt: front, answer: back })));
    slides.push(slide('end'));
    return {
      templateId: 'relay-quiz', fontFamily: 'pretendard',
      title: '릴레이 맞히기', subtitle: 'QUIZ', brand: '중계중 1-2',
      settings: { timerSeconds: 0, revealMode: 'toggle', showProgress: true, randomize: false, ipMode: 'global' },
      slides: slides,
    };
  }

  function buildCharades() {
    const slides = [];
    slides.push(slide('cover'));
    slides.push(slide('info', {
      prompt: '게임 소개',
      body: '반 친구들과 함께하는 몸으로 말해요 게임!\n말 없이 오직 표정과 몸짓으로 제시어를 설명해 주세요.\n지구오락실·신서유기 등 예능 스타일 문제 30개가 준비되어 있어요!',
    }));
    slides.push(slide('rules', {
      prompt: '게임 규칙',
      body: '말·입모양 금지! 오직 몸짓과 표정만 써요.\n제한 시간 없음! 다 맞힐 때까지 도전해요.\n한 번에 5문제! 더 빨리 맞힌 팀이 승리!',
    }));
    CHARADES_ITEMS.forEach(([cat, word, src]) => slides.push(slide('prompt', { category: cat, prompt: word, source: src })));
    slides.push(slide('end', { prompt: '수고\n했어요' }));
    return {
      templateId: 'charades', fontFamily: 'pretendard',
      title: '몸으로 말해요', subtitle: '말 없이 몸으로 설명해요!', brand: '중계중 1-2',
      settings: { timerSeconds: 0, revealMode: 'none', showProgress: true, randomize: false, ipMode: 'global' },
      slides: slides,
    };
  }

  function buildCharadesEasy() {
    const slides = [];
    slides.push(slide('cover'));
    slides.push(slide('info', {
      prompt: '게임 소개',
      body: '중학교 1학년도 바로 할 수 있는 쉬운 몸으로 말해요!\n말 없이 오직 표정과 몸짓으로 제시어를 설명해 주세요.\n누구나 아는 쉬운 낱말 30개가 준비되어 있어요!',
    }));
    slides.push(slide('rules', {
      prompt: '게임 규칙',
      body: '말·입모양 금지! 오직 몸짓과 표정만 써요.\n제한 시간 없음! 다 맞힐 때까지 도전해요.\n한 번에 5문제! 더 빨리 맞힌 팀이 승리!',
    }));
    CHARADES_EASY_ITEMS.forEach(([cat, word]) => slides.push(slide('prompt', { category: cat, prompt: word, source: '중1 쉬운 버전' })));
    slides.push(slide('end', { prompt: '수고\n했어요' }));
    return {
      templateId: 'charades', fontFamily: 'pretendard',
      title: '몸으로 말해요 (쉬운 버전)', subtitle: '중1 맞춤 · 쉬운 제시어!', brand: '중계중 1-2',
      settings: { timerSeconds: 0, revealMode: 'none', showProgress: true, randomize: false, ipMode: 'global' },
      slides: slides,
    };
  }

  window.QuizPresets = {
    'relay-quiz': buildRelay,
    'charades': buildCharades,
    'charades-easy': buildCharadesEasy,
  };
})();
