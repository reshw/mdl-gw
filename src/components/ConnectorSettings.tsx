"use client";

import { useEffect, useState } from "react";
import { Check, Copy, Trash2 } from "lucide-react";
import { getIdToken } from "firebase/auth";
import { auth } from "@/lib/firebase";

// 설정 > Claude 커넥터. Claude Code / Claude 대화창에서 이 계정으로 메일을 보내게 해 주는
// 개인 액세스 토큰을 발급·폐기한다. 토큰 원문은 발급 직후 한 번만 보인다.

interface TokenInfo { id: string; name: string; prefix: string; createdAt: string; lastUsedAt: string | null }
interface Overview { tokens: TokenInfo[]; url: string; email: string; limits: { max: number; perMinute: number; recipientsPerDay: number } }

async function api(method: string, path = "", body?: unknown) {
  if (!auth.currentUser) throw new Error("로그인이 필요합니다.");
  const token = await getIdToken(auth.currentUser);
  const res = await fetch(`/api/mcp-tokens${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `요청 실패 (${res.status})`);
  return data;
}

function fmt(iso: string | null) {
  if (!iso) return "사용 기록 없음";
  return new Date(iso).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function CopyBlock({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="relative">
      <pre className="text-xs bg-zinc-900 text-zinc-100 rounded-lg p-3 pr-10 overflow-x-auto whitespace-pre-wrap break-all">{text}</pre>
      <button
        onClick={() => { navigator.clipboard.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }); }}
        className="absolute top-2 right-2 text-zinc-400 hover:text-white"
        title={`${label} 복사`}
      >
        {done ? <Check size={14} /> : <Copy size={14} />}
      </button>
    </div>
  );
}

export default function ConnectorSettings() {
  const [ov, setOv] = useState<Overview | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [fresh, setFresh] = useState<string | null>(null); // 방금 발급한 원문 토큰

  async function reload() {
    try { setOv(await api("GET")); } catch (e) { setMsg({ text: e instanceof Error ? e.message : String(e), ok: false }); }
  }
  useEffect(() => { reload(); }, []);

  async function handleCreate() {
    setBusy(true); setMsg(null);
    try {
      const d = await api("POST", "", { name });
      setFresh(d.token); setName("");
      await reload();
    } catch (e) { setMsg({ text: e instanceof Error ? e.message : String(e), ok: false }); }
    finally { setBusy(false); }
  }

  async function handleRevoke(t: TokenInfo) {
    if (!confirm(`"${t.name}" 토큰을 폐기할까요? 이 토큰을 쓰는 Claude 연결은 즉시 끊깁니다.`)) return;
    setBusy(true); setMsg(null);
    try { await api("DELETE", `?id=${encodeURIComponent(t.id)}`); await reload(); }
    catch (e) { setMsg({ text: e instanceof Error ? e.message : String(e), ok: false }); }
    finally { setBusy(false); }
  }

  const url = ov?.url ?? "";
  const cmd = `claude mcp add --transport http mailer ${url} --header "Authorization: Bearer ${fresh ?? "<발급받은 토큰>"}"`;

  return (
    <>
      <h1 className="text-lg font-semibold text-zinc-900 mb-6">Claude 커넥터</h1>

      <section className="bg-white rounded-2xl border border-zinc-200 p-6 max-w-2xl mb-4">
        <h2 className="text-sm font-medium text-zinc-900 mb-1">토큰 발급</h2>
        <p className="text-xs text-zinc-400 mb-4">
          Claude Code 같은 도구에서 <b className="text-zinc-600">{ov?.email ?? "내 주소"}</b> 이름으로 메일을 보내거나 임시보관함에 저장할 수 있게 해 주는 토큰입니다.
          다른 주소로는 보낼 수 없고, 분당 {ov?.limits.perMinute ?? 10}통 · 하루 수신자 {ov?.limits.recipientsPerDay ?? 200}명까지로 제한됩니다.
        </p>
        <div className="flex gap-2">
          <input
            type="text"
            value={name}
            maxLength={60}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing && name.trim()) handleCreate(); }}
            placeholder="토큰 이름 (예: 내 노트북 Claude Code)"
            className="flex-1 text-sm px-3 py-2 rounded-lg border border-zinc-200 text-black placeholder-zinc-400 outline-none focus:border-zinc-400"
          />
          <button
            onClick={handleCreate}
            disabled={busy || !name.trim()}
            className="rounded-lg bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50"
          >
            발급
          </button>
        </div>
        {msg && <p className={`text-xs mt-3 ${msg.ok ? "text-zinc-500" : "text-red-500"}`}>{msg.text}</p>}

        {fresh && (
          <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3">
            <p className="text-xs text-amber-800 mb-2 font-medium">지금 복사해 두세요. 이 창을 벗어나면 다시 볼 수 없습니다.</p>
            <CopyBlock text={fresh} label="토큰" />
            <button onClick={() => setFresh(null)} className="text-xs text-amber-700 underline mt-2">복사했어요, 닫기</button>
          </div>
        )}
      </section>

      <section className="bg-white rounded-2xl border border-zinc-200 p-6 max-w-2xl mb-4">
        <h2 className="text-sm font-medium text-zinc-900 mb-4">
          발급한 토큰 {ov && ov.tokens.length > 0 && <span className="text-zinc-400 font-normal">({ov.tokens.length}/{ov.limits.max})</span>}
        </h2>
        {ov === null ? (
          <p className="text-xs text-zinc-400">불러오는 중...</p>
        ) : ov.tokens.length === 0 ? (
          <p className="text-xs text-zinc-400">발급한 토큰이 없습니다.</p>
        ) : (
          <ul className="divide-y divide-zinc-100">
            {ov.tokens.map((t) => (
              <li key={t.id} className="flex items-center gap-3 py-2">
                <div className="flex-1 min-w-0">
                  <div className="text-sm text-zinc-800 truncate">{t.name}</div>
                  <div className="text-[11px] text-zinc-400">{t.prefix}… · 마지막 사용 {fmt(t.lastUsedAt)}</div>
                </div>
                <button onClick={() => handleRevoke(t)} disabled={busy} className="text-zinc-400 hover:text-red-500 disabled:opacity-50" title="폐기">
                  <Trash2 size={14} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="bg-zinc-50 rounded-2xl border border-zinc-200 p-6 max-w-2xl">
        <h2 className="text-sm font-medium text-zinc-900 mb-1">Claude Code에 연결하기</h2>
        <p className="text-xs text-zinc-500 mb-3">터미널에서 한 번만 실행하면 됩니다. 이후 모든 프로젝트 세션에서 쓸 수 있게 하려면 <code>--scope user</code>를 덧붙이세요.</p>
        <CopyBlock text={cmd} label="명령" />
        <p className="text-xs text-zinc-500 mt-3">
          연결되면 대화창에서 &ldquo;○○에게 진행상황 메일 보내줘&rdquo;처럼 요청할 수 있습니다. 도구는 <code>send_mail</code>(즉시 발송) ·
          <code> create_draft</code>(임시보관함에 저장) · <code>get_mail_status</code>(열람 확인) · <code>whoami</code>(연결 확인)입니다.
        </p>
      </section>
    </>
  );
}
