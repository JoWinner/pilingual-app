import { PCM_RATE } from "./voicePolicy";

const API = "https://api.fish.audio";
const referencePattern = /^[A-Za-z0-9_-]{1,128}$/;
const pcmTypes = new Set(["application/octet-stream", "audio/pcm", "audio/raw", "audio/l16"]);

export function standardVoice(language: string): string | null {
  try {
    const values: Record<string, unknown> = JSON.parse(process.env.PILINGUAL_STANDARD_VOICES ?? "{}");
    const base = language.split("-")[0];
    const id = values[language] ?? values[base] ?? values.default;
    return typeof id === "string" && referencePattern.test(id) ? id : null;
  } catch {
    return null;
  }
}

export async function streamSpeech(options: {
  key: string; model: string; providerId: string; text: string; language: string;
}): Promise<ReadableStream<Uint8Array> | null> {
  const response = await fetch(`${API}/v1/tts`, {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${options.key}`,
      "Content-Type": "application/json",
      model: options.model,
    },
    body: JSON.stringify({
      text: options.text,
      language: options.language,
      reference_id: options.providerId,
      format: "pcm",
      sample_rate: PCM_RATE,
      latency: "balanced",
    }),
  });
  const mediaType = response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
  if (!response.ok || !mediaType || !pcmTypes.has(mediaType)) {
    console.warn("Fish Audio declined or returned an unsupported response", response.status, mediaType ?? "unknown");
    await response.body?.cancel();
    return null;
  }
  return response.body;
}

function cloneStatus(state: unknown): "ready" | "failed" | "processing" {
  if (state === "trained") return "ready";
  return state === "failed" ? "failed" : "processing";
}

export async function createProviderVoice(key: string, name: string, recording: Blob, extension: string) {
  const body = new FormData();
  body.set("type", "tts");
  body.set("title", name);
  body.set("train_mode", "fast");
  body.set("visibility", "private");
  body.set("voices", recording, `sample.${extension}`);
  const response = await fetch(`${API}/model`, {
    method: "POST", redirect: "error", headers: { Authorization: `Bearer ${key}` }, body,
  });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const result = await response.json();
  const providerId = result?._id;
  if (typeof providerId !== "string" || !referencePattern.test(providerId)) return null;
  return { providerId, status: cloneStatus(result.state) };
}

export async function refreshProviderVoice(key: string, id: string) {
  const response = await fetch(`${API}/model/${encodeURIComponent(id)}`, {
    redirect: "error", headers: { Authorization: `Bearer ${key}` },
  });
  if (response.status === 404) {
    await response.body?.cancel();
    return "failed";
  }
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  return cloneStatus((await response.json())?.state);
}

export async function deleteProviderVoice(key: string, id: string) {
  const response = await fetch(`${API}/model/${encodeURIComponent(id)}`, {
    method: "DELETE", redirect: "error", headers: { Authorization: `Bearer ${key}` },
  });
  await response.body?.cancel();
  return response.ok || response.status === 404;
}
