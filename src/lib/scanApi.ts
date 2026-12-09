/**
 * The scanner talks to the office server (the report panel's API, repo
 * excel-report-manager, functions/src/app.ts). The phone no longer downloads
 * any orders: it sends one scanned code to POST /scan/find, and queued scans
 * are saved in batches with POST /scan/apply. Before 2026-12-09 the phone held
 * every order of the platform(s) and re-saved whole platforms, which took
 * about a minute a scan on a phone.
 *
 * The office PC writes its current address (a Cloudflare quick tunnel that
 * changes on restart) to appConfig/storage.apiUrl in this app's database; the
 * scanner follows it and checks /health like the panel does (serverLink.ts).
 * VITE_API_URL overrides the address (local development).
 */
import { useSyncExternalStore } from "react";
import { doc, onSnapshot } from "firebase/firestore";
import { auth, db } from "@/lib/firebase";
import { checkEveryMs, statusAfterCheck, type ServerStatus } from "@/lib/serverLink";

const FIXED_URL: string = ((import.meta.env.VITE_API_URL as string | undefined) || "").replace(
  /\/+$/,
  "",
);

type LinkState = { status: ServerStatus; apiUrl: string };

let state: LinkState = { status: "checking", apiUrl: FIXED_URL };
const subscribers = new Set<() => void>();
const set = (next: Partial<LinkState>) => {
  state = { ...state, ...next };
  subscribers.forEach((fn) => fn());
};

let users = 0;
let stopLink: (() => void) | null = null;
let recheck: (() => void) | null = null;

/** Follow the server's address and keep checking it answers. Returns a stop function. */
export function startServerLink(): () => void {
  users++;
  if (!stopLink) {
    let stopped = false;
    let configRead = Boolean(FIXED_URL);
    let misses = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let run = 0;

    const check = async () => {
      clearTimeout(timer);
      const mine = ++run;
      const url = state.apiUrl;
      if (!url) {
        set({ status: configRead ? "disconnected" : "checking" });
        return;
      }
      const ok = await pingServer(url);
      if (stopped || mine !== run) return;
      misses = ok ? 0 : misses + 1;
      const next = statusAfterCheck(state.status, ok, misses);
      set({ status: next });
      timer = setTimeout(() => void check(), checkEveryMs(next));
    };
    recheck = () => void check();

    const unsubDoc = FIXED_URL
      ? () => {}
      : onSnapshot(
          doc(db, "appConfig", "storage"),
          (snap) => {
            const d = snap.data() as { apiUrl?: string } | undefined;
            const url = typeof d?.apiUrl === "string" ? d.apiUrl.replace(/\/+$/, "") : "";
            configRead = true;
            if (url !== state.apiUrl || state.status === "checking") {
              misses = 0;
              set({ apiUrl: url, status: "checking" });
              void check();
            }
          },
          () => {
            configRead = true;
            set({ apiUrl: "", status: "disconnected" });
          },
        );
    if (FIXED_URL) void check();

    stopLink = () => {
      stopped = true;
      clearTimeout(timer);
      unsubDoc();
      recheck = null;
      stopLink = null;
      set({ status: "checking" });
    };
  }
  return () => {
    users--;
    if (users <= 0) {
      users = 0;
      stopLink?.();
    }
  };
}

/** Check the server now (e.g. right after a call failed), instead of waiting for the next check. */
export const recheckServer = () => recheck?.();

/** The server's connection state, for screens. */
export function useServerLink(): LinkState {
  return useSyncExternalStore(
    (fn) => {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    () => state,
    () => state,
  );
}

async function pingServer(url: string, timeoutMs = 6000): Promise<boolean> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`${url}/health`, { signal: ctl.signal, cache: "no-store" });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** POST to the server with the signed-in person's token. status 0 = no answer (network, timeout). */
export async function apiPost<T>(
  path: string,
  body: unknown,
  timeoutMs = 20_000,
  retried = false,
): Promise<T> {
  const user = auth.currentUser;
  if (!user) throw new ApiError(401, "Not signed in.");
  if (!state.apiUrl) throw new ApiError(0, "Server not connected.");
  const token = await user.getIdToken();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(state.apiUrl + path, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
  } catch {
    recheckServer();
    throw new ApiError(
      0,
      ctl.signal.aborted ? "The server took too long to answer." : "Server not reachable.",
    );
  } finally {
    clearTimeout(timer);
  }
  // A token can be refused right after it expired: refresh it once
  if (res.status === 401 && !retried) {
    await user.getIdToken(true);
    return apiPost<T>(path, body, timeoutMs, true);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 502 || res.status === 530) recheckServer(); // tunnel up, PC's server not answering
    throw new ApiError(
      res.status,
      (data as { error?: string }).error || `The server answered ${res.status}.`,
    );
  }
  return data as T;
}

// ── The two scanner calls ──────────────────────────────────────────────────

/** One order a scanned code matched (at most one per platform). */
export interface ScanMatch {
  id: string;
  companyId: string;
  platformId: string;
  companyName: string;
  platformName: string;
  awb: string;
  orderId: string;
  subOrderId: string;
  productName: string;
  sku: string;
  status: string;
  /** In a locked manifest: the scanner may not change its status. */
  manifestLocked: boolean;
  /** Already scanned as a return and marked good/bad: final. */
  returnLocked: "good" | "bad" | null;
}

export const findScan = (code: string, scope: { companyId?: string; platformId?: string }) =>
  apiPost<{ matches: ScanMatch[] }>("/scan/find", { code, ...scope }, 15_000);

export interface ApplyResult {
  updated: number;
  unchanged: number;
  skippedLocked: number;
  skippedManifestLocked: number;
  notFound: string[];
  skippedIds: Array<{ id: string; why: "return" | "manifest" }>;
}

export const applyScans = (body: {
  status: string;
  returnCondition?: "good" | "damaged";
  /** A return session: the return this scan just recorded must not block its own status change. */
  returnScan: boolean;
  orders: Array<{ id: string; companyId: string; platformId: string }>;
}) => apiPost<ApplyResult>("/scan/apply", body, 90_000);
