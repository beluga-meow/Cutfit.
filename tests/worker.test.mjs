// Worker route tests. No network, no wrangler: fetch is stubbed and the KV/R2
// bindings are small in-memory fakes.

import test from "node:test";
import assert from "node:assert/strict";
import worker, { internals } from "../index.js";

const ORIGIN = "https://beluga-meow.github.io";
const DEVICE = "device-abc12345";

function makeKV() {
  const map = new Map();
  return {
    map,
    async get(key) {
      const entry = map.get(key);
      if (!entry) return null;
      if (entry.expires && entry.expires < Date.now()) {
        map.delete(key);
        return null;
      }
      return entry.value;
    },
    async put(key, value, opts) {
      map.set(key, { value, expires: opts?.expirationTtl ? Date.now() + opts.expirationTtl * 1000 : 0 });
    },
    async delete(key) {
      map.delete(key);
    }
  };
}

function makeR2() {
  const map = new Map();
  return {
    map,
    async put(key, value, opts) {
      map.set(key, { value, ...opts });
    },
    async get(key) {
      const entry = map.get(key);
      if (!entry) return null;
      return {
        body: new Blob([entry.value]).stream(),
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata
      };
    },
    async delete(key) {
      map.delete(key);
    },
    async list() {
      return { objects: [...map.entries()].map(([key, v]) => ({ key, customMetadata: v.customMetadata })), truncated: false };
    }
  };
}

function makeEnv(overrides = {}) {
  return {
    FAL_KEY: "test-key",
    ALLOWED_ORIGIN: ORIGIN,
    CREDITS: makeKV(),
    RESULTS: makeR2(),
    DAILY_CAP: "5",
    RESULT_TTL_SECONDS: "900",
    ...overrides
  };
}

const PNG_1PX =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const MASK =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function req(path, { method = "GET", body, origin = ORIGIN, device = DEVICE, headers = {} } = {}) {
  return new Request(`https://api.example.com${path}`, {
    method,
    headers: {
      ...(origin ? { Origin: origin } : {}),
      ...(device ? { "X-Device-Id": device } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...headers
    },
    body: body ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined
  });
}

/** Stub fal.ai: queue submit, status, result and image download. */
function stubFal({ status = "COMPLETED", failSubmit = false, pending = false, failStatus = false, nsfw = false } = {}) {
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input?.url || input);
    calls.push({ url, init });
    if (url.startsWith("https://queue.fal.run/") && init.method === "POST") {
      if (failSubmit) return new Response(JSON.stringify({ detail: "boom" }), { status: 500 });
      return new Response(JSON.stringify({ request_id: "req_12345678", queue_position: 0 }), { status: 200 });
    }
    if (url.endsWith("/status")) {
      const body = pending
        ? { status: "IN_PROGRESS" }
        : failStatus
          ? { status: "COMPLETED", error: "generation failed" }
          : { status };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    if (/\/requests\/req_12345678$/.test(url)) {
      if (nsfw) {
        return new Response(JSON.stringify({ images: [], has_nsfw_concepts: [true] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ images: [{ url: "https://fal.media/out.png", width: 1024, height: 1024 }], seed: 42 }),
        { status: 200 }
      );
    }
    if (url.startsWith("https://fal.media/")) {
      return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "Content-Type": "image/png" } });
    }
    return new Response("{}", { status: 404 });
  };
  return calls;
}

test.afterEach(() => {
  delete globalThis.fetch;
});

test("health reports configuration without leaking the key", async () => {
  const res = await worker.fetch(req("/api/health", { device: null, origin: null }), makeEnv());
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.hasFalKey, true);
  assert.equal(data.hasKV, true);
  assert.equal(data.model, internals.MODEL);
  assert.equal(JSON.stringify(data).includes("test-key"), false);
});

test("rejects unknown origins", async () => {
  const res = await worker.fetch(req("/api/health", { origin: "https://evil.example" }), makeEnv());
  assert.equal(res.status, 403);
});

test("preflight allows the configured origin", async () => {
  const res = await worker.fetch(req("/api/try-on", { method: "OPTIONS" }), makeEnv());
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.match(res.headers.get("Access-Control-Allow-Headers"), /X-Operation-Id/);
});

test("rejects a missing device id", async () => {
  const res = await worker.fetch(req("/api/try-on", { method: "POST", body: {}, device: null }), makeEnv());
  assert.equal(res.status, 400);
});

test("rejects a non-image payload", async () => {
  const res = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: "https://example.com/x.png", maskDataUrl: MASK, prompt: "a haircut please" } }),
    makeEnv()
  );
  assert.equal(res.status, 400);
  const data = await res.json();
  assert.match(data.error, /valid image/i);
});

test("rejects an oversized upload before parsing", async () => {
  const huge = "data:image/png;base64," + "A".repeat(15 * 1024 * 1024);
  const res = await worker.fetch(req("/api/try-on", { method: "POST", body: { imageDataUrl: huge, maskDataUrl: MASK } }), makeEnv());
  assert.equal(res.status, 413);
});

test("rejects an invalid seed", async () => {
  const res = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop", seed: -1 } }),
    makeEnv()
  );
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /seed/i);
});

test("happy path submits the inpaint model, stores the result and reports credits", async () => {
  const env = makeEnv();
  const calls = stubFal();
  const res = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop", seed: 7 } }),
    env
  );
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  assert.equal(data.request_id, "req_12345678");
  assert.equal(data.creditsLeft, internals.CREDIT_MAX - 1);
  assert.equal(data.model, internals.MODEL);

  const submit = calls.find((c) => c.init.method === "POST");
  const payload = JSON.parse(submit.init.body);
  assert.equal(payload.mask_url, MASK);
  assert.equal(payload.seed, 7);
  assert.equal(payload.strength, 0.93);
  assert.ok(submit.url.includes(internals.MODEL));

  const statusRes = await worker.fetch(req("/api/status?id=req_12345678"), env);
  const status = await statusRes.json();
  assert.equal(status.status, "COMPLETED");
  assert.match(status.imageUrl, /\/api\/result\/[a-f0-9]{32}\.png$/);
  assert.equal(status.stored, true);

  const img = await worker.fetch(req(status.imageUrl.replace("https://api.example.com", ""), { device: null, origin: null }), env);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get("Content-Type"), "image/png");
});

