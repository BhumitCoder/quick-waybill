import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ArrowLeft, CheckCircle2, XCircle, AlertTriangle,
  Loader2, CloudUpload, Zap, Hash, Flashlight, FlashlightOff, Send, Lock,
  ThumbsUp, PackageX, Bug, Copy, X, Camera, CameraOff, ScanBarcode, WifiOff,
} from "lucide-react";
import { getDebugLog, subscribeDebugLog, type LogEntry } from "@/lib/debugLog";
import { doc, runTransaction } from "firebase/firestore";
import { useScanner } from "@/hooks/useScanner";
import { useHardwareScanner } from "@/hooks/useHardwareScanner";
import { HardwareScanBuffer, SCAN_TIMING } from "@/lib/hardwareScanBuffer";
import { readScanInput, writeScanInput, type ScanInput } from "@/lib/scanInput";
import { beep, errorBeep, vibrate, unlockAudio } from "@/lib/scanner";
import { visibleRange } from "@/lib/visibleRange";
import { applyScans, findScan, recheckServer, useServerLink, type ScanMatch } from "@/lib/scanApi";
import type { SetupSelection } from "./SetupScreen";
import { db, returnsCollection } from "@/lib/firebase";

type ScanResult = {
  id: string; awb: string; timestamp: Date; success: boolean;
  warning?: boolean;
  orderInfo?: { orderId: string; productName: string; previousStatus: string };
  error?: string;
};

/** A scan waiting to be saved on the server. */
type QueuedScan = {
  id: string; companyId: string; platformId: string;
  /** For messages: what the person scanned, and the order's AWB. */
  code: string; awb: string;
  returnCondition?: "good" | "damaged";
};

// Deterministic key so the same AWB can never produce two return documents — Firestore has
// no unique-constraint mechanism, so the document ID is the only thing that can enforce
// "one AWB, one return" across two scanning sessions (or this app and the report panel).
const returnDocKey = (awb: string) => awb.trim().toLowerCase().replace(/[^a-z0-9]/g, "");

// The scan log keeps every scan of the session but only draws the rows on
// screen, so scan 5,000 costs the same as scan 1. Rows have a fixed height.
const LOG_ROW_HEIGHT = 50;
const LOG_ROW_GAP = 6;
const LOG_ROW_PITCH = LOG_ROW_HEIGHT + LOG_ROW_GAP;

// Saving: scans are sent to the server in batches shortly after they are made
const SAVE_DELAY_MS = 700;
const SAVE_RETRY_MS = 8_000;
const SAVE_BATCH = 200;

class ReturnAlreadyLockedError extends Error {
  condition: "good" | "bad";
  constructor(condition: "good" | "bad") {
    super(`Return already locked as ${condition}`);
    this.condition = condition;
  }
}


const STATUS_COLOR: Record<string, { bg: string; text: string; glow: string }> = {
  pickup:     { bg: "bg-sky-500/20",     text: "text-sky-300",     glow: "#0ea5e9" },
  returned:   { bg: "bg-orange-500/20",  text: "text-orange-300",  glow: "#f97316" },
  cancelled:  { bg: "bg-rose-500/20",    text: "text-rose-300",    glow: "#f43f5e" },
  // legacy colours kept so older scanned data renders correctly
  pending:    { bg: "bg-amber-500/20",   text: "text-amber-300",   glow: "#f59e0b" },
  processing: { bg: "bg-blue-500/20",    text: "text-blue-300",    glow: "#3b82f6" },
  shipped:    { bg: "bg-cyan-500/20",    text: "text-cyan-300",    glow: "#06b6d4" },
  delivered:  { bg: "bg-emerald-500/20", text: "text-emerald-300", glow: "#10b981" },
  lost:       { bg: "bg-red-500/20",     text: "text-red-300",     glow: "#ef4444" },
  manifest:   { bg: "bg-violet-500/20",  text: "text-violet-300",  glow: "#8b5cf6" },
  future:     { bg: "bg-indigo-500/20",  text: "text-indigo-300",  glow: "#6366f1" },
};

/**
 * Each scan asks the office server which order the code belongs to (one small
 * request, no orders on the phone) and beeps on its answer; the status change
 * is queued and saved on the server in batches, under the same platform lock
 * the report panel uses. See src/lib/scanApi.ts.
 */
