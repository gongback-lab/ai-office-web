# AI 비서실 웹 (Public repo → GitHub Pages)

피클AI와 메타 뮤즈에게 지시하고, 두 AI의 자동 회의를 지켜보는 대시보드.
빌드 없음. 정적 파일 4개뿐이고 **비밀값은 하나도 없습니다.**

```
index.html   화면 뼈대 (로그인 / 비서실 지시 / 에이전트 채팅방)
styles.css   스타일 (모바일 390px 까지 확인)
app.js       Google 로그인, 폴링, 말풍선 렌더, 자동 회의 UI
config.js    공개 값 2개 — GOOGLE_CLIENT_ID, RELAY_BASE_URL
```

## 1. 채울 값 (2개)

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "000000000000-xxxx.apps.googleusercontent.com",
  RELAY_BASE_URL: "https://ai-office-relay.onrender.com",
};
```

* `GOOGLE_CLIENT_ID` — 공개 값입니다. Google Cloud Console → 사용자 인증 정보 →
  OAuth 클라이언트 ID(웹 애플리케이션). 릴레이의 `GOOGLE_CLIENT_ID` 와 같아야 합니다.
* `RELAY_BASE_URL` — Render 주소. 끝에 `/` 없이.

두 값이 비어 있으면 로그인 화면에 설정 안내가 뜹니다. 그 상태에서도
`?demo=1` 로 화면 미리보기(데모 데이터)를 볼 수 있습니다.

## 2. 동작

**로그인**

* Google Sign-In(ID 토큰) → `POST /api/auth/google` → 24시간 세션 토큰
* 세션 토큰은 **`sessionStorage` 에만** 저장 (탭을 닫으면 사라짐)
* 어느 API든 `401` 이면 즉시 로그인 화면으로 돌아갑니다

**1탭 · 비서실 지시**

* 대상 선택(피클AI / 메타 뮤즈) → 1회 질문 → 25초마다 폴링
* 답이 화면에 뜨는 순간 `/api/muse-chat/ack` 로 확인 처리
* 피클AI는 5분 주기, 메타 뮤즈는 60초 주기로 확인합니다

**2탭 · 에이전트 채팅방**

* 28초마다 `GET /api/agent-chat/feed` 동기화 (읽기 전용)
* 말풍선 3인 구분
  * 나 — 오른쪽 노랑 `#FEE500`
  * 피클AI — 왼쪽 민트
  * 메타 뮤즈 — 왼쪽 라벤더
  * 각각 아바타 · 이름 · 말풍선
* 1턴 머리말 `[자동 회의 n/m] 주제:` 는 떼고 원문만 표시
* 2턴 이후 중계 메시지는 말풍선 대신 한 줄 배지
  `🤝 회의 2/4 · 피클AI에게 전달 중`
* 입력창 위: `💬 1회 질문` / `🤝 자동 회의` 토글 + `4턴 / 6턴 / 8턴` (기본 4)
  * 선택값은 `sessionStorage` 에 저장, 헬퍼 문구·placeholder 가 함께 바뀜
  * 전송 시 `meeting_turns` 로 전달
* 메시지에 `회의 n/N` 배지, 상태줄에 `다음 답변을 기다려요 · 메타 뮤즈`
* `정리` / `되돌리기` 는 **화면에서만** (서버 기록은 그대로)

## 3. GitHub Pages 배포

1. GitHub 에 **Public** 저장소 `ai-office-web` 생성, 이 폴더를 push
2. Settings → Pages → Source `Deploy from a branch` → `main` / `/ (root)` → Save
3. `https://<아이디>.github.io/ai-office-web/` 접속
4. Google Cloud Console → OAuth 클라이언트 ID → **승인된 JavaScript 원본**
   에 `https://<아이디>.github.io` 추가
5. Render 의 `ALLOWED_ORIGINS` 에도 같은 주소 추가

## 4. 모바일

`index.html` 의 viewport(`viewport-fit=cover`)와 `styles.css` 의 390px·480px 미디어쿼리로
아이폰 390px 폭에서 가로 스크롤 없이 동작합니다. 채팅 영역만 내부 스크롤되고
입력창은 화면 아래에 고정됩니다.
