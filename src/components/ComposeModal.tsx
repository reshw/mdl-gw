"use client";

import { useEffect, useRef, useState } from "react";
import { getIdToken } from "firebase/auth";
import { auth } from "@/lib/firebase";
import RichEditor from "@/components/RichEditor";
import EmailChipInput from "@/components/EmailChipInput";
import { saveSentMail, saveDraft, deleteDraft, type Draft } from "@/lib/mail";
import { getSignature } from "@/lib/settings";
import { formatSendAt, scheduledFetch, toLocalInput, type ScheduledItem } from "@/lib/scheduled";
import { getPersonalContacts, getGlobalContacts, getMdlMembers, type Contact } from "@/lib/contacts";

// ── 첨부 업로드 ──────────────────────────────────────────────
const MAX_FILE_BYTES = 5_000_000_000; // 서버 업로드 상한과 같다(R2·B2 단일 PUT 5GB)
const LARGE_HINT_BYTES = 20 * 1024 * 1024; // 서버가 직접 첨부로 싣는 합계 상한과 같다
const LEGACY_LIMIT_BYTES = 3 * 1024 * 1024; // 예전 base64 방식이 서버 본문 상한(4.5MB) 안에 드는 크기

class DirectUploadBlocked extends Error {}

function formatSize(n: number): string {
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(1)}GB`;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
  return `${Math.max(1, Math.round(n / 1024))}KB`;
}

async function toBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

function putWithProgress(url: string, file: File, onProgress: (loaded: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`업로드 실패 (${xhr.status}): ${file.name}`)));
    // 상태 0은 브라우저가 요청 자체를 막은 경우(CORS 등)다.
    xhr.onerror = () => reject(new DirectUploadBlocked(`업로드가 차단됐습니다: ${file.name}`));
    xhr.send(file);
  });
}

/** 파일들을 스토리지에 직접 올리고 업로드 ID 목록을 돌려준다. */
async function uploadAll(idToken: string, files: File[], setPct: (p: number) => void): Promise<string[]> {
  const total = files.reduce((sum, f) => sum + f.size, 0) || 1;
  const done: number[] = files.map(() => 0);
  const report = () => setPct(Math.min(99, Math.floor((done.reduce((a, b) => a + b, 0) / total) * 100)));
  setPct(0);
  const ids: string[] = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const res = await fetch("/api/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` },
      body: JSON.stringify({ filename: f.name, size: f.size, contentType: f.type }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error ?? `업로드 준비 실패 (${res.status})`);
    await putWithProgress(d.putUrl, f, (loaded) => { done[i] = loaded; report(); });
    done[i] = f.size;
    report();
    ids.push(d.uploadId);
  }
  return ids;
}

interface ComposeInit {
  to?: string[];
  cc?: string[];
  subject?: string;
  html?: string;
  forwardAttachments?: { name: string; r2Key?: string; contentType?: string; size?: number }[];
}

interface Props {
  onClose: () => void;
  draft?: Draft;
  init?: ComposeInit;
  mailEmail?: string | null;
  /** 예약 메일 수정 */
  scheduled?: ScheduledItem;
  /** 예약을 만들거나 고친 뒤 */
  onScheduled?: (sendAt: number) => void;
}

