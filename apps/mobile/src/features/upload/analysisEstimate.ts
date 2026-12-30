/**
 * 분석이 대략 몇 분 걸릴지. 분석은 진행률을 알 수 없어서 녹음 길이로 어림한다.
 *
 * 2026-12-17 로컬 실측(analysis_runs.wall_ms): 15분 녹음 25초, 45분 녹음 81초 — 녹음 길이의 약 3%.
 * 큐 대기와 폴링 간격을 더해 넉넉히 잡는다(15초 + 4%). 표본이 두 건뿐이라 운영 데이터가 쌓이면 다시 맞출 것.
 * 사용자에게는 일찍 끝나는 쪽이 늦는 쪽보다 낫다 — 분 단위로 올림한다.
 */
const BASE_SEC = 15;
const PER_AUDIO_SEC = 0.04;

/** 녹음 길이를 모르면(0 이하) null — 화면은 예상 시간을 숨긴다. 1분 미만이면 0("1분 안에"). */
export function estimateAnalysisMinutes(durationSec: number): number | null {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return null;
  const sec = BASE_SEC + durationSec * PER_AUDIO_SEC;
  return sec < 60 ? 0 : Math.ceil(sec / 60);
}

/** 예상 시간이 지났는지 판단할 기준(초). 1분 미만 예상도 60초까지는 기다려 준다. */
export function estimateDeadlineSec(minutes: number): number {
  return Math.max(1, minutes) * 60;
}
