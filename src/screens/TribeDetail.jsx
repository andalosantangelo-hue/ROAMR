import { useEffect, useMemo, useState } from "react";
import { useParams, useNavigate } from "react-router-dom";
import {
  collection, doc, getDoc, addDoc, onSnapshot, query, orderBy, limitToLast, serverTimestamp,
} from "firebase/firestore";
import { db } from "../lib/firebase.js";
import { assertCanChat, watchForDrop } from "../lib/rateLimit.js";
import { useAuth } from "../store/AuthContext.jsx";
import { useTribes } from "../store/TribesContext.jsx";
import StatusBar from "../components/StatusBar.jsx";
import ChatThread from "../components/ChatThread.jsx";
import JoinButton from "../components/JoinButton.jsx";
import { Tribes as TribesIcon, More } from "../components/Icons.jsx";
import { SkeletonRegion, DetailSkeleton } from "../components/skeletons";

const CONFIRM_TIMEOUT_MS = 6000;
const CAT_LABELS = { outdoor: "Outdoor", water: "Water", wheel: "Wheels", nature: "Nature", snow: "Snow" };

export default function TribeDetail() {
  const { id } = useParams();
  const nav = useNavigate();
  const { user, profile, blockedIds, reportContent } = useAuth();
  const { tribes, joinedIds, confirmedIds, toggleMembership, recheckMembership } = useTribes();
  // undefined while the doc loads (skeleton), null if it doesn't exist.
  const [tribe, setTribe] = useState(() => tribes.find((t) => t.id === id));
  const [messages, setMessages] = useState(null); // null until the first chat snapshot
  const [menu, setMenu] = useState(false);
  const [notice, setNotice] = useState("");
  const joined = joinedIds.has(id);
  // The chat opens only once the SERVER has recorded the membership ("Joined" flips
  // instantly on tap; the chat rules would refuse until the member doc is written).
  // Confirmation comes from TribesContext's memberships listener — see there for why
  // this screen no longer runs its own listener on members/{uid}.
  const memberConfirmed = confirmedIds.has(id);
  // If confirmation hasn't arrived after a few seconds, say so and offer a retry
  // instead of leaving a disabled Send button with no explanation.
  const [stuck, setStuck] = useState(false);
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    setStuck(false);
    if (!joined || memberConfirmed) return;
    const t = setTimeout(() => setStuck(true), CONFIRM_TIMEOUT_MS);
    return () => clearTimeout(t);
  }, [joined, memberConfirmed]);
  const retryConnect = async () => {
    setRetrying(true);
    try {
      const ok = await recheckMembership(id);
      if (!ok) setNotice("You're not a member of this tribe yet. Tap Join to try again.");
    } catch (e) {
      console.warn("tribe membership recheck:", e.message);
      setNotice("Couldn't reach ROAMR. Check your connection and try again.");
    } finally { setRetrying(false); }
  };

  useEffect(() => {
    const local = tribes.find((t) => t.id === id);
    if (local) { setTribe(local); return; }
    getDoc(doc(db, "tribes", id)).then((s) => setTribe(s.exists() ? { id: s.id, ...s.data() } : null)).catch(() => setTribe(null));
  }, [id, tribes]);

  useEffect(() => {
    if (!joined) { setMessages([]); return; }
    setMessages(null); // skeleton until membership is confirmed and the first snapshot lands
    if (!memberConfirmed) return;
    const q = query(collection(db, "tribes", id, "messages"), orderBy("createdAt", "asc"), limitToLast(100)); // newest 100 (limit() returned the oldest 200, freezing the chat)
    return onSnapshot(q,
      (snap) => setMessages(snap.docs.map((d) => ({
        id: d.id, uid: d.data().authorId, name: d.data().authorName, text: d.data().text, createdAt: d.data().createdAt,
      }))),
      (e) => { console.warn("tribe messages:", e.message); setMessages([]); });
  }, [id, joined, memberConfirmed]);

  // Hide messages from people you've blocked.
  const shownMessages = useMemo(
    () => (messages || []).filter((m) => !(m.uid && blockedIds?.has(m.uid))),
    [messages, blockedIds]
  );

  // Over the chat limit (shared with DMs): refuse up front, and report a message the
  // server removes after sending instead of letting it silently vanish.
  const send = async (text, { onDropped } = {}) => {
    await assertCanChat(db, user.uid);
    const ref = await addDoc(collection(db, "tribes", id, "messages"), {
      authorId: user.uid,
      authorName: (profile?.displayName || user.displayName || "Explorer").slice(0, 40),
      authorPhotoURL: profile?.photoURL || user.photoURL || "",
      text, createdAt: serverTimestamp(),
    });
    if (onDropped) watchForDrop(db, user.uid, ref, onDropped);
  };

  const reportChat = async () => {
    setMenu(false);
    try {
      await reportContent({ targetType: "tribe-chat", targetId: id, targetOwnerId: tribe?.ownerId || null, reason: "harassment" });
      setNotice("Reported. Our team will review this tribe's chat.");
    } catch (e) { setNotice(e.message || "Could not report."); }
  };

  const count = tribe?.memberCount ?? tribe?.members ?? 0;
  const cats = tribe?.categories || (tribe?.category ? [tribe.category] : []);

  return (
    <div className="h-full flex flex-col bg-white">
      <StatusBar />
      <div className="flex items-center gap-3 px-4 py-2.5 border-b border-black/5 relative">
        <button onClick={() => nav(-1)} aria-label="Back" className="text-brand-navy text-2xl leading-none">‹</button>
        <h1 className="text-lg font-semibold text-brand-navy truncate flex-1">{tribe?.name || "Tribe"}</h1>
        {joined && (
          <button onClick={() => setMenu((v) => !v)} aria-label="More options" className="text-brand-navy/70 p-1">
            <More className="w-5 h-5" />
          </button>
        )}
        {menu && (
          <div className="absolute right-3 top-12 z-20 bg-white rounded-xl shadow-card border border-black/5 overflow-hidden w-44">
            <button onClick={reportChat} className="w-full text-left px-4 py-3 text-sm font-medium text-ink hover:bg-brand-tint">Report this chat</button>
          </div>
        )}
      </div>

      {tribe === undefined ? (
        <SkeletonRegion label="Loading tribe"><DetailSkeleton variant="tribe" /></SkeletonRegion>
      ) : (
      <div className="px-5 pt-4 pb-4 border-b border-black/5">
        <div className="flex items-center gap-3">
          {tribe?.img ? (
            <img src={tribe.img} alt="" className="w-16 h-16 rounded-2xl object-cover bg-brand-tint shrink-0" />
          ) : (
            <span className="w-16 h-16 rounded-2xl bg-brand-navy text-brand-greenBright grid place-items-center shrink-0">
              <TribesIcon className="w-8 h-8" />
            </span>
          )}
          <div className="flex-1 min-w-0">
            <h2 className="text-xl font-extrabold text-brand-navy leading-tight">{tribe?.name}</h2>
            <p className="text-muted text-[13px]">{count} {count === 1 ? "Member" : "Members"}{tribe?.location ? ` · ${tribe.location}` : ""}</p>
          </div>
          {tribe && <JoinButton joined={joined} onToggle={() => toggleMembership(tribe)} />}
        </div>
        {cats.length > 0 && (
          <div className="flex flex-wrap gap-2 mt-3">
            {cats.map((c) => (
              <span key={c} className="px-3 py-1 rounded-full bg-brand-tint text-brand-navy text-[12px] font-semibold">
                {CAT_LABELS[c] || c}
              </span>
            ))}
          </div>
        )}
        {tribe?.description && <p className="text-ink/80 text-sm mt-3">{tribe.description}</p>}
      </div>
      )}

      {notice && <p className="text-center text-brand-green text-[13px] py-2 px-4 bg-brand-tint">{notice}</p>}

      {joined && stuck && !memberConfirmed && (
        <div role="alert" className="flex items-center gap-3 px-4 py-2 bg-brand-tint text-[13px] text-ink">
          <span className="flex-1">Still connecting you to the group chat…</span>
          <button onClick={retryConnect} disabled={retrying} className="font-semibold text-brand-navy underline disabled:opacity-60">
            {retrying ? "Checking…" : "Retry"}
          </button>
        </div>
      )}

      {joined ? (
        <ChatThread messages={shownMessages} loading={messages === null} meUid={user?.uid} onSend={send} showNames
          onAuthorClick={(m) => m.uid && nav(`/u/${m.uid}`)} placeholder="Message the tribe…" />
      ) : (
        <div className="flex-1 flex flex-col items-center justify-center text-center px-8">
          <span className="w-16 h-16 rounded-2xl bg-brand-tint text-brand-green grid place-items-center mb-4">
            <TribesIcon className="w-8 h-8" />
          </span>
          <h3 className="font-extrabold text-brand-navy">Join to see the group chat</h3>
          <p className="text-muted text-sm mt-1 mb-4">Members can chat, plan trips, and meet up.</p>
          {tribe && <JoinButton joined={joined} onToggle={() => toggleMembership(tribe)} />}
        </div>
      )}
    </div>
  );
}
