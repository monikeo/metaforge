import type { MetadataScan } from './metadata-reader';
import { seoFromRaw } from './metadata-text';
import type { MetaFile } from './types';

export const MAX_IMAGE_BYTES = 100 * 1024 * 1024;
export function checkImageSize(file: Blob): void {
  if (!file.size) throw new Error('The image is empty.');
  if (file.size > MAX_IMAGE_BYTES) throw new Error('Images must be 100 MB or smaller.');
}

/** Shown in place of a photo the browser cannot draw, instead of its broken-image icon. */
const placeholderUrl = (format: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320" viewBox="0 0 480 320" font-family="system-ui,sans-serif" text-anchor="middle"><rect width="480" height="320" fill="#171717"/><text x="240" y="160" fill="#e5e5e5" font-size="56" font-weight="600">${format.replace('image/', '').toUpperCase()}</text><text x="240" y="205" fill="#a3a3a3" font-size="22">No preview in this browser</text></svg>`)}`;

/** Combines a finished scan with what only the page can find out: whether the browser can show the image, and its size. */
export async function buildMetaFile(file: File, scan: MetadataScan): Promise<MetaFile> {
  const { format, rawMetadata, aiWorkflow, aiProvenance, privacyReport } = scan;
  const content = new Blob([file], { type: format }), photoUrl = URL.createObjectURL(content);
  let width: number | undefined, height: number | undefined, noPreview = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const image = new Image();
      const timer = setTimeout(() => reject(new Error('Image decoding timed out.')), 15000);
      image.onload = () => { clearTimeout(timer); width = image.naturalWidth; height = image.naturalHeight; resolve(); };
      image.onerror = () => {
        clearTimeout(timer);
        const exif = rawMetadata.exif || {};
        if (['image/heic', 'image/tiff'].includes(format) && Object.keys(exif).length) {
          width = Number(exif.ExifImageWidth || exif.ImageWidth) || undefined;
          height = Number(exif.ExifImageHeight || exif.ImageHeight) || undefined;
          noPreview = true;
          resolve();
        }
        else reject(new Error('The image is corrupt or cannot be decoded by this browser.'));
      };
      image.src = photoUrl;
    });
  } catch (error) { URL.revokeObjectURL(photoUrl); throw error; }
  if (noPreview) URL.revokeObjectURL(photoUrl);
  return {
    id: crypto.randomUUID(), name: file.name, size: file.size, type: format, lastModified: file.lastModified, width, height,
    originalBlob: content, modifiedBlob: null, thumbnailUrl: noPreview ? placeholderUrl(format) : photoUrl, ...(noPreview ? { noPreview, gridUrl: null } : {}),
    rawMetadata, aiWorkflow, aiProvenance, seoData: seoFromRaw(rawMetadata), privacyReport, isDirty: false,
    history: [{ id: crypto.randomUUID(), timestamp: Date.now(), actor: 'System', action: 'Imported File', diffSummary: 'Initial metadata loaded from file headers' }],
    sourceTags: {}
  };
}
