/**
 * Prepare a product photo picked by the user for storage.
 *
 * The app shows photos as squares (48 px thumbnails and ~160 px cards) on
 * phones with 2–3x screens, so a photo needs about 500 px per side to look
 * sharp. The photo is cropped to a centered square, scaled to `size` px and
 * saved as WebP (JPEG where the browser cannot encode WebP), about 30–60 KB.
 * This matches the 512 px catalog photos in public/product-photos/.
 */
export function compressImage(
  file: File,
  size = 512,
  quality = 0.85
): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        try {
          resolve(renderSquare(img, size, quality));
        } catch (err) {
          reject(err instanceof Error ? err : new Error('Failed to process image'));
        }
      };
      img.onerror = () => reject(new Error('Failed to load image'));
      img.src = e.target?.result as string;
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

function renderSquare(img: HTMLImageElement, size: number, quality: number): string {
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  const side = Math.min(srcW, srcH);
  const sx = Math.round((srcW - side) / 2);
  const sy = Math.round((srcH - side) / 2);
  const target = Math.min(size, side);

  // Crop to the centered square first.
  let canvas = makeCanvas(side);
  let ctx = getContext(canvas);
  ctx.drawImage(img, sx, sy, side, side, 0, 0, side, side);

  // Halve the size step by step: one big jump from a phone photo (3000+ px)
  // straight to 512 px drops pixels and looks soft or jagged.
  let current = side;
  while (current / 2 >= target) {
    const half = Math.round(current / 2);
    const next = makeCanvas(half);
    const nextCtx = getContext(next);
    nextCtx.drawImage(canvas, 0, 0, current, current, 0, 0, half, half);
    canvas = next;
    ctx = nextCtx;
    current = half;
  }
  if (current !== target) {
    const last = makeCanvas(target);
    const lastCtx = getContext(last);
    lastCtx.drawImage(canvas, 0, 0, current, current, 0, 0, target, target);
    canvas = last;
  }

  const webp = canvas.toDataURL('image/webp', quality);
  if (webp.startsWith('data:image/webp')) return webp;
  return canvas.toDataURL('image/jpeg', quality);
}

function makeCanvas(side: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = side;
  canvas.height = side;
  return canvas;
}

function getContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas context not available');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  return ctx;
}

/**
 * Prepare a store logo for the receipt. Unlike product photos the logo is not
 * cropped: wide or tall logos keep their shape. The longest side is scaled to
 * at most `maxSide` px and transparency is kept (PNG or WebP). Where the
 * browser can only save JPEG, transparent areas become white, as on paper.
 */
export function compressLogo(file: File, maxSide = 600, quality = 0.92): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        try {
          resolve(renderFitted(img, maxSide, quality));
        } catch (err) {
          reject(err instanceof Error ? err : new Error('Failed to process image'));
        }
      };
      img.onerror = () => reject(new Error('Failed to load image'));
      img.src = e.target?.result as string;
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

/** Target size that fits `maxSide` while keeping the aspect ratio. */
export function fitWithin(width: number, height: number, maxSide: number): { width: number; height: number } {
  const scale = Math.min(1, maxSide / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function renderFitted(img: HTMLImageElement, maxSide: number, quality: number): string {
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  const target = fitWithin(srcW, srcH, maxSide);

  let canvas = document.createElement('canvas');
  canvas.width = srcW;
  canvas.height = srcH;
  getContext(canvas).drawImage(img, 0, 0);

  // Halve step by step for a sharp result, as with product photos.
  let w = srcW;
  let h = srcH;
  while (w / 2 >= target.width && h / 2 >= target.height) {
    const next = document.createElement('canvas');
    next.width = Math.round(w / 2);
    next.height = Math.round(h / 2);
    getContext(next).drawImage(canvas, 0, 0, w, h, 0, 0, next.width, next.height);
    canvas = next;
    w = next.width;
    h = next.height;
  }
  if (w !== target.width || h !== target.height) {
    const last = document.createElement('canvas');
    last.width = target.width;
    last.height = target.height;
    getContext(last).drawImage(canvas, 0, 0, w, h, 0, 0, target.width, target.height);
    canvas = last;
  }

  const webp = canvas.toDataURL('image/webp', quality);
  if (webp.startsWith('data:image/webp')) return webp;
  const png = canvas.toDataURL('image/png');
  if (png.length < 400_000) return png;
  // JPEG has no transparency: paint a white background first.
  const flat = document.createElement('canvas');
  flat.width = canvas.width;
  flat.height = canvas.height;
  const ctx = getContext(flat);
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, flat.width, flat.height);
  ctx.drawImage(canvas, 0, 0);
  return flat.toDataURL('image/jpeg', quality);
}
