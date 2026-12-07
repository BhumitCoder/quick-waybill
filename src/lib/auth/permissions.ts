// Shared with excel-report-manager (src/lib/auth/permissions.ts) — keep both copies identical.
/**
 * Who may open what. Pure, so the panel, the scanner and the tests agree.
 *
 * Roles: an OWNER can do everything, including managing users. A MANAGER and a
 * STAFF member open only the pages ticked for them (a manager starts with every
 * page ticked, staff with none). "AWB scanner app" is a tick like any page.
 *
 * Login: by email, or by a user ID. A user ID is turned into an internal email
 * address for Firebase — the same on the live and the test site, because both
 * sites share one list of logins (client, 2026-12-02).
 */

export type Role = 'owner' | 'manager' | 'staff';

export interface AppUser {
  uid: string;
  name: string;
  /** What the person types to sign in: their email, or their user ID. */
  loginId: string;
  loginType: 'email' | 'userId';
  /** The address Firebase knows them by (the email, or the internal one for a user ID). */
  authEmail: string;
  role: Role;
  /** Page keys they may open (ignored for an owner). */
  pages: string[];
  /** Switched off users can't use the app or the database. */
  active: boolean;
  createdAt: string;
  createdBy: string;
  updatedAt?: string;
}

export interface PageDef {
  key: string;
  label: string;
  group: 'Main' | 'Stock' | 'Other';
  /** Path prefixes that belong to this page. */
  paths: string[];
}

export const PAGES: PageDef[] = [
  { key: 'dashboard', label: 'Dashboard', group: 'Main', paths: ['/dashboard'] },
  { key: 'profit', label: 'Profit & Loss', group: 'Main', paths: ['/profit'] },
  { key: 'analytics', label: 'Sales Analytics', group: 'Main', paths: ['/analytics'] },
  { key: 'expenses', label: 'Expenses', group: 'Main', paths: ['/expenses'] },
  { key: 'companies', label: 'Companies & platforms', group: 'Main', paths: ['/companies', '/company/', '/platform/'] },
  { key: 'orders', label: 'Orders', group: 'Main', paths: ['/orders'] },
  { key: 'claims', label: 'Claims', group: 'Main', paths: ['/claims'] },
  { key: 'returns', label: 'Returns', group: 'Main', paths: ['/returns'] },
  { key: 'upload', label: 'Upload Data', group: 'Main', paths: ['/upload'] },
  { key: 'sku', label: 'SKU', group: 'Main', paths: ['/sku'] },
  { key: 'sku-map', label: 'SKU Map', group: 'Main', paths: ['/sku-map'] },
  { key: 'manifests', label: 'Manifests', group: 'Main', paths: ['/manifests'] },
  { key: 'courier-templates', label: 'Courier Templates', group: 'Main', paths: ['/courier-templates'] },
  { key: 'downloads', label: 'Downloads', group: 'Main', paths: ['/downloads'] },
  { key: 'inventory', label: 'Products & Stock', group: 'Stock', paths: ['/inventory'] },
  { key: 'purchases', label: 'Purchases', group: 'Stock', paths: ['/purchases', '/stock-returns'] },
  { key: 'vendors', label: 'Vendors', group: 'Stock', paths: ['/vendors'] },
  { key: 'sales-invoices', label: 'Sales invoices', group: 'Stock', paths: ['/sales-invoices'] },
  { key: 'clients', label: 'Clients', group: 'Stock', paths: ['/clients'] },
  { key: 'stock', label: 'Stock movements', group: 'Stock', paths: ['/stock'] },
  { key: 'employee-return', label: 'Employee return entry', group: 'Other', paths: ['/employee-return'] },
  { key: 'scanner', label: 'AWB scanner app', group: 'Other', paths: [] },
];

export const PAGE_KEYS = PAGES.map(p => p.key);

/** The users page: owners only. */
export const USERS_PATH = '/users';
/** Open to every signed-in user (change own password). */
export const ACCOUNT_PATH = '/account';

export const ROLE_LABELS: Record<Role, string> = { owner: 'Owner', manager: 'Manager', staff: 'Staff' };
export const ROLE_HINTS: Record<Role, string> = {
  owner: 'Everything, including creating and switching off users',
  manager: 'The pages ticked for them (all ticked to start with); cannot manage users',
  staff: 'Only the pages ticked for them',
};