export function ScannerScreen({ selection, onExit }: { selection: SetupSelection; onExit: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const server = useServerLink();

  // Codes (and their orders' AWBs) already scanned this session, and codes being looked up now
  const scannedRef = useRef<Set<string>>(new Set());
  const lookingUpRef = useRef<Set<string>>(new Set());

  // Prevent the same barcode firing repeatedly while it stays in camera view
  const SCAN_COOLDOWN_MS = 2500;
  const lastDecodedRef = useRef<{ text: string; at: number }>({ text: "", at: 0 });

  const [collision, setCollision] = useState<{ code: string; matches: ScanMatch[] } | null>(null);

  // The scan log keeps every scan of the session. It used to keep only the
  // latest 200 — older entries dropped off and the counters (counted from the
  // log) stopped at 200, even though every scan after that was still saved.
  const [results, setResults] = useState<ScanResult[]>([]);
  const [counts, setCounts] = useState({ ok: 0, fail: 0, warn: 0 });
  const resultSeqRef = useRef(0);
  const [uploading, setUploading] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [exiting, setExiting] = useState(false);
  const [lastScan, setLastScan] = useState<ScanResult | null>(null);
  const [flashType, setFlashType] = useState<"success" | "error" | null>(null);
  const [pickupConflict, setPickupConflict] = useState<{ awb: string; company: string; platform: string } | null>(null);
  const [returnLockConflict, setReturnLockConflict] = useState<{ awb: string; condition: 'good' | 'bad' } | null>(null);

  // On-screen debug log viewer — lets a phone user see exactly what the app
  // logged (server answers and timings) without needing devtools or USB debugging.
  const [showLogs, setShowLogs] = useState(false);
  const [logEntries, setLogEntries] = useState<LogEntry[]>(() => getDebugLog());
  useEffect(() => subscribeDebugLog(setLogEntries), []);

  // Return sessions ask for the batch condition ONCE, up front, instead of after every scan —
  // scanning 1000s of orders a day made a per-scan Good/Damaged prompt impractically slow.
  const needsConditionChoice = selection.status.toLowerCase() === 'returned';
  const [sessionReturnCondition, setSessionReturnCondition] = useState<'good' | 'damaged' | null>(null);

  const recordResult = useCallback((scan: ScanResult) => {
    // Unique key even when the same AWB is logged twice in the same millisecond
    const r = { ...scan, id: `${scan.id}-${++resultSeqRef.current}` };
    setLastScan(r);
    setResults((p) => [r, ...p]);
    setCounts((c) => r.success ? { ...c, ok: c.ok + 1 } : r.warning ? { ...c, warn: c.warn + 1 } : { ...c, fail: c.fail + 1 });
  }, []);

  const flash = useCallback((type: "success" | "error") => {
    setFlashType(type);
    setTimeout(() => setFlashType(null), 400);
  }, []);

  // ── Saving queue ──────────────────────────────────────────────────────────
  const queueRef = useRef<QueuedScan[]>([]);
  // Lookups and return records still running: Done waits for them before checking the queue
  const inFlightRef = useRef<Set<Promise<unknown>>>(new Set());
  const track = useCallback(<T,>(p: Promise<T>): Promise<T> => {
    inFlightRef.current.add(p);
    const done = () => { inFlightRef.current.delete(p); };
    p.then(done, done);
    return p;
  }, []);
  const savingRef = useRef<Promise<void> | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** A scan that beeped OK but the server refused to save: say so, and stop counting it as done. */
  const markUnsaved = useCallback((item: QueuedScan, why: string) => {
    scannedRef.current.delete(item.code.toLowerCase());
    if (item.awb) scannedRef.current.delete(item.awb.toLowerCase());
    errorBeep(); vibrate(30);
    setCounts((c) => ({ ...c, ok: Math.max(0, c.ok - 1) }));
    recordResult({ id: `${Date.now()}-${item.code}`, awb: item.awb || item.code, timestamp: new Date(), success: false, error: `Not saved — ${why}` });
    toast.error("Scan not saved", { description: `${item.awb || item.code}: ${why}` });
  }, [recordResult]);

  /** Send every queued scan to the server, in batches. Returns when the queue is empty or a batch failed. */
  const saveQueued = useCallback((): Promise<void> => {
    if (saveTimerRef.current) { clearTimeout(saveTimerRef.current); saveTimerRef.current = null; }
    if (savingRef.current) return savingRef.current;
    const run = (async () => {
      let failed = false;
      setUploading(true);
      try {
        while (queueRef.current.length) {
          // One batch = the next scans with the same return condition (it can change mid-session)
          const first = queueRef.current[0];
          let n = 0;
          while (n < queueRef.current.length && n < SAVE_BATCH && queueRef.current[n].returnCondition === first.returnCondition) n++;
          const batch = queueRef.current.slice(0, n);
          const t0 = performance.now();
          try {
            const res = await applyScans({
              status: selection.status,
              returnCondition: first.returnCondition,
              returnScan: needsConditionChoice,
              orders: batch.map(({ id, companyId, platformId }) => ({ id, companyId, platformId })),
            });
            console.info(`[scan] saved ${batch.length}: ${res.updated} updated, ${res.unchanged} unchanged in ${Math.round(performance.now() - t0)} ms`);
            // New scans are only ever added at the end, so the batch is still at the front
            queueRef.current.splice(0, batch.length);
            setPendingCount(queueRef.current.length);
            const skipped = new Map(res.skippedIds.map((s) => [s.id, s.why]));
            const missing = new Set(res.notFound);
            for (const item of batch) {
              const why = skipped.get(item.id);
              if (why === "manifest") markUnsaved(item, "its manifest is locked");
              else if (why === "return") markUnsaved(item, "already returned and locked");
              else if (missing.has(item.id)) markUnsaved(item, "the order no longer exists");
            }
          } catch (e) {
            failed = true;
            console.warn(`[scan] save failed (${batch.length} waiting):`, (e as Error).message);
            toast.error("Not saved yet — retrying automatically", { description: (e as Error).message, id: "save-retry" });
            break;
          }
        }
      } finally {
        setUploading(false);
        savingRef.current = null;
        if (queueRef.current.length) {
          if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
          saveTimerRef.current = setTimeout(() => void saveQueuedRef.current(), failed ? SAVE_RETRY_MS : SAVE_DELAY_MS);
        }
      }
    })();
    savingRef.current = run;
    return run;
  }, [selection.status, needsConditionChoice, markUnsaved]);
  const saveQueuedRef = useRef(saveQueued);
  saveQueuedRef.current = saveQueued;

  const queueSave = useCallback((item: QueuedScan) => {
    queueRef.current.push(item);
    setPendingCount(queueRef.current.length);
    // A save already running picks this up; otherwise wait a moment so quick scans go together
    if (!savingRef.current && !saveTimerRef.current) {
      saveTimerRef.current = setTimeout(() => void saveQueuedRef.current(), SAVE_DELAY_MS);
    }
  }, []);

  // Closing the page with scans still waiting would lose them: ask first
  useEffect(() => {
    if (!pendingCount) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [pendingCount]);
  useEffect(() => () => { if (saveTimerRef.current) clearTimeout(saveTimerRef.current); }, []);

  // ── One matched order ─────────────────────────────────────────────────────
  const applyMatch = useCallback((code: string, m: ScanMatch) => {
    const canonicalAwb = m.awb || code;
    const key = canonicalAwb.toLowerCase();

    // Return lock: once an AWB has been scanned and marked good/bad, it can never be re-scanned
    // to any other status — the condition call is final.
    if (m.returnLocked) {
      errorBeep(); vibrate(30); flash("error");
      setReturnLockConflict({ awb: canonicalAwb, condition: m.returnLocked });
      recordResult({ id: `${Date.now()}-${code}`, awb: code, timestamp: new Date(), success: false, error: `Return locked — already marked ${m.returnLocked}` });
      return;
    }

    // Manifest lock: once a manifest is locked, NO status change is allowed from the scanner —
    // from any status to any status. Only an Excel upload in the report app can change these orders.
    if (m.manifestLocked) {
      errorBeep(); vibrate(30); flash("error");
      setPickupConflict({ awb: code, company: m.companyName, platform: m.platformName });
      toast.error("Manifest is locked", { description: `AWB ${code} — status can only be changed by an Excel upload` });
      recordResult({ id: `${Date.now()}-${code}`, awb: code, timestamp: new Date(), success: false, error: "Manifest locked — no status change allowed" });
      return;
    }

    scannedRef.current.add(code.toLowerCase());
    scannedRef.current.add(key);
    beep(); vibrate(50); flash("success");
    recordResult({
      id: `${Date.now()}-${code}`, awb: code, timestamp: new Date(), success: true,
      orderInfo: { orderId: m.orderId, productName: m.productName, previousStatus: m.status || "—" },
    });
    const suffix = selection.scanAll ? ` · ${m.companyName} › ${m.platformName}` : "";
    toast.success(`Marked as ${selection.status}`, { description: (m.productName || m.orderId || code) + suffix });

    const item: QueuedScan = {
      id: m.id, companyId: m.companyId, platformId: m.platformId, code, awb: canonicalAwb,
      ...(needsConditionChoice && sessionReturnCondition ? { returnCondition: sessionReturnCondition } : {}),
    };
    if (!needsConditionChoice) { queueSave(item); return; }

    // Return sessions also write the panel's returns collection so the Returns page shows this
    // scanned return. Keyed by AWB + wrapped in a transaction: this is the atomic gate that
    // prevents the same AWB producing two return docs (e.g. two phones scanning the same
    // package) — the server's returnLocked answer above can be a moment old.
    const orderId = m.orderId || canonicalAwb;
    const finalCondition: "good" | "bad" = sessionReturnCondition === "good" ? "good" : "bad";
    const returnDocId = returnDocKey(canonicalAwb);
    const returnDocRef = doc(returnsCollection, returnDocId);
    void track(runTransaction(db, async (tx) => {
      const existing = await tx.get(returnDocRef);
      if (existing.exists() && (existing.data() as { locked?: boolean }).locked) {
        throw new ReturnAlreadyLockedError((existing.data() as { condition?: "good" | "bad" }).condition === "good" ? "good" : "bad");
      }
      tx.set(returnDocRef, {
        id: returnDocId,
        awb: canonicalAwb,
        orderId,
        subOrderId: m.subOrderId || orderId,
        platformId: m.platformId,
        companyId: m.companyId,
        productName: m.productName,
        sku: m.sku,
        returnDate: new Date().toISOString().split('T')[0],
        condition: finalCondition,
        addedToInventory: false,
        addedToDeadStock: false,
        notes: '',
        createdAt: new Date().toISOString(),
        locked: true,
      });
    }).then(() => {
      queueSave(item);
    }).catch((err) => {
      if (err instanceof ReturnAlreadyLockedError) {
        // Another phone recorded it first: its condition stands, this scan changes nothing
        errorBeep(); vibrate(30);
        setCounts((c) => ({ ...c, ok: Math.max(0, c.ok - 1) }));
        recordResult({ id: `${Date.now()}-${code}`, awb: code, timestamp: new Date(), success: false, error: `Return locked — already marked ${err.condition}` });
        setReturnLockConflict({ awb: canonicalAwb, condition: err.condition });
      } else {
        // The status is still saved; only the Returns page record failed
        queueSave(item);
        toast.error("Failed to save return", { description: (err as Error).message });
      }
    }));
  }, [track, flash, recordResult, queueSave, selection.scanAll, selection.status, needsConditionChoice, sessionReturnCondition]);

  const handleDecode = useCallback(async (text: string) => {
    // Return sessions must have a batch condition chosen before any scan is processed
    if (needsConditionChoice && sessionReturnCondition === null) return;

    const code = text.trim();
    if (!code) return;

    // Ignore QR codes that contain URLs — AWB numbers are never URLs
    if (/^https?:\/\//i.test(code)) return;

    const key = code.toLowerCase();

    // Silently drop repeated reads of the same barcode while it stays in frame
    const now = Date.now();
    if (lastDecodedRef.current.text === key && now - lastDecodedRef.current.at < SCAN_COOLDOWN_MS) return;
    lastDecodedRef.current = { text: key, at: now };

    if (scannedRef.current.has(key)) {
      vibrate(30); flash("error");
      recordResult({ id: `${Date.now()}-${code}`, awb: code, timestamp: new Date(), success: false, warning: true, error: "Already scanned this session" });
      toast.warning("Already scanned", { description: code });
      return;
    }
    // The same code read twice while the server is still answering the first
    if (lookingUpRef.current.has(key)) return;

    lookingUpRef.current.add(key);
    const t0 = performance.now();
    let matches: ScanMatch[];
    try {
      const scope = selection.scanAll ? {} : { companyId: selection.company!.id, platformId: selection.platform!.id };
      matches = (await track(findScan(code, scope))).matches;
      console.info(`[scan] ${code} → ${matches.length} match(es) in ${Math.round(performance.now() - t0)} ms`);
    } catch (e) {
      const msg = (e as Error).message;
      console.warn(`[scan] ${code} lookup failed after ${Math.round(performance.now() - t0)} ms:`, msg);
      errorBeep(); vibrate(30); flash("error");
      recordResult({ id: `${Date.now()}-${code}`, awb: code, timestamp: new Date(), success: false, error: `${msg} Scan again.` });
      toast.error("Could not check this scan", { description: msg });
      recheckServer();
      return;
    } finally {
      lookingUpRef.current.delete(key);
    }

    if (matches.length === 0) {
      errorBeep(); vibrate(30); flash("error");
      recordResult({
        id: `${Date.now()}-${code}`, awb: code, timestamp: new Date(), success: false,
        error: selection.scanAll ? "Not found in any platform" : "Not found in this platform",
      });
      toast.error("AWB not found", { description: `Scanned: ${code}` });
      return;
    }
    if (matches.length === 1) { applyMatch(code, matches[0]); return; }

    // Collision — the code matches orders on several platforms
    vibrate(80);
    setCollision({ code, matches });
  }, [track, applyMatch, flash, recordResult, selection, needsConditionChoice, sessionReturnCondition]);

  const [manualAwb, setManualAwb] = useState("");

  const handleManualSubmit = useCallback(() => {
    const val = manualAwb.trim();
    if (!val) return;
    setManualAwb("");
    handleDecode(val);
  }, [manualAwb, handleDecode]);

  // Chosen on the setup screen ("Scan With"); the header button switches it mid-session
  const [scanInput, setScanInput] = useState<ScanInput>(readScanInput);
  const cameraOn = scanInput === "camera";
  const toggleCamera = useCallback(() => {
    setScanInput(v => { const next: ScanInput = v === "camera" ? "scanner" : "camera"; writeScanInput(next); return next; });
  }, []);
  const { cameraError, hasTorch, torchOn, toggleTorch } = useScanner(videoRef, handleDecode, cameraOn);

  const { ok, fail, warn } = counts;
  const total = ok + fail + warn;

  const statusColor = STATUS_COLOR[selection.status] ?? { bg: "bg-white/10", text: "text-white/70", glow: "#ffffff" };

  // Scans need the office server; until it answers, say why instead of a false "not found"
  const serverProblem = server.status === "disconnected"
    ? "Server not connected"
    : server.status === "checking"
      ? "Connecting to the server…"
      : null;
  const notReadyReason = serverProblem
    ?? (needsConditionChoice && sessionReturnCondition === null ? "Choose Good or Damaged first" : null);
  const scanning = !notReadyReason;
  const notReadyRef = useRef<string | null>(notReadyReason);
  notReadyRef.current = notReadyReason;
  // Scans received from a hardware scanner this session — lets staff see it is working
  const [deviceScans, setDeviceScans] = useState(0);
  const handleDeviceScan = useCallback((code: string) => {
    setDeviceScans(n => n + 1);
    if (notReadyRef.current) {
      errorBeep(); vibrate(30);
      toast.warning("Not ready to scan yet", { description: notReadyRef.current });
      return;
    }
    handleDecode(code);
  }, [handleDecode]);
  useHardwareScanner(handleDeviceScan);

  const handleDone = useCallback(async () => {
    setExiting(true);
    // A scan still being checked, or a return still being recorded, queues its save when it finishes
    while (inFlightRef.current.size) await Promise.allSettled([...inFlightRef.current]);
    if (!queueRef.current.length && !savingRef.current) { onExit(); return; }
    await saveQueued();
    // A batch that failed waits for its retry: try once more now
    if (queueRef.current.length) await saveQueued();
    if (queueRef.current.length) {
      // Leaving now would drop scans that aren't saved yet
      setExiting(false);
      toast.error("Some scans aren't saved yet", { description: "Keep this screen open — saving retries automatically." });
      return;
    }
    onExit();
  }, [onExit, saveQueued]);

  return (
    <div className="flex h-dvh flex-col bg-[#080a0f]" onPointerDown={unlockAudio}>
      {/* Safe-area top */}
      <div style={{ height: "env(safe-area-inset-top)" }} />

      {/* ── Header ── */}
      <header className="flex items-center gap-2 px-3 py-2">
        <button
          onClick={onExit}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl bg-white/5 text-white/50 hover:bg-white/10 hover:text-white active:scale-95 transition-all"
        >
          <ArrowLeft className="h-4.5 w-4.5" />
        </button>

        <div className="flex-1 min-w-0">
          <p className="truncate text-[10px] font-medium text-white/30 tracking-wide uppercase">
            {selection.scanAll
              ? "All Platforms"
              : `${selection.company?.name} · ${selection.platform?.name}`}
          </p>
          <div className="flex items-center gap-1.5 mt-0.5">
            <span
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold capitalize tracking-wide ${statusColor.bg} ${statusColor.text}`}
            >
              <span
                className="h-1.5 w-1.5 rounded-full animate-pulse"
                style={{ backgroundColor: statusColor.glow, boxShadow: `0 0 4px ${statusColor.glow}` }}
              />
              {selection.status}
            </span>
            {/* Loud on purpose — this is the only way to tell whether a fix has
                actually reached this device, so it must not be easy to miss. */}
            <span className="inline-flex items-center gap-1 rounded-full bg-fuchsia-500/20 px-2.5 py-0.5 text-[11px] font-bold tracking-wide text-fuchsia-300">
              build {__BUILD_SHA__}
            </span>
            {needsConditionChoice && sessionReturnCondition && (
              <button
                onClick={() => setSessionReturnCondition(null)}
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold capitalize tracking-wide active:scale-95 transition-all ${
                  sessionReturnCondition === 'good' ? 'bg-emerald-500/15 text-emerald-400' : 'bg-rose-500/15 text-rose-400'
                }`}
              >
                {sessionReturnCondition === 'good' ? <ThumbsUp className="h-3 w-3" /> : <PackageX className="h-3 w-3" />}
                {sessionReturnCondition}
              </button>
            )}
            {(uploading || pendingCount > 0) && (
              <span className="flex items-center gap-1 text-[10px] text-sky-400">
                <CloudUpload className="h-3 w-3 animate-pulse" />
                {uploading ? 'saving' : 'waiting'}{pendingCount > 0 ? ` ${pendingCount}` : ''}
              </span>
            )}
            {server.status === "disconnected" && (
              <span className="flex items-center gap-1 text-[10px] font-semibold text-rose-400">
                <WifiOff className="h-3 w-3" /> offline
              </span>
            )}
          </div>
        </div>

        {/* Counts */}
        <div className="flex items-center gap-1">
          {ok > 0 && (
            <StatBadge value={ok} color="emerald" />
          )}
          {fail > 0 && (
            <StatBadge value={fail} color="rose" />
          )}
          {warn > 0 && (
            <StatBadge value={warn} color="amber" />
          )}
        </div>

        <button
          onClick={toggleCamera}
          aria-label={cameraOn ? "Switch to barcode scanner" : "Switch to camera"}
          title={cameraOn ? "Using camera — tap to use a barcode scanner" : "Using barcode scanner — tap to use the camera"}
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl transition-all active:scale-95 ${
            cameraOn
              ? "bg-white/5 text-white/40 hover:bg-white/10 hover:text-white"
              : "bg-sky-500/20 text-sky-300 ring-1 ring-sky-400/40"
          }`}
        >
          {cameraOn ? <Camera className="h-4 w-4" /> : <CameraOff className="h-4 w-4" />}
        </button>

        {cameraOn && hasTorch && (
          <button
            onClick={toggleTorch}
            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl transition-all active:scale-95 ${
              torchOn
                ? "bg-amber-400/20 text-amber-300 ring-1 ring-amber-400/40"
                : "bg-white/5 text-white/40 hover:bg-white/10 hover:text-white"
            }`}
          >
            {torchOn
              ? <Flashlight className="h-4 w-4" />
              : <FlashlightOff className="h-4 w-4" />}
          </button>
        )}

        <button
          onClick={() => setShowLogs(true)}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl bg-white/5 text-white/40 hover:bg-white/10 hover:text-white active:scale-95 transition-all"
        >
          <Bug className="h-4 w-4" />
        </button>
      </header>

      {/* ── Camera viewport ── */}
      <div
        className="relative w-full shrink-0 overflow-hidden"
        style={{ height: "clamp(230px, 58vw, 340px)", background: "#000" }}
      >
        <video ref={videoRef} className={`h-full w-full object-cover ${cameraOn ? "" : "invisible"}`} playsInline muted autoPlay />

        {!cameraOn && (
          <ScannerDevicePanel
            onScan={handleDeviceScan}
            deviceScans={deviceScans}
            notReadyReason={notReadyReason}
            glowColor={statusColor.glow}
            onUseCamera={toggleCamera}
          />
        )}

        {/* Flash overlay */}
        <div
          className="pointer-events-none absolute inset-0 transition-opacity duration-300"
          style={{
            opacity: flashType ? 1 : 0,
            backgroundColor: flashType === "success" ? "rgba(16,185,129,0.28)" : "rgba(239,68,68,0.28)",
          }}
        />

        {/* Dark vignette */}
        <div className="pointer-events-none absolute inset-0" style={{ background: "radial-gradient(ellipse at center, transparent 38%, rgba(0,0,0,0.72) 100%)" }} />

        {/* Scan frame */}
        {cameraOn && <ScanFrame active={scanning} glowColor={statusColor.glow} flashType={flashType} />}

        {/* Status overlay */}
        {(serverProblem || (cameraOn && cameraError)) && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/60 backdrop-blur-sm">
            <div className="flex flex-col items-center gap-3 rounded-3xl bg-black/80 px-6 py-5 ring-1 ring-white/10">
              {server.status === "checking" ? (
                <>
                  <Loader2 className="h-7 w-7 animate-spin text-white/60" />
                  <p className="text-[13px] font-semibold text-white/70">Connecting to the server…</p>
                </>
              ) : server.status === "disconnected" ? (
                <>
                  <WifiOff className="h-7 w-7 text-rose-400" />
                  <p className="text-[13px] font-semibold text-white/80">Server not connected</p>
                  <p className="text-[11px] text-white/50 text-center max-w-[230px]">
                    The office server isn't answering. Check the internet; scanning starts again by itself when it's back.
                  </p>
                  <button
                    onClick={recheckServer}
                    className="mt-1 rounded-xl bg-white/10 px-4 py-1.5 text-[12px] font-semibold text-white hover:bg-white/20 transition-colors"
                  >
                    Try now
                  </button>
                </>
              ) : (
                <>
                  <AlertTriangle className="h-7 w-7 text-rose-400" />
                  <p className="text-[13px] font-semibold text-white/80">Camera Error</p>
                  <p className="text-[11px] text-white/50 text-center max-w-[200px]">{cameraError}</p>
                  <p className="text-[10px] text-white/35 text-center">Allow camera permission and reload the page</p>
                </>
              )}
            </div>
          </div>
        )}

        {scanning && cameraOn && (
          <p className="absolute inset-x-0 bottom-2 text-center text-[10px] font-medium tracking-widest text-white/30 uppercase">
            Align barcode in frame
          </p>
        )}
      </div>

      {/* ── Last scan result ── */}
      <LastScanBanner result={lastScan} status={selection.status} />

      {/* ── Scan log ── */}
      <div className="flex min-h-0 flex-1 flex-col bg-[#0d1117]">
        {/* Log header */}
        <div className="flex items-center justify-between border-b border-white/5 px-4 py-2">
          <span className="text-[10px] font-bold tracking-widest text-white/25 uppercase">Scan Log</span>
          <div className="flex items-center gap-3 text-[10px] text-white/30">
            <span className="flex items-center gap-1">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />{ok} ok
            </span>
            <span className="flex items-center gap-1">
              <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />{fail} err
            </span>
            <span className="flex items-center gap-1">
              <Hash className="h-3 w-3" />{total}
            </span>
          </div>
        </div>

        <ScanLogList results={results} scanning={scanning} />

        {/* Manual AWB input + Done bar */}
        <div className="border-t border-white/5 px-4 pt-3 pb-[max(env(safe-area-inset-bottom),16px)] space-y-2">
          {/* Manual entry row */}
          <div className="flex gap-2">
            <input
              type="text"
              inputMode="numeric"
              placeholder="Enter AWB number manually…"
              value={manualAwb}
              onChange={(e) => setManualAwb(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && handleManualSubmit()}
              disabled={!scanning}
              className="flex-1 h-11 rounded-xl bg-white/6 border border-white/10 px-3 text-[13px] text-white placeholder:text-white/25 focus:outline-none focus:border-white/25 focus:bg-white/8 disabled:opacity-30 transition-all"
            />
            <button
              onClick={handleManualSubmit}
              disabled={!scanning || !manualAwb.trim()}
              className="h-11 w-11 shrink-0 flex items-center justify-center rounded-xl bg-white/8 text-white/50 hover:bg-white/14 hover:text-white active:scale-95 disabled:opacity-25 transition-all"
            >
              <Send className="h-4 w-4" />
            </button>
          </div>

          <button
            onClick={handleDone}
            disabled={exiting}
            className="w-full h-[48px] rounded-2xl bg-white/8 text-[15px] font-bold text-white/80 hover:bg-white/12 active:scale-[0.98] transition-all"
          >
            {exiting ? 'Saving…' : ok > 0 ? `Done · ${ok} updated` : "Done"}
          </button>
        </div>
      </div>

      {/* ── Pickup conflict notification ── */}
      {pickupConflict && (
        <div className="absolute inset-x-0 bottom-0 z-40 px-4 pt-3 pb-[max(env(safe-area-inset-bottom),16px)] bg-[#0d1117] border-t border-rose-500/30">
          <div className="flex items-start gap-3">
            <div className="h-9 w-9 shrink-0 flex items-center justify-center rounded-xl bg-rose-500/15">
              <Lock className="h-4 w-4 text-rose-400" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-[13px] font-bold text-rose-300">Manifest is Locked</p>
              <p className="text-[11px] text-white/40 mt-0.5 leading-snug">
                AWB {pickupConflict.awb} ({pickupConflict.company} · {pickupConflict.platform}) belongs to a locked manifest.
                No status change is allowed — status can only be changed by an <span className="text-white/60 font-semibold">Excel upload</span> in the report panel.
              </p>
            </div>
            <button
              onClick={() => setPickupConflict(null)}
              className="shrink-0 text-[11px] font-semibold text-white/30 hover:text-white/60 px-2 py-1 rounded-lg transition-colors"
            >
              Got it
            </button>
          </div>
        </div>
      )}

      {/* ── Return lock conflict notification ── */}
      {returnLockConflict && (
        <div className="absolute inset-x-0 bottom-0 z-40 px-4 pt-3 pb-[max(env(safe-area-inset-bottom),16px)] bg-[#0d1117] border-t border-rose-500/30">
          <div className="flex items-start gap-3">
            <div className="h-9 w-9 shrink-0 flex items-center justify-center rounded-xl bg-rose-500/15">
              <Lock className="h-4 w-4 text-rose-400" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-[13px] font-bold text-rose-300">Return Locked</p>
              <p className="text-[11px] text-white/40 mt-0.5 leading-snug">
                AWB {returnLockConflict.awb} was already scanned and marked <span className="text-white/60 font-semibold">{returnLockConflict.condition}</span>.
                No further status changes are allowed.
              </p>
            </div>
            <button
              onClick={() => setReturnLockConflict(null)}
              className="shrink-0 text-[11px] font-semibold text-white/30 hover:text-white/60 px-2 py-1 rounded-lg transition-colors"
            >
              Got it
            </button>
          </div>
        </div>
      )}

      {/* ── One-time batch condition gate — asked once per return session, not per scan ── */}
      {needsConditionChoice && sessionReturnCondition === null && (
        <div className="absolute inset-0 z-50 flex items-end bg-black/70 backdrop-blur-sm">
          <div className="w-full rounded-t-3xl border-t border-white/10 bg-[#0d1117] px-5 pt-5 pb-[max(env(safe-area-inset-bottom),24px)]">
            <div className="mb-1 text-center">
              <span className="inline-block rounded-full bg-orange-500/15 px-3 py-0.5 text-[10px] font-bold uppercase tracking-widest text-orange-400">Before You Start</span>
            </div>
            <p className="mb-5 text-center text-[12px] text-white/40">
              What condition are the returns in this batch? Every scan will be recorded with this
              choice until you change it.
            </p>

            <div className="grid grid-cols-2 gap-3">
              <button
                onClick={() => setSessionReturnCondition('good')}
                className="flex flex-col items-center justify-center gap-2 h-24 rounded-2xl bg-emerald-500/15 border border-emerald-500/25 text-emerald-400 active:scale-95 transition-all"
              >
                <ThumbsUp className="h-7 w-7" />
                <span className="text-[15px] font-bold">Good</span>
              </button>
              <button
                onClick={() => setSessionReturnCondition('damaged')}
                className="flex flex-col items-center justify-center gap-2 h-24 rounded-2xl bg-rose-500/15 border border-rose-500/25 text-rose-400 active:scale-95 transition-all"
              >
                <PackageX className="h-7 w-7" />
                <span className="text-[15px] font-bold">Damaged</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Collision resolver ── */}
      {collision && (
        <div className="absolute inset-0 z-50 flex items-end bg-black/70 backdrop-blur-sm">
          <div className="w-full rounded-t-3xl border-t border-white/10 bg-[#0d1117] px-5 pt-5 pb-[max(env(safe-area-inset-bottom),24px)]">
            <div className="mb-4 text-center">
              <p className="text-[10px] font-semibold uppercase tracking-widest text-white/30">Multiple Matches</p>
              <p className="mt-1 font-mono text-[18px] font-bold text-white">{collision.code}</p>
              <p className="mt-0.5 text-[12px] text-white/40">
                Found in {collision.matches.length} platforms — tap to update one
              </p>
            </div>

            <div className="mb-3 max-h-64 space-y-2 overflow-y-auto">
              {collision.matches.map((m) => {
                const curStatus = m.status || "—";
                return (
                  <button
                    key={`${m.companyId}_${m.platformId}_${m.id}`}
                    onClick={() => {
                      setCollision(null);
                      applyMatch(collision.code, m);
                    }}
                    className="w-full flex items-center gap-3 rounded-2xl border border-white/8 bg-white/5 px-4 py-3 text-left transition-all hover:bg-white/10 active:scale-[0.98]"
                  >
                    <div className="flex-1 min-w-0">
                      <p className="text-[14px] font-semibold text-white">
                        {m.companyName} <span className="text-white/40">›</span> {m.platformName}
                      </p>
                      <p className="mt-0.5 truncate text-[11px] text-white/40">{m.productName || m.orderId || "—"}</p>
                    </div>
                    <span className="shrink-0 rounded-lg bg-white/8 px-2 py-1 text-[10px] font-medium capitalize text-white/50">
                      {curStatus}
                    </span>
                  </button>
                );
              })}
            </div>

            <button
              onClick={() => setCollision(null)}
              className="w-full h-11 rounded-2xl bg-white/5 text-[14px] font-semibold text-white/40"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* ── Debug log viewer — lets a phone show exactly what happened, no devtools needed ── */}
      {showLogs && (
        <div className="absolute inset-0 z-50 flex flex-col bg-[#080a0f]">
          <div style={{ height: "env(safe-area-inset-top)" }} />
          <div className="flex items-center gap-2 border-b border-white/10 px-4 py-3">
            <Bug className="h-4 w-4 text-white/50" />
            <p className="flex-1 text-[13px] font-bold text-white/80">Debug Log ({logEntries.length})</p>
            <button
              onClick={() => {
                const text = logEntries.map(e => `[${new Date(e.at).toLocaleTimeString()}] ${e.level.toUpperCase()}: ${e.text}`).join("\n");
                navigator.clipboard?.writeText(text).then(
                  () => toast.success("Copied log to clipboard"),
                  () => toast.error("Copy failed"),
                );
              }}
              className="flex h-8 w-8 items-center justify-center rounded-xl bg-white/5 text-white/40 hover:bg-white/10 hover:text-white"
            >
              <Copy className="h-4 w-4" />
            </button>
            <button
              onClick={() => setShowLogs(false)}
              className="flex h-8 w-8 items-center justify-center rounded-xl bg-white/5 text-white/40 hover:bg-white/10 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="flex-1 overflow-y-auto px-3 py-2 space-y-1 font-mono">
            {logEntries.length === 0 ? (
              <p className="py-8 text-center text-[12px] text-white/25">No log entries yet.</p>
            ) : (
              logEntries.map((e, i) => (
                <p
                  key={i}
                  className={`whitespace-pre-wrap break-words text-[10.5px] leading-snug ${
                    e.level === "error" ? "text-rose-400" : e.level === "warn" ? "text-amber-400" : "text-white/60"
                  }`}
                >
                  <span className="text-white/25">{new Date(e.at).toLocaleTimeString()} </span>
                  {e.text}
                </p>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}


function StatBadge({ value, color }: { value: number; color: "emerald" | "rose" | "amber" }) {
  const cls = {
    emerald: "bg-emerald-500/15 text-emerald-400",
    rose:    "bg-rose-500/15 text-rose-400",
    amber:   "bg-amber-500/15 text-amber-400",
  }[color];
  return (
    <span className={`flex min-w-[28px] items-center justify-center rounded-xl px-2 py-1 text-[11px] font-bold tabular-nums ${cls}`}>
      {value}
    </span>
  );
}

function ScanFrame({ active, glowColor, flashType }: { active: boolean; glowColor: string; flashType: "success" | "error" | null }) {
  const frameColor = flashType === "success" ? "#10b981" : flashType === "error" ? "#ef4444" : glowColor;
  const W = "72%";
  const H = "80%";

  return (
    <div
      className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
      style={{ width: W, height: H }}
    >
      {/* Cutout shadow */}
      <div
        className="absolute inset-0 rounded-2xl"
        style={{ boxShadow: `0 0 0 9999px rgba(0,0,0,0.58)` }}
      />

      {/* Corner brackets */}
      {(["tl","tr","bl","br"] as const).map((pos) => (
        <CornerBracket key={pos} pos={pos} color={frameColor} />
      ))}

      {/* Animated laser */}
      {active && (
        <div
          className="absolute inset-x-2 h-[2px] rounded-full animate-scan"
          style={{
            background: `linear-gradient(90deg, transparent, ${frameColor}, transparent)`,
            boxShadow: `0 0 8px 2px ${frameColor}55`,
          }}
        />
      )}

      {/* Center crosshair */}
      {active && (
        <>
          <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-px h-px w-4 rounded-full" style={{ backgroundColor: `${frameColor}60` }} />
          <div className="absolute left-1/2 top-1/2 -translate-x-px -translate-y-1/2 w-px h-4 rounded-full" style={{ backgroundColor: `${frameColor}60` }} />
        </>
      )}
    </div>
  );
}

/**
 * Dedicated section for a wired/Bluetooth barcode scanner (TVS etc.). Its
 * capture box stays focused so every scan lands here — no need to tap the
 * manual AWB box — and inputMode="none" keeps the phone's on-screen keyboard
 * hidden while it is focused. Scans arriving while focus is elsewhere are
 * still caught by the window-level useHardwareScanner listener.
 */
function ScannerDevicePanel({ onScan, deviceScans, notReadyReason, glowColor, onUseCamera }: {
  onScan: (code: string) => void;
  deviceScans: number;
  notReadyReason: string | null;
  glowColor: string;
  onUseCamera: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  const bufferRef = useRef(new HardwareScanBuffer());
  const idleRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const submit = useCallback(() => {
    if (idleRef.current) { clearTimeout(idleRef.current); idleRef.current = null; }
    bufferRef.current.reset();
    const el = inputRef.current;
    const code = el?.value.trim() ?? "";
    if (el) el.value = "";
    if (code.length >= 3) onScan(code);
  }, [onScan]);

  // Grab focus on open, and take it back whenever nothing else holds it
  // (e.g. after tapping a button) — but never steal it from the manual AWB box
  const refocus = useCallback(() => {
    setTimeout(() => {
      const active = document.activeElement;
      if (!active || active === document.body) inputRef.current?.focus({ preventScroll: true });
    }, 0);
  }, []);
  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
    const onPointerUp = () => refocus();
    window.addEventListener("pointerup", onPointerUp);
    return () => {
      window.removeEventListener("pointerup", onPointerUp);
      if (idleRef.current) clearTimeout(idleRef.current);
    };
  }, [refocus]);

  const working = deviceScans > 0;
  const state = notReadyReason
    ? { dot: "bg-amber-400", text: "text-amber-300", label: notReadyReason }
    : focused
      ? { dot: "bg-emerald-400 animate-pulse", text: "text-emerald-300", label: "Ready — scan a barcode" }
      : { dot: "bg-white/30", text: "text-white/60", label: "Tap here to activate the scanner" };

  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[#0b0e14] px-5 text-center">
      <div className="flex items-center gap-2">
        <ScanBarcode className="h-6 w-6" style={{ color: glowColor }} />
        <p className="text-[15px] font-bold text-white/85">Barcode Scanner</p>
      </div>

      <label
        className={`relative flex w-full max-w-[320px] cursor-text items-center gap-3 rounded-2xl border px-4 py-3.5 text-left transition-all ${
          focused && !notReadyReason ? "border-emerald-400/50 bg-emerald-500/10" : "border-white/10 bg-white/5"
        }`}
      >
        <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${state.dot}`} />
        <span className={`text-[13px] font-semibold ${state.text}`}>{state.label}</span>
        <input
          ref={inputRef}
          aria-label="Barcode scanner input"
          inputMode="none"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          className="absolute inset-0 h-full w-full cursor-text opacity-0"
          onFocus={() => setFocused(true)}
          onBlur={() => { setFocused(false); refocus(); }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === "Tab") {
              e.preventDefault();
              submit();
              return;
            }
            if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return;
            // Scanners set to "no suffix" never send Enter — submit once a fast burst goes quiet
            bufferRef.current.push(e.key, performance.now());
            if (idleRef.current) clearTimeout(idleRef.current);
            idleRef.current = setTimeout(() => {
              if (bufferRef.current.isScan()) submit();
              else bufferRef.current.reset();
            }, SCAN_TIMING.idleMs);
          }}
        />
      </label>

      <p className="text-[11px] text-white/40">
        {working
          ? <span className="font-semibold text-emerald-400">✓ Scanner working · {deviceScans} scan{deviceScans === 1 ? "" : "s"} received</span>
          : "Connect the scanner by USB cable or Bluetooth, then scan."}
      </p>

      <button
        onClick={onUseCamera}
        className="flex items-center gap-1.5 rounded-xl bg-white/5 px-3 py-1.5 text-[11px] font-semibold text-white/50 hover:bg-white/10 hover:text-white active:scale-95 transition-all"
      >
        <Camera className="h-3.5 w-3.5" /> Use camera instead
      </button>
    </div>
  );
}

function CornerBracket({ pos, color }: { pos: "tl" | "tr" | "bl" | "br"; color: string }) {
  const base = "absolute h-7 w-7";
  const style: React.CSSProperties = {
    boxShadow: `0 0 8px 1px ${color}55`,
  };
  const cls = {
    tl: "top-0 left-0 rounded-tl-2xl border-t border-l",
    tr: "top-0 right-0 rounded-tr-2xl border-t border-r",
    bl: "bottom-0 left-0 rounded-bl-2xl border-b border-l",
    br: "bottom-0 right-0 rounded-br-2xl border-b border-r",
  }[pos];
  return (
    <div
      className={`${base} ${cls}`}
      style={{ borderColor: color, borderWidth: "2.5px", ...style }}
    />
  );
}

function LastScanBanner({ result, status }: { result: ScanResult | null; status: string }) {
  if (!result) {
    return (
      <div className="flex items-center gap-3 border-b border-white/5 bg-[#0d1117] px-4 py-3">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-white/5">
          <Zap className="h-4 w-4 text-white/20" />
        </div>
        <p className="text-[12px] text-white/25 font-medium">Waiting for first scan…</p>
      </div>
    );
  }

  if (result.success) {
    return (
      <div className="flex items-center gap-3 border-b border-emerald-500/15 bg-emerald-500/5 px-4 py-3">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15">
          <CheckCircle2 className="h-4 w-4 text-emerald-400" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] font-bold text-emerald-300 tabular-nums">{result.awb}</p>
          <p className="text-[10px] text-emerald-400/60 mt-0.5">
            {result.orderInfo?.productName || result.orderInfo?.orderId
              ? (result.orderInfo.productName || `#${result.orderInfo.orderId}`)
              : `→ ${status}`}
          </p>
        </div>
        <span className="text-[10px] tabular-nums text-emerald-400/40">
          {result.timestamp.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
        </span>
      </div>
    );
  }

  const isWarn = !!result.warning;
  return (
    <div className={`flex items-center gap-3 border-b px-4 py-3 ${isWarn ? "border-amber-500/15 bg-amber-500/5" : "border-rose-500/15 bg-rose-500/5"}`}>
      <div className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${isWarn ? "bg-amber-500/15" : "bg-rose-500/15"}`}>
        {isWarn
          ? <AlertTriangle className="h-4 w-4 text-amber-400" />
          : <XCircle className="h-4 w-4 text-rose-400" />}
      </div>
      <div className="min-w-0 flex-1">
        <p className={`truncate text-[13px] font-bold tabular-nums ${isWarn ? "text-amber-300" : "text-rose-300"}`}>{result.awb}</p>
        <p className={`text-[10px] mt-0.5 ${isWarn ? "text-amber-400/60" : "text-rose-400/60"}`}>{result.error}</p>
      </div>
    </div>
  );
}

function ScanLogList({ results, scanning }: { results: ScanResult[]; scanning: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 600 });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => setView({ top: el.scrollTop, height: el.clientHeight });
    update();
    el.addEventListener("scroll", update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => { el.removeEventListener("scroll", update); ro.disconnect(); };
  }, []);

  // New scans go on top. If the user has scrolled down to read older entries,
  // shift the scroll by the rows added so what they are reading stays put.
  const countRef = useRef(results.length);
  useLayoutEffect(() => {
    const added = results.length - countRef.current;
    countRef.current = results.length;
    const el = ref.current;
    if (el && added > 0 && el.scrollTop > 0) el.scrollTop += added * LOG_ROW_PITCH;
  }, [results.length]);

  const { start, end } = visibleRange(view.top, view.height, LOG_ROW_PITCH, results.length, 6);

  return (
    <div ref={ref} className="flex-1 overflow-y-auto px-3 py-2">
      {results.length === 0 ? (
        <EmptyLog scanning={scanning} />
      ) : (
        <div className="relative" style={{ height: results.length * LOG_ROW_PITCH - LOG_ROW_GAP }}>
          {results.slice(start, end).map((r, i) => (
            <div key={r.id} className="absolute inset-x-0" style={{ top: (start + i) * LOG_ROW_PITCH, height: LOG_ROW_HEIGHT }}>
              <LogRow r={r} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function EmptyLog({ scanning }: { scanning: boolean }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 py-8">
      <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-white/4">
        <Zap className="h-6 w-6 text-white/15" />
      </div>
      <p className="text-[12px] font-semibold text-white/20">
        {scanning ? "Ready to scan" : "Scanner not ready"}
      </p>
      <p className="text-[11px] text-white/12">Results appear instantly</p>
    </div>
  );
}

// Memoized: adding a scan re-renders only the new row, not the whole log
const LogRow = memo(function LogRow({ r }: { r: ScanResult }) {
  const time = r.timestamp.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

  if (r.success) {
    return (
      <div className="flex h-full items-center gap-2.5 rounded-xl border border-emerald-500/12 bg-emerald-500/4 px-3">
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[12px] font-semibold tabular-nums text-white/80">{r.awb}</p>
          {(r.orderInfo?.productName || r.orderInfo?.orderId) && (
            <p className="truncate text-[10px] text-white/30">
              {r.orderInfo.productName || `#${r.orderInfo.orderId}`}
            </p>
          )}
        </div>
        <span className="shrink-0 text-[9px] tabular-nums text-white/20">{time}</span>
      </div>
    );
  }

  const isWarn = !!r.warning;
  return (
    <div className={`flex h-full items-center gap-2.5 rounded-xl border px-3 ${isWarn ? "border-amber-500/12 bg-amber-500/4" : "border-rose-500/12 bg-rose-500/4"}`}>
      {isWarn
        ? <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
        : <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />}
      <div className="min-w-0 flex-1">
        <p className="truncate text-[12px] font-semibold tabular-nums text-white/60">{r.awb}</p>
        <p className="truncate text-[10px] text-white/25">{r.error}</p>
      </div>
      <span className="shrink-0 text-[9px] tabular-nums text-white/20">{time}</span>
    </div>
  );
});
