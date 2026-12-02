import { createHash } from "node:crypto";

const photoPrefix = "/ai/product-photos/";
const productIdPattern = /^[a-zA-Z0-9_-]{1,100}$/;
const photoPathPattern = /^\/ai\/product-photos\/([a-zA-Z0-9_-]{1,100})\/[0-9a-f]{64}$/;
const maxPhotoBytes = 5_000_000;
export interface CatalogPhotoBytes { bytes: Uint8Array; mimeType: "image/jpeg" | "image/png" }
export type ReadProductPhoto = (imageUrl: string) => Promise<CatalogPhotoBytes>;

export function validCatalogPhotoBytes({ bytes, mimeType }: CatalogPhotoBytes): boolean {
  if (bytes.byteLength > maxPhotoBytes) return false;
  const signature = mimeType === "image/png" ? "89504e470d0a1a0a" : mimeType === "image/jpeg" ? "ffd8ff" : undefined;
  return !!signature && Buffer.from(bytes.subarray(0, signature.length / 2)).toString("hex") === signature;
}

export function catalogPhotoPath(productId: string, fileId: string): string | undefined {
  if (!productIdPattern.test(productId) || typeof fileId !== "string" || !fileId.trim() || fileId.length > 1024) return;
  return photoPrefix + productId + "/" + createHash("sha256").update(fileId).digest("hex");
}

export function photoProductId(imageUrl: string): string | undefined {
  return photoPathPattern.exec(imageUrl)?.[1];
}

export async function readCatalogPhotoBytes(response: Response): Promise<CatalogPhotoBytes> {
  const mime = (response.headers.get("content-type") || "").split(";")[0]?.trim().toLowerCase();
  const mediaType = mime === "image/jpeg" || mime === "image/jpg" ? "image/jpeg" : mime === "image/png" ? mime : null;
  if (!response.ok || !response.body || !mediaType || Number(response.headers.get("content-length")) > maxPhotoBytes) {
    await response.body?.cancel();
    throw new Error("Catalog photo unavailable");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > maxPhotoBytes) {
        await reader.cancel();
        throw new Error("Catalog photo exceeds size limit");
      }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = Buffer.concat(chunks, size);
  const photo = { bytes, mimeType: mediaType } satisfies CatalogPhotoBytes;
  if (!validCatalogPhotoBytes(photo)) throw new Error("Invalid catalog photo");
  return photo;
}
