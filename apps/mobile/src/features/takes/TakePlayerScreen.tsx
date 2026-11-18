import type { CommentTarget, Take, TakeComment } from "@bandapp/types";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FlatList, KeyboardAvoidingView, View } from "react-native";
import { useApi } from "@/api";
import { useAuth } from "@/features/auth/AuthProvider";
import { fmtClock, fmtDuration } from "@/lib/time";
import { space, useTheme } from "@/theme";
import { AppText, ConfirmDialog, MonoLabel, PlayerWaveform, PressableOpacity, Screen, useToast } from "@/ui";
import { CommentActionSheet } from "./CommentActionSheet";
import { CommentInput, type EditTarget, type ReplyTarget } from "./CommentInput";
import { CommentThread } from "./CommentThread";
import { TakeActionSheet } from "./TakeActionSheet";
import { TakeDeleteDialog } from "./TakeDeleteDialog";
import { TakeMoreButton } from "./TakeMoreButton";
import { TakeRenameSheet } from "./TakeRenameSheet";
import { groupThreads, type CommentThread as Thread } from "./threads";
import { useAudioSource } from "./useAudioUrl";
import { useComments } from "./useComments";
import { usePlayback } from "./usePlayback";
import { useSession } from "./useSession";
import { useTakes } from "./useTakes";

/** 디자인의 페이징 단위 — 코멘트 4개, 답글 3개씩 더 보기 */
const COMMENT_PAGE = 4;
const REPLY_PAGE = 3;
/** −/＋ 버튼이 재생 위치를 옮기는 폭 */
const NUDGE_SEC = 1;

interface ReplyState extends ReplyTarget {
  parentId: string;
}

/** 삭제 확인 본문 인용 — 디자인은 60자에서 자른다 */
function quote(text: string): string {
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}

