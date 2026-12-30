import type { Session } from "@bandapp/types";
import { useRouter } from "expo-router";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { SectionList, View } from "react-native";
import { useApi } from "@/api";
import { NoTimeSheet } from "@/features/billing/NoTimeSheet";
import { BandSwitchSheet } from "@/features/band/BandSwitchSheet";
import { useCurrentBand } from "@/features/band/useCurrentBand";
import { inFlightUploads } from "@/features/upload/inFlightUploads";
import { usePendingUploadIds } from "@/features/upload/usePendingUploadIds";
import { monthLabel } from "@/lib/time";
import { space, useTheme } from "@/theme";
import { AppText, Chip, MonoLabel, Screen, useToast } from "@/ui";
import { SessionRow } from "./SessionRow";
import { useSessions } from "./useSessions";
import { useSessionsPolling } from "./useSessionsPolling";

export function SessionsScreen() {
  const { band } = useCurrentBand();
  const { data: sessions, reload } = useSessions(band?.id);
  useSessionsPolling(sessions, reload);
  const pendingIds = usePendingUploadIds(sessions);
  const [bandsOpen, setBandsOpen] = useState(false);
  const [noTime, setNoTime] = useState<Session | null>(null);
  const router = useRouter();
  const api = useApi();
  const toast = useToast();
  const { t } = useTranslation();
  const { colors } = useTheme();

  const sections = useMemo(() => {
    const groups = new Map<string, Session[]>();
    for (const s of sessions ?? []) {
      const key = monthLabel(s.startedAt);
      const list = groups.get(key) ?? [];
      list.push(s);
      groups.set(key, list);
    }
    return [...groups.entries()].map(([title, data]) => ({ title, data }));
  }, [sessions]);

  const onRowPress = (s: Session) => {
    if (s.status === "ready") router.push(`/session/${s.id}`);
    else if (s.status === "waiting_for_time") setNoTime(s);
    else if (s.status === "failed")
      void api.sessions.retryAnalysis(s.id).catch(() => toast.show(t("errors.generic")));
    else if (s.status === "uploading") {
      // 로컬 레코드가 있으면 이어 올린다. 없고 지금 이 프로세스에서 실제로 업로드 중이면(finding A)
      // 새 요청을 또 시작하지 않고 안내만 한다. 둘 다 아니면 다른 기기에서 시작한 업로드다.
      if (pendingIds.has(s.id)) router.push({ pathname: "/processing", params: { sessionId: s.id } });
      else if (inFlightUploads.has(s.id)) toast.show(t("sessions.uploadRunning"));
      else toast.show(t("sessions.uploadElsewhere"));
    } else toast.show(t("sessions.stillFinding"));
  };

  return (
    <Screen>
      <View style={{ paddingHorizontal: space.screenX, paddingBottom: 10, gap: 8 }}>
        <Chip
          size="lg"
          mono
          label={band?.name ?? ""}
          trailing={<AppText style={{ fontSize: 8, color: colors.textFaint }}>▼</AppText>}
          onPress={() => setBandsOpen(true)}
        />
        <AppText variant="titleXL">{t("sessions.title")}</AppText>
      </View>
      <SectionList
        sections={sections}
        keyExtractor={(s) => s.id}
        contentContainerStyle={{ paddingHorizontal: space.screenX, paddingBottom: 160 }}
        renderSectionHeader={({ section }) => (
          <MonoLabel style={{ paddingTop: 14, paddingBottom: 4 }}>{section.title}</MonoLabel>
        )}
        renderItem={({ item }) => (
          <SessionRow session={item} resumable={pendingIds.has(item.id)} onPress={() => onRowPress(item)} />
        )}
        stickySectionHeadersEnabled={false}
        ListEmptyComponent={
          // 불러오기 전(undefined)에는 비워 둔다 — 목록이 있는 밴드에서 빈 상태가 깜빡이지 않게.
          // 모양은 알림함의 빈 상태(디자인 Notification sheet)를 그대로 따른다
          sessions && sessions.length === 0 ? (
            <View style={{ paddingVertical: 80, paddingHorizontal: 20, alignItems: "center", gap: 8 }}>
              <AppText style={{ fontSize: 16, fontWeight: "600", color: colors.text }}>{t("sessions.emptyTitle")}</AppText>
              <AppText style={{ fontSize: 14, lineHeight: 21, color: colors.textMuted, textAlign: "center" }}>
                {t("sessions.emptyBody")}
              </AppText>
            </View>
          ) : null
        }
      />
      <BandSwitchSheet visible={bandsOpen} onClose={() => setBandsOpen(false)} />
      <NoTimeSheet session={noTime} bandName={band?.name ?? ""} onClose={() => setNoTime(null)} />
    </Screen>
  );
}
