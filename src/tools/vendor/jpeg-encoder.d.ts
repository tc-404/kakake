export default function encodeJpeg(
  imageData: { data: Uint8Array | Uint8ClampedArray; width: number; height: number },
  quality?: number,
): { data: Uint8Array; width: number; height: number };
