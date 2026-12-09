// Client for the engine's internal HTTP API (engine/src/Engine.kt -> serve).
// Both containers sit on the private `imessage` network; the shared token is
// defence in depth, not the boundary.
export class EngineError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class Engine {
  constructor(url, token) {
    this.url = url.replace(/\/$/, "");
    this.token = token;
    this.status = { state: "unknown", handles: [] };
  }

  async call(method, path, body, timeoutMs = 120_000) {
    let res;
    try {
      res = await fetch(this.url + path, {
        method,
        headers: { "Content-Type": "application/json", "X-Engine-Token": this.token },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new EngineError(503, `engine unreachable: ${e.cause?.code ?? e.message}`);
    }
    const text = await res.text();
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { error: text }; }
    if (!res.ok) throw new EngineError(res.status, json.error || `engine ${path}: HTTP ${res.status}`);
    return json;
  }

  get(path) { return this.call("GET", path); }
  post(path, body = {}) { return this.call("POST", path, body); }

  async refreshStatus() {
    try {
      this.status = await this.get("/status");
    } catch (e) {
      this.status = { state: "unreachable", detail: e.message, handles: [] };
    }
    return this.status;
  }
}
