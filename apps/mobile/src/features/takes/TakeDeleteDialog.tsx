import type { Take } from "@bandapp/types";
import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "@/ui";

/**
 * "Delete {이름}?" 확인 (스펙 B 결정 6 — 남은 take의 번호는 그대로, 코멘트는 함께 삭제). 2026-10-02 디자인부터 제목에
 * 번호 대신 이름. 타임라인과 Take Feedback 둘 다 쓴다. take가 null이면 닫힌 상태.
 */
export function TakeDeleteDialog({ take, busy, onConfirm, onCancel }: { take: Take | null; busy: boolean; onConfirm: () => void; onCancel: () => void }) {
  const { t } = useTranslation();
  if (!take) return null;
  // 문장을 이어 붙이지 않고 코멘트 수에 따라 통문장 키를 고른다 (언어마다 어순이 다르다)
  const body =
    take.commentCount === 0
      ? t("takes.delete.body")
      : take.commentCount === 1
        ? t("takes.delete.bodyOneComment")
        : t("takes.delete.bodyComments", { n: take.commentCount });
  return (
    <ConfirmDialog
      visible
      title={t("takes.delete.title", { name: take.name })}
      body={body}
      primary={{ label: t("takes.delete.primary"), danger: true, onPress: onConfirm }}
      cancelLabel={t("common.cancel")}
      onCancel={() => (busy ? undefined : onCancel())}
      busy={busy}
    />
  );
}
