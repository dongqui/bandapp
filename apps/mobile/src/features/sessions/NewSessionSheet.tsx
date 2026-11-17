import * as DocumentPicker from "expo-document-picker";
import { useRouter } from "expo-router";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { toLocalIso } from "@/lib/time";
import { font, useTheme } from "@/theme";
import { AppText, BottomSheet, IconCircle, SheetActionRow, useToast } from "@/ui";

const SUPPORTED_MIME_TYPES = ["audio/mp4", "audio/x-m4a", "audio/m4a"];

export function NewSessionSheet({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const router = useRouter();
  const { colors } = useTheme();
  const toast = useToast();
  const { t } = useTranslation();
  return (
    <BottomSheet visible={visible} onClose={onClose} title={t("sessions.new.title")}>
      <SheetActionRow
        icon={
          <IconCircle>
            <View style={{ width: 12, height: 12, borderRadius: 6, backgroundColor: colors.recording }} />
          </IconCircle>
        }
        title={t("sessions.new.record")}
        subtitle={t("sessions.new.recordSubtitle")}
        onPress={() => {
          onClose();
          router.push("/record");
        }}
      />
      <SheetActionRow
        icon={
          <IconCircle>
            <AppText style={{ fontFamily: font.mono, fontSize: 16, color: colors.textSecondary }}>↓</AppText>
          </IconCircle>
        }
        title={t("sessions.new.import")}
        subtitle={t("sessions.new.importSubtitle")}
        onPress={async () => {
          onClose();
          let picked;
          try {
            picked = await DocumentPicker.getDocumentAsync({
              type: SUPPORTED_MIME_TYPES,
              copyToCacheDirectory: true,
              multiple: false,
              // 파일 전체를 base64 문자열로 들고 오지 않게 한다 — 긴 녹음이면 그것만으로 메모리가 터진다
              base64: false,
            });
          } catch {
            toast.show(t("sessions.new.pickerFailed"));
            return;
          }
          if (picked.canceled || !picked.assets[0]) return;
          const asset = picked.assets[0];
          // 원본 wav/영상 가져오기는 백로그: 지금은 m4a만 허용한다
          if (asset.mimeType && !SUPPORTED_MIME_TYPES.includes(asset.mimeType)) {
            toast.show(t("sessions.new.unsupported"));
            return;
          }
          router.push({
            pathname: "/processing",
            params: { fileUri: asset.uri, source: "import", startedAt: toLocalIso(new Date()) },
          });
        }}
      />
    </BottomSheet>
  );
}
