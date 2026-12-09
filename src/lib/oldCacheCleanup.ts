/**
 * Before 2026-12-09 the scanner kept a copy of every order on the phone
 * (IndexedDB "zaiko-orders-v1-<database>" and "awb-scanner-v1"), often
 * hundreds of MB. Scans now go to the office server, so those copies are
 * deleted once to give the phone its space back.
 */
const OLD_NAMES = [
  "awb-scanner-v1",
  "zaiko-orders-v1-zaiko-reports",
  "zaiko-orders-v1-zaiko-reports-test",
];
const isOld = (name: string) => name === "awb-scanner-v1" || name.startsWith("zaiko-orders-v1-");

export async function clearOldOrderCopies(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  try {
    let names = OLD_NAMES;
    if (typeof indexedDB.databases === "function") {
      const all = await indexedDB.databases();
      names = all.map((d) => d.name || "").filter(isOld);
    }
    for (const name of names) {
      await new Promise<void>((resolve) => {
        const req = indexedDB.deleteDatabase(name);
        req.onsuccess = req.onerror = req.onblocked = () => resolve();
      });
    }
    if (names.length) console.info(`[cleanup] removed old order copies: ${names.join(", ")}`);
  } catch {
    /* best effort */
  }
}
