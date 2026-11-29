import { APP_VERSION } from '@/lib/app-version';
import type { StoreSettings } from '@/lib/db';
import { getCloudStatus } from '@/lib/cloud-backup';

/**
 * Conexión con el panel de SD Tech Systems (panel.sdtechsystems.dev).
 *
 * Al abrir la app, cada dispositivo reporta solo: un identificador del dispositivo,
 * la versión de la app, el nombre de la tienda y las fechas de sus copias de seguridad.
 * Nunca ventas, productos ni datos de clientes. A cambio recibe la licencia de
 * actualizaciones y las novedades, que la app muestra en una ventana emergente.
 *
 * Solo funciona si la publicación tiene VITE_PANEL_URL y VITE_PANEL_KEY; sin ellas no hace nada.
 */

export interface PanelRelease {
  id: string;
  version: string;
  title: string;
  body: string;
  publishedAt: string;
}

export interface PanelLicense {
  plan: string;
  updatesUntil: string; // AAAA-MM-DD
  state: 'active' | 'expiring' | 'expired';
  daysLeft: number;
  noticeDays: number;
}

export interface PanelState {
  license: PanelLicense;
  releases: PanelRelease[];
  contact: { name: string; phone: string; website: string };
  fetchedAt: string;
}

const STATE_KEY = 'panel:state';
const SEEN_KEY = 'panel:seen-releases';
const RENEWAL_KEY = 'panel:renewal-dismissed-at';
const CHECKIN_KEY = 'panel:last-checkin';

/** Entre reportes de un mismo dispositivo. */
export const CHECKIN_INTERVAL_MS = 60 * 60 * 1000;
/** Después de subir una copia a la nube se reporta enseguida, pero no más de una vez cada 10 minutos. */
export const FORCED_CHECKIN_INTERVAL_MS = 10 * 60 * 1000;
/** Cada cuánto se repite el aviso de renovación después de cerrarlo. */
export const RENEWAL_REPEAT_MS = 7 * 24 * 60 * 60 * 1000;
/** Novedades que se muestran como máximo de una vez. */
export const MAX_RELEASES_SHOWN = 3;

export function panelConfig(env: Record<string, string | undefined> = import.meta.env): { url: string; key: string } | null {
  const url = env.VITE_PANEL_URL?.trim();
  const key = env.VITE_PANEL_KEY?.trim();
  return url && key ? { url, key } : null;
}

const read = <T>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
};
const write = (key: string, value: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Sin almacenamiento (modo privado): se vuelve a pedir la próxima vez.
  }
};

export const loadPanelState = (): PanelState | null => read<PanelState | null>(STATE_KEY, null);

const toIso = (d: Date | string | null | undefined) => {
  if (!d) return null;
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? null : t.toISOString();
};

/**
 * Datos que se envían al panel: nada de ventas ni de clientes.
 * La fecha de la copia en la nube sale del estado de la copia automática (se guarda fuera de la base).
 */
export function checkinBody(settings: StoreSettings | undefined, version = APP_VERSION, cloudUploadAt = getCloudStatus().lastUploadAt) {
  return {
    deviceId: settings?.deviceId || 'sin-id',
    version,
    storeName: settings?.storeName || null,
    lastBackupAt: toIso(settings?.lastBackupAt),
    lastCloudBackupAt: toIso(cloudUploadAt ?? settings?.lastCloudBackupAt),
  };
}

/**
 * Reporta este dispositivo al panel (como mucho una vez por hora, o cada 10 minutos si `force`,
 * por ejemplo después de subir una copia) y guarda la respuesta.
 * Sin internet o sin panel configurado devuelve lo último guardado.
 */
export async function checkInWithPanel(settings: StoreSettings | undefined, fetchImpl: typeof fetch = fetch, now = Date.now(), force = false): Promise<PanelState | null> {
  const config = panelConfig();
  if (!config || !settings) return null;
  if (now - read<number>(CHECKIN_KEY, 0) < (force ? FORCED_CHECKIN_INTERVAL_MS : CHECKIN_INTERVAL_MS)) return loadPanelState();
  try {
    const res = await fetchImpl(config.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.key}` },
      body: JSON.stringify(checkinBody(settings)),
    });
    if (!res.ok) return loadPanelState();
    const data = (await res.json()) as Omit<PanelState, 'fetchedAt'>;
    const state: PanelState = { ...data, fetchedAt: new Date(now).toISOString() };
    write(STATE_KEY, state);
    write(CHECKIN_KEY, now);
    return state;
  } catch {
    return loadPanelState();
  }
}

export interface PanelNotices {
  releases: PanelRelease[];
  renewal: PanelLicense | null;
}

/** Lo que falta por mostrar: novedades no vistas (las más nuevas) y el aviso de renovación. */
export function pendingNotices(state: PanelState | null, seen: string[], renewalDismissedAt: number, now = Date.now()): PanelNotices {
  if (!state) return { releases: [], renewal: null };
  const releases = state.releases
    .filter((r) => !seen.includes(r.id))
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
    .slice(0, MAX_RELEASES_SHOWN);
  const lic = state.license;
  const renewal = lic && lic.state !== 'active' && now - renewalDismissedAt >= RENEWAL_REPEAT_MS ? lic : null;
  return { releases, renewal };
}

export const getSeenReleases = (): string[] => read<string[]>(SEEN_KEY, []);
export const getRenewalDismissedAt = (): number => read<number>(RENEWAL_KEY, 0);

/** Marca como vistas las novedades mostradas y aplaza el aviso de renovación. */
export function dismissNotices(notices: PanelNotices, now = Date.now()) {
  if (notices.releases.length) write(SEEN_KEY, [...new Set([...getSeenReleases(), ...notices.releases.map((r) => r.id)])].slice(-200));
  if (notices.renewal) write(RENEWAL_KEY, now);
}

/** Enlace de WhatsApp al número del proveedor de la app. */
export function whatsappLink(phone: string, text: string): string | null {
  let digits = phone.replace(/\D/g, '');
  if (digits.length === 10 && digits.startsWith('3')) digits = `57${digits}`;
  return digits.length >= 10 ? `https://wa.me/${digits}?text=${encodeURIComponent(text)}` : null;
}
