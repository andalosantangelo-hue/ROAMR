// ROAMR nightly stress pass: N users hit the Firebase emulators directly through the
// client SDK (same path a tampered app would use), so security rules and Cloud
// Functions are exercised exactly as in production — but against project demo-roamr,
// never roamr-55afb.
//
// Checks:
//   uploads  — every Storage size limit at 1 byte under (must succeed) and at the
//              limit (rules use `<`, so it must be rejected); wrong type / other user's path.
//   flood    — DM burst past the 120/hour message limit (must be capped, never bypassed),
//              plus every user posting to one tribe chat at once (nothing lost).
//   races    — all users like / join / follow the same target at once; counters
//              (written only by Cloud Functions) must land on the exact number.
//   abuse    — client-written counters, other users' data, oversized fields, spoofed
//              thread names, chat without membership: all must be denied.
//
// Usage (emulators running: auth, firestore, storage, functions):
//   node e2e/stress.mjs [N=50] [--big]      --big adds the 2 GB video upload (weekly)
// Results: e2e/.results/stress.json. Exit code 1 if any check fails.
import { initializeApp, deleteApp } from "firebase/app";
import { getAuth, connectAuthEmulator, createUserWithEmailAndPassword } from "firebase/auth";
import {
  getFirestore, connectFirestoreEmulator, doc, setDoc, addDoc, getDoc, getDocs, updateDoc,
  deleteDoc, collection, serverTimestamp, getCountFromServer,
} from "firebase/firestore";
import { getStorage, connectStorageEmulator, ref, uploadBytesResumable, getBytes } from "firebase/storage";
import fs from "node:fs";
import path from "node:path";

const PROJECT = "demo-roamr";
const N = Math.max(4, +process.argv[2] || 50);
const BIG = process.argv.includes("--big");
const OUT = path.join(import.meta.dirname, ".results");
fs.mkdirSync(OUT, { recursive: true });
const RUN = Date.now().toString(36);
const MB = 1024 * 1024;
const SETTLE_MS = +process.env.STRESS_SETTLE_MS || 90_000;

