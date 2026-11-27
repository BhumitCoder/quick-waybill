import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { onAuthStateChanged, signInWithEmailAndPassword, signOut, type User } from "firebase/auth";
import { doc, onSnapshot } from "firebase/firestore";
import { auth, db, isTestEnv } from "@/lib/firebase";
import { canUse, resolveLoginId, type AppUser } from "./permissions";

/**
 * Who is signed in to the scanner. The person needs a switched-on user record
 * (made by the owner in the report panel's Users page) with "AWB scanner app"
 * ticked — owners always may. The database rules check the same record, so
 * without it nothing can be read or saved anyway.
 */
export type ScannerAuthStatus = "loading" | "signedOut" | "noAccess" | "ready";

interface ScannerAuth {
  status: ScannerAuthStatus;
  profile: AppUser | null;
  login: (login: string, password: string) => Promise<string | null>;
  logout: () => Promise<void>;
}

const Ctx = createContext<ScannerAuth | null>(null);

export function useScannerAuth(): ScannerAuth {
  const v = useContext(Ctx);
  if (!v) throw new Error("useScannerAuth must be used inside ScannerAuthProvider");
  return v;
}

/** A Firebase sign-in error in plain words. */
export function friendlyAuthError(e: unknown): string {
  const code = (e as { code?: string })?.code || "";
  if (
    [
      "auth/invalid-credential",
      "auth/invalid-login-credentials",
      "auth/wrong-password",
      "auth/user-not-found",
      "auth/invalid-email",
    ].includes(code)
  ) {
    return "Wrong login or password.";
  }
  if (code === "auth/too-many-requests")
    return "Too many wrong tries. Wait a few minutes and try again.";
  if (code === "auth/network-request-failed")
    return "No internet connection. Check the network and try again.";
  if (code === "auth/operation-not-allowed" || code === "auth/configuration-not-found")
    return "Sign-in is not switched on in Firebase yet.";
  return (e as Error)?.message || "Something went wrong.";
}

export function ScannerAuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [profile, setProfile] = useState<AppUser | null>(null);
  const [status, setStatus] = useState<ScannerAuthStatus>("loading");

  useEffect(
    () =>
      onAuthStateChanged(auth, (u) => {
        setUser(u);
        if (!u) {
          setProfile(null);
          setStatus("signedOut");
        }
      }),
    [],
  );

  // The person's record, live: being switched off (or losing the scanner tick) applies at once
  useEffect(() => {
    if (!user) return;
    setStatus("loading");
    return onSnapshot(
      doc(db, "users", user.uid),
      (snap) => {
        const p = snap.exists() ? { ...(snap.data() as AppUser), uid: snap.id } : null;
        setProfile(p);
        setStatus(p && canUse(p, "scanner") ? "ready" : "noAccess");
      },
      () => {
        setProfile(null);
        setStatus("noAccess");
      },
    );
  }, [user]);

  const value = useMemo<ScannerAuth>(
    () => ({
      status,
      profile,
      login: async (login, password) => {
        const id = resolveLoginId(login, isTestEnv);
        if ("error" in id) return id.error;
        if (!password) return "Enter the password.";
        try {
          await signInWithEmailAndPassword(auth, id.authEmail, password);
          return null;
        } catch (e) {
          return friendlyAuthError(e);
        }
      },
      logout: async () => {
        await signOut(auth);
      },
    }),
    [status, profile],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
