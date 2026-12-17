"use client";

// 회사 IMAP 중계(SMTP 모드 전용). 회사 PC의 EmailArchiver가 Firestore 요청을 받아 IMAP을 읽어 준다.
// 규약은 docs/imap-bridge.md 와 emailarchiver 저장소의 docs/imap-bridge-workorder.md 3장.
import { useCallback, useEffect, useRef, useState } from "react";
import { addDoc, collection, doc, getDoc, getDocs, onSnapshot } from "firebase/firestore";
import { getPersonalDb } from "@/lib/personal-db";
import type { Mail } from "@/lib/mail";

const REQUEST_TIMEOUT_MS = 30_000;
/** 이보다 최근에 받은 목록이 있으면 화면을 열 때 다시 요청하지 않는다. */
const LIST_FRESH_MS = 60_000;
/** 데몬은 60초마다 생존 표시를 남긴다. */
const DAEMON_ALIVE_MS = 3 * 60_000;

interface ListItem {
  id: string;
  uid: number;
  /** 폴더마다 uid 체계가 달라서 항목별로 받는다. */
  folder?: string;
  uidValidity?: number;
  from?: string;
  to?: string;
  cc?: string;
  subject?: string;
  date: string;
  read?: boolean;
  hasAttachments?: boolean;
}

interface Snapshot {
  fetchedAt: string;
  items: Mail[];
}

async function runRequest(account: string, payload: Record<string, unknown>) {
  const ref = await addDoc(collection(getPersonalDb(), "imapRequests"), {
    ...payload,
    account,
    status: "pending",
    createdAt: new Date().toISOString(),
  });
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      reject(new Error("회사 PC가 응답하지 않습니다."));
    }, REQUEST_TIMEOUT_MS);
    const finish = () => { clearTimeout(timer); unsub(); };
    const unsub = onSnapshot(
      ref,
      (snap) => {
        const data = snap.data();
        if (data?.status === "done") { finish(); resolve(data); }
        else if (data?.status === "failed") { finish(); reject(new Error(data.error ?? "회사 메일 서버에서 가져오지 못했습니다.")); }
      },
      (e) => { finish(); reject(e); }
    );
  });
}

function toMail(item: ListItem, defaultFolder: string, defaultValidity: number): Mail {
  const folder = item.folder ?? defaultFolder;
  const uidValidity = item.uidValidity ?? defaultValidity;
  return {
    id: item.id,
    from: item.from ?? "",
    to: item.to ?? "",
    ...(item.cc ? { cc: item.cc } : {}),
    subject: item.subject ?? "",
    text: "",
    html: "",
    date: item.date,
    createdAt: item.date,
    read: item.read ?? true,
    folder,
    attachments: [],
    live: { uid: item.uid, uidValidity, hasAttachments: !!item.hasAttachments },
  };
}

/** 메일을 열 때 본문과 첨부 목록을 가져온다. */
export async function fetchLiveBody(account: string, mail: Mail): Promise<Mail> {
  const live = mail.live!;
  const key = account.toLowerCase();
  await runRequest(key, { type: "body", folder: mail.folder ?? "INBOX", uid: live.uid, uidValidity: live.uidValidity });
  const body = (await getDoc(doc(getPersonalDb(), "imapBodies", mail.id))).data();
  if (!body) throw new Error("본문을 찾지 못했습니다.");
  const attachments = (body.attachments ?? []) as { index: number; name: string; size?: number; contentType?: string }[];
  return {
    ...mail,
    html: body.html ?? "",
    text: body.text ?? "",
    attachments: attachments.map((a) => ({ name: a.name, size: a.size, contentType: a.contentType, liveIndex: a.index })),
    live: { ...live, bodyLoaded: true },
  };
}

/** 첨부 하나를 임시 저장소에 올려 달라고 요청하고 내려받기 키를 돌려준다. */
export async function fetchLiveAttachment(account: string, mail: Mail, index: number): Promise<string> {
  const live = mail.live!;
  const done = await runRequest(account.toLowerCase(), {
    type: "attachment", folder: mail.folder ?? "INBOX", uid: live.uid, uidValidity: live.uidValidity, index,
  });
  return done.r2Key as string;
}

/**
 * 회사 받은편지함의 마지막 목록을 구독하고, 화면을 열 때 새 목록을 요청한다.
 * 중계 데몬이 한 번도 붙은 적 없는 계정(daemonSeenAt 없음)이면 아무것도 하지 않는다.
 */
export function useLiveInbox(account: string | null, daemonSeenAt: string | null) {
  const key = account?.toLowerCase() ?? null;
  const enabled = !!key && !!daemonSeenAt;
  const [snapshot, setSnapshot] = useState<(Snapshot & { account: string }) | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const requested = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [enabled]);

  const refresh = useCallback(async () => {
    if (!key) return;
    setRefreshing(true);
    setError(null);
    try {
      await runRequest(key, { type: "list" });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRefreshing(false);
    }
  }, [key]);

  useEffect(() => {
    if (!enabled || !key) return;
    const root = doc(getPersonalDb(), "imapInbox", key);
    let version = 0;
    return onSnapshot(
      root,
      async (snap) => {
        const current = ++version;
        const meta = snap.data();
        if (requested.current !== key) {
          requested.current = key;
          if (!meta || Date.now() - Date.parse(meta.fetchedAt) > LIST_FRESH_MS) refresh();
        }
        if (!meta) return;
        try {
          const chunks = await getDocs(collection(root, "chunks"));
          if (current !== version) return;
          const items = chunks.docs
            .sort((a, b) => Number(a.id) - Number(b.id))
            .flatMap((d) => (d.data().items ?? []) as ListItem[])
            .map((i) => toMail(i, meta.folder ?? "INBOX", meta.uidValidity));
          setSnapshot({ account: key, fetchedAt: meta.fetchedAt, items });
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        }
      },
      (e) => setError(e.message)
    );
  }, [enabled, key, refresh]);

  const current = enabled && snapshot?.account === key ? snapshot : null;
  return {
    enabled,
    items: current?.items ?? [],
    fetchedAt: current?.fetchedAt ?? null,
    online: enabled && now - Date.parse(daemonSeenAt!) < DAEMON_ALIVE_MS,
    now,
    refreshing,
    error,
    refresh,
  };
}
