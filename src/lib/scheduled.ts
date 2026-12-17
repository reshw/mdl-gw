"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getIdToken } from "firebase/auth";
import { auth } from "@/lib/firebase";
import { saveSentMail } from "@/lib/mail";

// 예약 발송의 브라우저 쪽. 데이터는 /api/scheduled 로만 다룬다(lib/scheduled-mail).

export interface ScheduledItem {
  id: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  html: string;
  attachments: { id: string; name: string; size: number }[];
  sendAt: number;
  status: "pending" | "sending" | "queued" | "sent" | "failed";
  error?: string;
  sent?: { to: string; cc?: string; bcc?: string; text: string; html: string; attachmentNames: string[]; links: { id: string; name: string; size: number; contentType: string; url: string; expiresAt: number }[]; trackId: string; at: string };
}

export async function scheduledFetch(path: string, method: "GET" | "POST" | "PUT" | "DELETE", body?: unknown) {
  const token = await getIdToken(auth.currentUser!);
  const res = await fetch(`/api/scheduled${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `서버 오류 (${res.status})`);
  return data;
}

export function formatSendAt(ms: number): string {
  return new Date(ms).toLocaleString("ko-KR", { month: "long", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" });
}

/** <input type="datetime-local"> 값(기기 현지 시각) */
export function toLocalInput(ms: number): string {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function useScheduledMails(mailEmail: string | null, dbReady: boolean) {
  const [items, setItems] = useState<ScheduledItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recording = useRef(new Set<string>());

  const refresh = useCallback(async () => {
    if (!mailEmail || !dbReady || !auth.currentUser) return;
    try {
      const data = await scheduledFetch("", "GET");
      const all = data.items as ScheduledItem[];
      setItems(all.filter((i) => i.status !== "sent"));
      setLoaded(true);
      setError(null);
      // 서버가 메일함에 쓸 수 없는 테넌트(SMTP·개인 Firestore)는 여기서 보낸편지함에 남긴다.
      for (const i of all) {
        if (i.status !== "sent" || !i.sent || recording.current.has(i.id)) continue;
        recording.current.add(i.id);
        try {
          await saveSentMail({
            ...i.sent, from: mailEmail, subject: i.subject, id: i.id, sentAt: i.sent.at,
          });
          await scheduledFetch(`/${i.id}`, "DELETE");
        } finally {
          recording.current.delete(i.id);
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [mailEmail, dbReady]);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 60_000);
    return () => clearInterval(t);
  }, [refresh]);

  return { items, loaded, error, refresh };
}
