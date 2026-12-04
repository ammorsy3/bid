import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  sendAuthEmail,
  sendEmail,
  __resetEmailTransportForTests,
} from "../server/lib/email-transport";

const ENV_KEYS = ["RESEND_API_KEY"] as const;
const savedEnv: Record<string, string | undefined> = {};

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  __resetEmailTransportForTests();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Resend sending", () => {
  beforeEach(() => {
    process.env.RESEND_API_KEY = "re_test";
  });

  it("sends auth email from the auth subdomain with reply-to and tag", async () => {
    fetchMock.mockResolvedValueOnce(json(200, { id: "abc" }));
    await expect(sendAuthEmail("a@example.com", "Code", "<p>1234</p>")).resolves.toBe(true);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.resend.com/emails");
    expect(init.headers.Authorization).toBe("Bearer re_test");
    expect(init.headers["Idempotency-Key"]).toBeTruthy();
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({
      from: "Bid <no-reply@auth.bidapp.sa>",
      to: ["a@example.com"],
      reply_to: "info@bidapp.sa",
      subject: "Code",
      html: "<p>1234</p>",
      tags: [{ name: "stream", value: "auth" }],
    });
  });

  it("sends notifications from the mail subdomain", async () => {
    fetchMock.mockResolvedValueOnce(json(200, { id: "abc" }));
    await sendEmail(["a@example.com", "b@example.com"], "Hi", "<p>x</p>");
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.from).toBe("Bid <info@mail.bidapp.sa>");
    expect(body.to).toEqual(["a@example.com", "b@example.com"]);
    expect(body.tags).toEqual([{ name: "stream", value: "notification" }]);
  });

  it("retries a rate-limit 429 with the same idempotency key", async () => {
    fetchMock
      .mockResolvedValueOnce(json(429, { name: "rate_limit_exceeded" }, { "retry-after": "0.01" }))
      .mockResolvedValueOnce(json(200, { id: "abc" }));
    await expect(sendAuthEmail("a@example.com", "Code", "x")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1].headers["Idempotency-Key"]).toBe(
      fetchMock.mock.calls[1][1].headers["Idempotency-Key"],
    );
  });

  it("does not retry a quota or validation error", async () => {
    fetchMock.mockResolvedValueOnce(json(429, { name: "daily_quota_exceeded" }));
    await expect(sendAuthEmail("a@example.com", "Code", "x")).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(json(403, { name: "validation_error", message: "domain is not verified" }));
    await expect(sendEmail("a@example.com", "Hi", "x")).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("gives up after 3 attempts on a server error", async () => {
    fetchMock.mockResolvedValue(json(503, { name: "service_unavailable" }, { "retry-after": "0.01" }));
    await expect(sendAuthEmail("a@example.com", "Code", "x")).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("spaces out a burst of notifications to stay under 10 per second", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () => json(200, { id: "x" }));
    const sends = Array.from({ length: 16 }, (_, i) => sendEmail(`v${i}@example.com`, "New tender", "x"));

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock.mock.calls.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(10);
    await vi.advanceTimersByTimeAsync(2000);
    await expect(Promise.all(sends)).resolves.toEqual(Array(16).fill(true));
  });
});

describe("missing key", () => {
  it("skips sending and returns false when RESEND_API_KEY is not set", async () => {
    await expect(sendEmail("a@example.com", "Hi", "x")).resolves.toBe(false);
    await expect(sendAuthEmail("a@example.com", "Code", "x")).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
