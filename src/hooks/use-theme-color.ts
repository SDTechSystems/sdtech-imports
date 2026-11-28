import { useEffect } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/lib/db';
import {
  DEFAULT_THEME_COLOR,
  THEME_COLORS,
  hslToHex,
  hslVar,
  needsDarkText,
  resolveThemeColor,
} from '@/lib/brand-color';

export { THEME_COLORS };

/** Valor "h s% l%" del color guardado (tono predefinido o hexadecimal propio). */
export function getThemeHSL(value: string) {
  return hslVar(resolveThemeColor(value));
}

export function applyThemeColor(value: string) {
  const color = resolveThemeColor(value);
  const hsl = hslVar(color);
  const root = document.documentElement.style;
  root.setProperty('--primary', hsl);
  root.setProperty('--ring', hsl);
  // Con colores claros (amarillo, celeste) el texto sobre el botón va oscuro.
  root.setProperty('--primary-foreground', needsDarkText(hslToHex(color)) ? '222 47% 11%' : '0 0% 100%');
  // Update meta theme-color for PWA
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', `hsl(${color.h} ${color.s}% ${color.l}%)`);
}

export function useThemeColor() {
  const storeSettings = useLiveQuery(() => db.storeSettings.toCollection().first());

  useEffect(() => {
    if (storeSettings?.themeColor) {
      applyThemeColor(storeSettings.themeColor);
    }
  }, [storeSettings?.themeColor]);

  return storeSettings?.themeColor ?? DEFAULT_THEME_COLOR;
}

export async function setThemeColor(value: string) {
  const settings = await db.storeSettings.toCollection().first();
  if (settings?.id) {
    await db.storeSettings.update(settings.id, { themeColor: value });
  }
  applyThemeColor(value);
}
