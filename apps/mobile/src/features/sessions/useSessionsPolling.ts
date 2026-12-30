import type { Session } from "@bandapp/types";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect } from "react";

const POLL_MS = 5000;

/**
 * 세션 목록은 클라이언트가 직접 바꾼 것만 알아챈다(api.subscribe) — 분석이 끝나는 건 서버에서 일어나는 일이라
 * 목록이 "테이크를 찾는 중…"에 멈춰 있었다. 그래서 (1) 화면으로 돌아올 때마다 다시 읽고,
 * (2) 아직 끝나지 않은 세션(업로드·분석 중)이 있는 동안은 5초마다 다시 읽는다. 다 끝나면 멈춘다.
 * useTakesPolling과 같은 방식.
 */
export function useSessionsPolling(sessions: Session[] | undefined, reload: () => void): void {
  useFocusEffect(
    useCallback(() => {
      reload();
    }, [reload]),
  );
  const pending = (sessions ?? []).some((s) => s.status === "uploading" || s.status === "analyzing");
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(reload, POLL_MS);
    return () => clearInterval(t);
  }, [pending, reload]);
}
