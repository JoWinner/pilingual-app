import { REALTIME_INCLUDED_MINUTES } from "./billingPolicy";

export const MONTHLY_REALTIME_MS = REALTIME_INCLUDED_MINUTES * 60_000;
export const DEMO_REALTIME_MS = 5 * 60_000;
export const MONTHLY_REALTIME_PREVIEW_BYTES = 12_000;

export function realtimeCycle(
  company: {
    licenseExpiresAt: number;
    realtimeStartsAt?: number;
    realtimeExpiresAt?: number;
    realtimeDemo?: { startsAt: number; expiresAt: number };
  },
  now: number,
) {
  const paid = company.realtimeStartsAt !== undefined;
  const startsAt = paid ? company.realtimeStartsAt : company.realtimeDemo?.startsAt;
  const planExpiresAt = paid ? company.realtimeExpiresAt : company.realtimeDemo?.expiresAt;
  const expiresAt = Math.min(planExpiresAt ?? 0, company.licenseExpiresAt);
  if (startsAt === undefined || startsAt > now || expiresAt <= now) return null;
  return { startsAt, expiresAt, allowanceMs: paid ? MONTHLY_REALTIME_MS : DEMO_REALTIME_MS, demo: !paid };
}

export function realtimeRelayUrl(demo = false): string | null {
  const configured = demo ? process.env.PILINGUAL_REALTIME_DEMO_RELAY_URL : process.env.PILINGUAL_REALTIME_RELAY_URL;
  try {
    const url = new URL(configured?.trim() ?? "");
    if (url.protocol === "wss:" && url.hostname && url.pathname === "/v1/media"
        && !url.username && !url.password && !url.search && !url.hash) return url.href;
  } catch {
    return null;
  }
  return null;
}

export function realtimeRelaySecret(demo = false): string | null {
  const configured = (demo ? process.env.PILINGUAL_REALTIME_DEMO_RELAY_SECRET :
    process.env.PILINGUAL_REALTIME_RELAY_SECRET)?.trim();
  return configured && configured.length >= 32 && configured.length <= 128 ? configured : null;
}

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
