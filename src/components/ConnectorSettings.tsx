"use client";

import { useEffect, useState } from "react";
import { Check, ChevronDown, ChevronUp, Copy, Trash2 } from "lucide-react";
import { getIdToken } from "firebase/auth";
import { auth } from "@/lib/firebase";

// 설정 > Claude 커넥터.
// 기본은 OAuth: Claude에 주소만 넣으면 이 서버 로그인·동의 화면을 거쳐 자동 연결된다.
// 개인 토큰은 헤더를 직접 넣는 도구용 예비 수단(고급)이다. 토큰 원문은 발급 직후 한 번만 보인다.

interface TokenInfo { id: string; name: string; prefix: string; createdAt: string; lastUsedAt: string | null; canRead?: boolean }
interface GrantInfo { id: string; clientName: string; createdAt: string; lastUsedAt: string | null; canRead?: boolean }
interface Overview {
  tokens: TokenInfo[];
  grants: GrantInfo[];
  url: string;
  email: string;
  limits: { max: number; perMinute: number; recipientsPerDay: number };
}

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
  if (!iso) return "아직 사용 안 함";
  return new Date(iso).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function CopyBlock({ text, label, dark = true }: { text: string; label: string; dark?: boolean }) {
  const [done, setDone] = useState(false);
  return (
    <div className="relative">
      <pre className={`text-xs rounded-lg p-3 pr-10 overflow-x-auto whitespace-pre-wrap break-all ${dark ? "bg-zinc-900 text-zinc-100" : "bg-zinc-100 text-zinc-800"}`}>{text}</pre>
      <button
        onClick={() => { navigator.clipboard.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }); }}
        className={`absolute top-2 right-2 ${dark ? "text-zinc-400 hover:text-white" : "text-zinc-400 hover:text-zinc-800"}`}
        title={`${label} 복사`}
      >
        {done ? <Check size={14} /> : <Copy size={14} />}
      </button>
    </div>
  );
}

const STEP = "flex gap-3 text-sm text-zinc-700";
const NUM = "shrink-0 w-5 h-5 rounded-full bg-zinc-900 text-white text-[11px] flex items-center justify-center mt-0.5";

