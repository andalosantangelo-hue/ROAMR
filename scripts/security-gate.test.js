// Tests for the security gate. Each check stands for an attack from one of our audits
// (the 20-attack pen-test list, AUDIT-REPORT.md, SECURITY.md). The gate must catch the
// pattern that reopens the attack, and must not flag the code we ship today.
import { describe, it, expect } from "vitest";
import { checkSource, checkPackage, checkStorageRules, checkFirestoreRules, runGate } from "./security-gate.mjs";

const ids = (v) => v.map((x) => x.id);

describe("source checks", () => {
  it("flags Math.random (predictable tokens)", () => {
    expect(ids(checkSource("src/a.js", "const code = Math.random().toString(36);"))).toContain("math-random");
  });
  it("flags HTML injection and dynamic code", () => {
    expect(ids(checkSource("src/a.jsx", "<div dangerouslySetInnerHTML={{ __html: t }} />"))).toContain("html-injection");
    expect(ids(checkSource("src/a.js", "el.innerHTML = text;"))).toContain("html-injection");
    expect(ids(checkSource("src/a.js", "eval(x)"))).toContain("dynamic-code");
    expect(ids(checkSource("src/a.js", "const f = new Function('a', body);"))).toContain("dynamic-code");
  });
  it("flags regexes with nested repetition (ReDoS)", () => {
    expect(ids(checkSource("src/a.js", "const ok = /^(a+)+$/.test(s);"))).toContain("redos");
    expect(ids(checkSource("src/a.js", "const r = new RegExp('(\\\\w*)*x');"))).toContain("redos");
  });
  it("doesn't mistake arithmetic for a regex", () => {
    expect(ids(checkSource("src/a.js", "const n = (a + b) * 2; const m = x / (y + 1) * 3 / 2;"))).not.toContain("redos");
  });
  it("accepts simple regexes", () => {
    expect(checkSource("src/a.js", "s.replace(/<[^>]+>/g, ' ').replace(/\\s+/g, ' ')")).toEqual([]);
  });
  it("flags Microsoft sign-in (nOAuth email-claim takeover)", () => {
    expect(ids(checkSource("src/a.js", "new OAuthProvider('microsoft.com')"))).toContain("microsoft-login");
  });
  it("flags IP-based limits (spoofable X-Forwarded-For)", () => {
    expect(ids(checkSource("functions/index.js", "const ip = req.headers['x-forwarded-for'];"))).toContain("ip-trust");
    expect(ids(checkSource("functions/index.js", "limit(req.ip)"))).toContain("ip-trust");
  });
  it("flags secrets compared with === (timing attack)", () => {
    expect(ids(checkSource("functions/index.js", "if (signature === expected) ok();"))).toContain("timing-compare");
    expect(ids(checkSource("functions/index.js", "if (req.get('x-api-key') !== apiKey) deny();"))).toContain("timing-compare");
  });
  it("flags CBC encryption (padding oracle)", () => {
    expect(ids(checkSource("functions/index.js", "crypto.createCipheriv('aes-256-cbc', k, iv)"))).toContain("cbc-cipher");
  });
  it("flags request bodies merged into objects (prototype pollution)", () => {
    expect(ids(checkSource("functions/index.js", "Object.assign(profile, req.body);"))).toContain("proto-pollution");
    expect(ids(checkSource("functions/index.js", "const doc = { ...req.data, uid };"))).toContain("proto-pollution");
  });
  it("flags WebSockets", () => {
    expect(ids(checkSource("src/a.js", "const ws = new WebSocket(url);"))).toContain("websocket");
  });
  it("flags client-written counters (counters are server-only)", () => {
    expect(ids(checkSource("src/store/Posts.jsx", "updateDoc(ref, { likeCount: increment(1) })"))).toContain("client-counter");
    expect(ids(checkSource("functions/index.js", "tx.update(ref, { likeCount: FieldValue.increment(1) })"))).not.toContain("client-counter");
  });
  it("lets a reviewed line through with a reason", () => {
    expect(checkSource("src/a.js", "const jitter = Math.random() * 100; // security-gate: allow animation jitter, guards nothing")).toEqual([]);
  });
  it("a bare allow without a reason doesn't count", () => {
    expect(ids(checkSource("src/a.js", "Math.random(); // security-gate: allow"))).toContain("math-random");
  });
  it("reports file and line", () => {
    const [v] = checkSource("src/a.js", "ok();\nMath.random();");
    expect(v).toMatchObject({ file: "src/a.js", line: 2 });
  });
});

describe("dependency checks", () => {
  it("flags libraries that bring one of the 20 attacks into play", () => {
    for (const name of ["bcrypt", "jsonwebtoken", "graphql", "ws", "socket.io", "xml2js", "fast-xml-parser", "@node-saml/node-saml", "otplib", "express", "handlebars", "crypto-js"]) {
      expect(ids(checkPackage("package.json", { dependencies: { [name]: "1.0.0" } })), name).toContain("risky-dependency");
    }
  });
  it("accepts today's dependencies", () => {
    expect(checkPackage("package.json", { dependencies: { firebase: "12", react: "19", "@sentry/react": "10", leaflet: "1" } })).toEqual([]);
  });
});

describe("storage rules", () => {
  it("flags uploads that allow SVG/XML or any image type (XXE, stored XSS)", () => {
    expect(ids(checkStorageRules("contentType.matches('image/.*')"))).toContain("storage-type");
    expect(ids(checkStorageRules("contentType.matches('image/(png|svg\\\\+xml)')"))).toContain("storage-type");
    expect(ids(checkStorageRules("contentType.matches('application/xml')"))).toContain("storage-type");
  });
  it("flags open writes", () => {
    expect(ids(checkStorageRules("allow write: if true;"))).toContain("open-write");
  });
  it("accepts an explicit image list", () => {
    expect(checkStorageRules("contentType.matches('image/(jpeg|png|webp)')")).toEqual([]);
  });
});

describe("firestore rules", () => {
  it("flags writes open to everyone or to any signed-in user", () => {
    expect(ids(checkFirestoreRules("allow create: if true;"))).toContain("open-write");
    expect(ids(checkFirestoreRules("allow read, write: if request.auth != null;"))).toContain("open-write");
  });
  it("accepts owner-checked writes and server-only blocks", () => {
    expect(checkFirestoreRules("allow write: if false;\nallow update: if request.auth.uid == uid;")).toEqual([]);
  });
});

describe("the repo as it is today", () => {
  it("passes the gate", () => {
    expect(runGate(process.cwd())).toEqual([]);
  });
});
