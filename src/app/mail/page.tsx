"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import JSZip from "jszip";
import { Funnel, Mail as MailIcon, MailOpen, Square, CheckSquare } from "lucide-react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/lib/auth-context";
import { signOut } from "firebase/auth";
import { auth, db } from "@/lib/firebase";
import { doc, onSnapshot } from "firebase/firestore";
import {
  subscribeAllMails, selectMails, selectTrash, selectSpam, countInboxUnread, listImapFolders,
  searchMailsAdvanced, markAsRead, markAsUnread, subscribeDrafts, deleteDraft,
  moveToTrash, restoreFromTrash, permanentDelete, getTrackingStatus, isTrackable,
  markAsSpam, markAsNotSpam,
  DEFAULT_PAGE_SIZE,
  type Mail, type Draft, type TrackingStatus, type MailListOpts, type AdvancedSearchOpts,
} from "@/lib/mail";
import { useLiveInbox, fetchLiveBody, fetchLiveAttachment } from "@/lib/imap-live";
import { getPageSize, subscribePageSize } from "@/lib/ui-prefs";
import AdvancedSearchModal from "@/components/AdvancedSearchModal";
import MailListSkeleton from "@/components/MailListSkeleton";
import ScheduledList from "@/components/ScheduledList";
import { formatSendAt, useScheduledMails, type ScheduledItem } from "@/lib/scheduled";
import {
  subscribeLabels, createLabel, updateLabel, deleteLabel, addLabelToMail, removeLabelFromMail,
  LABEL_COLORS, resolveLabelColor, type Label,
} from "@/lib/labels";
import { subscribeRules, applyRulesToMail, type MailRule } from "@/lib/rules";
import { addPersonalContact } from "@/lib/contacts";
import { addSpamBlock, removeSpamBlock, senderAddress, SPAM_REASON_LABEL } from "@/lib/spam";

// 작성 에디터(Jodit)는 무겁고 목록 볼 때는 필요 없어서, 작성창을 열 때만 불러온다.
const ComposeModal = dynamic(() => import("@/components/ComposeModal"), { ssr: false });

const USE_SMTP = process.env.NEXT_PUBLIC_MAIL_TRANSPORT === "smtp";

type Folder = "inbox" | "sent" | "draft" | "scheduled" | "spam" | "trash";

