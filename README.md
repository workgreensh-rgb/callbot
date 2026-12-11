# sh_call_bot v2.0 준비본

기준: PC의 `callbot-v5` 사본. 운영 Vercel 프로젝트는 `callbot`, GitHub 저장소는 `workgreensh-rgb/callbot`, 운영 도메인은 `callbot-hazel.vercel.app`이다. 2026-12-04 확인한 운영 배포는 커밋 `48f4e38`로 Ready 상태였다. GitHub `main` ZIP과 `callbot-v5`의 `api/webhook.js`, `package.json` SHA-256이 각각 일치했다.

## 사용

- 관리자 개인 채팅의 일반 텍스트, 사진, 영상, 문서, 애니메이션, 오디오에는 발송 확인 버튼이 붙는다. `전체 발송`을 누르기 전에는 수신자에게 전송하지 않는다.
- 발송 확인 버튼은 15분 동안만 유효하다.
- 발송한 **원본 메시지**의 텍스트나 캡션을 수정하면 수신자 메시지에 반영한다.
- 원본에 새 첨부로 답장하면 지원되는 Telegram 미디어 유형에서 첨부 교체를 시도한다.
- 원본에 `/revoke`로 답장하면 Telegram API가 허용하는 메시지의 회수를 시도한다. 삭제 가능 기간과 메시지 유형 제한이 적용된다.
- `/start`, `/stop`, 관리자 `/list`, `/remove chat_id`, 기존 채널 발송을 유지한다.

## 운영 전 필수 절차

1. 운영 소스의 바이트 비교는 완료했다.
2. Claude가 Neon `main`의 자식 백업 브랜치 `backup-callbot-v2-20261204`를 생성했다(2026-12-04). 본 배포 작업에서는 기존 테이블을 변경하지 않는다.
3. 백업 뒤 `schema.sql`을 기존 DB에 적용한다. `recipients` 테이블은 변경하지 않는다.
4. 운영 Vercel에 `CHANNEL_ID`가 없으면 기존 버전처럼 봇에 연결된 채널 게시물을 처리한다. 운영 채널 ID를 확인한 뒤 설정하면 해당 채널만 허용한다.
5. 미리보기 배포에 `ISOLATED_TEST_CHAT_ID`를 `ADMIN_CHAT_ID`와 동일하게 설정한다. 그러면 `recipients`를 조회하지 않고 모든 발송을 관리자 본인 채팅으로만 보낸다. 두 값이 다르면 서비스가 시작되지 않는다. 실제 Telegram API로 확인·취소·중복 클릭·수정·첨부 교체·회수를 검증한 다음 운영 배포에서는 `ISOLATED_TEST_CHAT_ID`를 설정하지 않는다.
6. 운영 웹훅의 `allowed_updates`에 `message`, `edited_message`, `channel_post`, `edited_channel_post`, `callback_query`가 포함되는지 확인한다.
7. 2026-12-04 운영 배포 승인을 받았다. 위 백업·설정·검증을 완료한 뒤 기존 프로젝트에 적용한다. 실제 투자 콜로 전체 발송 테스트를 하지 않는다.

Claude의 2026-12-04 인수인계에서 `recipients`가 `neon-bronze-paddle`의 `main/public`에 있음을 확인했다. 이 DB는 다른 서비스와 공유하므로 `schema.sql`의 새 `callbot_*` 테이블 외에는 변경하지 않는다.

네트워크 전송 후 DB 기록 전에 중단된 수신자는 `callbot_deliveries.status='sending'`으로 남는다. 이는 중복 발송을 피하기 위한 상태이며, 자동 재전송하지 않고 관리자 확인이 필요하다. 실패 건의 자동 재시도 기능은 없다.

로컬 모의 검증: `node --check api/webhook.js`, `node test.mjs`.

## v2.1 개인 채팅 포워딩 (브랜치 `callbot-v21-personal`, 운영 미배포)

관리자 개인 텔레그램 계정 세션으로 봇 사본을 매니저와의 기존 1:1 채팅에 **원본 포워딩**한다. 수신자 화면에는 "sh_call_bot에서 전달됨"이 표시된다. `PERSONAL_FWD`가 `on`이 아니면 v2.0과 동작이 같다(`node test.mjs`).

- 환경 변수(값은 기록 금지): `PERSONAL_FWD=on`, `TG_API_ID`, `TG_API_HASH`, `TG_USER_SESSION`(PC의 `make_server_session.bat`로 생성·클립보드 복사), 선택 `BOT_USERNAME`.
- DB: 백업 브랜치 생성 후 `schema-v21.sql`(새 표 2개)만 적용.
- 대상 관리(관리자만): `/padd 이름` → 기존 1:1 채팅 검색 → 버튼으로 추가, `/premove 번호`, `/list`에 개인 채팅 대상 표시. 봇 구독자와 겹치면 중복 수신 경고.
- 발송: 확인 문구에 "수신자 N명 + 개인 채팅 M명" 표시 → 전체 발송 시 봇 발송 후 개인 포워딩, 결과 한 메시지로 보고. 관리자가 구독자가 아니면 포워딩 원본용 관리자 사본을 추가로 만든다.
- 정정: 원본 수정·첨부 교체 시 개인 채팅은 기존 포워딩 회수 후 재전달(텔레그램은 포워딩 메시지 수정 불가). `/revoke`는 개인 채팅 포워딩도 회수.
- 안전장치: 원본(관리자 채팅의 봇 사본)이 1건으로 특정되지 않으면 개인 채팅 전달 0건. 대상별 선점 기록으로 중복 클릭·웹훅 재시도 시 재전달 없음. 실패는 자동 재시도 없음. `ISOLATED_TEST_CHAT_ID` 설정 시 개인 채팅 대상은 관리자 본인 저장한 메시지로 강제.
- 검증: `node test.mjs`(v2.0 회귀), `node test-v21.mjs`(v2.1 모의). 실제 Telegram·DB 연동은 미검증.
