import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, View } from "react-native";
import { estimateAnalysisMinutes, estimateDeadlineSec } from "@/features/upload/analysisEstimate";
import { useUploadSession } from "@/features/upload/useUploadSession";
import type { ResumeParams, UploadParams } from "@/features/upload/useUploadSession";
import { fmtDuration } from "@/lib/time";
import { useTheme } from "@/theme";
import { AppText, Chip, MonoLabel, ProgressBar, Screen, useToast } from "@/ui";

export function ProcessingScreen() {
  const raw = useLocalSearchParams<{ sessionId?: string; fileUri?: string; source?: "recording" | "import"; startedAt?: string; durationMs?: string }>();
  const params = useMemo<UploadParams | ResumeParams | null>(
    () =>
      raw.sessionId
        ? { sessionId: raw.sessionId }
        : raw.fileUri
          ? { fileUri: raw.fileUri, source: raw.source ?? "import", startedAt: raw.startedAt ?? "", durationMs: raw.durationMs ? Number(raw.durationMs) : undefined }
          : null,
    [raw.sessionId, raw.fileUri, raw.source, raw.startedAt, raw.durationMs],
  );
  const resuming = params !== null && "sessionId" in params;
  const { phase, progress, session, error, retry, retryable } = useUploadSession(params);
  const router = useRouter();
  const { colors } = useTheme();
  const toast = useToast();
  const { t } = useTranslation();

  // 분석 시간이 모자라 멈췄으면 세션 목록으로 — 거기서 세션을 누르면 B03 시트가 뜬다
  useEffect(() => {
    if (phase !== "waiting") return;
    router.replace("/");
    toast.show(t("billing.b03.uploadWaitingToast"));
  }, [phase, router, toast, t]);

  useEffect(() => {
    if (phase !== "ready" || !session) return;
    const t = setTimeout(() => router.replace(`/session/${session.id}`), 1100);
    return () => clearTimeout(t);
  }, [phase, session, router]);

  const durationSec = session?.durationSec || (params && !("sessionId" in params) && params.durationMs ? Math.round(params.durationMs / 1000) : 0);
  const uploading = phase === "idle" || phase === "uploading";
  const analyzing = phase === "analyzing";

  // 분석은 진행률을 알 수 없다 — 녹음 길이로 어림한 시간을 알려 주고, 그 시간이 지나면 문구를 바꾼다
  const estimateMin = estimateAnalysisMinutes(durationSec);
  const [overdue, setOverdue] = useState(false);
  useEffect(() => {
    setOverdue(false);
    if (!analyzing || estimateMin === null) return;
    const timer = setTimeout(() => setOverdue(true), estimateDeadlineSec(estimateMin) * 1000);
    return () => clearTimeout(timer);
  }, [analyzing, estimateMin]);

  // 막대·로딩 표시 아래 한 줄: 업로드는 퍼센트, 분석은 없음(제목이 이미 말한다), 끝나면 결과
  const caption = uploading
    ? phase === "uploading"
      ? t(resuming ? "processing.resuming" : "processing.uploading", { percent: Math.round(progress * 100) })
      : t("processing.preparing")
    : phase === "ready"
      ? t("processing.takesFound", { n: session?.takeCount ?? 0 })
      : phase === "failed"
        ? error
          ? t(`processing.error.${error}`)
          : t("processing.failed")
        : null;
  const estimate =
    estimateMin === null
      ? ""
      : overdue
        ? t("processing.estimateOverdue")
        : estimateMin === 0
          ? t("processing.estimateUnderMinute")
          : t("processing.estimateMinutes", { n: estimateMin });
  // 두 단계가 같은 자리에 같은 모양으로 "지금 앱을 어떻게 해야 하는지"를 크게 알려 준다
  const notice = uploading
    ? { title: t("processing.keepOpenTitle"), body: t("processing.keepOpenBody") }
    : analyzing
      ? { title: t("processing.canCloseTitle"), body: [estimate, t("processing.canCloseBody")].filter(Boolean).join("\n") }
      : null;

  return (
    <Screen>
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 18, paddingHorizontal: 40 }}>
        <AppText variant="heading" style={{ textAlign: "center" }}>
          {t(uploading ? "processing.titleUpload" : "processing.title")}
        </AppText>
        <MonoLabel color={colors.textMuted} style={{ fontSize: 12, letterSpacing: 0 }}>
          {durationSec ? t("processing.recording", { duration: fmtDuration(durationSec) }) : t("processing.imported")}
        </MonoLabel>
        {/* 업로드는 실제 진행률 막대(0→100%), 분석은 진행률이 없으니 로딩 표시로 바꾼다 */}
        {uploading ? <ProgressBar progress={progress} /> : null}
        {analyzing ? <ActivityIndicator color={colors.accent} size="large" /> : null}
        {caption ? (
          <AppText variant="caption" color={phase === "ready" ? colors.accent : phase === "failed" ? colors.danger : colors.textMuted} style={{ minHeight: 18, textAlign: "center" }}>
            {caption}
          </AppText>
        ) : null}
        {notice ? (
          <View style={{ alignItems: "center", gap: 8, paddingTop: 10 }}>
            <AppText style={{ fontSize: 18, fontWeight: "600", color: colors.text, textAlign: "center" }}>{notice.title}</AppText>
            {/* 예상 시간은 서버가 녹음 길이를 알려 준 뒤에 붙는다 — 두 줄 높이를 잡아 두어 화면이 밀리지 않게 한다 */}
            <AppText style={{ fontSize: 14, lineHeight: 21, minHeight: 42, color: colors.textMuted, textAlign: "center" }}>{notice.body}</AppText>
          </View>
        ) : null}
        {phase === "failed" ? (
          retryable ? <Chip label={t("processing.tryAgain")} onPress={retry} /> : <Chip label={t("processing.backToSessions")} onPress={() => router.replace("/")} />
        ) : null}
      </View>
    </Screen>
  );
}
