import { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/lib/db';
import { Receipt, ChevronLeft, Save, ImagePlus, Trash2 } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { getVerifyBaseUrl } from '@/lib/receipt-verify';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Link } from 'react-router-dom';
import { useAuth } from '@/hooks/use-auth';
import LockedPage from '@/components/LockedPage';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { compressLogo } from '@/lib/image-utils';
import { CURRENCY_SYMBOL, NUMBER_LOCALE } from '@/lib/currency';
import {
  RECEIPT_FOOTER_MAX,
  RECEIPT_HEADER_MAX,
  getReceiptOptions,
  screenLogoBox,
  textLines,
  type LogoSize,
  type PaperWidth,
  type ReceiptOptions,
} from '@/lib/receipt-options';

const LOGO_SIZES: LogoSize[] = ['small', 'medium', 'large'];
const PAPER_WIDTHS: PaperWidth[] = [58, 80];

type ToggleKey = 'showLogo' | 'printLogo' | 'showAddress' | 'showPhone' | 'showPaymentMethod' | 'showCashier' | 'showCustomer' | 'hideWatermark';

export default function ReceiptSettings() {
  const { t } = useTranslation('settings');
  const { can } = useAuth();
  const storeSettings = useLiveQuery(() => db.storeSettings.toCollection().first());
  const [opts, setOpts] = useState<ReceiptOptions>(() => getReceiptOptions(undefined));
  const [verifyBaseUrl, setVerifyBaseUrl] = useState('');
  const [logoBusy, setLogoBusy] = useState(false);
  const logoInputRef = useRef<HTMLInputElement>(null);
  const loadedId = useRef<number | undefined>(undefined);

  // Carga los valores guardados una sola vez (cambiar el logo no borra lo que se está editando).
  useEffect(() => {
    if (storeSettings && loadedId.current !== storeSettings.id) {
      loadedId.current = storeSettings.id;
      setOpts(getReceiptOptions(storeSettings));
      setVerifyBaseUrl(storeSettings.verifyBaseUrl ?? '');
    }
  }, [storeSettings]);

  if (!can('manage_store_settings')) {
    return <LockedPage title={t('receiptSettings.title')} permissionLabel={t('masterData.theme.permissionLabel')} />;
  }

  const set = <K extends keyof ReceiptOptions>(key: K, value: ReceiptOptions[K]) =>
    setOpts((o) => ({ ...o, [key]: value }));

  const handleSave = async () => {
    if (!storeSettings?.id) return;
    try {
      await db.storeSettings.update(storeSettings.id, {
        receiptFooter: opts.footer.trim(),
        receiptHeader: opts.header.trim(),
        printLogo: opts.printLogo,
        receiptShowLogo: opts.showLogo,
        receiptLogoSize: opts.logoSize,
        receiptShowAddress: opts.showAddress,
        receiptShowPhone: opts.showPhone,
        receiptShowPaymentMethod: opts.showPaymentMethod,
        receiptShowCashier: opts.showCashier,
        receiptShowCustomer: opts.showCustomer,
        receiptPaperWidth: opts.paperWidth,
        hideWatermark: opts.hideWatermark,
        verifyBaseUrl: verifyBaseUrl.trim().replace(/\/+$/, '') || undefined,
      });
      toast.success(t('receiptSettings.saveSuccess'));
    } catch {
      toast.error(t('receiptSettings.saveFailed'));
    }
  };

  const handleLogoSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (logoInputRef.current) logoInputRef.current.value = '';
    if (!file || !storeSettings?.id) return;
    if (!file.type.startsWith('image/')) {
      toast.error(t('toast.invalidImage'));
      return;
    }
    setLogoBusy(true);
    try {
      await db.storeSettings.update(storeSettings.id, { logo: await compressLogo(file) });
      toast.success(t('receiptSettings.logoSaved'));
    } catch {
      toast.error(t('toast.processImageFailed'));
    } finally {
      setLogoBusy(false);
    }
  };

  const removeLogo = async () => {
    if (!storeSettings?.id) return;
    await db.storeSettings.update(storeSettings.id, { logo: undefined });
    toast.success(t('receiptSettings.logoRemoved'));
  };

  const toggles: { key: ToggleKey; label: string; desc?: string }[] = [
    { key: 'showLogo', label: t('receiptSettings.showLogoLabel'), desc: t('receiptSettings.showLogoDesc') },
    { key: 'printLogo', label: t('receiptSettings.printLogoLabel'), desc: t('receiptSettings.printLogoDescription') },
  ];
  const fieldToggles: { key: ToggleKey; label: string }[] = [
    { key: 'showAddress', label: t('receiptSettings.showAddress') },
    { key: 'showPhone', label: t('receiptSettings.showPhone') },
    { key: 'showPaymentMethod', label: t('receiptSettings.showPaymentMethod') },
    { key: 'showCashier', label: t('receiptSettings.showCashier') },
    { key: 'showCustomer', label: t('receiptSettings.showCustomer') },
  ];

  const logo = storeSettings?.logo;
  const box = screenLogoBox(opts.logoSize);
  const money = (n: number) => `${CURRENCY_SYMBOL} ${n.toLocaleString(NUMBER_LOCALE)}`;
  const footerLines = textLines(opts.footer);

  return (
    <div className="px-4 pt-6 pb-4 space-y-6 max-w-md mx-auto">
      {/* Header */}
      <div className="flex items-center gap-2">
        <Link to="/settings">
          <Button variant="ghost" size="icon" className="h-8 w-8">
            <ChevronLeft className="w-4 h-4" />
          </Button>
        </Link>
        <h1 className="text-xl font-bold flex items-center gap-2">
          <Receipt className="w-5 h-5 text-primary" />
          {t('receiptSettings.title')}
        </h1>
      </div>

      {/* Logo */}
      <Card className="border-0 shadow-sm">
        <CardContent className="p-4 space-y-4">
          <div className="space-y-0.5">
            <p className="text-sm font-semibold">{t('receiptSettings.logoTitle')}</p>
            <p className="text-[10px] text-muted-foreground leading-normal">{t('receiptSettings.logoHint')}</p>
          </div>
          <div className="flex items-center gap-3">
            <div className="w-24 h-16 rounded-lg border bg-white flex items-center justify-center overflow-hidden shrink-0">
              {logo
                ? <img src={logo} alt={t('storeDialog.logoPreviewAlt')} className="max-w-full max-h-full object-contain" />
                : <ImagePlus className="w-6 h-6 text-muted-foreground" />}
            </div>
            <div className="flex flex-col gap-2">
              <Button size="sm" variant="outline" className="gap-1.5" disabled={logoBusy} onClick={() => logoInputRef.current?.click()}>
                <ImagePlus className="w-4 h-4" />
                {logo ? t('storeDialog.logoChange') : t('storeDialog.logoSelect')}
              </Button>
              {logo && (
                <Button size="sm" variant="ghost" className="gap-1.5 text-destructive" disabled={logoBusy} onClick={removeLogo}>
                  <Trash2 className="w-4 h-4" />
                  {t('storeDialog.logoRemove')}
                </Button>
              )}
            </div>
            <input ref={logoInputRef} type="file" accept="image/*" className="hidden" onChange={handleLogoSelect} />
          </div>

          {toggles.map(({ key, label, desc }) => (
            <div key={key} className="flex items-start justify-between gap-4 pt-3 border-t border-border/50">
              <div className="space-y-0.5">
                <Label htmlFor={`rs-${key}`} className="text-sm font-semibold cursor-pointer">{label}</Label>
                {desc && <p className="text-[10px] text-muted-foreground leading-normal">{desc}</p>}
              </div>
              <Switch id={`rs-${key}`} checked={opts[key]} onCheckedChange={(v) => set(key, v)} />
            </div>
          ))}

          <div className="space-y-1.5 pt-3 border-t border-border/50">
            <Label className="text-sm font-semibold">{t('receiptSettings.logoSizeLabel')}</Label>
            <div className="grid grid-cols-3 gap-2">
              {LOGO_SIZES.map((size) => (
                <Button
                  key={size}
                  type="button"
                  size="sm"
                  variant={opts.logoSize === size ? 'default' : 'outline'}
                  onClick={() => set('logoSize', size)}
                >
                  {t(`receiptSettings.logoSize.${size}`)}
                </Button>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Texto y datos */}
      <Card className="border-0 shadow-sm">
        <CardContent className="p-4 space-y-5">
          <div className="space-y-1.5">
            <Label htmlFor="receipt-header-input" className="text-sm font-semibold">{t('receiptSettings.headerLabel')}</Label>
            <Textarea
              id="receipt-header-input"
              value={opts.header}
              onChange={(e) => set('header', e.target.value)}
              placeholder={t('receiptSettings.headerPlaceholder')}
              rows={3}
              maxLength={RECEIPT_HEADER_MAX}
            />
            <p className="text-[10px] text-muted-foreground">{t('receiptSettings.headerDesc')}</p>
          </div>

          <div className="space-y-3">
            <p className="text-sm font-semibold">{t('receiptSettings.fieldsTitle')}</p>
            {fieldToggles.map(({ key, label }) => (
              <div key={key} className="flex items-center justify-between gap-4">
                <Label htmlFor={`rs-${key}`} className="text-sm cursor-pointer font-normal">{label}</Label>
                <Switch id={`rs-${key}`} checked={opts[key]} onCheckedChange={(v) => set(key, v)} />
              </div>
            ))}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="receipt-footer-input" className="text-sm font-semibold">{t('receiptSettings.footerLabel')}</Label>
            <Textarea
              id="receipt-footer-input"
              value={opts.footer}
              onChange={(e) => set('footer', e.target.value)}
              placeholder={t('receipt.footerFallback')}
              rows={3}
              maxLength={RECEIPT_FOOTER_MAX}
            />
            <p className="text-[10px] text-muted-foreground">{t('receiptSettings.footerDesc')}</p>
          </div>

          <div className="flex items-start justify-between gap-4 pt-3 border-t border-border/50">
            <div className="space-y-0.5">
              <Label htmlFor="rs-hideWatermark" className="text-sm font-semibold cursor-pointer">{t('receiptSettings.hideWatermarkLabel')}</Label>
              <p className="text-[10px] text-muted-foreground leading-normal">{t('receiptSettings.hideWatermarkDescActive')}</p>
            </div>
            <Switch id="rs-hideWatermark" checked={opts.hideWatermark} onCheckedChange={(v) => set('hideWatermark', v)} />
          </div>
        </CardContent>
      </Card>

      {/* Impresora */}
      <Card className="border-0 shadow-sm">
        <CardContent className="p-4 space-y-5">
          <div className="space-y-1.5">
            <Label className="text-sm font-semibold">{t('receiptSettings.paperWidthLabel')}</Label>
            <div className="grid grid-cols-2 gap-2">
              {PAPER_WIDTHS.map((w) => (
                <Button key={w} type="button" size="sm" variant={opts.paperWidth === w ? 'default' : 'outline'} onClick={() => set('paperWidth', w)}>
                  {w} mm
                </Button>
              ))}
            </div>
            <p className="text-[10px] text-muted-foreground">{t('receiptSettings.paperWidthDesc')}</p>
          </div>

          {/* Dirección pública para el QR de verificación */}
          <div className="space-y-1.5">
            <Label htmlFor="verify-url-input" className="text-sm font-semibold">
              {t('receiptSettings.verifyUrlLabel')}
            </Label>
            <Input
              id="verify-url-input"
              value={verifyBaseUrl}
              onChange={(e) => setVerifyBaseUrl(e.target.value)}
              placeholder={getVerifyBaseUrl()}
              className="h-11"
              type="url"
              inputMode="url"
            />
            <p className="text-[10px] text-muted-foreground">
              {t('receiptSettings.verifyUrlDesc')}
            </p>
          </div>
        </CardContent>
      </Card>

      <Button className="w-full h-11 gap-2" onClick={handleSave}>
        <Save className="w-4 h-4" />
        {t('common:save')}
      </Button>

      {/* Vista previa con los datos reales de la tienda */}
      <div className="space-y-2">
        <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider block px-1">
          {t('common:receiptPreview.title')}
        </span>
        <Card className="border border-dashed border-border/80 bg-white shadow-inner rounded-xl overflow-hidden">
          <CardContent className="p-6 font-mono text-[11px] text-zinc-800 space-y-3 mx-auto" style={{ maxWidth: 320 }}>
            <div className="text-center space-y-0.5">
              {opts.showLogo && logo && (
                <img
                  src={logo}
                  alt={t('storeDialog.logoPreviewAlt')}
                  className="object-contain mx-auto mb-1"
                  style={{ maxWidth: box.maxWidth, maxHeight: box.maxHeight, width: 'auto', height: 'auto' }}
                />
              )}
              <p className="font-bold text-xs">{storeSettings?.storeName || t('common:receiptPreview.storeName')}</p>
              {textLines(opts.header).map((line, i) => <p key={i} className="text-[10px]">{line}</p>)}
              {opts.showAddress && <p className="text-[10px]">{storeSettings?.address || t('common:receiptPreview.address')}</p>}
              {opts.showPhone && <p className="text-[10px]">{storeSettings?.phone || t('common:receiptPreview.phone')}</p>}
            </div>

            <div className="border-t border-dashed border-zinc-300" />
            <div className="text-[10px] space-y-0.5 text-zinc-600">
              <div className="flex justify-between">
                <span>{t('common:receiptPreview.receiptNo')}</span>
                {opts.showPaymentMethod && <span>{t('common:receiptPreview.payment')}</span>}
              </div>
              {opts.showCashier && <p>{t('common:receiptPreview.cashier')}</p>}
              {opts.showCustomer && <p>{t('common:receiptPreview.customer')}</p>}
            </div>
            <div className="border-t border-dashed border-zinc-300" />

            <div className="space-y-1.5">
              <div className="flex justify-between">
                <span>{t('common:receiptPreview.item')}</span>
                <span>{money(15000)}</span>
              </div>
              <div className="flex justify-between font-bold">
                <span>TOTAL</span>
                <span>{money(15000)}</span>
              </div>
            </div>

            <div className="border-t border-dashed border-zinc-300" />

            <div className="text-center py-1 text-zinc-700 whitespace-pre-line break-words">
              {footerLines.length ? footerLines.join('\n') : t('receipt.footerFallback')}
            </div>

            {!opts.hideWatermark && (
              <div className={cn('text-center text-[10px] text-zinc-500 pt-2 border-t border-dotted border-zinc-200 space-y-0.5')}>
                <p>{t('common:printer.watermarkLine1')}</p>
                <p className="font-semibold">{t('common:printer.watermarkLine2')}</p>
              </div>
            )}
          </CardContent>
        </Card>
        <p className="text-[10px] text-muted-foreground px-1">{t('receiptSettings.previewHint')}</p>
      </div>
    </div>
  );
}
