import type { TakeComment } from "@bandapp/types";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { useTheme } from "@/theme";
import { AppText, BottomSheet, SheetRow } from "@/ui";

/**
 * 본인 코멘트의 "···" 시트 — 인용문 한 줄 아래 Edit / Delete (디자인 "Take Feedback").
 * comment가 null이면 닫힌 상태.
 */
export function CommentActionSheet({
  comment,
  onClose,
  onEdit,
  onDelete,
}: {
  comment: TakeComment | null;
  onClose: () => void;
  onEdit: (comment: TakeComment) => void;
  onDelete: (comment: TakeComment) => void;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const isReply = comment !== null && comment.parentId !== null;
  return (
    <BottomSheet visible={comment !== null} onClose={onClose}>
      {comment ? (
        <>
          <View style={{ paddingHorizontal: 12, paddingBottom: 10, marginBottom: 8, borderBottomWidth: 1, borderBottomColor: colors.border }}>
            <AppText variant="caption" numberOfLines={1}>
              {`"${comment.text}"`}
            </AppText>
          </View>
          <SheetRow title={t(isReply ? "takes.comment.editReply" : "takes.comment.editComment")} onPress={() => onEdit(comment)} />
          <SheetRow title={t(isReply ? "takes.comment.deleteReply" : "takes.comment.deleteComment")} danger onPress={() => onDelete(comment)} />
        </>
      ) : null}
    </BottomSheet>
  );
}
