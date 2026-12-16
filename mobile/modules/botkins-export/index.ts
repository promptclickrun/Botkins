import { requireOptionalNativeModule } from "expo-modules-core";

interface NativeBotkinsExport {
  savePdfCopy(uri: string): Promise<boolean>;
  sharePdfCopy(contentUri: string): Promise<void>;
  captureViewToFile(viewTag: number, backgroundHex: string, padding: number): Promise<string>;
  exportMessagePdf(title: string, markdown: string, copyToClipboard: boolean): Promise<string>;
}

const native = requireOptionalNativeModule<NativeBotkinsExport>("BotkinsExport");

/** True when the native BotkinsExport module is compiled into this binary. */
export const hasNativeExport = native != null;

export async function savePdfCopy(uri: string): Promise<boolean> {
  if (!native?.savePdfCopy) throw new Error("Saving a PDF requires an updated app build.");
  return native.savePdfCopy(uri);
}

/** Android needs a temporary read grant, not a file:// URL. */
export async function shareAndroidPdf(contentUri: string): Promise<void> {
  if (!native?.sharePdfCopy) throw new Error("Sharing a PDF requires an updated app build.");
  return native.sharePdfCopy(contentUri);
}

export async function captureViewToFile(
  viewTag: number,
  backgroundHex: string,
  padding = 16,
): Promise<string> {
  if (!native) {
    throw new Error("Saving cards as images requires an updated app build.");
  }
  return native.captureViewToFile(viewTag, backgroundHex, padding);
}

export async function exportMessagePdf(
  title: string,
  markdown: string,
  copyToClipboard: boolean,
): Promise<string> {
  if (!native) {
    throw new Error("PDF export requires an updated app build.");
  }
  return native.exportMessagePdf(title, markdown, copyToClipboard);
}