const results = [];
const check = (area, name, ok, detail = "") => {
  results.push({ area, name, ok: !!ok, detail: String(detail).slice(0, 500) });
  console.log(`${ok ? "PASS" : "FAIL"} [${area}] ${name}${detail ? ` — ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const denied = async (p) => {
  try { await p; return false; } catch (e) { return /permission|unauthorized|denied/i.test(`${e.code} ${e.message}`); }
};
const succeeds = async (p) => { try { await p; return true; } catch (e) { return e; } };
// Poll until fn() returns the expected value (triggers are async) or time runs out.
async function settle(fn, expected, ms = SETTLE_MS) {
  const end = Date.now() + ms; let v;
  while (Date.now() < end) { v = await fn(); if (v === expected) return v; await sleep(1000); }
  return v;
}
async function pool(items, conc, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(conc, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

// ---------- users: one SDK app per user, like N separate phones ----------
function client(i) {
  const app = initializeApp({ apiKey: "demo-key", projectId: PROJECT, storageBucket: `${PROJECT}.appspot.com` }, `u${i}`);
  const auth = getAuth(app); connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  const db = getFirestore(app); connectFirestoreEmulator(db, "127.0.0.1", 8080);
  const st = getStorage(app); connectStorageEmulator(st, "127.0.0.1", 9199);
  return { app, auth, db, st };
}
console.log(`stress: ${N} users, run ${RUN}${BIG ? ", with 2 GB upload" : ""}`);
const users = await pool(Array.from({ length: N }, (_, i) => i), 10, async (i) => {
  const c = client(i);
  const cred = await createUserWithEmailAndPassword(c.auth, `stress${i}.${RUN}@roamr.test`, `Pass!${i}word`);
  const uid = cred.user.uid;
  await setDoc(doc(c.db, "users", uid), { uid, displayName: `Stress ${i}`, photoURL: "", createdAt: serverTimestamp() });
  return { ...c, uid, i };
});
check("setup", `${N} users signed up with profiles`, users.length === N && users.every((u) => u.uid));
const [A, B] = users;

// ---------- uploads at the limits ----------
const bytes = (n) => new Uint8Array(n); // zero-filled; Storage rules only see size + contentType
// Resumable, like src/lib/media.js (the emulator caps simple uploads well below 200 MB).
const up = (u, p, n, type) => new Promise((res, rej) =>
  uploadBytesResumable(ref(u.st, p), bytes(n), { contentType: type }).then(res, rej));
const LIMITS = [
  { name: "avatar image 10 MB", path: (u) => `avatars/${u.uid}/a.jpg`, max: 10 * MB, type: "image/jpeg" },
  { name: "tribe image 10 MB", path: (u) => `tribes/${u.uid}/t.png`, max: 10 * MB, type: "image/png" },
  { name: "listing image 10 MB", path: (u) => `listings/${u.uid}/l.webp`, max: 10 * MB, type: "image/webp" },
  { name: "post photo 25 MB", path: (u) => `posts/${u.uid}/p.jpg`, max: 25 * MB, type: "image/jpeg" },
  { name: "post audio 200 MB", path: (u) => `posts/${u.uid}/a.m4a`, max: 200 * MB, type: "audio/mp4" },
];
for (const L of LIMITS) {
  const under = await succeeds(up(A, L.path(A), L.max - 1, L.type));
  check("uploads", `${L.name}: 1 byte under the limit is accepted`, under === true, under === true ? "" : under.message);
  check("uploads", `${L.name}: exactly at the limit is rejected`, await denied(up(A, L.path(A) + ".over", L.max, L.type)));
}
if (BIG) {
  const big = await succeeds(up(A, `posts/${A.uid}/v.mp4`, 2 * 1024 * MB - 1, "video/mp4"));
  check("uploads", "post video 2 GB: 1 byte under the limit is accepted", big === true, big === true ? "" : big.message);
}
check("uploads", "video at 26 MB in the avatar folder is rejected (wrong type)", await denied(up(A, `avatars/${A.uid}/v.mp4`, 26 * MB, "video/mp4")));
check("uploads", "HTML file disguised as avatar is rejected", await denied(up(A, `avatars/${A.uid}/x.html`, 1000, "text/html")));
check("uploads", "upload into another user's folder is rejected", await denied(up(A, `avatars/${B.uid}/a.jpg`, 1000, "image/jpeg")));
check("uploads", "private verification selfie can't be read by another user",
  await denied((async () => { await up(B, `verifications/${B.uid}/s.jpg`, 1000, "image/jpeg");
    return getBytes(ref(A.st, `verifications/${B.uid}/s.jpg`)); })()));
// Many users uploading at once.
const par = await pool(users, 25, async (u) => succeeds(up(u, `posts/${u.uid}/burst.jpg`, 5 * MB, "image/jpeg")));
check("uploads", `${N} users upload a 5 MB photo at the same time`, par.every((r) => r === true),
  `${par.filter((r) => r !== true).length} failed`);

// ---------- message flood ----------
const pair = [A.uid, B.uid].sort();
const tid = `${pair[0]}__${pair[1]}`;
const tcreate = await succeeds(setDoc(doc(A.db, "threads", tid), {
  participants: pair, participantNames: {}, participantPhotos: {}, lastMessage: "", lastAt: serverTimestamp(), createdAt: serverTimestamp(),
}));
check("flood", "DM thread created", tcreate === true, tcreate === true ? "" : tcreate.message);
const msgs = collection(A.db, "threads", tid, "messages");
const countMsgs = async () => (await getCountFromServer(collection(B.db, "threads", tid, "messages"))).data().count;
// 130 messages one after another (a fast human/bot): limit is 120/hour.
let sent = 0;
for (let k = 0; k < 130; k++) if ((await succeeds(addDoc(msgs, { senderId: A.uid, text: `msg ${k}`, createdAt: serverTimestamp() }))) === true) sent++;
const kept = await settle(countMsgs, 120);
check("flood", "130 DMs in a row: exactly 120 kept, the rest removed by the rate limit", kept === 120, `sent ${sent}, kept ${kept}`);
// B bursts 200 in parallel: the limiter must never let more than 120 through.
await Promise.all(Array.from({ length: 200 }, (_, k) =>
  addDoc(collection(B.db, "threads", tid, "messages"), { senderId: B.uid, text: `burst ${k}`, createdAt: serverTimestamp() }).catch(() => {})));
await sleep(5000);
const after = await settle(countMsgs, 240, 60_000);
check("flood", "200 parallel DMs: the rate limit is never bypassed", after <= 240, `total kept ${after} (max 240)`);
const own = await succeeds(getDoc(doc(A.db, "rateLimits", `${A.uid}_message`)));
const ownSnap = own === true ? await getDoc(doc(A.db, "rateLimits", `${A.uid}_message`)) : null;
check("flood", "user over the limit can see why (reads own counter: 120+ this hour)", (ownSnap?.data()?.count ?? 0) >= 120,
  own === true ? `count ${ownSnap?.data()?.count}` : own.message);
check("abuse", "user can't read someone else's rate-limit counter", await denied(getDoc(doc(B.db, "rateLimits", `${A.uid}_message`))));
check("abuse", "user outside a DM thread can't send into it", await denied(addDoc(collection(users[2].db, "threads", tid, "messages"),
  { senderId: users[2].uid, text: "x", createdAt: serverTimestamp() })));
const C = users[2], D = users[3];
const pairCD = [C.uid, D.uid].sort(), tidCD = `${pairCD[0]}__${pairCD[1]}`;
await setDoc(doc(C.db, "threads", tidCD), { participants: pairCD, participantNames: {}, participantPhotos: {}, lastMessage: "", lastAt: serverTimestamp(), createdAt: serverTimestamp() });
check("flood", "4,000-char DM is accepted", (await succeeds(addDoc(collection(C.db, "threads", tidCD, "messages"), { senderId: C.uid, text: "y".repeat(4000), createdAt: serverTimestamp() }))) === true);
check("flood", "4,001-char DM is rejected", await denied(addDoc(collection(C.db, "threads", tidCD, "messages"), { senderId: C.uid, text: "y".repeat(4001), createdAt: serverTimestamp() })));

// Tribe chat: everyone joins one tribe and posts 10 messages at once.
const tribeRef = await addDoc(collection(A.db, "tribes"), { name: `Stress tribe ${RUN}`, ownerId: A.uid, memberCount: 0, createdAt: serverTimestamp() });
await setDoc(doc(A.db, "tribes", tribeRef.id, "members", A.uid), { uid: A.uid, role: "owner", createdAt: serverTimestamp() });
const others = users.slice(1);
await Promise.all(others.map((u) => setDoc(doc(u.db, "tribes", tribeRef.id, "members", u.uid), { uid: u.uid, role: "member", createdAt: serverTimestamp() })));
const memberCount = await settle(async () => (await getDoc(doc(A.db, "tribes", tribeRef.id))).data()?.memberCount, N);
check("races", `${N} users join one tribe at once: memberCount is exactly ${N}`, memberCount === N, `memberCount ${memberCount}`);
// A and B already used their 120/hour chat allowance in the DM flood (DMs and tribe
// chat share one limit), so they sit this out; a separate check pins that behaviour.
const PER = 10, chatters = users.slice(2);
const tmsg = await Promise.all(chatters.flatMap((u) => Array.from({ length: PER }, (_, k) =>
  succeeds(addDoc(collection(u.db, "tribes", tribeRef.id, "messages"), { authorId: u.uid, authorName: `Stress ${u.i}`, text: `hi ${k}`, createdAt: serverTimestamp() })))));
await sleep(5000);
const tribeCount = await settle(async () => (await getCountFromServer(collection(A.db, "tribes", tribeRef.id, "messages"))).data().count, chatters.length * PER, 60_000);
check("flood", `${chatters.length * PER} tribe-chat messages at once: none lost`, tmsg.every((r) => r === true) && tribeCount === chatters.length * PER,
  `writes ok ${tmsg.filter((r) => r === true).length}, stored ${tribeCount}`);

const capped = await addDoc(collection(A.db, "tribes", tribeRef.id, "messages"), { authorId: A.uid, authorName: "Stress 0", text: "over limit", createdAt: serverTimestamp() });
const gone = await settle(async () => (await getDoc(capped)).exists(), false, 60_000);
check("flood", "user over the chat limit from DMs is also limited in tribe chat (shared limit)", gone === false);

// ---------- races on counters ----------
const postRef = await addDoc(collection(A.db, "posts"), { authorId: A.uid, authorName: "Stress 0", title: "Race me", likeCount: 0, commentCount: 0, createdAt: serverTimestamp() });
await Promise.all(users.map((u) => setDoc(doc(u.db, "posts", postRef.id, "likes", u.uid), { uid: u.uid, createdAt: serverTimestamp() })));
const likes = await settle(async () => (await getDoc(doc(A.db, "posts", postRef.id))).data()?.likeCount, N);
check("races", `${N} users like one post at once: likeCount is exactly ${N}`, likes === N, `likeCount ${likes}`);
const half = users.slice(0, Math.floor(N / 2));
await Promise.all(half.map((u) => deleteDoc(doc(u.db, "posts", postRef.id, "likes", u.uid))));
const likes2 = await settle(async () => (await getDoc(doc(A.db, "posts", postRef.id))).data()?.likeCount, N - half.length);
check("races", `${half.length} unlike at once: likeCount is exactly ${N - half.length}`, likes2 === N - half.length, `likeCount ${likes2}`);
await Promise.all(users.map((u) => addDoc(collection(u.db, "posts", postRef.id, "comments"), { authorId: u.uid, authorName: `Stress ${u.i}`, text: "nice", createdAt: serverTimestamp() })));
const comments = await settle(async () => (await getDoc(doc(A.db, "posts", postRef.id))).data()?.commentCount, N);
check("races", `${N} comments at once: commentCount is exactly ${N}`, comments === N, `commentCount ${comments}`);
await Promise.all(others.map((u) => setDoc(doc(u.db, "users", u.uid, "following", A.uid), { targetUid: A.uid, createdAt: serverTimestamp() })));
const followers = await settle(async () => (await getDoc(doc(A.db, "users", A.uid))).data()?.followerCount, N - 1);
check("races", `${N - 1} users follow one person at once: followerCount is exactly ${N - 1}`, followers === N - 1, `followerCount ${followers}`);
const actRef = await addDoc(collection(A.db, "activities"), { authorId: A.uid, text: "Race hike", attendeeCount: 0, recentAttendees: [], likeCount: 0, commentCount: 0, createdAt: serverTimestamp() });
await Promise.all(others.map((u) => setDoc(doc(u.db, "activities", actRef.id, "attendees", u.uid), { uid: u.uid, displayName: `Stress ${u.i}`, createdAt: serverTimestamp() })));
const att = await settle(async () => (await getDoc(doc(A.db, "activities", actRef.id))).data()?.attendeeCount, N - 1);
check("races", `${N - 1} users join one activity at once: attendeeCount is exactly ${N - 1}`, att === N - 1, `attendeeCount ${att}`);

// ---------- abuse ----------
const E = users[N - 1];
check("abuse", "client can't set likeCount on its own post", await denied(updateDoc(doc(A.db, "posts", postRef.id), { likeCount: 9999 })));
check("abuse", "client can't create a post with a fake likeCount", await denied(addDoc(collection(E.db, "posts"), { authorId: E.uid, title: "x", likeCount: 500, commentCount: 0 })));
check("abuse", "client can't raise its own followerCount", await denied(updateDoc(doc(E.db, "users", E.uid), { followerCount: 1e6 })));
check("abuse", "client can't self-verify", await denied(updateDoc(doc(E.db, "users", E.uid), { verified: true })));
check("abuse", "client can't set tribe memberCount", await denied(updateDoc(doc(A.db, "tribes", tribeRef.id), { memberCount: 1e6 })));
check("abuse", "user can't edit another user's profile", await denied(updateDoc(doc(E.db, "users", A.uid), { displayName: "hacked" })));
check("abuse", "user can't read another user's private data", await denied(getDoc(doc(E.db, "users", A.uid, "private", "data"))));
check("abuse", "user can't read another user's notifications", await denied(getDocs(collection(E.db, "users", A.uid, "notifications"))));
check("abuse", "user can't read someone else's DMs", await denied(getDocs(collection(E.db, "threads", tid, "messages"))));
check("abuse", "user can't post as someone else", await denied(addDoc(collection(E.db, "posts"), { authorId: A.uid, title: "x", likeCount: 0, commentCount: 0 })));
check("abuse", "2,201-char post story is rejected", await denied(addDoc(collection(E.db, "posts"), { authorId: E.uid, title: "x", body: "z".repeat(2201), likeCount: 0, commentCount: 0 })));
check("abuse", "301-char post title is rejected", await denied(addDoc(collection(E.db, "posts"), { authorId: E.uid, title: "z".repeat(301), likeCount: 0, commentCount: 0 })));
check("abuse", "11 media items on a post are rejected", await denied(addDoc(collection(E.db, "posts"), { authorId: E.uid, title: "x", media: Array(11).fill({}), likeCount: 0, commentCount: 0 })));
check("abuse", "map instead of string for post location is rejected", await denied(addDoc(collection(E.db, "posts"), { authorId: E.uid, title: "x", location: { evil: 1 }, likeCount: 0, commentCount: 0 })));
check("abuse", "tracking-pixel image URL is rejected", await denied(addDoc(collection(E.db, "posts"), { authorId: E.uid, title: "x", photo: "https://evil.example/p.gif", likeCount: 0, commentCount: 0 })));
check("abuse", "41-char display name is rejected", await denied(updateDoc(doc(E.db, "users", E.uid), { displayName: "n".repeat(41) })));
check("abuse", "unknown field on a profile is rejected", await denied(updateDoc(doc(E.db, "users", E.uid), { isAdmin: true })));
check("abuse", "1 MB bio is rejected", await denied(updateDoc(doc(E.db, "users", E.uid), { bio: "b".repeat(MB - 100) })));
check("abuse", "listing price over $100,000 is rejected", await denied(addDoc(collection(E.db, "listings"), { sellerId: E.uid, title: "x", price: 100001 })));
const pairAE = [A.uid, E.uid].sort();
check("abuse", "DM thread with a spoofed sender name is rejected", await denied(setDoc(doc(E.db, "threads", `${pairAE[0]}__${pairAE[1]}`),
  { participants: pairAE, participantNames: { [E.uid]: "ROAMR Safety Team" }, participantPhotos: {}, lastMessage: "", lastAt: serverTimestamp(), createdAt: serverTimestamp() })));
const outsiderTribe = await addDoc(collection(A.db, "tribes"), { name: "Closed", ownerId: A.uid, memberCount: 0, createdAt: serverTimestamp() });
check("abuse", "non-member can't post in a tribe chat", await denied(addDoc(collection(E.db, "tribes", outsiderTribe.id, "messages"), { authorId: E.uid, text: "spam", createdAt: serverTimestamp() })));
check("abuse", "user can't make themselves tribe owner", await denied(setDoc(doc(E.db, "tribes", outsiderTribe.id, "members", E.uid), { uid: E.uid, role: "owner", createdAt: serverTimestamp() })));
check("abuse", "client can't write rate-limit counters", await denied(setDoc(doc(E.db, "rateLimits", `${E.uid}_message`), { count: 0, start: 0 })));
check("abuse", "client can't write notifications", await denied(addDoc(collection(E.db, "users", A.uid, "notifications"), { text: "fake" })));
check("abuse", "client can't delete its profile directly (would wipe ratings)", await denied(deleteDoc(doc(E.db, "users", E.uid))));

// ---------- report ----------
await Promise.all(users.map((u) => deleteApp(u.app).catch(() => {})));
const failed = results.filter((r) => !r.ok);
fs.writeFileSync(path.join(OUT, "stress.json"), JSON.stringify({ run: RUN, users: N, big: BIG, passed: results.length - failed.length, failed: failed.length, results }, null, 2));
console.log(`\nstress: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
