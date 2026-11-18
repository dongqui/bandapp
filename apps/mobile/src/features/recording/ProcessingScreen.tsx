import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { useUploadSession } from "@/features/upload/useUploadSession";
import type { ResumeParams, UploadParams } from "@/features/upload/useUploadSession";
import { fmtDuration } from "@/lib/time";
import { space, useTheme } from "@/theme";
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
  const bar = phase === "uploading" ? progress * 0.6 : phase === "analyzing" ? 0.6 + 0.35 * 0.5 : phase === "ready" ? 1 : progress * 0.6;
  const caption =
    phase === "uploading"
      ? t(resuming ? "processing.resuming" : "processing.uploading", { percent: Math.round(progress * 100) })
      : phase === "analyzing"
        ? t("processing.analyzing")
        : phase === "ready"
          ? t("processing.takesFound", { n: session?.takeCount ?? 0 })
          : phase === "failed"
            ? (error ? t(`processing.error.${error}`) : t("processing.failed"))
            : t("processing.preparing");

  return (
    <Screen>
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 18, paddingHorizontal: 40 }}>
        <AppText variant="heading" style={{ textAlign: "center" }}>
          {t("processing.title")}
        </AppText>
        <MonoLabel color={colors.textMuted} style={{ fontSize: 12, letterSpacing: 0 }}>
          {durationSec ? t("processing.recording", { duration: fmtDuration(durationSec) }) : t("processing.imported")}
        </MonoLabel>
        <ProgressBar progress={bar} />
        <AppText variant="caption" color={phase === "ready" ? colors.accent : phase === "failed" ? colors.danger : colors.textMuted} style={{ minHeight: 18, textAlign: "center" }}>
          {caption}
        </AppText>
        {phase === "failed" ? (
          retryable ? <Chip label={t("processing.tryAgain")} onPress={retry} /> : <Chip label={t("processing.backToSessions")} onPress={() => router.replace("/")} />
        ) : null}
      </View>
      <AppText variant="small" style={{ textAlign: "center", paddingHorizontal: space.screenX + 16, paddingBottom: 64, lineHeight: 18 }}>
        {phase === "idle" || phase === "uploading" ? t("processing.keepOpen") : t("processing.canClose")}
      </AppText>
    </Screen>
  );
}