test("mask-less requests fall back to the legacy model for old pages", async () => {
  const calls = stubFal();
  const res = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, hairstyle: "Korean two-block" } }),
    makeEnv()
  );
  assert.equal(res.status, 200);
  const submit = calls.find((c) => c.init.method === "POST");
  assert.ok(submit.url.includes(internals.MODEL_LEGACY));
});

test("fal submit failure refunds the credit", async () => {
  const env = makeEnv();
  stubFal({ failSubmit: true });
  const res = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );
  assert.equal(res.status, 500);
  const data = await res.json();
  assert.equal(data.creditsLeft, internals.CREDIT_MAX);
});

test("credits run out and return 402", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  stubFal();
  // Start from an empty balance rather than firing ten requests, which would
  // hit the per-minute rate limiter first.
  await env.CREDITS.put(`credit:${DEVICE}`, JSON.stringify({ credits: 0, last: Date.now() }));

  const body = { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" };
  const blocked = await worker.fetch(req("/api/try-on", { method: "POST", body }), env);
  assert.equal(blocked.status, 402);
  assert.equal((await blocked.json()).code, "credits");

  const credits = await (await worker.fetch(req("/api/credits"), env)).json();
  assert.equal(credits.credits, 0);
});

test("per-minute rate limit returns 429 with Retry-After", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  stubFal();
  const body = { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" };
  let response;
  for (let i = 0; i < 8; i += 1) {
    response = await worker.fetch(req("/api/try-on", { method: "POST", body }), env);
    if (response.status === 429) break;
  }
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("Retry-After"), "60");
});

test("global daily cap stops spending", async () => {
  const env = makeEnv({ DAILY_CAP: "1" });
  stubFal();
  const body = { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" };
  const first = await worker.fetch(req("/api/try-on", { method: "POST", body }), env);
  assert.equal(first.status, 200);
  const second = await worker.fetch(req("/api/try-on", { method: "POST", body }), env);
  assert.equal(second.status, 503);
  assert.equal((await second.json()).code, "cap");
});

test("expired or unknown result keys return 410 / 404", async () => {
  const env = makeEnv();
  const missing = await worker.fetch(req(`/api/result/${"a".repeat(32)}.png`, { device: null, origin: null }), env);
  assert.equal(missing.status, 410);
  const bad = await worker.fetch(req("/api/result/../../etc/passwd", { device: null, origin: null }), env);
  assert.equal(bad.status, 404);
});

test("status rejects malformed ids and serves foreign jobs in shadow mode", async () => {
  const env = makeEnv();
  const bad = await worker.fetch(req("/api/status?id=abc"), env);
  assert.equal(bad.status, 400);

  env.CREDITS.map.set("job:req_12345678", { value: JSON.stringify({ device: "other-device-1" }) });
  stubFal();
  const foreign = await worker.fetch(req("/api/status?id=req_12345678", { device: DEVICE }), env);
  assert.equal(foreign.status, 200);
  assert.equal((await foreign.json()).status, "COMPLETED");
  const counted = env.CREDITS.map.get(`ownership:shadow:${new Date().toISOString().slice(0, 10)}`);
  assert.equal(counted.value, "1", "the mismatch is counted, not refused");
});

// TODO(Phase 2): restored, not deleted. This is the pre-shadow assertion from
// 54f0a2e; it is skipped only because Phase 1 serves foreign jobs on purpose.
// Phase 2 is defined in index.js: re-enable the 403 once ownership:shadow:<date>
// stays below 5 mismatches per day for 7 consecutive days, then drop the skip.
test(
  "status rejects a foreign job once ownership is enforced",
  { skip: "TODO(Phase 2): 403 is restored when the shadow counter stays below 5/day for 7 days" },
  async () => {
    const env = makeEnv();
    env.CREDITS.map.set("job:req_12345678", { value: JSON.stringify({ device: "other-device-1" }) });
    stubFal();
    const foreign = await worker.fetch(req("/api/status?id=req_12345678", { device: DEVICE }), env);
    assert.equal(foreign.status, 403);
  }
);

test("the ownership shadow counter is written once per job, not once per poll", async () => {
  const env = makeEnv();
  env.CREDITS.map.set("job:req_12345678", { value: JSON.stringify({ device: "other-device-1" }) });
  stubFal();
  for (let i = 0; i < 4; i += 1) {
    const res = await worker.fetch(req("/api/status?id=req_12345678", { device: DEVICE }), env);
    assert.equal(res.status, 200);
  }
  const day = new Date().toISOString().slice(0, 10);
  assert.equal(env.CREDITS.map.get(`ownership:shadow:${day}`).value, "1", "one job, one mismatch");
  const seen = env.CREDITS.map.get("ownership:seen:req_12345678");
  assert.ok(seen, "the claim key exists");
  assert.ok(seen.expires > Date.now(), "the claim expires with the job");
});

test("pending jobs report IN_PROGRESS", async () => {
  const env = makeEnv();
  stubFal({ pending: true });
  await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );
  const res = await worker.fetch(req("/api/status?id=req_12345678"), env);
  const data = await res.json();
  assert.equal(data.status, "IN_PROGRESS");
});

test("cron deletes expired previews", async () => {
  const env = makeEnv();
  await env.RESULTS.put("results/old.png", new Uint8Array([1]), { customMetadata: { expires: "1" } });
  await env.RESULTS.put("results/new.png", new Uint8Array([1]), { customMetadata: { expires: String(Date.now() + 60000) } });
  await worker.scheduled({}, env);
  assert.equal(env.RESULTS.map.has("results/old.png"), false);
  assert.equal(env.RESULTS.map.has("results/new.png"), true);
});

