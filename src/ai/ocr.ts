import sharp from "sharp";
import type { Attachment } from "../types.ts";

const maxBytes = 5 * 1024 * 1024;
const maxPixels = 12_000_000;
const cdnHosts = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

export function eligibleImage(image: Attachment) {
  const url = URL.parse(image.url);
  return !!url && url.protocol === "https:" && cdnHosts.has(url.host) &&
    !url.username && !url.password && url.pathname.startsWith("/attachments/") &&
    image.bytes > 0 && image.bytes <= maxBytes &&
    (image.width ?? 0) * (image.height ?? 0) <= maxPixels &&
    (image.contentType === "image/png" || image.contentType === "image/jpeg" ||
      (image.contentType === null && /\.(?:png|jpe?g)$/i.test(image.filename)));
}

async function download(image: Attachment) {
  const response = await fetch(image.url, { redirect: "error", signal: AbortSignal.timeout(5000) });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("image_unavailable");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    if (!response.ok || Number(response.headers.get("content-length")) > maxBytes) {
      throw new Error("image_unavailable");
    }
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, bytes);
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error("image_too_large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function readImage(image: Attachment): Promise<string> {
  if (!eligibleImage(image)) throw new Error("unsupported_image");
  const source = sharp(await download(image), { limitInputPixels: maxPixels });
  const metadata = await source.metadata();
  if (metadata.format !== "jpeg" && metadata.format !== "png") throw new Error("unsupported_image");
  const pixels = await source.rotate().resize({
    width: 2200, height: 2200, fit: "inside", withoutEnlargement: true,
  }).png().toBuffer();
  const ocr = Bun.spawn(["tesseract", "stdin", "stdout", "-l", "chi_tra+chi_sim+eng", "--psm", "11"], {
    stdin: pixels,
    stdout: "pipe",
    stderr: "ignore",
    env: {
      PATH: process.env.PATH,
      LANG: process.env.LANG,
      TESSDATA_PREFIX: process.env.TESSDATA_PREFIX,
      OMP_THREAD_LIMIT: "1",
    },
    signal: AbortSignal.timeout(8000),
    killSignal: "SIGKILL",
  });
  const [text, status] = await Promise.all([new Response(ocr.stdout).text(), ocr.exited]);
  if (status !== 0) throw new Error("ocr_failed");
  return text.trim().slice(0, 1200);
}