export function TakePlayerScreen() {
  const { id, takeId, at } = useLocalSearchParams<{ id: string; takeId: string; at?: string }>();
  const { data: session } = useSession(id);
  const { data: takes, reload: reloadTakes } = useTakes(id);
  const router = useRouter();
  const api = useApi();
  const toast = useToast();
  const { colors } = useTheme();
  const { t } = useTranslation();
  const { state: authState } = useAuth();
  const meId = authState.status === "authenticated" ? authState.user.id : undefined;

  const isOriginal = takeId === "orig";
  const take = useMemo(() => {
    if (!session) return undefined;
    if (isOriginal) {
      return { id: "orig", name: t("takes.original"), durationSec: session.durationSec, peaks: session.peaks, audioStatus: "ready" as const };
    }
    const found = (takes ?? []).find((x) => x.id === takeId);
    return found ? { id: found.id, name: found.name, durationSec: found.durationSec, peaks: found.peaks, audioStatus: found.audioStatus } : undefined;
  }, [session, takes, takeId, isOriginal, t]);
  /** "···" 메뉴용 원본 Take — 원본 녹음에는 메뉴가 없다 (2026-10-02 디자인 takeCanEdit) */
  const fullTake = useMemo(() => (isOriginal ? null : ((takes ?? []).find((x) => x.id === takeId) ?? null)), [takes, takeId, isOriginal]);

  // 원본 녹음도 같은 목록·입력을 쓴다 — 대상만 다르다 (2026-09-09 스펙 결정 4, 8)
  const target: CommentTarget | undefined = !session || !take ? undefined : isOriginal ? { sessionId: session.id } : { takeId: take.id };
  const { data: comments, reload } = useComments(target);
  const { url, resolved: urlResolved } = useAudioSource(isOriginal ? "session" : "take", isOriginal ? session?.id : take?.id);
  const playback = usePlayback(take?.durationSec ?? 0, url);

  const threads = useMemo(() => groupThreads(comments ?? []), [comments]);
  const [shownThreads, setShownThreads] = useState(COMMENT_PAGE);
  // parentId → 보이는 답글 수. 없으면 접힌 상태. 답글을 보내면 전부 펼친다.
  const [shownReplies, setShownReplies] = useState<Record<string, number>>({});
  const [input, setInput] = useState("");
  const [replyTo, setReplyTo] = useState<ReplyState | null>(null);
  /** "···"로 연 코멘트 (시트) */
  const [actionTarget, setActionTarget] = useState<TakeComment | null>(null);
  /** 편집 중인 코멘트 — 입력창에 본문이 프리필된다 */
  const [editTarget, setEditTarget] = useState<TakeComment | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<TakeComment | null>(null);
  const [deleting, setDeleting] = useState(false);
  /** take "···" 시트 / 이름 변경 시트 / 삭제 확인 (2026-10-02 디자인) */
  const [takeAction, setTakeAction] = useState<Take | null>(null);
  const [renameTake, setRenameTake] = useState<Take | null>(null);
  const [confirmDeleteTake, setConfirmDeleteTake] = useState<Take | null>(null);
  const [deletingTake, setDeletingTake] = useState(false);

  const cancelEdit = useCallback(() => {
    setEditTarget(null);
    setInput("");
  }, []);
  // 편집을 시작하면 답글 모드는 끊는다 (디자인 caEdit)
  const startEdit = (c: TakeComment) => {
    setActionTarget(null);
    setReplyTo(null);
    setEditTarget(c);
    setInput(c.text);
  };
  const askDelete = (c: TakeComment) => {
    setActionTarget(null);
    setConfirmDelete(c);
  };
  const doDelete = () => {
    const c = confirmDelete;
    if (!c || deleting) return;
    setDeleting(true);
    void api.comments
      .remove(c.id)
      .then(() => {
        toast.show(t(c.parentId ? "takes.comment.replyDeleted" : "takes.comment.commentDeleted"));
        // 부모를 지우면 답글도 cascade로 사라진다 — 편집 중이던 답글도 정리
        if (editTarget?.id === c.id || editTarget?.parentId === c.id) cancelEdit();
        // 답글 대상이 지워진 부모였다면 답글 모드도 끊는다
        if (replyTo?.parentId === c.id) cancelReply();
        reload();
      })
      .catch(() => {
        toast.show(t("errors.generic"));
        reload();
      })
      .finally(() => {
        setDeleting(false);
        setConfirmDelete(null);
      });
  };
  // Edit take → 타임라인을 그 take가 선택된 채로 연다. 이 플레이어는 스택 아래에 남으니 소리는 멈춘다
  const editTake = (t: Take) => {
    setTakeAction(null);
    if (playback.playing) playback.toggle();
    router.push(`/session/${id}/timeline?take=${t.id}`);
  };
  const doDeleteTake = () => {
    const tk = confirmDeleteTake;
    if (!tk || deletingTake) return;
    setDeletingTake(true);
    void api.takes
      .remove(tk.id)
      .then(() => {
        toast.show(t("takes.delete.deleted", { name: tk.name }));
        // 이 화면의 take가 사라졌다 — 세션 상세로 (디자인 doDeleteTake)
        router.back();
      })
      .catch(() => toast.show(t("errors.generic")))
      .finally(() => {
        setDeletingTake(false);
        setConfirmDeleteTake(null);
      });
  };
  // 재생 중에는 200ms마다 재렌더되므로, 매번 새 객체를 만들면 입력창 포커스 effect가 계속 다시 돈다 —
  // editTarget이 실제로 바뀔 때만 새 객체를 만든다.
  const editing = useMemo<EditTarget | null>(
    () => (editTarget ? { isReply: editTarget.parentId !== null, onCancel: cancelEdit } : null),
    [editTarget, cancelEdit],
  );

  const cancelReply = () => {
    setReplyTo(null);
    setInput("");
  };
  const startReply = (thread: Thread, target: TakeComment) => {
    const parent = thread.comment;
    // 답글에 답하면 같은 스레드에 붙고 `@이름 `을 미리 채운다 — 부모 작성자 본인이면 생략 (스레드 스펙 결정 1)
    const mention = target.id !== parent.id && target.authorName !== parent.authorName;
    setEditTarget(null);
    setReplyTo({ parentId: parent.id, name: target.authorName, onCancel: cancelReply });
    setInput(mention ? `@${target.authorName} ` : "");
  };
  const showMoreReplies = (parentId: string) =>
    setShownReplies((s) => ({ ...s, [parentId]: (s[parentId] ?? 0) + REPLY_PAGE }));

  // 재생 실패는 소리가 안 나는 것 말고는 티가 안 난다 — 같은 에러로 토스트가 반복되지 않게
  // 마지막으로 보여준 값을 기억한다.
  const shownErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (!playback.error || playback.error === shownErrorRef.current) return;
    shownErrorRef.current = playback.error;
    toast.show(t("takes.player.playFailed"));
  }, [playback.error, toast, t]);

  // 이 대상의 코멘트를 "지금까지 봤다"로 기록 (2026-10-12 스펙 결정 13). 대상이 바뀔 때 한 번 —
  // markRead 뒤의 emit으로 코멘트 목록이 다시 로드되어도 targetKey는 그대로라 다시 돌지 않는다.
  const targetKey = target ? ("takeId" in target ? `take:${target.takeId}` : `session:${target.sessionId}`) : null;
  useEffect(() => {
    if (!target) return;
    api.comments.markRead(target).catch((e) => console.warn("markRead failed", e));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey, api]);

  // 알림에서 들어온 시점으로 한 번만 이동 — take 길이와 오디오 URL 조회, 플레이어 로드가 끝난 뒤.
  // Mock은 url이 없어 시뮬레이션(loaded=true)이고, 실서버는 URL이 오기 전까지 시뮬레이션 경로라
  // urlResolved를 기다리지 않으면 시뮬레이션에 seek하고 끝나 버린다. 네이티브는 로드 전 seekTo가
  // 무시될 수 있어 loaded도 기다린다.
  const seeked = useRef(false);
  useEffect(() => {
    const sec = at ? Number(at) : NaN;
    if (seeked.current || !take || !urlResolved || !playback.loaded || !Number.isFinite(sec)) return;
    seeked.current = true;
    playback.seekTo(Math.max(0, sec - 5)); // 코멘트 탭과 같은 5초 전 (디자인 pos)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at, take, urlResolved, playback.loaded]);

  if (!session || !take) return <Screen>{null}</Screen>;
  const sub = `${session.title} · ${isOriginal ? fmtDuration(take.durationSec) : fmtClock(take.durationSec)}`;
  const hiddenThreads = Math.max(0, threads.length - shownThreads);
  // 경계가 바뀌면 코멘트 시점이 take 밖으로 나갈 수 있다 — 타임라인 안으로 clamp (스펙 B 결정 2)
  const markers = threads.map((t) => Math.min(Math.max(0, t.comment.atSec), take.durationSec));

  const send = () => {
    const text = input.trim();
    if (!text || !target) return;
    if (editTarget) {
      const id = editTarget.id;
      setInput("");
      setEditTarget(null);
      void api.comments
        .update(id, { text })
        .then(() => reload())
        .catch(() => {
          toast.show(t("errors.generic"));
          reload();
        });
      return;
    }
    const parentId = replyTo?.parentId;
    setInput("");
    setReplyTo(null);
    // 새 코멘트가 화면 밖 페이지로 밀리지 않게 표시 범위를 넓혀 둔다
    if (parentId) setShownReplies((s) => ({ ...s, [parentId]: Number.POSITIVE_INFINITY }));
    else setShownThreads((n) => n + 1);
    const create = parentId
      ? api.comments.create(target, { parentId, text })
      : // 재생 위치가 실제 길이를 넘길 수 있다(디코딩된 길이가 메타데이터보다 길 때) — 타임라인 밖 코멘트를 막는다
        api.comments.create(target, { atSec: Math.min(playback.positionSec, take.durationSec), text });
    void create.then(() => reload()).catch(() => toast.show(t("errors.generic")));
  };

  return (
    <Screen>
      <KeyboardAvoidingView
        behavior="padding"
        style={{ flex: 1 }}
      >
        <View style={{ paddingHorizontal: space.sheetX, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <PressableOpacity
            onPress={() => router.back()}
            style={{ flexDirection: "row", alignItems: "center", gap: 6, alignSelf: "flex-start", padding: 8 }}
          >
            <AppText style={{ fontSize: 18, lineHeight: 20, color: colors.textMuted }}>‹</AppText>
            <AppText variant="body" color={colors.textMuted}>
              {t("takes.backSession")}
            </AppText>
          </PressableOpacity>
          {/* take 메뉴 (Edit / Rename / Delete) — 원본 녹음에는 없다 (2026-10-02 디자인) */}
          {fullTake ? <TakeMoreButton size={36} onPress={() => setTakeAction(fullTake)} style={{ marginRight: 8 }} /> : null}
        </View>
        <View style={{ paddingHorizontal: space.screenX, paddingTop: 4, paddingBottom: 10 }}>
          <AppText variant="heading">{take.name}</AppText>
          <AppText variant="caption" style={{ marginTop: 4 }}>
            {sub}
          </AppText>
          {/* 재컷 상태 (디자인 노트). updating이면 새 오디오가 아직 없어 재생을 막는다 (스펙 B 결정 3) */}
          {take.audioStatus === "updating" ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 7 }}>
              <View style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: colors.accent }} />
              <AppText style={{ fontSize: 12, color: colors.accent }}>{t("takes.player.updating")}</AppText>
            </View>
          ) : null}
          {take.audioStatus === "failed" ? (
            <AppText style={{ fontSize: 12, color: colors.danger, marginTop: 7 }}>{t("takes.player.audioFailed")}</AppText>
          ) : null}
        </View>
        <View style={{ paddingHorizontal: space.screenX, paddingTop: 18, paddingBottom: 8, alignItems: "center", gap: 16 }}>
          <PlayerWaveform
            peaks={take.peaks}
            durationSec={take.durationSec}
            positionSec={playback.positionSec}
            markers={markers}
            onSeek={(sec) => playback.seekTo(sec)}
          />
          {/* 피드백 시점 미세 조정 — 1초씩 앞뒤로. 재생 상태는 건드리지 않는다 */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <PressableOpacity
              onPress={() => playback.seekTo(playback.positionSec - NUDGE_SEC)}
              hitSlop={6}
              style={{ paddingVertical: 8, paddingHorizontal: 14 }}
            >
              <AppText style={{ fontSize: 16, lineHeight: 18, color: colors.textMuted }}>−</AppText>
            </PressableOpacity>
            <AppText variant="monoMeta">
              <AppText variant="monoMeta" color={colors.text}>
                {fmtClock(playback.positionSec)}
              </AppText>
              {` / ${fmtClock(take.durationSec)}`}
            </AppText>
            <PressableOpacity
              onPress={() => playback.seekTo(playback.positionSec + NUDGE_SEC)}
              hitSlop={6}
              style={{ paddingVertical: 8, paddingHorizontal: 14 }}
            >
              <AppText style={{ fontSize: 16, lineHeight: 18, color: colors.textMuted }}>＋</AppText>
            </PressableOpacity>
          </View>
          <PressableOpacity
            onPress={playback.toggle}
            disabled={take.audioStatus === "updating"}
            style={{
              width: 60,
              height: 60,
              borderRadius: 30,
              borderWidth: 1,
              borderColor: playback.playing ? colors.accent : colors.borderStronger,
              alignItems: "center",
              justifyContent: "center",
              opacity: take.audioStatus === "updating" ? 0.4 : 1,
            }}
          >
            {playback.playing ? (
              <View style={{ flexDirection: "row", gap: 5 }}>
                <View style={{ width: 5, height: 18, backgroundColor: colors.text, borderRadius: 1 }} />
                <View style={{ width: 5, height: 18, backgroundColor: colors.text, borderRadius: 1 }} />
              </View>
            ) : (
              <View
                style={{
                  width: 0,
                  height: 0,
                  borderTopWidth: 10,
                  borderBottomWidth: 10,
                  borderLeftWidth: 16,
                  borderTopColor: "transparent",
                  borderBottomColor: "transparent",
                  borderLeftColor: colors.text,
                  marginLeft: 4,
                }}
              />
            )}
          </PressableOpacity>
        </View>
        <FlatList
          data={threads.slice(0, shownThreads)}
          keyExtractor={(t) => t.comment.id}
          style={{ flex: 1 }}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingHorizontal: space.screenX, paddingTop: 10, paddingBottom: 16 }}
          ListHeaderComponent={<MonoLabel style={{ paddingTop: 8, paddingBottom: 2 }}>{t("takes.player.feedback")}</MonoLabel>}
          ListEmptyComponent={
            <AppText variant="caption" color={colors.textFaint} style={{ paddingVertical: 18 }}>
              {t("takes.player.empty")}
            </AppText>
          }
          ListFooterComponent={
            hiddenThreads > 0 ? (
              <PressableOpacity
                onPress={() => setShownThreads((n) => n + COMMENT_PAGE)}
                style={{ alignItems: "center", paddingTop: 14, paddingBottom: 6 }}
              >
                <AppText variant="caption">{t("takes.player.moreComments", { n: hiddenThreads })}</AppText>
              </PressableOpacity>
            ) : null
          }
          renderItem={({ item }) => (
            <CommentThread
              thread={item}
              shownReplies={shownReplies[item.comment.id] ?? 0}
              meId={meId}
              onSeek={() => playback.seekTo(Math.max(0, item.comment.atSec - 5), true)}
              onReply={(target) => startReply(item, target)}
              onActions={setActionTarget}
              onMoreReplies={() => showMoreReplies(item.comment.id)}
            />
          )}
        />
        <CommentInput
          value={input}
          onChangeText={setInput}
          replyingTo={replyTo}
          editing={editing}
          placeholder={replyTo ? t("takes.player.replyPlaceholder") : t("takes.player.feedbackPlaceholder", { time: fmtClock(playback.positionSec) })}
          onSubmit={send}
        />
      </KeyboardAvoidingView>
      <CommentActionSheet comment={actionTarget} onClose={() => setActionTarget(null)} onEdit={startEdit} onDelete={askDelete} />
      <TakeActionSheet
        take={takeAction}
        onClose={() => setTakeAction(null)}
        onEdit={editTake}
        onRename={(t) => {
          setTakeAction(null);
          setRenameTake(t);
        }}
        onDelete={(t) => {
          setTakeAction(null);
          setConfirmDeleteTake(t);
        }}
      />
      <TakeRenameSheet take={renameTake} onClose={() => setRenameTake(null)} onSaved={reloadTakes} />
      <TakeDeleteDialog take={confirmDeleteTake} busy={deletingTake} onConfirm={doDeleteTake} onCancel={() => setConfirmDeleteTake(null)} />
      {confirmDelete ? (
        <ConfirmDialog
          visible
          title={t(confirmDelete.parentId ? "takes.comment.deleteReplyTitle" : "takes.comment.deleteCommentTitle")}
          body={t("takes.comment.deleteBody", { quote: quote(confirmDelete.text) })}
          primary={{ label: t(confirmDelete.parentId ? "takes.comment.deleteReply" : "takes.comment.deleteComment"), danger: true, onPress: doDelete }}
          cancelLabel={t("common.cancel")}
          onCancel={() => (deleting ? undefined : setConfirmDelete(null))}
          busy={deleting}
        />
      ) : null}
    </Screen>
  );
}
