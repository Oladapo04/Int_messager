const API_BASE = "";

export const AUTH_TOKEN_KEY = "int_messager_auth_token_v4";

export function getAuthToken() {
  return localStorage.getItem(AUTH_TOKEN_KEY) || "";
}

export const SERVER_UNAVAILABLE_MESSAGE = "Can't reach the server right now. Please try again in a moment.";

// While the server restarts, the host answers API calls with an HTML page.
// Callers expect JSON, so give them the same shape as any other failed request.
function withoutHtmlPage(response) {
  if (!/text\/html/i.test(response.headers.get("content-type") || "")) return response;
  return Response.json({ success: false, error: SERVER_UNAVAILABLE_MESSAGE }, { status: 503 });
}

export async function apiFetch(input, init = {}) {
  const token = getAuthToken();
  const headers = new Headers(init.headers || {});
  if (token) headers.set("Authorization", `Bearer ${token}`);
  try {
    return withoutHtmlPage(await window.fetch(input, { ...init, headers }));
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    throw new Error(SERVER_UNAVAILABLE_MESSAGE, { cause: error });
  }
}

export async function apiJson(input, init = {}) {
  const response = await apiFetch(input, init);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload?.success === false) {
    const error = new Error(payload?.error || `Request failed (${response.status})`);
    error.status = response.status;
    error.payload = payload;
    throw error;
  }
  return payload;
}

export { API_BASE };
