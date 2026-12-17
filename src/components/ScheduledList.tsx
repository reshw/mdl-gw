"use client";

import { useState } from "react";
import MailListSkeleton from "@/components/MailListSkeleton";
import { formatSendAt, scheduledFetch, type ScheduledItem } from "@/lib/scheduled";

interface Props {
  items: ScheduledItem[];
  loaded: boolean;
  error: string | null;
  onEdit: (item: ScheduledItem) => void;
  onChanged: () => Promise<void>;
}

const STATUS_LABEL: Partial<Record<ScheduledItem["status"], string>> = {
  sending: "발송 중",
  queued: "회사 PC 발송 대기",
  failed: "발송 실패",
};

export default function ScheduledList({ items, loaded, error, onEdit, onChanged }: Props) {
  const [busyId, setBusyId] = useState<string | null>(null);

  async function act(item: ScheduledItem, method: "POST" | "DELETE", confirmText: string) {
    if (!window.confirm(confirmText)) return;
    setBusyId(item.id);
    try {
      await scheduledFetch(`/${item.id}`, method);
    } catch (e) {
      window.alert(e instanceof Error ? e.message : String(e));
    } finally {
      await onChanged();
      setBusyId(null);
    }
  }

  if (error && !loaded) return <div className="px-4 py-8 text-sm text-red-500 text-center">예약 메일을 불러오지 못했습니다: {error}</div>;
  if (!loaded) return <MailListSkeleton rows={4} label="예약 메일함을 불러오는 중" />;
  if (items.length === 0) return <div className="flex items-center justify-center h-32 text-sm text-zinc-400">예약한 메일이 없습니다.</div>;

  return (
    <>
      {error && <div className="px-4 py-2 text-xs text-red-500">새로고침 실패: {error}</div>}
      {items.map((item) => {
        const editable = item.status === "pending" || item.status === "failed";
        return (
          <div key={item.id} className="border-b border-zinc-100 px-4 py-3 hover:bg-zinc-50">
            <button onClick={() => editable && onEdit(item)} disabled={!editable} className="w-full text-left min-w-0">
              <div className="flex items-center justify-between gap-2 mb-1">
                <span className="text-xs text-zinc-500 truncate">{item.to.join(", ")}</span>
                {STATUS_LABEL[item.status] && (
                  <span className={`shrink-0 text-[10px] rounded px-1 ${item.status === "failed" ? "text-red-700 bg-red-50" : "text-sky-700 bg-sky-50"}`}>
                    {STATUS_LABEL[item.status]}
                  </span>
                )}
              </div>
              <div className="text-sm truncate text-zinc-700">{item.subject}</div>
              <div className="text-xs text-zinc-400 mt-1">
                {formatSendAt(item.sendAt)} {item.status === "failed" ? "예약" : "발송 예정"}
                {item.attachments.length > 0 && ` · 첨부 ${item.attachments.length}개`}
              </div>
              {item.status === "failed" && item.error && <div className="text-xs text-red-500 mt-1 break-words">{item.error}</div>}
            </button>
            {editable && (
              <div className="flex gap-3 mt-2 text-xs">
                <button onClick={() => onEdit(item)} disabled={busyId === item.id} className="text-zinc-600 hover:text-zinc-900 disabled:opacity-40">수정</button>
                <button
                  onClick={() => act(item, "POST", `"${item.subject}" 메일을 지금 바로 보낼까요?`)}
                  disabled={busyId === item.id}
                  className="text-zinc-600 hover:text-zinc-900 disabled:opacity-40"
                >
                  {busyId === item.id ? "처리 중..." : "지금 보내기"}
                </button>
                <button
                  onClick={() => act(item, "DELETE", `"${item.subject}" 예약을 취소할까요? 작성한 내용은 삭제됩니다.`)}
                  disabled={busyId === item.id}
                  className="text-red-500 hover:text-red-700 disabled:opacity-40"
                >
                  예약 취소
                </button>
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
