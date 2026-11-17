# 분석 원가 측정 설계

- 날짜: 2026-11-18
- 이슈: [PL-3](../../issues/2026-11-17-pre-launch.md)
- 범위: 분석 한 번에 든 Gemini 토큰과 워커 실행 시간을 기록한다. 실제 측정과 가격 확정은 이 기록을 가지고 따로 한다.

## 배경

결제 정책의 가격과 무료 시간은 원가를 재기 전의 추정값이다. 지금까지 Gemini 응답에서 `text`만 읽고 토큰 사용량은 버렸고, 워커가 세션 하나에 얼마나 오래 도는지도 남지 않았다.

## 접근

| 안 | 내용 | 판단 |
|---|---|---|
| A | `sessions`에 토큰 컬럼을 더한다 | retry하면 앞 실행의 비용이 덮어써져, 실제 나간 돈보다 적게 집계된다 |
| **B** | 실행 한 번마다 `analysis_runs`에 한 행을 남긴다 | **채택.** 실패·재시도·버려진 실행까지 그대로 합산된다 |
| C | Gemini 호출마다 한 행 | 청크 단위 분석이 필요해지면 그때 한다. 지금은 로그로 충분하다 |

## 설계

### 토큰 읽기

`GeminiService.analyzeFile(path, onUsage?)`. Gemini가 응답을 돌려준 호출마다 `onUsage`를 한 번 부른다.

- 응답이 비었거나 JSON 파싱에 실패해도 부른다 — 토큰은 이미 쓰였다.
- 업로드 실패나 타임아웃처럼 응답이 없으면 부르지 않는다. 이 경우 실제로 과금됐는지 알 수 없어 0으로 둔다.
- 같은 내용을 청크마다 로그로 남긴다: `usage <파일>: input N (audio N), output N, thoughts N`.

`usageMetadata`에서 읽는 값:

| 필드 | 출처 |
|---|---|
| `inputTokens` | `promptTokenCount` |
| `audioInputTokens` | `promptTokensDetails` 중 `modality = AUDIO`의 합. 오디오 입력은 텍스트와 단가가 다르다 |
| `outputTokens` | `candidatesTokenCount` |
| `thoughtsTokens` | `thoughtsTokenCount`. 출력 단가로 과금된다 |

### 실행 기록

`analysis_runs` (마이그레이션 `0014_analysis_runs.sql`). 워커가 세션을 집은 실행마다 끝날 때 한 행을 넣는다.

| 컬럼 | 내용 |
|---|---|
| `session_id` | 세션이 지워지면 null이 되고 행은 남는다 (PL-2 세션 삭제 대비) |
| `model` | 실행을 시작할 때 읽은 모델 |
| `outcome` | `ready` / `failed` / `waiting_for_time` / `stale`(다른 전달이나 스위퍼가 먼저 처리해 결과를 버림) |
| `audio_ms` | 녹음 길이. 길이를 재기 전에 실패하면 null |
| `chunk_count` | 계획한 청크 수 |
| `gemini_calls` | 응답을 돌려준 호출 수. 청크 재시도를 포함한다 |
| `input_tokens`, `audio_input_tokens`, `output_tokens`, `thoughts_tokens` | 실행 전체 합계 |
| `wall_ms` | 세션을 집은 순간부터 끝날 때까지 |

기록이 실패하면 경고 로그만 남긴다. 분석 결과에는 영향을 주지 않는다.

집지 못한 메시지(이미 `ready`인 세션 등)와 녹음 정보가 없는 세션은 남기지 않는다.

## 측정 방법

로컬 워커로 길이가 다른 실제 합주 녹음을 5개 이상 돌린 뒤 집계한다.

```sql
SELECT model,
       count(*)                                   AS runs,
       round(sum(audio_ms) / 3600000.0, 2)        AS audio_hours,
       sum(input_tokens)                          AS input_tokens,
       sum(audio_input_tokens)                    AS audio_input_tokens,
       sum(output_tokens + thoughts_tokens)       AS billed_output_tokens,
       round(sum(wall_ms) / 3600000.0, 2)         AS worker_hours
FROM analysis_runs
WHERE audio_ms IS NOT NULL
GROUP BY model;
```

오디오 1시간당 원가 = (입력 토큰 × 입력 단가 + 출력·사고 토큰 × 출력 단가) ÷ 오디오 시간 + 워커 시간 × Fargate 단가 ÷ 오디오 시간 + R2 저장·전송. 단가는 측정 시점의 공식 요금표로 확인한다.

`outcome`을 가르지 않고 전부 더한다 — 실패한 실행의 비용도 원가다. 실패율이 원가에 얼마나 얹히는지는 `outcome`별로 따로 본다.

## 확인

- 실제 Gemini 호출 한 번으로 응답 모양을 확인했다 (2026-11-18, `gemini-3.8-flash`, 30초 합성 오디오): 입력 818 (오디오 751), 출력 5, 사고 90. 오디오는 초당 약 25토큰이다. 합성음 한 건이라 원가 근거로 쓰지는 않는다.

## 테스트

- Gemini 서비스: `usageMetadata`가 `onUsage`로 넘어가는지, 파싱 실패에도 넘어가는지, 없으면 부르지 않는지.
- 분석 서비스: `ready`·`failed`·`waiting_for_time`·`stale` 각각 한 행이 남고 토큰이 합산되는지, 기록 실패가 분석을 깨지 않는지.
- 실 Postgres e2e: 행이 실제로 들어가고, 세션을 지워도 남는지.
