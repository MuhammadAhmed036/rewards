"use client";

import React, { useCallback, useEffect, useState } from "react";
import { ensureRecentAuth } from "@/lib/security-client";

type Setup = { secret: string; qrDataUrl: string };

/**
 * Sign-in with an authenticator app (Google Authenticator, Microsoft Authenticator, Authy, 1Password...).
 * Setting up and turning off both re-confirm the password first; turning on needs a real code from the app,
 * and ends with single-use recovery codes in case the phone is lost.
 */
export function AuthenticatorSettings() {
  const [status, setStatus] = useState<{ enabled: boolean; recoveryCodesLeft: number } | null>(null);
  const [setup, setSetup] = useState<Setup | null>(null);
  const [code, setCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/v1/auth/totp", { cache: "no-store" });
    if (res.ok) setStatus((await res.json()).data);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const call = async (body: Record<string, unknown>) => {
    setBusy(true);
    setMessage(null);
    const res = await fetch("/api/v1/auth/totp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const json = await res.json().catch(() => ({}));
    setBusy(false);
    if (!res.ok) setMessage(json.error?.message || "That did not work. Try again.");
    return res.ok ? json.data : null;
  };

  const start = async () => {
    if (!(await ensureRecentAuth())) return;
    const data = await call({ action: "setup" });
    if (data) {
      setSetup({ secret: data.secret, qrDataUrl: data.qrDataUrl });
      setCode("");
    }
  };

  const turnOn = async (e: React.FormEvent) => {
    e.preventDefault();
    const data = await call({ action: "enable", code });
    if (data) {
      setSetup(null);
      setRecoveryCodes(data.recoveryCodes);
      setStatus({ enabled: true, recoveryCodesLeft: data.recoveryCodes.length });
    }
  };

  const regenerate = async () => {
    if (!(await ensureRecentAuth())) return;
    const data = await call({ action: "regenerate" });
    if (data) {
      setRecoveryCodes(data.recoveryCodes);
      setStatus({ enabled: true, recoveryCodesLeft: data.recoveryCodes.length });
    }
  };

  const turnOff = async () => {
    if (!(await ensureRecentAuth())) return;
    if (await call({ action: "disable" })) {
      setStatus({ enabled: false, recoveryCodesLeft: 0 });
      setRecoveryCodes(null);
      setMessage("Authenticator app turned off.");
    }
  };

  const download = () => {
    if (!recoveryCodes) return;
    const blob = new Blob([`Recovery codes (each works once)\n\n${recoveryCodes.join("\n")}\n`], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "recovery-codes.txt";
    a.click();
    URL.revokeObjectURL(a.href);
  };

  if (status === null) return null;

  const btnPrimary =
    "press min-h-[44px] px-5 rounded-full bg-evergreen text-white font-semibold hover:bg-evergreen-deep cursor-pointer disabled:opacity-50";
  const btnSecondary =
    "press min-h-[44px] px-5 rounded-full border border-zinc-300 text-zinc-800 font-semibold hover:border-evergreen cursor-pointer disabled:opacity-50";

  return (
    <section className="mt-6 rounded-3xl bg-white border border-zinc-200 p-5 sm:p-7">
      <h3 className="font-display text-xl font-bold text-evergreen-deep">Authenticator app</h3>
      <p className="text-sm text-zinc-600 mt-1">
        The strongest protection for your login: after your password, enter the 6-digit code from an app on your phone
        (Google Authenticator, Microsoft Authenticator, Authy or similar). It works even if someone gets into your email.
        When this is on, it replaces the emailed code.
      </p>
      <p className="mt-3 text-sm font-semibold text-zinc-900">{status.enabled ? "On" : "Off"}</p>

      {recoveryCodes ? (
        <div className="mt-3 rounded-2xl border border-amber-300 bg-amber-50 p-4">
          <p className="text-sm font-semibold text-zinc-900">Save these recovery codes now. They will not be shown again.</p>
          <p className="text-sm text-zinc-700 mt-1">If you lose your phone, each code lets you sign in once. Keep them somewhere safe, not on the same phone.</p>
          <ul className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 font-mono text-base tracking-wider text-zinc-900">
            {recoveryCodes.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
          <div className="mt-4 flex flex-wrap gap-2">
            <button type="button" className={btnSecondary} onClick={() => navigator.clipboard?.writeText(recoveryCodes.join("\n"))}>
              Copy
            </button>
            <button type="button" className={btnSecondary} onClick={download}>
              Download
            </button>
            <button type="button" className={btnPrimary} onClick={() => setRecoveryCodes(null)}>
              I have saved them
            </button>
          </div>
        </div>
      ) : setup ? (
        <form onSubmit={turnOn} className="mt-3 space-y-3">
          <ol className="list-decimal pl-5 text-sm text-zinc-700 space-y-1">
            <li>Open your authenticator app and add a new account.</li>
            <li>Scan this QR code (or type the key below).</li>
            <li>Enter the 6-digit code the app shows.</li>
          </ol>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={setup.qrDataUrl} alt="QR code to scan with your authenticator app" width={192} height={192} className="rounded-xl border border-zinc-200" />
          <p className="text-sm text-zinc-700">
            Can&apos;t scan? Enter this key instead:{" "}
            <span className="font-mono tracking-wider text-zinc-900 break-all select-all">{setup.secret.match(/.{1,4}/g)?.join(" ")}</span>
          </p>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              autoFocus
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
              aria-label="6-digit code from your app"
              placeholder="6-digit code"
              className="min-h-[44px] rounded-xl border border-zinc-300 px-3 text-base focus:outline-none focus:ring-2 focus:ring-evergreen"
            />
            <button type="submit" disabled={busy || code.length !== 6} className={btnPrimary}>
              Turn on
            </button>
            <button type="button" className={btnSecondary} onClick={() => setSetup(null)}>
              Cancel
            </button>
          </div>
        </form>
      ) : status.enabled ? (
        <div className="mt-3 space-y-2">
          <p className="text-sm text-zinc-600">
            {status.recoveryCodesLeft} recovery code{status.recoveryCodesLeft === 1 ? "" : "s"} left.
            {status.recoveryCodesLeft <= 2 ? " Consider getting new ones." : ""}
          </p>
          <div className="flex flex-wrap gap-2">
            <button onClick={regenerate} disabled={busy} className={btnSecondary}>
              New recovery codes
            </button>
            <button onClick={turnOff} disabled={busy} className={btnSecondary}>
              Turn off
            </button>
          </div>
        </div>
      ) : (
        <button onClick={start} disabled={busy} className={`${btnPrimary} mt-3`}>
          {busy ? "Please wait..." : "Set up authenticator app"}
        </button>
      )}
      {message && <p className="pop-in mt-3 rounded-2xl bg-mist text-evergreen-deep text-sm px-4 py-3">{message}</p>}
    </section>
  );
}
