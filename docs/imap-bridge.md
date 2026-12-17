# 회사 IMAP 합치기 — 회사 PC 중계 설계 (초안, 2026-12-17)

## 목표

MailXC(xc.scnd.kr) 받은편지함에서 `shy@wm.co.kr` 의 **IMAP에 지금 있는 메일**(최근 30일, 휴지통·스팸·임시보관함을 뺀 전체 폴더)까지 본다.
30일이 지난 메일은 지금처럼 EmailArchiver가 옮긴 것을 보여준다. 실시간 복사는 하지 않는다.

## 전제

- IMAP 서버는 사내 전용 주소라 Vercel·브라우저에서 닿지 않는다. 회사 PC의 EmailArchiver만 접속한다.
- VPN(SECUWAY) 인증에는 관여하지 않는다. 회사 PC가 켜져 있고 EmailArchiver가 돌고 있으면 된다.
- 새 포트를 열지 않는다. PC는 Firestore를 구독(밖으로 나가는 연결)만 한다. 발송 큐(`mailQueue`)와 같은 구조.

## 흐름

```
MailXC 받은편지함 열기 → imapRequests/{id} 생성 (status: pending)
회사 PC 데몬 onSnapshot → IMAP 조회 → 결과 저장 → status: done
MailXC 구독 중 → 아카이브 목록과 합쳐 날짜순으로 표시
```

| 요청 | 데몬이 하는 일 | 결과 위치 |
|---|---|---|
| `list` | 폴더의 UID·보낸사람·제목·날짜·읽음·첨부유무(본문 제외) | `imapInbox/{계정}` 스냅샷(많으면 나눠 저장) |
| `body` | 메일 1건 본문 | `imapBodies/{문서id}` (하루 뒤 삭제) |
| `attachment` | 첨부 1개를 R2 임시 업로드 | 임시 다운로드 키 (받은 뒤 삭제) |

- 문서 id는 아카이브와 같은 규칙(`getMailDocumentId`)을 써서 겹치면 아카이브 쪽 하나만 보여준다.
- IMAP 읽기는 `markSeen: false`. 1단계에서는 서버의 메일 상태를 바꾸지 않는다.
- 마지막 스냅샷은 남겨 둔다. PC가 꺼져 있으면 그 목록을 "N분 전 기준"으로 보여준다.

## 단계

1. **읽기** — 목록·본문·첨부, 데몬 생존 표시(`tenants/{계정}.daemon_seen_at`).
2. **상태 반영** — 읽음 표시, 삭제, 폴더 이동을 IMAP에 적용.

## 고칠 곳

- `EmailArchiver` (별도 저장소 `reshw/emailarchiver`): 요청 처리 모듈 추가, `index.js` 에서 시작.
- `mailer`: SMTP 모드에서만 요청 생성·결과 구독, 목록 합치기, "PC 응답 없음" 표시. 다른 테넌트에는 영향 없음.
- Firestore 규칙(개인 Firebase): `imap*` 컬렉션은 해당 계정만 읽기, 요청 생성은 본인 계정만.

## 주의

- 지금 `mails` 규칙은 로그인한 사용자 누구나 읽을 수 있다. 새 `imap*` 컬렉션은 계정 일치 조건을 건다.
- 열어 본 최근 회사 메일이 Firebase·R2에 잠시 저장된다.
- 검증은 IMAP에 닿는 회사 PC에서 해야 한다.
