export const MONTHLY_VOICE_BYTES = 600_000;
export const MODEL_SWITCH_AT = Date.UTC(2026, 10, 30);
export const DRAMA_PROMOTION_END = Date.UTC(2026, 11, 1, 8);
export const MAX_CLONES_PER_DEVICE = 5;
export const MAX_SPEECH_BYTES = 12_000;
export const PCM_RATE = 16_000;

export function voiceModelAt(now: number): "drama-3" | "s2.1-pro" {
  return now < MODEL_SWITCH_AT ? "drama-3" : "s2.1-pro";
}

export function voiceCycle(
  company: { licenseExpiresAt: number; voiceStartsAt?: number; voiceExpiresAt?: number },
  now: number,
) {
  const { licenseExpiresAt, voiceStartsAt, voiceExpiresAt } = company;
  if (licenseExpiresAt <= now || voiceStartsAt === undefined || voiceExpiresAt === undefined ||
      voiceStartsAt > now || voiceExpiresAt <= now) return null;
  return { startsAt: voiceStartsAt, expiresAt: voiceExpiresAt };
}
