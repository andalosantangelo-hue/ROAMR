// Chat rate limit, as seen from the client. The limit itself is enforced server-side
// (functions/index.js `allow()`/RL.message): a message over the limit is deleted right
// after it's written. The app reads the user's own counter (rateLimits/{uid}_message,
// readable by its owner only) so it can say why instead of letting the message vanish.
import { doc, getDoc, onSnapshot } from "firebase/firestore";

// Keep in sync with RL.message in functions/index.js. DMs and tribe chat share it.
export const CHAT_LIMIT = { max: 120, windowSec: 3600 };

export class RateLimitError extends Error {
  constructor(resetAt) {
    super("chat rate limit reached");
    this.name = "RateLimitError";
    this.resetAt = resetAt || null;
  }
}

// Would the NEXT message be removed? Server logic: count += 1, kept if count <= max,
// window restarts once `start` is older than windowSec.
export function chatLimitStatus(data, now = Date.now()) {
  const count = data && typeof data.count === "number" ? data.count : 0;
  const start = data && typeof data.start === "number" ? data.start : null;
  if (start == null || start < now - CHAT_LIMIT.windowSec * 1000) return { limited: false, resetAt: null };
  return count >= CHAT_LIMIT.max
    ? { limited: true, resetAt: start + CHAT_LIMIT.windowSec * 1000 }
    : { limited: false, resetAt: null };
}

export function limitMessage(err) {
  const base = `You've hit the limit of ${CHAT_LIMIT.max} chat messages an hour, so this message wasn't sent.`;
  if (!err?.resetAt) return `${base} Try again a bit later.`;
  const at = new Date(err.resetAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return `${base} You can send again at ${at}.`;
}

const counterRef = (db, uid) => doc(db, "rateLimits", `${uid}_message`);

// Throws RateLimitError if the user is already over the limit. A failed read never
// blocks sending (the server still enforces the limit).
export async function assertCanChat(db, uid) {
  let snap;
  try { snap = await getDoc(counterRef(db, uid)); } catch { return; }
  const s = chatLimitStatus(snap.exists() ? snap.data() : null);
  if (s.limited) throw new RateLimitError(s.resetAt);
}

// After a send: if the server removes the message within `ms` (it was over the limit,
// e.g. sent from two tabs at once), call onDropped with a RateLimitError.
export function watchForDrop(db, uid, msgRef, onDropped, ms = 30_000) {
  let seen = false, done = false;
  const stop = () => { if (!done) { done = true; unsub(); clearTimeout(timer); } };
  const unsub = onSnapshot(msgRef, async (s) => {
    if (s.exists()) { seen = true; return; }
    if (!seen || done) return;
    stop();
    let resetAt = null;
    try { const c = await getDoc(counterRef(db, uid)); resetAt = chatLimitStatus(c.exists() ? c.data() : null).resetAt; } catch { /* still report the drop */ }
    onDropped(new RateLimitError(resetAt));
  }, stop);
  const timer = setTimeout(stop, ms);
  return stop;
}
