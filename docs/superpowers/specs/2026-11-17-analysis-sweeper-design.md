# 멈춘 분석 스위퍼 설계

- 날짜: 2026-11-17
- 이슈: [PL-1](../../issues/2026-11-17-pre-launch.md)
- 범위: `analyzing`에 멈춘 세션을 워커가 주기적으로 찾아 `failed`로 돌리고 예약된 분석 시간을 환불한다.

## 배경

세션이 `analyzing`에서 빠져나오지 못하는 경로는 둘이다.

1. API가 `completeUpload`·`retry` 커밋 직후, 큐 발행 전에 죽는다. 메시지가 없으니 아무도 처리하지 않는다.
2. 워커가 같은 메시지에서 반복해 죽어 SQS 재전달이 DLQ까지 소진된다.

워커가 한 번 죽는 경우는 여기 해당하지 않는다 — visibility 만료 뒤 메시지가 재전달되고, 같은 세션의 예약은 `reserve()`가 그대로 재사용한다.

지금은 1시간 뒤 사용자가 retry를 눌러야 풀린다 (`ANALYSIS_STALE_MS`). 그 전까지 앱은 끝나지 않는 Processing 화면을 보여 준다. 예약(`analysis_charges.state = reserved`)이 걸린 채 멈췄다면 그 시간도 묶여 있다.

## 목표와 비목표

목표

- 멈춘 세션이 사람 손 없이 `failed`가 되어 앱에서 retry할 수 있다.
- 묶여 있던 예약 시간이 돌아온다.
- 진행 중인 긴 분석을 멈춘 것으로 오판하지 않는다.

비목표

- 자동 재시도. 스위퍼는 실패로 돌리기만 하고, 다시 돌릴지는 사용자가 정한다.
- 재컷 스위퍼(`takes.audio_status = updating`). 같은 큐에서 대기 중인 take를 가려내는 조건이 따로 필요하다 — 백로그에 남긴다.
- 실패 푸시 알림. 알림 종류에 실패가 없다.

## 접근

| 안 | 내용 | 판단 |
|---|---|---|
| A | `updatedAt`이 1시간 지난 `analyzing`을 그대로 실패 처리 | 분석 중 `updatedAt`은 길이를 잰 직후 한 번만 갱신된다. 1시간 넘게 걸리는 정상 분석을 죽인다 |
| **B** | 분석이 진행될 때마다 `updatedAt`을 갱신하고, "1시간 동안 진전 없음"을 실패 처리 | **채택.** 컬럼 추가 없이 기준이 정확해지고, 기존 수동 retry의 같은 오판도 고쳐진다 |
| C | 시도 횟수를 세어 한 번은 다시 큐에 넣고, 그래도 멈추면 실패 처리 | 컬럼과 상태가 늘어난다. 경로 1에는 좋지만 지금 규모에서 얻는 것이 적다 |

## 설계

### 진행 표시

`SessionAnalysisService.run()`이 다음 시점에 `sessions.updatedAt`을 갱신한다.

- 메시지를 받은 직후 — 상태를 읽는 대신 조건부 UPDATE로 세션을 집는다 (아래 "집기")
- 길이를 잰 직후 (기존)
- 청크 분석 하나가 끝날 때마다
- take 컷·업로드 하나가 끝날 때마다

갱신은 `status = 'analyzing'` 조건을 붙인다 — 스위퍼나 다른 전달이 이미 상태를 바꿨다면 건드리지 않는다. 갱신 실패는 경고 로그만 남기고 분석을 계속한다.

청크 하나나 take 하나가 1시간을 넘기는 일은 없다고 본다 (청크 분석은 2회 시도, 컷은 스트림 복사).

### 집기 (코드 리뷰 반영)

`run()`은 시작할 때 `UPDATE sessions SET status = 'analyzing', analysis_error = NULL, updated_at = now WHERE id = ? AND (status = 'analyzing' OR (status = 'failed' AND analysis_error = <스위퍼 문구>)) RETURNING`으로 세션을 집는다. 0행이면 무시한다.

- 받은 순간 `updatedAt`이 새로워진다. 큐에서 1시간 가까이 기다린 세션을 다운로드 도중에 스위퍼가 실패 처리하는 일이 없다.
- 스위퍼가 이미 실패 처리한 세션도 되살린다. 메시지가 도착했다는 것은 멈춘 게 아니라 큐에서 기다렸다는 뜻이다 — 워커가 1시간 넘게 내려가 있었거나 큐가 밀린 경우다. 다시 큐에 넣는 자동 재시도(비목표)와는 다르다. 이미 큐에 있던 메시지를 버리지 않을 뿐이다.
- 다른 이유로 `failed`인 세션은 되살리지 않는다.