/** The ticks a role starts with when chosen in the form. */
export function defaultPages(role: Role): string[] {
  if (role === 'staff') return [];
  return [...PAGE_KEYS];
}

export function canUse(user: Pick<AppUser, 'role' | 'pages' | 'active'> | null | undefined, pageKey: string): boolean {
  if (!user || !user.active) return false;
  if (user.role === 'owner') return true;
  return (user.pages || []).includes(pageKey);
}

/** The page a path belongs to, or null for the users/account pages and unknown paths. */
export function pageForPath(pathname: string): PageDef | null {
  // Longest prefix wins, and '/stock' must not swallow '/stock-returns'
  let best: PageDef | null = null;
  let bestLen = -1;
  for (const p of PAGES) {
    for (const prefix of p.paths) {
      const matches = prefix.endsWith('/')
        ? pathname.startsWith(prefix)
        : pathname === prefix || pathname.startsWith(prefix + '/');
      if (matches && prefix.length > bestLen) { best = p; bestLen = prefix.length; }
    }
  }
  return best;
}

export function canOpenPath(user: Pick<AppUser, 'role' | 'pages' | 'active'> | null | undefined, pathname: string): boolean {
  if (!user || !user.active) return false;
  if (pathname === ACCOUNT_PATH) return true;
  if (pathname === USERS_PATH) return user.role === 'owner';
  const page = pageForPath(pathname);
  if (!page) return user.role === 'owner';
  return canUse(user, page.key);
}

/** Where to send a user after login: the first page they may open. */
export function homePath(user: Pick<AppUser, 'role' | 'pages' | 'active'> | null | undefined): string {
  if (!user || !user.active) return ACCOUNT_PATH;
  for (const p of PAGES) if (p.paths.length && canUse(user, p.key)) return p.paths[0].replace(/\/$/, '') || ACCOUNT_PATH;
  return ACCOUNT_PATH;
}

// ── Login IDs ────────────────────────────────────────────────────────────────

/** The internal email domain for user-ID logins — one for both sites, which share their logins. */
export const USER_ID_DOMAIN = 'users.zaiko-panel.app';
/** Kept for callers that pass the site; both sites use the same domain. */
export const userIdDomain = (_isTestEnv?: boolean) => USER_ID_DOMAIN;

const USER_ID_RE = /^[a-z0-9][a-z0-9._-]{2,29}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export type LoginIdCheck =
  | { ok: true; loginId: string; loginType: 'email' | 'userId'; authEmail: string }
  | { ok: false; error: string };

/** What the person typed → how Firebase knows them. */
export function resolveLoginId(raw: string, _isTestEnv?: boolean): LoginIdCheck {
  const v = String(raw || '').trim().toLowerCase();
  if (!v) return { ok: false, error: 'Enter an email or a user ID.' };
  if (v.includes('@')) {
    if (!EMAIL_RE.test(v)) return { ok: false, error: 'That email address does not look right.' };
    if (v.endsWith('@' + USER_ID_DOMAIN) || v.endsWith('@test-users.zaiko-panel.app')) return { ok: false, error: 'Use the user ID itself, without the @ part.' };
    return { ok: true, loginId: v, loginType: 'email', authEmail: v };
  }
  if (!USER_ID_RE.test(v)) {
    return { ok: false, error: 'A user ID is 3–30 characters: letters, numbers, dot, dash or underscore, starting with a letter or number.' };
  }
  return { ok: true, loginId: v, loginType: 'userId', authEmail: `${v}@${USER_ID_DOMAIN}` };
}

// ── Passwords ────────────────────────────────────────────────────────────────

/** null when the password is strong enough, else what is missing. */
export function passwordProblem(password: string): string | null {
  const p = String(password || '');
  if (p.length < 8) return 'Use at least 8 characters.';
  if (!/[A-Za-z]/.test(p)) return 'Add at least one letter.';
  if (!/[0-9]/.test(p)) return 'Add at least one number.';
  if (/^\s|\s$/.test(p)) return 'Do not start or end with a space.';
  return null;
}
