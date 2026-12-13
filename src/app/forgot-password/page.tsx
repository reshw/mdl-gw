"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

// 비밀번호 찾기 — 아이디를 넣으면 계정에 등록된 복구 메일로 재설정 링크를 보낸다.
export default function ForgotPasswordPage() {
  const router = useRouter();
  const MAIL_DOMAIN = process.env.NEXT_PUBLIC_MAIL_DOMAIN || "mdl.kr";
  const [id, setId] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [sent, setSent] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      const res = await fetch("/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: id.trim().toLowerCase() }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "요청에 실패했습니다.");
        return;
      }
      setSent(true);
    } catch {
      setError("요청 중 오류가 발생했습니다.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-zinc-50">
      <div className="w-full max-w-sm bg-white rounded-2xl shadow-sm border border-zinc-200 p-8">
        <h1 className="text-xl font-semibold text-zinc-900 mb-2">비밀번호 찾기</h1>
        {sent ? (
          <>
            <p className="text-sm text-zinc-600 leading-relaxed mb-6">
              <b className="text-zinc-900">{id}@{MAIL_DOMAIN}</b> 계정이 있다면, 등록된 복구 메일로 재설정 링크를 보냈어요.
              <br />
              메일함(스팸함 포함)을 확인해 주세요. 링크는 1시간 동안 쓸 수 있어요.
            </p>
            <button
              onClick={() => router.push("/")}
              className="w-full rounded-lg bg-zinc-900 py-2.5 text-sm font-medium text-white hover:bg-zinc-700"
            >
              로그인으로 돌아가기
            </button>
          </>
        ) : (
          <>
            <p className="text-sm text-zinc-500 mb-6">메일 아이디를 입력하면 복구 메일로 재설정 링크를 보내 드려요.</p>
            <form onSubmit={handleSubmit} className="flex flex-col gap-4">
              <div className="flex items-center rounded-lg border border-zinc-200 focus-within:border-zinc-400 overflow-hidden">
                <input
                  type="text"
                  placeholder="아이디"
                  value={id}
                  onChange={(e) => setId(e.target.value)}
                  required
                  autoFocus
                  className="flex-1 px-4 py-2.5 text-sm text-black placeholder-zinc-400 outline-none"
                />
                <span className="pr-4 text-sm text-zinc-400 select-none">@{MAIL_DOMAIN}</span>
              </div>
              {error && <p className="text-sm text-red-500">{error}</p>}
              <button
                type="submit"
                disabled={loading}
                className="w-full rounded-lg bg-zinc-900 py-2.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50"
              >
                {loading ? "보내는 중..." : "재설정 링크 받기"}
              </button>
            </form>
            <button onClick={() => router.push("/")} className="w-full mt-4 text-sm text-zinc-400 hover:text-zinc-600">
              로그인으로 돌아가기
            </button>
          </>
        )}
      </div>
    </div>
  );
}
