"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/lib/auth-context";
import { getPersonalDb } from "@/lib/personal-db";
import type { Mail } from "@/lib/mail";
import type { Firestore } from "firebase/firestore";
import {
  HubAccount, loadAccounts, addAccount, relogin, removeAccount, accountClients,
  subscribeInbox, setRead, trash,
  lockEnabled, lockIdleMin, setLockPassword, setLockIdle, checkLockPassword, clearLock, allLogout,
} from "@/lib/hub";

// 통합 메일함 — 여러 계정(gw 테넌트 + xc 외부 메일)의 받은편지함을 한 화면에 모은다.
// 이 화면은 읽기·정리(읽음/삭제)까지. 답장·새 메일·첨부는 계정 이름 옆 "웹메일" 링크로 해당 테넌트에서 한다.

// gw.<도메인> 이 없는 주소(외부 메일)는 xc 에 등록된 계정으로 보고 여기서 로그인한다.
const XC_URL = "https://xc.scnd.kr";

const COLORS = ["#2563eb", "#16a34a", "#d97706", "#db2777", "#7c3aed", "#0891b2", "#dc2626", "#65a30d"];

interface Source {
  key: string;
  email: string;
  db: Firestore | null; // null = 로그인 필요
  webmail: string;      // 답장 등을 하러 갈 주소
  own?: boolean;        // 이 사이트에 로그인된 기본 계정
  acc?: HubAccount;
}

interface BoxState { mails: Mail[]; loaded: boolean; error?: string }

function fmtDate(iso: string) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  const now = new Date();
  return d.toDateString() === now.toDateString()
    ? d.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString("ko-KR", { month: "numeric", day: "numeric" });
}

function senderName(from: string) {
  const m = from.match(/^\s*"?([^"<]*?)"?\s*<.*>\s*$/);
  return (m?.[1] || from).trim();
}

