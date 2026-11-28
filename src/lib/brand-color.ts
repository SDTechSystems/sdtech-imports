/**
 * Color de énfasis de la tienda.
 *
 * `StoreSettings.themeColor` guarda el tono (hue) de uno de los colores
 * predefinidos, p. ej. "205", o un color propio en hexadecimal, p. ej. "#0A7CC1",
 * para usar el color exacto de la marca del cliente.
 */

export const THEME_COLORS = [
  { name: 'SD Tech Imports', hue: '205', saturation: '100%', lightness: '35%' },
  { name: 'Biru', hue: '215', saturation: '100%', lightness: '50%' },
  { name: 'Oranye', hue: '25', saturation: '95%', lightness: '53%' },
  { name: 'Hijau', hue: '142', saturation: '71%', lightness: '45%' },
  { name: 'Ungu', hue: '262', saturation: '83%', lightness: '58%' },
  { name: 'Merah', hue: '0', saturation: '84%', lightness: '60%' },
  { name: 'Pink', hue: '330', saturation: '81%', lightness: '60%' },
  { name: 'Teal', hue: '172', saturation: '66%', lightness: '50%' },
  { name: 'Kuning', hue: '45', saturation: '93%', lightness: '47%' },
] as const;

/** Color de la marca de la app, el que se usa si la tienda no eligió otro. */
export const DEFAULT_THEME_COLOR: string = THEME_COLORS[0].hue;

export interface Hsl {
  h: number; // 0..360
  s: number; // 0..100
  l: number; // 0..100
}

const HEX_RE = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i;

/** Solo con "#": los tonos predefinidos ("205", "142"…) también parecen hexadecimales de 3 dígitos. */
export function isHexColor(value: string | undefined | null): value is string {
  return !!value && value.trim().startsWith('#') && HEX_RE.test(value.trim());
}

/** "#abc" o "abc123" → "#AABBCC". Devuelve null si no es un color válido. */
export function normalizeHex(value: string): string | null {
  const m = value.trim().match(HEX_RE);
  if (!m) return null;
  let hex = m[1];
  if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
  return `#${hex.toUpperCase()}`;
}

export function hexToHsl(hex: string): Hsl {
  const n = normalizeHex(hex) ?? '#000000';
  const r = parseInt(n.slice(1, 3), 16) / 255;
  const g = parseInt(n.slice(3, 5), 16) / 255;
  const b = parseInt(n.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  // Con decimales: un color propio de la marca debe volver al mismo hexadecimal.
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return { h: r2(h), s: r2(s * 100), l: r2(l * 100) };
}

export function hslToHex({ h, s, l }: Hsl): string {
  const sat = s / 100;
  const lig = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = sat * Math.min(lig, 1 - lig);
  const f = (n: number) => lig - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const toHex = (x: number) => Math.round(x * 255).toString(16).padStart(2, '0');
  return `#${toHex(f(0))}${toHex(f(8))}${toHex(f(4))}`.toUpperCase();
}

/** Convierte el valor guardado (tono predefinido o hexadecimal) a HSL. */
export function resolveThemeColor(value: string | undefined | null): Hsl {
  if (isHexColor(value)) return hexToHsl(value);
  const hue = value ?? DEFAULT_THEME_COLOR;
  const preset = THEME_COLORS.find((c) => c.hue === hue);
  if (preset) return { h: Number(preset.hue), s: parseFloat(preset.saturation), l: parseFloat(preset.lightness) };
  const h = Number(hue);
  return { h: Number.isFinite(h) ? h : Number(DEFAULT_THEME_COLOR), s: 95, l: 53 };
}

/** "h s% l%", el formato de las variables CSS de Tailwind/shadcn. */
export function hslVar({ h, s, l }: Hsl): string {
  return `${h} ${s}% ${l}%`;
}

/** Luminancia relativa (WCAG) de un color hexadecimal. */
function luminance(hex: string): number {
  const n = normalizeHex(hex) ?? '#000000';
  const ch = [1, 3, 5].map((i) => {
    const c = parseInt(n.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

/** ¿El texto sobre este color debe ser oscuro? (colores claros como amarillo o celeste). */
export function needsDarkText(hex: string): boolean {
  const L = luminance(hex);
  const contrastWhite = 1.05 / (L + 0.05);
  const contrastBlack = (L + 0.05) / 0.05;
  return contrastBlack > contrastWhite;
}

/** Colores para encabezados de Excel: relleno y texto en formato ARGB de ExcelJS. */
export function excelAccent(themeColor: string | undefined | null): { fill: string; font: string } {
  const hex = isHexColor(themeColor) ? normalizeHex(themeColor)! : hslToHex(resolveThemeColor(themeColor));
  return {
    fill: `FF${hex.slice(1)}`,
    font: needsDarkText(hex) ? 'FF111827' : 'FFFFFFFF',
  };
}
