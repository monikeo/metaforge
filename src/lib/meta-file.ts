import type { MetadataScan } from './metadata-reader';
import { seoFromRaw } from './metadata-text';
import type { MetaFile } from './types';

export const MAX_IMAGE_BYTES = 100 * 1024 * 1024;
export function checkImageSize(file: Blob): void {
  if (!file.size) throw new Error('The image is empty.');
  if (file.size > MAX_IMAGE_BYTES) throw new Error('Images must be 100 MB or smaller.');
}

/** Combines a finished scan with what only the page can find out: whether the browser can show the image, and its size. */
export async function buildMetaFile(file: File, scan: MetadataScan): Promise<MetaFile> {
  const { format, rawMetadata, aiWorkflow, aiProvenance, privacyReport } = scan;
  const content = new Blob([file], { type: format }), thumbnailUrl = URL.createObjectURL(content);
  let width: number | undefined, height: number | undefined;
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
          resolve();
        }
        else reject(new Error('The image is corrupt or cannot be decoded by this browser.'));
      };
      image.src = thumbnailUrl;
    });
  } catch (error) { URL.revokeObjectURL(thumbnailUrl); throw error; }
  return {
    id: crypto.randomUUID(), name: file.name, size: file.size, type: format, lastModified: file.lastModified, width, height,
    originalBlob: content, modifiedBlob: null, thumbnailUrl,
    rawMetadata, aiWorkflow, aiProvenance, seoData: seoFromRaw(rawMetadata), privacyReport, isDirty: false,
    history: [{ id: crypto.randomUUID(), timestamp: Date.now(), actor: 'System', action: 'Imported File', diffSummary: 'Initial metadata loaded from file headers' }],
    sourceTags: {}
  };
}
