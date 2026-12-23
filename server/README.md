# Iron Rift 멀티플레이 서버

방(6자리 코드, 최대 16석), 경기 단계(lobby → countdown → live → ended) 심판, 채팅, WebRTC 음성 시그널링 릴레이, 관리자 기능을 담당합니다. 클라이언트는 자기 병사 포즈를 ~20Hz로 발행하고, 서버는 이를 중계하며 킬/강하 생존/경기 종료를 판정합니다.

## 실행

```bash
pnpm install --frozen-lockfile --prod
HOST=127.0.0.1 PORT=8787 ADMIN_TOKEN=<강력한토큰> node authoritative_server.mjs
```

- `PORT=0`이면 빈 포트를 선택하고, 첫 stdout 줄에 JSON으로 실제 `port`를 출력합니다.
- `STATIC_ROOT=../dist`를 설정하면 빌드된 클라이언트를 같은 프로세스에서 서빙합니다 (Render 단일 서비스 배포). `/admin` 경로는 SPA fallback으로 `index.html`을 반환합니다.
- `ALLOWED_ORIGINS`는 same-origin 외에 허용할 브라우저 오리진 목록(쉼표 구분)입니다.
- `GET /healthz` — 헬스체크. `GET /api/stats`, `GET /api/leaderboard` — 공개 통계.

## 프로토콜: ironrift-v1

WebSocket 엔드포인트: `/ws?room=CODE&name=..&color=..&playerId=..&admin=..&resume=..`

- `welcome` — room, seatId, resumeToken, isHost, admin, rules, roomState, 최근 채팅
- `pose` — 클라이언트 → 서버: `{x,y,z,yaw,pitch,vx,vz,falling,chute,driving,seq}` (live/countdown 중, seq 증가분만 중계)
- `chat` — 텍스트 채팅 (닉네임 옆 후원 배지 포함)
- `voice` — WebRTC offer/answer/candidate 릴레이 (메시)
- `start` / `settings` — 방장(또는 관리자): 시작, 난이도·맵·AI 수 설정
- `kill` / `died` / `respawn` — 심판 판정 (사거리 검증 포함)
- `admin` — 관리자 전용: `broadcast`, `overlay`, `kick`, `ban`, `spawn_vehicle`, `add_ai`, `set_sponsor`, `sponsor_pop`(특정/전체), `set_difficulty`, `start`, `end`
  - 대상 지정은 seat id 또는 닉네임 모두 가능하며, `all`/`전체`는 전원 대상입니다.

관리자 REST: `/api/admin/*` (헤더 `x-admin-token` 또는 `?token=` 필요) — stats, rooms, bans.

## 테스트

```bash
pnpm test   # node --test server.test.mjs (health, 방, 채팅, 시작 흐름, 후원 팝업, 16석 제한, 오리진)
```
