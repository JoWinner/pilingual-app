export function json(data: object | null, status = 200): Response {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

const apiErrors = {
  invalid_request: [400, "Check the information you entered and try again."],
  invalid_code: [400, "That license code is invalid or no longer available."],
  agreement_required: [400, "Read and accept the current user agreement to continue."],
  device_revoked: [401, "This PC needs to be activated again."],
  forbidden: [403, "Ask your company administrator to make this change."],
  license_expired: [403, "Your company license has expired."],
  voice_inactive: [403, "Online voice is unavailable for your account. Choose Offline voice to continue."],
  voice_not_found: [404, "This saved voice is unavailable."],
  device_not_found: [404, "This PC is no longer registered."],
  desktop_request_expired: [410, "This sign-in request expired. Start again in Pilingual."],
  desktop_request_not_found: [404, "This sign-in request could not be found."],
  desktop_request_unavailable: [409, "This sign-in could not finish. Start a new request in Pilingual."],
  desktop_request_rate_limited: [429, "Too many sign-in requests. Try again in a minute."],
  activation_limit: [409, "Your company has used all its PC activations. Ask your administrator to free a spot."],
  request_duplicate: [409, "That reply was already requested."],
  voice_pending: [409, "This voice is still being created. Try again shortly."],
  clone_limit: [409, "Remove a saved voice before adding another one."],
  recording_too_large: [413, "Choose an audio sample up to 10 MiB."],
  voice_limit_reached: [429, "Your shared voice allowance is used up. Choose Offline voice to continue."],
  voice_unavailable: [503, "Online voice is temporarily unavailable. Choose Offline voice or try again shortly."],
  service_unavailable: [503, "Couldn’t reach Pilingual. Try again."],
} as const;

export type ApiError = keyof typeof apiErrors;

export function problem(code: ApiError): Response {
  const [status, message] = apiErrors[code];
  return json({ code, message }, status);
}

export function failure<Code extends ApiError>(code: Code) {
  return { ok: false, code } as const;
}

export function success<T>(value: T) {
  return { ok: true, value } as const;
}
