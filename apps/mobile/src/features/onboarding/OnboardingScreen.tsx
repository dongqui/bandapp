import { useRouter } from "expo-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { KeyboardAvoidingView, TextInput, View } from "react-native";
import { useApi } from "@/api";
import { useCurrentBandContext } from "@/features/band/CurrentBandProvider";
import { parseInviteToken } from "@/features/invites/parseInviteToken";
import { radius, useTheme } from "@/theme";
import { AppText, PressableOpacity, Screen, useToast } from "@/ui";

type Mode = "menu" | "create" | "join";

export function OnboardingScreen() {
  const api = useApi();
  const router = useRouter();
  const toast = useToast();
  const { colors } = useTheme();
  const { t } = useTranslation();
  const { setCurrentBand, refreshBands } = useCurrentBandContext();
  const [mode, setMode] = useState<Mode>("menu");
  const [name, setName] = useState("");
  const [inviteInput, setInviteInput] = useState("");
  const [busy, setBusy] = useState(false);

  async function createBand() {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const band = await api.bands.create(trimmed);
      setCurrentBand(band.id);
      await refreshBands(); // bandGate가 새 밴드를 보고 온보딩으로 되돌리지 않도록 리스트를 먼저 갱신
      router.replace("/");
    } catch {
      toast.show(t("onboarding.createFailed"));
    } finally {
      setBusy(false);
    }
  }

  function openInvite() {
    const token = parseInviteToken(inviteInput);
    if (!token) {
      toast.show(t("onboarding.invalidInvite"));
      return;
    }
    router.push(`/invite/${token}`);
  }

  return (
    <Screen>
      {/* edge-to-edge(Expo 57 기본)에서는 Android의 adjustResize가 동작하지 않아 키보드가 입력창을 덮는다 —
          iOS뿐 아니라 Android도 padding으로 직접 비켜야 한다 (react-native-edge-to-edge README) */}
      <KeyboardAvoidingView
        behavior="padding"
        style={{ flex: 1, justifyContent: "center", gap: 12, paddingHorizontal: 24 }}
      >
        {mode === "menu" && (
          <>
            <AppText variant="title">{t("onboarding.title")}</AppText>
            <View style={{ height: 20 }} />
            <PressableOpacity
              onPress={() => setMode("create")}
              style={{
                height: 48,
                borderRadius: radius.input,
                backgroundColor: colors.accent,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <AppText style={{ fontSize: 14, fontWeight: "600", color: colors.bg }}>
                {t("onboarding.create")}
              </AppText>
            </PressableOpacity>
            <PressableOpacity
              onPress={() => setMode("join")}
              style={{
                height: 48,
                borderRadius: radius.input,
                borderWidth: 1,
                borderColor: colors.borderStrong,
                backgroundColor: colors.surfaceRaised,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <AppText style={{ fontSize: 14, fontWeight: "600", color: colors.text }}>
                {t("onboarding.join")}
              </AppText>
            </PressableOpacity>
          </>
        )}
        {mode === "create" && (
          <>
            <PressableOpacity onPress={() => setMode("menu")} style={{ alignSelf: "flex-start" }}>
              <AppText variant="caption">{t("onboarding.back")}</AppText>
            </PressableOpacity>
            <AppText variant="title">{t("onboarding.nameTitle")}</AppText>
            <TextInput
              value={name}
              onChangeText={setName}
              onSubmitEditing={createBand}
              placeholder="FRIDAY NIGHT"
              placeholderTextColor={colors.textFaint}
              autoFocus
              style={{
                backgroundColor: colors.surface,
                borderWidth: 1,
                borderColor: colors.borderStrong,
                borderRadius: radius.input,
                paddingVertical: 11,
                paddingHorizontal: 14,
                color: colors.text,
                fontSize: 14,
              }}
            />
            <PressableOpacity
              onPress={createBand}
              disabled={busy}
              style={{
                height: 48,
                borderRadius: radius.input,
                backgroundColor: colors.accent,
                alignItems: "center",
                justifyContent: "center",
                opacity: busy ? 0.6 : 1,
              }}
            >
              <AppText style={{ fontSize: 14, fontWeight: "600", color: colors.bg }}>
                {t("onboarding.createSubmit")}
              </AppText>
            </PressableOpacity>
          </>
        )}
        {mode === "join" && (
          <>
            <PressableOpacity onPress={() => setMode("menu")} style={{ alignSelf: "flex-start" }}>
              <AppText variant="caption">{t("onboarding.back")}</AppText>
            </PressableOpacity>
            <AppText variant="title">{t("onboarding.inviteTitle")}</AppText>
            <TextInput
              value={inviteInput}
              onChangeText={setInviteInput}
              onSubmitEditing={openInvite}
              placeholder="https://bandapp.app/invite/..."
              placeholderTextColor={colors.textFaint}
              autoFocus
              style={{
                backgroundColor: colors.surface,
                borderWidth: 1,
                borderColor: colors.borderStrong,
                borderRadius: radius.input,
                paddingVertical: 11,
                paddingHorizontal: 14,
                color: colors.text,
                fontSize: 14,
              }}
            />
            <PressableOpacity
              onPress={openInvite}
              style={{
                height: 48,
                borderRadius: radius.input,
                backgroundColor: colors.accent,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <AppText style={{ fontSize: 14, fontWeight: "600", color: colors.bg }}>
                {t("onboarding.joinSubmit")}
              </AppText>
            </PressableOpacity>
          </>
        )}
      </KeyboardAvoidingView>
    </Screen>
  );
}
