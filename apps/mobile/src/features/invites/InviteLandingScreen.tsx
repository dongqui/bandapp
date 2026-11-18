import type { InvitePreview } from "@bandapp/types";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { useApi } from "@/api";
import { useAuth } from "@/features/auth/AuthProvider";
import { useCurrentBandContext } from "@/features/band/CurrentBandProvider";
import { AppText, PressableOpacity, Screen, useToast } from "@/ui";
import { savePendingInviteToken } from "./pendingInvite";

export function InviteLandingScreen() {
  const { token } = useLocalSearchParams<{ token: string }>();
  const api = useApi();
  const router = useRouter();
  const toast = useToast();
  const { t } = useTranslation();
  const { state } = useAuth();
  const { setCurrentBand, refreshBands } = useCurrentBandContext();
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [joining, setJoining] = useState(false);
  const [alreadyMember, setAlreadyMember] = useState(false);
  const [joinedBandId, setJoinedBandId] = useState<string | null>(null);

  // useApiData는 오류를 상태로 노출하지 않으므로(콘솔 경고 후 data만 유지) 만료 안내(기획서 13장)를
  // 보여주려면 직접 로드해서 실패를 구분해야 한다.
  useEffect(() => {
    let cancelled = false;
    setPreview(null);
    setNotFound(false);
    api.invites
      .preview(token)
      .then((p) => {
        if (!cancelled) setPreview(p);
      })
      .catch(() => {
        if (!cancelled) setNotFound(true);
      });
    return () => {
      cancelled = true;
    };
  }, [api, token]);

  async function join() {
    if (state.status !== "authenticated") {
      // 로그인 후 원래 하려던 참가를 이어간다 (기획서 14장)
      await savePendingInviteToken(token);
      router.push("/login");
      return;
    }
    if (joining) return;
    setJoining(true);
    try {
      const result = await api.invites.join(token);
      setJoinedBandId(result.bandId);
      if (result.alreadyMember) {
        setAlreadyMember(true); // "이미 멤버예요" 상태로 전환 (기획서 15장)
        return;
      }
      setCurrentBand(result.bandId); // 참가한 밴드가 현재 밴드로 (기획서 14장)
      await refreshBands(); // bandGate가 새 밴드를 보고 온보딩으로 되돌리지 않도록 리스트를 먼저 갱신
      toast.show(preview ? t("invites.joined", { band: preview.band.name }) : t("invites.joinedFallback"));
      router.replace("/");
    } catch {
      toast.show(t("invites.joinFailed"));
    } finally {
      setJoining(false);
    }
  }

  if (notFound) {
    return (
      <Screen>
        <View style={{ flex: 1, justifyContent: "center", gap: 12, paddingHorizontal: 24 }}>
          <AppText>{t("invites.notFound")}</AppText>
        </View>
      </Screen>
    );
  }
  if (!preview) return <Screen>{null}</Screen>; // 로딩

  return (
    <Screen>
      <View style={{ flex: 1, justifyContent: "center", gap: 12, paddingHorizontal: 24 }}>
        <AppText variant="title">{preview.band.name}</AppText>
        {alreadyMember ? (
          <>
            <AppText>{t("invites.alreadyMember", { band: preview.band.name })}</AppText>
            <PressableOpacity
              onPress={() => {
                if (joinedBandId) setCurrentBand(joinedBandId);
                router.replace("/");
              }}
            >
              <AppText>{t("invites.goToBand")}</AppText>
            </PressableOpacity>
          </>
        ) : (
          <>
            <AppText>
              {t("invites.invitedBy", {
                name: preview.invitedBy.displayName ?? t("invites.someone"),
                band: preview.band.name,
              })}
            </AppText>
            <AppText variant="caption">
              {preview.band.memberCount === 1
                ? t("invites.memberOne")
                : t("invites.membersMany", { n: preview.band.memberCount })}
            </AppText>
            {state.status !== "authenticated" && (
              <AppText variant="caption">{t("invites.signInHint")}</AppText>
            )}
            <PressableOpacity onPress={join} disabled={joining}>
              <AppText>{state.status === "authenticated" ? t("invites.join") : t("invites.signInAndJoin")}</AppText>
            </PressableOpacity>
          </>
        )}
      </View>
    </Screen>
  );
}
