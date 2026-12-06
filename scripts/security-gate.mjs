#!/usr/bin/env node
// Security gate: runs on every PR (`npm run security`, CI job `security`).
//
// Each check stands for an attack from one of our audits: the 20-attack pen-test list
// (numbered "#n" below), AUDIT-REPORT.md and SECURITY.md. None of those attacks applies
// to ROAMR today; each check fails the build the moment a change brings one back into
// play, so a person (or Claude) has to look at it on purpose.
//
// A reviewed line can pass with a reason on the same line:
//   const jitter = Math.random() * 40; // security-gate: allow animation only, guards nothing
// Don't add a check's pattern to a file without that review. New attack found? Add a
// check here with a test in security-gate.test.js.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ALLOW = /\/\/\s*security-gate:\s*allow\s+\S.{2,}/;

// Pattern checks on source lines. `where` limits a check to client (src/) or server (functions/).
const LINE_CHECKS = [
  { id: "math-random", re: /\bMath\.random\s*\(/, msg: "Math.random() is predictable. Use crypto.getRandomValues / crypto.randomUUID (pen-test #13)." },
  { id: "html-injection", re: /dangerouslySetInnerHTML|\.(inner|outer)HTML\s*=|insertAdjacentHTML|document\.write\s*\(/, msg: "Raw HTML from data is an XSS hole. Render text with React (pen-test #17)." },
  { id: "dynamic-code", re: /(^|[^.\w])eval\s*\(|new\s+Function\s*\(|set(Timeout|Interval)\s*\(\s*["'`]/, msg: "Running strings as code lets input become code (pen-test #17)." },
  { id: "microsoft-login", re: /microsoft\.com|MicrosoftAuthProvider|signInWithMicrosoft/i, msg: "Microsoft sign-in: match users on oid+tid, never the email claim (nOAuth, pen-test #4)." },
  { id: "websocket", re: /new\s+WebSocket\s*\(|WebSocketServer|socket\.io/, msg: "WebSockets need an Origin check + per-session token in the handshake (pen-test #19)." },
  { id: "cbc-cipher", re: /-cbc["'`]|createCipher\s*\(/i, msg: "CBC encryption allows padding-oracle attacks. Use AES-GCM (pen-test #15)." },
  { id: "ip-trust", where: "functions", re: /x-forwarded-for|\breq\.ips?\b|rawRequest\.ips?\b|trust proxy/i, msg: "Client IPs are spoofable. Rate-limit per user (rateLimits/{uid}_…), not per IP (pen-test #11)." },
  { id: "timing-compare", where: "functions", re: /\w*(secret|signature|api_?key|hmac|webhook|token)\w*\s*[!=]==(?!\s*(null|undefined|""|''|0|true|false)\b)|[!=]==\s*\w*(secret|signature|api_?key|hmac|webhook)\w*/i, msg: "Compare secrets with crypto.timingSafeEqual, not === (pen-test #14)." },
  { id: "proto-pollution", where: "functions", re: /Object\.assign\s*\([^)]*\breq\.(body|data|query)\b|\.\.\.\s*req\.(body|data|query)\b|\b(deepmerge|merge)\s*\([^)]*\breq\./, msg: "Copy named fields from the request; never merge the whole body (prototype pollution, pen-test #16)." },
  { id: "client-counter", where: "src", re: /\bincrement\s*\(/, msg: "Counters are written only by Cloud Functions, never the client (CLAUDE.md, AUDIT-REPORT.md)." },
];

// ReDoS (#7): a group containing a quantifier that is itself repeated, e.g. (a+)+ or (\w*)*.
function hasNestedRepeat(body) {
  const flat = body.replace(/\\./g, "x").replace(/\[[^\]]*\]/g, "x");
  return /\([^()]*([+*]|\{\d*,)[^()]*\)\s*([+*]|\{\d*,)/.test(flat);
}
const REGEX_LITERAL = /(^|[=(,:!&|?{};[]|\breturn)\s*\/(?![/*])((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+)\/[dgimsuyv]*/g;
const REGEXP_CTOR = /new\s+RegExp\s*\(\s*(["'`])((?:\\.|(?!\1).)*)\1/g;

function regexBodies(line) {
  const out = [];
  for (const m of line.matchAll(REGEX_LITERAL)) out.push(m[2]);
  for (const m of line.matchAll(REGEXP_CTOR)) out.push(m[2].replace(/\\\\/g, "\\"));
  return out;
}

export function checkSource(file, text) {
  const area = file.startsWith("functions/") ? "functions" : "src";
  const out = [];
  text.split("\n").forEach((line, i) => {
    if (ALLOW.test(line)) return;
    const code = line.replace(/^\s*\/\/.*$/, ""); // skip whole-line comments
    for (const c of LINE_CHECKS) {
      if (c.where && c.where !== area) continue;
      if (c.re.test(code)) out.push({ id: c.id, file, line: i + 1, msg: c.msg });
    }
    if (regexBodies(code).some(hasNestedRepeat))
      out.push({ id: "redos", file, line: i + 1, msg: "Regex with nested repetition can freeze on crafted input. Rewrite it or use string functions (pen-test #7)." });
  });
  return out;
}

// Direct dependencies that put one of the 20 attacks back in play. Adding one isn't
// banned; it needs a deliberate review of the matching check first.
const RISKY = {
  "bcrypt": "#2 bcrypt 72-byte limit — let Firebase Auth hash passwords", "bcryptjs": "#2", "argon2": "#2 own password storage",
  "jsonwebtoken": "#8 JWT algorithm confusion — pin algorithms", "jose": "#8", "express-jwt": "#8",
  "graphql": "#5 GraphQL alias batching", "graphql-yoga": "#5", "apollo-server": "#5", "@apollo/server": "#5",
  "ws": "#19 WebSocket hijacking", "socket.io": "#19", "socket.io-client": "#19",
  "xml2js": "#18 XXE", "fast-xml-parser": "#18", "libxmljs": "#18", "libxmljs2": "#18", "xmldom": "#18", "@xmldom/xmldom": "#18",
  "passport-saml": "#3 SAML bypass", "saml2-js": "#3", "samlify": "#3", "@node-saml/node-saml": "#3", "@node-saml/passport-saml": "#3",
  "otplib": "#6 TOTP replay", "speakeasy": "#6",
  "express": "#9/#11/#16 own server", "koa": "#9/#11/#16", "fastify": "#9/#11/#16", "http-proxy": "#9 request smuggling",
  "handlebars": "#17 template injection", "ejs": "#17", "pug": "#17", "nunjucks": "#17", "vm2": "#17",
  "crypto-js": "#15 padding oracle", "node-forge": "#15",
  "deepmerge": "#16 prototype pollution", "lodash.merge": "#16",
};

export function checkPackage(file, pkg) {
  return Object.keys(pkg.dependencies || {}).filter((n) => RISKY[n]).map((n) => ({
    id: "risky-dependency", file, line: 0,
    msg: `"${n}" brings pen-test ${RISKY[n]} into play. Review that check, then allow it in scripts/security-gate.mjs.`,
  }));
}

const OPEN_WRITE = /allow\s+[^:]*\b(write|create|update|delete)\b[^:]*:\s*if\s+(true|request\.auth\s*!=\s*null|signedIn\(\))\s*;/;

export function checkStorageRules(text, file = "storage.rules") {
  const out = [];
  text.split("\n").forEach((line, i) => {
    if (/image\/\.\*|svg|xml|text\/html|application\//i.test(line))
      out.push({ id: "storage-type", file, line: i + 1, msg: "Uploads must be an explicit list of raster image types: SVG/XML/HTML carry scripts and entities (pen-test #18)." });
    if (OPEN_WRITE.test(line)) out.push({ id: "open-write", file, line: i + 1, msg: "Write open to anyone signed in. Check the owner path." });
  });
  return out;
}

export function checkFirestoreRules(text, file = "firestore.rules") {
  const out = [];
  text.split("\n").forEach((line, i) => {
    if (OPEN_WRITE.test(line))
      out.push({ id: "open-write", file, line: i + 1, msg: "Write open to anyone (signed in). Check ownership, keysOnly() and strMax() (AUDIT-REPORT.md)." });
  });
  return out;
}

function walk(dir, root, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name.startsWith(".")) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, root, out);
    else if (/\.(c|m)?jsx?$/.test(e.name) && !/\.test\.jsx?$/.test(e.name) && !/^test\//.test(relative(root, p))) out.push(p);
  }
  return out;
}

export function runGate(root) {
  const rel = (p) => relative(root, p).split("\\").join("/");
  const read = (p) => readFileSync(join(root, p), "utf8");
  const sources = [...walk(join(root, "src"), root), ...readdirSync(join(root, "functions")).filter((f) => /\.(c|m)?js$/.test(f)).map((f) => join(root, "functions", f))];
  return [
    ...sources.flatMap((p) => checkSource(rel(p), readFileSync(p, "utf8"))),
    ...["package.json", "functions/package.json"].flatMap((f) => checkPackage(f, JSON.parse(read(f)))),
    ...checkStorageRules(read("storage.rules")),
    ...checkFirestoreRules(read("firestore.rules")),
  ];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
  const v = runGate(root);
  if (!v.length) { console.log("security gate: all checks pass"); process.exit(0); }
  for (const x of v) console.error(`${x.file}${x.line ? `:${x.line}` : ""}  [${x.id}]  ${x.msg}`);
  console.error(`\nsecurity gate: ${v.length} problem(s). Fix them, or add "// security-gate: allow <reason>" to a line you've reviewed.`);
  process.exit(1);
}
