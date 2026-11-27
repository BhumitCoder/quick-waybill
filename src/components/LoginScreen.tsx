import { useState, type FormEvent } from "react";
import { Eye, EyeOff, Loader2, LogOut, ScanLine, ShieldOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useScannerAuth } from "@/lib/auth/session";
import { auth, isTestEnv } from "@/lib/firebase";

function Brand() {
  return (
    <div className="flex items-center gap-3">
      <div className="grid h-11 w-11 shrink-0 place-items-center rounded-[14px] bg-gradient-to-br from-primary to-primary-glow shadow-glow">
        <ScanLine className="h-5 w-5 text-primary-foreground" />
      </div>
      <div>
        <p className="text-[18px] font-bold leading-none tracking-tight">AWB Scanner</p>
        <p className="mt-1 text-[12px] text-muted-foreground">
          {isTestEnv ? "Test site · sign in" : "Sign in to start scanning"}
        </p>
      </div>
    </div>
  );
}

/** Sign in with the email or user ID the owner set up in the report panel. */
export function LoginScreen() {
  const { login } = useScannerAuth();
  const [id, setId] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    const err = await login(id, password);
    if (err) setError(err);
    setBusy(false);
  };

  return (
    <div className="flex min-h-dvh flex-col justify-center bg-background px-6">
      <div style={{ height: "env(safe-area-inset-top)" }} />
      <Brand />
      <form onSubmit={submit} className="mt-8 space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="login-id" className="text-[13px] font-medium">
            Email or user ID
          </label>
          <Input
            id="login-id"
            value={id}
            onChange={(e) => setId(e.target.value)}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            className="h-12 rounded-xl text-[15px]"
            required
          />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="login-pw" className="text-[13px] font-medium">
            Password
          </label>
          <div className="relative">
            <Input
              id="login-pw"
              type={show ? "text" : "password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              className="h-12 rounded-xl pr-11 text-[15px]"
              required
            />
            <button
              type="button"
              onClick={() => setShow((v) => !v)}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground"
              aria-label={show ? "Hide password" : "Show password"}
            >
              {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
        </div>
        {error && (
          <div
            role="alert"
            className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-[13px] text-destructive"
          >
            {error}
          </div>
        )}
        <Button
          type="submit"
          disabled={busy}
          className="h-12 w-full rounded-xl text-[15px] font-semibold"
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Sign in"}
        </Button>
        <p className="text-center text-[12px] text-muted-foreground">
          No login yet, or forgot the password? Ask the owner.
        </p>
      </form>
    </div>
  );
}

/** Signed in, but not allowed to use the scanner here. */
export function NoScannerAccess() {
  const { profile, logout } = useScannerAuth();
  const who = profile?.loginId || auth.currentUser?.email || "";
  const reason = !profile
    ? "This login is not a user of this site. Ask the owner to add you."
    : !profile.active
      ? "Your access has been switched off. Ask the owner."
      : "Your login does not include the AWB scanner app. Ask the owner to tick it for you.";
  return (
    <div className="flex min-h-dvh flex-col justify-center bg-background px-6">
      <Brand />
      <div className="mt-8 rounded-2xl border border-destructive/30 bg-destructive/5 p-5">
        <ShieldOff className="h-6 w-6 text-destructive" />
        <p className="mt-3 text-[15px] font-semibold">No access</p>
        <p className="mt-1 text-[13px] text-muted-foreground">{reason}</p>
        {who && (
          <p className="mt-3 text-[12px] text-muted-foreground">
            Signed in as <b className="text-foreground">{who}</b>
          </p>
        )}
      </div>
      <Button variant="outline" onClick={() => logout()} className="mt-4 h-12 w-full rounded-xl">
        <LogOut className="mr-2 h-4 w-4" />
        Sign out
      </Button>
    </div>
  );
}

/** Small sign-out button with the person's name, for the setup screen header. */
export function SignOutButton() {
  const { profile, logout } = useScannerAuth();
  return (
    <Button
      variant="ghost"
      size="icon"
      title={`Sign out${profile ? ` (${profile.name || profile.loginId})` : ""}`}
      onClick={() => {
        if (window.confirm(`Sign out${profile ? ` ${profile.name || profile.loginId}` : ""}?`))
          void logout();
      }}
      className="h-9 w-9 rounded-xl text-muted-foreground"
    >
      <LogOut className="h-[17px] w-[17px]" />
    </Button>
  );
}
