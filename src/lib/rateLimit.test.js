import { describe, it, expect } from "vitest";
import { CHAT_LIMIT, chatLimitStatus, RateLimitError, limitMessage } from "./rateLimit.js";

const now = Date.UTC(2026, 11, 6, 22, 0, 0);

describe("chatLimitStatus (mirrors allow() in functions/index.js)", () => {
  it("no counter yet: not limited", () => {
    expect(chatLimitStatus(undefined, now)).toEqual({ limited: false, resetAt: null });
  });
  it("under the limit: not limited", () => {
    expect(chatLimitStatus({ count: CHAT_LIMIT.max - 1, start: now - 1000 }, now).limited).toBe(false);
  });
  it("at the limit: the next message would be removed", () => {
    const s = chatLimitStatus({ count: CHAT_LIMIT.max, start: now - 60_000 }, now);
    expect(s.limited).toBe(true);
    expect(s.resetAt).toBe(now - 60_000 + CHAT_LIMIT.windowSec * 1000);
  });
  it("over the limit but the window has passed: not limited", () => {
    expect(chatLimitStatus({ count: 500, start: now - CHAT_LIMIT.windowSec * 1000 - 1 }, now).limited).toBe(false);
  });
  it("garbage data never blocks sending", () => {
    expect(chatLimitStatus({ count: "x", start: null }, now).limited).toBe(false);
  });
});

describe("limitMessage", () => {
  it("names the limit and when sending works again", () => {
    const msg = limitMessage(new RateLimitError(Date.UTC(2026, 11, 6, 22, 42)));
    expect(msg).toMatch(/120 chat messages an hour/);
    expect(msg).toMatch(/You can send again at/);
  });
  it("still explains itself without a reset time", () => {
    expect(limitMessage(new RateLimitError(null))).toMatch(/120 chat messages an hour/);
  });
});
