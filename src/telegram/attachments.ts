import type { PromptContentBlock } from "../backend/types.js";

import { t, type Locale, type AttachmentErrorCode } from "../i18n.js";

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
// Total raw inline bytes per prompt, leaving room for base64 and metadata below 16MB.
export const MAX_INLINE_IMAGE_BYTES = MAX_ATTACHMENT_BYTES;
export const ATTACHMENT_TOO_LARGE = "attachmentTooLarge" as const;
export const ATTACHMENT_DOWNLOAD_FAILED = "attachmentDownloadFailed" as const;
export const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export class AttachmentError extends Error {
  constructor(readonly code: AttachmentErrorCode) { super(code); this.name = "AttachmentError"; }
}
export interface TelegramFile { file_path?: string; file_size?: number }
export interface AttachmentSource { fileId: string; size?: number; name?: string; mimeType: string; image: boolean }
export interface DownloadDependencies {
  getFile(fileId: string): Promise<TelegramFile>;
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}
export async function downloadAttachment(token: string, source: AttachmentSource, dependencies: DownloadDependencies): Promise<Buffer> {
  const checkSize = (size: number | undefined) => {
    if (size !== undefined && size > MAX_ATTACHMENT_BYTES) throw new AttachmentError(ATTACHMENT_TOO_LARGE);
  };
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const controller = new AbortController();
  const abort = () => controller.abort();
  dependencies.signal?.addEventListener("abort", abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (dependencies.signal?.aborted) throw new AttachmentError(ATTACHMENT_DOWNLOAD_FAILED);
    checkSize(source.size);
    const file = await dependencies.getFile(source.fileId);
    if (controller.signal.aborted) throw new AttachmentError(ATTACHMENT_DOWNLOAD_FAILED);
    checkSize(file.file_size);
    const path = file.file_path;
    if (!path || path.split("/").some(part => !part || part === "." || part === "..") || /[\\\x00-\x1f?#]/.test(path))
      throw new AttachmentError(ATTACHMENT_DOWNLOAD_FAILED);
    // Keep the token-bearing URL confined to this function. Never propagate fetch errors.
    const url = "https://api.telegram.org/file/bot" + token + "/" + path.split("/").map(encodeURIComponent).join("/");
    timer = setTimeout(() => controller.abort(), 20000);
    timer.unref();
    const response = await (dependencies.fetch ?? globalThis.fetch)(url, { signal: controller.signal, redirect: "error" });
    if (!response.ok || !response.body) throw new AttachmentError(ATTACHMENT_DOWNLOAD_FAILED);
    const declared = response.headers.get("content-length");
    if (declared !== null) checkSize(Number(declared));
    reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let bytes = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      checkSize(bytes); // Never trust Telegram metadata or Content-Length alone.
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, bytes);
  } catch (error) {
    if (error instanceof AttachmentError && [ATTACHMENT_TOO_LARGE, ATTACHMENT_DOWNLOAD_FAILED].includes(error.code)) throw error;
    throw new AttachmentError(ATTACHMENT_DOWNLOAD_FAILED);
  } finally {
    controller.abort(); dependencies.signal?.removeEventListener("abort", abort);
    if (timer) clearTimeout(timer);
    if (reader) { try { await reader.cancel(); } catch { /* Do not expose download errors. */ } }
  }
}
export function imagePrompt(data: Buffer, mimeType: string, caption?: string, locale: Locale = "en"): PromptContentBlock[] {
  if (data.byteLength > MAX_ATTACHMENT_BYTES) throw new AttachmentError(ATTACHMENT_TOO_LARGE);
  if (!IMAGE_MIME_TYPES.has(mimeType)) throw new AttachmentError(ATTACHMENT_DOWNLOAD_FAILED);
  return [{ type: "image", data: data.toString("base64"), mimeType },
    { type: "text", text: caption || t(locale, "imagePrompt") }];
}
