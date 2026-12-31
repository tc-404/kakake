export default function decodeJpeg(
  data: Uint8Array | Buffer,
  opts?: {
    colorTransform?: boolean;
    useTArray?: boolean;
    formatAsRGBA?: boolean;
    tolerantDecoding?: boolean;
    maxResolutionInMP?: number;
    maxMemoryUsageInMB?: number;
  },
): { width: number; height: number; data: Uint8Array };