export default function ConnectorSettings() {
  const [ov, setOv] = useState<Overview | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [fresh, setFresh] = useState<string | null>(null); // 방금 발급한 원문 토큰
  const [advanced, setAdvanced] = useState(false);
  const [tokenRead, setTokenRead] = useState(false);

  async function reload() {
    try { setOv(await api("GET")); } catch (e) { setMsg({ text: e instanceof Error ? e.message : String(e), ok: false }); }
  }
  useEffect(() => { reload(); }, []);

  async function handleCreate() {
    setBusy(true); setMsg(null);
    try {
      const d = await api("POST", "", { name, canRead: tokenRead });
      setFresh(d.token); setName("");
      await reload();
    } catch (e) { setMsg({ text: e instanceof Error ? e.message : String(e), ok: false }); }
    finally { setBusy(false); }
  }

  async function handleRevoke(kind: "grant" | "token", id: string, label: string) {
    if (!confirm(`"${label}" 연결을 끊을까요? 해당 Claude에서 즉시 메일을 보낼 수 없게 됩니다.`)) return;
    setBusy(true); setMsg(null);
    try { await api("DELETE", `?kind=${kind}&id=${encodeURIComponent(id)}`); await reload(); }
    catch (e) { setMsg({ text: e instanceof Error ? e.message : String(e), ok: false }); }
    finally { setBusy(false); }
  }

  const url = ov?.url ?? "";
  const cmd = `claude mcp add --transport http mailer ${url} --header "Authorization: Bearer ${fresh ?? "<발급받은 토큰>"}"`;
  const connections = [
    ...(ov?.grants ?? []).map((g) => ({ kind: "grant" as const, id: g.id, label: g.clientName || "Claude", sub: `로그인으로 연결 · ${fmt(g.createdAt)}`, last: g.lastUsedAt, canRead: !!g.canRead })),
    ...(ov?.tokens ?? []).map((t) => ({ kind: "token" as const, id: t.id, label: t.name, sub: `개인 토큰 ${t.prefix}…`, last: t.lastUsedAt, canRead: !!t.canRead })),
  ];

  return (
    <>
      <h1 className="text-lg font-semibold text-zinc-900 mb-6">Claude 커넥터</h1>

      <section className="bg-white rounded-2xl border border-zinc-200 p-6 max-w-2xl mb-4">
        <h2 className="text-sm font-medium text-zinc-900 mb-1">Claude에 연결하기</h2>
        <p className="text-xs text-zinc-400 mb-4">
          연결하면 Claude 대화창에서 &ldquo;○○에게 메일 보내줘&rdquo;라고 말해 <b className="text-zinc-600">{ov?.email ?? "내 주소"}</b>로 메일을 보내거나
          임시보관함에 저장할 수 있습니다. 연결할 때 <b className="text-zinc-600">받은편지함 읽기</b>를 체크하면 &ldquo;오늘 온 메일 정리해줘&rdquo;, &ldquo;○○ 메일에 답장해줘&rdquo;도 됩니다.
          메일 삭제는 할 수 없고, 발송은 분당 {ov?.limits.perMinute ?? 10}통 · 하루 수신자 {ov?.limits.recipientsPerDay ?? 200}명까지로 제한됩니다.
        </p>
        <ol className="flex flex-col gap-3 mb-4">
          <li className={STEP}><span className={NUM}>1</span><span>Claude(웹·데스크톱 앱) → <b className="font-medium">설정 → 커넥터 → 커스텀 커넥터 추가</b></span></li>
          <li className={STEP}><span className={NUM}>2</span><span className="flex-1">이름은 <b className="font-medium">Mailer</b>, 주소에 아래 URL을 붙여 넣고 추가</span></li>
        </ol>
        <div className="mb-4 ml-8"><CopyBlock text={url || "불러오는 중..."} label="주소" dark={false} /></div>
        <ol className="flex flex-col gap-3" start={3}>
          <li className={STEP}><span className={NUM}>3</span><span><b className="font-medium">연결</b>을 누르면 이 메일 로그인 창이 뜹니다 → 로그인 → <b className="font-medium">허용</b></span></li>
          <li className={STEP}><span className={NUM}>4</span><span>끝. 대화에서 바로 쓰면 됩니다. Claude Code는 <code className="text-xs bg-zinc-100 px-1 rounded">claude mcp add --transport http mailer {url || "<주소>"}</code> 후 <code className="text-xs bg-zinc-100 px-1 rounded">/mcp</code>에서 로그인</span></li>
        </ol>
      </section>

      <section className="bg-white rounded-2xl border border-zinc-200 p-6 max-w-2xl mb-4">
        <h2 className="text-sm font-medium text-zinc-900 mb-4">
          연결된 앱 {connections.length > 0 && <span className="text-zinc-400 font-normal">({connections.length})</span>}
        </h2>
        {ov === null ? (
          <p className="text-xs text-zinc-400">불러오는 중...</p>
        ) : connections.length === 0 ? (
          <p className="text-xs text-zinc-400">아직 연결된 앱이 없습니다.</p>
        ) : (
          <ul className="divide-y divide-zinc-100">
            {connections.map((c) => (
              <li key={c.kind + c.id} className="flex items-center gap-3 py-2">
                <div className="flex-1 min-w-0">
                  <div className="text-sm text-zinc-800 truncate flex items-center gap-1.5">
                    {c.label}
                    <span className={`text-[10px] rounded px-1 ${c.canRead ? "bg-blue-50 text-blue-700" : "bg-zinc-100 text-zinc-500"}`}>
                      {c.canRead ? "보내기 · 읽기" : "보내기 전용"}
                    </span>
                  </div>
                  <div className="text-[11px] text-zinc-400">{c.sub} · 마지막 사용 {fmt(c.last)}</div>
                </div>
                <button onClick={() => handleRevoke(c.kind, c.id, c.label)} disabled={busy} className="text-zinc-400 hover:text-red-500 disabled:opacity-50" title="연결 끊기">
                  <Trash2 size={14} />
                </button>
              </li>
            ))}
          </ul>
        )}
        {msg && <p className={`text-xs mt-3 ${msg.ok ? "text-zinc-500" : "text-red-500"}`}>{msg.text}</p>}
      </section>

      <section className="bg-zinc-50 rounded-2xl border border-zinc-200 p-6 max-w-2xl">
        <button onClick={() => setAdvanced(!advanced)} className="w-full flex items-center justify-between text-left">
          <span>
            <span className="block text-sm font-medium text-zinc-900">고급: 개인 액세스 토큰</span>
            <span className="block text-xs text-zinc-500 mt-0.5">로그인 창을 띄울 수 없는 도구(서버 스크립트 등)에서 헤더로 직접 인증할 때만 쓰세요.</span>
          </span>
          {advanced ? <ChevronUp size={16} className="text-zinc-400" /> : <ChevronDown size={16} className="text-zinc-400" />}
        </button>

        {advanced && (
          <div className="mt-4">
            <div className="flex gap-2">
              <input
                type="text"
                value={name}
                maxLength={60}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing && name.trim()) handleCreate(); }}
                placeholder="토큰 이름 (예: 빌드 서버)"
                className="flex-1 text-sm px-3 py-2 rounded-lg border border-zinc-200 bg-white text-black placeholder-zinc-400 outline-none focus:border-zinc-400"
              />
              <button
                onClick={handleCreate}
                disabled={busy || !name.trim()}
                className="rounded-lg bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50"
              >
                발급
              </button>
            </div>
            <label className="flex items-center gap-2 mt-2 text-xs text-zinc-600">
              <input type="checkbox" checked={tokenRead} onChange={(e) => setTokenRead(e.target.checked)} />
              받은편지함 읽기 · 검색 · 답장도 허용
            </label>
            {fresh && (
              <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3">
                <p className="text-xs text-amber-800 mb-2 font-medium">지금 복사해 두세요. 이 창을 벗어나면 다시 볼 수 없습니다.</p>
                <CopyBlock text={fresh} label="토큰" />
                <button onClick={() => setFresh(null)} className="text-xs text-amber-700 underline mt-2">복사했어요, 닫기</button>
              </div>
            )}
            <p className="text-xs text-zinc-500 mt-4 mb-2">Claude Code에서 헤더로 연결:</p>
            <CopyBlock text={cmd} label="명령" />
          </div>
        )}
      </section>
    </>
  );
}