export default function HubPage() {
  const { mailEmail, dbReady } = useAuth();
  const [accounts, setAccounts] = useState<HubAccount[]>([]);
  const [needLogin, setNeedLogin] = useState<Set<string>>(new Set());
  const [boxes, setBoxes] = useState<Record<string, BoxState>>({});
  const [scope, setScope] = useState<string>("all");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState<{ key: string; id: string } | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [form, setForm] = useState({ email: "", password: "" });
  const [formErr, setFormErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [relog, setRelog] = useState<{ acc: HubAccount; password: string; err: string } | null>(null);
  const loadedRef = useRef(false);
  // 잠금: 암호를 정해 둔 브라우저는 열 때마다 잠긴 상태로 시작하고, 입력이 없으면 다시 잠긴다.
  const [locked, setLocked] = useState<boolean | null>(null); // null = 아직 확인 전
  const [lockPass, setLockPass] = useState("");
  const [lockErr, setLockErr] = useState("");
  const [menu, setMenu] = useState(false);
  const [pwForm, setPwForm] = useState<{ pass: string; idle: number; err: string } | null>(null);
  useEffect(() => { setLocked(lockEnabled()); }, []);
  useEffect(() => {
    if (locked !== false || !lockEnabled()) return;
    let t: ReturnType<typeof setTimeout>;
    const arm = () => { clearTimeout(t); t = setTimeout(() => setLocked(true), lockIdleMin() * 60_000); };
    const evs = ["mousemove", "keydown", "click", "scroll", "touchstart"] as const;
    evs.forEach((e) => window.addEventListener(e, arm, { passive: true }));
    arm();
    return () => { clearTimeout(t); evs.forEach((e) => window.removeEventListener(e, arm)); };
  }, [locked, pwForm]);

  useEffect(() => {
    if (loadedRef.current) return;
    loadedRef.current = true;
    setAccounts(loadAccounts());
  }, []);

  // 소스 목록: (이 사이트에 로그인돼 있으면) 기본 계정 + 추가한 계정들
  const sources: Source[] = useMemo(() => {
    const list: Source[] = [];
    if (mailEmail && dbReady) {
      list.push({ key: `own|${mailEmail}`, email: mailEmail, db: getPersonalDb(), webmail: "/mail", own: true });
    }
    for (const acc of accounts) {
      if (list.some((s) => s.email === acc.email)) continue;
      list.push({ key: `acc|${acc.email}`, email: acc.email, db: null, webmail: `${acc.gwUrl}/mail`, acc });
    }
    return list;
  }, [mailEmail, dbReady, accounts]);

  // 각 소스: 세션 확인 → 리스너 부착. 소스 목록이 바뀔 때만 다시 건다.
  const sourceKeys = sources.map((s) => s.key).join(",");
  useEffect(() => {
    let cancelled = false;
    const unsubs: (() => void)[] = [];
    if (locked !== false) { setBoxes({}); setSelected(null); return; } // 잠겨 있는 동안은 구독도 끊고 내용도 비운다
    const setBox = (key: string, patch: Partial<BoxState>) =>
      setBoxes((b) => ({ ...b, [key]: { ...({ mails: [], loaded: false } as BoxState), ...b[key], ...patch } }));

    (async () => {
      for (const s of sources) {
        let db = s.db;
        if (s.acc) {
          const { auth, db: accDb } = accountClients(s.acc);
          await auth.authStateReady();
          if (cancelled) return;
          if (!auth.currentUser) {
            setNeedLogin((n) => new Set(n).add(s.acc!.email));
            setBox(s.key, { loaded: true, error: "다시 로그인이 필요합니다." });
            continue;
          }
          setNeedLogin((n) => { const x = new Set(n); x.delete(s.acc!.email); return x; });
          db = accDb;
        }
        if (!db) continue;
        unsubs.push(
          subscribeInbox(db, s.email, (mails) => setBox(s.key, { mails, loaded: true, error: undefined }),
            (error) => setBox(s.key, { loaded: true, error }))
        );
      }
    })();

    return () => { cancelled = true; unsubs.forEach((u) => u()); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceKeys, locked]);

  const colorOf = (key: string) => COLORS[Math.max(0, sources.findIndex((s) => s.key === key)) % COLORS.length];
  const dbOf = (key: string): Firestore | null => {
    const s = sources.find((x) => x.key === key);
    if (!s) return null;
    return s.acc ? accountClients(s.acc).db : s.db;
  };

  const all = useMemo(() => {
    const out: { key: string; mail: Mail }[] = [];
    for (const s of sources) {
      if (scope !== "all" && scope !== s.key) continue;
      for (const m of boxes[s.key]?.mails ?? []) out.push({ key: s.key, mail: m });
    }
    out.sort((a, b) => (b.mail.createdAt ?? "").localeCompare(a.mail.createdAt ?? ""));
    const needle = q.trim().toLowerCase();
    return out.filter(({ mail }) =>
      (!unreadOnly || !mail.read) &&
      (!needle || `${mail.subject} ${mail.from} ${mail.text ?? ""}`.toLowerCase().includes(needle))
    );
  }, [sources, boxes, scope, unreadOnly, q]);

  const unread = (key: string) => (boxes[key]?.mails ?? []).filter((m) => !m.read).length;
  const unreadAll = sources.reduce((n, s) => n + unread(s.key), 0);

  const sel = selected ? all.find((x) => x.key === selected.key && x.mail.id === selected.id) : undefined;
  const selSource = sel ? sources.find((s) => s.key === sel.key) : undefined;

  async function open(key: string, mail: Mail) {
    setSelected({ key, id: mail.id });
    const db = dbOf(key);
    if (db && !mail.read) await setRead(db, mail, true).catch(console.error);
  }

  async function submitAdd(e: React.FormEvent) {
    e.preventDefault();
    setFormErr(""); setBusy(true);
    try {
      await addAccount(form.email, form.password, XC_URL);
      setAccounts(loadAccounts());
      setForm({ email: "", password: "" });
      setShowAdd(false);
    } catch (err) {
      setFormErr(err instanceof Error ? err.message : String(err));
    } finally { setBusy(false); }
  }

  async function submitRelogin(e: React.FormEvent) {
    e.preventDefault();
    if (!relog) return;
    setBusy(true);
    try {
      await relogin(relog.acc, relog.password);
      setRelog(null);
      setAccounts([...loadAccounts()]); // 리스너 재부착
      setNeedLogin((n) => { const x = new Set(n); x.delete(relog.acc.email); return x; });
      window.location.reload();
    } catch (err) {
      setRelog({ ...relog, err: err instanceof Error ? err.message : String(err) });
    } finally { setBusy(false); }
  }

  const bodyHtml = sel ? (sel.mail.html || `<pre style="font-family:inherit;white-space:pre-wrap">${(sel.mail.text ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!))}</pre>`) : "";

  async function unlock(e: React.FormEvent) {
    e.preventDefault();
    if (await checkLockPassword(lockPass)) { setLocked(false); setLockPass(""); setLockErr(""); }
    else setLockErr("암호가 맞지 않습니다.");
  }

  if (locked !== false) {
    if (locked === null) return <div className="h-screen bg-zinc-50" />;
    return (
      <div className="h-screen flex items-center justify-center bg-zinc-50">
        <form onSubmit={unlock} className="bg-white rounded-2xl p-6 w-80 space-y-3 shadow-xl">
          <h1 className="font-semibold">통합 메일함 잠김</h1>
          <input type="password" autoFocus value={lockPass} onChange={(e) => setLockPass(e.target.value)} placeholder="암호" className="w-full border border-zinc-200 rounded-lg px-3 py-2 text-sm outline-none focus:border-zinc-400" />
          {lockErr && <p className="text-xs text-red-600">{lockErr}</p>}
          <button className="w-full text-sm py-2 rounded-lg bg-zinc-900 text-white">열기</button>
          <button type="button" onClick={() => { if (confirm("이 브라우저의 모든 계정 로그인을 지우고 잠금도 해제합니다. 메일은 지워지지 않습니다.")) allLogout().then(() => { setAccounts([]); setLocked(false); }); }} className="w-full text-[11px] text-zinc-400 hover:text-red-600">암호를 잊었어요 — 전부 로그아웃</button>
        </form>
      </div>
    );
  }

  return (
    <div className="h-screen flex bg-zinc-50 text-zinc-900">
      {/* 계정 사이드바 */}
      <aside className="w-64 shrink-0 border-r border-zinc-200 bg-white flex flex-col">
        <div className="flex items-center gap-2 px-4 py-4 text-sm font-semibold"><img src="/logo.png" alt="" className="w-6 h-6 shrink-0" />통합 메일함</div>
        <nav className="flex-1 overflow-y-auto px-2 text-sm">
          <button onClick={() => setScope("all")} className={`w-full flex items-center justify-between px-3 py-2 rounded-lg ${scope === "all" ? "bg-zinc-100 font-medium" : "hover:bg-zinc-50"}`}>
            <span>모든 받은편지함</span>
            {unreadAll > 0 && <span className="text-xs bg-zinc-900 text-white rounded-full px-2">{unreadAll}</span>}
          </button>
          <div className="mt-2 space-y-0.5">
            {sources.map((s) => (
              <div key={s.key} className={`group rounded-lg ${scope === s.key ? "bg-zinc-100" : "hover:bg-zinc-50"}`}>
                <button onClick={() => setScope(s.key)} className="w-full flex items-center gap-2 px-3 py-2 text-left">
                  <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: colorOf(s.key) }} />
                  <span className="truncate flex-1">{s.email}</span>
                  {unread(s.key) > 0 && <span className="text-xs text-zinc-500">{unread(s.key)}</span>}
                </button>
                <div className="hidden group-hover:flex items-center gap-3 px-3 pb-1.5 text-[11px] text-zinc-500">
                  <a href={s.webmail} target={s.own ? undefined : "_blank"} rel="noreferrer" className="hover:text-zinc-900">웹메일</a>
                  {s.acc && <button onClick={() => { if (confirm(`${s.email} 계정을 통합 메일함에서 뺄까요? (메일은 지워지지 않습니다)`)) removeAccount(s.acc!).then(() => setAccounts(loadAccounts())); }} className="hover:text-red-600">빼기</button>}
                </div>
                {(() => {
                  const b = boxes[s.key];
                  const expired = !!s.acc && needLogin.has(s.acc.email);
                  const [dot, label] = expired ? ["#dc2626", "로그인 만료"]
                    : b?.error ? ["#dc2626", "오류"]
                    : !b?.loaded ? ["#d97706", "연결 중…"]
                    : ["#16a34a", `연결됨 · ${b.mails.length}통`];
                  return (
                    <div className="px-3 pb-2 -mt-1 flex items-center gap-1.5 text-[11px] text-zinc-500">
                      <span className="w-1.5 h-1.5 rounded-full" style={{ background: dot }} />
                      <span>{label}</span>
                      {expired && s.acc && <button onClick={() => setRelog({ acc: s.acc!, password: "", err: "" })} className="text-blue-600 underline">다시 로그인</button>}
                      {b?.error && !expired && <span className="text-red-600 truncate" title={b.error}>{b.error}</span>}
                    </div>
                  );
                })()}
              </div>
            ))}
          </div>
        </nav>
        <div className="p-3 border-t border-zinc-200 space-y-2 relative">
          {menu && (
            <div className="absolute bottom-full left-3 right-3 mb-1 bg-white border border-zinc-200 rounded-xl shadow-lg text-sm overflow-hidden">
              {lockEnabled() && <button onClick={() => { setMenu(false); setLocked(true); }} className="w-full text-left px-3 py-2 hover:bg-zinc-50">지금 잠금</button>}
              <button onClick={() => { setMenu(false); setPwForm({ pass: "", idle: lockIdleMin(), err: "" }); }} className="w-full text-left px-3 py-2 hover:bg-zinc-50">{lockEnabled() ? "암호·자동 잠금 설정" : "잠금 암호 설정"}</button>
              {lockEnabled() && <button onClick={() => { clearLock(); setMenu(false); }} className="w-full text-left px-3 py-2 hover:bg-zinc-50">잠금 끄기</button>}
              <button onClick={() => { setMenu(false); if (confirm("이 브라우저에서 통합 메일함의 모든 계정을 로그아웃합니다. 메일은 지워지지 않습니다.")) allLogout().then(() => setAccounts([])); }} className="w-full text-left px-3 py-2 text-red-600 hover:bg-red-50">모든 계정 로그아웃</button>
            </div>
          )}
          <button onClick={() => setMenu((v) => !v)} className="w-full rounded-lg border border-zinc-200 text-sm py-2 text-zinc-600">{lockEnabled() ? "🔒 보안" : "🔓 보안 설정"}</button>
          <button onClick={() => setShowAdd(true)} className="w-full rounded-lg bg-zinc-900 text-white text-sm py-2">+ 계정 추가</button>
        </div>
      </aside>

      {/* 메일 목록 */}
      <section className="w-96 shrink-0 border-r border-zinc-200 bg-white flex flex-col">
        <div className="p-3 flex gap-2 border-b border-zinc-100">
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="제목·보낸 사람·내용 검색" className="flex-1 text-sm border border-zinc-200 rounded-lg px-3 py-1.5 outline-none focus:border-zinc-400" />
          <button onClick={() => setUnreadOnly((v) => !v)} className={`text-xs rounded-lg px-2.5 border ${unreadOnly ? "bg-zinc-900 text-white border-zinc-900" : "border-zinc-200 text-zinc-600"}`}>안읽음</button>
        </div>
        <div className="flex-1 overflow-y-auto">
          {sources.length === 0 && <p className="p-6 text-sm text-zinc-500">왼쪽 아래 “계정 추가”로 메일 계정을 붙이세요.</p>}
          {all.slice(0, 300).map(({ key, mail }) => (
            <button key={`${key}|${mail.id}`} onClick={() => open(key, mail)}
              className={`w-full text-left px-4 py-3 border-b border-zinc-100 ${selected?.key === key && selected.id === mail.id ? "bg-zinc-100" : "hover:bg-zinc-50"}`}>
              <div className="flex items-center gap-2">
                <span className="w-2 h-2 rounded-full shrink-0" style={{ background: colorOf(key) }} />
                <span className={`truncate flex-1 text-sm ${mail.read ? "text-zinc-600" : "font-semibold"}`}>{senderName(mail.from)}</span>
                <span className="text-xs text-zinc-400 shrink-0">{fmtDate(mail.date || mail.createdAt)}</span>
              </div>
              <div className={`truncate text-sm mt-0.5 ${mail.read ? "text-zinc-500" : "text-zinc-900"}`}>{mail.subject || "(제목 없음)"}</div>
              <div className="truncate text-xs text-zinc-400 mt-0.5">{(mail.text ?? "").replace(/\s+/g, " ").slice(0, 100)}</div>
            </button>
          ))}
          {sources.length > 0 && all.length === 0 && Object.values(boxes).every((b) => b.loaded) && <p className="p-6 text-sm text-zinc-500">표시할 메일이 없습니다.</p>}
        </div>
      </section>

      {/* 읽기 화면 */}
      <main className="flex-1 min-w-0 flex flex-col bg-white">
        {sel && selSource ? (
          <>
            <div className="px-6 py-4 border-b border-zinc-100">
              <div className="flex items-start justify-between gap-4">
                <h1 className="text-lg font-semibold break-words">{sel.mail.subject || "(제목 없음)"}</h1>
                <div className="flex gap-2 shrink-0">
                  <a href={selSource.webmail} target={selSource.own ? undefined : "_blank"} rel="noreferrer" className="text-xs border border-zinc-200 rounded-lg px-2.5 py-1.5 hover:bg-zinc-50">웹메일에서 답장</a>
                  <button onClick={() => { const db = dbOf(sel.key); if (db) { trash(db, sel.mail).catch(console.error); setSelected(null); } }} className="text-xs border border-zinc-200 rounded-lg px-2.5 py-1.5 hover:bg-zinc-50">삭제</button>
                  <button onClick={() => { const db = dbOf(sel.key); if (db) setRead(db, sel.mail, false).catch(console.error); }} className="text-xs border border-zinc-200 rounded-lg px-2.5 py-1.5 hover:bg-zinc-50">안읽음으로</button>
                </div>
              </div>
              <div className="mt-2 text-sm text-zinc-600 space-y-0.5">
                <div><span className="text-zinc-400">보낸 사람</span> {sel.mail.from}</div>
                <div className="flex items-center gap-1.5"><span className="text-zinc-400">받은 계정</span> <span className="w-2 h-2 rounded-full" style={{ background: colorOf(sel.key) }} /> {selSource.email}</div>
                <div className="text-zinc-400">{new Date(sel.mail.date || sel.mail.createdAt).toLocaleString("ko-KR")}</div>
              </div>
              {sel.mail.attachments?.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {sel.mail.attachments.map((a, i) => {
                    const base = selSource.own ? "" : selSource.acc!.gwUrl;
                    const href = a.url ?? (a.r2Key ? `${base}/api/attachment?key=${encodeURIComponent(a.r2Key)}` : null);
                    return href
                      ? <a key={i} href={href} target="_blank" rel="noreferrer" className="text-xs bg-zinc-100 rounded-full px-3 py-1 hover:bg-zinc-200">📎 {a.name}</a>
                      : <span key={i} className="text-xs bg-zinc-100 text-zinc-400 rounded-full px-3 py-1">📎 {a.name}</span>;
                  })}
                </div>
              )}
              {sel.mail.htmlR2Key && (
                <p className="mt-2 text-xs text-amber-700">본문이 커서 일부만 보입니다. <a className="underline" target="_blank" rel="noreferrer" href={`${selSource.own ? "" : selSource.acc!.gwUrl}/api/attachment?key=${encodeURIComponent(sel.mail.htmlR2Key)}`}>전체 본문 내려받기</a></p>
              )}
            </div>
            {/* 스크립트·쿠키 접근을 막은 샌드박스: 메일 본문 안의 코드는 실행되지 않는다 */}
            <iframe key={`${sel.key}|${sel.mail.id}`} className="flex-1 w-full" sandbox="allow-popups allow-popups-to-escape-sandbox"
              srcDoc={/<head/i.test(bodyHtml) ? bodyHtml.replace(/(<head[^>]*>)/i, '$1<base target="_blank">') : `<base target="_blank"><body style="font-family:system-ui,sans-serif;font-size:14px;line-height:1.55;margin:24px">${bodyHtml}</body>`} />
          </>
        ) : (
          <div className="m-auto text-sm text-zinc-400">메일을 선택하세요</div>
        )}
      </main>

      {/* 계정 추가 */}
      {showAdd && (
        <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-10" onClick={() => setShowAdd(false)}>
          <form onSubmit={submitAdd} onClick={(e) => e.stopPropagation()} className="bg-white rounded-2xl p-6 w-96 space-y-3 shadow-xl">
            <h2 className="font-semibold">계정 추가</h2>
            <p className="text-xs text-zinc-500">메일 주소와 비밀번호로 로그인합니다. 비밀번호는 저장하지 않고, 로그인 상태만 이 브라우저에 보관됩니다.</p>
            <input type="email" required autoFocus value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="sky@lunagd.com" className="w-full border border-zinc-200 rounded-lg px-3 py-2 text-sm outline-none focus:border-zinc-400" />
            <input type="password" required value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} placeholder="비밀번호" className="w-full border border-zinc-200 rounded-lg px-3 py-2 text-sm outline-none focus:border-zinc-400" />
            {formErr && <p className="text-xs text-red-600">{formErr}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowAdd(false)} className="text-sm px-3 py-2 text-zinc-500">취소</button>
              <button disabled={busy} className="text-sm px-4 py-2 rounded-lg bg-zinc-900 text-white disabled:opacity-50">{busy ? "확인 중…" : "추가"}</button>
            </div>
          </form>
        </div>
      )}

      {pwForm && (
        <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-10" onClick={() => setPwForm(null)}>
          <form onSubmit={async (e) => { e.preventDefault(); try { if (pwForm.pass) await setLockPassword(pwForm.pass, pwForm.idle); else if (lockEnabled()) setLockIdle(pwForm.idle); else throw new Error("암호를 입력하세요."); setPwForm(null); } catch (err) { setPwForm({ ...pwForm, err: err instanceof Error ? err.message : String(err) }); } }} onClick={(e) => e.stopPropagation()} className="bg-white rounded-2xl p-6 w-96 space-y-3 shadow-xl">
            <h2 className="font-semibold">잠금 설정</h2>
            <input type="password" autoFocus value={pwForm.pass} onChange={(e) => setPwForm({ ...pwForm, pass: e.target.value })} placeholder={lockEnabled() ? "새 암호 (바꿀 때만 입력)" : "암호 (4자 이상)"} className="w-full border border-zinc-200 rounded-lg px-3 py-2 text-sm outline-none focus:border-zinc-400" />
            <label className="flex items-center gap-2 text-sm text-zinc-600">입력이 없으면
              <input type="number" min={1} max={240} value={pwForm.idle} onChange={(e) => setPwForm({ ...pwForm, idle: Math.max(1, Number(e.target.value) || 10) })} className="w-16 border border-zinc-200 rounded-lg px-2 py-1 text-sm" /> 분 뒤 잠금</label>
            {pwForm.err && <p className="text-xs text-red-600">{pwForm.err}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setPwForm(null)} className="text-sm px-3 py-2 text-zinc-500">취소</button>
              <button className="text-sm px-4 py-2 rounded-lg bg-zinc-900 text-white">저장</button>
            </div>
          </form>
        </div>
      )}

      {relog && (
        <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-10" onClick={() => setRelog(null)}>
          <form onSubmit={submitRelogin} onClick={(e) => e.stopPropagation()} className="bg-white rounded-2xl p-6 w-96 space-y-3 shadow-xl">
            <h2 className="font-semibold">{relog.acc.email} 다시 로그인</h2>
            <input type="password" required autoFocus value={relog.password} onChange={(e) => setRelog({ ...relog, password: e.target.value })} placeholder="비밀번호" className="w-full border border-zinc-200 rounded-lg px-3 py-2 text-sm outline-none focus:border-zinc-400" />
            {relog.err && <p className="text-xs text-red-600">{relog.err}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setRelog(null)} className="text-sm px-3 py-2 text-zinc-500">취소</button>
              <button disabled={busy} className="text-sm px-4 py-2 rounded-lg bg-zinc-900 text-white disabled:opacity-50">로그인</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
