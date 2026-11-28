import { useEffect, useState } from 'react';
import { THEME_COLORS, getThemeHSL } from '@/hooks/use-theme-color';
import { hslToHex, isHexColor, needsDarkText, normalizeHex, resolveThemeColor } from '@/lib/brand-color';
import { cn } from '@/lib/utils';
import { Check, Pipette } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Input } from '@/components/ui/input';

const THEME_COLOR_KEYS: Record<string, string> = {
  '205': 'brand',
  '215': 'blue',
  '25': 'orange',
  '142': 'green',
  '262': 'purple',
  '0': 'red',
  '330': 'pink',
  '172': 'teal',
  '45': 'yellow',
};

interface ThemeColorPickerProps {
  value: string;
  onChange: (value: string) => void;
}

export default function ThemeColorPicker({ value, onChange }: ThemeColorPickerProps) {
  const { t } = useTranslation('common');
  const isCustom = isHexColor(value);
  const currentHex = (isCustom && normalizeHex(value)) || hslToHex(resolveThemeColor(value));
  const [hexText, setHexText] = useState(currentHex);

  useEffect(() => setHexText(currentHex), [currentHex]);

  const commitHex = (text: string) => {
    const hex = normalizeHex(text);
    if (hex) onChange(hex);
    else setHexText(currentHex);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-3">
        {THEME_COLORS.map(color => {
          const isActive = value === color.hue;
          const hsl = getThemeHSL(color.hue);
          const colorKey = THEME_COLOR_KEYS[color.hue] ?? color.name;
          const displayName = t(`themeColors.${colorKey}`, color.name);
          return (
            <button
              key={color.hue}
              type="button"
              onClick={() => onChange(color.hue)}
              className={cn(
                'w-11 h-11 rounded-xl flex items-center justify-center transition-all border-2',
                isActive ? 'scale-110 shadow-lg border-foreground/30' : 'border-transparent hover:scale-105'
              )}
              style={{ backgroundColor: `hsl(${hsl})` }}
              title={displayName}
              aria-label={displayName}
              aria-pressed={isActive}
            >
              {isActive && <Check className="w-5 h-5 text-white drop-shadow" />}
            </button>
          );
        })}

        {/* Color propio: el de la marca del cliente */}
        <label
          className={cn(
            'relative w-11 h-11 rounded-xl flex items-center justify-center transition-all border-2 cursor-pointer overflow-hidden',
            isCustom ? 'scale-110 shadow-lg border-foreground/30' : 'border-dashed border-muted-foreground/40 hover:scale-105'
          )}
          style={isCustom ? { backgroundColor: currentHex } : undefined}
          title={t('themeColors.custom')}
        >
          {isCustom
            ? <Check className={cn('w-5 h-5 drop-shadow', needsDarkText(currentHex) ? 'text-gray-900' : 'text-white')} />
            : <Pipette className="w-5 h-5 text-muted-foreground" />}
          <input
            type="color"
            className="absolute inset-0 opacity-0 cursor-pointer"
            value={currentHex.toLowerCase()}
            onChange={e => onChange(e.target.value.toUpperCase())}
            aria-label={t('themeColors.custom')}
          />
        </label>
      </div>

      <div className="flex items-center gap-2">
        <span className="text-xs text-muted-foreground shrink-0">{t('themeColors.hexLabel')}</span>
        <Input
          value={hexText}
          onChange={e => setHexText(e.target.value)}
          onBlur={e => commitHex(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') commitHex((e.target as HTMLInputElement).value); }}
          className="h-9 w-28 font-mono text-sm uppercase"
          maxLength={7}
          spellCheck={false}
          aria-label={t('themeColors.hexLabel')}
        />
        <span className="text-[10px] text-muted-foreground">{t('themeColors.customHint')}</span>
      </div>
    </div>
  );
}