test("prompt sanitiser strips markup and control characters", () => {
  const cleaned = internals.sanitizePrompt('  <script>alert("x")</script>` back\\\\tick \u0007  ');
  assert.equal(/[<>`"\\]/.test(cleaned), false);
  assert.ok(cleaned.length <= 1400);
});

test("credit state refills over time and caps at the maximum", () => {
  const now = Date.now();
  const full = internals.creditState(null, now);
  assert.equal(full.credits, internals.CREDIT_MAX);

  const threeHoursLater = now + internals.CREDIT_INTERVAL_MS + 1000;
  const refilled = internals.creditState(JSON.stringify({ credits: 2, last: now }), threeHoursLater);
  assert.equal(refilled.credits, 3);

  const capped = internals.creditState(
    JSON.stringify({ credits: 9, last: now - 5 * internals.CREDIT_INTERVAL_MS }),
    now
  );
  assert.equal(capped.credits, internals.CREDIT_MAX);
});

test("analytics and log routes accept small payloads and reject huge ones", async () => {
  const env = makeEnv();
  const ok = await worker.fetch(req("/api/event", { method: "POST", body: { name: "boot" } }), env);
  assert.equal(ok.status, 200);
  const big = await worker.fetch(req("/api/event", { method: "POST", body: "x".repeat(3000) }), env);
  assert.equal(big.status, 413);
});

test("config advertises apiVersion 3 so the page knows the new routes exist", async () => {
  const res = await worker.fetch(req("/api/config", { device: null, origin: null }), makeEnv());
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.apiVersion, 3);
});

test("data-URL masks are used as-is when fal accepts them", async () => {
  const env = makeEnv();
  const calls = stubFal();
  const res = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  assert.equal(data.maskSource, "data-url");
  assert.equal(calls.filter((c) => c.init.method === "POST").length, 1);
  assert.equal([...env.RESULTS.map.keys()].filter((k) => k.startsWith("masks/")).length, 0);
});

test("a rejected mask data URL is hosted in R2 and retried once", async () => {
  const env = makeEnv();
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input?.url || input);
    calls.push({ url, init });
    if (url.startsWith("https://queue.fal.run/") && init.method === "POST") {
      const payload = JSON.parse(init.body);
      if (String(payload.mask_url).startsWith("data:")) {
        return new Response(
          JSON.stringify({ detail: [{ loc: ["body", "mask_url"], msg: "Input should be a valid URL" }] }),
          { status: 422 }
        );
      }
      return new Response(JSON.stringify({ request_id: "req_hosted1", queue_position: 0 }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };

  const res = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  assert.equal(data.maskSource, "r2");
  assert.equal(data.creditsLeft, internals.CREDIT_MAX - 1);

  const posts = calls.filter((c) => c.init.method === "POST");
  assert.equal(posts.length, 2);
  const hosted = JSON.parse(posts[1].init.body).mask_url;
  assert.match(hosted, /^https:\/\/api\.example\.com\/api\/mask\/[a-f0-9]{32}\.png$/);

  const keys = [...env.RESULTS.map.keys()].filter((k) => k.startsWith("masks/"));
  assert.equal(keys.length, 1);
  const entry = env.RESULTS.map.get(keys[0]);
  assert.equal(entry.httpMetadata.contentType, "image/png");
  assert.ok(Number(entry.customMetadata.expires) > Date.now());

  const served = await worker.fetch(req(`/api/mask/${keys[0].slice("masks/".length)}`, { device: null, origin: null }), env);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("Content-Type"), "image/png");
});

test("a mask rejection with no R2 binding still refunds and reports cleanly", async () => {
  const env = makeEnv({ RESULTS: undefined });
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input?.url || input);
    if (url.startsWith("https://queue.fal.run/") && init.method === "POST") {
      return new Response(JSON.stringify({ detail: "bad mask" }), { status: 422 });
    }
    return new Response("{}", { status: 404 });
  };
  const res = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );
  assert.equal(res.status, 422);
  assert.equal((await res.json()).creditsLeft, internals.CREDIT_MAX);
});

test("cron deletes expired masks as well as results", async () => {
  const env = makeEnv();
  await env.RESULTS.put("masks/old.png", new Uint8Array([1]), { customMetadata: { expires: "1" } });
  await env.RESULTS.put("masks/new.png", new Uint8Array([1]), { customMetadata: { expires: String(Date.now() + 60000) } });
  await worker.scheduled({}, env);
  assert.equal(env.RESULTS.map.has("masks/old.png"), false);
  assert.equal(env.RESULTS.map.has("masks/new.png"), true);
});

test("unknown mask keys are gone, not listed", async () => {
  const env = makeEnv();
  const missing = await worker.fetch(req(`/api/mask/${"b".repeat(32)}.png`, { device: null, origin: null }), env);
  assert.equal(missing.status, 410);
  const traversal = await worker.fetch(req("/api/mask/../../x", { device: null, origin: null }), env);
  assert.equal(traversal.status, 404);
});

// ------------------------------------- regression: the Error 1101 shutdown
//
// Production answered every request, including OPTIONS, with 500 / 1101 and
// "TypeError: Callback returned incorrect type; expected 'Promise'". That is the
// runtime saying the fetch handler did not hand back a Promise resolving to a
// Response. These tests pin the contract so the Worker can never regress to it.

test("fetch is an async function and every request settles to a Response", async () => {
  assert.equal(worker.fetch.constructor.name, "AsyncFunction", "fetch must be async");

  const env = makeEnv();
  const requests = [
    req("/api/health", { device: null, origin: null }),
    req("/api/config", { device: null, origin: null }),
    req("/api/try-on", { method: "OPTIONS" }),
    req("/api/try-on", { method: "POST", body: "not json at all" }),
    req("/api/status?id=abc"),
    req("/nope", { device: null, origin: null }),
    req(`/api/result/${"d".repeat(32)}.png`, { device: null, origin: null })
  ];

  for (const request of requests) {
    const pending = worker.fetch(request, env);
    assert.ok(pending instanceof Promise, `fetch(${request.url}) must return a Promise`);
    const res = await pending;
    assert.ok(res instanceof Response, `fetch(${request.url}) must resolve to a Response`);
    assert.ok(res.status < 500, `fetch(${request.url}) answered ${res.status}`);
  }
});

test("a thrown error inside the handler returns JSON 500 with a CORS header", async () => {
  const env = makeEnv();
  Object.defineProperty(env, "ALLOWED_ORIGIN", {
    get() {
      throw new Error("env is broken");
    }
  });

  const logged = [];
  const original = console.error;
  console.error = (...args) => logged.push(args.join(" "));
  let res;
  try {
    res = await worker.fetch(req("/api/credits"), env);
  } finally {
    console.error = original;
  }

  assert.equal(res.status, 500, "no Error 1101: the handler still answers");
  assert.equal(res.headers.get("Content-Type"), "application/json; charset=utf-8");
  const data = await res.json();
  assert.equal(data.code, "worker");
  assert.equal(JSON.stringify(data).includes("env is broken"), false, "internals stay out of the response");
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*", "an unknown origin falls back to *");
  assert.equal(logged.length, 1);
  assert.match(logged[0], /env is broken/);
});

test("/api/health still answers 200 when KV, R2 and FAL_KEY are all absent", async () => {
  const res = await worker.fetch(req("/api/health", { device: null, origin: null }), { ALLOWED_ORIGIN: ORIGIN });
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.hasKV, false);
  assert.equal(data.hasR2, false);
  assert.equal(data.hasFalKey, false);
});

test("a missing R2 binding is reported, not silently ignored", async () => {
  const env = makeEnv({ RESULTS: undefined });

  const result = await worker.fetch(req(`/api/result/${"e".repeat(32)}.png`, { device: null, origin: null }), env);
  assert.equal(result.status, 503);
  assert.match((await result.json()).error, /storage is not configured/i);

  const mask = await worker.fetch(req(`/api/mask/${"e".repeat(32)}.png`, { device: null, origin: null }), env);
  assert.equal(mask.status, 503);
});

test("without R2 a finished preview falls back to the fal URL and says so", async () => {
  const env = makeEnv({ RESULTS: undefined });
  stubFal();

  const start = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, prompt: "Give me a textured crop" } }),
    env
  );
  assert.equal(start.status, 200);

  const status = await (await worker.fetch(req("/api/status?id=req_12345678"), env)).json();
  assert.equal(status.status, "COMPLETED");
  assert.equal(status.stored, false);
  assert.equal(status.imageUrl, "https://fal.media/out.png");
});

test("a failed job refunds once no matter how often it is polled", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  stubFal({ failStatus: true });
  const start = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );
  assert.equal(start.status, 200);
  const afterStart = await (await worker.fetch(req("/api/credits"), env)).json();
  assert.equal(afterStart.credits, internals.CREDIT_MAX - 1, "one credit is taken up front");

  for (let i = 0; i < 3; i += 1) {
    const poll = await (await worker.fetch(req("/api/status?id=req_12345678"), env)).json();
    assert.equal(poll.status, "FAILED");
  }

  const afterPolls = await (await worker.fetch(req("/api/credits"), env)).json();
  assert.equal(afterPolls.credits, internals.CREDIT_MAX, "replaying the poll must not mint credits");
});

test("an NSFW-blocked job refunds once no matter how often it is polled", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  stubFal({ nsfw: true });
  await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );

  const first = await (await worker.fetch(req("/api/status?id=req_12345678"), env)).json();
  assert.equal(first.code, "nsfw");
  await worker.fetch(req("/api/status?id=req_12345678"), env);

  const credits = await (await worker.fetch(req("/api/credits"), env)).json();
  assert.equal(credits.credits, internals.CREDIT_MAX);
});

test("/api/health and / answer only GET and HEAD", async () => {
  const env = makeEnv();

  for (const path of ["/api/health", "/"]) {
    const head = await worker.fetch(req(path, { method: "HEAD", device: null, origin: null }), env);
    assert.equal(head.status, 200, `HEAD ${path}`);

    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await worker.fetch(req(path, { method, device: null, origin: null }), env);
      assert.equal(res.status, 405, `${method} ${path}`);
      assert.equal(res.headers.get("Allow"), "GET, HEAD");
      assert.equal((await res.json()).code, "method");
    }
  }
});

test("scheduled returns a Promise and never rejects", async () => {
  const empty = worker.scheduled({}, {});
  assert.ok(empty instanceof Promise);
  await empty;

  const env = makeEnv({
    RESULTS: {
      async list() {
        throw new Error("R2 is down");
      }
    }
  });
  const original = console.error;
  console.error = () => {};
  try {
    await worker.scheduled({ cron: "*/15 * * * *" }, env);
  } finally {
    console.error = original;
  }
});

// ------------------------------------- P-01: strict credit KV handling
// A charge that silently failed used to run a generation unpaid, and an
// unreadable balance used to be read as a full one.

test("a KV read failure refuses the generation instead of granting a free one", async () => {
  const env = makeEnv({
    CREDITS: {
      async get() { throw new Error("KV read is down"); },
      async put() { throw new Error("KV write is down"); }
    }
  });
  const calls = stubFal();
  const res = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );
  assert.equal(res.status, 503);
  assert.equal((await res.json()).code, "storage");
  assert.equal(
    calls.filter((c) => c.url.startsWith("https://queue.fal.run/") && c.init.method === "POST").length,
    0,
    "nothing is billed without a charge"
  );
});

test("a KV write failure on the charge refuses the generation before fal is called", async () => {
  const kv = makeKV();
  const realPut = kv.put.bind(kv);
  kv.put = async (key, value, opts) => {
    if (key.startsWith("credit:")) throw new Error("KV write is down");
    return realPut(key, value, opts);
  };
  const env = makeEnv({ CREDITS: kv });
  const calls = stubFal();
  const res = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );
  assert.equal(res.status, 503);
  assert.equal((await res.json()).code, "storage");
  assert.equal(calls.filter((c) => c.url.startsWith("https://queue.fal.run/") && c.init.method === "POST").length, 0);
});

test("a refund write failure still answers JSON and reports the un-refunded balance", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  const kv = env.CREDITS;
  const realPut = kv.put.bind(kv);
  let creditWrites = 0;
  kv.put = async (key, value, opts) => {
    if (key.startsWith("credit:")) {
      creditWrites += 1;
      if (creditWrites > 1) throw new Error("KV write is down");
    }
    return realPut(key, value, opts);
  };
  stubFal({ failSubmit: true });

  const original = console.log;
  console.log = () => {};
  let res;
  try {
    res = await worker.fetch(
      req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
      env
    );
  } finally {
    console.log = original;
  }

  assert.equal(res.status, 500);
  const data = await res.json();
  assert.equal(data.code, "fal");
  assert.equal(data.creditsLeft, internals.CREDIT_MAX);
});

// ------------------------------- P-02: a job that cannot be recorded is refunded

test("a job record that cannot be written refunds the credit once and answers 503", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  const kv = env.CREDITS;
  const realPut = kv.put.bind(kv);
  kv.put = async (key, value, opts) => {
    if (key.startsWith("job:")) throw new Error("KV write is down");
    return realPut(key, value, opts);
  };
  stubFal();
  const body = { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" };

  const original = console.log;
  console.log = () => {};
  let res;
  try {
    res = await worker.fetch(req("/api/try-on", { method: "POST", body }), env);
  } finally {
    console.log = original;
  }

  assert.equal(res.status, 503);
  const data = await res.json();
  assert.equal(data.code, "storage");
  assert.equal(data.creditsLeft, internals.CREDIT_MAX);
  assert.equal([...kv.map.keys()].filter((k) => k.startsWith("refund:jobwrite-fail:")).length, 1);
  assert.equal([...kv.map.keys()].filter((k) => k.startsWith("job:")).length, 0);

  const credits = await (await worker.fetch(req("/api/credits"), env)).json();
  assert.equal(credits.credits, internals.CREDIT_MAX);
});

test("a failed submit refunds through the at-most-once claim", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  stubFal({ failSubmit: true });
  const res = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );
  assert.equal(res.status, 500);
  assert.equal([...env.CREDITS.map.keys()].filter((k) => k.startsWith("refund:submit-fail:")).length, 1);
  const credits = await (await worker.fetch(req("/api/credits"), env)).json();
  assert.equal(credits.credits, internals.CREDIT_MAX);
});

// ------------------------------------- P-03: replay and at-most-once refunds

test("the same operation id charges once and replays the first job", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  const calls = stubFal();
  const body = { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" };
  const headers = { "X-Operation-Id": "operation-abc123" };

  const first = await worker.fetch(req("/api/try-on", { method: "POST", body, headers }), env);
  const firstData = await first.json();
  assert.equal(first.status, 200, JSON.stringify(firstData));

  const second = await worker.fetch(req("/api/try-on", { method: "POST", body, headers }), env);
  const secondData = await second.json();
  assert.equal(second.status, 200, JSON.stringify(secondData));
  assert.equal(secondData.request_id, firstData.request_id);
  assert.equal(secondData.replayed, true);

  assert.equal(
    calls.filter((c) => c.url.startsWith("https://queue.fal.run/") && c.init.method === "POST").length,
    1,
    "a replay must not submit a second job"
  );
  const credits = await (await worker.fetch(req("/api/credits"), env)).json();
  assert.equal(credits.credits, internals.CREDIT_MAX - 1);
});

test("the operation id is also read from the body", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  stubFal();
  const body = { operationId: "body-op-abcdefgh", imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" };
  const first = await worker.fetch(req("/api/try-on", { method: "POST", body }), env);
  const second = await worker.fetch(req("/api/try-on", { method: "POST", body }), env);
  assert.equal((await second.json()).request_id, (await first.json()).request_id);
});

test("a refund claim that cannot be written leaves the credit charged", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  stubFal({ failStatus: true });
  const start = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );
  assert.equal(start.status, 200);

  const kv = env.CREDITS;
  const realPut = kv.put.bind(kv);
  kv.put = async (key, value, opts) => {
    if (key.startsWith("refund:")) throw new Error("KV write is down");
    return realPut(key, value, opts);
  };

  const original = console.log;
  console.log = () => {};
  let poll;
  try {
    poll = await worker.fetch(req("/api/status?id=req_12345678"), env);
  } finally {
    console.log = original;
  }
  assert.equal((await poll.json()).status, "FAILED");

  const credits = await (await worker.fetch(req("/api/credits"), env)).json();
  assert.equal(credits.credits, internals.CREDIT_MAX - 1, "no claim, no refund: under-refunding is preferred");
});

// ------------------------------------- P-04: device resolution and shadow ownership

test("a device id in the body is accepted when the header is missing", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  stubFal();
  const payload = JSON.stringify({
    deviceId: DEVICE,
    imageDataUrl: PNG_1PX,
    maskDataUrl: MASK,
    prompt: "Give me a textured crop"
  });
  const res = await worker.fetch(
    req("/api/try-on", {
      method: "POST",
      device: null,
      body: payload,
      // This test is about the missing X-Device-Id header. A browser always
      // sends Content-Length for a string body, and the device guard treats an
      // absent length as an unknown-size (chunked) upload.
      headers: { "Content-Length": String(payload.length) }
    }),
    env
  );
  assert.equal(res.status, 200);
  const credits = await (await worker.fetch(req("/api/credits"), env)).json();
  assert.equal(credits.credits, internals.CREDIT_MAX - 1);
});

test("a device id in the query is accepted for credit reads", async () => {
  const env = makeEnv();
  const fromQuery = await worker.fetch(req(`/api/credits?deviceId=${DEVICE}`, { device: null }), env);
  assert.equal(fromQuery.status, 200);
  assert.equal((await fromQuery.json()).credits, internals.CREDIT_MAX);

  const none = await worker.fetch(req("/api/credits", { device: null }), env);
  assert.equal(none.status, 400);
});

// ------------------------------- P-05: quota is spent only by accepted requests

test("a rejected request does not consume rate-limit capacity", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  stubFal();
  const bad = { imageDataUrl: "https://example.com/x.png", prompt: "Give me a textured crop" };
  for (let i = 0; i < 7; i += 1) {
    const res = await worker.fetch(req("/api/try-on", { method: "POST", body: bad }), env);
    assert.equal(res.status, 400);
  }
  const counterKeys = [...env.CREDITS.map.keys()].filter((k) => k.startsWith("rl:") || k.startsWith("spend:"));
  assert.deepEqual(counterKeys, [], "a 400 must not spend a slot");
});

// G-1 restores the original behaviour: the balance is read before the attempt
// counters, so a 402 costs nothing. Un-skipped, not rewritten.
test("a request with no credits left does not consume rate-limit capacity", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  stubFal();
  await env.CREDITS.put(`credit:${DEVICE}`, JSON.stringify({ credits: 0, last: Date.now() }));
  const res = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );
  assert.equal(res.status, 402);
  const counterKeys = [...env.CREDITS.map.keys()].filter((k) => k.startsWith("rl:") || k.startsWith("spend:"));
  assert.deepEqual(counterKeys, []);
});

test("a 402 leaves both rate-limit counters untouched", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  stubFal();
  await env.CREDITS.put(`credit:${DEVICE}`, JSON.stringify({ credits: 0, last: Date.now() }));
  const body = { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" };

  for (let i = 0; i < 3; i += 1) {
    const res = await worker.fetch(req("/api/try-on", { method: "POST", body }), env);
    assert.equal(res.status, 402);
  }

  const counters = [...env.CREDITS.map.keys()].filter((k) => k.startsWith("rl:") || k.startsWith("spend:"));
  assert.deepEqual(counters, [], "three refused taps must not burn an attempt");
});

test("a failed submit does not count against the daily spending cap", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  stubFal({ failSubmit: true });
  await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );
  assert.equal(env.CREDITS.map.has(`spend:${new Date().toISOString().slice(0, 10)}`), false);
});

test("an accepted request spends one slot in each counter", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  stubFal();
  const res = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );
  assert.equal(res.status, 200);

  const day = new Date().toISOString().slice(0, 10);
  assert.equal(env.CREDITS.map.get(`spend:${day}`).value, "1");
  assert.equal(env.CREDITS.map.get(`rl:d:unknown:${day}`).value, "1");
  const minuteKeys = [...env.CREDITS.map.keys()].filter((k) => k.startsWith("rl:m:unknown:"));
  assert.equal(minuteKeys.length, 1);
});

// ------------------------------------- P-07: Turnstile needs an explicit switch

test("the config advertises Turnstile, never the secret, and stays inactive by default", async () => {
  const env = makeEnv({ DAILY_CAP: "999", TURNSTILE_SECRET: "secret-value", TURNSTILE_SITE_KEY: "site-key" });
  const res = await worker.fetch(req("/api/config", { device: null, origin: null }), env);
  const data = await res.json();
  assert.equal(data.turnstileSiteKey, "site-key");
  assert.deepEqual(data.turnstile, { siteKey: "site-key", configured: true, enforce: false, active: false });
  assert.equal(JSON.stringify(data).includes("secret-value"), false);

  stubFal();
  const tryOn = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );
  assert.equal(tryOn.status, 200, "a configured but not enforcing deployment never blocks");
});

test("a secret without a site key is still not enforcing", async () => {
  const env = makeEnv({ TURNSTILE_SECRET: "secret-value", TURNSTILE_ENFORCE: "true" });
  const data = await (await worker.fetch(req("/api/config", { device: null, origin: null }), env)).json();
  assert.equal(data.turnstile.configured, false);
  assert.equal(data.turnstile.active, false);
});

test("an enforcing deployment needs a fresh token and never leaks the secret", async () => {
  const env = makeEnv({
    DAILY_CAP: "999",
    TURNSTILE_SECRET: "secret-value",
    TURNSTILE_SITE_KEY: "site-key",
    TURNSTILE_ENFORCE: "true"
  });
  const calls = stubFal();
  const falFetchImpl = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input?.url || input);
    if (url.startsWith("https://challenges.cloudflare.com/")) {
      calls.push({ url, init });
      const token = init.body && typeof init.body.get === "function" ? String(init.body.get("response") || "") : "";
      const ok = token === "fresh-token";
      return new Response(
        JSON.stringify(ok ? { success: true } : { success: false, "error-codes": ["timeout-or-duplicate"] }),
        { status: 200 }
      );
    }
    return falFetchImpl(input, init);
  };

  const body = { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" };

  const missing = await worker.fetch(req("/api/try-on", { method: "POST", body }), env);
  assert.equal(missing.status, 403);
  assert.equal((await missing.json()).code, "turnstile");
  assert.equal(
    calls.filter((c) => c.url.startsWith("https://queue.fal.run/") && c.init.method === "POST").length,
    0,
    "a rejected challenge never reaches fal"
  );

  const stale = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { ...body, turnstile: "stale-token" } }),
    env
  );
  assert.equal(stale.status, 403);
  const staleBody = await stale.text();
  assert.equal(staleBody.includes("secret-value"), false, "the secret stays server-side");
  assert.match(staleBody, /spam check failed/i);

  const accepted = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { ...body, turnstile: "fresh-token" } }),
    env
  );
  assert.equal(accepted.status, 200);
  assert.equal(calls.filter((c) => c.url.startsWith("https://challenges.cloudflare.com/")).length, 2);
});

// ------------------------------------- F-1: a failed refund read is not a refund

test("a refund read failure leaves the stored balance untouched", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  const kv = env.CREDITS;
  const realGet = kv.get.bind(kv);
  const realPut = kv.put.bind(kv);
  let creditReadsFail = false;
  let creditWrites = 0;
  kv.get = async (key) => {
    if (creditReadsFail && key.startsWith("credit:")) throw new Error("KV read is down");
    return realGet(key);
  };
  kv.put = async (key, value, opts) => {
    if (key.startsWith("credit:")) creditWrites += 1;
    return realPut(key, value, opts);
  };

  stubFal({ failStatus: true });
  const start = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );
  assert.equal(start.status, 200);

  const charged = kv.map.get(`credit:${DEVICE}`).value;
  assert.equal(JSON.parse(charged).credits, internals.CREDIT_MAX - 1);
  creditWrites = 0;

  const original = console.log;
  console.log = () => {};
  let poll;
  try {
    creditReadsFail = true;
    poll = await worker.fetch(req("/api/status?id=req_12345678"), env);
  } finally {
    creditReadsFail = false;
    console.log = original;
  }

  assert.equal((await poll.json()).status, "FAILED");
  assert.equal(kv.map.get(`credit:${DEVICE}`).value, charged, "the stored balance is byte-identical to the seed");
  assert.equal(creditWrites, 0, "an unreadable balance is never overwritten");
});

// ----------------------- F-2: a claim that cannot be read must not refund again

test("a claim read failure does not refund", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  const kv = env.CREDITS;
  const realGet = kv.get.bind(kv);
  const realPut = kv.put.bind(kv);
  let claimReadsFail = false;
  let creditWrites = 0;
  kv.get = async (key) => {
    if (claimReadsFail && key.startsWith("refund:")) throw new Error("KV read is down");
    return realGet(key);
  };
  kv.put = async (key, value, opts) => {
    if (key.startsWith("credit:")) creditWrites += 1;
    return realPut(key, value, opts);
  };

  stubFal({ failStatus: true });
  const start = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );
  assert.equal(start.status, 200);

  const charged = kv.map.get(`credit:${DEVICE}`).value;
  // The claim already exists: an earlier poll refunded this job.
  await realPut("refund:req_12345678", "1", { expirationTtl: 3600 });
  creditWrites = 0;

  const original = console.log;
  console.log = () => {};
  let poll;
  try {
    claimReadsFail = true;
    poll = await worker.fetch(req("/api/status?id=req_12345678"), env);
  } finally {
    claimReadsFail = false;
    console.log = original;
  }

  assert.equal((await poll.json()).status, "FAILED");
  assert.equal(kv.map.get(`credit:${DEVICE}`).value, charged, "the balance is unchanged");
  assert.equal(creditWrites, 0, "no put is issued and no refund happens");
  assert.equal(kv.map.get("refund:req_12345678").value, "1", "the existing claim is not rewritten");
});

// ---------------------- F-4: attempts are counted up front, spending is not

test("the rate-limit counters are incremented before the work starts", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  const kv = env.CREDITS;
  let rateCountersAtSubmit = null;
  let spendAtSubmit = null;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input?.url || input);
    if (url.startsWith("https://queue.fal.run/") && init.method === "POST") {
      rateCountersAtSubmit = [...kv.map.keys()].filter((k) => k.startsWith("rl:")).sort();
      spendAtSubmit = kv.map.has(`spend:${new Date().toISOString().slice(0, 10)}`);
      return new Response(JSON.stringify({ request_id: "req_12345678", queue_position: 0 }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };

  const res = await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );
  assert.equal(res.status, 200);
  assert.equal(rateCountersAtSubmit.length, 2, "both attempt counters exist before fal is called");
  assert.ok(rateCountersAtSubmit.some((k) => k.startsWith("rl:m:")));
  assert.ok(rateCountersAtSubmit.some((k) => k.startsWith("rl:d:")));
  assert.equal(spendAtSubmit, false, "spending is counted only after the job record exists");
});

test("a burst of concurrent requests sees the same stale count and is refused", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  const kv = env.CREDITS;
  const realGet = kv.get.bind(kv);
  // A fixed count at the limit is what every request in an in-flight burst
  // reads from KV; the increment must already have happened for each of them.
  kv.get = async (key) => {
    if (key.startsWith("rl:m:")) return String(internals.PER_MINUTE_LIMIT);
    return realGet(key);
  };
  const calls = stubFal();
  const body = { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" };
  const results = await Promise.all(
    Array.from({ length: 12 }, () => worker.fetch(req("/api/try-on", { method: "POST", body }), env))
  );

  assert.equal(results.filter((r) => r.status === 429).length, 12, "every attempt over the limit is refused");
  assert.ok(
    results.filter((r) => r.status !== 429).length <= internals.PER_MINUTE_LIMIT,
    "at most PER_MINUTE_LIMIT requests may reach fal"
  );
  assert.equal(
    calls.filter((c) => c.url.startsWith("https://queue.fal.run/") && c.init.method === "POST").length,
    0,
    "no request over the limit is billed"
  );
});

test("a failed submit still counts as a rate-limit attempt but not as spending", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  stubFal({ failSubmit: true });
  await worker.fetch(
    req("/api/try-on", { method: "POST", body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" } }),
    env
  );

  const day = new Date().toISOString().slice(0, 10);
  assert.equal(env.CREDITS.map.get(`rl:d:unknown:${day}`).value, "1", "the attempt is counted");
  const minuteKeys = [...env.CREDITS.map.keys()].filter((k) => k.startsWith("rl:m:unknown:"));
  assert.equal(minuteKeys.length, 1, "the attempt is counted per minute");
  assert.equal(env.CREDITS.map.has(`spend:${day}`), false, "a failed submit never consumes the daily budget");
});

// ------------------- F-6: an operation id is a capability for one device only

test("an operation id from another device does not replay that device's job", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  const calls = stubFal();
  const body = { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" };
  const headers = { "X-Operation-Id": "shared-operation-1" };

  const first = await worker.fetch(req("/api/try-on", { method: "POST", body, headers }), env);
  assert.equal(first.status, 200, JSON.stringify(await first.clone().json()));

  const second = await worker.fetch(
    req("/api/try-on", { method: "POST", body, headers, device: "device-other-1234" }),
    env
  );
  assert.equal(second.status, 200, "another device is served, never refused");
  const secondData = await second.json();
  assert.equal(secondData.replayed, undefined, "the stored reply is not handed to another device");
  assert.equal(
    calls.filter((c) => c.url.startsWith("https://queue.fal.run/") && c.init.method === "POST").length,
    2,
    "the second device gets its own job"
  );
});

// ------------------- F-7: a device-less oversized body is refused unread

test("a device-less oversized request is rejected before the body is parsed", async () => {
  const payload = JSON.stringify({
    imageDataUrl: "data:image/png;base64," + "A".repeat(70000),
    prompt: "Give me a textured crop"
  });

  const request = req("/api/try-on", {
    method: "POST",
    device: null,
    body: payload,
    headers: { "Content-Length": String(payload.length) }
  });
  const calls = stubFal();
  const res = await worker.fetch(request, makeEnv());

  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "device");
  assert.equal(request.bodyUsed, false, "the body is never read");
  assert.equal(calls.length, 0, "nothing reaches fal");

  // A request that does carry a device id is unaffected: same body, same limit.
  const withDevice = req("/api/try-on", {
    method: "POST",
    body: payload,
    headers: { "Content-Length": String(payload.length) }
  });
  const calls2 = stubFal();
  const accepted = await worker.fetch(withDevice, makeEnv({ DAILY_CAP: "999" }));
  assert.equal(accepted.status, 200, "an authenticated upload is still read and accepted");
  assert.equal(calls2.filter((c) => c.url.startsWith("https://queue.fal.run/") && c.init.method === "POST").length, 1);
});

// ------------------- F-8: the operation record may not outlive the job record

test("the operation record does not outlive the job record", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  const kv = env.CREDITS;
  const ttls = new Map();
  const realPut = kv.put.bind(kv);
  kv.put = async (key, value, opts) => {
    ttls.set(key, opts?.expirationTtl);
    return realPut(key, value, opts);
  };
  stubFal();

  const res = await worker.fetch(
    req("/api/try-on", {
      method: "POST",
      body: { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" },
      headers: { "X-Operation-Id": "ttl-operation-1" }
    }),
    env
  );
  assert.equal(res.status, 200);

  assert.equal(ttls.get(`op:${DEVICE}:ttl-operation-1`), ttls.get("job:req_12345678"), "one constant, one lifetime");
  assert.equal(ttls.get(`op:${DEVICE}:ttl-operation-1`), 3600);
});

// ------------------- G-2: the operation record is keyed per device

test("two devices using the same operation id each get their own job and neither overwrites the other's record", async () => {
  const env = makeEnv({ DAILY_CAP: "999" });
  const submits = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input?.url || input);
    if (url.startsWith("https://queue.fal.run/") && init.method === "POST") {
      submits.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ request_id: `req_device${submits.length}0000000`, queue_position: 0 }), {
        status: 200
      });
    }
    return new Response("{}", { status: 404 });
  };
  const body = { imageDataUrl: PNG_1PX, maskDataUrl: MASK, prompt: "Give me a textured crop" };
  const headers = { "X-Operation-Id": "shared-operation-2" };

  const first = await worker.fetch(req("/api/try-on", { method: "POST", body, headers }), env);
  const firstData = await first.json();
  assert.equal(first.status, 200, JSON.stringify(firstData));

  const second = await worker.fetch(
    req("/api/try-on", { method: "POST", body, headers, device: "device-other-1234" }),
    env
  );
  const secondData = await second.json();
  assert.equal(second.status, 200, JSON.stringify(secondData));

  assert.notEqual(firstData.request_id, secondData.request_id, "each device gets its own job");
  assert.equal(secondData.replayed, undefined, "the second device is never handed the first's reply");
  assert.equal(env.CREDITS.map.has(`op:${DEVICE}:shared-operation-2`), true);
  assert.equal(env.CREDITS.map.has("op:device-other-1234:shared-operation-2"), true);
  assert.equal(env.CREDITS.map.has("op:shared-operation-2"), false, "no un-namespaced key exists");

  // The first device's retry still replays its own job, not the second's.
  const retry = await worker.fetch(req("/api/try-on", { method: "POST", body, headers }), env);
  const retryData = await retry.json();
  assert.equal(retryData.replayed, true);
  assert.equal(retryData.request_id, firstData.request_id);
  assert.equal(submits.length, 2, "the retry submits nothing new");
});

// ------------------- G-3: a chunked device-less body is refused unread

test("a device-less request with no Content-Length is rejected before the body is parsed", async () => {
  const payload = JSON.stringify({
    imageDataUrl: "data:image/png;base64," + "A".repeat(70000),
    prompt: "Give me a textured crop"
  });
  const request = req("/api/try-on", { method: "POST", device: null, body: payload });
  assert.equal(request.headers.get("Content-Length"), null, "the test really sends no length");

  const calls = stubFal();
  const res = await worker.fetch(request, makeEnv());

  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "device");
  assert.equal(request.bodyUsed, false, "the body is never read");
  assert.equal(calls.length, 0, "nothing reaches fal");
});
