import { AudioModule, RecordingPresets, setAudioModeAsync, useAudioRecorder, useAudioRecorderState } from "expo-audio";
import { useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { dbToUnit, pushLevel } from "@/lib/metering";
import { fmtClock, toLocalIso } from "@/lib/time";
import { useTheme } from "@/theme";
import { AppText, LIVE_BARS, LiveWaveform, MonoLabel, PressableOpacity, Screen, StatusDot, useToast } from "@/ui";

export function RecordingScreen() {
  // HIGH_QUALITY = .m4a, AAC, 44.1kHz, 2ch, 128kbps — 2026-09-04 스펙 결정 1과 일치한다.
  // isMeteringEnabled는 라이브 파형용(2026-10-12 스펙). 프리셋 기본값은 false라 명시해야 state.metering이 채워진다.
  const recorder = useAudioRecorder({ ...RecordingPresets.HIGH_QUALITY, isMeteringEnabled: true });
  const state = useAudioRecorderState(recorder, 200);
  const router = useRouter();
  const toast = useToast();
  const { t } = useTranslation();
  const { colors } = useTheme();
  const [ready, setReady] = useState(false);
  const startedAtRef = useRef<Date | null>(null);
  const stoppingRef = useRef(false);
  const [levels, setLevels] = useState<number[]>([]);

  // useAudioRecorderState가 200ms마다 리렌더를 일으키므로 그 틱에서 레벨을 쌓는다 (별도 타이머 없음).
  // 의존성을 durationMillis로 둔 이유: metering 값이 같아도 틱마다 한 칸씩 흘러가야 한다.
  // ready 전(PREPARING)에는 쌓지 않아 평평한 플레이스홀더로 남긴다.
  useEffect(() => {
    if (!ready) return;
    setLevels((prev) => pushLevel(prev, dbToUnit(state.metering), LIVE_BARS));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, state.durationMillis]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const permission = await AudioModule.requestRecordingPermissionsAsync();
      if (!permission.granted) {
        toast.show(t("recording.micDenied"));
        router.back();
        return;
      }
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      await recorder.prepareToRecordAsync();
      if (cancelled) return;
      startedAtRef.current = new Date();
      recorder.record();
      setReady(true);
    })().catch(() => {
      toast.show(t("recording.startFailed"));
      router.back();
    });
    return () => {
      cancelled = true;
      // 녹음 화면이 언마운트될 때 녹음 중이면 중지
      if (recorder.isRecording) void recorder.stop().catch(() => undefined);
      // allowsRecording을 켠 채 두면 iOS 오디오 세션이 playAndRecord로 고정돼 재생 출력이
      // 달라지고(수화기 쪽으로 빠진다) 상태 표시줄의 마이크 표시도 남는다.
      void setAudioModeAsync({ allowsRecording: false }).catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const seconds = state.durationMillis / 1000;

  const stop = async () => {
    if (stoppingRef.current || !ready) return;
    stoppingRef.current = true;
    try {
      await recorder.stop();
      const uri = recorder.uri;
      if (!uri) throw new Error("no recording file");
      const durationMs = Math.max(1000, Math.round(state.durationMillis));
      router.replace({
        pathname: "/processing",
        params: {
          fileUri: uri,
          source: "recording",
          startedAt: toLocalIso(startedAtRef.current ?? new Date(Date.now() - durationMs)),
          durationMs: String(durationMs),
        },
      });
    } catch {
      stoppingRef.current = false;
      toast.show(t("recording.saveFailed"));
    }
  };

  return (
    <Screen>
      <MonoLabel style={{ textAlign: "center", letterSpacing: 2, paddingTop: 8 }}>{t("recording.header")}</MonoLabel>
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 30 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <StatusDot color={ready ? colors.recording : colors.textFaint} size={10} />
          <MonoLabel color={ready ? colors.recording : colors.textFaint} style={{ fontSize: 12, letterSpacing: 2.4 }}>
            {ready ? t("recording.rec") : t("recording.preparing")}
          </MonoLabel>
        </View>
        <AppText variant="monoTimer">{fmtClock(seconds)}</AppText>
        <LiveWaveform levels={levels} />
      </View>
      <View style={{ alignItems: "center", gap: 10, paddingBottom: 60 }}>
        <PressableOpacity
          onPress={() => void stop()}
          style={{ width: 72, height: 72, borderRadius: 36, borderWidth: 1, borderColor: colors.borderStronger, alignItems: "center", justifyContent: "center" }}
        >
          <View style={{ width: 22, height: 22, borderRadius: 4, backgroundColor: colors.recording }} />
        </PressableOpacity>
        <AppText variant="small">{t("recording.stop")}</AppText>
      </View>
    </Screen>
  );
}