export default function MailPage() {
  const { user, loading, mailEmail, isAdmin, dbReady } = useAuth();
  const router = useRouter();
  // 메일 전체를 한 번만 구독하고, 목록/휴지통/안읽음/폴더/검색/페이징을 전부 여기서 파생시킨다.
  const [allMails, setAllMails] = useState<Mail[]>([]);
  const [mailsLoaded, setMailsLoaded] = useState(false);
  const [mailsError, setMailsError] = useState<string | null>(null);
  const [pageIndex, setPageIndex] = useState(1);
  const [pageSize, setPageSizeState] = useState(DEFAULT_PAGE_SIZE);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [draftsLoaded, setDraftsLoaded] = useState(false);
  const [selected, setSelected] = useState<Mail | null>(null);
  // 큰 본문(htmlR2Key)은 R2에서 따로 불러온다. 어느 메일의 본문인지 id로 묶어 둔다.
  const [bigBody, setBigBody] = useState<{ id: string; html: string | null; error?: boolean } | null>(null);
  useEffect(() => {
    const id = selected?.id;
    const key = selected?.htmlR2Key;
    if (!id || !key) return;
    let cancelled = false;
    fetch(`/api/attachment?key=${encodeURIComponent(key)}`)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then((html) => { if (!cancelled) setBigBody({ id, html }); })
      .catch(() => { if (!cancelled) setBigBody({ id, html: null, error: true }); });
    return () => { cancelled = true; };
  }, [selected?.id, selected?.htmlR2Key]);
  const [composing, setComposing] = useState(false);
  const [editingDraft, setEditingDraft] = useState<Draft | undefined>(undefined);
  const [composeInit, setComposeInit] = useState<{ to?: string[]; cc?: string[]; subject?: string; html?: string; forwardAttachments?: { name: string; r2Key?: string; contentType?: string; size?: number }[] } | undefined>(undefined);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [folder, setFolder] = useState<Folder>("inbox");
  const [quickAdd, setQuickAdd] = useState<{ email: string; name: string; company: string } | null>(null);
  const [quickSaving, setQuickSaving] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [showAdvancedSearch, setShowAdvancedSearch] = useState(false);
  const [advancedResults, setAdvancedResults] = useState<Mail[] | null>(null);
  const [advancedSearching, setAdvancedSearching] = useState(false);
  const [advancedError, setAdvancedError] = useState<string | null>(null);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [noLabelOnly, setNoLabelOnly] = useState(false);
  const [trackingStatus, setTrackingStatus] = useState<Record<string, TrackingStatus> | null>(null);
  const [showTrackingModal, setShowTrackingModal] = useState(false);

  // 라벨 상태
  const [labels, setLabels] = useState<Label[]>([]);

  // 분류 규칙 상태
  const [rules, setRules] = useState<MailRule[]>([]);
  const [activeLabel, setActiveLabel] = useState<string | null>(null);
  const [activeImapFolder, setActiveImapFolder] = useState<string | null>(null);
  const [showLabelCreate, setShowLabelCreate] = useState(false);
  const [newLabelName, setNewLabelName] = useState("");
  const [newLabelColor, setNewLabelColor] = useState("blue");
  const [showLabelDropdown, setShowLabelDropdown] = useState(false);
  const labelDropdownRef = useRef<HTMLDivElement>(null);
  const colorInputRef = useRef<HTMLInputElement>(null);
  const [showFilterDropdown, setShowFilterDropdown] = useState(false);
  const filterDropdownRef = useRef<HTMLDivElement>(null);
  const advancedSearchRef = useRef<HTMLDivElement>(null);

  // 라벨 편집/삭제 모달
  const [labelMenuId, setLabelMenuId] = useState<string | null>(null);
  const [labelMenuPos, setLabelMenuPos] = useState<{ top: number; left: number } | null>(null);
  const labelMenuRef = useRef<HTMLDivElement>(null);
  const [editLabelModal, setEditLabelModal] = useState<{ id: string; name: string; color: string } | null>(null);
  const editColorInputRef = useRef<HTMLInputElement>(null);
  const [deleteLabelConfirm, setDeleteLabelConfirm] = useState<Label | null>(null);

  // 데몬 오류 토스트
  const [daemonError, setDaemonError] = useState<string | null>(null);
  const [daemonLastSuccess, setDaemonLastSuccess] = useState<string | null>(null);

  // 회사 IMAP 받은편지함 (SMTP 모드 + 중계 데몬이 붙은 계정만)
  const [daemonSeenAt, setDaemonSeenAt] = useState<string | null>(null);
  const liveInbox = useLiveInbox(USE_SMTP && dbReady ? mailEmail : null, daemonSeenAt);

  // 다운로드 토스트
  const [downloadToast, setDownloadToast] = useState<string | null>(null);
  const downloadToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 모바일 상태
  const [mobilePane, setMobilePane] = useState<"list" | "viewer">("list");
  const [showMobileSidebar, setShowMobileSidebar] = useState(false);
  const scheduled = useScheduledMails(mailEmail, dbReady);
  const [editingScheduled, setEditingScheduled] = useState<ScheduledItem | undefined>(undefined);
  const scheduledFailed = scheduled.items.filter((i) => i.status === "failed").length;

  // 리사이저
  const [listWidth, setListWidth] = useState(320);
  const [isDesktop, setIsDesktop] = useState(false);
  const isResizing = useRef(false);
  const resizeStartX = useRef(0);
  const resizeStartWidth = useRef(0);

  useEffect(() => {
    const check = () => setIsDesktop(window.innerWidth >= 1024);
    check();
    window.addEventListener("resize", check);
    return () => window.removeEventListener("resize", check);
  }, []);

  useEffect(() => {
    if (!loading && !user) router.push("/");
  }, [user, loading, router]);

  // 데몬 오류 구독 (tenants/{mailEmail}.daemon_error)
  useEffect(() => {
    if (!mailEmail) return;
    const unsub = onSnapshot(doc(db, "tenants", mailEmail), (snap) => {
      const data = snap.data();
      setDaemonError(data?.daemon_error ?? null);
      setDaemonLastSuccess(data?.daemon_last_success ?? null);
      setDaemonSeenAt(data?.daemon_seen_at ?? null);
    });
    return () => unsub();
  }, [mailEmail]);

  useEffect(() => {
    if (!mailEmail || !dbReady) return;
    setMailsLoaded(false);
    setMailsError(null);
    const unsub = subscribeAllMails(
      mailEmail,
      (list) => { setAllMails(list); setMailsLoaded(true); },
      (message) => { console.error("Failed to load mails:", message); setMailsError(message); }
    );
    return () => unsub();
  }, [user, dbReady, mailEmail]);

  useEffect(() => {
    setPageSizeState(getPageSize());
    return subscribePageSize(setPageSizeState);
  }, []);

  useEffect(() => {
    setPageIndex(1);
  }, [searchQuery, unreadOnly, noLabelOnly, pageSize]);

  // 폴더/라벨/검색 조건이 바뀌면 1페이지부터 다시 본다
  useEffect(() => {
    setSelected(null);
    setSearchQuery("");
    setCheckedIds(new Set());
    setShowLabelDropdown(false);
    setAdvancedResults(null);
    setPageIndex(1);
  }, [folder, activeImapFolder, activeLabel]);

  function handleAdvancedSearch(adv: AdvancedSearchOpts) {
    setSearchQuery("");
    setAdvancedSearching(true);
    setAdvancedError(null);
    try {
      const opts: MailListOpts = {
        folder: folder as "inbox" | "sent",
        imapFolder: activeImapFolder,
        labelId: activeLabel,
      };
      const archived = new Set(allMails.map((m) => m.id));
      const merged = [...allMails, ...liveInbox.items.filter((m) => !archived.has(m.id))]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      setAdvancedResults(searchMailsAdvanced(merged, opts, adv));
      setPageIndex(1);
      setShowAdvancedSearch(false);
    } catch (e) {
      console.error("Failed to run advanced search:", e);
      setAdvancedError(e instanceof Error ? e.message : String(e));
    } finally {
      setAdvancedSearching(false);
    }
  }

  useEffect(() => {
    if (!mailEmail || !dbReady) return;
    const unsub = subscribeDrafts(mailEmail, (d) => { setDrafts(d); setDraftsLoaded(true); });
    return () => unsub();
  }, [user, dbReady]);

  useEffect(() => {
    if (!mailEmail || !dbReady) return;
    const unsub = subscribeLabels(mailEmail, setLabels);
    return () => unsub();
  }, [user, dbReady]);

  useEffect(() => {
    if (!mailEmail || !dbReady) return;
    const unsub = subscribeRules(mailEmail, setRules);
    return () => unsub();
  }, [user, dbReady]);

  // 새 메일에 규칙 자동 적용 (appliedRules에 없는 규칙이 있는 메일만)
  useEffect(() => {
    if (!mailEmail || rules.length === 0) return;
    const ruleIds = rules.map((r) => r.id);
    const pending = allMails.filter((m) => {
      if (m.type === "sent" || m.trash || m.spam) return false;
      const applied = (m as Mail & { appliedRules?: string[] }).appliedRules ?? [];
      return ruleIds.some((id) => !applied.includes(id));
    });
    if (pending.length === 0) return;
    for (const mail of pending) {
      applyRulesToMail(mail, rules, mailEmail).catch(console.error);
    }
  }, [allMails, rules, mailEmail]);

  useEffect(() => {
    setTrackingStatus(null);
    setShowLabelDropdown(false);
    setShowTrackingModal(false);
    if (folder === "sent" && selected && (selected.trackId || selected.trackIds)) {
      getTrackingStatus(selected).then(setTrackingStatus);
    }
  }, [selected, folder]);

  // 라벨 드롭다운 외부 클릭 닫기
  useEffect(() => {
    if (!showLabelDropdown) return;
    function onClickOutside(e: MouseEvent) {
      if (labelDropdownRef.current && !labelDropdownRef.current.contains(e.target as Node)) {
        setShowLabelDropdown(false);
      }
    }
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, [showLabelDropdown]);

  // 라벨 ... 메뉴 외부 클릭 닫기
  useEffect(() => {
    if (!labelMenuId) return;
    function onClickOutside(e: MouseEvent) {
      if (labelMenuRef.current && !labelMenuRef.current.contains(e.target as Node)) {
        setLabelMenuId(null);
        setLabelMenuPos(null);
      }
    }
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, [labelMenuId]);

  // 상세검색 패널 외부 클릭 닫기 (검색 중엔 결과를 못 보게 되므로 닫지 않는다)
  useEffect(() => {
    if (!showAdvancedSearch || advancedSearching) return;
    function onClickOutside(e: MouseEvent) {
      if (advancedSearchRef.current && !advancedSearchRef.current.contains(e.target as Node)) {
        setShowAdvancedSearch(false);
      }
    }
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, [showAdvancedSearch, advancedSearching]);

  // 필터 드롭다운 외부 클릭 닫기
  useEffect(() => {
    if (!showFilterDropdown) return;
    function onClickOutside(e: MouseEvent) {
      if (filterDropdownRef.current && !filterDropdownRef.current.contains(e.target as Node)) {
        setShowFilterDropdown(false);
      }
    }
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, [showFilterDropdown]);

  if (loading) return null;
  if (!user) return null;

  async function handleSelect(mail: Mail) {
    setSelected(mail);
    setMobilePane("viewer");
    setShowLabelDropdown(false);
    if (mail.live) {
      // 읽기 전용 — 읽음 표시를 남기지 않고 본문만 가져온다.
      try {
        const full = await fetchLiveBody(mailEmail!, mail);
        setSelected((prev) => (prev?.id === mail.id ? full : prev));
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        setSelected((prev) => (prev?.id === mail.id ? { ...mail, live: { ...mail.live!, error } } : prev));
      }
      return;
    }
    if (!mail.read) await markAsRead(mail, mailEmail!);
  }

  async function handleLiveAttachment(mail: Mail, index: number, name: string) {
    showToast(`${name} 가져오는 중...`);
    try {
      const key = await fetchLiveAttachment(mailEmail!, mail, index);
      const a = document.createElement("a");
      a.href = `/api/attachment?key=${encodeURIComponent(key)}`;
      a.download = name;
      a.click();
      showToast(`${name} 내려받기를 시작했습니다.`);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleMarkUnread(mail: Mail) {
    await markAsUnread(mail.id, mailEmail!);
    setSelected(null);
  }

  async function handleBulkMarkUnread() {
    await Promise.all([...checkedIds].map((id) => markAsUnread(id, mailEmail!)));
    if (selected && checkedIds.has(selected.id)) setSelected(null);
    setCheckedIds(new Set());
  }

  async function handleBulkMarkRead() {
    const targets = allMails.filter((m) => checkedIds.has(m.id) && !m.read);
    await Promise.all(targets.map((m) => markAsRead(m, mailEmail!)));
    setCheckedIds(new Set());
  }

  function parseEmailAddress(raw: string): { name: string; email: string; company: string } {
    const match = raw.match(/^"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
    if (match) return { name: match[1].trim(), email: match[2].trim(), company: "" };
    return { name: "", email: raw.trim(), company: "" };
  }

  function openDraft(draft: Draft) {
    setEditingDraft(draft);
    setComposing(true);
  }



  function handleComposeClose() {
    setComposing(false);
    setEditingDraft(undefined);
    setComposeInit(undefined);
    setEditingScheduled(undefined);
    scheduled.refresh();
  }

  function openScheduled(item: ScheduledItem) {
    setEditingDraft(undefined);
    setComposeInit(undefined);
    setEditingScheduled(item);
    setComposing(true);
  }

  // 답장 수신자. Reply-To가 있으면 발신자 주소보다 우선한다(공유 메일함·담당자 창구 대응).
  function replyRecipient(mail: Mail): string {
    return mail.replyTo?.trim() || mail.from;
  }

  function handleReply(mail: Mail) {
    const prefix = mail.subject.startsWith("Re:") ? "" : "Re: ";
    setComposeInit({ to: [replyRecipient(mail)], subject: `${prefix}${mail.subject}`, html: quoteHtml(mail) });
    setEditingDraft(undefined);
    setComposing(true);
  }

  // 전체답장 수신자 구성(Gmail 방식).
  //  - 받은 메일: 받는사람 = 발신자(Reply-To 우선), 참조 = 원본 받는사람 + 원본 참조
  //  - 내가 보낸 메일: 원래 수신자 구성을 그대로 유지 (나 자신에게 답장하는 꼴 방지)
  // 어느 쪽이든 내 주소와 중복 주소는 제거한다.
  function replyAllTargets(mail: Mail): { to: string[]; cc: string[] } {
    const me = mailEmail?.toLowerCase();
    const seen = new Set<string>();
    if (me) seen.add(me);

    // 이미 등장한 주소를 걸러내며 목록을 만든다.
    const pick = (raw?: string): string[] => {
      const out: string[] = [];
      for (const chunk of (raw ?? "").split(",")) {
        const addr = chunk.trim();
        if (!addr) continue;
        const email = parseEmailAddress(addr).email.toLowerCase();
        if (!email || seen.has(email)) continue;
        seen.add(email);
        out.push(addr);
      }
      return out;
    };

    const isMine = parseEmailAddress(mail.from).email.toLowerCase() === me;
    if (isMine) {
      const to = pick(mail.to);
      const cc = pick(mail.cc);
      // 수신자가 나 혼자였던 메일이면 최소한 원래 받는사람은 살려둔다.
      return to.length > 0 ? { to, cc } : { to: [mail.to], cc };
    }

    const replyTo = replyRecipient(mail);
    seen.add(parseEmailAddress(replyTo).email.toLowerCase());
    return { to: [replyTo], cc: [...pick(mail.to), ...pick(mail.cc)] };
  }

  function handleReplyAll(mail: Mail) {
    const prefix = mail.subject.startsWith("Re:") ? "" : "Re: ";
    const { to, cc } = replyAllTargets(mail);
    setComposeInit({
      to,
      cc,
      subject: `${prefix}${mail.subject}`,
      html: quoteHtml(mail),
    });
    setEditingDraft(undefined);
    setComposing(true);
  }

  function handleForward(mail: Mail) {
    setComposeInit({
      to: [],
      subject: `Fwd: ${mail.subject}`,
      html: quoteHtml(mail),
      ...(mail.attachments?.length ? { forwardAttachments: mail.attachments } : {}),
    });
    setEditingDraft(undefined);
    setComposing(true);
  }

  function buildAttachmentLinks(mail: Mail): string {
    if (!mail.attachments?.length) return "";
    const origin = window.location.origin;
    const items = mail.attachments.map((att) => {
      const href = att.url
        ? att.url
        : att.r2Key
          ? `${origin}/api/attachment?key=${encodeURIComponent(att.r2Key)}`
          : null;
      return href
        ? `<li><a href="${href}" style="color:#2563eb">${att.name}</a></li>`
        : `<li style="color:#6b7280">${att.name}</li>`;
    }).join("");
    return `<hr style="margin:24px 0;border:none;border-top:1px solid #e5e7eb"><p style="margin:0 0 8px;font-size:13px;color:#6b7280;font-weight:600">첨부파일</p><ul style="margin:0;padding-left:16px;font-size:13px;color:#374151">${items}</ul>`;
  }

  function buildAttachmentLinksTxt(mail: Mail): string {
    if (!mail.attachments?.length) return "";
    const origin = window.location.origin;
    const lines = mail.attachments.map((att) => {
      const href = att.url ?? (att.r2Key ? `${origin}/api/attachment?key=${encodeURIComponent(att.r2Key)}` : null);
      return href ? `- ${att.name} : ${href}` : `- ${att.name}`;
    }).join("\n");
    return `\n\n--- 첨부파일 ---\n${lines}`;
  }

  function buildEml(mail: Mail): string {
    function encodeHeader(str: string): string {
      if (/^[\x00-\x7F]*$/.test(str)) return str;
      return `=?UTF-8?B?${btoa(unescape(encodeURIComponent(str)))}?=`;
    }
    const date = new Date(mail.date || mail.createdAt).toUTCString();
    const body = mail.html
      ? mail.html + buildAttachmentLinks(mail)
      : (mail.text ?? "") + buildAttachmentLinksTxt(mail);
    const lines = [
      `From: ${mail.from}`,
      ...(mail.replyTo ? [`Reply-To: ${mail.replyTo}`] : []),
      `To: ${mail.to}`,
      ...(mail.cc ? [`Cc: ${mail.cc}`] : []),
      ...(mail.bcc ? [`Bcc: ${mail.bcc}`] : []),
      `Subject: ${encodeHeader(mail.subject)}`,
      `Date: ${date}`,
      `MIME-Version: 1.0`,
      mail.html ? `Content-Type: text/html; charset=utf-8` : `Content-Type: text/plain; charset=utf-8`,
      `Content-Transfer-Encoding: 8bit`,
    ];
    return lines.join("\r\n") + "\r\n\r\n" + body;
  }

  function downloadAsEml(mail: Mail) {
    const eml = buildEml(mail);
    const blob = new Blob([eml], { type: "message/rfc822" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(mail.subject || "이메일").replace(/[/\\?%*:|"<>]/g, "_")}.eml`;
    a.click();
    URL.revokeObjectURL(url);

    if (downloadToastTimer.current) clearTimeout(downloadToastTimer.current);
    setDownloadToast("저장됐습니다.");
    downloadToastTimer.current = setTimeout(() => setDownloadToast(null), 4000);
  }

  function quoteHtml(mail: Mail): string {
    const date = new Date(mail.createdAt).toLocaleString("ko-KR");
    const body = mail.html || `<pre>${mail.text ?? ""}</pre>`;
    return `<br><br><p style="margin:0 0 8px 0;color:#9ca3af;font-size:12px;">──────── Original Message ────────</p><div style="color:#6b7280;font-size:13px;"><p style="margin:0 0 4px 0"><b>보낸 사람:</b> ${mail.from}</p><p style="margin:0 0 4px 0"><b>받는 사람:</b> ${mail.to}</p>${mail.cc ? `<p style="margin:0 0 4px 0"><b>참조:</b> ${mail.cc}</p>` : ""}<p style="margin:0 0 4px 0"><b>날짜:</b> ${date}</p><p style="margin:0 0 8px 0"><b>제목:</b> ${mail.subject}</p>${body}</div>`;
  }

  async function handleTrash(mail: Mail, e: React.MouseEvent) {
    e.stopPropagation();
    if (selected?.id === mail.id) setSelected(null);
    await moveToTrash(mail.id, mailEmail!);
  }

  function showToast(msg: string) {
    if (downloadToastTimer.current) clearTimeout(downloadToastTimer.current);
    setDownloadToast(msg);
    downloadToastTimer.current = setTimeout(() => setDownloadToast(null), 4000);
  }

  // 스팸 신고 = 스팸함으로 옮기고 보낸 주소를 차단 목록에 올린다. 이후 그 주소의 메일은
  // 수신 워커가 바로 스팸함에 넣는다. 차단 등록이 실패해도 이동은 이미 끝난 상태로 둔다.
  async function reportSpam(mails: Mail[]): Promise<string> {
    await Promise.all(mails.map((m) => markAsSpam(m.id, mailEmail!)));
    const senders = [...new Set(mails.map((m) => senderAddress(m.from)).filter((a) => a.includes("@")))];
    const results = await Promise.allSettled(senders.map((a) => addSpamBlock(a)));
    const failed = results.filter((r) => r.status === "rejected").length;
    const blocked = senders.length - failed;
    const head = mails.length === 1 ? "스팸함으로 옮겼습니다." : `${mails.length}건을 스팸함으로 옮겼습니다.`;
    const tail = senders.length === 1 && blocked === 1 ? ` 앞으로 ${senders[0]} 메일은 스팸함으로 갑니다.`
      : blocked > 0 ? ` 발신자 ${blocked}곳을 차단했습니다.` : "";
    return head + tail + (failed > 0 ? ` (차단 등록 ${failed}건 실패)` : "");
  }

  // 스팸 아님 = 받은편지함으로 되돌리고 그 발신 주소의 차단을 푼다(도메인 차단은 설정에서 푼다).
  async function unmarkSpam(mails: Mail[]): Promise<string> {
    await Promise.all(mails.map((m) => markAsNotSpam(m.id, mailEmail!)));
    const senders = [...new Set(mails.map((m) => senderAddress(m.from)).filter((a) => a.includes("@")))];
    await Promise.allSettled(senders.map((a) => removeSpamBlock(a)));
    return mails.length === 1 ? "받은편지함으로 옮겼습니다." : `${mails.length}건을 받은편지함으로 옮겼습니다.`;
  }

  async function handleReportSpam(mail: Mail) {
    setSelected(null);
    showToast(await reportSpam([mail]));
  }

  async function handleNotSpam(mail: Mail) {
    setSelected(null);
    showToast(await unmarkSpam([mail]));
  }

  async function handleBulkReportSpam() {
    const targets = allMails.filter((m) => checkedIds.has(m.id));
    if (selected && checkedIds.has(selected.id)) setSelected(null);
    setCheckedIds(new Set());
    showToast(await reportSpam(targets));
  }

  async function handleBulkNotSpam() {
    const targets = allMails.filter((m) => checkedIds.has(m.id));
    if (selected && checkedIds.has(selected.id)) setSelected(null);
    setCheckedIds(new Set());
    showToast(await unmarkSpam(targets));
  }

  async function handleRestore(mail: Mail) {
    setSelected(null);
    await restoreFromTrash(mail.id, mailEmail!);
  }

  async function handlePermanentDelete(mail: Mail) {
    setSelected(null);
    await permanentDelete(mail.id, mailEmail!);
  }

  function toggleCheck(id: string) {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  function selectAll() {
    if (folder === "draft") setCheckedIds(new Set(filteredDrafts.map((d) => d.id)));
    else setCheckedIds(new Set(displayedMails.filter((m) => !m.live).map((m) => m.id)));
  }

  async function handleBulkDownload() {
    const MAX = 50;
    const all = currentMails.filter((m) => checkedIds.has(m.id));
    const targets = all.slice(0, MAX);
    if (!targets.length) return;

    const zip = new JSZip();
    const usedNames = new Map<string, number>();
    for (const mail of targets) {
      const base = (mail.subject || "이메일").replace(/[/\\?%*:|"<>]/g, "_");
      const count = usedNames.get(base) ?? 0;
      usedNames.set(base, count + 1);
      const filename = count === 0 ? `${base}.eml` : `${base} (${count}).eml`;
      zip.file(filename, buildEml(mail));
    }

    const blob = await zip.generateAsync({ type: "blob" });
    const today = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `메일_${targets.length}건_${today}.zip`;
    a.click();
    URL.revokeObjectURL(url);

    const msg = all.length > MAX
      ? `상위 ${MAX}건만 저장됐습니다. (선택: ${all.length}건)`
      : `${targets.length}건 저장됐습니다.`;
    if (downloadToastTimer.current) clearTimeout(downloadToastTimer.current);
    setDownloadToast(msg);
    downloadToastTimer.current = setTimeout(() => setDownloadToast(null), 4000);
  }

  async function handleBulkTrash() {
    await Promise.all([...checkedIds].map((id) => moveToTrash(id, mailEmail!)));
    if (selected && checkedIds.has(selected.id)) setSelected(null);
    setCheckedIds(new Set());
  }

  async function handleBulkRestore() {
    await Promise.all([...checkedIds].map((id) => restoreFromTrash(id, mailEmail!)));
    if (selected && checkedIds.has(selected.id)) setSelected(null);
    setCheckedIds(new Set());
  }

  async function handleBulkPermanentDelete() {
    if (!confirm(`${checkedIds.size}개를 영구 삭제할까요?`)) return;
    await Promise.all([...checkedIds].map((id) => permanentDelete(id, mailEmail!)));
    if (selected && checkedIds.has(selected.id)) setSelected(null);
    setCheckedIds(new Set());
  }

  async function handleBulkDeleteDraft() {
    await Promise.all([...checkedIds].map((id) => deleteDraft(id)));
    setCheckedIds(new Set());
  }

  function handleBulkCompose() {
    const recipients = [...checkedIds]
      .map((id) => displayedMails.find((m) => m.id === id))
      .filter(Boolean)
      .map((m) => folder === "sent" ? m!.to.split(",").map((s) => s.trim()) : [m!.from])
      .flat()
      .filter((v, i, arr) => arr.indexOf(v) === i);
    setComposeInit({ to: recipients });
    setEditingDraft(undefined);
    setComposing(true);
    setCheckedIds(new Set());
  }

  async function handleDeleteDraft(id: string, e: React.MouseEvent) {
    e.stopPropagation();
    await deleteDraft(id);
  }

  // 라벨 핸들러
  async function handleCreateLabel() {
    if (!newLabelName.trim() || !user?.email) return;
    await createLabel(mailEmail!, newLabelName.trim(), newLabelColor);
    setNewLabelName("");
    setNewLabelColor("blue");
    setShowLabelCreate(false);
  }

  async function handleUpdateLabel() {
    if (!editLabelModal || !editLabelModal.name.trim()) return;
    await updateLabel(editLabelModal.id, editLabelModal.name.trim(), editLabelModal.color);
    setEditLabelModal(null);
  }

  async function handleDeleteLabel(labelId: string) {
    await deleteLabel(labelId);
    if (activeLabel === labelId) setActiveLabel(null);
    setDeleteLabelConfirm(null);
  }

  async function handleToggleLabel(mailId: string, labelId: string, hasLabel: boolean) {
    // 낙관적 업데이트: Firestore 응답 기다리지 않고 즉시 반영
    setSelected((prev) => {
      if (!prev || prev.id !== mailId) return prev;
      const cur = prev.labels ?? [];
      return { ...prev, labels: hasLabel ? cur.filter((l) => l !== labelId) : [...cur, labelId] };
    });
    if (hasLabel) {
      await removeLabelFromMail(mailId, labelId);
    } else {
      await addLabelToMail(mailId, labelId);
    }
  }

  function handleActivateLabel(labelId: string) {
    if (activeLabel === labelId) {
      setActiveLabel(null);
    } else {
      setActiveLabel(labelId);
      setActiveImapFolder(null);
      if (folder === "draft" || folder === "scheduled" || folder === "trash" || folder === "spam") setFolder("inbox");
      setSelected(null);
      setCheckedIds(new Set());
    }
    setMobilePane("list");
    setTimeout(() => setShowMobileSidebar(false), 150);
  }

  function handleActivateImapFolder(folderName: string) {
    if (activeImapFolder === folderName) {
      setActiveImapFolder(null);
    } else {
      setActiveImapFolder(folderName);
      setActiveLabel(null);
      if (folder === "draft" || folder === "scheduled" || folder === "trash" || folder === "spam") setFolder("inbox");
      setSelected(null);
      setCheckedIds(new Set());
    }
    setMobilePane("list");
    setTimeout(() => setShowMobileSidebar(false), 150);
  }

  const folderLabel: Record<Folder, string> = {
    inbox: "받은편지함",
    sent: "보낸편지함",
    draft: "임시보관함",
    scheduled: "예약 메일함",
    spam: "스팸함",
    trash: "휴지통",
  };

  const q = searchQuery.trim().toLowerCase();
  const listLoaded = mailsLoaded;
  // 아카이브에 이미 있는 메일은 그쪽을 보여준다.
  const archivedIds = new Set(liveInbox.items.length > 0 ? allMails.map((m) => m.id) : []);
  const liveMails = liveInbox.items.filter((m) => !archivedIds.has(m.id));
  const viewMails = liveMails.length > 0
    ? [...allMails, ...liveMails].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    : allMails;
  const inboxUnread = countInboxUnread(viewMails);
  const imapFolders = listImapFolders(viewMails);
  const trashMails = selectTrash(allMails);
  const spamMails = selectSpam(allMails);

  // 상세검색 결과가 있으면 그걸, 없으면 현재 폴더 전체를 대상으로 삼는다.
  const currentMails = folder === "trash"
    ? trashMails
    : folder === "spam"
    ? spamMails
    : advancedResults ?? selectMails(viewMails, {
        folder: folder as "inbox" | "sent",
        imapFolder: activeImapFolder,
        labelId: activeLabel,
      });

  const filteredMails = q
    ? currentMails.filter((m) =>
        m.subject.toLowerCase().includes(q) ||
        m.from.toLowerCase().includes(q) ||
        m.to.toLowerCase().includes(q) ||
        (m.text ?? "").toLowerCase().includes(q) ||
        // 첨부 파일명도 검색 대상 — 오브젝트 스토리지(R2/B2)는 prefix 나열만 되고 파일명
        // 부분검색이 없어서, "계약서" 같은 검색은 여기 메타데이터로만 가능하다.
        (m.attachments ?? []).some((a) => a.name?.toLowerCase().includes(q))
      )
    : currentMails;

  const unreadFiltered = unreadOnly ? filteredMails.filter((m) => !m.read) : filteredMails;
  const matchedMails = noLabelOnly
    ? unreadFiltered.filter((m) => !m.labels?.length)
    : unreadFiltered;

  // 필터를 모두 거친 뒤에 자르므로 페이지당 건수가 항상 일정하고 총 페이지 수도 정확하다.
  const totalPages = Math.max(1, Math.ceil(matchedMails.length / pageSize));
  const currentPage = Math.min(pageIndex, totalPages);
  const displayedMails = matchedMails.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  const filteredDrafts = q
    ? drafts.filter((d) =>
        (d.subject ?? "").toLowerCase().includes(q) ||
        (d.to ?? "").toLowerCase().includes(q)
      )
    : drafts;

  // 현재 헤더 타이틀
  const activeLabelObj = activeLabel ? labels.find((l) => l.id === activeLabel) : null;
  const listTitle = activeImapFolder ?? (activeLabelObj ? activeLabelObj.name : folderLabel[folder]);

  return (
    <div className="h-screen flex bg-zinc-50 overflow-hidden">
      {/* 데몬 오류 토스트 */}
      {daemonError && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[100] flex items-start gap-3 bg-red-50 border border-red-200 text-red-800 text-sm px-4 py-3 rounded-xl shadow-lg max-w-sm w-full">
          <div className="flex-1 flex flex-col gap-1">
            <span>{daemonError}</span>
            {daemonLastSuccess && (
              <span className="text-xs text-red-400">최종 백업: {daemonLastSuccess}</span>
            )}
          </div>
          <button onClick={() => setDaemonError(null)} className="text-red-400 hover:text-red-600 shrink-0">✕</button>
        </div>
      )}

      {/* 다운로드 토스트 */}
      {downloadToast && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[100] flex items-center gap-3 bg-zinc-900 text-white text-sm px-4 py-3 rounded-xl shadow-lg max-w-sm w-full">
          <span className="flex-1">{downloadToast}</span>
          <button onClick={() => setDownloadToast(null)} className="text-zinc-400 hover:text-white shrink-0">✕</button>
        </div>
      )}

      {/* 모바일 사이드바 오버레이 */}
      {showMobileSidebar && (
        <div className="fixed inset-0 bg-black/20 z-30 lg:hidden" onClick={() => setShowMobileSidebar(false)} />
      )}

      {/* 사이드바 */}
      <aside className={`fixed inset-y-0 left-0 z-40 w-64 bg-white border-r border-zinc-200 flex flex-col p-4 gap-1 overflow-y-auto transition-transform duration-200 lg:static lg:translate-x-0 lg:w-52 ${showMobileSidebar ? "translate-x-0" : "-translate-x-full"}`}>
        <div className="flex items-center gap-2 text-sm font-semibold text-zinc-900 mb-4"><img src="/logo.png" alt="" className="w-6 h-6 shrink-0" />{process.env.NEXT_PUBLIC_APP_NAME ?? `${process.env.NEXT_PUBLIC_MAIL_DOMAIN ?? "mdl.kr"} 메일`}</div>

        {/* 폴더 목록 */}
        {(["inbox", "sent", "draft", "scheduled", "spam", "trash"] as Folder[]).map((f) => (
          <button
            key={f}
            onClick={() => { setFolder(f); setActiveLabel(null); setActiveImapFolder(null); setMobilePane("list"); setTimeout(() => setShowMobileSidebar(false), 150); }}
            className={`text-left text-sm px-3 py-2 rounded-lg active:bg-zinc-100 ${folder === f && !activeLabel ? "bg-zinc-100 font-medium text-zinc-900" : "text-zinc-600 hover:bg-zinc-50"}`}
          >
            {folderLabel[f]}
            {f === "inbox" && inboxUnread > 0 && (
              <span className="ml-2 text-xs bg-zinc-900 text-white rounded-full px-1.5 py-0.5">
                {inboxUnread}
              </span>
            )}
            {f === "draft" && drafts.length > 0 && (
              <span className="ml-2 text-xs bg-zinc-400 text-white rounded-full px-1.5 py-0.5">
                {drafts.length}
              </span>
            )}
            {f === "scheduled" && scheduled.items.length > 0 && (
              <span className={`ml-2 text-xs text-white rounded-full px-1.5 py-0.5 ${scheduledFailed ? "bg-red-500" : "bg-zinc-400"}`}>
                {scheduled.items.length}
              </span>
            )}
            {f === "spam" && spamMails.length > 0 && (
              <span className="ml-2 text-xs bg-zinc-400 text-white rounded-full px-1.5 py-0.5">
                {spamMails.length}
              </span>
            )}
            {f === "trash" && trashMails.length > 0 && (
              <span className="ml-2 text-xs bg-zinc-400 text-white rounded-full px-1.5 py-0.5">
                {trashMails.length}
              </span>
            )}
          </button>
        ))}

        {/* 라벨 섹션 */}
        <div className="mt-3 pt-3 border-t border-zinc-100">
          <div className="flex items-center justify-between mb-1 px-1">
            <span className="text-xs font-medium text-zinc-400 uppercase tracking-wide">라벨</span>
            <button
              onClick={() => setShowLabelCreate((v) => !v)}
              className="text-zinc-400 hover:text-zinc-700 text-base leading-none w-5 h-5 flex items-center justify-center rounded hover:bg-zinc-100"
            >
              +
            </button>
          </div>

          {showLabelCreate && (
            <div className="flex flex-col gap-2 mb-2 p-2 bg-zinc-50 rounded-lg border border-zinc-100">
              <input
                type="text"
                placeholder="라벨 이름"
                value={newLabelName}
                onChange={(e) => setNewLabelName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleCreateLabel();
                  if (e.key === "Escape") setShowLabelCreate(false);
                }}
                autoFocus
                className="w-full px-2 py-1 text-xs border border-zinc-200 rounded text-black outline-none focus:border-zinc-400 bg-white"
              />
              <div className="flex gap-1.5 flex-wrap items-center">
                {LABEL_COLORS.map((c) => (
                  <button
                    key={c.value}
                    type="button"
                    onClick={() => setNewLabelColor(c.value)}
                    className={`w-4 h-4 rounded-full ${c.dot} transition-transform ${newLabelColor === c.value ? "ring-2 ring-offset-1 ring-zinc-500 scale-110" : ""}`}
                  />
                ))}
                {/* 커스텀 팔레트 */}
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => colorInputRef.current?.click()}
                    style={newLabelColor.startsWith("#") ? { backgroundColor: newLabelColor } : { background: "conic-gradient(red,yellow,lime,cyan,blue,magenta,red)" }}
                    className={`w-4 h-4 rounded-full transition-transform ${newLabelColor.startsWith("#") ? "ring-2 ring-offset-1 ring-zinc-500 scale-110" : ""}`}
                    title="커스텀 색상"
                  />
                  <input
                    ref={colorInputRef}
                    type="color"
                    value={newLabelColor.startsWith("#") ? newLabelColor : "#6366f1"}
                    onChange={(e) => setNewLabelColor(e.target.value)}
                    className="sr-only"
                  />
                </div>
              </div>
              <button
                onClick={handleCreateLabel}
                disabled={!newLabelName.trim()}
                className="text-xs px-2 py-1 rounded bg-zinc-900 text-white disabled:opacity-40 hover:bg-zinc-700"
              >
                만들기
              </button>
            </div>
          )}

          {labels.map((label) => {
            const { dotClass, dotStyle } = resolveLabelColor(label.color);
            const isActive = activeLabel === label.id;
            const menuOpen = labelMenuId === label.id;
            return (
              <div key={label.id} className="relative group">
                <button
                  onClick={() => handleActivateLabel(label.id)}
                  className={`w-full text-left text-sm px-3 py-1.5 rounded-lg flex items-center gap-2 active:bg-zinc-100 ${isActive ? "bg-zinc-100 font-medium text-zinc-900" : "text-zinc-600 hover:bg-zinc-50"}`}
                >
                  <span className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`} style={dotStyle} />
                  <span className="flex-1 truncate text-xs">{label.name}</span>
                  <span
                    role="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (menuOpen) { setLabelMenuId(null); setLabelMenuPos(null); return; }
                      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                      setLabelMenuPos({ top: rect.bottom + 4, left: rect.left });
                      setLabelMenuId(label.id);
                    }}
                    className={`hidden group-hover:flex items-center justify-center w-4 h-4 text-zinc-400 hover:text-zinc-700 text-xs leading-none rounded hover:bg-zinc-200 ${menuOpen ? "!flex text-zinc-700" : ""}`}
                  >
                    ···
                  </span>
                </button>
              </div>
            );
          })}
        </div>

        {imapFolders.length > 0 && (
          <div className="mt-3 pt-3 border-t border-zinc-100">
            <div className="px-1 mb-1">
              <span className="text-xs font-medium text-zinc-400 uppercase tracking-wide">폴더</span>
            </div>
            {imapFolders.map((f) => (
              <button
                key={f}
                onClick={() => handleActivateImapFolder(f)}
                className={`w-full text-left text-sm px-3 py-1.5 rounded-lg flex items-center gap-2 active:bg-zinc-100 ${activeImapFolder === f ? "bg-zinc-100 font-medium text-zinc-900" : "text-zinc-600 hover:bg-zinc-50"}`}
              >
                <span className="w-2 h-2 rounded-sm bg-zinc-300 shrink-0" />
                <span className="flex-1 truncate text-xs">{f}</span>
              </button>
            ))}
          </div>
        )}

        <div className="flex-1" />
        {isAdmin && (
          <button
            onClick={() => router.push("/admin")}
            className="text-left text-sm px-3 py-2 rounded-lg text-zinc-500 hover:bg-zinc-50"
          >
            관리자
          </button>
        )}
        <button
          onClick={() => router.push("/contacts")}
          className="text-left text-sm px-3 py-2 rounded-lg text-zinc-500 hover:bg-zinc-50"
        >
          주소록
        </button>
        <button
          onClick={() => router.push("/settings")}
          className="text-left text-sm px-3 py-2 rounded-lg text-zinc-500 hover:bg-zinc-50"
        >
          설정
        </button>
        <div className="text-xs text-zinc-500 truncate">{mailEmail}</div>
        {!daemonError && daemonLastSuccess && (
          <div className="text-xs text-zinc-400">최종 백업: {daemonLastSuccess}</div>
        )}
        <button
          onClick={() => signOut(auth).then(() => router.push("/"))}
          className="text-left text-sm px-3 py-2 rounded-lg text-zinc-500 hover:bg-zinc-50"
        >
          로그아웃
        </button>
      </aside>

      {/* 메일 목록 */}
      <div
        className={`border-r border-zinc-200 bg-white flex-col w-full shrink-0 ${mobilePane === "viewer" ? "hidden lg:flex" : "flex"}`}
        style={{ width: isDesktop ? listWidth : undefined }}
      >
        <div className="border-b border-zinc-200 px-4 py-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <button
              onClick={() => setShowMobileSidebar(true)}
              className="lg:hidden text-zinc-500 hover:text-zinc-900 text-lg leading-none shrink-0"
              aria-label="메뉴"
            >
              ☰
            </button>
            <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-2 truncate">
              {activeLabelObj && (() => {
                const { dotClass, dotStyle } = resolveLabelColor(activeLabelObj.color);
                return <span className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`} style={dotStyle} />;
              })()}
              {listTitle}
            </h2>
          </div>
          <button
            onClick={() => { setEditingDraft(undefined); setComposeInit(undefined); setComposing(true); }}
            className="rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-zinc-700 shrink-0"
          >
            메일 쓰기
          </button>
        </div>

        {checkedIds.size > 0 ? (
          <div className="px-3 py-2 border-b border-zinc-100 bg-zinc-50 flex items-center gap-2 flex-wrap">
            <span className="text-xs text-zinc-500 shrink-0">{checkedIds.size}개 선택</span>
            <button onClick={selectAll} className="text-xs text-zinc-500 hover:text-zinc-900">전체선택</button>
            <div className="flex-1" />
            {folder === "trash" ? (
              <>
                <button onClick={handleBulkRestore} className="text-xs px-2 py-1 rounded border border-zinc-200 text-zinc-600 hover:bg-white">복원</button>
                <button onClick={handleBulkDownload} className="text-xs px-2 py-1 rounded border border-zinc-200 text-zinc-600 hover:bg-white">다운로드</button>
                <button onClick={handleBulkPermanentDelete} className="text-xs px-2 py-1 rounded border border-red-200 text-red-500 hover:bg-red-50">영구삭제</button>
              </>
            ) : folder === "spam" ? (
              <>
                <button onClick={handleBulkNotSpam} className="text-xs px-2 py-1 rounded border border-zinc-200 text-zinc-600 hover:bg-white">스팸 아님</button>
                <button onClick={handleBulkTrash} className="text-xs px-2 py-1 rounded border border-zinc-200 text-zinc-600 hover:bg-white">삭제</button>
              </>
            ) : folder === "draft" ? (
              <button onClick={handleBulkDeleteDraft} className="text-xs px-2 py-1 rounded border border-red-200 text-red-500 hover:bg-red-50">삭제</button>
            ) : (
              <>
                {folder === "inbox" && (() => {
                  const hasUnread = displayedMails.some((m) => checkedIds.has(m.id) && !m.read);
                  const hasRead = displayedMails.some((m) => checkedIds.has(m.id) && m.read);
                  return (
                    <>
                      {hasUnread && <button onClick={handleBulkMarkRead} className="text-xs px-2 py-1 rounded border border-zinc-200 text-zinc-600 hover:bg-white">읽음 처리</button>}
                      {hasRead && <button onClick={handleBulkMarkUnread} className="text-xs px-2 py-1 rounded border border-zinc-200 text-zinc-600 hover:bg-white">읽지 않음</button>}
                    </>
                  );
                })()}
                <button onClick={handleBulkDownload} className="text-xs px-2 py-1 rounded border border-zinc-200 text-zinc-600 hover:bg-white">다운로드</button>
                {folder === "inbox" && (
                  <button onClick={handleBulkReportSpam} className="text-xs px-2 py-1 rounded border border-zinc-200 text-zinc-600 hover:bg-white">스팸 신고</button>
                )}
                <button onClick={handleBulkTrash} className="text-xs px-2 py-1 rounded border border-zinc-200 text-zinc-600 hover:bg-white">삭제</button>
                <button onClick={handleBulkCompose} className="text-xs px-2 py-1 rounded border border-zinc-200 text-zinc-600 hover:bg-white">단체발송</button>
              </>
            )}
            <button onClick={() => setCheckedIds(new Set())} className="text-xs text-zinc-400 hover:text-zinc-600">취소</button>
          </div>
        ) : (
          <div className="px-3 py-2 border-b border-zinc-100 flex gap-2 items-center">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => { setSearchQuery(e.target.value); setAdvancedResults(null); }}
              placeholder="검색 (보낸사람, 제목, 내용, 첨부파일명)"
              className="flex-1 text-xs px-3 py-1.5 rounded-lg border border-zinc-200 bg-zinc-50 text-black placeholder-zinc-400 outline-none focus:border-zinc-400"
            />
            {(folder === "inbox" || folder === "sent") && (
              <div className="relative shrink-0" ref={advancedSearchRef}>
                <button
                  onClick={() => setShowAdvancedSearch((v) => !v)}
                  className={`text-xs px-2 py-1.5 rounded-lg border transition-colors ${showAdvancedSearch || advancedResults !== null ? "bg-zinc-900 text-white border-zinc-900" : "border-zinc-200 text-zinc-600 hover:bg-zinc-50"}`}
                >
                  상세검색
                </button>
                {showAdvancedSearch && (
                  <AdvancedSearchModal
                    onClose={() => setShowAdvancedSearch(false)}
                    onSearch={handleAdvancedSearch}
                    searching={advancedSearching}
                    error={advancedError}
                  />
                )}
              </div>
            )}
            {folder !== "draft" && folder !== "scheduled" && (
              <div className="relative shrink-0" ref={filterDropdownRef}>
                <button
                  onClick={() => setShowFilterDropdown((v) => !v)}
                  className={`flex items-center justify-center w-7 h-7 rounded-lg border transition-colors ${unreadOnly || noLabelOnly ? "bg-zinc-900 text-white border-zinc-900" : "border-zinc-200 text-zinc-400 hover:text-zinc-600 hover:border-zinc-300"}`}
                  title="필터"
                >
                  <Funnel size={13} />
                </button>
                {showFilterDropdown && (
                  <div className="absolute right-0 top-full mt-1 w-36 bg-white border border-zinc-200 rounded-xl shadow-lg z-20 py-1">
                    <label className="flex items-center gap-2.5 px-3 py-2 hover:bg-zinc-50 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={unreadOnly}
                        onChange={() => setUnreadOnly((v) => !v)}
                        className="accent-zinc-800"
                      />
                      <span className="text-xs text-zinc-700">안읽음</span>
                    </label>
                    <label className="flex items-center gap-2.5 px-3 py-2 hover:bg-zinc-50 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={noLabelOnly}
                        onChange={() => setNoLabelOnly((v) => !v)}
                        className="accent-zinc-800"
                      />
                      <span className="text-xs text-zinc-700">라벨 없음</span>
                    </label>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {advancedSearching && (
          <div className="px-3 py-2 border-b border-zinc-100 text-xs text-zinc-400">상세검색 중...</div>
        )}
        {advancedError && (
          <div className="px-3 py-2 border-b border-zinc-100 text-xs text-red-500">상세검색 실패: {advancedError}</div>
        )}
        {advancedResults !== null && !advancedSearching && (
          <div className="px-3 py-2 border-b border-zinc-100 bg-zinc-50 flex items-center justify-between">
            <span className="text-xs text-zinc-500">상세검색 결과 {advancedResults.length}건</span>
            <button onClick={() => setAdvancedResults(null)} className="text-xs text-zinc-400 hover:text-zinc-600">검색 초기화</button>
          </div>
        )}

        {folder === "inbox" && liveInbox.enabled && (
          <div className="px-3 py-1.5 border-b border-zinc-100 flex items-center justify-between gap-2 text-xs">
            <span className={`truncate ${liveInbox.error || !liveInbox.online ? "text-amber-700" : "text-zinc-400"}`}>
              회사 메일함 · {liveInbox.error ?? (!liveInbox.online ? "회사 PC 응답 없음" : liveInbox.refreshing ? "가져오는 중..." : "연결됨")}
              {liveInbox.fetchedAt && ` · ${Math.max(0, Math.floor((liveInbox.now - Date.parse(liveInbox.fetchedAt)) / 60_000))}분 전 기준`}
            </span>
            <button onClick={liveInbox.refresh} disabled={liveInbox.refreshing} className="shrink-0 text-zinc-400 hover:text-zinc-600 disabled:opacity-40">
              새로고침
            </button>
          </div>
        )}

        {scheduledFailed > 0 && folder !== "scheduled" && (
          <button
            onClick={() => { setFolder("scheduled"); setActiveLabel(null); setActiveImapFolder(null); }}
            className="px-3 py-2 border-b border-red-100 bg-red-50 text-left text-xs text-red-700"
          >
            예약 발송에 실패한 메일이 {scheduledFailed}통 있습니다. 확인하기 ›
          </button>
        )}

        <div className="flex-1 overflow-y-auto">
          {folder === "scheduled" ? (
            <ScheduledList items={scheduled.items} loaded={scheduled.loaded} error={scheduled.error} onEdit={openScheduled} onChanged={scheduled.refresh} />
          ) : folder === "draft" ? (
            !draftsLoaded ? (
              <MailListSkeleton rows={4} label="임시보관함을 불러오는 중" />
            ) : filteredDrafts.length === 0 ? (
              <div className="flex items-center justify-center h-32 text-sm text-zinc-400">{q ? "검색 결과가 없습니다." : "임시저장된 메일이 없습니다."}</div>
            ) : (
              filteredDrafts.map((draft) => (
                <div key={draft.id} className={`flex items-stretch border-b border-zinc-100 hover:bg-zinc-50 group ${checkedIds.has(draft.id) ? "bg-zinc-50" : ""}`}>
                  <div className="flex items-center pl-3 pr-1 cursor-pointer w-8 shrink-0" onClick={(e) => { e.stopPropagation(); toggleCheck(draft.id); }}>
                    {checkedIds.has(draft.id)
                      ? <CheckSquare size={15} className="text-zinc-700" />
                      : <span className={checkedIds.size > 0 ? "block" : "hidden group-hover:block"}><Square size={15} className="text-zinc-300" /></span>
                    }
                  </div>
                  <button onClick={() => openDraft(draft)} className="flex-1 text-left px-3 py-4 min-w-0">
                    <div className="flex items-center justify-between mb-1.5">
                      <span className="text-xs text-zinc-500 truncate">{draft.to || "(받는 사람 없음)"}</span>
                      <div className="flex items-center gap-1 shrink-0 ml-2">
                        <span className="text-xs text-zinc-400">
                          {new Date(draft.updatedAt).toLocaleDateString("ko-KR", { month: "short", day: "numeric" })}
                        </span>
                        <span onClick={(e) => handleDeleteDraft(draft.id, e)} className="hidden group-hover:inline text-zinc-300 hover:text-zinc-500 text-xs px-1">✕</span>
                      </div>
                    </div>
                    <div className="text-sm truncate text-zinc-600">{draft.subject || "(제목 없음)"}</div>
                  </button>
                </div>
              ))
            )
          ) : mailsError ? (
            <div className="flex items-center justify-center h-32 px-4 text-sm text-red-500 text-center">
              메일을 불러오지 못했습니다: {mailsError}
            </div>
          ) : !listLoaded ? (
            <MailListSkeleton label={`${folderLabel[folder]}을 불러오는 중`} />
          ) : displayedMails.length === 0 ? (
            <div className="flex items-center justify-center h-32 text-sm text-zinc-400">
              {advancedResults !== null ? "상세검색 결과가 없습니다." : q ? "검색 결과가 없습니다." : activeLabel ? "이 라벨의 메일이 없습니다." : { inbox: "받은 메일이 없습니다.", sent: "보낸 메일이 없습니다.", trash: "휴지통이 비어있습니다.", spam: "스팸함이 비어있습니다.", draft: "", scheduled: "" }[folder]}
            </div>
          ) : (
            <>
            {displayedMails.map((mail) => {
              const mailLabelDots = (mail.labels ?? [])
                .map((lid) => labels.find((l) => l.id === lid))
                .filter(Boolean) as Label[];
              return (
                <div key={mail.id} className={`flex items-stretch border-b border-zinc-100 hover:bg-zinc-50 group ${selected?.id === mail.id || checkedIds.has(mail.id) ? "bg-zinc-50" : ""}`}>
                  <div className="flex items-center pl-3 pr-1 cursor-pointer w-8 shrink-0" onClick={(e) => { e.stopPropagation(); if (!mail.live) toggleCheck(mail.id); }}>
                    {mail.live ? (
                      !mail.read
                        ? <MailIcon size={15} className="text-teal-400" />
                        : <MailOpen size={15} className="text-zinc-300" />
                    ) : checkedIds.has(mail.id) ? (
                      <CheckSquare size={15} className="text-zinc-700" />
                    ) : (
                      <>
                        <span className={checkedIds.size > 0 ? "hidden" : "group-hover:hidden"}>
                          {!mail.read
                            ? <MailIcon size={15} className="text-teal-400" />
                            : <MailOpen size={15} className="text-zinc-300" />
                          }
                        </span>
                        <span className={checkedIds.size > 0 ? "block" : "hidden group-hover:block"}>
                          <Square size={15} className="text-zinc-300" />
                        </span>
                      </>
                    )}
                  </div>
                  <button onClick={() => handleSelect(mail)} className="flex-1 text-left px-3 py-4 min-w-0">
                    <div className="flex items-center justify-between mb-1.5">
                      <span className={`text-xs truncate ${!mail.read ? "font-semibold text-zinc-900" : "text-zinc-500"}`}>
                        {folder === "sent" ? mail.to : mail.from}
                      </span>
                      <div className="flex items-center gap-1 shrink-0 ml-2">
                        <span className="text-xs text-zinc-400">
                          {new Date(mail.createdAt).toLocaleDateString("ko-KR", { month: "short", day: "numeric" })}
                        </span>
                        {folder !== "trash" && !mail.live && (
                          <span
                            onClick={(e) => handleTrash(mail, e)}
                            className="hidden group-hover:inline text-zinc-300 hover:text-red-400 text-xs px-1"
                            title="휴지통으로 이동"
                          >
                            🗑
                          </span>
                        )}
                      </div>
                    </div>
                    <div className={`text-sm truncate ${!mail.read ? "font-medium text-zinc-900" : "text-zinc-600"}`}>
                      {mail.live && <span className="mr-1 text-[10px] text-sky-700 bg-sky-50 rounded px-1 align-middle">회사</span>}
                      {mail.failed && <span className="mr-1">⚠️</span>}
                      {mail.subject}
                    </div>
                    {mailLabelDots.length > 0 && (
                      <div className="flex gap-0.5 mt-1">
                        {mailLabelDots.map((lbl) => {
                          const { dotClass, dotStyle } = resolveLabelColor(lbl.color);
                          return <span key={lbl.id} className={`w-1.5 h-1.5 rounded-full ${dotClass}`} style={dotStyle} title={lbl.name} />;
                        })}
                      </div>
                    )}
                  </button>
                </div>
              );
            })}
            {totalPages > 1 && (
              <div className="p-3 flex flex-col items-center gap-1.5">
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => setPageIndex(currentPage - 1)}
                    disabled={currentPage === 1}
                    className="text-xs px-2 py-1 rounded border border-zinc-200 text-zinc-600 hover:bg-zinc-50 disabled:opacity-40"
                  >
                    ‹ 이전
                  </button>
                  {Array.from({ length: totalPages }, (_, i) => i + 1)
                    .filter((n) => n === 1 || n === totalPages || Math.abs(n - currentPage) <= 2)
                    .reduce<number[]>((acc, n) => {
                      if (acc.length > 0 && n - acc[acc.length - 1] > 1) acc.push(-1);
                      acc.push(n);
                      return acc;
                    }, [])
                    .map((n, idx) =>
                      n === -1 ? (
                        <span key={`ellipsis-${idx}`} className="text-xs text-zinc-300 px-1">···</span>
                      ) : (
                        <button
                          key={n}
                          onClick={() => setPageIndex(n)}
                          className={`text-xs w-7 h-7 rounded border ${n === currentPage ? "bg-zinc-900 text-white border-zinc-900" : "border-zinc-200 text-zinc-600 hover:bg-zinc-50"}`}
                        >
                          {n}
                        </button>
                      )
                    )}
                  <button
                    onClick={() => setPageIndex(currentPage + 1)}
                    disabled={currentPage === totalPages}
                    className="text-xs px-2 py-1 rounded border border-zinc-200 text-zinc-600 hover:bg-zinc-50 disabled:opacity-40"
                  >
                    다음 ›
                  </button>
                </div>
                <span className="text-xs text-zinc-400">
                  {matchedMails.length.toLocaleString()}건 중 {((currentPage - 1) * pageSize + 1).toLocaleString()}–
                  {Math.min(currentPage * pageSize, matchedMails.length).toLocaleString()}
                </span>
              </div>
            )}
            </>
          )}
        </div>
      </div>

      {/* 리사이저 핸들 */}
      <div
        className="hidden lg:flex w-1 cursor-col-resize shrink-0 items-center justify-center group hover:bg-blue-400 active:bg-blue-500 transition-colors bg-transparent z-10"
        onMouseDown={(e) => {
          isResizing.current = true;
          resizeStartX.current = e.clientX;
          resizeStartWidth.current = listWidth;
          e.preventDefault();

          const onMove = (ev: MouseEvent) => {
            if (!isResizing.current) return;
            const delta = ev.clientX - resizeStartX.current;
            setListWidth(Math.min(600, Math.max(200, resizeStartWidth.current + delta)));
          };
          const onUp = () => {
            isResizing.current = false;
            window.removeEventListener("mousemove", onMove);
            window.removeEventListener("mouseup", onUp);
          };
          window.addEventListener("mousemove", onMove);
          window.addEventListener("mouseup", onUp);
        }}
      />

      {/* 메일 뷰어 */}
      <main className={`flex-col min-h-0 flex-1 ${mobilePane === "list" ? "hidden lg:flex" : "flex"}`}>
        {/* 모바일 뒤로가기 버튼 */}
        <div className="lg:hidden border-b border-zinc-200 px-3 py-2.5 shrink-0">
          <button
            onClick={() => setMobilePane("list")}
            className="flex items-center gap-1.5 text-sm font-medium text-zinc-600 active:text-zinc-900 px-2 py-1.5 rounded-lg active:bg-zinc-100"
          >
            ← 목록
          </button>
        </div>
        {selected && folder !== "draft" && folder !== "scheduled" ? (
          <div className="flex flex-col flex-1 min-h-0">
          <div className="flex-1 overflow-y-auto p-4 lg:p-8 min-h-0">
            <div className="flex flex-col gap-3 mb-4">
              <h1 className="text-xl font-semibold text-zinc-900 leading-snug">{selected.subject}</h1>
              <div className="flex gap-2 flex-wrap">
                {selected.live ? (
                  selected.live.bodyLoaded && (
                    <>
                      <button onClick={() => handleReply(selected)} className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 active:bg-zinc-100">답장</button>
                      {replyAllTargets(selected).cc.length > 0 && (
                        <button onClick={() => handleReplyAll(selected)} className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 active:bg-zinc-100">전체답장</button>
                      )}
                      {/* 첨부는 아직 새 메일로 옮겨 담지 못하므로, 빠진 채 나가지 않게 전달을 숨긴다. */}
                      {selected.attachments.length === 0 && (
                        <button onClick={() => handleForward(selected)} className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 active:bg-zinc-100">전달</button>
                      )}
                    </>
                  )
                ) : folder === "trash" ? (
                  <>
                    <button onClick={() => handleRestore(selected)} className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 active:bg-zinc-100">복원</button>
                    <button onClick={() => handlePermanentDelete(selected)} className="rounded-lg border border-red-200 px-3 py-1.5 text-xs font-medium text-red-500 hover:bg-red-50 active:bg-red-100">영구 삭제</button>
                  </>
                ) : folder === "spam" ? (
                  <>
                    <button onClick={() => handleNotSpam(selected)} className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 active:bg-zinc-100">스팸 아님</button>
                    <button onClick={(e) => handleTrash(selected, e)} className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-red-50 hover:text-red-500 hover:border-red-200">삭제</button>
                  </>
                ) : (
                  <>
                    {folder === "inbox" && (
                      <button onClick={() => handleMarkUnread(selected)} className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 active:bg-zinc-100">안읽음</button>
                    )}
                    <button onClick={() => handleReply(selected)} className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 active:bg-zinc-100">답장</button>
                    {/* 참조가 없어도 받는사람이 여럿이면 전체답장이 의미가 있다 */}
                    {replyAllTargets(selected).cc.length > 0 && (
                      <button onClick={() => handleReplyAll(selected)} className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 active:bg-zinc-100">전체답장</button>
                    )}
                    <button onClick={() => handleForward(selected)} className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 active:bg-zinc-100">전달</button>
                    <button onClick={() => downloadAsEml(selected)} className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 active:bg-zinc-100">다운로드</button>
                    {folder === "sent" && (selected.trackId || selected.trackIds) && (
                      <button onClick={() => setShowTrackingModal(true)} className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 active:bg-zinc-100">수신확인</button>
                    )}

                    {/* 라벨 드롭다운 */}
                    <div className="relative" ref={labelDropdownRef}>
                      <button
                        onClick={() => setShowLabelDropdown((v) => !v)}
                        className={`rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-zinc-50 active:bg-zinc-100 ${showLabelDropdown ? "border-zinc-400 text-zinc-900 bg-zinc-50" : "border-zinc-200 text-zinc-600"}`}
                      >
                        라벨
                        {(selected.labels?.length ?? 0) > 0 && (
                          <span className="ml-1 text-zinc-400">({selected.labels!.length})</span>
                        )}
                      </button>
                      {showLabelDropdown && (
                        <div className="absolute right-0 top-full mt-1 w-48 bg-white border border-zinc-200 rounded-xl shadow-lg z-20 py-1.5 overflow-hidden">
                          {labels.length === 0 ? (
                            <p className="text-xs text-zinc-400 px-3 py-2">라벨 없음 — 사이드바에서 만드세요</p>
                          ) : (
                            labels.map((label) => {
                              const { dotClass, dotStyle } = resolveLabelColor(label.color);
                              const hasLabel = selected.labels?.includes(label.id) ?? false;
                              return (
                                <button
                                  key={label.id}
                                  onClick={() => handleToggleLabel(selected.id, label.id, hasLabel)}
                                  className="w-full flex items-center gap-2.5 px-3 py-1.5 text-xs text-zinc-700 hover:bg-zinc-50 active:bg-zinc-100"
                                >
                                  <span className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`} style={dotStyle} />
                                  <span className="flex-1 text-left">{label.name}</span>
                                  {hasLabel && <span className="text-zinc-900 font-bold">✓</span>}
                                </button>
                              );
                            })
                          )}
                        </div>
                      )}
                    </div>

                    {folder === "inbox" && (
                      <button onClick={() => handleReportSpam(selected)} className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 active:bg-zinc-100">스팸 신고</button>
                    )}
                    <button
                      onClick={(e) => handleTrash(selected, e)}
                      className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-red-50 hover:text-red-500 hover:border-red-200"
                    >
                      삭제
                    </button>
                  </>
                )}
              </div>
            </div>

            {folder === "spam" && (
              <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                스팸으로 분류된 메일입니다{selected.spamReason ? ` — ${SPAM_REASON_LABEL[selected.spamReason] ?? selected.spamReason}` : ""}. 링크를 누르거나 첨부를 열지 마세요.
              </div>
            )}

            {/* 라벨 칩 표시 */}
            {(selected.labels?.length ?? 0) > 0 && (
              <div className="flex flex-wrap gap-1.5 mb-4">
                {selected.labels!.map((lid) => {
                  const lbl = labels.find((l) => l.id === lid);
                  if (!lbl) return null;
                  const { pillClass, pillStyle } = resolveLabelColor(lbl.color);
                  return (
                    <span
                      key={lid}
                      className={`inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full ${pillClass}`}
                      style={pillStyle}
                    >
                      {lbl.name}
                      <button
                        onClick={() => handleToggleLabel(selected.id, lid, true)}
                        className="opacity-60 hover:opacity-100 leading-none"
                      >
                        ✕
                      </button>
                    </span>
                  );
                })}
              </div>
            )}

            <div className="flex flex-col gap-1 text-sm text-zinc-500 mb-6">
              <div className="flex gap-2 items-center">
                <span className="shrink-0">보낸 사람:</span>
                <span className="text-zinc-900">{selected.from}</span>
                <button
                  onClick={() => setQuickAdd(parseEmailAddress(selected.from))}
                  title="연락처 추가"
                  className="text-zinc-300 hover:text-zinc-600 text-xs leading-none"
                >
                  +
                </button>
              </div>
              <div className="flex gap-2">
                <span className="shrink-0">받는 사람:</span>
                <div className="flex flex-wrap gap-1">
                  {selected.to.split(",").map((addr, i) => {
                    const email = addr.trim();
                    const ts = trackingStatus?.[email];
                    return (
                      <span key={i} className="flex items-center gap-1 bg-zinc-100 text-zinc-800 text-xs rounded-full px-2.5 py-0.5">
                        {email}
                        {folder === "sent" && isTrackable(selected, email) && trackingStatus !== null && (
                          ts?.openedAt ? (
                            <span className="text-green-600 font-medium" title={`읽음: ${new Date(ts.openedAt).toLocaleString("ko-KR")}`}>✓</span>
                          ) : (
                            <span className="text-zinc-400" title="미확인">○</span>
                          )
                        )}
                        <button
                          onClick={() => setQuickAdd(parseEmailAddress(email))}
                          title="연락처 추가"
                          className="text-zinc-300 hover:text-zinc-500 leading-none"
                        >
                          +
                        </button>
                      </span>
                    );
                  })}
                </div>
              </div>
              {selected.cc && (
                <div className="flex gap-2">
                  <span className="shrink-0">참조:</span>
                  <div className="flex flex-wrap gap-1">
                    {selected.cc.split(",").map((addr, i) => {
                      const email = addr.trim();
                      const ts = trackingStatus?.[email];
                      return (
                      <span key={i} className="flex items-center gap-1 bg-zinc-100 text-zinc-800 text-xs rounded-full px-2.5 py-0.5">
                        {email}
                        {folder === "sent" && isTrackable(selected, email) && trackingStatus !== null && (
                          ts?.openedAt ? (
                            <span className="text-green-600 font-medium" title={`읽음: ${new Date(ts.openedAt).toLocaleString("ko-KR")}`}>✓</span>
                          ) : (
                            <span className="text-zinc-400" title="미확인">○</span>
                          )
                        )}
                        <button
                          onClick={() => setQuickAdd(parseEmailAddress(email))}
                          title="연락처 추가"
                          className="text-zinc-300 hover:text-zinc-500 leading-none"
                        >
                          +
                        </button>
                      </span>
                      );
                    })}
                  </div>
                </div>
              )}
              {/* 숨은참조는 발신자 본인의 보낸편지함에만 기록되므로 sent 폴더에서만 노출된다. */}
              {folder === "sent" && selected.bcc && (
                <div className="flex gap-2">
                  <span className="shrink-0">숨은참조:</span>
                  <div className="flex flex-wrap gap-1">
                    {selected.bcc.split(",").map((addr, i) => (
                      <span key={i} className="flex items-center gap-1 bg-zinc-100 text-zinc-800 text-xs rounded-full px-2.5 py-0.5">
                        {addr.trim()}
                        <button
                          onClick={() => setQuickAdd(parseEmailAddress(addr.trim()))}
                          title="연락처 추가"
                          className="text-zinc-300 hover:text-zinc-500 leading-none"
                        >
                          +
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              )}
              <div className="flex gap-2">
                <span className="shrink-0">날짜:</span>
                <span className="text-zinc-900">{new Date(selected.createdAt).toLocaleString("ko-KR")}</span>
              </div>
            </div>

            {selected.failed && (
              <div className="mb-6 rounded-xl border border-red-200 bg-red-50 px-4 py-3 flex items-start justify-between gap-4">
                <div>
                  <p className="text-sm font-medium text-red-700">
                    ⚠️ {folder === "sent" ? "발송 실패" : "수신 처리 실패"}
                  </p>
                  {selected.originalSubject && (
                    <p className="text-sm text-zinc-800 mt-1">원래 제목: {selected.originalSubject}</p>
                  )}
                  {selected.failReason && (
                    <p className="text-xs text-red-500 mt-0.5">{selected.failReason}</p>
                  )}
                  {selected.rawR2Key && (
                    <a
                      href={`/api/attachment?key=${encodeURIComponent(selected.rawR2Key)}`}
                      className="inline-block mt-2 rounded-lg border border-red-200 bg-white px-3 py-1 text-xs font-medium text-red-700 hover:bg-red-100"
                    >
                      원문(.eml) 내려받기{selected.rawSize ? ` · ${(selected.rawSize / 1024 / 1024).toFixed(1)}MB` : ""}
                    </a>
                  )}
                  {folder !== "sent" && (
                    <p className="text-xs text-zinc-500 mt-1">발신자({selected.from})에게 메일을 다시 보내달라고 요청해 주세요.</p>
                  )}
                </div>
                {folder === "sent" && (
                  <button
                    onClick={() => {
                      setComposeInit({
                        to: selected.to.split(",").map((s) => s.trim()).filter(Boolean),
                        cc: (selected.cc ?? "").split(",").map((s) => s.trim()).filter(Boolean),
                        subject: selected.subject,
                        html: selected.html,
                      });
                      setEditingDraft(undefined);
                      setComposing(true);
                    }}
                    className="shrink-0 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700"
                  >
                    다시 보내기
                  </button>
                )}
              </div>
            )}

            <div className="border-t border-zinc-200 pt-6">
              {(() => {
                if (selected.live && !selected.live.bodyLoaded) return (
                  <p className="text-sm text-zinc-400">{selected.live.error ?? "회사 메일함에서 본문을 가져오는 중..."}</p>
                );
                if (!selected.htmlR2Key) return null;
                if (bigBody?.id !== selected.id) return <p className="text-sm text-zinc-400">본문을 불러오는 중...</p>;
                if (bigBody.error) return (
                  <p className="text-sm text-zinc-500">
                    본문을 불러오지 못했습니다.{" "}
                    <a href={`/api/attachment?key=${encodeURIComponent(selected.htmlR2Key)}`} className="text-blue-600 underline">전체 본문 내려받기</a>
                  </p>
                );
                return null;
              })()}
              {(() => {
                const bodyHtml = selected.htmlR2Key ? (bigBody?.id === selected.id ? bigBody.html : null) : selected.html;
                if (selected.htmlR2Key && !bodyHtml) return null;
                return bodyHtml ? (
                <iframe
                  srcDoc={/<head/i.test(bodyHtml) ? bodyHtml.replace(/(<head[^>]*>)/i, '$1<base target="_blank">') : '<base target="_blank">' + bodyHtml}
                  className="w-full border-0"
                  style={{ height: "600px" }}
                  sandbox="allow-same-origin allow-scripts allow-popups allow-popups-to-escape-sandbox"
                  onLoad={(e) => {
                    const iframe = e.currentTarget;
                    try {
                      const height = iframe.contentDocument?.body?.scrollHeight;
                      if (height) iframe.style.height = height + 32 + "px";
                    } catch {}
                  }}
                />
              ) : (
                <pre className="mail-plaintext text-sm text-zinc-700 whitespace-pre-wrap">{selected.text}</pre>
                );
              })()}
            </div>

          </div>

          {selected.attachments?.length > 0 && (
            <div className="shrink-0 border-t border-zinc-200 bg-white px-4 lg:px-8 py-3">
              <p className="text-xs font-medium text-zinc-500 mb-2">첨부파일 ({selected.attachments.length})</p>
              <div className="flex flex-wrap gap-2">
                {selected.attachments.map((att, i) => {
                  const href = att.url
                    ? att.url
                    : att.r2Key
                      ? `/api/attachment?key=${encodeURIComponent(att.r2Key)}`
                      : undefined;
                  if (att.liveIndex !== undefined) return (
                    <button
                      key={i}
                      onClick={() => handleLiveAttachment(selected, att.liveIndex!, att.name)}
                      className="flex items-center gap-2 rounded-lg border border-zinc-200 px-3 py-2 text-xs text-zinc-700 hover:bg-zinc-50"
                    >
                      <span>{att.name}</span>
                      {att.size != null && (
                        <span className="text-zinc-400">
                          {att.size >= 1024 * 1024 ? `${(att.size / 1024 / 1024).toFixed(1)}MB` : `${(att.size / 1024).toFixed(0)}KB`}
                        </span>
                      )}
                    </button>
                  );
                  if (!href) return (
                    <span
                      key={i}
                      className="flex items-center gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-400"
                      title={att.failed ? "보낸 쪽 메일에는 있었지만 저장하는 중 실패했습니다" : att.skipped ? "25MB를 넘어 저장하지 않았습니다" : undefined}
                    >
                      {att.name}
                      {att.failed && <span className="text-[10px] text-red-600 bg-red-50 rounded px-1">첨부 수신 실패</span>}
                      {att.skipped === "too_large" && <span className="text-[10px] text-amber-700 bg-amber-100 rounded px-1">25MB 초과로 받지 못함</span>}
                    </span>
                  );
                  return (
                    <a
                      key={i}
                      href={href}
                      download={att.r2Key ? att.name : undefined}
                      target={att.url ? "_blank" : undefined}
                      rel={att.url ? "noopener noreferrer" : undefined}
                      className="flex items-center gap-2 rounded-lg border border-zinc-200 px-3 py-2 text-xs text-zinc-700 hover:bg-zinc-50"
                    >
                      <span>{att.name}</span>
                      {att.size != null && (
                        <span className="text-zinc-400">
                          {att.size >= 1024 * 1024 ? `${(att.size / 1024 / 1024).toFixed(1)}MB` : `${(att.size / 1024).toFixed(0)}KB`}
                        </span>
                      )}
                      {att.large && att.expiresAt != null && (
                        Date.now() > att.expiresAt
                          ? <span className="text-[10px] text-zinc-400 bg-zinc-100 rounded px-1">만료됨</span>
                          : <span className="text-[10px] text-amber-700 bg-amber-100 rounded px-1">
                              대용량 · {new Date(att.expiresAt).toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric" })}까지
                            </span>
                      )}
                    </a>
                  );
                })}
              </div>
            </div>
          )}
          </div>
        ) : (
          <div className="flex-1 flex items-center justify-center text-sm text-zinc-400">
            {folder === "draft" ? "임시저장된 메일을 클릭해 이어 작성하세요." : folder === "scheduled" ? "예약한 메일을 클릭하면 내용을 확인하고 고칠 수 있습니다." : "메일을 선택하세요."}
          </div>
        )}
      </main>

      {composing && (
        <ComposeModal
          onClose={handleComposeClose}
          draft={editingDraft}
          init={composeInit}
          mailEmail={mailEmail}
          scheduled={editingScheduled}
          onScheduled={(at) => showToast(`${formatSendAt(at)}에 발송하도록 예약했습니다.`)}
        />
      )}

      {/* 라벨 ··· 컨텍스트 메뉴 (fixed — 사이드바 overflow 탈출) */}
      {labelMenuId && labelMenuPos && (() => {
        const label = labels.find((l) => l.id === labelMenuId);
        if (!label) return null;
        return (
          <div
            ref={labelMenuRef}
            style={{ position: "fixed", top: labelMenuPos.top, left: labelMenuPos.left }}
            className="w-32 bg-white border border-zinc-200 rounded-xl shadow-lg z-[60] py-1"
          >
            <button
              onClick={() => { setEditLabelModal({ id: label.id, name: label.name, color: label.color }); setLabelMenuId(null); setLabelMenuPos(null); }}
              className="w-full text-left text-xs px-3 py-2 text-zinc-700 hover:bg-zinc-50"
            >
              이름 변경
            </button>
            <button
              onClick={() => { setEditLabelModal({ id: label.id, name: label.name, color: label.color }); setLabelMenuId(null); setLabelMenuPos(null); }}
              className="w-full text-left text-xs px-3 py-2 text-zinc-700 hover:bg-zinc-50"
            >
              색상 변경
            </button>
            <div className="border-t border-zinc-100 my-0.5" />
            <button
              onClick={() => { setDeleteLabelConfirm(label); setLabelMenuId(null); setLabelMenuPos(null); }}
              className="w-full text-left text-xs px-3 py-2 text-red-500 hover:bg-red-50"
            >
              삭제
            </button>
          </div>
        );
      })()}

      {/* 라벨 편집 모달 */}
      {editLabelModal && (
        <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50" onClick={() => setEditLabelModal(null)}>
          <div className="bg-white rounded-2xl shadow-xl p-6 w-full max-w-xs" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-sm font-semibold text-zinc-900 mb-4">라벨 편집</h3>
            <div className="flex flex-col gap-3">
              <input
                type="text"
                autoFocus
                value={editLabelModal.name}
                onChange={(e) => setEditLabelModal({ ...editLabelModal, name: e.target.value })}
                onKeyDown={(e) => { if (e.key === "Enter") handleUpdateLabel(); if (e.key === "Escape") setEditLabelModal(null); }}
                className="w-full px-3 py-2 text-sm border border-zinc-200 rounded-lg text-black outline-none focus:border-zinc-400"
              />
              <div className="flex gap-1.5 flex-wrap items-center">
                {LABEL_COLORS.map((c) => (
                  <button
                    key={c.value}
                    type="button"
                    onClick={() => setEditLabelModal({ ...editLabelModal, color: c.value })}
                    className={`w-4 h-4 rounded-full ${c.dot} transition-transform ${editLabelModal.color === c.value ? "ring-2 ring-offset-1 ring-zinc-500 scale-110" : ""}`}
                  />
                ))}
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => editColorInputRef.current?.click()}
                    style={editLabelModal.color.startsWith("#") ? { backgroundColor: editLabelModal.color } : { background: "conic-gradient(red,yellow,lime,cyan,blue,magenta,red)" }}
                    className={`w-4 h-4 rounded-full transition-transform ${editLabelModal.color.startsWith("#") ? "ring-2 ring-offset-1 ring-zinc-500 scale-110" : ""}`}
                    title="커스텀 색상"
                  />
                  <input
                    ref={editColorInputRef}
                    type="color"
                    value={editLabelModal.color.startsWith("#") ? editLabelModal.color : "#6366f1"}
                    onChange={(e) => setEditLabelModal({ ...editLabelModal, color: e.target.value })}
                    className="sr-only"
                  />
                </div>
              </div>
            </div>
            <div className="flex gap-2 mt-5 justify-end">
              <button onClick={() => setEditLabelModal(null)} className="text-xs px-3 py-1.5 rounded-lg border border-zinc-200 text-zinc-600 hover:bg-zinc-50">취소</button>
              <button onClick={handleUpdateLabel} disabled={!editLabelModal.name.trim()} className="text-xs px-3 py-1.5 rounded-lg bg-zinc-900 text-white hover:bg-zinc-700 disabled:opacity-40">저장</button>
            </div>
          </div>
        </div>
      )}

      {/* 라벨 삭제 확인 모달 */}
      {deleteLabelConfirm && (
        <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50" onClick={() => setDeleteLabelConfirm(null)}>
          <div className="bg-white rounded-2xl shadow-xl p-6 w-full max-w-xs" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-sm font-semibold text-zinc-900 mb-2">라벨 삭제</h3>
            <p className="text-sm text-zinc-600 mb-1">
              <span className="font-medium text-zinc-900">"{deleteLabelConfirm.name}"</span> 라벨을 삭제할까요?
            </p>
            <p className="text-xs text-red-500 mb-5">삭제 후 되돌릴 수 없습니다. 이 라벨이 적용된 모든 메일에서도 제거됩니다.</p>
            <div className="flex gap-2 justify-end">
              <button onClick={() => setDeleteLabelConfirm(null)} className="text-xs px-3 py-1.5 rounded-lg border border-zinc-200 text-zinc-600 hover:bg-zinc-50">취소</button>
              <button onClick={() => handleDeleteLabel(deleteLabelConfirm.id)} className="text-xs px-3 py-1.5 rounded-lg bg-red-500 text-white hover:bg-red-600">삭제</button>
            </div>
          </div>
        </div>
      )}

      {/* 수신확인 모달 */}
      {showTrackingModal && selected && (
        <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50" onClick={() => setShowTrackingModal(false)}>
          <div className="bg-white rounded-2xl shadow-xl p-6 w-full max-w-sm" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-sm font-semibold text-zinc-900 mb-4">수신확인</h3>
            <div className="flex flex-col gap-1 max-h-80 overflow-y-auto">
              {[
                ...selected.to.split(",").map((addr) => ({ email: addr.trim(), kind: "받는사람" })),
                ...(selected.cc ?? "").split(",").filter(Boolean).map((addr) => ({ email: addr.trim(), kind: "참조" })),
              ].filter((r) => r.email).map((r, i) => {
                const trackable = isTrackable(selected, r.email);
                const ts = trackingStatus?.[r.email];
                return (
                  <div key={i} className="flex items-center gap-2 py-1.5 border-b border-zinc-50 last:border-0">
                    <span className="text-xs text-zinc-400 w-12 shrink-0">{r.kind}</span>
                    <span className="text-xs text-zinc-900 flex-1 truncate">{r.email}</span>
                    {!trackable ? (
                      <span className="text-xs text-zinc-300 shrink-0">추적 불가</span>
                    ) : ts?.openedAt ? (
                      <span className="text-xs text-green-600 font-medium shrink-0">
                        ✓ {new Date(ts.openedAt).toLocaleString("ko-KR", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                      </span>
                    ) : (
                      <span className="text-xs text-zinc-400 shrink-0">○ 미확인</span>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="flex justify-end mt-5">
              <button onClick={() => setShowTrackingModal(false)} className="text-xs px-3 py-1.5 rounded-lg border border-zinc-200 text-zinc-600 hover:bg-zinc-50">닫기</button>
            </div>
          </div>
        </div>
      )}

      {quickAdd && (
        <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50">
          <div className="bg-white rounded-2xl shadow-xl p-6 w-full max-w-sm">
            <h3 className="text-sm font-semibold text-zinc-900 mb-4">연락처 추가</h3>
            <div className="flex flex-col gap-3">
              <input
                type="text"
                placeholder="이름"
                value={quickAdd.name}
                onChange={(e) => setQuickAdd({ ...quickAdd, name: e.target.value })}
                autoFocus
                onKeyDown={(e) => { if (e.key === "Enter") document.getElementById("quick-add-save")?.click(); }}
                className="w-full px-3 py-2 text-sm border border-zinc-200 rounded-lg text-black outline-none focus:border-zinc-400"
              />
              <input
                type="email"
                placeholder="이메일 주소"
                value={quickAdd.email}
                onChange={(e) => setQuickAdd({ ...quickAdd, email: e.target.value })}
                onKeyDown={(e) => { if (e.key === "Enter") document.getElementById("quick-add-save")?.click(); }}
                className="w-full px-3 py-2 text-sm border border-zinc-200 rounded-lg text-black outline-none focus:border-zinc-400"
              />
              <input
                type="text"
                placeholder="회사 (선택)"
                value={quickAdd.company}
                onChange={(e) => setQuickAdd({ ...quickAdd, company: e.target.value })}
                onKeyDown={(e) => { if (e.key === "Enter") document.getElementById("quick-add-save")?.click(); }}
                className="w-full px-3 py-2 text-sm border border-zinc-200 rounded-lg text-black outline-none focus:border-zinc-400"
              />
            </div>
            <div className="flex gap-2 mt-5 justify-end">
              <button
                onClick={() => setQuickAdd(null)}
                className="rounded-lg border border-zinc-200 px-4 py-2 text-sm text-zinc-600 hover:bg-zinc-50"
              >
                취소
              </button>
              <button
                id="quick-add-save"
                disabled={quickSaving || !quickAdd.name.trim() || !quickAdd.email.trim()}
                onClick={async () => {
                  setQuickSaving(true);
                  try {
                    await addPersonalContact(quickAdd.name.trim(), quickAdd.email, quickAdd.company.trim() || undefined);
                    setQuickAdd(null);
                  } finally {
                    setQuickSaving(false);
                  }
                }}
                className="rounded-lg bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50"
              >
                {quickSaving ? "저장 중..." : "저장"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
