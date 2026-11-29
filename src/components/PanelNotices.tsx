import { useEffect, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { useTranslation } from 'react-i18next';
import { format } from 'date-fns';
import { CalendarClock, MessageCircle, Sparkles } from 'lucide-react';
import { db } from '@/lib/db';
import { subscribeCloudStatus } from '@/lib/cloud-backup';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { getDateLocale } from '@/i18n';
import {
  type PanelNotices as Notices,
  checkInWithPanel,
  dismissNotices,
  getRenewalDismissedAt,
  getSeenReleases,
  loadPanelState,
  pendingNotices,
  whatsappLink,
} from '@/lib/panel';

/**
 * Ventana emergente con las novedades que publica SD Tech Systems desde su panel y,
 * cuando se acercan a vencer, el aviso para renovar las actualizaciones.
 */
export default function PanelNotices() {
  const { t, i18n } = useTranslation('common');
  const dateLocale = getDateLocale(i18n.language);
  const settings = useLiveQuery(() => db.storeSettings.toCollection().first());
  const [notices, setNotices] = useState<Notices | null>(null);
  const [open, setOpen] = useState(false);
  const contact = loadPanelState()?.contact;

  useEffect(() => {
    if (!settings) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    checkInWithPanel(settings).then((state) => {
      if (cancelled) return;
      const n = pendingNotices(state, getSeenReleases(), getRenewalDismissedAt());
      if (!n.releases.length && !n.renewal) return;
      setNotices(n);
      // Espera a que no haya otra ventana abierta (por ejemplo, las novedades de la versión).
      const tryOpen = () => {
        if (cancelled) return;
        if (document.querySelector('[role="dialog"]')) timer = setTimeout(tryOpen, 2000);
        else setOpen(true);
      };
      timer = setTimeout(tryOpen, 1500);
    });
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // Solo al abrir la app o cambiar de tienda; no en cada cambio de ajustes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings?.deviceId]);

  // Al subir una copia a la nube, y al volver a la app, se reporta para que el panel lo vea pronto.
  useEffect(() => {
    if (!settings) return;
    let lastUpload: string | undefined;
    const unsubscribe = subscribeCloudStatus((s) => {
      if (s.lastUploadAt && s.lastUploadAt !== lastUpload) {
        lastUpload = s.lastUploadAt;
        void checkInWithPanel(settings, fetch, Date.now(), true);
      }
    });
    const onVisible = () => {
      if (document.visibilityState === 'visible') void checkInWithPanel(settings);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [settings]);

  if (!notices) return null;
  const close = () => {
    dismissNotices(notices);
    setOpen(false);
  };
  const renewal = notices.renewal;
  const untilText = renewal ? format(new Date(`${renewal.updatesUntil}T12:00:00`), 'PPP', { locale: dateLocale }) : '';
  const wa = renewal && contact?.phone ? whatsappLink(contact.phone, t('panelNotices.renewMessage', { store: settings?.storeName ?? '', date: untilText })) : null;

  return (
    <Dialog open={open} onOpenChange={(o) => (o ? setOpen(true) : close())}>
      <DialogContent className="max-w-[92vw] sm:max-w-md rounded-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-primary" />
            {notices.releases.length ? t('panelNotices.title') : t('panelNotices.renewTitle')}
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-4">
          {notices.releases.map((r) => (
            <div key={r.id} className="rounded-xl bg-muted/50 p-4 space-y-1.5">
              <p className="font-semibold leading-snug">{r.title}</p>
              <p className="text-sm text-muted-foreground whitespace-pre-line">{r.body}</p>
              <p className="text-[11px] text-muted-foreground">
                {format(new Date(r.publishedAt), 'PPP', { locale: dateLocale })}
                {r.version && ` · v${r.version}`}
              </p>
            </div>
          ))}

          {renewal && (
            <div className="rounded-xl border border-warning/40 bg-warning/10 p-4 space-y-2">
              <p className="flex items-center gap-2 font-semibold">
                <CalendarClock className="w-4 h-4 text-warning" />
                {renewal.state === 'expired' ? t('panelNotices.expired', { date: untilText }) : t('panelNotices.expiring', { date: untilText, count: renewal.daysLeft })}
              </p>
              <p className="text-sm text-muted-foreground">{t('panelNotices.renewBody')}</p>
              {wa && (
                <Button asChild variant="outline" className="w-full gap-2">
                  <a href={wa} target="_blank" rel="noreferrer">
                    <MessageCircle className="w-4 h-4" /> {t('panelNotices.renewButton', { name: contact?.name ?? '' })}
                  </a>
                </Button>
              )}
            </div>
          )}

          <Button className="w-full h-11" onClick={close}>{t('panelNotices.ok')}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
