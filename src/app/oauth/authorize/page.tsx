"use client";

import { useEffect, useState } from "react";
import { getIdToken, signInWithCustomToken, signOut } from "firebase/auth";
import { auth } from "@/lib/firebase";
import { useAuth } from "@/lib/auth-context";
import { Mail, ShieldCheck } from "lucide-react";

// 커넥터 연결 동의 화면. Claude가 사용자를 이 주소로 보내면
// ① 로그인(평소 메일 로그인과 같음) → ② 권한 확인 → ③ 허용 시 Claude로 되돌려 보낸다.

const USE_SMTP = process.env.NEXT_PUBLIC_MAIL_TRANSPORT === "smtp";
const MAIL_DOMAIN = process.env.NEXT_PUBLIC_MAIL_DOMAIN || "mdl.kr";

type Info = { clientName: string; redirectHost: string; readAvailable?: boolean };

export default function AuthorizePage() {
  const { user, loading, mailEmail } = useAuth();
  const [query, setQuery] = useState<Record<string, string> | null>(null);
  const [info, setInfo] = useState<Info | null>(null);
  const [fatal, setFatal] = useState("");
  const [busy, setBusy] = useState(false);
  const [allowRead, setAllowRead] = useState(true);
  const [error, setError] = useState("");
  const [id, setId] = useState("");
  const [password, setPassword] = useState("");

  useEffect(() => {
    const q = Object.fromEntries(new URLSearchParams(window.location.search).entries());
    setQuery(q);
    fetch(`/api/oauth/authorize?${new URLSearchParams(q).toString()}`)
      .then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (d.redirect) { window.location.replace(d.redirect); return; }
        if (!r.ok) { setFatal(d.error ?? "잘못된 연결 요청입니다."); return; }
        setInfo(d);
      })
      .catch(() => setFatal("연결 정보를 확인하지 못했습니다."));
  }, []);

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, password }),
      });
      const data = await res.json();
      if (!res.ok) { setError(data.error ?? "로그인에 실패했습니다."); return; }
      await signInWithCustomToken(auth, data.token);
      setPassword("");
    } catch {
      setError("로그인 중 오류가 발생했습니다.");
    } finally {
      setBusy(false);
    }
  }

  async function decide(decision: "allow" | "deny") {
    if (!auth.currentUser || !query) return;
    setError("");
    setBusy(true);
    try {
      const token = await getIdToken(auth.currentUser);
      const res = await fetch("/api/oauth/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ ...query, decision, allowRead: allowRead && info?.readAvailable ? "1" : "0" }),
      });
      const d = await res.json().catch(() => ({}));
      if (d.redirect) { window.location.replace(d.redirect); return; }
      setError(d.error ?? `처리하지 못했습니다 (${res.status})`);
    } catch {
      setError("처리 중 오류가 발생했습니다.");
    } finally {
      setBusy(false);
    }
  }

  const card = "w-full max-w-sm bg-white rounded-2xl shadow-sm border border-zinc-200 p-8";

  let body: React.ReactNode;
  if (fatal) {
    body = (
      <div className={card}>
        <h1 className="text-lg font-semibold text-zinc-900 mb-2">연결할 수 없습니다</h1>
        <p className="text-sm text-zinc-500">{fatal}</p>
        <p className="text-xs text-zinc-400 mt-4">Claude에서 커넥터 연결을 처음부터 다시 시도해주세요.</p>
      </div>
    );
  } else if (!info || loading) {
    body = <div className={card}><p className="text-sm text-zinc-400">확인 중...</p></div>;
  } else if (!user) {
    body = (
      <div className={card}>
        <p className="text-xs text-zinc-400 mb-1">{info.clientName} 연결</p>
        <h1 className="text-xl font-semibold text-zinc-900 mb-6">메일 계정으로 로그인</h1>
        <form onSubmit={handleLogin} className="flex flex-col gap-4">
          {USE_SMTP ? (
            <input
              type="email" placeholder="이메일 주소" value={id} onChange={(e) => setId(e.target.value)} required autoFocus
              className="w-full rounded-lg border border-zinc-200 px-4 py-2.5 text-sm text-black placeholder-zinc-400 outline-none focus:border-zinc-400"
            />
          ) : (
            <div className="flex items-center rounded-lg border border-zinc-200 focus-within:border-zinc-400 overflow-hidden">
              <input
                type="text" placeholder="아이디" value={id} onChange={(e) => setId(e.target.value)} required autoFocus
                className="flex-1 px-4 py-2.5 text-sm text-black placeholder-zinc-400 outline-none"
              />
              <span className="pr-4 text-sm text-zinc-400 select-none">@{MAIL_DOMAIN}</span>
            </div>
          )}
          <input
            type="password" placeholder="비밀번호" value={password} onChange={(e) => setPassword(e.target.value)} required
            className="w-full rounded-lg border border-zinc-200 px-4 py-2.5 text-sm text-black placeholder-zinc-400 outline-none focus:border-zinc-400"
          />
          {error && <p className="text-sm text-red-500">{error}</p>}
          <button
            type="submit" disabled={busy}
            className="w-full rounded-lg bg-zinc-900 py-2.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50"
          >
            {busy ? "로그인 중..." : "로그인"}
          </button>
        </form>
      </div>
    );
  } else {
    body = (
      <div className={card}>
        <div className="flex items-center gap-2 text-zinc-400 mb-4">
          <ShieldCheck size={18} />
          <span className="text-xs">연결 요청</span>
        </div>
        <h1 className="text-lg font-semibold text-zinc-900 leading-snug mb-1">
          <span className="text-zinc-900">{info.clientName}</span>이(가)<br />내 메일 계정을 사용하려고 합니다
        </h1>
        <p className="text-sm text-zinc-500 mb-5">{mailEmail}</p>

        <ul className="flex flex-col gap-3 mb-5">
          <li className="flex gap-3 text-sm text-zinc-700">
            <Mail size={16} className="shrink-0 mt-0.5 text-zinc-400" />
            <span><b className="font-medium">{mailEmail}</b> 이름으로 메일 보내기</span>
          </li>
          <li className="flex gap-3 text-sm text-zinc-700">
            <Mail size={16} className="shrink-0 mt-0.5 text-zinc-400" />
            <span>임시보관함에 메일 저장, 보낸 메일 열람 여부 확인</span>
          </li>
        </ul>
        {info.readAvailable && (
          <label className="flex gap-3 items-start rounded-lg border border-zinc-200 px-3 py-2.5 mb-5 cursor-pointer hover:bg-zinc-50">
            <input type="checkbox" checked={allowRead} onChange={(e) => setAllowRead(e.target.checked)} className="mt-0.5" />
            <span className="text-sm text-zinc-700">
              <b className="font-medium">받은편지함 읽기 · 검색 · 답장</b>
              <span className="block text-xs text-zinc-400 mt-0.5">끄면 보내기만 할 수 있습니다. 메일 삭제는 어느 경우에도 할 수 없습니다.</span>
            </span>
          </label>
        )}
        <p className="text-xs text-zinc-400 mb-5">
          {!(info.readAvailable && allowRead) && "받은편지함은 읽을 수 없습니다. "}다른 주소로는 보낼 수 없고 발송량은 제한됩니다.
          설정 → Claude 커넥터에서 언제든 연결을 끊을 수 있습니다.
        </p>
        <p className="text-[11px] text-zinc-400 mb-4">허용하면 <b className="text-zinc-500">{info.redirectHost}</b>(으)로 돌아갑니다.</p>

        {error && <p className="text-sm text-red-500 mb-3">{error}</p>}
        <div className="flex gap-2">
          <button
            onClick={() => decide("deny")} disabled={busy}
            className="flex-1 rounded-lg border border-zinc-200 py-2.5 text-sm text-zinc-600 hover:bg-zinc-50 disabled:opacity-50"
          >
            거부
          </button>
          <button
            onClick={() => decide("allow")} disabled={busy}
            className="flex-1 rounded-lg bg-zinc-900 py-2.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50"
          >
            {busy ? "처리 중..." : "허용"}
          </button>
        </div>
        <button onClick={() => signOut(auth)} className="w-full mt-4 text-xs text-zinc-400 hover:text-zinc-600">
          다른 계정으로 로그인
        </button>
      </div>
    );
  }

  return <div className="min-h-screen flex items-center justify-center bg-zinc-50 px-4">{body}</div>;
}