### 스위퍼

`apps/api/src/worker/session-sweeper.service.ts`의 `SessionSweeperService`.

`sweepOnce(now)`:

1. `status = 'analyzing' AND updated_at < now - ANALYSIS_STALE_MS`인 세션을 `failed`로 바꾸고 id를 돌려받는다. 한 문장의 조건부 UPDATE … RETURNING이다.
2. `failed`인데 예약이 `reserved`로 남은 세션을 모두 찾아 `BillingChargeService.refund(sessionId, { onlyIfSessionFailed: true })`를 부른다. 방금 실패 처리한 세션뿐 아니라 지난 회차나 워커 실패 경로에서 환불이 실패해 남은 것도 잡힌다 — 환불은 매 회차 재시도된다 (코드 리뷰 반영).
3. 환불이 실패하면 오류 로그를 남기고 다음 세션으로 넘어간다.

`onlyIfSessionFailed`는 예약 행을 잠근 뒤 세션이 `failed`인지 확인한다. 그 사이 사용자가 retry해 새 실행이 예약을 이어 쓰고 있다면 건드리지 않는다.

`analysisError`는 "분석이 오래 멈춰 있어 중단했어요. 다시 시도해 주세요."

기준 시간은 `sessions.service.ts`의 `ANALYSIS_STALE_MS`(1시간)를 그대로 쓴다 — 수동 retry 허용 기준과 자동 실패 기준이 같아야 한다.

### 실행

`worker.main.ts`가 컨슈머를 시작하기 전에 스위퍼를 시작한다. 시작 직후 한 번, 그 뒤 5분마다 `sweepOnce`를 부른다. 한 번의 실행이 실패해도 다음 주기는 돈다. 종료 시 타이머를 정리한다.

워커가 여러 대여도 안전하다 — 조건부 UPDATE가 세션마다 한 워커만 통과시키고 환불은 멱등이다.

### 경합

| 상황 | 결과 |
|---|---|
| 워커가 먼저 `ready`로 커밋 | 스위퍼의 UPDATE가 0행. 아무 일도 없다 |
| 스위퍼가 먼저 `failed`로 변경 | 워커의 마무리 트랜잭션이 `StaleSessionError`로 take insert와 charge commit까지 롤백한다. 스윕 시점에 있던 예약은 스위퍼가 환불했고, 그 뒤에 워커가 건 예약은 `StaleSessionError` 분기가 환불한다. 둘 다 빠져도 다음 스윕이 잡는다 |
| 스위퍼가 실패 처리한 뒤 큐에 남아 있던 메시지가 도착 | `run()`이 세션을 되살려 분석한다 |
| 스위퍼가 실패 처리 → 사용자가 retry → 큐에 있던 원래 메시지도 도착 | 메시지가 둘이다. 먼저 온 쪽이 분석하고, 나중 것은 `ready`를 보고 무시한다 (워커 1대 기준) |
| 워커가 올려 둔 take 객체 | 다음 retry의 `resetTakes`가 접두어 전체를 지운다 |

## 알려진 한계

- 다른 분석 뒤에서 1시간 넘게 대기한 세션(또는 워커가 1시간 넘게 내려가 있던 동안 올라온 세션)은 잠시 `failed`로 보인다. 메시지가 도착하면 자동으로 되살아나 분석되므로 결과는 잃지 않지만, 그 사이 앱에는 실패로 표시된다. 근본 해결은 워커 증설이나 큐 분리와 함께 한다.
- R2 다운로드·업로드에 요청 타임아웃이 없다. 워커가 살아 있는 채 R2 호출에서 1시간 넘게 매달리면 스위퍼가 실패 처리·환불하고, 그 뒤 사용자가 retry한 상태에서 매달려 있던 실행이 끝나면 차감 없이 `ready`가 될 수 있다. 백로그에 남긴다.

## 테스트

- 단위: 스위퍼가 실패 처리한 세션마다 환불을 부르는지, 환불 하나가 실패해도 나머지를 처리하는지.
- 실 Postgres e2e: 조건절 검증 — 오래된 `analyzing`만 바뀌고, 최근 `analyzing`·`ready`·`failed`·`waiting_for_time`·`uploading`은 그대로인지. 예약이 있던 세션의 시간이 밴드로 돌아오는지.
- 분석 서비스: 청크·take마다 `updatedAt` 갱신이 일어나는지.
- 분석 서비스 × 스위퍼 e2e (`test/session-analysis-sweeper.e2e-spec.ts`): 받은 뒤에는 스윕에 걸리지 않는지, 실패 처리된 세션이 되살아나는지, 다른 `failed`는 집지 않는지, 분석 도중 실패 처리되면 예약이 돌아오는지.
