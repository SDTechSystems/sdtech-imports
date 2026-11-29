import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import type { StoreSettings } from '@/lib/db';
import { checkInWithPanel, checkinBody, dismissNotices, getRenewalDismissedAt, getSeenReleases, panelConfig, pendingNotices, whatsappLink, type PanelState } from '@/lib/panel';

const settings = { storeName: 'Café Norte', deviceId: 'dev-1', lastBackupAt: new Date('2026-11-27T10:00:00Z'), lastCloudBackupAt: null } as unknown as StoreSettings;
const state = (extra: Partial<PanelState> = {}): PanelState => ({
  license: { plan: '1 año', updatesUntil: '2027-01-01', state: 'active', daysLeft: 34, noticeDays: 30 },
  releases: [
    { id: 'r1', version: '', title: 'Uno', body: '', publishedAt: '2026-10-01T00:00:00Z' },
    { id: 'r2', version: '', title: 'Dos', body: '', publishedAt: '2026-11-01T00:00:00Z' },
  ],
  contact: { name: 'SD Tech Systems', phone: '+57 305 814 7293', website: '' },
  fetchedAt: '',
  ...extra,
});

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllEnvs());

describe('panel connection', () => {
  it('is off unless both build variables are set', () => {
    expect(panelConfig({})).toBeNull();
    expect(panelConfig({ VITE_PANEL_URL: 'https://x', VITE_PANEL_KEY: 'k' })).toEqual({ url: 'https://x', key: 'k' });
  });

  it('sends only device, version, store name and backup dates', () => {
    expect(Object.keys(checkinBody(settings, '2026.11.28.1')).sort()).toEqual(['deviceId', 'lastBackupAt', 'lastCloudBackupAt', 'storeName', 'version']);
    expect(checkinBody(settings, '1').lastBackupAt).toBe('2026-11-27T10:00:00.000Z');
    expect(checkinBody(settings, '1', '2026-11-28T20:00:00Z').lastCloudBackupAt).toBe('2026-11-28T20:00:00.000Z');
  });

  it('checks in at most once an hour and keeps the last answer offline', async () => {
    vi.stubEnv('VITE_PANEL_URL', 'https://clientes.example/api/apps/checkin');
    vi.stubEnv('VITE_PANEL_KEY', 'app_x');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(state())));
    const first = await checkInWithPanel(settings, fetchMock as unknown as typeof fetch, 10_000_000_000);
    expect(first?.releases).toHaveLength(2);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer app_x');
    await checkInWithPanel(settings, fetchMock as unknown as typeof fetch, 10_000_000_000 + 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Tras subir una copia se reporta antes de la hora, pero no más de una vez cada 10 minutos.
    await checkInWithPanel(settings, fetchMock as unknown as typeof fetch, 10_000_000_000 + 5 * 60_000, true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await checkInWithPanel(settings, fetchMock as unknown as typeof fetch, 10_000_000_000 + 11 * 60_000, true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const offline = vi.fn(async () => { throw new Error('offline'); });
    expect((await checkInWithPanel(settings, offline as unknown as typeof fetch, 10_000_000_000 + 4_000_000))?.releases).toHaveLength(2);
  });
});

describe('notices', () => {
  it('shows unseen releases, newest first, once', () => {
    const n = pendingNotices(state(), [], 0, Date.parse('2026-11-28'));
    expect(n.releases.map((r) => r.id)).toEqual(['r2', 'r1']);
    expect(n.renewal).toBeNull();
    dismissNotices(n);
    expect(pendingNotices(state(), getSeenReleases(), 0).releases).toEqual([]);
  });

  it('reminds to renew and waits a week after it is closed', () => {
    const now = Date.parse('2026-11-28T12:00:00Z');
    const s = state({ license: { plan: '', updatesUntil: '2026-12-10', state: 'expiring', daysLeft: 12, noticeDays: 30 } });
    const n = pendingNotices(s, ['r1', 'r2'], 0, now);
    expect(n.renewal?.daysLeft).toBe(12);
    dismissNotices(n, now);
    expect(pendingNotices(s, ['r1', 'r2'], getRenewalDismissedAt(), now + 86_400_000).renewal).toBeNull();
    expect(pendingNotices(s, ['r1', 'r2'], getRenewalDismissedAt(), now + 8 * 86_400_000).renewal).not.toBeNull();
  });

  it('builds a WhatsApp link to the provider', () => {
    expect(whatsappLink('+57 305 814 7293', 'hola')).toBe('https://wa.me/573058147293?text=hola');
    expect(whatsappLink('3058147293', 'x')).toBe('https://wa.me/573058147293?text=x');
    expect(whatsappLink('', 'x')).toBeNull();
  });
});
