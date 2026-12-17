"use client";

import { useEffect, useState } from "react";
import { signInWithCustomToken } from "firebase/auth";
import { auth } from "@/lib/firebase";
import { useRouter } from "next/navigation";

const USE_SMTP = process.env.NEXT_PUBLIC_MAIL_TRANSPORT === "smtp";

export default function LoginPage() {
  const router = useRouter();
  // 통합 메일함 전용 배포(mail.scnd.kr)는 테넌트 로그인 화면 대신 통합 메일함이 첫 화면이다.
  useEffect(() => {
    if (process.env.NEXT_PUBLIC_HUB_MODE === "1") router.replace("/hub");
  }, [router]);
  const [id, setId] = useState("");
  const [password, setPassword] = useState("");
  const MAIL_DOMAIN = process.env.NEXT_PUBLIC_MAIL_DOMAIN || "";
  const [error, setError] = useState<string>("");
  // idle → checking(계정 확인) → opening(메일함으로 이동 중). 실패했을 때만 idle 로 돌아간다.
  const [step, setStep] = useState<"idle" | "checking" | "opening">("idle");
  const [shake, setShake] = useState(false);
  const loading = step !== "idle";

  // 로그인 성공 뒤에야 메일함 코드를 받기 시작하면 그만큼 화면이 멈춰 보인다.
  useEffect(() => {
    if (process.env.NEXT_PUBLIC_HUB_MODE !== "1") router.prefetch("/mail");
  }, [router]);

  function fail(message: string) {
    setError(message);
    setStep("idle");
    setShake(true);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setShake(false);
    setStep("checking");
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, password }),
      });
      const data = await res.json();
      if (!res.ok) {
        fail(data.error ?? "로그인에 실패했습니다.");
        return;
      }
      await signInWithCustomToken(auth, data.token);
      // router.push 는 이동이 끝날 때까지 기다리지 않으므로, 여기서 상태를 풀면 로그인 화면이 되돌아온 것처럼 보인다.
      setStep("opening");
      router.push("/mail");
    } catch {
      fail("로그인 중 오류가 발생했습니다.");
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-zinc-50">
      <div
        onAnimationEnd={(e) => { if (e.target === e.currentTarget) setShake(false); }}
        className={`w-full max-w-sm bg-white rounded-2xl shadow-sm border border-zinc-200 p-8 relative ${shake ? "login-deny" : ""}`}
      >
        <img src="/logo.png" alt="" className="w-16 h-16 mb-4" />
        <h1 className="text-xl font-semibold text-zinc-900 mb-6">
          {process.env.NEXT_PUBLIC_APP_NAME ?? (USE_SMTP ? "메일" : `${MAIL_DOMAIN || "mdl.kr"} 메일`)}
        </h1>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          {USE_SMTP ? (
            <input
              type="email"
              placeholder="이메일 주소"
              value={id}
              onChange={(e) => setId(e.target.value)}
              required
              className="w-full rounded-lg border border-zinc-200 px-4 py-2.5 text-sm text-black placeholder-zinc-400 outline-none focus:border-zinc-400"
            />
          ) : (
            <div className="flex items-center rounded-lg border border-zinc-200 focus-within:border-zinc-400 overflow-hidden">
              <input
                type="text"
                placeholder="아이디"
                value={id}
                onChange={(e) => setId(e.target.value)}
                required
                className="flex-1 px-4 py-2.5 text-sm text-black placeholder-zinc-400 outline-none"
              />
              <span className="pr-4 text-sm text-zinc-400 select-none">@{MAIL_DOMAIN || "mdl.kr"}</span>
            </div>
          )}
          <input
            type="password"
            placeholder="비밀번호"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            className="w-full rounded-lg border border-zinc-200 px-4 py-2.5 text-sm text-black placeholder-zinc-400 outline-none focus:border-zinc-400"
          />
          {error && <p className="text-sm text-red-500">{error}</p>}
          <button
            type="submit"
            disabled={loading}
            aria-busy={loading}
            className={`w-full rounded-lg bg-zinc-900 py-2.5 text-sm font-medium text-white transition duration-150 hover:bg-zinc-700 active:scale-[0.98] ${loading ? "login-busy" : ""}`}
          >
            <span key={step} className="login-label">
              {step === "checking" ? "확인하는 중" : step === "opening" ? "메일함 여는 중" : "로그인"}
            </span>
          </button>
        </form>
        <button onClick={() => router.push("/signup")} className="w-full mt-4 text-sm text-zinc-400 hover:text-zinc-600">
          {USE_SMTP ? "계정 등록" : "가입 신청"}
        </button>
        {!USE_SMTP && (
          <button onClick={() => router.push("/forgot-password")} className="w-full mt-2 text-sm text-zinc-400 hover:text-zinc-600">
            비밀번호를 잊으셨나요?
          </button>
        )}
        <p className="absolute bottom-3 right-4 text-xs text-zinc-300">v.{process.env.NEXT_PUBLIC_BUILD_TIME}</p>
      </div>
    </div>
  );
}
