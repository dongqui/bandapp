import type { ReactNode } from "react";
import { KeyboardAvoidingView, Modal, Pressable, View } from "react-native";
import { radius, space, useTheme } from "@/theme";
import { AppText } from "./AppText";

export function BottomSheet({
  visible,
  onClose,
  title,
  subtitle,
  children,
}: {
  visible: boolean;
  onClose: () => void;
  title?: string;
  subtitle?: string;
  children: ReactNode;
}) {
  const { colors } = useTheme();
  return (
    <Modal transparent visible={visible} animationType="fade" onRequestClose={onClose}>
      <Pressable style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.55)" }} onPress={onClose} />
      {/* edge-to-edge(Expo 57 기본)에서는 Android의 adjustResize가 동작하지 않아 키보드가 시트를 덮는다 —
          iOS뿐 아니라 Android도 padding으로 직접 비켜야 한다 (OnboardingScreen과 같은 이유) */}
      <KeyboardAvoidingView behavior="padding">
        <View
          style={{
            backgroundColor: colors.surface,
            borderTopLeftRadius: radius.sheet,
            borderTopRightRadius: radius.sheet,
            paddingTop: space.sheetTop,
            paddingHorizontal: space.sheetX,
            paddingBottom: space.sheetBottom,
          }}
        >
          <View
            style={{
              width: 36,
              height: 4,
              borderRadius: 2,
              backgroundColor: colors.borderStronger,
              alignSelf: "center",
              marginBottom: 18,
            }}
          />
          {title ? (
            <AppText variant="sheetTitle" style={{ paddingHorizontal: 8, paddingBottom: subtitle ? 0 : 12 }}>
              {title}
            </AppText>
          ) : null}
          {subtitle ? (
            <AppText variant="caption" style={{ paddingHorizontal: 8, paddingTop: 4, paddingBottom: 12 }}>
              {subtitle}
            </AppText>
          ) : null}
          {children}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