// 다음 오전 9시 / 오후 1시 (오늘 이미 지났으면 내일)
function nextAt(hour: number): number {
  const d = new Date();
  d.setHours(hour, 0, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

// 임시저장은 주소를 쉼표 문자열로 보관한다. 값이 없으면 undefined를 돌려줘 init 폴백이 살도록.
function splitAddrs(raw?: string): string[] | undefined {
  if (!raw) return undefined;
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : undefined;
}

export default function ComposeModal({ onClose, draft, init, mailEmail, scheduled, onScheduled }: Props) {
  const [to, setTo] = useState<string[]>(
    scheduled ? scheduled.to
    : draft?.to ? draft.to.split(",").map((s) => s.trim()).filter(Boolean)
    : init?.to ?? []
  );
  const [cc, setCc] = useState<string[]>(scheduled?.cc ?? splitAddrs(draft?.cc) ?? init?.cc ?? []);
  const [bcc, setBcc] = useState<string[]>(scheduled?.bcc ?? splitAddrs(draft?.bcc) ?? []);
  const [showCc, setShowCc] = useState((scheduled?.cc ?? splitAddrs(draft?.cc) ?? init?.cc ?? []).length > 0);
  const [showBcc, setShowBcc] = useState((scheduled?.bcc ?? splitAddrs(draft?.bcc) ?? []).length > 0);
  const [subject, setSubject] = useState(scheduled?.subject ?? draft?.subject ?? init?.subject ?? "");
  const [html, setHtml] = useState(scheduled?.html ?? draft?.html ?? init?.html ?? "");
  // 예약 수정 때 이미 올려 둔 첨부
  const [heldFiles, setHeldFiles] = useState(scheduled?.attachments ?? []);
  const [showSchedule, setShowSchedule] = useState(!!scheduled);
  const [sendAt, setSendAt] = useState(() => toLocalInput(scheduled && scheduled.sendAt > Date.now() ? scheduled.sendAt : nextAt(9)));
  const [files, setFiles] = useState<File[]>([]);
  const [fetchingAttachments, setFetchingAttachments] = useState(false);
  const [missingAttachmentNames, setMissingAttachmentNames] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [saving, setSaving] = useState(false);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [isDragging, setIsDragging] = useState(false);

  const draftIdRef = useRef<string | undefined>(draft?.id);
  const isDirtyRef = useRef(false);

  useEffect(() => {
    Promise.all([getPersonalContacts(), getGlobalContacts(), getMdlMembers()]).then(([personal, global, members]) => {
      // personal > global > members 우선순위로 머지, 빈 필드는 하위 항목으로 보완
      const emailMap = new Map<string, typeof personal[0]>();
      for (const c of [...members, ...global, ...personal]) {
        const existing = emailMap.get(c.email);
        emailMap.set(c.email, existing ? {
          ...existing,
          ...c,
          name: c.name || existing.name,
          company: c.company || existing.company,
        } : c);
      }
      setContacts([...emailMap.values()]);
    });
  }, []);

  // 서명 자동 삽입 (임시저장 불러오기는 제외)
  useEffect(() => {
    if (draft || scheduled) return;
    if (!mailEmail) return;
    getSignature().then((sig) => {
      if (!sig) return;
      const initHtml = init?.html ?? "";
      setHtml(initHtml ? `<br>${sig}${initHtml}` : sig);
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const fwd = init?.forwardAttachments;
    if (!fwd?.length) return;
    const fetchable = fwd.filter((a) => a.r2Key);
    const missing = fwd.filter((a) => !a.r2Key).map((a) => a.name);
    setMissingAttachmentNames(missing);
    if (!fetchable.length) return;
    setFetchingAttachments(true);
    Promise.all(
      fetchable.map(async (att) => {
        try {
          const res = await fetch(`/api/attachment?key=${encodeURIComponent(att.r2Key!)}`);
          if (!res.ok) return null;
          const blob = await res.blob();
          return new File([blob], att.name, { type: att.contentType ?? blob.type });
        } catch {
          return null;
        }
      })
    ).then((results) => {
      const fetched = results.filter((f): f is File => f !== null);
      if (fetched.length) setFiles((prev) => [...prev, ...fetched]);
    }).finally(() => setFetchingAttachments(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function addFiles(list: FileList | File[]) {
    const picked = Array.from(list);
    if (picked.length) setFiles((prev) => [...prev, ...picked]);
  }

  // 자식 요소 개수를 세는 카운터 방식은 Jodit처럼 드래그 도중 내부 DOM이 바뀌는 자식 위에서
  // enter/leave 짝이 어긋나 오버레이가 안 꺼지는 문제가 있었다. relatedTarget(마우스가 다음에
  // 들어가는 요소)이 컨테이너 밖일 때만 꺼지도록 하면 DOM 변화와 무관하게 정확하다.
  function handleDragEnter(e: React.DragEvent) {
    e.preventDefault();
    if (!e.dataTransfer.types.includes("Files")) return;
    setIsDragging(true);
  }
  function handleDragLeave(e: React.DragEvent) {
    e.preventDefault();
    const next = e.relatedTarget as Node | null;
    if (!next || !e.currentTarget.contains(next)) setIsDragging(false);
  }
  function handleDragOver(e: React.DragEvent) {
    e.preventDefault();
  }
  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    setIsDragging(false);
    addFiles(e.dataTransfer.files);
  }

  useEffect(() => { isDirtyRef.current = true; }, [to, cc, bcc, subject, html]);

  // cc/bcc도 의존성에 넣어야 자동저장 콜백이 최신 참조 값을 캡처한다.
  useEffect(() => {
    const interval = setInterval(() => {
      if (isDirtyRef.current) handleSaveDraft();
    }, 30_000);
    return () => clearInterval(interval);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [to, cc, bcc, subject, html]);

  async function handleSaveDraft() {
    // 예약 메일을 고치는 중에는 임시보관함에 사본을 만들지 않는다.
    if (!mailEmail || scheduled) return;
    setSaving(true);
    try {
      const id = await saveDraft({
        id: draftIdRef.current,
        userEmail: mailEmail,
        to: to.join(", "),
        cc: cc.join(", "),
        bcc: bcc.join(", "),
        subject,
        html,
      });
      draftIdRef.current = id;
      isDirtyRef.current = false;
      setSavedAt(new Date());
    } finally {
      setSaving(false);
    }
  }

  function validate(): boolean {
    if (to.length === 0 || !subject) { setError("받는 사람과 제목을 입력해주세요."); return false; }
    const tooBig = files.find((f) => f.size > MAX_FILE_BYTES);
    if (tooBig) { setError(`${tooBig.name}: 파일당 최대 5GB까지 보낼 수 있습니다.`); return false; }
    return true;
  }

  // 첨부는 스토리지에 직접 올리고 ID만 보낸다(서버 요청 본문 상한 회피).
  // 직접 업로드가 막힌 환경(스토리지 CORS 미설정 등)이면 작은 첨부에 한해 예전 방식으로 보낸다.
  async function uploadFiles(token: string) {
    let attachmentIds: string[] = [];
    let attachments: { filename: string; content: string }[] = [];
    if (files.length) {
      try {
        attachmentIds = await uploadAll(token, files, setUploadPct);
      } catch (e) {
        const total = files.reduce((sum, f) => sum + f.size, 0);
        if (!(e instanceof DirectUploadBlocked) || total > LEGACY_LIMIT_BYTES) throw e;
        attachments = await Promise.all(files.map(async (file) => ({ filename: file.name, content: await toBase64(file) })));
      } finally {
        setUploadPct(null);
      }
    }
    return { attachmentIds, attachments };
  }

  async function handleSchedule() {
    if (!validate()) return;
    const at = new Date(sendAt).getTime();
    if (!(at > Date.now())) { setError("예약 시각은 지금보다 뒤여야 합니다."); return; }

    setError("");
    setLoading(true);
    try {
      const token = await getIdToken(auth.currentUser!);
      const { attachmentIds, attachments } = await uploadFiles(token);
      await scheduledFetch(scheduled ? `/${scheduled.id}` : "", scheduled ? "PUT" : "POST", {
        to, cc, bcc, subject, html, sendAt: at,
        attachmentIds: [...heldFiles.map((a) => a.id), ...attachmentIds],
        ...(attachments.length ? { attachments } : {}),
      });
      if (draftIdRef.current) await deleteDraft(draftIdRef.current);
      onScheduled?.(at);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "예약 중 오류가 발생했습니다.");
    } finally {
      setLoading(false);
    }
  }

  async function handleSend() {
    if (!validate()) return;

    setError("");
    setLoading(true);
    try {
      const token = await getIdToken(auth.currentUser!);
      const { attachmentIds, attachments } = await uploadFiles(token);

      const res = await fetch("/api/send", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          to,
          ...(cc.length > 0 ? { cc } : {}),
          ...(bcc.length > 0 ? { bcc } : {}),
          subject,
          text: "",
          html,
          ...(attachments.length ? { attachments } : {}),
          ...(attachmentIds.length ? { attachmentIds } : {}),
        }),
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let data: any = {};
      try { data = await res.json(); } catch { /* empty/non-JSON response */ }
      if (!res.ok) { setError(data.error ?? `서버 오류 (${res.status})`); return; }

      await saveSentMail(data.sentMail);
      if (draftIdRef.current) await deleteDraft(draftIdRef.current);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "발송 중 오류가 발생했습니다.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="fixed inset-0 bg-black/30 flex items-end justify-end p-0 lg:p-6 z-50">
      <div className="relative w-full max-w-2xl bg-white rounded-t-2xl lg:rounded-2xl shadow-xl flex flex-col h-[90dvh] lg:h-[620px]">
        {/* 헤더 */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-200">
          <span className="text-sm font-medium text-zinc-900">{scheduled ? "예약 메일 수정" : "새 메일"}</span>
          <button onClick={onClose} className="text-zinc-400 hover:text-zinc-600 text-lg leading-none">✕</button>
        </div>

        {/* 수신/제목 */}
        <div className="flex flex-col border-b border-zinc-100">
          <div className="flex items-center border-b border-zinc-100">
            <EmailChipInput values={to} onChange={setTo} placeholder="받는 사람" contacts={contacts} />
            <div className="flex gap-2 pr-3 shrink-0 text-xs text-zinc-400">
              <button
                type="button"
                onClick={() => { const me = mailEmail; if (me && !to.includes(me)) setTo([...to, me]); }}
                className="hover:text-zinc-600"
              >
                나에게
              </button>
              {!showCc && <button onClick={() => setShowCc(true)} className="hover:text-zinc-600">참조</button>}
              {!showBcc && <button onClick={() => setShowBcc(true)} className="hover:text-zinc-600">숨은참조</button>}
            </div>
          </div>
          {showCc && (
            <div className="flex items-center border-b border-zinc-100">
              <span className="pl-4 text-xs text-zinc-400 shrink-0">참조</span>
              <EmailChipInput values={cc} onChange={setCc} placeholder="참조 (CC)" contacts={contacts} />
            </div>
          )}
          {showBcc && (
            <div className="flex items-center border-b border-zinc-100">
              <span className="pl-4 text-xs text-zinc-400 shrink-0">숨은참조</span>
              <EmailChipInput values={bcc} onChange={setBcc} placeholder="숨은참조 (BCC)" contacts={contacts} />
            </div>
          )}
          <input
            type="text"
            placeholder="제목"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            className="px-4 py-2.5 text-sm text-black placeholder-zinc-400 outline-none"
          />
        </div>

        {/* 에디터 */}
        <div className="flex-1 overflow-hidden">
          <RichEditor value={html} onChange={setHtml} />
        </div>

        {/* 첨부파일 — 에디터와 겹치지 않는 별도 한 줄짜리 드롭 영역 */}
        <div className="px-4 py-2 border-t border-zinc-100">
          <div
            onDragEnter={handleDragEnter}
            onDragLeave={handleDragLeave}
            onDragOver={handleDragOver}
            onDrop={handleDrop}
            className={`flex items-center gap-2 rounded-lg border border-dashed px-3 py-1.5 transition-colors ${isDragging ? "border-zinc-400 bg-zinc-50" : "border-zinc-200"}`}
          >
            <span className="text-xs font-semibold text-zinc-900 shrink-0">파일첨부</span>
            <span className="flex-1 text-xs text-zinc-400">여기에 파일을 끌어다 놓으세요</span>
            <label className="cursor-pointer shrink-0 rounded-md border border-zinc-200 px-2.5 py-1 text-xs font-medium text-zinc-600 hover:bg-zinc-50">
              직접 첨부
              <input
                type="file"
                multiple
                className="hidden"
                onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ""; }}
              />
            </label>
          </div>
          {(fetchingAttachments || files.length > 0 || heldFiles.length > 0 || missingAttachmentNames.length > 0) && (
            <div className="flex flex-wrap gap-1 mt-1">
              {heldFiles.map((f) => (
                <span key={f.id} className="flex items-center gap-1 text-xs text-zinc-900 bg-zinc-100 rounded px-2 py-0.5" title={formatSize(f.size)}>
                  {f.name}
                  <button onClick={() => setHeldFiles((prev) => prev.filter((x) => x.id !== f.id))} className="text-zinc-400 hover:text-zinc-600">✕</button>
                </span>
              ))}
              {fetchingAttachments && (
                <span className="text-xs text-zinc-400 px-2 py-0.5">첨부파일 가져오는 중...</span>
              )}
              {files.map((f, i) => (
                <span key={i} className="flex items-center gap-1 text-xs text-zinc-900 bg-zinc-100 rounded px-2 py-0.5" title={formatSize(f.size)}>
                  {f.name}
                  {f.size > LARGE_HINT_BYTES && <span className="text-[10px] text-amber-700 bg-amber-100 rounded px-1">대용량</span>}
                  <button onClick={() => setFiles((prev) => prev.filter((_, j) => j !== i))} className="text-zinc-400 hover:text-zinc-600">✕</button>
                </span>
              ))}
              {files.reduce((sum, f) => sum + f.size, 0) > LARGE_HINT_BYTES && (
                <span className="w-full text-[11px] text-zinc-400 mt-0.5">첨부 합계가 20MB를 넘으면 큰 파일부터 다운로드 링크로 보냅니다(7일 뒤 자동 삭제).</span>
              )}
              {missingAttachmentNames.map((name, i) => (
                <span key={i} className="flex items-center gap-1 text-xs text-zinc-400 bg-zinc-50 border border-zinc-200 rounded px-2 py-0.5" title="원본 첨부파일을 찾을 수 없어 직접 첨부해주세요">
                  {name} (재첨부 필요)
                </span>
              ))}
            </div>
          )}
        </div>

        {/* 예약 시각 */}
        {showSchedule && (
          <div className="px-4 py-2 border-t border-zinc-100 flex flex-wrap items-center gap-2 text-xs">
            <span className="font-semibold text-zinc-900">예약 시각</span>
            <input
              type="datetime-local"
              value={sendAt}
              min={toLocalInput(Date.now())}
              onChange={(e) => setSendAt(e.target.value)}
              className="rounded-md border border-zinc-200 px-2 py-1 text-xs text-black outline-none focus:border-zinc-400"
            />
            {[["1시간 뒤", () => Date.now() + 60 * 60_000], ["오전 9시", () => nextAt(9)], ["오후 1시", () => nextAt(13)]].map(([label, at]) => (
              <button
                key={label as string}
                type="button"
                onClick={() => setSendAt(toLocalInput((at as () => number)()))}
                className="rounded-md border border-zinc-200 px-2 py-1 text-zinc-600 hover:bg-zinc-50"
              >
                {label as string}
              </button>
            ))}
            {sendAt && <span className="w-full text-zinc-400">{formatSendAt(new Date(sendAt).getTime())}에 발송됩니다(1분 안팎 차이가 날 수 있습니다).{scheduled?.status === "pending" && ` 저장하기 전에 기존 시각(${formatSendAt(scheduled.sendAt)})이 되면 고치기 전 내용이 발송됩니다.`}</span>}
          </div>
        )}

        {/* 하단 */}
        <div className="px-4 py-3 border-t border-zinc-200 flex items-center justify-between">
          <div className="flex items-center gap-3">
            {error && <p className="text-xs text-red-500">{error}</p>}
            {!error && savedAt && (
              <p className="text-xs text-zinc-400">
                {savedAt.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" })} 임시저장됨
              </p>
            )}
          </div>
          <div className="flex items-center gap-2">
            {!scheduled && (
              <>
                <button
                  onClick={handleSaveDraft}
                  disabled={saving}
                  className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-600 hover:bg-zinc-50 disabled:opacity-50"
                >
                  {saving ? "저장 중..." : "임시저장"}
                </button>
                <button
                  onClick={() => setShowSchedule((v) => !v)}
                  disabled={loading}
                  className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-600 hover:bg-zinc-50 disabled:opacity-50"
                >
                  {showSchedule ? "예약 해제" : "예약"}
                </button>
              </>
            )}
            <button
              onClick={showSchedule ? handleSchedule : handleSend}
              disabled={loading}
              className="rounded-lg bg-zinc-900 px-5 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50"
            >
              {uploadPct !== null ? `업로드 ${uploadPct}%`
                : loading ? (showSchedule ? "저장 중..." : "발송 중...")
                : scheduled ? "예약 저장" : showSchedule ? "예약하기" : "보내기"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
