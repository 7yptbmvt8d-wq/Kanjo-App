import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Calendar,
  MapPin,
  Clock,
  Megaphone,
  Share2,
  Plus,
  X,
  Settings,
  AlertTriangle,
  Check,
  BookOpen,
  ClipboardCheck,
  Award,
  KeyRound,
  LogOut,
  Bell,
  Pin,
  Trash2,
  ChevronDown,
  Users,
  UserPlus,
  Pencil,
  LayoutDashboard,
  TrendingUp,
  ClipboardList,
  RefreshCw,
} from "lucide-react";
import { usePush } from "./hooks/usePush.js";
import BadgesScreen from "./badges/BadgesScreen.jsx";
import { computeMemberBadges, BADGES } from "./badges/spec.js";
import {
  authenticateProf,
  loadProfFromStorage,
  persistProf,
  profGateConfigured,
} from "./auth/profGate.js";
import {
  getDeviceId,
  loadLicenceFromStorage,
  persistLicence,
} from "./auth/profile.js";

import {
  LOCATIONS,
  PROFS,
  ROLL_CALL_TARGETS,
  DOJO_INFO,
  GRADES,
  PROF_MEMBERS,
  SEED_ANNOUNCEMENTS,
} from "./data/seed.js";
import { useCourses, useAnnouncements } from "./hooks/useClubData.js";
import { firebaseEnabled } from "./firebase/config.js";
import {
  addAnnouncement,
  addRollCall,
  assignGrade,
  changeMemberLicence,
  claimDevice,
  touchMemberSeen,
  publishBilan,
  createOrUpdateMember,
  deleteAnnouncement,
  deleteAttendance,
  deleteMember,
  fetchMember,
  deleteStage,
  markMemberLeft,
  recordAttendance,
  recordPresence,
  recordStage,
  setMemberManualBadges,
  toggleStageAttendance,
  toggleAnnouncementPin,
  updateAttendance,
  updateCourse,
  updateStageAffiche,
  uploadStageAffiche,
  useAllMembers,
  useAttendanceSessions,
  useMember,
  usePresenceAggregates,
  usePresenceResponses,
  useStages,
} from "./firebase/firestore.js";

const PROF_PLACEHOLDER = "Enseignant à confirmer";
const ADMIN_PROF = "Sébastien";

// Minimum months a candidate must spend in their current grade before the
// next promotion. The club uses a uniform 1-year minimum for every Kyu
// passage instead of the FFAB sliding scale (2 / 3 / 6 / 7 / 8 months);
// Dan promotions still follow the FFAB cadence (+1 year per Dan stripe).
const MIN_MONTHS_TO_REACH = {
  "6kyu": 12,
  "5kyu": 12,
  "4kyu": 12,
  "3kyu": 12,
  "2kyu": 12,
  "1kyu": 12,
  shodan: 12,
  nidan: 24,
  sandan: 36,
  yondan: 48,
  godan: 60,
};

function monthsSince(timestamp) {
  const ms = timestamp?.toMillis?.() ?? (timestamp?.seconds ? timestamp.seconds * 1000 : 0);
  if (!ms) return 0;
  return (Date.now() - ms) / (1000 * 60 * 60 * 24 * 30.4375);
}

function formatObtained(timestamp) {
  const ms = timestamp?.toMillis?.() ?? (timestamp?.seconds ? timestamp.seconds * 1000 : 0);
  if (!ms) return null;
  const d = new Date(ms);
  return d.toLocaleDateString("fr-FR", { month: "long", year: "numeric" });
}

// Détection iPhone/iPad + app installée (mode standalone). Sur iOS, les
// notifications push ne sont possibles QUE si l'app est ajoutée à l'écran
// d'accueil (iOS 16.4+) — d'où l'encart d'aide affiché dans Safari.
const IS_IOS =
  typeof navigator !== "undefined" &&
  (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
const IS_STANDALONE =
  typeof window !== "undefined" &&
  ((window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) ||
    window.navigator.standalone === true);

// Birth month/year stored as "YYYY-MM" — what <input type="month"> emits.
// Threshold chosen to mirror the club's own teaching split: "Enfants 6-12 ans"
// vs. "Ados & Adultes" — kids switch to the adult group at 13.
const ADULT_AGE_THRESHOLD = 13;

function ageInYears(birthYM) {
  if (typeof birthYM !== "string" || !/^\d{4}-\d{2}$/.test(birthYM)) return null;
  const [y, m] = birthYM.split("-").map(Number);
  if (!y || !m || m < 1 || m > 12) return null;
  const now = new Date();
  let age = now.getFullYear() - y;
  if (now.getMonth() + 1 < m) age--;
  return age >= 0 && age < 130 ? age : null;
}

function ageCategory(birthYM) {
  const a = ageInYears(birthYM);
  if (a == null) return null;
  return a < ADULT_AGE_THRESHOLD ? "enfant" : "adulte";
}

// Page « Bilan du club » partageable (agrégats sans noms), hébergée sur le
// site du club : URL publique normale, envoyable par SMS/mail sans Claude.
const BILAN_URL = "https://kanjo-aikido.web.app/bilan";

// Carnet de numéros LOCAL — stocké uniquement sur l'appareil du prof
// (localStorage), jamais dans le cloud : aucune donnée personnelle à voler
// en base. Sert à la relance et aux SMS de groupe, envoyés depuis le
// téléphone du prof (donc sans frais de passerelle).
const CONTACTS_KEY = "kanjo.contacts.v1";
const localContacts = {
  all() {
    try { return JSON.parse(localStorage.getItem(CONTACTS_KEY) || "{}") || {}; }
    catch { return {}; }
  },
  get(id) { return this.all()[String(id)] || ""; },
  set(id, phone) {
    const m = this.all();
    const p = String(phone || "").trim();
    if (p) m[String(id)] = p; else delete m[String(id)];
    try { localStorage.setItem(CONTACTS_KEY, JSON.stringify(m)); } catch { /* quota */ }
  },
  remove(id) {
    const m = this.all();
    delete m[String(id)];
    try { localStorage.setItem(CONTACTS_KEY, JSON.stringify(m)); } catch { /* quota */ }
  },
};

// iOS vs Android : séparateur de destinataires et paramètre body différents
// dans le schéma sms:. Ouvre l'app Messages pré-remplie.
function openGroupSms(numbers, message) {
  const uniq = Array.from(new Set((numbers || []).map((n) => String(n).trim()).filter(Boolean)));
  if (uniq.length === 0) return false;
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const body = encodeURIComponent(message || "");
  const joined = uniq.join(isIOS ? "," : ";");
  window.location.href = isIOS ? `sms:${joined}&body=${body}` : `sms:${joined}?body=${body}`;
  return true;
}


// Groupes pédagogiques du club (= les trois cours). L'âge donne un groupe
// par défaut, mais le prof peut affecter un membre manuellement via
// member.group — utile pour un enfant en avance / en retard ou un cas limite.
const GROUPS = [
  { id: "aiki-baby", label: "Aiki Baby", range: "4-5 ans", kanji: "赤" },
  { id: "jeunes", label: "Jeunes", range: "6-12 ans", kanji: "子" },
  { id: "adultes", label: "Adultes", range: "13 ans et +", kanji: "大" },
];
const GROUP_BY_ID = Object.fromEntries(GROUPS.map((g) => [g.id, g]));

// Groupe déduit du seul âge (Aiki Baby < 6 · Jeunes 6-12 · Adultes ≥ 13).
function autoGroup(birthYM) {
  const a = ageInYears(birthYM);
  if (a == null) return null;
  if (a < 6) return "aiki-baby";
  if (a < ADULT_AGE_THRESHOLD) return "jeunes";
  return "adultes";
}

// Groupe effectif d'un membre : l'affectation manuelle prime, sinon l'âge.
function memberGroup(member) {
  if (member?.group && GROUP_BY_ID[member.group]) return member.group;
  return autoGroup(member?.birthYM);
}

// Groupe visé par un cours / un appel, déduit de son intitulé. null = tout
// public (pas de filtre).
function courseGroup(title) {
  const t = (title || "").toLocaleLowerCase("fr");
  if (t.includes("baby") || t.includes("bébé") || t.includes("bebe")) return "aiki-baby";
  if (t.includes("enfant") || t.includes("jeune")) return "jeunes";
  if (
    t.includes("aïkitaïso") || t.includes("aikitaiso") ||
    t.includes("adulte") || t.includes("ados") ||
    t.includes("arme") || t.includes("bokken") ||
    t.includes("self-défense") || t.includes("self defense") ||
    t.includes("sénior") || t.includes("senior")
  ) return "adultes";
  return null;
}

const norm = (s) => (s || "").toLocaleLowerCase("fr").replace(/\s+/g, "");
const PROF_MEMBER_KEYS = new Set(
  PROF_MEMBERS.map((p) => `${norm(p.firstName)}|${norm(p.lastName)}`),
);

function isProfMember(member) {
  return PROF_MEMBER_KEYS.has(`${norm(member?.firstName)}|${norm(member?.lastName)}`);
}

// Badges hors grades. Les badges Kyū/Dan NE sont PAS forcés : ils ne
// s'obtiennent que si le grade est réellement détenu (calculés via gradeIdx).
const NON_GRADE_BADGE_IDS = BADGES.filter((b) => b.cat !== "kyu" && b.cat !== "dan").map((b) => b.id);
// forceBadges effectif : un prof obtient tous les badges SAUF ceux liés au
// grade ; sinon les éventuels forceBadges posés sur sa fiche.
function forceBadgesFor(member) {
  if (isProfMember(member)) return NON_GRADE_BADGE_IDS;
  return Array.isArray(member?.forceBadges) ? member.forceBadges : [];
}

function formatBirthYM(birthYM) {
  if (typeof birthYM !== "string" || !/^\d{4}-\d{2}$/.test(birthYM)) return null;
  const [y, m] = birthYM.split("-").map(Number);
  if (!y || !m || m < 1 || m > 12) return null;
  return new Date(y, m - 1, 1).toLocaleDateString("fr-FR", { month: "long", year: "numeric" });
}

// <input type="date"> expects YYYY-MM-DD in *local* time. Round-tripping
// through toISOString would shift the day for anyone east of UTC, so we
// compose the value by hand from local components.
function timestampToDateInput(timestamp) {
  const ms = timestamp?.toMillis?.() ?? (timestamp?.seconds ? timestamp.seconds * 1000 : 0);
  const d = ms ? new Date(ms) : new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function dateInputToDate(str) {
  if (!str) return new Date();
  // Noon avoids edge-of-day timezone surprises when we later format the
  // stamp back to "juin 2026".
  return new Date(`${str}T12:00:00`);
}

function sameDateInput(timestamp, str) {
  return timestampToDateInput(timestamp) === str;
}

const WEEK_ORDER = ["Lundi", "Mardi", "Mercredi", "Jeudi", "Vendredi", "Samedi", "Dimanche"];
// JavaScript getDay() returns 0=Sunday, 1=Monday…
const DAY_INDEX = { Dimanche: 0, Lundi: 1, Mardi: 2, Mercredi: 3, Jeudi: 4, Vendredi: 5, Samedi: 6 };
// Single kanji per weekday — month / fire / water / wood / metal / earth / sun.
const DAY_KANJI = {
  Lundi: "月", Mardi: "火", Mercredi: "水", Jeudi: "木",
  Vendredi: "金", Samedi: "土", Dimanche: "日",
};

// Walks the calendar from `now` to the next instance of this course (same
// weekday + start time). Returns a Date, or null if the course's day name
// isn't a recognised French weekday.
function nextOccurrence(course, now) {
  const target = DAY_INDEX[course.day];
  if (target === undefined) return null;
  const [h, m] = course.start.split(":").map(Number);
  const next = new Date(now);
  next.setHours(h, m, 0, 0);
  let diff = (target - now.getDay() + 7) % 7;
  if (diff === 0 && next <= now) diff = 7;
  next.setDate(next.getDate() + diff);
  return next;
}

// Same idea, but if today's instance is currently running we return it
// instead of jumping to next week — that way the "Mon prochain cours"
// card stays visible during the session (with a progress bar) and only
// rotates to the next occurrence once it's over.
function classOccurrence(course, now) {
  const target = DAY_INDEX[course.day];
  if (target === undefined) return null;
  const [hS, mS] = course.start.split(":").map(Number);
  const [hE, mE] = (course.end || course.start).split(":").map(Number);
  if (now.getDay() === target) {
    const start = new Date(now); start.setHours(hS, mS, 0, 0);
    const end = new Date(now); end.setHours(hE, mE, 0, 0);
    if (now >= start && now < end) {
      return { when: start, end, inProgress: true };
    }
  }
  const start = new Date(now); start.setHours(hS, mS, 0, 0);
  let diff = (target - now.getDay() + 7) % 7;
  if (diff === 0 && start <= now) diff = 7;
  start.setDate(start.getDate() + diff);
  const end = new Date(start); end.setHours(hE, mE, 0, 0);
  return { when: start, end, inProgress: false };
}

// Saison de la FFAB : 1er septembre → 31 août. Renvoie {start, end} en
// millisecondes pour borner les compteurs "cette saison" et la frise.
function currentSeasonRange(now = new Date()) {
  const startYear = now.getMonth() < 8 ? now.getFullYear() - 1 : now.getFullYear();
  const start = new Date(startYear, 8, 1, 0, 0, 0, 0);
  const end = new Date(startYear + 1, 7, 31, 23, 59, 59, 999);
  return { start: start.getTime(), end: end.getTime(), label: `${startYear}–${String(startYear + 1).slice(-2)}` };
}

// Combien d'années entières depuis `timestamp` jusqu'à maintenant — utilisé
// pour les badges d'ancienneté (1 / 5 / 10 ans de pratique).
function yearsSince(timestamp) {
  return Math.floor(monthsSince(timestamp) / 12);
}

// True if both timestamps fall on the same local calendar day. Used to
// detect "already pointed today" in the Pointage modal.
function isSameLocalDay(msA, msB) {
  if (!msA || !msB) return false;
  const a = new Date(msA);
  const b = new Date(msB);
  return a.getFullYear() === b.getFullYear()
    && a.getMonth() === b.getMonth()
    && a.getDate() === b.getDate();
}

// Début de la semaine CALENDAIRE (lundi 00:00 local) contenant `ms`. Sert à
// regrouper les présences par semaine réelle plutôt que par tranche de 7 j
// glissante — sinon un cours fait il y a 6 j 23 h tombe dans la mauvaise
// barre selon l'heure courante.
function startOfWeekMs(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  const dow = (d.getDay() + 6) % 7; // lundi = 0, dimanche = 6
  d.setDate(d.getDate() - dow);
  return d.getTime();
}

// ── Vacances scolaires (exclusion d'assiduité des enfants) ──────────────
// Les cours Aiki Baby et Jeunes s'arrêtent pendant les vacances scolaires ;
// les séniors/adultes continuent. On exclut donc ces périodes de l'assiduité
// des enfants seulement. Noël et été sont intégrés automatiquement ; les
// autres (Toussaint, hiver, printemps…) sont ajoutés à la main par le prof.
const CHILD_GROUP_IDS = new Set(["aiki-baby", "jeunes"]);
const isChildGroupId = (gid) => CHILD_GROUP_IDS.has(gid);

// Vacances Noël + été intégrées pour la saison démarrant l'année `sy`
// (1er sept année sy → 31 août année sy+1). Dates approximatives, le prof
// peut ajouter des périodes précises en plus.
function builtinChildBreaks(sy) {
  return [
    { start: new Date(sy, 11, 20, 0, 0, 0).getTime(), end: new Date(sy + 1, 0, 5, 23, 59, 59).getTime(), label: "Vacances de Noël", builtin: true },
    { start: new Date(sy + 1, 6, 5, 0, 0, 0).getTime(), end: new Date(sy + 1, 7, 31, 23, 59, 59).getTime(), label: "Vacances d'été", builtin: true },
  ];
}

// Vacances scolaires des ENFANTS : calendrier officiel (Académie de Corse,
// via l'API open data) ; repli sur des dates approximatives (Noël + été)
// tant que l'API n'a rien renvoyé. Plus de saisie manuelle.
function childBreakRanges(officialRanges, seasonStartYear) {
  return (officialRanges && officialRanges.length)
    ? officialRanges
    : builtinChildBreaks(seasonStartYear);
}

// URL de l'open data officiel (Ministère de l'Éducation).
const SCHOOL_CAL_URL = "https://data.education.gouv.fr/api/explore/v2.1/catalog/datasets/fr-en-calendrier-scolaire/records";

// Récupère le calendrier scolaire officiel de l'Académie de Corse pour la
// saison en cours, avec cache localStorage (30 j) et repli silencieux.
// Renvoie [{start,end,label,official:true}] (ms).
function useSchoolHolidays(seasonStart, seasonEnd) {
  const [ranges, setRanges] = useState([]);
  useEffect(() => {
    if (!seasonStart || !seasonEnd) return undefined;
    const sStr = new Date(seasonStart).toISOString().slice(0, 10);
    const eStr = new Date(seasonEnd).toISOString().slice(0, 10);
    const key = `kanjo.holidays.corse.${sStr}`;
    try {
      const c = JSON.parse(localStorage.getItem(key) || "null");
      if (c && Array.isArray(c.ranges) && Date.now() - c.at < 30 * 86400000) setRanges(c.ranges);
    } catch { /* cache illisible */ }
    const where = `location="Corse" and population in ("-","Élèves") and end_date>="${sStr}" and start_date<="${eStr}"`;
    const url = `${SCHOOL_CAL_URL}?where=${encodeURIComponent(where)}&limit=60&order_by=start_date`;
    let cancelled = false;
    fetch(url)
      .then((r) => r.json())
      .then((j) => {
        if (cancelled) return;
        const seen = new Set();
        const out = [];
        for (const r of j.results || []) {
          const start = Date.parse(r.start_date);
          const end = Date.parse(r.end_date);
          if (!start || !end) continue;
          // Dédoublonnage par libellé + début (le dataset a parfois 2 lignes
          // pour une même période, ex. été élèves/enseignants).
          const k = `${r.description}|${new Date(start).toISOString().slice(0, 10)}`;
          if (seen.has(k)) continue;
          seen.add(k);
          out.push({ start, end, label: r.description || "Vacances scolaires", official: true });
        }
        if (out.length) {
          setRanges(out);
          try { localStorage.setItem(key, JSON.stringify({ at: Date.now(), ranges: out })); } catch { /* quota */ }
        }
      })
      .catch(() => { /* hors-ligne : on garde le cache / le repli */ });
    return () => { cancelled = true; };
  }, [seasonStart, seasonEnd]);
  return ranges;
}

const inAnyRange = (ms, ranges) => (ranges || []).some((r) => ms >= r.start && ms <= r.end);

// Nombre de jours entre deux instants en EXCLUANT les jours de vacances.
function daysExcludingBreaks(fromMs, toMs, ranges) {
  const DAY = 86400000;
  let total = Math.max(0, Math.floor((toMs - fromMs) / DAY));
  for (const r of ranges || []) {
    const s = Math.max(fromMs, r.start);
    const e = Math.min(toMs, r.end);
    if (e > s) total -= Math.floor((e - s) / DAY);
  }
  return Math.max(0, total);
}


// Audience d'un cours : déduit du titre, pour filtrer la liste de pointage.
// "all" = tout adhérent · "adultes" = ≥ ADULT_AGE_THRESHOLD · "enfants" = < seuil.
// Les cours adultes (armes, self-défense, séniors, ados) sont rangés en
// "adultes" : tous nos enfants (< 13 ans) sont en dehors du public visé.
function courseAudience(course) {
  const t = (course?.title || "").toLocaleLowerCase("fr");
  if (
    t.includes("aïkitaïso") || t.includes("aikitaiso") ||
    t.includes("adulte") ||
    t.includes("ados") ||
    t.includes("arme") ||
    t.includes("bokken") ||
    t.includes("self-défense") || t.includes("self defense") ||
    t.includes("sénior") || t.includes("senior")
  ) return "adultes";
  if (t.includes("enfant") || t.includes("baby") || t.includes("bébé") || t.includes("bebe")) return "enfants";
  return "all";
}

// Un adhérent doit-il voir cet appel ? Filtre par catégorie d'âge
// (enfant/adulte) et par lieu de pratique. Les fiches sans birthYM ou
// sans practiceLocations restent permissives (on les laisse voir
// pour ne perdre personne).
function memberSeesRollCall(member, rc) {
  if (!member || !rc || rc.type !== "presence") return true;
  // Audience — par groupe (Aiki Baby / Jeunes / Adultes). Les fiches sans
  // groupe connu (ni manuel ni date de naissance) restent permissives.
  const grp = memberGroup(member);
  const target = courseGroup(rc?.target || "");
  if (target && grp && grp !== target) return false;
  // Lieu
  if (rc.location && rc.location !== "Tout le club") {
    const locs = Array.isArray(member.practiceLocations) && member.practiceLocations.length > 0
      ? member.practiceLocations
      : null;
    if (locs && !locs.includes(rc.location)) return false;
  }
  return true;
}

function relativeDayLabel(date, now) {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const target = new Date(date);
  target.setHours(0, 0, 0, 0);
  const days = Math.round((target - today) / 86400000);
  if (days === 0) return "Aujourd'hui";
  if (days === 1) return "Demain";
  const name = WEEK_ORDER[(date.getDay() + 6) % 7];
  return days === 7 ? `${name} prochain` : name;
}

// Date relative pour une annonce ou un stage publié : "Aujourd'hui",
// "Hier", "il y a N jours" jusqu'à 6 j, puis date courte ensuite.
function relativePastLabel(ts) {
  const ms = timestampMillis(ts);
  if (!ms) return "";
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const target = new Date(ms);
  target.setHours(0, 0, 0, 0);
  const days = Math.round((today - target) / 86400000);
  if (days <= 0) return "Aujourd'hui";
  if (days === 1) return "Hier";
  if (days < 7) return `il y a ${days} jours`;
  return new Date(ms).toLocaleDateString("fr-FR", { day: "numeric", month: "short" });
}

const LOGO_COSTA_VERDE = "/branding/logo-kanjo.png";

// ---- Visual helpers ----

function Seal({ children, tone = "ink" }) {
  const tones = {
    ink: "border-ink text-ink",
    red: "border-vermillion-500 text-vermillion-500",
    amber: "border-amber-600 text-amber-600",
    fade: "border-sand-300 text-sand-400",
  };
  return (
    <div
      className={`w-9 h-9 rounded-full border-2 flex items-center justify-center text-[11px] font-display font-bold shrink-0 ${tones[tone]}`}
    >
      {children}
    </div>
  );
}

function Mark() {
  return (
    <svg viewBox="0 0 40 40" className="w-8 h-8">
      <circle cx="20" cy="20" r="19" fill="none" stroke="#c9a24d" strokeWidth="1.5" />
      <path
        d="M20 4 A16 16 0 1 0 20 36 A11 11 0 1 1 20 4"
        fill="#c9a24d"
      />
      <circle cx="26" cy="13" r="3.2" fill="#e2c488" />
    </svg>
  );
}

// Enso — an open circle drawn in one breath. Used as the visual signature
// for empty / contemplative states in the app.
function Enso({ className = "" }) {
  return (
    <svg viewBox="0 0 100 100" className={className} aria-hidden>
      <defs>
        <linearGradient id="ensoStroke" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#c9a24d" stopOpacity="0.85" />
          <stop offset="100%" stopColor="#c9a24d" stopOpacity="0.35" />
        </linearGradient>
      </defs>
      <path
        d="M 50 12
           A 38 38 0 1 1 24 22
           A 38 38 0 0 1 76 78"
        fill="none"
        stroke="url(#ensoStroke)"
        strokeWidth="3.5"
        strokeLinecap="round"
      />
      <circle cx="75" cy="78" r="2.2" fill="#d62828" />
    </svg>
  );
}

const STATUS_LABEL = {
  normal: null,
  changement: "Changement",
  annule: "Annulé",
  "a-venir": "À venir",
};

const STATUS_TONE = {
  normal: "ink",
  changement: "amber",
  annule: "red",
  "a-venir": "fade",
};

function CourseCard({ c, profMode, profName, onProfChange, onStatusChange }) {
  const isCancelled = c.status === "annule";
  const dayAbbr = c.day.slice(0, 3).toUpperCase();
  const initials = profInitials(c.prof);
  // Message WhatsApp adapté à l'état du cours. Le prof choisit le groupe
  // dans WhatsApp ; aucun numéro requis.
  const jour = String(c.day || "").toLowerCase();
  const heure = String(c.start || "").replace(":", "h");
  const coursLabel = `cours ${String(c.title || "").replace(/\s*\([^)]*\)\s*$/, "")}`;
  const sign = `— ${profName ? `${profName}, ` : ""}Kanjo Aïkido Isulanu`;
  let waLabel = "Prévenir le changement de prof";
  let waMsg = `Bonjour, le ${coursLabel} de ${jour} (${heure}) sera désormais assuré par ${c.prof}. ${sign}`;
  if (c.status === "annule") {
    waLabel = "Prévenir l'annulation";
    waMsg = `Bonjour, le ${coursLabel} de ${jour} (${heure}) est annulé. On vous tient au courant pour la reprise. ${sign}`;
  } else if (c.status === "changement") {
    waLabel = "Prévenir le changement d'horaire";
    waMsg = `Bonjour, changement d'horaire pour le ${coursLabel} de ${jour}. Merci de vérifier le planning dans l'app. ${sign}`;
  }
  const waHref = `https://wa.me/?text=${encodeURIComponent(waMsg)}`;
  const STATUS_OPTS = [
    { id: "normal", label: "Normal" },
    { id: "annule", label: "Annulé" },
    { id: "changement", label: "Chgt horaire" },
  ];
  return (
    <div className={`bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[18px] p-4 flex gap-[15px] shadow-card ${isCancelled ? "opacity-70" : ""}`}>
      <div className="flex-none w-[60px] border-r border-[rgba(34,30,24,0.09)] pr-[13px]">
        <div className="text-[10px] tracking-mark text-gold uppercase font-bold">{dayAbbr}</div>
        <div className={`font-serif text-[23px] font-semibold mt-[5px] tabular-nums leading-none ${isCancelled ? "text-ink-muted line-through" : "text-ink"}`}>
          {c.start}
        </div>
        <div className="text-[11px] text-ink-muted tabular-nums mt-0.5">{c.end}</div>
      </div>
      <div className="flex-1 min-w-0">
        <div className={`font-serif text-[17px] font-semibold leading-tight ${isCancelled ? "text-ink-muted line-through" : "text-ink"}`}>
          {c.title}
        </div>
        {STATUS_LABEL[c.status] && (
          <div className={`mt-2 inline-flex items-center gap-1 text-[10px] font-bold tracking-section uppercase rounded-full px-2.5 py-0.5 ${
            c.status === "annule"
              ? "bg-[rgba(220,38,38,0.10)] text-vermillion-500"
              : c.status === "changement"
              ? "bg-[rgba(245,158,11,0.12)] text-amber-700"
              : "bg-[rgba(31,58,46,0.09)] text-pine"
          }`}>
            {c.status === "annule" ? <X size={10} strokeWidth={3} /> :
             c.status === "changement" ? <AlertTriangle size={10} /> :
             <Clock size={10} />}
            {STATUS_LABEL[c.status]}
          </div>
        )}
        {c.note && (
          <div className="text-[11.5px] text-ink-soft mt-2 flex items-start gap-1.5 leading-snug">
            <AlertTriangle size={11} className="mt-0.5 shrink-0 text-gold" />
            {c.note}
          </div>
        )}
        <div className="flex items-center gap-2 mt-3">
          <div className="w-[26px] h-[26px] rounded-full bg-pine text-paper text-[9.5px] font-extrabold flex items-center justify-center shrink-0">
            {initials}
          </div>
          {profMode ? (
            <select
              value={c.prof}
              onChange={(e) => onProfChange(c.id, e.target.value)}
              className={`text-[12.5px] bg-transparent border border-dashed rounded px-1.5 py-0.5 focus:outline-none focus:border-pine flex-1 min-w-0 ${
                c.prof === PROF_PLACEHOLDER
                  ? "border-vermillion-500 text-vermillion-500 font-semibold"
                  : "border-[rgba(34,30,24,0.18)] text-ink"
              }`}
            >
              <option value={PROF_PLACEHOLDER}>{PROF_PLACEHOLDER}</option>
              {PROFS.map((p) => (
                <option key={p} value={p}>{p}</option>
              ))}
            </select>
          ) : (
            <span className={`text-[12.5px] ${c.prof === PROF_PLACEHOLDER ? "italic text-ink-muted" : "text-ink"}`}>
              {c.prof}
            </span>
          )}
        </div>

        {/* Mode prof : statut du cours + prévenir le groupe sur WhatsApp. */}
        {profMode && onStatusChange && (
          <div className="mt-3 pt-3 border-t border-[rgba(34,30,24,0.07)]">
            <div className="flex items-center gap-1.5 flex-wrap">
              {STATUS_OPTS.map((s) => {
                const active = (c.status || "normal") === s.id;
                return (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => onStatusChange(c.id, s.id)}
                    className={`text-[11px] font-semibold rounded-full px-2.5 py-1 border transition-colors ${
                      active
                        ? (s.id === "annule" ? "bg-vermillion-500 text-cream border-vermillion-500" : s.id === "changement" ? "bg-amber-500/80 text-paper border-amber-500/80" : "bg-pine text-paper border-pine")
                        : "bg-paper-card text-ink-soft border-[rgba(201,162,77,0.25)]"
                    }`}
                  >
                    {s.label}
                  </button>
                );
              })}
            </div>
            <a
              href={waHref}
              className="mt-2 w-full text-[12px] font-semibold text-paper bg-[#1f8a4c] rounded-lg px-3 py-2 flex items-center justify-center gap-1.5 shadow-card"
            >
              📲 {waLabel} (WhatsApp)
            </a>
            <div className="text-[10px] text-ink-muted mt-1 leading-snug">
              Ouvre WhatsApp avec le message — choisis le groupe puis envoie.
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function PresenceCard({ a, response, aggregate, allMembers, onRespond, profMode, isAdmin, onTogglePin, onDelete }) {
  // Compteurs réels depuis Firestore (sub-collection /responses). Si
  // l'agrégat n'est pas encore chargé on retombe sur le compte local
  // baseline + propre voix pour ne pas afficher 0 / 0 le temps du fetch.
  const agg = aggregate || { presents: 0, absents: 0, presentIds: [], absentIds: [] };
  const presentCount = agg.presents || ((a.baselinePresent ?? 0) + (response === "present" ? 1 : 0));
  const absentCount = agg.absents || ((a.baselineAbsent ?? 0) + (response === "absent" ? 1 : 0));
  const total = Math.max(presentCount + absentCount, 8);
  const pct = Math.min(100, Math.round((presentCount / total) * 100));
  const initials = a.initials || profInitials(a.author);

  // Pour le prof : résout les licences en prénoms via allMembers pour
  // afficher la liste des votants.
  const memberById = new Map((allMembers || []).map((m) => [m.id, m]));
  const nameOf = (id) => {
    const m = memberById.get(id);
    return m ? `${m.firstName} ${m.lastName}` : id;
  };
  const presentList = (agg.presentIds || []).map(nameOf);
  const absentList = (agg.absentIds || []).map(nameOf);

  return (
    <div className={`rounded-[18px] bg-paper-card border p-[18px] shadow-card animate-slide-up ${
      a.pinned ? "border-gold/55 shadow-pinned" : "border-[rgba(34,30,24,0.07)]"
    }`}>
      <div className="flex items-center gap-2.5">
        <div className="w-[30px] h-[30px] rounded-full bg-pine text-paper text-[10px] font-extrabold flex items-center justify-center shrink-0">
          {initials}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <div className="text-[13px] font-bold text-ink">{a.author}</div>
            {a.pinned && <PinnedBadge />}
          </div>
          <div className="text-[11px] text-ink-muted">
            Appel · {relativePastLabel(a.createdAt) || a.date}
          </div>
        </div>
        <span className="text-[10px] tracking-section uppercase bg-[rgba(31,58,46,0.09)] text-pine px-2.5 py-1 rounded-full font-bold shrink-0">
          {a.target}
        </span>
        {isAdmin && (
          <AdminActions pinned={a.pinned} onTogglePin={onTogglePin} onDelete={onDelete} />
        )}
      </div>
      <div className="text-[13.5px] text-ink-body leading-[1.55] mt-3 whitespace-pre-line">{a.body}</div>
      <div className="grid grid-cols-2 gap-2.5 mt-3.5">
        <button
          onClick={() => onRespond(a.id, "present")}
          className={`flex items-center justify-center gap-1.5 text-[12.5px] font-semibold py-2.5 rounded-[12px] border transition-all active:scale-[0.98] ${
            response === "present"
              ? "bg-pine text-paper border-pine shadow-card"
              : "bg-paper text-ink-soft border-[rgba(34,30,24,0.12)]"
          }`}
        >
          <Check size={14} />
          Présent
        </button>
        <button
          onClick={() => onRespond(a.id, "absent")}
          className={`flex items-center justify-center gap-1.5 text-[12.5px] font-semibold py-2.5 rounded-[12px] border transition-all active:scale-[0.98] ${
            response === "absent"
              ? "bg-night text-cream border-ink shadow-card"
              : "bg-paper text-ink-soft border-[rgba(34,30,24,0.12)]"
          }`}
        >
          <X size={14} />
          Pas là
        </button>
      </div>
      {profMode && (
        <div className="mt-4 pt-3 border-t border-[rgba(34,30,24,0.07)]">
          <div className="h-1.5 bg-[rgba(34,30,24,0.07)] rounded-full overflow-hidden">
            <div
              className="h-full bg-gold-bar rounded-full transition-all duration-500 ease-out"
              style={{ width: `${pct}%` }}
            />
          </div>
          <div className="text-[11px] text-ink-soft mt-2 tabular-nums">
            <span className="text-pine font-semibold">{presentCount}</span> présent{presentCount > 1 ? "s" : ""}
            {" · "}
            <span className="text-vermillion-500 font-semibold">{absentCount}</span> absent{absentCount > 1 ? "s" : ""}
          </div>
          {(presentList.length > 0 || absentList.length > 0) && (
            <div className="mt-2 grid grid-cols-2 gap-3 text-[11px]">
              <div>
                <div className="text-[10px] tracking-section font-bold uppercase text-pine">
                  Présents
                </div>
                {presentList.length === 0 ? (
                  <div className="text-ink-muted italic mt-0.5">—</div>
                ) : (
                  <ul className="mt-0.5 space-y-0.5">
                    {presentList.map((n) => (
                      <li key={n} className="text-ink-soft">· {n}</li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                <div className="text-[10px] tracking-section font-bold uppercase text-vermillion-500">
                  Absents
                </div>
                {absentList.length === 0 ? (
                  <div className="text-ink-muted italic mt-0.5">—</div>
                ) : (
                  <ul className="mt-0.5 space-y-0.5">
                    {absentList.map((n) => (
                      <li key={n} className="text-ink-soft">· {n}</li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function PinnedBadge() {
  return (
    <div className="inline-flex items-center gap-1 text-[9.5px] font-bold tracking-section text-gold uppercase">
      <Pin size={9} fill="currentColor" />
      Épinglée
    </div>
  );
}

function AdminActions({ pinned, onTogglePin, onDelete }) {
  return (
    <div className="flex items-center gap-0.5 shrink-0 -mr-1">
      <button
        type="button"
        onClick={onTogglePin}
        className="p-1.5 rounded-full hover:bg-[rgba(34,30,24,0.06)] active:bg-[rgba(34,30,24,0.1)] transition-colors"
        title={pinned ? "Désépingler" : "Épingler en haut"}
      >
        <Pin
          size={14}
          className={pinned ? "text-gold" : "text-ink-muted"}
          fill={pinned ? "currentColor" : "none"}
          strokeWidth={pinned ? 2 : 1.8}
        />
      </button>
      <button
        type="button"
        onClick={onDelete}
        className="p-1.5 rounded-full hover:bg-[rgba(220,38,38,0.08)] transition-colors"
        title="Supprimer"
      >
        <Trash2 size={14} className="text-ink-muted hover:text-vermillion-500" />
      </button>
    </div>
  );
}

function AnnouncementCard({ a, isAdmin, onTogglePin, onDelete }) {
  const initials = a.initials || profInitials(a.author);
  return (
    <div className={`bg-paper-card border rounded-[18px] p-[18px] shadow-card transition-colors ${
      a.pinned ? "border-gold/55 shadow-pinned" : "border-[rgba(34,30,24,0.07)]"
    }`}>
      <div className="flex items-center gap-2.5">
        <div className={`w-[30px] h-[30px] rounded-full text-cream text-[10px] font-extrabold flex items-center justify-center shrink-0 ${
          a.pinned ? "bg-gold" : "bg-pine"
        }`}>
          {initials}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <div className="text-[13px] font-bold text-ink">{a.author}</div>
            {a.pinned && <PinnedBadge />}
          </div>
          <div className="text-[11px] text-ink-muted">{relativePastLabel(a.createdAt) || a.date}</div>
        </div>
        <span className="text-[10px] tracking-section uppercase bg-[rgba(31,58,46,0.09)] text-pine px-2.5 py-1 rounded-full font-bold shrink-0">
          {a.target}
        </span>
        {isAdmin && (
          <AdminActions pinned={a.pinned} onTogglePin={onTogglePin} onDelete={onDelete} />
        )}
      </div>
      <div className="text-[13.5px] text-ink-body leading-[1.55] mt-3 whitespace-pre-line">{a.body}</div>
      {a.afficheUrl && (
        <a href={a.afficheUrl} target="_blank" rel="noopener noreferrer" className="block mt-3 rounded-[12px] overflow-hidden border border-[rgba(201,162,77,0.18)]">
          <img src={a.afficheUrl} alt="Affiche du stage" loading="lazy" className="w-full max-h-[380px] object-cover" />
        </a>
      )}
      {a.type !== "presence" && (
        <div className="mt-3 pt-2.5 border-t border-[rgba(201,162,77,0.12)] flex justify-end">
          <a
            href={`https://wa.me/?text=${encodeURIComponent(a.body)}`}
            className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-[#1f8a4c]"
            title="Partager sur WhatsApp"
          >
            <Share2 size={13} /> Partager
          </a>
        </div>
      )}
    </div>
  );
}

function GradeCard({ g }) {
  if (g.stub) {
    return (
      <div className="rounded-2xl overflow-hidden border border-sand-200 shadow-card">
        <div className={`px-4 py-3 ${g.barClass}`}>
          <div className="font-display text-[16px] font-extrabold text-white tracking-tight">{g.label}</div>
          <div className="text-[11px] text-white/80">{g.belt}</div>
        </div>
        <div className="bg-white p-4 text-[12.5px] text-sand-400 italic">
          Fiche en cours de rédaction — à compléter avec Sébastien.
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-2xl overflow-hidden border border-sand-200 shadow-card">
      <div className={`px-4 py-3 flex items-center justify-between ${g.barClass}`}>
        <div>
          <div className={`font-display text-[16px] font-extrabold tracking-tight ${g.id === "6kyu" ? "text-ink" : "text-white"}`}>
            {g.label}
          </div>
          <div className={`text-[11px] ${g.id === "6kyu" ? "text-sand-500" : "text-white/80"}`}>
            {g.belt}
          </div>
        </div>
        <div className={`text-right ${g.id === "6kyu" ? "text-sand-500" : "text-white/80"}`}>
          <div className="text-[9px] font-semibold tracking-seal uppercase">Durée minimale</div>
          <div className="text-[11px] font-medium max-w-[120px]">{g.duration}</div>
        </div>
      </div>

      <div className="bg-white p-4 space-y-3.5">
        {g.note && (
          <div className="text-[10px] font-bold tracking-seal text-sand-50 bg-night inline-block px-2 py-1 rounded">
            {g.note.toUpperCase()}
          </div>
        )}

        {g.basics && (
          <div>
            <div className="text-[10.5px] font-bold tracking-seal text-sand-400 mb-1.5">
              BASES ATTENDUES
            </div>
            <div className="text-[12.5px] text-ink-soft leading-relaxed border-l-2 border-sand-200 pl-3">
              {g.basics}
            </div>
          </div>
        )}

        {g.attacks.length > 0 && (
          <div>
            <div className="text-[10.5px] font-bold tracking-seal text-sand-400 mb-1.5">
              ATTAQUES TRAVAILLÉES
            </div>
            <div className="flex flex-wrap gap-1.5">
              {g.attacks.map((a) => (
                <span
                  key={a}
                  className="text-[11px] font-medium text-ink-soft bg-sand-100 px-2 py-1 rounded-full"
                >
                  {a}
                </span>
              ))}
            </div>
          </div>
        )}

        {g.sections.map((s) => (
          <div key={s.title} className="rounded-xl overflow-hidden border border-sand-200">
            <div className="bg-night text-sand-50 text-[11px] font-semibold px-3 py-1.5">
              {s.title}
            </div>
            <div className="divide-y divide-sand-100">
              {s.rows.map((r) => (
                <div key={r.attack} className="flex gap-3 px-3 py-2 text-[12px]">
                  <div className="font-semibold text-ink w-[100px] shrink-0">{r.attack}</div>
                  <div className="text-ink-soft">{r.techniques}</div>
                </div>
              ))}
            </div>
          </div>
        ))}

        {g.extras.map((ex) => (
          <div key={ex.title} className="bg-amber-50 border-l-2 border-amber-400 rounded-r-xl p-3">
            <div className="text-[10.5px] font-bold tracking-seal text-amber-700 mb-1.5">
              {ex.title.toUpperCase()}
            </div>
            <div className="space-y-1">
              {ex.rows.map((r) => (
                <div key={r.label} className="text-[12px] text-ink-soft">
                  <span className="font-semibold">{r.label}</span> — {r.value}
                </div>
              ))}
            </div>
          </div>
        ))}

        {g.culture.length > 0 && (
          <div className="bg-sand-50 rounded-xl p-3 space-y-1.5">
            <div className="flex items-center gap-1.5 text-[10.5px] font-bold tracking-seal text-sand-500">
              <div className="w-3 h-3 rounded-full border border-sand-400" />
              CULTURE &amp; HISTOIRE
            </div>
            {g.culture.map((c, i) => (
              <div key={i} className="text-[12px] text-ink-soft leading-relaxed pl-1">
                · {c}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// Belt colours and Japanese romaji names — surface tokens reused by the new
// Grades hero / timeline. Mirror the spec in the design handoff.
const BELT_COLOR = {
  debutant: "#F5F2EB",
  "6kyu": "#FFFFFF",
  "5kyu": "#E6B422",
  "4kyu": "#D97A2B",
  "3kyu": "#4E8B5B",
  "2kyu": "#3A6B9A",
  "1kyu": "#5A3A26",
  shodan: "#161616",
  nidan: "#161616",
  sandan: "#161616",
  yondan: "#161616",
  godan: "#161616",
};
const BELT_JP = {
  debutant: "Shoshinsha",
  "6kyu": "Rokyū",
  "5kyu": "Gokyū",
  "4kyu": "Yonkyū",
  "3kyu": "Sankyū",
  "2kyu": "Nikyū",
  "1kyu": "Ikkyū",
  shodan: "Shodan",
  nidan: "Nidan",
  sandan: "Sandan",
  yondan: "Yondan",
  godan: "Godan",
};

function ProgrammeContent({ g }) {
  if (g.stub) {
    return (
      <div className="text-[13px] italic text-ink-muted leading-relaxed">
        Fiche en cours de rédaction — à compléter avec Sébastien.
      </div>
    );
  }
  return (
    <div className="space-y-4">
      {g.note && (
        <div className="inline-block text-[10px] font-bold tracking-section uppercase bg-night text-cream px-2.5 py-1 rounded">
          {g.note}
        </div>
      )}
      {g.basics && (
        <div>
          <div className="text-[10.5px] font-bold tracking-section text-ink-soft mb-1.5 uppercase">
            Bases attendues
          </div>
          <div className="text-[13px] text-ink-body leading-[1.55] border-l-2 border-gold/60 pl-3">
            {g.basics}
          </div>
        </div>
      )}
      {g.attacks.length > 0 && (
        <div>
          <div className="text-[10.5px] font-bold tracking-section text-ink-soft mb-1.5 uppercase">
            Attaques travaillées
          </div>
          <div className="flex flex-wrap gap-1.5">
            {g.attacks.map((a) => (
              <span
                key={a}
                className="text-[11.5px] font-semibold text-pine bg-[rgba(31,58,46,0.09)] px-2.5 py-1 rounded-full"
              >
                {a}
              </span>
            ))}
          </div>
        </div>
      )}
      {g.sections.map((s) => (
        <div key={s.title} className="rounded-[14px] overflow-hidden border border-[rgba(34,30,24,0.07)]">
          <div className="bg-pine text-paper text-[11px] font-bold tracking-section uppercase px-3 py-2">
            {s.title}
          </div>
          <div className="divide-y divide-[rgba(34,30,24,0.06)] bg-paper">
            {s.rows.map((r) => (
              <div key={r.attack} className="flex gap-3 px-3 py-2.5 text-[12.5px]">
                <div className="font-semibold text-ink w-[100px] shrink-0">{r.attack}</div>
                <div className="text-ink-body">{r.techniques}</div>
              </div>
            ))}
          </div>
        </div>
      ))}
      {g.extras.map((ex) => (
        <div key={ex.title} className="bg-gold-400/10 border-l-2 border-gold rounded-r-[14px] p-3.5">
          <div className="text-[10.5px] font-bold tracking-section text-gold uppercase mb-1.5">
            {ex.title}
          </div>
          <div className="space-y-1">
            {ex.rows.map((r) => (
              <div key={r.label} className="text-[12.5px] text-ink-body">
                <span className="font-semibold">{r.label}</span> — {r.value}
              </div>
            ))}
          </div>
        </div>
      ))}
      {g.culture.length > 0 && (
        <div className="bg-paper rounded-[14px] p-3.5 border border-[rgba(34,30,24,0.07)] space-y-1.5">
          <div className="flex items-center gap-1.5 text-[10.5px] font-bold tracking-section text-ink-soft uppercase">
            <div className="w-3 h-3 rounded-full border border-gold" />
            Culture &amp; histoire
          </div>
          {g.culture.map((c, i) => (
            <div key={i} className="text-[12.5px] text-ink-body leading-relaxed pl-1">
              · {c}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function GradesTab({
  member,
  licence,
  fallbackGradeId,
  setFallbackGradeId,
  viewedGradeId,
  setViewedGradeId,
  onCreateProfile,
  profMode,
  onEditMyGrade,
}) {
  // When a member is signed in, the prof drives the grade — we use the
  // value from Firestore. Anonymous browsing falls back to a local picker
  // so prospects can still explore the progression ladder.
  const signedIn = Boolean(member);
  const currentGradeId = signedIn ? member.grade || GRADES[0].id : fallbackGradeId;
  const current = GRADES.find((g) => g.id === currentGradeId) || GRADES[0];
  const currentIdx = GRADES.findIndex((g) => g.id === current.id);
  const next = currentIdx >= 0 && currentIdx < GRADES.length - 1 ? GRADES[currentIdx + 1] : null;
  const viewed = GRADES.find((g) => g.id === viewedGradeId) || next || current;

  const obtainedLabel = signedIn ? formatObtained(member.gradeObtainedAt) : null;
  const targetMonths = next ? MIN_MONTHS_TO_REACH[next.id] || 0 : 0;
  const elapsedMonths = signedIn && member.gradeObtainedAt ? monthsSince(member.gradeObtainedAt) : 0;
  const progressPct =
    targetMonths > 0 ? Math.min(100, Math.round((elapsedMonths / targetMonths) * 100)) : 0;
  const monthsLeft = Math.max(0, targetMonths - elapsedMonths);

  return (
    <div key="progression" className="pb-7 animate-slide-in-right">
      {/* Header */}
      <div className="px-5 pt-[calc(env(safe-area-inset-top)+3.75rem)]">
        <div className="text-[10.5px] font-bold tracking-seal text-gold uppercase">
          Progression FFAB
        </div>
        <div className="font-serif text-[36px] font-semibold leading-none mt-2 text-ink">
          Grades
        </div>
        <div className="text-[13px] text-ink-soft mt-1.5">
          {signedIn ? `${member.firstName} ${member.lastName}` : "Votre chemin sur le tatami"}
        </div>
      </div>

      {/* Profile CTA — only visible when not yet onboarded */}
      {!signedIn && (
        <button
          onClick={onCreateProfile}
          className="mx-5 mt-5 w-[calc(100%-2.5rem)] flex items-center gap-3 text-left bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[18px] px-4 py-3.5 shadow-card transition-colors hover:border-pine/30"
        >
          <div className="w-10 h-10 rounded-full bg-pine flex items-center justify-center shrink-0">
            <UserPlus size={17} className="text-paper" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="font-serif text-[15px] font-semibold text-ink">
              M'identifier
            </div>
            <div className="text-[12px] text-ink-soft leading-snug mt-0.5">
              Renseigne ton n° de licence FFAB pour suivre ta progression.
            </div>
          </div>
          <ChevronDown size={14} className="text-ink-muted -rotate-90" />
        </button>
      )}

      {/* Grade actuel hero */}
      <div className="mx-5 mt-[22px] rounded-[24px] bg-hero-pine text-cream p-6 relative overflow-hidden shadow-heroDark">
        <div className="flex items-center gap-[14px]">
          <div
            className="w-[14px] h-[54px] rounded-[5px] shadow-[0_0_0_1.5px_rgba(241,232,210,0.5)] shrink-0"
            style={{ backgroundColor: BELT_COLOR[current.id] }}
          />
          <div className="min-w-0 flex-1">
            <div className="text-[10.5px] font-bold tracking-section text-gold-400 uppercase">
              Grade actuel
            </div>
            <div className="font-serif text-[32px] font-semibold leading-[1.05] mt-1">
              {current.label}
            </div>
            <div className="text-[12px] text-cream/70 mt-0.5">
              {signedIn && obtainedLabel ? `Obtenu en ${obtainedLabel}` : current.belt}
            </div>
          </div>
          {/* Anonymous picker. Disappears once the adhérent is signed in —
              their grade is then driven by the prof. */}
          {!signedIn && (
            <label className="relative shrink-0">
              <select
                value={current.id}
                onChange={(e) => setFallbackGradeId(e.target.value)}
                className="appearance-none bg-cream/15 border border-cream/30 text-cream text-[11px] font-semibold tracking-wide rounded-full pl-3 pr-7 py-1.5 focus:outline-none focus:border-gold cursor-pointer"
              >
                {GRADES.map((g) => (
                  <option key={g.id} value={g.id} className="text-ink">
                    {g.label}
                  </option>
                ))}
              </select>
              <ChevronDown size={12} className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none text-cream/70" />
            </label>
          )}
          {/* Self-edit shortcut for profs — opens the same picker modal
              with their own member doc so they can fix grade or date. */}
          {signedIn && profMode && (
            <button
              type="button"
              onClick={onEditMyGrade}
              className="shrink-0 w-8 h-8 rounded-full bg-cream/15 border border-cream/30 flex items-center justify-center hover:bg-cream/25"
              title="Modifier mon grade ou ma date d'obtention"
            >
              <Pencil size={13} className="text-cream" />
            </button>
          )}
        </div>
        {next && (
          <>
            <div className="flex items-center justify-between text-[12px] text-cream/80 mt-5">
              <span>
                Vers le <strong className="text-cream">{next.label}</strong>
              </span>
              {signedIn && targetMonths > 0 ? (
                <span className="tabular-nums">
                  {monthsLeft > 0
                    ? `Encore ~${monthsLeft.toFixed(1)} mois`
                    : "Durée minimale atteinte"}
                </span>
              ) : (
                <span>Durée min. {next.duration}</span>
              )}
            </div>
            <div className="mt-2.5 h-2 rounded-full bg-cream/15 overflow-hidden">
              <div
                className="h-full rounded-full bg-gold-bar transition-all duration-500"
                style={{ width: `${signedIn ? progressPct : 0}%` }}
              />
            </div>
            {signedIn && targetMonths > 0 && (
              <div className="text-[10.5px] text-cream/60 mt-1.5 tracking-wide">
                {elapsedMonths.toFixed(1)} / {targetMonths} mois minimum
              </div>
            )}
          </>
        )}
      </div>

      {/* Historique des grades — uniquement si l'adhérent en a un */}
      {signedIn && Array.isArray(member.gradeHistory) && member.gradeHistory.length > 0 && (
        <div className="px-5 mt-7">
          <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase mb-3">
            Historique
          </div>
          <div className="flex flex-col gap-2">
            {member.gradeHistory.slice().reverse().map((h, i) => {
              const g = GRADES.find((x) => x.id === h.grade);
              const date = formatObtained(h.obtainedAt);
              return (
                <div
                  key={i}
                  className="flex items-center gap-[14px] bg-paper-card/60 border border-[rgba(34,30,24,0.05)] rounded-[14px] px-4 py-2.5"
                >
                  <div
                    className="w-[24px] h-[10px] rounded shrink-0 ring-1 ring-[rgba(241,232,210,0.45)]"
                    style={{ backgroundColor: BELT_COLOR[h.grade] }}
                  />
                  <div className="flex-1 min-w-0 flex items-baseline justify-between gap-2">
                    <div className="font-serif text-[14px] font-semibold text-ink-soft">
                      {g?.label || h.grade}
                    </div>
                    <div className="text-[11px] text-ink-muted">{date || "—"}</div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Le chemin des grades */}
      <div className="px-5 mt-7">
        <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase mb-3.5">
          Le chemin des grades
        </div>
        <div className="flex flex-col gap-2">
          {[...GRADES].reverse().map((g) => {
            const isCurrent = g.id === current.id;
            const isTarget = next && g.id === next.id;
            const isViewed = g.id === viewed.id;
            return (
              <button
                key={g.id}
                onClick={() => setViewedGradeId(g.id)}
                className={`flex items-center gap-[14px] bg-paper-card border rounded-[14px] px-4 py-3 text-left transition-colors ${
                  isViewed ? "border-pine/40 shadow-card" : "border-[rgba(34,30,24,0.07)] hover:border-pine/20"
                }`}
              >
                <div
                  className="w-[34px] h-[14px] rounded shrink-0 ring-1 ring-[rgba(241,232,210,0.45)]"
                  style={{ backgroundColor: BELT_COLOR[g.id] }}
                />
                <div className="flex-1 min-w-0">
                  <div className="font-serif text-[16px] font-semibold text-ink">{g.label}</div>
                  <div className="text-[11px] text-ink-muted">{BELT_JP[g.id]} · {g.belt}</div>
                </div>
                {isCurrent && (
                  <span className="text-[10px] tracking-section uppercase bg-pine text-paper px-2.5 py-1 rounded-full font-bold shrink-0">
                    Vous êtes ici
                  </span>
                )}
                {isTarget && !isCurrent && (
                  <span className="text-[10px] tracking-section uppercase border-[1.5px] border-gold text-gold px-2.5 py-[3px] rounded-full font-bold shrink-0">
                    Objectif
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Programme du X */}
      <div className="px-5 mt-7">
        <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase mb-3.5">
          Programme du {viewed.label}
        </div>
        <div key={viewed.id} className="bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[18px] p-5 shadow-card animate-fade-in">
          <ProgrammeContent g={viewed} />
        </div>
      </div>
    </div>
  );
}

// ---- Main App ----

function makeInitials(name) {
  return name
    .split(" ")
    .map((w) => w[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

// Profs have dash-separated compound first names ("Jean-Charles"), so a
// space-only split would collapse them to a single letter. Treat both as
// word boundaries.
function profInitials(name) {
  if (!name || name === PROF_PLACEHOLDER) return "?";
  const parts = name.split(/[\s-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

const LAST_SEEN_ANNONCES_KEY = "costa-verde:last-seen-annonces";

function readLastSeenAnnonces() {
  try { return parseInt(localStorage.getItem(LAST_SEEN_ANNONCES_KEY) || "0", 10) || 0; }
  catch { return 0; }
}

function timestampMillis(value) {
  if (!value) return 0;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.seconds === "number") return value.seconds * 1000;
  if (typeof value === "number") return value;
  return 0;
}

export default function CostaVerdeApp() {
  const [tab, setTab] = useState("club");
  const [lastSeenAnnonces, setLastSeenAnnonces] = useState(() => readLastSeenAnnonces());
  const [location, setLocation] = useState(LOCATIONS[0]);

  // Schedule + announcements come from Firestore when env is configured, otherwise
  // fall back to the in-memory seed so the app stays usable in dev without secrets.
  const courses = useCourses();
  const cloudAnnouncements = useAnnouncements();
  const [localAnnouncements, setLocalAnnouncements] = useState(SEED_ANNOUNCEMENTS);
  const rawAnnouncements = firebaseEnabled ? cloudAnnouncements : localAnnouncements;

  // Auto-masquage des annonces : on cache après 3 semaines pour ne pas
  // garder le mur encombré (les annonces épinglées restent visibles
  // même au-delà). Les docs ne sont pas supprimés — filtrage app-side.
  const THREE_WEEKS_MS = 21 * 86400000;
  const ANNOUNCE_CUTOFF = Date.now() - THREE_WEEKS_MS;
  const liveAnnouncements = rawAnnouncements.filter((a) => {
    // Annonce liée à un stage : disparaît une fois le stage terminé.
    const exp = timestampMillis(a.expiresAt);
    if (exp && Date.now() > exp) return false;
    if (a.pinned) return true;
    const ms = timestampMillis(a.createdAt);
    return !ms || ms >= ANNOUNCE_CUTOFF;
  });

  // Pinned messages float to the top; the rest stays in createdAt-desc order
  // delivered by Firestore (stable Array.prototype.sort preserves it).
  const sortedAnnouncements = [...liveAnnouncements].sort((a, b) => {
    const ap = a.pinned ? 1 : 0;
    const bp = b.pinned ? 1 : 0;
    return bp - ap;
  });

  // Latest createdAt (ms) drives the "unread" red dot on the Annonces tab.
  // Persist the last time the user opened the tab so the dot disappears
  // until the next new announcement.
  // announcements + latestAnnouncementAt + hasUnreadAnnonces sont
  // calculés plus bas une fois profMode connu (le filtrage audience+
  // lieu en dépend).
  let latestAnnouncementAt = 0;

  function selectTab(id) {
    setTab(id);
    if (id === "annonces") {
      setLastSeenAnnonces(latestAnnouncementAt);
      try { localStorage.setItem(LAST_SEEN_ANNONCES_KEY, String(latestAnnouncementAt)); } catch {}
    }
  }

  const push = usePush();
  // Encart iPhone "installer l'app" — masqué une fois fermé (persistant).
  const [iosHintDismissed, setIosHintDismissed] = useState(() => {
    try { return localStorage.getItem("kanjo-aikido:ios-hint") === "1"; } catch { return false; }
  });
  const dismissIosHint = () => {
    setIosHintDismissed(true);
    try { localStorage.setItem("kanjo-aikido:ios-hint", "1"); } catch {}
  };
  const showIosInstallHint = IS_IOS && !IS_STANDALONE && !iosHintDismissed;

  // Adhérent profile — licence number persists locally, the rest comes from
  // Firestore. `member` is null while loading or when the licence has no
  // matching doc (e.g. fresh install).
  const [licence, setLicence] = useState(() => loadLicenceFromStorage());
  const member = useMember(licence);
  // Banner "tu as été déconnecté car une nouvelle session a démarré
  // ailleurs" — déclenché par le watcher activeDeviceId ci-dessous.
  const [kickedFromDevice, setKickedFromDevice] = useState(false);
  // Verrouillage à un seul appareil : on revendique la session à la
  // première reconnaissance (legacy users sans champ activeDeviceId), et
  // on se déconnecte localement si un autre téléphone l'a revendiquée.
  useEffect(() => {
    if (!firebaseEnabled || !licence || !member) return;
    const myDeviceId = getDeviceId();
    if (!myDeviceId) return;
    const claim = member.activeDeviceId;
    if (claim == null) {
      // Migration : premier accès depuis ce champ → on revendique.
      claimDevice(licence, myDeviceId).catch((err) =>
        console.error("claimDevice (legacy) failed:", err),
      );
      return;
    }
    if (claim !== myDeviceId) {
      // Quelqu'un s'est connecté ailleurs → on quitte cet appareil.
      persistLicence(null);
      setLicence(null);
      setKickedFromDevice(true);
    }
  }, [licence, member?.activeDeviceId]);

  // « Dernier passage » pour la stat d'utilisation (Dashboard prof). On
  // n'écrit qu'une fois toutes les 6 h par appareil/licence pour limiter les
  // écritures Firestore — l'adhérent identifié qui ouvre l'app met à jour son
  // lastSeenAt en silence.
  useEffect(() => {
    if (!firebaseEnabled || !licence || !member) return;
    const key = `kanjo-aikido:seen:${licence}`;
    let last = 0;
    try { last = parseInt(localStorage.getItem(key) || "0", 10) || 0; } catch { /* ignore */ }
    if (Date.now() - last < 6 * 3600 * 1000) return;
    touchMemberSeen(licence)
      .then(() => { try { localStorage.setItem(key, String(Date.now())); } catch { /* ignore */ } })
      .catch(() => { /* best-effort */ });
  }, [licence, member?.id]);
  // useAllMembers retourne tous les docs /members (profs + anciens
  // inclus). On filtre les anciens (leftAt non null) en amont — ils ne
  // sont plus comptés dans les stats, n'apparaissent plus en pointage,
  // et ne traînent plus dans l'onglet Membres. La fiche Firestore reste
  // intacte, l'onglet Google Sheet conserve la date de départ.
  const allMembersRaw = useAllMembers();
  const allMembers = allMembersRaw.filter((m) => !m.leftAt);

  // Récupération par appareil : si le numéro de licence stocké sur ce
  // téléphone ne correspond plus à aucune fiche (doublon supprimé, numéro
  // corrigé par l'enseignant…), on retrouve la fiche liée à CET appareil et
  // on bascule dessus automatiquement — l'adhérent n'a rien à refaire.
  useEffect(() => {
    if (!firebaseEnabled || !licence) return;
    if (allMembers.length === 0) return; // pas encore chargé
    if (allMembers.some((m) => m.id === licence)) return; // fiche encore là
    const myId = getDeviceId();
    if (!myId) return;
    const byDevice = allMembers.find((m) => m.activeDeviceId === myId);
    if (byDevice && byDevice.id !== licence) {
      persistLicence(byDevice.id);
      setLicence(byDevice.id);
    }
  }, [licence, allMembers]);

  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [memberEdit, setMemberEdit] = useState(null);
  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const [pointageOpen, setPointageOpen] = useState(false);
  const [stageOpen, setStageOpen] = useState(false);
  const [holidaysOpen, setHolidaysOpen] = useState(false);
  const [notifyOpen, setNotifyOpen] = useState(false);
  const attendanceSessions = useAttendanceSessions();
  const stages = useStages();
  // Calendrier scolaire officiel (Académie de Corse), toujours à jour.
  const currentSeason = currentSeasonRange(new Date());
  const officialHolidays = useSchoolHolidays(currentSeason.start, currentSeason.end);

  // Prof identity comes from the PIN gate (or is null = adhérent mode).
  // When the gate isn't configured (no env vars), profMode stays a free
  // toggle so dev / preview keeps working.
  const [profIdentity, setProfIdentity] = useState(() => loadProfFromStorage());
  const [profGateOpen, setProfGateOpen] = useState(false);
  const [legacyProfMode, setLegacyProfMode] = useState(false);

  // ── Tirer pour rafraîchir ──────────────────────────────────────────
  // En haut de page, tirer vers le bas puis relâcher recharge l'app
  // (utile pour forcer la dernière version). Geste tactile maison : les
  // PWA iOS en plein écran n'ont pas le pull-to-refresh natif.
  const scrollRef = useRef(null);
  const pullRef = useRef(0);
  const [pullY, setPullY] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const PULL_THRESHOLD = 70;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    let startY = 0;
    let active = false;
    const onStart = (e) => {
      if (el.scrollTop <= 0 && !refreshing) {
        startY = e.touches[0].clientY;
        active = true;
      } else {
        active = false;
      }
    };
    const onMove = (e) => {
      if (!active || refreshing) return;
      const dy = e.touches[0].clientY - startY;
      if (dy > 0 && el.scrollTop <= 0) {
        // Résistance : le doigt avance plus vite que l'indicateur.
        const d = Math.min(110, dy * 0.5);
        pullRef.current = d;
        setPullY(d);
      } else {
        pullRef.current = 0;
        setPullY(0);
      }
    };
    const onEnd = () => {
      if (!active) return;
      active = false;
      if (pullRef.current >= PULL_THRESHOLD) {
        setRefreshing(true);
        setPullY(PULL_THRESHOLD);
        setTimeout(() => window.location.reload(), 400);
      } else {
        pullRef.current = 0;
        setPullY(0);
      }
    };
    el.addEventListener("touchstart", onStart, { passive: true });
    el.addEventListener("touchmove", onMove, { passive: true });
    el.addEventListener("touchend", onEnd, { passive: true });
    el.addEventListener("touchcancel", onEnd, { passive: true });
    return () => {
      el.removeEventListener("touchstart", onStart);
      el.removeEventListener("touchmove", onMove);
      el.removeEventListener("touchend", onEnd);
      el.removeEventListener("touchcancel", onEnd);
    };
  }, [refreshing]);

  const profMode = profGateConfigured ? Boolean(profIdentity) : legacyProfMode;
  // Sébastien acts as the message-board admin: he can pin / unpin and
  // delete any announcement. Other profs only publish their own.
  const isAdmin = profIdentity === ADMIN_PROF;

  // Filtre des annonces côté membre : un appel ciblant "Ados & Adultes"
  // ne s'affiche pas pour les enfants, et un appel Vescovato n'apparaît
  // pas chez un membre qui ne pratique qu'à Santa Maria. Le prof voit
  // tout — il a besoin du compte agrégé peu importe sa propre fiche.
  const announcements = profMode
    ? sortedAnnouncements
    : sortedAnnouncements.filter((a) => memberSeesRollCall(member, a));
  latestAnnouncementAt = announcements.reduce(
    (max, a) => Math.max(max, timestampMillis(a.createdAt)),
    0,
  );
  const hasUnreadAnnonces =
    announcements.length > 0 && latestAnnouncementAt > lastSeenAnnonces;

  const [composing, setComposing] = useState(false);
  const [callingRoll, setCallingRoll] = useState(false);
  const [rollCallTarget, setRollCallTarget] = useState(ROLL_CALL_TARGETS[0]);
  // Lieu de l'appel — sert au filtrage côté membre (les Santa Maria
  // ne reçoivent pas un appel Vescovato et inversement).
  const [rollCallLocation, setRollCallLocation] = useState("Tout le club");
  const [draft, setDraft] = useState({
    author: profIdentity ?? PROFS[0],
    target: "Tout le club",
    body: "",
  });
  // Réponses aux appels — persistées dans Firestore via recordPresence,
  // restaurées à l'ouverture via usePresenceResponses. `localOverride`
  // sert juste de cache optimiste pour l'UX immédiate avant que le
  // snapshot Firestore confirme.
  const [localPresenceOverride, setLocalPresenceOverride] = useState({});
  const [currentGradeId, _setCurrentGradeId] = useState(() => {
    try { return localStorage.getItem("costa-verde:my-grade") || GRADES[0].id; }
    catch { return GRADES[0].id; }
  });
  const setCurrentGradeId = (id) => {
    _setCurrentGradeId(id);
    try { localStorage.setItem("costa-verde:my-grade", id); } catch {}
    // Auto-advance the viewed programme to whatever is "next" above the
    // freshly set grade, so the user always sees their objectif.
    const idx = GRADES.findIndex((g) => g.id === id);
    if (idx >= 0 && idx < GRADES.length - 1) setSelectedGrade(GRADES[idx + 1].id);
  };
  const [selectedGrade, setSelectedGrade] = useState(() => {
    try {
      const cur = localStorage.getItem("costa-verde:my-grade") || GRADES[0].id;
      const idx = GRADES.findIndex((g) => g.id === cur);
      if (idx >= 0 && idx < GRADES.length - 1) return GRADES[idx + 1].id;
      return cur;
    } catch { return GRADES[1].id; }
  });

  // Keep the draft author in sync with whoever is currently signed in.
  useEffect(() => {
    if (profIdentity) setDraft((d) => ({ ...d, author: profIdentity }));
  }, [profIdentity]);

  // If a new announcement lands while the user is already viewing the
  // Annonces tab, mark it as seen straight away — no leftover red dot.
  useEffect(() => {
    if (tab !== "annonces") return;
    if (latestAnnouncementAt > lastSeenAnnonces) {
      setLastSeenAnnonces(latestAnnouncementAt);
      try { localStorage.setItem(LAST_SEEN_ANNONCES_KEY, String(latestAnnouncementAt)); } catch {}
    }
  }, [tab, latestAnnouncementAt, lastSeenAnnonces]);

  // The Membres tab only exists in prof mode; if the prof signs out while
  // viewing it, slide back to Planning rather than rendering an empty tab.
  useEffect(() => {
    if (tab === "members" && !profMode) setTab("planning");
  }, [tab, profMode]);

  function handleProfToggle() {
    if (!profGateConfigured) {
      setLegacyProfMode((v) => !v);
      return;
    }
    if (profIdentity) {
      setProfIdentity(null);
      persistProf(null);
      return;
    }
    setProfGateOpen(true);
  }

  function handleMemberLogout() {
    if (!licence) return;
    if (!window.confirm("Se déconnecter ? L'app reviendra en mode anonyme — ta fiche reste sauvegardée sur Firestore.")) return;
    setLicence(null);
    persistLicence(null);
  }

  function handleProfAuthenticated(name) {
    setProfIdentity(name);
    persistProf(name);
    setProfGateOpen(false);
  }

  const now = new Date();
  const locationCourses = courses.filter((c) => c.location === location);
  // "Active" courses are the ones that actually run this week — projet
  // d'antenne and one-off cancellations are excluded from "Prochain cours"
  // but still show up in the weekly grid with their status badge.
  const activeCourses = locationCourses.filter(
    (c) => c.status !== "annule" && c.status !== "a-venir",
  );
  const nextCourseSlot = activeCourses
    .map((c) => ({ course: c, when: nextOccurrence(c, now) }))
    .filter((x) => x.when)
    .sort((a, b) => a.when - b.when)[0];
  const locationIsProject =
    locationCourses.length > 0 && activeCourses.length === 0;

  // Flat chronological order from Monday (Lundi → Dimanche), then time.
  // Each card carries its own day chip so we no longer need per-day headers.
  const flatCourses = locationCourses.slice().sort((a, b) => {
    const da = DAY_INDEX[a.day] ?? 99;
    const db = DAY_INDEX[b.day] ?? 99;
    const ordA = da === 0 ? 7 : da;
    const ordB = db === 0 ? 7 : db;
    if (ordA !== ordB) return ordA - ordB;
    return a.start.localeCompare(b.start);
  });

  // Map des appels actifs → ma réponse. Subscribe en temps réel sur la
  // sous-collection /announcements/{id}/responses/{licence}.
  const rollCallIds = announcements
    .filter((a) => a.type === "presence")
    .map((a) => a.id);
  const cloudPresenceResponses = usePresenceResponses(rollCallIds, licence);
  // Agrégat des votes — sert au prof pour voir les compteurs réels.
  const presenceAggregates = usePresenceAggregates(rollCallIds);
  // L'override local prime tant qu'il existe (vote optimiste) ; sinon on
  // affiche la valeur Firestore.
  const presenceResponses = { ...cloudPresenceResponses, ...localPresenceOverride };

  async function respondPresence(id, choice) {
    const current = presenceResponses[id];
    const next = current === choice ? null : choice;
    setLocalPresenceOverride((prev) => ({ ...prev, [id]: next }));
    if (!licence) return; // pas de licence → vote anonyme, pas de persistance
    try {
      await recordPresence({
        rollCallId: String(id),
        userId: String(licence),
        response: next,
      });
      // On enlève l'override : le snapshot Firestore prend le relais.
      setLocalPresenceOverride((prev) => {
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
    } catch (err) {
      console.error("recordPresence failed:", err);
    }
  }

  const [publishError, setPublishError] = useState(null);
  const [publishing, setPublishing] = useState(false);

  async function launchRollCall() {
    const entry = {
      id: Date.now(),
      type: "presence",
      author: draft.author,
      initials: makeInitials(draft.author),
      date: "Aujourd'hui",
      target: rollCallTarget,
      location: rollCallLocation,
      body: `Qui sera présent au prochain cours — ${rollCallTarget}${rollCallLocation && rollCallLocation !== "Tout le club" ? ` (${rollCallLocation})` : ""} ? Merci de répondre pour préparer le tatami.`,
      baselinePresent: 0,
      baselineAbsent: 0,
    };
    setPublishError(null);
    setPublishing(true);
    try {
      if (firebaseEnabled) {
        await addRollCall(entry);
      } else {
        setLocalAnnouncements([entry, ...localAnnouncements]);
      }
      setCallingRoll(false);
    } catch (err) {
      console.error("launchRollCall failed:", err);
      setPublishError("Échec de l'envoi. Réessaie dans un instant.");
    } finally {
      setPublishing(false);
    }
  }

  async function publish() {
    if (!draft.body.trim()) return;
    const entry = {
      id: Date.now(),
      author: draft.author,
      initials: makeInitials(draft.author),
      date: "Aujourd'hui",
      target: draft.target,
      body: draft.body.trim(),
    };
    setPublishError(null);
    setPublishing(true);
    try {
      if (firebaseEnabled) {
        await addAnnouncement(entry);
      } else {
        setLocalAnnouncements([entry, ...localAnnouncements]);
      }
      setDraft({ ...draft, body: "" });
      setComposing(false);
    } catch (err) {
      console.error("publish failed:", err);
      setPublishError("Échec de l'envoi. Réessaie dans un instant.");
    } finally {
      setPublishing(false);
    }
  }

  async function setCourseProf(courseId, name) {
    try {
      if (firebaseEnabled) {
        await updateCourse(courseId, { prof: name });
      }
    } catch (err) {
      console.error("setCourseProf failed:", err);
    }
  }

  async function setCourseStatus(courseId, status) {
    try {
      if (firebaseEnabled) {
        await updateCourse(courseId, { status });
      }
    } catch (err) {
      console.error("setCourseStatus failed:", err);
    }
  }

  async function handleTogglePin(a) {
    const next = !a.pinned;
    try {
      if (firebaseEnabled) {
        await toggleAnnouncementPin(a.id, next);
      } else {
        setLocalAnnouncements((list) =>
          list.map((x) => (x.id === a.id ? { ...x, pinned: next } : x)),
        );
      }
    } catch (err) {
      console.error("toggle pin failed:", err);
    }
  }

  async function handleDeleteAnnouncement(a) {
    const ok = window.confirm(
      a.type === "presence"
        ? "Supprimer cet appel et toutes les réponses ?"
        : "Supprimer cette annonce ?",
    );
    if (!ok) return;
    try {
      if (firebaseEnabled) {
        await deleteAnnouncement(a.id);
      } else {
        setLocalAnnouncements((list) => list.filter((x) => x.id !== a.id));
      }
    } catch (err) {
      console.error("delete announcement failed:", err);
    }
  }

  return (
    <div className="h-[100dvh] lg:h-screen bg-pine-dark lg:bg-paper-radial flex items-stretch lg:items-center justify-center lg:py-10 overflow-hidden">
      <div className="relative w-full lg:max-w-sm bg-paper h-full lg:h-[760px] lg:rounded-[2.25rem] lg:shadow-device flex flex-col overflow-hidden">
        <div className="hidden lg:block absolute top-2.5 left-1/2 -translate-x-1/2 w-24 h-1 rounded-full bg-paper-dark/70 z-10" />

        {/* Banner "déconnecté depuis un autre appareil" — affiché tant que
            l'adhérent n'a pas fermé ou ré-identifié. */}
        {kickedFromDevice && (
          <div className="absolute top-[calc(env(safe-area-inset-top)+0.75rem)] left-3 right-16 z-30 bg-gold-400/95 text-ink rounded-[14px] shadow-card px-3 py-2 flex items-start gap-2 animate-slide-up">
            <KeyRound size={14} className="mt-0.5 shrink-0" />
            <div className="flex-1 text-[11.5px] leading-snug">
              <strong>Connecté ailleurs.</strong> Cet appareil a été déconnecté de ton compte. Ré-identifie-toi pour revenir.
            </div>
            <button
              type="button"
              onClick={() => setKickedFromDevice(false)}
              className="shrink-0 w-6 h-6 rounded-full bg-cream/40 flex items-center justify-center"
              title="Fermer"
            >
              <X size={11} />
            </button>
          </div>
        )}

        {/* Floating prof key — top-right, above content, persists across tabs. */}
        <button
          onClick={handleProfToggle}
          className={`absolute top-[calc(env(safe-area-inset-top)+1rem)] right-4 z-30 w-9 h-9 rounded-full flex items-center justify-center transition-colors ${
            profMode
              ? "bg-pine text-paper shadow-card"
              : "bg-paper-card text-ink-muted border border-[rgba(34,30,24,0.07)] hover:text-pine"
          }`}
          title={
            profMode
              ? `Connecté en tant que ${profIdentity ?? "prof"} — cliquer pour quitter`
              : "Entrer en mode prof"
          }
        >
          {profMode ? <LogOut size={15} strokeWidth={2} /> : <KeyRound size={15} strokeWidth={1.6} />}
        </button>

        {/* Indicateur "tirer pour rafraîchir" */}
        {(pullY > 0 || refreshing) && (
          <div
            className="absolute left-1/2 -translate-x-1/2 z-[55] pointer-events-none transition-[top] duration-100"
            style={{ top: `calc(env(safe-area-inset-top) + ${Math.min(pullY, 90)}px)` }}
          >
            <div className="w-10 h-10 rounded-full bg-night border border-gold/40 shadow-device flex items-center justify-center">
              <RefreshCw
                size={18}
                className={`text-gold ${refreshing ? "animate-spin" : ""}`}
                style={refreshing ? undefined : { transform: `rotate(${pullY * 3}deg)` }}
              />
            </div>
          </div>
        )}

        {/* Content */}
        <div
          ref={scrollRef}
          className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain scrollbar-none"
        >
          {tab === "planning" ? (
            <div key="planning" className="px-5 pt-[calc(env(safe-area-inset-top)+3.75rem)] pb-7 animate-slide-in-right">
              {/* Header — overline + Spectral title + subtitle + kanji column */}
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-[10.5px] font-bold tracking-seal text-gold uppercase">
                    Kanjo Aïkido Isulanu
                  </div>
                  <div className="font-serif text-[36px] font-semibold leading-none mt-2 text-ink">
                    Planning
                  </div>
                  <div className="text-[13px] text-ink-soft mt-1.5">
                    {location} · Saison {currentSeasonRange().label}
                  </div>
                </div>
                <div className="kanji-column text-[15px] leading-tight text-center text-pine/30 mt-1 pr-1 select-none">
                  合気道
                </div>
              </div>

              {/* Location selector — masqué s'il n'y a qu'un seul lieu. */}
              {LOCATIONS.length > 1 && (
              <div className="flex gap-2 mt-5 overflow-x-auto scrollbar-none -mx-1 px-1">
                {LOCATIONS.map((loc) => (
                  <button
                    key={loc}
                    onClick={() => setLocation(loc)}
                    className={`flex items-center gap-1.5 text-[12px] font-semibold px-3.5 py-1.5 rounded-full border shrink-0 transition-colors ${
                      location === loc
                        ? "bg-pine text-paper border-pine"
                        : "bg-paper-card text-ink-muted border-[rgba(34,30,24,0.07)]"
                    }`}
                  >
                    <MapPin size={11} />
                    {loc}
                  </button>
                ))}
              </div>
              )}

              {/* Prochain cours hero */}
              {nextCourseSlot ? (
                <div className="mt-[22px] relative rounded-[24px] bg-hero-pine text-cream p-[22px] overflow-hidden shadow-heroDark animate-slide-up">
                  <div aria-hidden className="kanji-watermark absolute -right-1.5 -bottom-6 text-[104px] leading-none text-gold-400/15">
                    道
                  </div>
                  <div className="relative">
                    <div className="text-[10.5px] font-bold tracking-section text-gold-400 uppercase">
                      Prochain cours · {relativeDayLabel(nextCourseSlot.when, now)}
                    </div>
                    <div className="flex items-baseline gap-2.5 mt-3">
                      <div className="font-serif text-[44px] font-semibold leading-none tabular-nums">
                        {nextCourseSlot.course.start}
                      </div>
                      <div className="text-[14px] text-cream/65 tabular-nums">
                        → {nextCourseSlot.course.end}
                      </div>
                    </div>
                    <div className="font-serif text-[21px] mt-1.5">
                      {nextCourseSlot.course.title}
                    </div>
                    <div className="flex flex-wrap gap-3.5 mt-4 text-[12.5px] text-cream/80">
                      <span>◦  {DOJO_INFO.name}</span>
                      <span>◦  {location}</span>
                      <span>◦  {nextCourseSlot.course.prof === PROF_PLACEHOLDER ? "À confirmer" : nextCourseSlot.course.prof}</span>
                    </div>
                  </div>
                </div>
              ) : locationIsProject ? (
                <div className="mt-[22px] relative rounded-[20px] bg-paper-card border border-dashed border-ink-muted/40 p-5 text-center">
                  <div className="text-[10.5px] font-bold tracking-section text-gold uppercase mb-1.5">
                    Antenne en projet
                  </div>
                  <div className="text-[12.5px] text-ink-soft leading-relaxed">
                    Cette antenne n'est pas encore active. Les créneaux
                    ci-dessous sont envisagés mais pas confirmés.
                  </div>
                </div>
              ) : null}

              {/* La semaine */}
              <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase mt-7 mb-3.5 px-0.5">
                La semaine
              </div>
              {flatCourses.length === 0 ? (
                <div className="text-center py-12 text-ink-muted text-sm">
                  Aucun cours prévu à ce lieu pour l'instant.
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  {flatCourses.map((c) => (
                    <CourseCard key={c.id} c={c} profMode={profMode} profName={profIdentity || PROFS[0]} onProfChange={setCourseProf} onStatusChange={setCourseStatus} />
                  ))}
                </div>
              )}

              {/* Stages — n'affiche que les stages encore d'actualité
                  (avant la fin, ou le jour-même de la date unique).
                  Auto-masqués dès le lendemain de la fin. */}
              {(() => {
                const liveStages = stages
                  .map((s) => {
                    const sMs = timestampMillis(s.date);
                    const eMs = timestampMillis(s.endDate) || sMs;
                    return { ...s, _start: sMs, _end: eMs };
                  })
                  .filter((s) => s._start > 0 && Date.now() < s._end + 86400000)
                  .sort((a, b) => a._start - b._start);
                if (liveStages.length === 0) return null;
                return (
                  <>
                    <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase mt-7 mb-3.5 px-0.5 flex items-center gap-2">
                      <Award size={11} className="text-gold" />
                      Stages à venir
                    </div>
                    <div className="flex flex-col gap-3">
                      {liveStages.map((s) => {
                        const start = new Date(s._start);
                        const end = new Date(s._end);
                        const multi = s.endDate && !isSameLocalDay(s._start, s._end);
                        const dateLabel = multi
                          ? `Du ${start.toLocaleDateString("fr-FR", { day: "numeric", month: "short" })} au ${end.toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" })}`
                          : start.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
                        return (
                          <div key={s.id} className="bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[18px] overflow-hidden shadow-card">
                            {s.afficheUrl && (
                              <a href={s.afficheUrl} target="_blank" rel="noreferrer" className="block bg-paper">
                                <img src={s.afficheUrl} alt={`Affiche — ${s.title}`} loading="lazy" className="w-full max-h-60 object-contain" />
                              </a>
                            )}
                            <div className="px-4 py-3.5">
                              <div className="flex items-center gap-2">
                                <div className={`text-[10px] font-bold tracking-section uppercase rounded-full px-2 py-0.5 ${
                                  s.type === "dojo" ? "bg-pine/10 text-pine border border-pine/30" : "bg-gold/15 text-gold border border-gold/30"
                                }`}>
                                  {s.type === "dojo" ? "Au dojo" : s.type === "national" ? "National" : "International"}
                                </div>
                                <div className="text-[11px] text-ink-muted tabular-nums">{dateLabel}</div>
                              </div>
                              <div className="font-serif text-[16px] font-semibold text-ink mt-1.5 leading-tight">{s.title}</div>
                              {s.instructor && (
                                <div className="text-[12px] text-ink-soft mt-0.5">Avec {s.instructor}</div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </>
                );
              })()}
            </div>
          ) : tab === "annonces" ? (
            <div key="annonces" className="px-5 pt-[calc(env(safe-area-inset-top)+3.75rem)] pb-7 animate-slide-in-right">
              {/* Header */}
              <div className="text-[10.5px] font-bold tracking-seal text-gold uppercase">
                Le mur du dojo
              </div>
              <div className="font-serif text-[36px] font-semibold leading-none mt-2 text-ink">
                Annonces
              </div>
              <div className="text-[13px] text-ink-soft mt-1.5">
                Communications du bureau & des enseignants
              </div>

              {push.canPrompt && (
                <button
                  onClick={push.enable}
                  disabled={push.busy}
                  className="w-full mt-5 flex items-center gap-3 text-left bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[18px] px-4 py-3 shadow-card transition-colors hover:border-pine/30 disabled:opacity-60"
                >
                  <div className="w-9 h-9 rounded-full bg-pine flex items-center justify-center shrink-0">
                    <Bell size={16} className="text-paper" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="font-serif text-[14px] font-semibold text-ink">
                      {push.busy ? "Activation…" : "Activer les notifications"}
                    </div>
                    <div className="text-[12px] text-ink-soft leading-snug mt-0.5">
                      Être prévenu dès qu'une annonce est publiée.
                    </div>
                  </div>
                </button>
              )}
              {profMode && (
                <div className="mt-5">
                  {!composing && !callingRoll ? (
                    <>
                      <div className="grid grid-cols-2 gap-2.5">
                        <button
                          onClick={() => setComposing(true)}
                          className="flex items-center justify-center gap-1.5 text-[12.5px] font-semibold text-paper bg-pine rounded-[14px] py-3 shadow-card transition-transform active:scale-[0.98]"
                        >
                          <Plus size={14} />
                          Annonce
                        </button>
                        <button
                          onClick={() => setCallingRoll(true)}
                          className="flex items-center justify-center gap-1.5 text-[12.5px] font-semibold text-pine bg-gold-400/30 border border-gold/50 rounded-[14px] py-3 shadow-card transition-transform active:scale-[0.98]"
                        >
                          <ClipboardCheck size={14} />
                          Faire l'appel
                        </button>
                      </div>
                      <button
                        onClick={() => setStageOpen(true)}
                        className="mt-2.5 w-full flex items-center justify-center gap-1.5 text-[12.5px] font-semibold text-gold bg-paper-card border border-gold/40 rounded-[14px] py-3 shadow-card transition-transform active:scale-[0.98]"
                      >
                        <Award size={14} />
                        Annoncer un stage
                      </button>
                    </>
                  ) : callingRoll ? (
                    <div className="bg-paper-card border border-gold/40 rounded-[18px] p-4 space-y-3 shadow-card animate-slide-up">
                      <div className="flex items-center gap-1.5 text-[11px] font-bold tracking-seal text-gold uppercase">
                        <ClipboardCheck size={12} />
                        Faire l'appel
                      </div>
                      <div className="flex gap-2">
                        <select
                          value={draft.author}
                          onChange={(e) => setDraft({ ...draft, author: e.target.value })}
                          className="text-[12.5px] border border-[rgba(34,30,24,0.12)] rounded-lg px-2.5 py-2 flex-1 bg-paper focus:outline-none focus:border-pine"
                        >
                          {PROFS.map((p) => <option key={p}>{p}</option>)}
                        </select>
                        <select
                          value={rollCallTarget}
                          onChange={(e) => setRollCallTarget(e.target.value)}
                          className="text-[12.5px] border border-[rgba(34,30,24,0.12)] rounded-lg px-2.5 py-2 flex-1 bg-paper focus:outline-none focus:border-pine"
                        >
                          {ROLL_CALL_TARGETS.map((t) => <option key={t}>{t}</option>)}
                        </select>
                      </div>
                      {LOCATIONS.length > 1 && (
                        <select
                          value={rollCallLocation}
                          onChange={(e) => setRollCallLocation(e.target.value)}
                          className="text-[12.5px] border border-[rgba(34,30,24,0.12)] rounded-lg px-2.5 py-2 w-full bg-paper focus:outline-none focus:border-pine"
                        >
                          <option value="Tout le club">Tous les lieux</option>
                          {LOCATIONS.map((loc) => <option key={loc} value={loc}>{loc}</option>)}
                        </select>
                      )}
                      <div className="text-[11.5px] text-ink-muted">
                        L'appel n'est envoyé qu'aux adhérents concernés (catégorie{LOCATIONS.length > 1 ? " + lieu de pratique" : ""}).
                      </div>
                      {publishError && (
                        <div className="text-[11.5px] text-vermillion-500 bg-vermillion-50 border border-vermillion-200 rounded-lg px-2.5 py-1.5">
                          {publishError}
                        </div>
                      )}
                      <div className="flex gap-2 justify-end">
                        <button
                          onClick={() => setCallingRoll(false)}
                          className="text-[12.5px] font-semibold text-ink-soft px-3 py-2"
                        >
                          Annuler
                        </button>
                        <button
                          onClick={launchRollCall}
                          disabled={publishing}
                          className="text-[12.5px] font-semibold text-paper bg-pine rounded-lg px-3.5 py-2 flex items-center gap-1.5 shadow-card disabled:opacity-50"
                        >
                          <ClipboardCheck size={12} />
                          {publishing ? "Envoi…" : "Lancer l'appel"}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[18px] p-4 space-y-3 shadow-card animate-slide-up">
                      <div className="flex gap-2">
                        <select
                          value={draft.author}
                          onChange={(e) => setDraft({ ...draft, author: e.target.value })}
                          className="text-[12.5px] border border-[rgba(34,30,24,0.12)] rounded-lg px-2.5 py-2 flex-1 bg-paper focus:outline-none focus:border-pine"
                        >
                          {PROFS.map((p) => <option key={p}>{p}</option>)}
                        </select>
                        <select
                          value={draft.target}
                          onChange={(e) => setDraft({ ...draft, target: e.target.value })}
                          className="text-[12.5px] border border-[rgba(34,30,24,0.12)] rounded-lg px-2.5 py-2 flex-1 bg-paper focus:outline-none focus:border-pine"
                        >
                          {ROLL_CALL_TARGETS.map((t) => <option key={t}>{t}</option>)}
                        </select>
                      </div>
                      <textarea
                        value={draft.body}
                        onChange={(e) => setDraft({ ...draft, body: e.target.value })}
                        placeholder="Votre message…"
                        rows={3}
                        style={{ fontSize: 16 }}
                        className="w-full leading-snug border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2 bg-paper resize-none focus:outline-none focus:border-pine"
                      />
                      {publishError && (
                        <div className="text-[11.5px] text-vermillion-500 bg-vermillion-50 border border-vermillion-200 rounded-lg px-2.5 py-1.5">
                          {publishError}
                        </div>
                      )}
                      <div className="flex gap-2 justify-end">
                        <button
                          onClick={() => setComposing(false)}
                          className="text-[12.5px] font-semibold text-ink-soft px-3 py-2"
                        >
                          Annuler
                        </button>
                        <button
                          onClick={publish}
                          disabled={publishing || !draft.body.trim()}
                          className="text-[12.5px] font-semibold text-paper bg-pine rounded-lg px-3.5 py-2 flex items-center gap-1.5 shadow-card disabled:opacity-50"
                        >
                          <Check size={12} />
                          {publishing ? "Envoi…" : "Publier"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {announcements.length === 0 ? (
                <div className="text-center py-16 px-4 animate-fade-in">
                  <Enso className="w-20 h-20 mx-auto mb-4" />
                  <div className="font-serif italic text-[16px] text-ink mb-1.5">
                    Le tatami est silencieux.
                  </div>
                  <div className="text-[12.5px] text-ink-soft leading-relaxed max-w-[230px] mx-auto">
                    {profMode
                      ? "Publie une annonce ou lance un appel — les adhérents la verront dans cet onglet."
                      : "Les enseignants publient ici les infos du club et lancent les appels."}
                  </div>
                </div>
              ) : (
                <>
                  <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase mt-7 mb-3.5 px-0.5">
                    Plus récentes
                  </div>
                  <div className="flex flex-col gap-3.5">
                    {announcements.map((a) =>
                      a.type === "presence" ? (
                        <PresenceCard
                          key={a.id}
                          a={a}
                          response={presenceResponses[a.id]}
                          aggregate={presenceAggregates[a.id]}
                          allMembers={allMembers}
                          onRespond={respondPresence}
                          profMode={profMode}
                          isAdmin={isAdmin}
                          onTogglePin={() => handleTogglePin(a)}
                          onDelete={() => handleDeleteAnnouncement(a)}
                        />
                      ) : (
                        <AnnouncementCard
                          key={a.id}
                          a={a}
                          isAdmin={isAdmin}
                          onTogglePin={() => handleTogglePin(a)}
                          onDelete={() => handleDeleteAnnouncement(a)}
                        />
                      ),
                    )}
                  </div>
                </>
              )}
            </div>
          ) : tab === "club" ? (
            <DashboardTab
              member={member}
              profMode={profMode}
              profName={profIdentity || PROFS[0]}
              allMembers={allMembers}
              courses={courses}
              announcements={announcements}
              attendanceSessions={attendanceSessions}
              stages={stages}
              officialHolidays={officialHolidays}
              onManageHolidays={() => setHolidaysOpen(true)}
              onNotify={() => setNotifyOpen(true)}
              location={location}
              onCreateProfile={() => setProfileModalOpen(true)}
              onEditMyGrade={() => member && setMemberEdit(member)}
              onOpenPointage={() => setPointageOpen(true)}
              onOpenStage={() => setStageOpen(true)}
              onMemberLogout={handleMemberLogout}
              onGoToGrade={(gradeId) => {
                if (gradeId) setSelectedGrade(gradeId);
                selectTab("grades");
              }}
            />
          ) : tab === "members" ? (
            <MembersTab
              members={allMembers.filter((m) => !isProfMember(m))}
              sessions={attendanceSessions}
              onEdit={(m) => setMemberEdit(m)}
              onAdd={() => setAddMemberOpen(true)}
            />
          ) : (
            <GradesTab
              member={member}
              licence={licence}
              fallbackGradeId={currentGradeId}
              setFallbackGradeId={setCurrentGradeId}
              viewedGradeId={selectedGrade}
              setViewedGradeId={setSelectedGrade}
              onCreateProfile={() => setProfileModalOpen(true)}
              profMode={profMode}
              onEditMyGrade={() => member && setMemberEdit(member)}
            />
          )}
        </div>

        {/* Encart iPhone — sur iOS, les notifications exigent d'installer
            l'app sur l'écran d'accueil d'abord. Affiché dans Safari (non
            installé), fermable. */}
        {showIosInstallHint && (
          <div className="shrink-0 flex items-start gap-3 px-5 py-3 bg-gold/10 border-t border-gold/30">
            <span className="shrink-0 w-9 h-9 rounded-full bg-pine flex items-center justify-center">
              <Bell size={17} className="text-paper" />
            </span>
            <div className="flex-1 min-w-0">
              <div className="text-[13px] font-bold text-ink leading-tight">
                Installe l'app pour les notifications
              </div>
              <div className="text-[11.5px] text-ink-soft leading-snug mt-0.5">
                Sur iPhone : touche <strong>Partager</strong> en bas de Safari, puis
                {" "}<strong>« Sur l'écran d'accueil »</strong>. Ouvre ensuite l'app
                depuis son icône pour activer les notifications.
              </div>
            </div>
            <button
              type="button"
              onClick={dismissIosHint}
              className="shrink-0 w-6 h-6 rounded-full bg-cream/20 flex items-center justify-center"
              title="Fermer"
            >
              <X size={11} className="text-ink-soft" />
            </button>
          </div>
        )}

        {/* Bannière d'incitation aux notifications — visible sur tous les
            onglets tant que le membre n'a pas décidé (autorisé / refusé).
            Disparaît d'elle-même une fois le choix fait. */}
        {push.canPrompt && (
          <button
            type="button"
            onClick={push.enable}
            disabled={push.busy}
            className="shrink-0 flex items-center gap-3 px-5 py-3 bg-gold/10 border-t border-gold/30 text-left active:bg-gold/15 transition-colors disabled:opacity-60"
          >
            <span className="shrink-0 w-9 h-9 rounded-full bg-pine flex items-center justify-center">
              <Bell size={17} className="text-paper" />
            </span>
            <span className="flex-1 min-w-0">
              <span className="block text-[13px] font-bold text-ink leading-tight">
                {push.busy ? "Activation…" : "Active les notifications"}
              </span>
              <span className="block text-[11.5px] text-ink-soft leading-snug mt-0.5">
                Sois prévenu des appels et annonces du dojo.
              </span>
            </span>
          </button>
        )}

        {/* Bottom nav — dark pine gradient + gold accent. shrink-0 +
            max-w pour ne pas s'étendre démesurément sur tablette /
            desktop, sinon les onglets se retrouvent espacés à
            l'infini sur un iPad. */}
        <div className="shrink-0 bg-tabbar-pine border-t border-[rgba(201,168,106,0.22)] px-1.5 pt-3 pb-[calc(env(safe-area-inset-bottom)+0.75rem)] flex justify-center">
          {[
            { id: "club", label: "Dashboard", Icon: LayoutDashboard },
            { id: "annonces", label: "Annonces", Icon: Megaphone, badge: hasUnreadAnnonces },
            { id: "planning", label: "Planning", Icon: Calendar },
            { id: "progression", label: "Grades", Icon: Award },
            ...(profMode ? [{ id: "members", label: "Membres", Icon: Users }] : []),
          ].map(({ id, label, Icon, badge }) => {
            const active = tab === id;
            return (
              <button
                key={id}
                onClick={() => selectTab(id)}
                className={`relative flex flex-col items-center gap-1.5 flex-1 py-1 transition-colors ${
                  active ? "text-gold-400" : "text-[rgba(241,233,218,0.5)]"
                }`}
              >
                <Icon size={22} strokeWidth={1.6} />
                <span className="text-[10px] font-bold tracking-[0.02em]">{label}</span>
                {badge && (
                  <span className="absolute top-1 right-[calc(50%-16px)] w-1.5 h-1.5 rounded-full bg-gold-400 animate-pulse-dot" />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {push.toast && (
        <button
          onClick={push.dismissToast}
          className="absolute top-[calc(env(safe-area-inset-top)+0.75rem)] left-3 right-3 z-40 flex items-start gap-2.5 text-left bg-night text-sand-50 rounded-2xl px-3.5 py-3 shadow-device animate-slide-up"
        >
          <div className="w-8 h-8 rounded-full bg-vermillion-500 flex items-center justify-center shrink-0">
            <Bell size={15} />
          </div>
          <div className="flex-1 min-w-0">
            <div className="font-display text-[12.5px] font-semibold truncate">
              {push.toast.title}
            </div>
            {push.toast.body && (
              <div className="text-[11.5px] text-sand-300 leading-snug line-clamp-2">
                {push.toast.body}
              </div>
            )}
          </div>
        </button>
      )}

      {profGateOpen && (
        <ProfGateModal
          onAuthenticated={handleProfAuthenticated}
          onClose={() => setProfGateOpen(false)}
        />
      )}

      {profileModalOpen && (
        <ProfileModal
          initialLicence={member ? licence : ""}
          initialFirstName={member?.firstName || ""}
          initialLastName={member?.lastName || ""}
          onClose={() => setProfileModalOpen(false)}
          onSave={async ({ licence: lic, firstName, lastName }) => {
            await createOrUpdateMember(lic, { firstName, lastName });
            // Revendique cet appareil — l'éventuel ancien téléphone
            // recevra le snapshot et se déconnectera tout seul.
            await claimDevice(lic, getDeviceId());
            setLicence(lic);
            persistLicence(lic);
            setKickedFromDevice(false);
            setProfileModalOpen(false);
          }}
        />
      )}

      {memberEdit && (
        <GradePickerModal
          member={memberEdit}
          onClose={() => setMemberEdit(null)}
          onSave={async ({ grade, obtainedAt, birthYM, practiceLocations, manualBadges, firstName, lastName, newLicence, group }) => {
            // 1) Changement de licence d'abord — recrée la fiche sous le
            //    nouvel id (peut lever "licence-taken", remontée à la modale).
            let targetId = memberEdit.id;
            if (newLicence && newLicence !== targetId) {
              targetId = await changeMemberLicence(memberEdit.id, newLicence);
            }
            // 2) Identité + groupe (le téléphone reste LOCAL, pas dans le cloud).
            if (firstName !== undefined || lastName !== undefined || group !== undefined) {
              await createOrUpdateMember(targetId, { firstName, lastName, group });
            }
            // 3) Grade / dates / badges.
            await assignGrade(targetId, grade, obtainedAt, birthYM, practiceLocations);
            if (Array.isArray(manualBadges)) {
              await setMemberManualBadges(targetId, manualBadges);
            }
            setMemberEdit(null);
          }}
          onLeave={async () => {
            await markMemberLeft(memberEdit.id);
            setMemberEdit(null);
          }}
        />
      )}

      {addMemberOpen && (
        <AddMemberModal
          onClose={() => setAddMemberOpen(false)}
          onSave={async ({ licence: lic, firstName, lastName, grade, gradeObtainedAt, birthYM, practiceLocations }) => {
            await createOrUpdateMember(lic, { firstName, lastName, grade, gradeObtainedAt, birthYM, practiceLocations });
            setAddMemberOpen(false);
          }}
        />
      )}

      {pointageOpen && (
        <PointageModal
          courses={courses}
          members={allMembers}
          sessions={attendanceSessions}
          prof={profIdentity || PROFS[0]}
          onClose={() => setPointageOpen(false)}
          onSave={() => setPointageOpen(false)}
        />
      )}

      {stageOpen && (
        <StageModal
          prof={profIdentity || PROFS[0]}
          onClose={() => setStageOpen(false)}
          onSave={() => setStageOpen(false)}
        />
      )}

      {holidaysOpen && (
        <HolidaysModal officialHolidays={officialHolidays} onClose={() => setHolidaysOpen(false)} />
      )}

      {notifyOpen && (
        <NotifyModal members={allMembers.filter((m) => !isProfMember(m) && !m.leftAt)} courses={courses} profName={profIdentity || PROFS[0]} onClose={() => setNotifyOpen(false)} />
      )}
    </div>
  );
}

function HolidaysModal({ officialHolidays = [], onClose }) {
  const fmt = (ms) => (ms ? new Date(ms).toLocaleDateString("fr-FR", { day: "2-digit", month: "short", year: "2-digit" }) : "—");
  const list = [...(officialHolidays || [])].sort((a, b) => a.start - b.start);
  return (
    <div
      className="fixed inset-0 z-50 bg-night/50 backdrop-blur-sm flex items-start sm:items-center justify-center p-4 pt-[max(env(safe-area-inset-top),1rem)] sm:pt-4 animate-fade-in overflow-y-auto"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-paper-card w-full max-w-sm rounded-[20px] shadow-device border border-[rgba(201,162,77,0.15)] p-5 animate-slide-up"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-[10.5px] font-bold tracking-section text-gold uppercase">Mode prof</div>
            <div className="font-serif text-[18px] font-semibold text-ink leading-tight mt-1">Vacances scolaires</div>
          </div>
          <button onClick={onClose} className="shrink-0 w-8 h-8 rounded-full bg-paper border border-[rgba(201,162,77,0.15)] flex items-center justify-center">
            <X size={15} className="text-ink-soft" />
          </button>
        </div>
        <div className="text-[12px] text-ink-soft mt-2 leading-snug">
          Pendant les vacances, l'assiduité n'est pas comptée (pas de cours). <strong className="text-ink">Enfants</strong> (Aiki Baby + Jeunes) : à chaque période. <strong className="text-ink">Séniors / adultes</strong> : seulement à <strong className="text-ink">Noël</strong> et en <strong className="text-ink">été</strong> (le club ferme ; ils ont cours le reste de l'année).
        </div>

        <div className="mt-4 text-[10.5px] font-bold tracking-section text-ink-muted uppercase mb-1.5">Calendrier officiel — Académie de Corse</div>
        {list.length === 0 ? (
          <div className="text-[11.5px] text-ink-muted italic px-1 py-1">
            Récupération du calendrier officiel en cours (ou hors-ligne). Des dates de repli sont utilisées en attendant.
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {list.map((r, i) => {
              const l = (r.label || "").toLowerCase();
              const tous = l.includes("noël") || l.includes("noel") || l.includes("été") || l.includes("ete");
              return (
                <div key={i} className="flex items-center gap-2 rounded-[10px] border border-[rgba(201,162,77,0.12)] bg-paper px-3 py-2">
                  <span className="text-[13px]">🏖️</span>
                  <div className="flex-1 min-w-0">
                    <div className="text-[13px] text-ink truncate">{r.label}</div>
                    <div className="text-[11px] text-ink-muted tabular-nums">{fmt(r.start)} → {fmt(r.end)}</div>
                  </div>
                  <div className={`text-[9.5px] font-bold tracking-section uppercase rounded-full px-2 py-0.5 shrink-0 ${tous ? "bg-pine/10 text-pine border border-pine/30" : "bg-gold/15 text-gold border border-gold/30"}`}>
                    {tous ? "Tous" : "Enfants"}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <div className="text-[11px] text-ink-muted mt-3 leading-snug px-1">
          Mis à jour automatiquement depuis le calendrier scolaire officiel — toujours à jour, chaque année, sans rien à saisir.
        </div>

        <div className="flex justify-end mt-4">
          <button type="button" onClick={onClose} className="text-[12.5px] font-semibold text-ink-soft px-3 py-2">Fermer</button>
        </div>
      </div>
    </div>
  );
}

function NotifyModal({ members, courses = [], profName, onClose }) {
  const [groupId, setGroupId] = useState("all");
  const [message, setMessage] = useState("");
  const [tplKey, setTplKey] = useState(null); // modèle choisi, pour ré-adapter au groupe
  const groupOpts = [{ id: "all", label: "Tout le club" }, ...GROUPS.map((g) => ({ id: g.id, label: g.label }))];
  const inGroup = (m) => (groupId === "all" ? true : memberGroup(m) === groupId);
  const target = (members || []).filter(inGroup);
  const withNum = target.map((m) => localContacts.get(m.id)).filter(Boolean);
  // Cours du groupe choisi (pour adapter les messages). null = Tout le club.
  const course = groupId === "all" ? null : (courses || []).find((c) => courseGroup(c.title) === groupId);
  const jour = course ? String(course.day || "").toLowerCase() : "[jour]";
  const heure = course ? String(course.start || "").replace(":", "h") : "[heure]";
  const nomCours = course ? course.title : "";
  // "cours Aiki Baby (4-5 ans)" → "cours Aiki Baby" pour un texte plus fluide.
  const coursLabel = nomCours ? `cours ${nomCours.replace(/\s*\([^)]*\)\s*$/, "")}` : "cours";
  // Messages prédéfinis prêts à l'emploi — adaptés au groupe quand on en
  // choisit un ; les [crochets] restants sont à compléter.
  const sign = `— ${profName ? `${profName}, ` : ""}Kanjo Aïkido Isulanu`;
  const templates = [
    { k: "Cours annulé", t: `Bonjour, le ${coursLabel} de ${jour} est annulé. Reprise ${jour} prochain à ${heure}. À bientôt sur le tatami ! ${sign}` },
    { k: "Horaire modifié", t: `Bonjour, attention : le ${coursLabel} de ${jour} aura lieu exceptionnellement à [nouvel horaire] (au lieu de ${heure}). Merci de noter ce changement. ${sign}` },
    { k: "Rappel cours", t: `Rappel : ${coursLabel} ${jour}${course ? ` à ${heure}` : " à [heure]"} au dojo de Vescovato. On vous attend ! ${sign}` },
    { k: "Stage", t: `Un stage est organisé le [date] à [lieu] avec [intervenant]. Infos et inscription auprès du prof. ${sign}` },
    { k: "Reprise", t: `Bonjour, les cours reprennent [le lundi 6 janvier]. On vous attend nombreux ! ${sign}` },
    { k: "Cotisation / papiers", t: `Bonjour, pensez à régulariser la cotisation et le certificat médical pour continuer à pratiquer. Merci ! ${sign}` },
    { k: "Message libre", t: `Bonjour, [votre message]. ${sign}` },
  ];
  const canSend = withNum.length > 0 && message.trim().length > 0;
  const canWa = message.trim().length > 0;
  // Si un modèle est choisi et qu'on change de groupe, on ré-adapte le texte.
  useEffect(() => {
    if (!tplKey) return;
    const t = templates.find((x) => x.k === tplKey);
    if (t) setMessage(t.t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupId]);
  function send() {
    if (!canSend) return;
    if (openGroupSms(withNum, message.trim())) onClose();
  }
  return (
    <div
      className="fixed inset-0 z-50 bg-night/50 backdrop-blur-sm flex items-start sm:items-center justify-center p-4 pt-[max(env(safe-area-inset-top),1rem)] sm:pt-4 animate-fade-in overflow-y-auto"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-paper-card w-full max-w-sm rounded-[20px] shadow-device border border-[rgba(201,162,77,0.15)] p-5 animate-slide-up"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-[10.5px] font-bold tracking-section text-gold uppercase">Mode prof</div>
            <div className="font-serif text-[18px] font-semibold text-ink leading-tight mt-1">Prévenir un groupe</div>
          </div>
          <button onClick={onClose} className="shrink-0 w-8 h-8 rounded-full bg-paper border border-[rgba(201,162,77,0.15)] flex items-center justify-center">
            <X size={15} className="text-ink-soft" />
          </button>
        </div>

        <div className="mt-4 text-[10.5px] font-bold tracking-section text-ink-soft uppercase mb-1.5">Groupe concerné</div>
        <div className="flex flex-wrap gap-1.5">
          {groupOpts.map((o) => {
            const active = groupId === o.id;
            return (
              <button
                key={o.id}
                type="button"
                onClick={() => setGroupId(o.id)}
                className={`text-[12px] font-semibold rounded-full px-3 py-1.5 border transition-colors ${active ? "bg-pine text-paper border-pine shadow-card" : "bg-paper-card text-ink-soft border-[rgba(201,162,77,0.2)]"}`}
              >
                {o.label}
              </button>
            );
          })}
        </div>

        <div className="mt-4 text-[10.5px] font-bold tracking-section text-ink-soft uppercase mb-1.5">Message prédéfini (touche pour remplir)</div>
        <div className="flex flex-wrap gap-1.5">
          {templates.map((t) => (
            <button
              key={t.k}
              type="button"
              onClick={() => { setTplKey(t.k); setMessage(t.t); }}
              className="text-[12px] font-semibold rounded-full px-3 py-1.5 border border-gold/40 text-gold bg-paper-card"
            >
              {t.k}
            </button>
          ))}
        </div>

        <textarea
          value={message}
          onChange={(e) => { setMessage(e.target.value); setTplKey(null); }}
          rows={4}
          placeholder="Ton message… (ex. Cours Enfants de mercredi annulé, reprise mercredi prochain.)"
          style={{ fontSize: 16 }}
          className="mt-3 w-full border border-[rgba(201,162,77,0.2)] rounded-lg px-3 py-2.5 bg-paper focus:outline-none focus:border-pine leading-snug"
        />

        {/* WhatsApp : aucun numéro requis, tu choisis le groupe dans WhatsApp. */}
        <a
          href={canWa ? `https://wa.me/?text=${encodeURIComponent(message.trim())}` : undefined}
          onClick={() => { if (canWa) setTimeout(onClose, 300); }}
          aria-disabled={!canWa}
          className={`mt-4 w-full text-[13px] font-semibold rounded-lg px-4 py-2.5 flex items-center justify-center gap-1.5 shadow-card ${canWa ? "text-paper bg-[#1f8a4c]" : "text-ink-muted bg-paper border border-[rgba(201,162,77,0.2)] pointer-events-none opacity-60"}`}
        >
          Envoyer sur WhatsApp
        </a>
        <div className="text-[10.5px] text-ink-muted mt-1.5 leading-snug">
          Ouvre WhatsApp avec le message. <strong className="text-ink-soft">Choisis ton groupe</strong> (Aiki Baby / Jeunes / Kanjo…) puis envoie. Aucun numéro requis.
        </div>

        {/* SMS : depuis ton téléphone, vers les numéros enregistrés en local. */}
        <div className="mt-4 text-[11px] text-ink-soft">
          {withNum.length > 0
            ? <><strong className="text-pine">{withNum.length}</strong> adhérent{withNum.length > 1 ? "s" : ""} du groupe (sur {target.length}) {withNum.length > 1 ? "ont" : "a"} un numéro enregistré sur cet appareil.</>
            : <>Pour envoyer par <strong className="text-ink-soft">SMS</strong>, ajoute des numéros dans les fiches (onglet Membres).</>}
        </div>
        <button
          type="button"
          onClick={send}
          disabled={!canSend}
          className="mt-2 w-full text-[13px] font-semibold text-ink border border-[rgba(201,162,77,0.3)] bg-paper-card rounded-lg px-4 py-2.5 flex items-center justify-center gap-1.5 disabled:opacity-50"
        >
          <Megaphone size={15} /> Par SMS{withNum.length > 0 ? ` (${withNum.length})` : ""}
        </button>
        <div className="text-[10.5px] text-ink-muted mt-2 leading-snug">
          🔒 Les numéros ne quittent jamais cet appareil. Le SMS part depuis <strong className="text-ink-soft">ton téléphone</strong> (ton forfait).
        </div>
      </div>
    </div>
  );
}

function ProfileModal({ initialLicence, initialFirstName, initialLastName, onSave, onClose }) {

  const [licence, setLicence] = useState(initialLicence || "");
  const [firstName, setFirstName] = useState(initialFirstName || "");
  const [lastName, setLastName] = useState(initialLastName || "");
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  // After the user types a licence, we check Firestore to see whether the
  // prof has already created their card. If so, we switch to identification
  // mode: just confirm, the name is pulled from the existing doc.
  const [lookup, setLookup] = useState(null); // null | "checking" | { found: bool, member?: ... }

  // Debounced Firestore lookup on the licence field.
  useEffect(() => {
    const lic = licence.trim();
    if (!lic || initialLicence) {
      setLookup(null);
      return undefined;
    }
    setLookup("checking");
    const t = setTimeout(async () => {
      try {
        const m = await fetchMember(lic);
        setLookup({ found: Boolean(m), member: m });
        if (m) {
          if (m.firstName) setFirstName(m.firstName);
          if (m.lastName) setLastName(m.lastName);
        }
      } catch {
        setLookup(null);
      }
    }, 500);
    return () => clearTimeout(t);
  }, [licence, initialLicence]);

  const found = lookup && lookup.found;

  async function submit(e) {
    e.preventDefault();
    const lic = licence.trim();
    const fn = firstName.trim();
    const ln = lastName.trim();
    if (!lic) {
      setError("Le numéro de licence est obligatoire.");
      return;
    }
    // On ne peut s'identifier QUE sur une fiche déjà créée par l'enseignant.
    // Un numéro inconnu ne crée PLUS de fiche (sinon doublons). Seule
    // exception : l'édition de sa propre fiche (initialLicence).
    if (!found && !initialLicence) {
      setError("Aucune fiche enregistrée avec ce numéro. Vérifie ton numéro de licence, ou demande à Sébastien.");
      return;
    }
    setBusy(true);
    try {
      await onSave({ licence: lic, firstName: fn, lastName: ln });
    } catch (err) {
      console.error("createOrUpdateMember failed:", err);
      setError("Échec — réessaie dans un instant.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-night/50 backdrop-blur-sm flex items-start sm:items-center justify-center p-4 pt-[max(env(safe-area-inset-top),1rem)] sm:pt-4 animate-fade-in overflow-y-auto"
      onClick={onClose}
    >
      <form
        onSubmit={submit}
        onClick={(e) => e.stopPropagation()}
        className="bg-paper-card w-full max-w-sm rounded-[20px] shadow-device border border-[rgba(34,30,24,0.07)] p-5 space-y-4 animate-slide-up"
      >
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-full bg-pine flex items-center justify-center shrink-0">
            <UserPlus size={17} className="text-paper" />
          </div>
          <div className="flex-1">
            <div className="font-serif text-[17px] font-semibold text-ink leading-tight">
              {initialLicence ? "Modifier mon profil" : "M'identifier"}
            </div>
            <div className="text-[12px] text-ink-soft mt-0.5 leading-snug">
              {initialLicence
                ? "Mets à jour tes informations."
                : found
                ? "Ta fiche existe — confirme pour la lier à cet appareil."
                : "Entre le numéro de licence que l'enseignant a enregistré pour toi."}
            </div>
          </div>
        </div>

        <div className="space-y-2.5">
          <div>
            <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">
              N° de licence FFAB
            </label>
            <input
              autoFocus={!initialLicence}
              inputMode="numeric"
              value={licence}
              disabled={Boolean(initialLicence)}
              onChange={(e) => { setLicence(e.target.value); setError(null); }}
              placeholder="1234567"
              style={{ fontSize: 16 }}
              className="mt-1 w-full border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper focus:outline-none focus:border-pine disabled:opacity-60"
            />
            {lookup === "checking" && (
              <div className="text-[11px] text-ink-muted mt-1.5 italic">Vérification…</div>
            )}
            {found && (
              <div className="text-[11.5px] text-pine bg-pine/5 border border-pine/20 rounded-lg px-2.5 py-1.5 mt-1.5">
                Fiche trouvée — bienvenue {lookup.member.firstName} !
              </div>
            )}
          </div>
          {/* Champs nom : uniquement pour l'édition de sa propre fiche. Lors
              d'une identification, le nom vient de la fiche existante. */}
          {initialLicence && (
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">Prénom</label>
                <input
                  value={firstName}
                  onChange={(e) => { setFirstName(e.target.value); setError(null); }}
                  placeholder="Marie"
                  style={{ fontSize: 16 }}
                  className="mt-1 w-full border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper focus:outline-none focus:border-pine"
                />
              </div>
              <div>
                <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">Nom</label>
                <input
                  value={lastName}
                  onChange={(e) => { setLastName(e.target.value); setError(null); }}
                  placeholder="Dubois"
                  style={{ fontSize: 16 }}
                  className="mt-1 w-full border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper focus:outline-none focus:border-pine"
                />
              </div>
            </div>
          )}
          {/* Numéro inconnu → on guide vers l'enseignant, sans créer de fiche. */}
          {!initialLicence && !found && licence.trim() && lookup && lookup.found === false && (
            <div className="text-[11.5px] text-ink-soft bg-gold/10 border border-gold/30 rounded-lg px-2.5 py-2 leading-snug">
              Aucune fiche à ce numéro. Vérifie ton <strong>numéro de licence</strong>, ou demande à <strong>Sébastien</strong> de créer ta fiche.
            </div>
          )}
        </div>

        {error && (
          <div className="text-[11.5px] text-vermillion-500 bg-vermillion-50 border border-vermillion-200 rounded-lg px-2.5 py-1.5">
            {error}
          </div>
        )}

        <div className="flex gap-2 justify-end pt-1">
          <button
            type="button"
            onClick={onClose}
            className="text-[12.5px] font-semibold text-ink-soft px-3 py-2"
          >
            Annuler
          </button>
          <button
            type="submit"
            disabled={busy || (!found && !initialLicence)}
            className="text-[12.5px] font-semibold text-paper bg-pine rounded-lg px-4 py-2 flex items-center gap-1.5 shadow-card disabled:opacity-50"
          >
            <Check size={14} />
            {busy ? "…" : initialLicence ? "Enregistrer" : "S'identifier"}
          </button>
        </div>
      </form>
    </div>
  );
}

function AddMemberModal({ onSave, onClose }) {
  const [licence, setLicence] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [grade, setGrade] = useState(GRADES[0].id);
  const [dateInput, setDateInput] = useState(timestampToDateInput(null));
  const [birthYM, setBirthYM] = useState("");
  // Par défaut : on coche le dojo de Vescovato. Le prof peut ajuster
  // selon le membre.
  const [practiceLocations, setPracticeLocations] = useState(["Vescovato"]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const cat = ageCategory(birthYM);
  const yrs = ageInYears(birthYM);

  function toggleLocation(loc) {
    setPracticeLocations((prev) =>
      prev.includes(loc) ? prev.filter((l) => l !== loc) : [...prev, loc],
    );
  }

  async function submit(e) {
    e.preventDefault();
    const lic = licence.trim();
    const fn = firstName.trim();
    const ln = lastName.trim();
    if (!lic || !fn || !ln) {
      setError("Le n° de licence, le prénom et le nom sont obligatoires.");
      return;
    }
    if (practiceLocations.length === 0) {
      setError("Choisis au moins un lieu de pratique.");
      return;
    }
    setBusy(true);
    try {
      await onSave({
        licence: lic,
        firstName: fn,
        lastName: ln,
        grade,
        gradeObtainedAt: dateInputToDate(dateInput),
        birthYM: birthYM || null,
        practiceLocations,
      });
    } catch (err) {
      console.error("addMember failed:", err);
      setError("Échec — la licence est peut-être déjà utilisée.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-night/50 backdrop-blur-sm flex items-start sm:items-center justify-center p-4 pt-[max(env(safe-area-inset-top),1rem)] sm:pt-4 animate-fade-in overflow-y-auto"
      onClick={onClose}
    >
      <form
        onSubmit={submit}
        onClick={(e) => e.stopPropagation()}
        className="bg-paper-card w-full max-w-sm rounded-[20px] shadow-device border border-[rgba(34,30,24,0.07)] p-5 space-y-4 animate-slide-up"
      >
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-full bg-pine flex items-center justify-center shrink-0">
            <UserPlus size={17} className="text-paper" />
          </div>
          <div className="flex-1">
            <div className="font-serif text-[17px] font-semibold text-ink leading-tight">
              Ajouter un adhérent
            </div>
            <div className="text-[12px] text-ink-soft mt-0.5 leading-snug">
              L'adhérent pourra ensuite s'identifier sur son téléphone avec son n° de licence.
            </div>
          </div>
        </div>

        <div className="space-y-2.5">
          <div>
            <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">
              N° de licence FFAB
            </label>
            <input
              autoFocus
              inputMode="numeric"
              value={licence}
              onChange={(e) => { setLicence(e.target.value); setError(null); }}
              placeholder="1234567"
              style={{ fontSize: 16 }}
              className="mt-1 w-full border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper focus:outline-none focus:border-pine"
            />
          </div>
          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">Prénom</label>
              <input
                value={firstName}
                onChange={(e) => { setFirstName(e.target.value); setError(null); }}
                placeholder="Marie"
                style={{ fontSize: 16 }}
                className="mt-1 w-full border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper focus:outline-none focus:border-pine"
              />
            </div>
            <div>
              <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">Nom</label>
              <input
                value={lastName}
                onChange={(e) => { setLastName(e.target.value); setError(null); }}
                placeholder="Dubois"
                style={{ fontSize: 16 }}
                className="mt-1 w-full border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper focus:outline-none focus:border-pine"
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">Grade initial</label>
              <select
                value={grade}
                onChange={(e) => setGrade(e.target.value)}
                style={{ fontSize: 16 }}
                className="mt-1 w-full border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper focus:outline-none focus:border-pine"
              >
                {GRADES.map((g) => (
                  <option key={g.id} value={g.id}>{g.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">Obtenu le</label>
              <input
                type="date"
                value={dateInput}
                onChange={(e) => setDateInput(e.target.value)}
                max={timestampToDateInput(null)}
                style={{ fontSize: 16 }}
                className="mt-1 w-full border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper focus:outline-none focus:border-pine"
              />
            </div>
          </div>
          <div>
            <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">
              Mois de naissance <span className="text-ink-muted font-normal normal-case tracking-normal">(optionnel)</span>
            </label>
            <div className="flex items-center gap-2 mt-1">
              <input
                type="month"
                value={birthYM}
                onChange={(e) => setBirthYM(e.target.value)}
                max={new Date().toISOString().slice(0, 7)}
                style={{ fontSize: 16 }}
                className="flex-1 min-w-0 border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper focus:outline-none focus:border-pine"
              />
              {cat && (
                <div
                  className={`text-[10.5px] font-bold tracking-section uppercase rounded-full px-2.5 py-1 shrink-0 ${
                    cat === "enfant"
                      ? "bg-gold/15 text-gold border border-gold/30"
                      : "bg-pine/10 text-pine border border-pine/30"
                  }`}
                >
                  {cat} · {yrs} ans
                </div>
              )}
            </div>
          </div>
          <div>
            <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">
              Lieux de pratique
            </label>
            <div className="mt-1 flex gap-2">
              {LOCATIONS.map((loc) => {
                const checked = practiceLocations.includes(loc);
                return (
                  <button
                    key={loc}
                    type="button"
                    onClick={() => toggleLocation(loc)}
                    className={`flex-1 flex items-center justify-center gap-1.5 text-[12px] font-semibold rounded-lg px-2 py-2 border transition-colors ${
                      checked
                        ? "bg-pine text-paper border-pine shadow-card"
                        : "bg-paper text-ink-muted border-[rgba(34,30,24,0.12)]"
                    }`}
                  >
                    <MapPin size={12} />
                    {loc.replace("Santa Maria Poggio", "Santa Maria")}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {error && (
          <div className="text-[11.5px] text-vermillion-500 bg-vermillion-50 border border-vermillion-200 rounded-lg px-2.5 py-1.5">
            {error}
          </div>
        )}

        <div className="flex gap-2 justify-end pt-1">
          <button
            type="button"
            onClick={onClose}
            className="text-[12.5px] font-semibold text-ink-soft px-3 py-2"
          >
            Annuler
          </button>
          <button
            type="submit"
            disabled={busy}
            className="text-[12.5px] font-semibold text-paper bg-pine rounded-lg px-4 py-2 flex items-center gap-1.5 shadow-card disabled:opacity-50"
          >
            <Check size={14} />
            {busy ? "Création…" : "Ajouter"}
          </button>
        </div>
      </form>
    </div>
  );
}

function PointageModal({ courses, members: allMembers, sessions, prof, onSave, onClose }) {
  // Les profs ne sont pas pointés — on les retire de la liste affichée.
  const membersWithoutProfs = allMembers.filter((m) => !isProfMember(m));
  // Auto-detect the closest cours to "now" (active courses only).
  // Falls back to the first active course if nothing is nearby.
  const allActiveCourses = courses.filter(
    (c) => c.status !== "annule" && c.status !== "a-venir",
  );
  const now = new Date();
  const closest = allActiveCourses
    .map((c) => {
      const when = nextOccurrence(c, now);
      const ms = when ? when.getTime() - now.getTime() : Infinity;
      return { course: c, when, ms: Math.abs(ms) };
    })
    .sort((a, b) => a.ms - b.ms)[0];
  // Filtre lieu : on démarre sur le lieu du cours le plus proche dans le
  // temps. Le prof peut basculer pour pointer un autre dojo.
  const [locationFilter, setLocationFilter] = useState(
    closest?.course?.location ?? LOCATIONS[0],
  );
  const activeCourses = allActiveCourses.filter((c) => c.location === locationFilter);
  // On garde l'id en string : Firestore renvoie `d.id` en string alors que
  // le seed local utilise des numbers — sans coercition, une comparaison
  // stricte fait passer le selectedCourse en silence sur activeCourses[0].
  const [selectedCourseId, setSelectedCourseId] = useState(() => {
    const fallback = closest?.course?.id ?? allActiveCourses[0]?.id ?? null;
    return fallback == null ? null : String(fallback);
  });
  // Si le prof change de lieu et que le cours actuel n'y est pas, on
  // bascule sur le premier cours du nouveau lieu.
  useEffect(() => {
    const stillIn = activeCourses.some((c) => String(c.id) === selectedCourseId);
    if (!stillIn && activeCourses.length > 0) {
      setSelectedCourseId(String(activeCourses[0].id));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locationFilter]);
  // Map memberId → "present" | "absent" | undefined.
  const [states, setStates] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  // editingSessionId : id de la session déjà enregistrée que le prof est
  // en train de corriger. Quand non null, on écrit par-dessus au submit.
  const [editingSessionId, setEditingSessionId] = useState(null);
  // Jour pointé — par défaut aujourd'hui, mais le prof peut choisir un jour
  // passé pour corriger (ou saisir) un pointage rétroactif.
  const [dateStr, setDateStr] = useState(() => timestampToDateInput(null));
  const isToday = isSameLocalDay(dateInputToDate(dateStr)?.getTime() ?? Date.now(), Date.now());

  const selectedCourse = activeCourses.find((c) => String(c.id) === selectedCourseId) || activeCourses[0];

  // Pointage existant pour ce cours ce jour-là ? Le prof peut le corriger
  // (bouton "Corriger") — sinon la modale reste en lecture seule pour
  // éviter le double comptage.
  const selectedDayMs = dateInputToDate(dateStr)?.getTime() ?? Date.now();
  const existingSession = (sessions || []).find(
    (s) => String(s.courseId) === String(selectedCourse?.id) && isSameLocalDay(timestampMillis(s.date), selectedDayMs),
  );

  // Changement de jour ou de cours → on repart d'une ardoise vierge pour ne
  // pas garder par erreur les coches d'un autre pointage.
  useEffect(() => {
    setStates({});
    setEditingSessionId(null);
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dateStr, selectedCourseId]);
  const editing = Boolean(existingSession) && existingSession.id === editingSessionId;
  const locked = Boolean(existingSession) && !editing;
  const existingPresent = existingSession ? (existingSession.presentIds || []).length : 0;
  const existingAbsent = existingSession ? (existingSession.absentIds || []).length : 0;
  const existingTime = existingSession
    ? new Date(timestampMillis(existingSession.date)).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })
    : null;

  // Si le prof change de cours pendant l'édition, on sort du mode édition
  // pour ne pas écraser la mauvaise session par accident.
  useEffect(() => {
    if (editingSessionId && existingSession?.id !== editingSessionId) {
      setEditingSessionId(null);
      setStates({});
    }
  }, [editingSessionId, existingSession?.id]);

  function startEditing() {
    if (!existingSession) return;
    const prefilled = {};
    for (const id of existingSession.presentIds || []) prefilled[id] = "present";
    for (const id of existingSession.absentIds || []) prefilled[id] = "absent";
    setStates(prefilled);
    setEditingSessionId(existingSession.id);
    setError(null);
  }

  function cancelEditing() {
    setEditingSessionId(null);
    setStates({});
    setError(null);
  }

  async function handleDelete() {
    if (!existingSession) return;
    if (!window.confirm("Supprimer ce pointage ? Les présences enregistrées seront effacées et le pointage redeviendra possible.")) return;
    setBusy(true);
    try {
      await deleteAttendance(existingSession.id);
      setEditingSessionId(null);
      setStates({});
    } catch (err) {
      console.error("deleteAttendance failed:", err);
      setError("Échec de la suppression.");
    } finally {
      setBusy(false);
    }
  }

  // Filtre par groupe : un cours n'affiche que les membres de son groupe
  // (Aiki Baby / Jeunes / Adultes). Les fiches sans groupe connu restent
  // visibles pour ne perdre personne — le prof tranche.
  const targetGroup = courseGroup(selectedCourse?.title || "");
  const members = membersWithoutProfs.filter((m) => {
    const locs = Array.isArray(m.practiceLocations) && m.practiceLocations.length > 0
      ? m.practiceLocations
      : null;
    if (locs && !locs.includes(locationFilter)) return false;
    const grp = memberGroup(m);
    if (targetGroup && grp && grp !== targetGroup) return false;
    return true;
  });

  function toggle(memberId, state) {
    if (locked) return;
    setStates((prev) => ({
      ...prev,
      [memberId]: prev[memberId] === state ? undefined : state,
    }));
  }

  function quickAll(state) {
    if (locked) return;
    const next = {};
    for (const m of members) next[m.id] = state;
    setStates(next);
  }

  const stats = members.reduce(
    (acc, m) => {
      const s = states[m.id];
      if (s === "present") acc.present++;
      else if (s === "absent") acc.absent++;
      else acc.unset++;
      return acc;
    },
    { present: 0, absent: 0, unset: 0 },
  );

  async function submit() {
    if (locked) return;
    if (!selectedCourse) {
      setError("Choisis un cours.");
      return;
    }
    if (stats.present === 0 && stats.absent === 0) {
      setError("Coche au moins un élève en présent ou absent.");
      return;
    }
    setBusy(true);
    try {
      const presentIds = members.filter((m) => states[m.id] === "present").map((m) => m.id);
      const absentIds = members.filter((m) => states[m.id] === "absent").map((m) => m.id);
      if (editing) {
        await updateAttendance(existingSession.id, {
          presentIds,
          absentIds,
          correctedBy: prof || "Prof",
        });
      } else {
        await recordAttendance({
          courseId: selectedCourse.id,
          courseTitle: selectedCourse.title,
          location: selectedCourse.location,
          day: selectedCourse.day,
          start: selectedCourse.start,
          prof: prof || "Prof",
          presentIds,
          absentIds,
          // Jour passé → on horodate au jour choisi (midi) ; aujourd'hui →
          // horodatage serveur exact.
          date: isToday ? undefined : dateInputToDate(dateStr),
        });
      }
      onSave();
    } catch (err) {
      console.error("recordAttendance failed:", err);
      setError(editing ? "Échec de la correction." : "Échec de l'enregistrement.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-night/50 backdrop-blur-sm flex items-stretch sm:items-center justify-center sm:p-4 animate-fade-in"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-paper-card w-full sm:max-w-md sm:rounded-[20px] shadow-device border border-[rgba(34,30,24,0.07)] flex flex-col h-full sm:h-[85vh] animate-slide-up overflow-hidden"
      >
        {/* Header */}
        <div className="px-5 pt-[calc(env(safe-area-inset-top)+1rem)] sm:pt-5 pb-4 border-b border-[rgba(34,30,24,0.07)]">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-[10.5px] font-bold tracking-section text-gold uppercase">
                Pointage
              </div>
              <div className="font-serif text-[20px] font-semibold leading-tight mt-1 text-ink">
                Faire l'appel
              </div>
            </div>
            <button
              onClick={onClose}
              className="shrink-0 w-8 h-8 rounded-full bg-paper border border-[rgba(34,30,24,0.07)] flex items-center justify-center"
            >
              <X size={15} className="text-ink-soft" />
            </button>
          </div>

          {/* Sélecteur de lieu — on pointe soit Santa Maria soit Vescovato,
              jamais les deux en même temps. */}
          {LOCATIONS.length > 1 && (
          <div className="mt-3 flex gap-1.5">
            {LOCATIONS.map((loc) => {
              const active = locationFilter === loc;
              return (
                <button
                  key={loc}
                  type="button"
                  onClick={() => setLocationFilter(loc)}
                  className={`flex-1 flex items-center justify-center gap-1.5 text-[11.5px] font-semibold rounded-full px-3 py-1.5 transition-colors border ${
                    active
                      ? "bg-pine text-paper border-pine shadow-card"
                      : "bg-paper-card text-ink-soft border-[rgba(34,30,24,0.12)]"
                  }`}
                >
                  <MapPin size={11} />
                  {loc.replace("Santa Maria Poggio", "Santa Maria")}
                </button>
              );
            })}
          </div>
          )}

          {/* Cours selector — filtré par le lieu choisi au-dessus. */}
          <label className="block mt-3">
            <div className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase mb-1.5">
              Cours
            </div>
            {activeCourses.length === 0 ? (
              <div className="text-[12px] text-ink-muted italic border border-dashed border-[rgba(34,30,24,0.18)] rounded-lg px-3 py-2.5">
                Aucun cours actif à {locationFilter} pour l'instant.
              </div>
            ) : (
              <select
                value={selectedCourseId ?? ""}
                onChange={(e) => setSelectedCourseId(e.target.value)}
                style={{ fontSize: 16 }}
                className="w-full border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper focus:outline-none focus:border-pine"
              >
                {activeCourses.map((c) => (
                  <option key={c.id} value={String(c.id)}>
                    {c.day} {c.start} — {c.title}
                  </option>
                ))}
              </select>
            )}
          </label>

          {/* Date du pointage — aujourd'hui par défaut ; un jour passé
              permet de corriger ou saisir un pointage rétroactif. */}
          <label className="block mt-3">
            <div className="flex items-center justify-between mb-1.5">
              <div className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">
                Jour du pointage
              </div>
              {!isToday && (
                <button
                  type="button"
                  onClick={() => setDateStr(timestampToDateInput(null))}
                  className="text-[11px] font-semibold text-gold underline"
                >
                  Revenir à aujourd'hui
                </button>
              )}
            </div>
            <input
              type="date"
              value={dateStr}
              onChange={(e) => setDateStr(e.target.value)}
              max={timestampToDateInput(null)}
              style={{ fontSize: 16 }}
              className={`w-full border rounded-lg px-3 py-2.5 bg-paper focus:outline-none focus:border-pine ${
                isToday ? "border-[rgba(34,30,24,0.12)]" : "border-gold/50 bg-gold-400/5"
              }`}
            />
            {!isToday && (
              <div className="text-[11px] text-gold mt-1.5 leading-snug">
                Pointage rétroactif — tu corriges / saisis le cours de ce jour-là.
              </div>
            )}
          </label>

          {/* Stats + quick actions */}
          <div className="mt-3 flex items-center justify-between gap-2">
            <div className="text-[12px] text-ink-soft tabular-nums">
              {locked ? (
                <>
                  <span className="text-pine font-semibold">{existingPresent}</span> présents ·{" "}
                  <span className="text-vermillion-500 font-semibold">{existingAbsent}</span> absents
                </>
              ) : (
                <>
                  <span className="text-pine font-semibold">{stats.present}</span> présents ·{" "}
                  <span className="text-vermillion-500 font-semibold">{stats.absent}</span> absents
                  {stats.unset > 0 && ` · ${stats.unset} non pointés`}
                </>
              )}
            </div>
            <div className="flex gap-1.5">
              <button
                onClick={() => quickAll("present")}
                disabled={locked}
                className="text-[11px] font-semibold text-pine border border-pine/40 rounded-full px-2.5 py-1 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Tout ✓
              </button>
              <button
                onClick={() => setStates({})}
                disabled={locked}
                className="text-[11px] font-semibold text-ink-muted border border-[rgba(34,30,24,0.12)] rounded-full px-2.5 py-1 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Reset
              </button>
            </div>
          </div>

          {/* Verrou — déjà pointé aujourd'hui pour ce cours. Le prof peut
              corriger (écrase les listes) ou supprimer pour repartir
              de zéro. */}
          {locked && (
            <div className="mt-3 rounded-[12px] bg-gold-400/10 border border-gold/30 px-3 py-2.5 space-y-2">
              <div className="flex items-start gap-2.5">
                <KeyRound size={14} className="text-gold mt-0.5 shrink-0" />
                <div className="text-[12px] text-ink leading-snug flex-1">
                  <strong className="text-ink">Déjà pointé</strong> par{" "}
                  <strong className="text-ink">{existingSession?.prof || "un autre prof"}</strong>
                  {existingTime ? ` à ${existingTime}` : ""}.
                  {existingSession?.correctedBy && (
                    <span className="text-ink-soft">
                      {" "}· corrigé par {existingSession.correctedBy}.
                    </span>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={startEditing}
                  className="text-[11.5px] font-semibold text-pine bg-paper-card border border-pine/30 rounded-full px-3 py-1 flex items-center gap-1.5 shadow-card"
                >
                  <Pencil size={11} />
                  Corriger
                </button>
                <button
                  type="button"
                  onClick={handleDelete}
                  disabled={busy}
                  className="text-[11.5px] font-semibold text-vermillion-500 border border-vermillion-200 bg-paper rounded-full px-3 py-1 flex items-center gap-1.5 disabled:opacity-50"
                >
                  <Trash2 size={11} />
                  Supprimer
                </button>
              </div>
            </div>
          )}

          {/* Banner d'édition — quand le prof corrige le pointage. */}
          {editing && (
            <div className="mt-3 rounded-[12px] bg-pine/5 border border-pine/30 px-3 py-2.5 flex items-start gap-2.5">
              <Pencil size={13} className="text-pine mt-0.5 shrink-0" />
              <div className="text-[12px] text-ink leading-snug flex-1">
                <strong className="text-ink">Correction</strong> du pointage de{" "}
                <strong className="text-ink">{existingSession?.prof || "—"}</strong>
                {existingTime ? ` (${existingTime})` : ""}. Tes modifications écrasent les présences enregistrées.
              </div>
              <button
                type="button"
                onClick={cancelEditing}
                className="shrink-0 text-[11px] font-semibold text-ink-soft underline"
              >
                Annuler
              </button>
            </div>
          )}
        </div>

        {/* Member list */}
        <div className="flex-1 overflow-y-auto px-3 py-2 scrollbar-none">
          {members.length === 0 ? (
            <div className="text-center py-12 px-4 text-[12.5px] text-ink-muted italic">
              {targetGroup
                ? `Aucun membre du groupe ${GROUP_BY_ID[targetGroup]?.label || ""} sur la liste pour ce cours.`
                : "Aucun adhérent enregistré — ajoute des membres dans l'onglet Membres."}
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              {members.map((m) => {
                // En lecture seule : on s'appuie sur les listes enregistrées.
                const state = locked
                  ? (existingSession.presentIds || []).includes(m.id)
                    ? "present"
                    : (existingSession.absentIds || []).includes(m.id)
                    ? "absent"
                    : undefined
                  : states[m.id];
                const g = GRADES.find((x) => x.id === m.grade);
                return (
                  <div
                    key={m.id}
                    className={`flex items-center gap-3 rounded-[12px] px-2.5 py-2 transition-colors ${
                      state === "present"
                        ? "bg-pine/5 ring-1 ring-pine/20"
                        : state === "absent"
                        ? "bg-vermillion-500/15 ring-1 ring-vermillion-500/50"
                        : "bg-paper"
                    } ${locked ? "opacity-90" : ""}`}
                  >
                    <div
                      className="w-[22px] h-[10px] rounded shrink-0 ring-1 ring-[rgba(241,232,210,0.45)]"
                      style={{ backgroundColor: BELT_COLOR[m.grade] || "#FFFFFF" }}
                    />
                    <div className="flex-1 min-w-0">
                      <div className="font-serif text-[14px] font-semibold text-ink leading-tight">
                        {m.firstName} {m.lastName}
                      </div>
                      <div className="text-[10.5px] text-ink-muted">
                        {g?.label || "—"}
                      </div>
                    </div>
                    <div className="flex gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => toggle(m.id, "present")}
                        disabled={locked}
                        className={`w-9 h-9 rounded-full flex items-center justify-center transition-colors ${
                          state === "present"
                            ? "bg-pine text-paper"
                            : "bg-paper border border-[rgba(34,30,24,0.12)] text-ink-muted"
                        } ${locked ? "cursor-not-allowed" : ""}`}
                        title="Présent"
                      >
                        <Check size={16} strokeWidth={2.4} />
                      </button>
                      <button
                        type="button"
                        onClick={() => toggle(m.id, "absent")}
                        disabled={locked}
                        className={`w-9 h-9 rounded-full flex items-center justify-center transition-colors ${
                          state === "absent"
                            ? "bg-vermillion-500 text-cream"
                            : "bg-paper border border-[rgba(34,30,24,0.12)] text-ink-muted"
                        } ${locked ? "cursor-not-allowed" : ""}`}
                        title="Absent"
                      >
                        <X size={16} strokeWidth={2.4} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="border-t border-[rgba(34,30,24,0.07)] px-5 py-4 pb-[calc(env(safe-area-inset-bottom)+1rem)] bg-paper-card flex items-center justify-between gap-3">
          {error && (
            <div className="text-[11.5px] text-vermillion-500 flex-1">{error}</div>
          )}
          {!error && (
            <div className="text-[11px] text-ink-muted flex-1">
              {selectedCourse
                ? `${selectedCourse.day} ${selectedCourse.start} · ${selectedCourse.title}`
                : ""}
            </div>
          )}
          <button
            type="button"
            onClick={submit}
            disabled={busy || locked}
            className="text-[12.5px] font-semibold text-paper bg-pine rounded-lg px-4 py-2.5 flex items-center gap-1.5 shadow-card disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <ClipboardList size={14} />
            {locked
              ? "Verrouillé"
              : busy
              ? "Enregistrement…"
              : editing
              ? "Enregistrer la correction"
              : "Valider l'appel"}
          </button>
        </div>
      </div>
    </div>
  );
}

function StageModal({ prof, onSave, onClose }) {
  const [title, setTitle] = useState("");
  const [type, setType] = useState("dojo");
  const [instructor, setInstructor] = useState("");
  const [dateInput, setDateInput] = useState(timestampToDateInput(null));
  // endDateInput vide = stage d'un seul jour. Si renseigné, on stocke
  // `endDate` pour matérialiser la fin (filtrage + affichage planning).
  const [endDateInput, setEndDateInput] = useState("");
  const [afficheFile, setAfficheFile] = useState(null);
  const [afficheLocalUrl, setAfficheLocalUrl] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  // Après création : écran "stage créé" avec le bouton WhatsApp pour prévenir.
  const [done, setDone] = useState(null);

  useEffect(() => {
    if (!afficheFile) {
      setAfficheLocalUrl(null);
      return undefined;
    }
    const url = URL.createObjectURL(afficheFile);
    setAfficheLocalUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [afficheFile]);

  function pickAffiche(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setError("Choisis une image (JPG, PNG…).");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setError("L'affiche dépasse 5 Mo — compresse-la avant.");
      return;
    }
    setError(null);
    setAfficheFile(file);
  }

  async function submit() {
    const t = title.trim();
    if (!t) {
      setError("Donne un titre au stage.");
      return;
    }
    setBusy(true);
    try {
      // 1) Création du doc pour récupérer son id (besoin d'un emplacement
      //    stable pour l'affiche dans Storage).
      const startD = dateInputToDate(dateInput) || new Date();
      const endD = endDateInput ? dateInputToDate(endDateInput) : null;
      if (endD && endD < startD) {
        setError("La date de fin doit être après la date de début.");
        setBusy(false);
        return;
      }
      const created = await recordStage({
        title: t,
        type,
        instructor: instructor.trim(),
        date: startD,
        endDate: endD,
        afficheUrl: null,
        recordedBy: prof || null,
      });
      // 2) Upload de l'affiche + patch du doc avec l'URL publique.
      let afficheUrl = null;
      if (afficheFile && created?.id) {
        afficheUrl = await uploadStageAffiche(created.id, afficheFile);
        if (afficheUrl) await updateStageAffiche(created.id, afficheUrl);
      }
      // 3) Créer AUSSI une annonce pour que le stage apparaisse dans l'onglet
      //    Annonces (et déclenche la notification aux adhérents).
      try {
        const fmtD = (d) => d.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
        const when = endD ? `du ${fmtD(startD)} au ${fmtD(endD)}` : `le ${fmtD(startD)}`;
        const typeLabel = type === "national" ? "stage national" : type === "international" ? "stage international" : "au dojo";
        const body = `📅 Nouveau stage : ${t} ${when}${instructor.trim() ? ` avec ${instructor.trim()}` : ""} (${typeLabel}). Infos et inscription auprès du prof.`;
        // Expiration = fin du dernier jour du stage (23h59) → l'annonce
        // disparaît automatiquement une fois le stage terminé.
        const lastDay = endD || startD;
        const expiresAt = new Date(lastDay.getFullYear(), lastDay.getMonth(), lastDay.getDate(), 23, 59, 59);
        await addAnnouncement({
          id: Date.now(),
          author: prof || "Kanjo Aïkido Isulanu",
          initials: makeInitials(prof || "Kanjo"),
          date: "Aujourd'hui",
          target: "Tout le club",
          body,
          expiresAt,
          ...(afficheUrl ? { afficheUrl } : {}),
        });
      } catch (annErr) {
        console.error("addAnnouncement (stage) failed:", annErr);
      }
      // Écran de confirmation avec le bouton WhatsApp (au lieu de fermer).
      setDone({ title: t, startD, endD, instructor: instructor.trim() });
    } catch (err) {
      console.error("recordStage failed:", err);
      setError("Échec de l'enregistrement.");
    } finally {
      setBusy(false);
    }
  }

  // ── Écran "stage créé" : propose de prévenir par WhatsApp. ──
  if (done) {
    const fmtD = (d) => d.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    const when = done.endD ? `du ${fmtD(done.startD)} au ${fmtD(done.endD)}` : `le ${fmtD(done.startD)}`;
    const msg = `Bonjour, un stage est organisé : ${done.title} ${when}${done.instructor ? ` avec ${done.instructor}` : ""}. Infos et inscription auprès du prof. — ${prof ? `${prof}, ` : ""}Kanjo Aïkido Isulanu`;
    const waHref = `https://wa.me/?text=${encodeURIComponent(msg)}`;
    return (
      <div
        className="fixed inset-0 z-50 bg-night/50 backdrop-blur-sm flex items-start sm:items-center justify-center p-4 pt-[max(env(safe-area-inset-top),1rem)] sm:pt-4 animate-fade-in overflow-y-auto"
        onClick={onSave}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          className="bg-paper-card w-full max-w-sm rounded-[20px] shadow-device border border-[rgba(201,162,77,0.15)] p-5 animate-slide-up"
        >
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-full bg-gold/15 border border-gold/30 flex items-center justify-center shrink-0">
              <Check size={18} className="text-gold" />
            </div>
            <div>
              <div className="font-serif text-[17px] font-semibold text-ink leading-tight">Stage créé 🎉</div>
              <div className="text-[12px] text-ink-soft mt-0.5">Préviens les adhérents ?</div>
            </div>
          </div>
          <div className="mt-4 rounded-[12px] border border-[rgba(201,162,77,0.15)] bg-paper px-3 py-2.5 text-[12.5px] text-ink-soft leading-snug">
            {msg}
          </div>
          <a
            href={waHref}
            onClick={() => setTimeout(onSave, 300)}
            className="mt-4 w-full text-[13px] font-semibold text-paper bg-[#1f8a4c] rounded-lg px-4 py-2.5 flex items-center justify-center gap-1.5 shadow-card"
          >
            📲 Prévenir du stage (WhatsApp)
          </a>
          <div className="text-[10.5px] text-ink-muted mt-1.5 leading-snug">
            Ouvre WhatsApp avec le message — choisis le groupe (ou « Kanjo ») puis envoie.
          </div>
          <div className="flex justify-end mt-3">
            <button type="button" onClick={onSave} className="text-[12.5px] font-semibold text-ink-soft px-3 py-2">Terminé</button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-night/50 backdrop-blur-sm flex items-start sm:items-center justify-center p-4 pt-[max(env(safe-area-inset-top),1rem)] sm:pt-4 animate-fade-in overflow-y-auto"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-paper-card w-full max-w-sm rounded-[20px] shadow-device border border-[rgba(34,30,24,0.07)] p-5 space-y-4 animate-slide-up"
      >
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-full bg-gold/15 border border-gold/30 flex items-center justify-center shrink-0">
            <Award size={17} className="text-gold" />
          </div>
          <div className="flex-1">
            <div className="font-serif text-[17px] font-semibold text-ink leading-tight">
              Annoncer un stage
            </div>
            <div className="text-[12px] text-ink-soft mt-0.5 leading-snug">
              L'événement apparaît sur le Dashboard de chaque adhérent (et la frise de saison) — aucun pointage n'est demandé.
            </div>
          </div>
          <button
            onClick={onClose}
            className="shrink-0 w-8 h-8 rounded-full bg-paper border border-[rgba(34,30,24,0.07)] flex items-center justify-center"
          >
            <X size={15} className="text-ink-soft" />
          </button>
        </div>

        <div className="space-y-2.5">
          <div>
            <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">Titre</label>
            <input
              autoFocus
              value={title}
              onChange={(e) => { setTitle(e.target.value); setError(null); }}
              placeholder="Stage Tamura, weekend technique…"
              style={{ fontSize: 16 }}
              className="mt-1 w-full border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper focus:outline-none focus:border-pine"
            />
          </div>
          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">Type</label>
              <select
                value={type}
                onChange={(e) => setType(e.target.value)}
                style={{ fontSize: 16 }}
                className="mt-1 w-full border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper focus:outline-none focus:border-pine"
              >
                <option value="dojo">Au dojo</option>
                <option value="national">National</option>
                <option value="international">International</option>
              </select>
            </div>
            <div>
              <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">Du</label>
              <input
                type="date"
                value={dateInput}
                onChange={(e) => setDateInput(e.target.value)}
                style={{ fontSize: 16 }}
                className="mt-1 w-full border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper focus:outline-none focus:border-pine"
              />
            </div>
          </div>
          <div>
            <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">
              Au <span className="font-normal normal-case tracking-normal text-ink-muted">(si plusieurs jours)</span>
            </label>
            <input
              type="date"
              value={endDateInput}
              min={dateInput || undefined}
              onChange={(e) => setEndDateInput(e.target.value)}
              style={{ fontSize: 16 }}
              className="mt-1 w-full border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper focus:outline-none focus:border-pine"
            />
          </div>
          <div>
            <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">Enseignant·e (optionnel)</label>
            <input
              value={instructor}
              onChange={(e) => setInstructor(e.target.value)}
              placeholder="Tamura, Tissier…"
              style={{ fontSize: 16 }}
              className="mt-1 w-full border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper focus:outline-none focus:border-pine"
            />
          </div>

          {/* Affiche — uploadée vers Firebase Storage à la validation. */}
          <div>
            <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">
              Affiche <span className="font-normal normal-case tracking-normal text-ink-muted">(optionnelle, ≤ 5 Mo)</span>
            </label>
            {afficheLocalUrl ? (
              <div className="mt-1.5 rounded-lg overflow-hidden border border-[rgba(34,30,24,0.12)] relative">
                <img src={afficheLocalUrl} alt="Aperçu de l'affiche" className="w-full max-h-56 object-contain bg-paper" />
                <button
                  type="button"
                  onClick={() => setAfficheFile(null)}
                  className="absolute top-2 right-2 w-7 h-7 rounded-full bg-night/80 text-cream flex items-center justify-center"
                  title="Retirer l'affiche"
                >
                  <X size={13} strokeWidth={2.4} />
                </button>
              </div>
            ) : (
              <label className="mt-1 flex items-center justify-center gap-2 border border-dashed border-[rgba(34,30,24,0.2)] rounded-lg px-3 py-4 text-[12.5px] text-ink-soft cursor-pointer hover:border-gold/40 hover:text-ink">
                <Plus size={14} />
                Choisir une image
                <input
                  type="file"
                  accept="image/*"
                  onChange={pickAffiche}
                  className="hidden"
                />
              </label>
            )}
          </div>
        </div>

        {error && (
          <div className="text-[11.5px] text-vermillion-500 bg-vermillion-50 border border-vermillion-200 rounded-lg px-2.5 py-1.5">
            {error}
          </div>
        )}

        <div className="flex gap-2 justify-end pt-1">
          <button
            type="button"
            onClick={onClose}
            className="text-[12.5px] font-semibold text-ink-soft px-3 py-2"
          >
            Annuler
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={busy}
            className="text-[12.5px] font-semibold text-paper bg-pine rounded-lg px-4 py-2 flex items-center gap-1.5 shadow-card disabled:opacity-50"
          >
            <Award size={14} />
            {busy ? "Enregistrement…" : "Annoncer"}
          </button>
        </div>
      </div>
    </div>
  );
}

function GradePickerModal({ member, onSave, onLeave, onClose }) {
  const [selected, setSelected] = useState(member?.grade || GRADES[0].id);
  const [dateInput, setDateInput] = useState(() => timestampToDateInput(member?.gradeObtainedAt));
  const [birthYM, setBirthYM] = useState(() => member?.birthYM || "");
  // Identité éditable — corrige une erreur de saisie (prénom, nom, licence).
  const [firstName, setFirstName] = useState(member?.firstName || "");
  const [lastName, setLastName] = useState(member?.lastName || "");
  const [licence, setLicence] = useState(member?.id || "");
  // Groupe / cours : "" = automatique (déduit de l'âge), sinon override.
  const [group, setGroup] = useState(member?.group || "");
  // Contact (téléphone élève/parent) — sert à la relance en 1 tap.
  const [contact, setContact] = useState(() => localContacts.get(member?.id));
  const [saveError, setSaveError] = useState(null);
  // Lieux de pratique : fallback "tout le club" si le champ n'existe pas
  // encore (anciennes fiches). Le prof peut toujours retirer / ajouter.
  const initialLocations = Array.isArray(member?.practiceLocations) && member.practiceLocations.length > 0
    ? member.practiceLocations
    : LOCATIONS.slice();
  const [practiceLocations, setPracticeLocations] = useState(initialLocations);
  // Badges manuels — 4 distinctions cochables par le prof.
  const MANUAL_IDS = ["demo", "senpai", "reishiki", "armes"];
  const MANUAL_LABELS = {
    demo: "Première démonstration",
    senpai: "Senpai",
    reishiki: "Reishiki",
    armes: "Premier cours d'armes",
  };
  const MANUAL_KANJI = { demo: "演", senpai: "先", reishiki: "礼", armes: "武" };
  const initialManual = Array.isArray(member?.manualBadges) ? member.manualBadges : [];
  const [manualBadges, setManualBadgesState] = useState(initialManual);
  function toggleManual(id) {
    setManualBadgesState((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }
  const manualChanged = JSON.stringify(initialManual.slice().sort()) !== JSON.stringify(manualBadges.slice().sort());
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);

  const gradeChanged = selected !== member.grade;
  const dateChanged = !sameDateInput(member?.gradeObtainedAt, dateInput);
  const birthChanged = (birthYM || "") !== (member?.birthYM || "");
  const locationsChanged = JSON.stringify(initialLocations.slice().sort()) !== JSON.stringify(practiceLocations.slice().sort());
  const firstNameChanged = firstName.trim() !== (member?.firstName || "");
  const lastNameChanged = lastName.trim() !== (member?.lastName || "");
  const licenceChanged = licence.trim() !== String(member?.id || "");
  const groupChanged = (group || "") !== (member?.group || "");
  const contactChanged = contact.trim() !== localContacts.get(member?.id);
  const dirty = gradeChanged || dateChanged || birthChanged || locationsChanged || manualChanged
    || firstNameChanged || lastNameChanged || licenceChanged || groupChanged || contactChanged;

  const cat = ageCategory(birthYM);
  const yrs = ageInYears(birthYM);
  // Groupe effectif prévisualisé (override manuel ou déduit de l'âge).
  const effectiveGroup = group || autoGroup(birthYM);

  function toggleLocation(loc) {
    setPracticeLocations((prev) =>
      prev.includes(loc) ? prev.filter((l) => l !== loc) : [...prev, loc],
    );
  }

  async function submit() {
    setSaveError(null);
    if (licenceChanged && !licence.trim()) {
      setSaveError("Le numéro de licence ne peut pas être vide.");
      return;
    }
    if (firstNameChanged && !firstName.trim()) {
      setSaveError("Le prénom ne peut pas être vide.");
      return;
    }
    setBusy(true);
    try {
      await onSave({
        grade: selected,
        obtainedAt: dateInputToDate(dateInput),
        birthYM: birthChanged ? (birthYM || null) : undefined,
        practiceLocations: locationsChanged ? practiceLocations : undefined,
        manualBadges: manualChanged ? manualBadges : undefined,
        firstName: firstNameChanged ? firstName.trim() : undefined,
        lastName: lastNameChanged ? lastName.trim() : undefined,
        newLicence: licenceChanged ? licence.trim() : undefined,
        group: groupChanged ? (group || null) : undefined,
      });
    } catch (err) {
      console.error("member save failed:", err);
      setSaveError(
        err?.message === "licence-taken"
          ? "Ce numéro de licence est déjà utilisé par une autre fiche."
          : "Échec de l'enregistrement. Réessaie.",
      );
      setBusy(false);
      return;
    }
    // Téléphone : stocké LOCALEMENT uniquement (jamais dans le cloud), sous
    // la licence (nouvelle si elle a changé).
    if (contactChanged) {
      const newId = licence.trim();
      localContacts.set(newId, contact.trim());
      if (licenceChanged && member?.id && member.id !== newId) localContacts.remove(member.id);
    }
    setBusy(false);
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-night/50 backdrop-blur-sm flex items-start sm:items-center justify-center p-4 pt-[max(env(safe-area-inset-top),1rem)] sm:pt-4 animate-fade-in overflow-y-auto"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-paper-card w-full max-w-sm rounded-[20px] shadow-device border border-[rgba(34,30,24,0.07)] p-5 animate-slide-up"
      >
        <div className="font-serif text-[17px] font-semibold text-ink leading-tight">
          {member.firstName} {member.lastName}
        </div>
        <div className="text-[12px] text-ink-soft mt-0.5">
          {gradeChanged
            ? "Le grade actuel passera dans l'historique."
            : "Modifie l'identité, le groupe, le grade ou les dates."}
        </div>

        {/* Identité — prénom / nom / licence éditables pour corriger une
            erreur de saisie. Changer la licence recrée la fiche sous le
            nouveau numéro (les fiches sont indexées par licence). */}
        <div className="mt-4 p-3 rounded-[14px] bg-paper border border-[rgba(34,30,24,0.07)]">
          <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase block">
            Identité
          </label>
          <div className="mt-2 grid grid-cols-2 gap-2">
            <input
              value={firstName}
              onChange={(e) => setFirstName(e.target.value)}
              placeholder="Prénom"
              style={{ fontSize: 16 }}
              className="border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper-card focus:outline-none focus:border-pine"
            />
            <input
              value={lastName}
              onChange={(e) => setLastName(e.target.value)}
              placeholder="Nom"
              style={{ fontSize: 16 }}
              className="border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper-card focus:outline-none focus:border-pine"
            />
          </div>
          <label className="text-[10px] font-semibold text-ink-muted uppercase tracking-section block mt-2.5 mb-1">
            N° de licence FFAB
          </label>
          <input
            value={licence}
            onChange={(e) => setLicence(e.target.value)}
            inputMode="numeric"
            placeholder="Licence"
            style={{ fontSize: 16 }}
            className="w-full border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper-card focus:outline-none focus:border-pine tabular-nums"
          />
          {licenceChanged && (
            <div className="text-[11px] text-gold mt-1.5 leading-snug">
              La fiche sera déplacée sous le n° <strong>{licence.trim() || "—"}</strong>.
            </div>
          )}
          <label className="text-[10px] font-semibold text-ink-muted uppercase tracking-section block mt-2.5 mb-1">
            Téléphone (élève ou parent)
          </label>
          <div className="flex gap-2">
            <input
              value={contact}
              onChange={(e) => setContact(e.target.value)}
              type="tel"
              inputMode="tel"
              placeholder="06 12 34 56 78 — optionnel"
              style={{ fontSize: 16 }}
              className="flex-1 min-w-0 border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper-card focus:outline-none focus:border-pine"
            />
            {typeof navigator !== "undefined" && navigator.contacts && navigator.contacts.select && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    const sel = await navigator.contacts.select(["tel", "name"], { multiple: false });
                    const tel = sel && sel[0] && sel[0].tel && sel[0].tel[0];
                    if (tel) setContact(String(tel).replace(/\s+/g, " ").trim());
                  } catch { /* annulé ou non autorisé */ }
                }}
                className="shrink-0 text-[12px] font-semibold text-pine border border-pine/40 rounded-lg px-3 flex items-center"
              >
                Contacts
              </button>
            )}
          </div>
          <div className="text-[10.5px] text-ink-muted mt-1 leading-snug">
            🔒 Stocké <strong className="text-ink-soft">sur cet appareil uniquement</strong> (jamais en ligne). Sert à la relance et aux SMS de groupe.
          </div>
        </div>

        {/* Groupe / cours — affectation manuelle. "Auto" suit l'âge. */}
        <div className="mt-3 p-3 rounded-[14px] bg-paper border border-[rgba(34,30,24,0.07)]">
          <div className="flex items-center justify-between gap-2">
            <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">
              Groupe / cours
            </label>
            {effectiveGroup && (
              <div className="text-[10px] font-bold tracking-section uppercase rounded-full px-2 py-0.5 bg-gold/15 text-gold border border-gold/30">
                {GROUP_BY_ID[effectiveGroup]?.label}
              </div>
            )}
          </div>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {[{ id: "", label: "Auto (âge)", range: birthYM ? (autoGroup(birthYM) ? GROUP_BY_ID[autoGroup(birthYM)].label : "à classer") : "date de naissance requise" }, ...GROUPS].map((opt) => {
              const active = group === opt.id;
              return (
                <button
                  key={opt.id || "auto"}
                  type="button"
                  onClick={() => setGroup(opt.id)}
                  className={`text-left rounded-[12px] px-3 py-2 border transition-colors ${
                    active
                      ? "bg-pine/10 border-pine/40"
                      : "bg-paper-card border-[rgba(34,30,24,0.1)]"
                  }`}
                >
                  <div className="text-[12.5px] font-semibold text-ink leading-tight flex items-center gap-1.5">
                    {opt.id && <span className="font-serif text-[11px] text-ink-muted">{GROUP_BY_ID[opt.id]?.kanji}</span>}
                    {opt.label}
                  </div>
                  <div className="text-[10.5px] text-ink-muted">{opt.range}</div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Date d'obtention — placed up front so it's never hidden behind
            the grade list scroll. */}
        <div className="mt-4 p-3 rounded-[14px] bg-gold-400/10 border border-gold/30">
          <label className="text-[10.5px] font-bold tracking-section text-gold uppercase block">
            Date d'obtention du grade
          </label>
          <input
            type="date"
            value={dateInput}
            onChange={(e) => setDateInput(e.target.value)}
            max={timestampToDateInput(null)}
            style={{ fontSize: 16 }}
            className="mt-1.5 w-full border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper-card focus:outline-none focus:border-pine"
          />
          {dateChanged && !gradeChanged && (
            <div className="text-[11px] text-ink-soft mt-1.5 italic">
              Correction de date — l'historique n'est pas modifié.
            </div>
          )}
          {/* Reporter — relance le compteur sans changer de grade.
              Pratique quand la durée minimale est atteinte mais que
              l'adhérent n'est pas prêt : on repart à zéro. */}
          {!gradeChanged && (
            <button
              type="button"
              onClick={() => setDateInput(timestampToDateInput(null))}
              className="mt-2 text-[11.5px] font-semibold text-gold border border-gold/40 rounded-full px-3 py-1 flex items-center gap-1.5"
            >
              Repousser — repartir à 0 aujourd'hui
            </button>
          )}
        </div>

        {/* Mois de naissance — optionnel, sert au classement enfant/adulte. */}
        <div className="mt-3 p-3 rounded-[14px] bg-paper border border-[rgba(34,30,24,0.07)]">
          <div className="flex items-center justify-between gap-2">
            <label className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">
              Mois de naissance
            </label>
            {cat && (
              <div
                className={`text-[10px] font-bold tracking-section uppercase rounded-full px-2 py-0.5 ${
                  cat === "enfant"
                    ? "bg-gold/15 text-gold border border-gold/30"
                    : "bg-pine/10 text-pine border border-pine/30"
                }`}
              >
                {cat} · {yrs} ans
              </div>
            )}
          </div>
          <input
            type="month"
            value={birthYM}
            onChange={(e) => setBirthYM(e.target.value)}
            max={new Date().toISOString().slice(0, 7)}
            style={{ fontSize: 16 }}
            className="mt-1.5 w-full border border-[rgba(34,30,24,0.12)] rounded-lg px-3 py-2.5 bg-paper-card focus:outline-none focus:border-pine"
          />
          <div className="text-[11px] text-ink-muted mt-1.5 leading-snug">
            Classement <strong className="text-ink-soft">enfant</strong> &lt; {ADULT_AGE_THRESHOLD} ans · <strong className="text-ink-soft">adulte</strong> ≥ {ADULT_AGE_THRESHOLD} ans.
          </div>
        </div>

        <div className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase mt-4 mb-2">
          Grade
        </div>
        <div className="flex flex-col gap-2 max-h-[36vh] overflow-y-auto -mx-1 px-1">
          {[...GRADES].reverse().map((g) => {
            const isSel = g.id === selected;
            return (
              <button
                key={g.id}
                onClick={() => setSelected(g.id)}
                className={`flex items-center gap-[14px] border rounded-[12px] px-3.5 py-2.5 text-left transition-colors ${
                  isSel
                    ? "border-pine bg-pine/5"
                    : "border-[rgba(34,30,24,0.07)] bg-paper hover:border-pine/20"
                }`}
              >
                <div
                  className="w-[30px] h-[12px] rounded shrink-0 ring-1 ring-[rgba(241,232,210,0.45)]"
                  style={{ backgroundColor: BELT_COLOR[g.id] }}
                />
                <div className="flex-1 min-w-0">
                  <div className="font-serif text-[15px] font-semibold text-ink">{g.label}</div>
                  <div className="text-[11px] text-ink-muted">{BELT_JP[g.id]} · {g.belt}</div>
                </div>
                {isSel && <Check size={16} className="text-pine shrink-0" />}
              </button>
            );
          })}
        </div>

        {/* Distinctions du prof — 4 badges manuels (演 / 先 / 礼 / 武). */}
        <div className="mt-4 p-3 rounded-[14px] bg-paper border border-[rgba(34,30,24,0.07)]">
          <div className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase mb-2">
            Distinctions
          </div>
          <div className="grid grid-cols-2 gap-2">
            {MANUAL_IDS.map((id) => {
              const checked = manualBadges.includes(id);
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => toggleManual(id)}
                  className={`flex items-center gap-2 rounded-[12px] px-2.5 py-2 text-left border transition-colors ${
                    checked ? "bg-pine/10 border-pine/30" : "bg-paper-card border-[rgba(34,30,24,0.07)]"
                  }`}
                >
                  <div
                    className={`w-7 h-7 rounded-full flex items-center justify-center font-serif text-[13px] shrink-0 ${
                      checked ? "bg-pine text-paper" : "bg-paper text-ink-muted border border-[rgba(34,30,24,0.07)]"
                    }`}
                  >
                    {MANUAL_KANJI[id]}
                  </div>
                  <div className="text-[11.5px] font-semibold leading-tight">
                    {MANUAL_LABELS[id]}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Bouton "Marquer comme parti" — soft-delete : la fiche disparaît
            de l'app mais reste dans Firestore et le Sheet, avec la date
            de départ posée par la Cloud Function. */}
        {onLeave && (
          <div className="mt-4 pt-4 border-t border-[rgba(34,30,24,0.07)]">
            <button
              type="button"
              onClick={async () => {
                if (!window.confirm(`Marquer ${member.firstName} ${member.lastName} comme parti(e) du club ? La fiche disparaîtra de l'app — l'historique reste dans le Google Sheet avec la date de départ.`)) return;
                setLeaving(true);
                try { await onLeave(); }
                catch (err) { console.error("markMemberLeft failed:", err); }
                finally { setLeaving(false); }
              }}
              disabled={busy || leaving}
              className="w-full text-[12px] font-semibold text-vermillion-500 border border-vermillion-200 bg-paper rounded-lg px-3 py-2 flex items-center justify-center gap-1.5 disabled:opacity-50"
            >
              <LogOut size={13} />
              {leaving ? "Enregistrement…" : "Marquer comme parti(e) du club"}
            </button>
          </div>
        )}

        {saveError && (
          <div className="mt-3 text-[12px] text-vermillion-500 bg-vermillion-50 border border-vermillion-200 rounded-lg px-3 py-2 leading-snug">
            {saveError}
          </div>
        )}

        <div className="flex gap-2 justify-end mt-4">
          <button
            type="button"
            onClick={onClose}
            className="text-[12.5px] font-semibold text-ink-soft px-3 py-2"
          >
            Annuler
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={busy || !dirty}
            className="text-[12.5px] font-semibold text-paper bg-pine rounded-lg px-4 py-2 flex items-center gap-1.5 shadow-card disabled:opacity-50"
          >
            <Check size={14} />
            {busy ? "Enregistrement…" : "Enregistrer"}
          </button>
        </div>
      </div>
    </div>
  );
}

function StatTile({ label, value, hint, tone = "ink" }) {
  return (
    <div className={`rounded-[16px] p-4 border ${
      tone === "pine"
        ? "bg-hero-pine text-cream border-pine/0 shadow-heroDark"
        : "bg-paper-card text-ink border-[rgba(34,30,24,0.07)] shadow-card"
    }`}>
      <div className={`text-[10.5px] font-bold tracking-section uppercase ${
        tone === "pine" ? "text-gold-400" : "text-ink-soft"
      }`}>
        {label}
      </div>
      <div className="font-serif text-[28px] font-semibold leading-none mt-1.5 tabular-nums">
        {value}
      </div>
      {hint && (
        <div className={`text-[11px] mt-1 leading-snug ${tone === "pine" ? "text-cream/70" : "text-ink-muted"}`}>
          {hint}
        </div>
      )}
    </div>
  );
}

function PendingTile({ label, reason }) {
  return (
    <div className="rounded-[16px] p-4 border border-dashed border-[rgba(34,30,24,0.18)] bg-paper-card/40">
      <div className="text-[10.5px] font-bold tracking-section uppercase text-ink-muted">
        {label}
      </div>
      <div className="font-serif text-[28px] font-semibold leading-none mt-1.5 text-ink-muted">—</div>
      <div className="text-[10.5px] mt-1 leading-snug italic text-ink-muted">
        {reason}
      </div>
    </div>
  );
}

// Inline SVG sparkline — no chart library. Pass series = [{ when, count }]
// already ordered chronologically and the chart auto-scales both axes.
function Sparkline({ series, height = 70, color = "#c9a24d", unit = "inscrit" }) {
  const [sel, setSel] = useState(null);
  if (!series || series.length < 2) {
    return (
      <div
        className="text-[11px] italic text-ink-muted text-center py-6"
        style={{ height }}
      >
        Données insuffisantes — courbe disponible après plusieurs inscriptions.
      </div>
    );
  }
  const xs = series.map((p) => p.when);
  const ys = series.map((p) => p.count);
  const xMin = Math.min(...xs);
  const xMax = Math.max(...xs);
  const xRange = xMax - xMin || 1;
  const yMax = Math.max(...ys);
  const yRange = yMax || 1;
  const w = 300;
  const h = height;
  const pad = 6;
  const pts = series.map((p, i) => {
    const x = pad + ((p.when - xMin) / xRange) * (w - pad * 2);
    const y = h - pad - (p.count / yRange) * (h - pad * 2);
    return { ...p, i, x, y, leftPct: (x / w) * 100, topPct: (y / h) * 100 };
  });
  const path = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const areaPath = `${path} L${(w - pad).toFixed(1)},${h - pad} L${pad},${h - pad} Z`;
  const selected = sel != null ? pts[sel] : null;
  const fmt = (ms) => new Date(ms).toLocaleDateString("fr-FR", { day: "2-digit", month: "short", year: "2-digit" });
  return (
    <div>
      {/* Libellé du point sélectionné */}
      <div className="h-[18px] mb-1 text-[11px] leading-none">
        {selected ? (
          <span>
            <span className="text-ink-soft">{fmt(selected.when)}</span>
            <span className="text-gold font-semibold"> · {selected.count} {unit}{selected.count > 1 ? "s" : ""}</span>
          </span>
        ) : (
          <span className="text-ink-muted italic">Touche un point pour la date et le total.</span>
        )}
      </div>
      <div className="relative w-full" style={{ height }}>
        <svg viewBox={`0 0 ${w} ${h}`} className="w-full" preserveAspectRatio="none" style={{ height }}>
          <path d={areaPath} fill={color} fillOpacity="0.08" />
          <path d={path} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        </svg>
        {/* Points tappables (HTML, superposés) */}
        {pts.map((p) => {
          const isSel = sel === p.i;
          return (
            <button
              key={p.i}
              type="button"
              onClick={() => setSel(isSel ? null : p.i)}
              className="absolute -translate-x-1/2 -translate-y-1/2 flex items-center justify-center"
              style={{ left: `${p.leftPct}%`, top: `${p.topPct}%`, width: 28, height: 28 }}
              aria-label={`${fmt(p.when)} : ${p.count}`}
            >
              <span
                className={`block rounded-full ${isSel ? "bg-gold-300 ring-2 ring-gold/60" : "bg-pine"}`}
                style={{ width: isSel ? 10 : 6, height: isSel ? 10 : 6 }}
              />
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Top5Block({ label, rows }) {
  const empty = rows.length === 0;
  return (
    <div
      className={`mx-5 mt-3 bg-paper-card rounded-[16px] p-4 ${
        empty
          ? "border border-dashed border-[rgba(34,30,24,0.18)]"
          : "border border-[rgba(34,30,24,0.07)] shadow-card"
      }`}
    >
      <div className="flex items-center gap-2">
        <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase">
          Top 5 — {label}
        </div>
        <div className="flex-1 h-px hairline" />
      </div>
      {empty ? (
        <div className="text-[12px] text-ink-muted italic mt-2 leading-snug">
          Aucune donnée pour cette catégorie — alimentée par les pointages du prof.
        </div>
      ) : (
        <div className="mt-3 flex flex-col gap-2">
          {rows.map(({ member: m, presents, absents }, i) => {
            const total = presents + absents;
            const rate = total > 0 ? Math.round((presents / total) * 100) : 0;
            return (
              <div key={m.id} className="flex items-center gap-3">
                <div className="font-serif text-[13px] font-semibold text-gold tabular-nums w-4 shrink-0">
                  {i + 1}
                </div>
                <div
                  className="w-[22px] h-[10px] rounded shrink-0 ring-1 ring-[rgba(241,232,210,0.45)]"
                  style={{ backgroundColor: BELT_COLOR[m.grade] || "#FFFFFF" }}
                />
                <div className="flex-1 min-w-0">
                  <div className="font-serif text-[13.5px] font-semibold text-ink leading-tight truncate">
                    {m.firstName} {m.lastName}
                  </div>
                  <div className="text-[10.5px] text-ink-muted leading-tight">
                    {presents} présence{presents > 1 ? "s" : ""}
                    {total > 0 ? ` · ${rate}%` : ""}
                  </div>
                </div>
                <div className="font-serif text-[15px] font-semibold text-pine tabular-nums">
                  {presents}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function AbsentsBlock({ live, groups, profName }) {
  const fmtDuration = (o) => {
    if (!o.everSeen) return "jamais venu";
    if (o.days >= 60) return `depuis ${Math.round(o.days / 30)} mois`;
    if (o.days >= 30) return "depuis 1 mois";
    return `depuis ${o.days} j`;
  };
  // Message de relance pré-rempli (chaleureux, lisible par l'élève ou le parent).
  const signature = profName ? `${profName}, Kanjo Aïkido Isulanu` : "Kanjo Aïkido Isulanu";
  const relanceMsg = (o) => {
    const hi = o.firstName ? `Bonjour ${o.firstName},` : "Bonjour,";
    return `${hi} on ne t'a pas vu(e) au dojo depuis un petit moment 🥋 Tout va bien ? On serait ravis de te retrouver bientôt sur le tatami ! — ${signature}`;
  };
  // Numéro au format international FR pour WhatsApp (06… → 336…).
  const waNumber = (contact) => {
    const d = (contact || "").replace(/\D/g, "");
    if (!d) return "";
    if (d.startsWith("0")) return "33" + d.slice(1);
    if (d.startsWith("33")) return d;
    return d;
  };
  return (
    <div
      className={`mx-5 mt-3 bg-paper-card rounded-[16px] p-4 ${
        live
          ? "border border-[rgba(34,30,24,0.07)] shadow-card"
          : "border border-dashed border-[rgba(34,30,24,0.18)]"
      }`}
    >
      <div className="flex items-center gap-2 mb-3">
        <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase">
          Élèves absents (15 j et +)
        </div>
        <div className="flex-1 h-px hairline" />
      </div>
      {!live ? (
        <div className="text-[11px] text-ink-muted italic leading-snug">
          Disponible une fois le pointage en place.
        </div>
      ) : (
        groups.map(({ label, rows }) => (
          <div key={label} className="mb-3 last:mb-0">
            <div className="text-[10.5px] font-bold tracking-section text-ink-muted uppercase mb-1.5 px-1">
              {label}
            </div>
            {rows.length === 0 ? (
              <div className="text-[11.5px] text-ink-muted italic px-1 py-1">
                Personne — tout le monde est venu récemment. 🎉
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                {rows.map((o) => {
                  const msg = encodeURIComponent(relanceMsg(o));
                  const wa = waNumber(o.contact);
                  const digits = (o.contact || "").replace(/\D/g, "");
                  return (
                    <div
                      key={o.id}
                      className="rounded-[10px] border border-[rgba(34,30,24,0.07)] bg-paper px-3 py-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="text-[13px] font-semibold text-ink truncate">{o.name}</div>
                        <div
                          className={`text-[11px] font-bold tabular-nums shrink-0 ${
                            !o.everSeen || o.days >= 30 ? "text-vermillion-500" : "text-ink-muted"
                          }`}
                        >
                          {fmtDuration(o)}
                        </div>
                      </div>
                      {/* Relance en 1 tap */}
                      <div className="flex items-center gap-1.5 mt-1.5">
                        <a
                          href={wa ? `https://wa.me/${wa}?text=${msg}` : `https://wa.me/?text=${msg}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-[11px] font-semibold text-pine border border-pine/40 rounded-full px-2.5 py-1 flex items-center gap-1"
                        >
                          WhatsApp
                        </a>
                        {digits && (
                          <a
                            href={`sms:${digits}?&body=${msg}`}
                            className="text-[11px] font-semibold text-ink-soft border border-[rgba(34,30,24,0.15)] rounded-full px-2.5 py-1"
                          >
                            SMS
                          </a>
                        )}
                        {!o.contact && (
                          <span className="text-[10px] text-ink-muted italic">
                            Ajoute un n° dans sa fiche pour pré-remplir le destinataire
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ))
      )}
    </div>
  );
}

function GradeBreakdown({ label, total, counts }) {
  // Only render grades that are actually worn in this category.
  const rows = [...GRADES]
    .reverse()
    .filter((g) => (counts[g.id] || 0) > 0);
  const max = Math.max(1, ...Object.values(counts));
  return (
    <div className="bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[16px] p-3 shadow-card">
      <div className="flex items-center gap-2 mb-1.5 px-1">
        <div className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">
          {label}
        </div>
        <div className="flex-1 h-px hairline" />
        <div className="font-serif text-[15px] font-semibold text-ink tabular-nums">
          {total}
        </div>
      </div>
      {rows.length === 0 ? (
        <div className="text-[11.5px] text-ink-muted italic px-1 py-1.5 leading-snug">
          {total === 0
            ? "Aucun adhérent dans cette catégorie."
            : "Aucun grade renseigné pour l'instant."}
        </div>
      ) : (
        rows.map((g) => {
          const n = counts[g.id];
          const pct = (n / max) * 100;
          return (
            <div key={g.id} className="flex items-center gap-3 py-1.5 px-1">
              <div
                className="w-[26px] h-[10px] rounded shrink-0 ring-1 ring-[rgba(241,232,210,0.45)]"
                style={{ backgroundColor: BELT_COLOR[g.id] }}
              />
              <div className="text-[12.5px] text-ink w-[90px] shrink-0">{g.label}</div>
              <div className="flex-1 h-2 rounded-full bg-[rgba(34,30,24,0.05)] overflow-hidden">
                <div
                  className="h-full bg-pine rounded-full transition-all"
                  style={{ width: `${pct}%` }}
                />
              </div>
              <div className="font-serif text-[14px] font-semibold text-ink tabular-nums w-5 text-right">
                {n}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}

// Calcule les agrégats du « bilan du club » (aucune donnée nominative) à
// partir des fiches, des pointages et du calendrier scolaire. Même logique de
// saison / exclusion vacances que le Dashboard prof. Sert au bouton
// « Rafraîchir le bilan » qui publie ce snapshot pour la page /bilan.
function buildBilanSnapshot(allMembers, sessions, officialHolidays) {
  const members = (allMembers || []).filter((m) => !isProfMember(m) && !m.leftAt);
  const now = Date.now();
  const season = currentSeasonRange(new Date(now));
  const seasonSY = new Date(season.start).getFullYear();
  const isBigBreak = (label) => {
    const l = (label || "").toLowerCase();
    return l.includes("noël") || l.includes("noel") || l.includes("été") || l.includes("ete");
  };
  const childBreaks = childBreakRanges(officialHolidays, seasonSY);
  const adultBreaks = childBreaks.filter((r) => isBigBreak(r.label));
  const breaksFor = (gid) => (isChildGroupId(gid) ? childBreaks : adultBreaks);

  const dated = (sessions || [])
    .map((s) => ({ ...s, _ms: timestampMillis(s.date), _group: courseGroup(s.courseTitle) }))
    .filter((s) => s._ms > 0 && s._ms >= season.start && s._ms <= season.end)
    .filter((s) => !(s._group && inAnyRange(s._ms, breaksFor(s._group))));

  const iso = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };

  // Répartition par groupe
  const parGroupe = {};
  for (const g of GROUPS) parGroupe[g.id] = 0;
  for (const m of members) {
    const g = memberGroup(m);
    if (g && parGroupe[g] != null) parGroupe[g]++;
  }

  // Grades (par libellé)
  const grades = {};
  for (const m of members) {
    const g = GRADES.find((x) => x.id === m.grade);
    const label = g ? g.label : "—";
    grades[label] = (grades[label] || 0) + 1;
  }

  // Âges
  const ageList = members
    .map((m) => ageInYears(m.birthYM))
    .filter((a) => a != null)
    .sort((a, b) => a - b);
  const ages = ageList.length
    ? {
        min: ageList[0],
        max: ageList[ageList.length - 1],
        moy: Math.round((ageList.reduce((s, a) => s + a, 0) / ageList.length) * 10) / 10,
        list: ageList,
      }
    : { min: 0, max: 0, moy: 0, list: [] };

  // Présences globales + période réelle
  let presentsTot = 0, totalTot = 0, minMs = 0, maxMs = 0;
  for (const s of dated) {
    const p = (s.presentIds || []).length;
    const a = (s.absentIds || []).length;
    presentsTot += p;
    totalTot += p + a;
    if (s._ms) {
      if (!minMs || s._ms < minMs) minMs = s._ms;
      if (s._ms > maxMs) maxMs = s._ms;
    }
  }
  const tauxSaison = totalTot > 0 ? Math.round((presentsTot / totalTot) * 100) : 0;

  // Par cours
  const byCourse = new Map();
  for (const s of dated) {
    const t = s.courseTitle || "—";
    if (!byCourse.has(t)) byCourse.set(t, { seances: 0, present: 0, total: 0 });
    const c = byCourse.get(t);
    const p = (s.presentIds || []).length;
    const a = (s.absentIds || []).length;
    c.seances++; c.present += p; c.total += p + a;
  }
  const parCours = Array.from(byCourse.entries())
    .map(([cours, c]) => ({
      cours,
      seances: c.seances,
      moy: c.seances ? Math.round((c.present / c.seances) * 10) / 10 : 0,
      taux: c.total ? Math.round((c.present / c.total) * 100) : 0,
    }))
    .sort((a, b) => b.seances - a.seances);

  // Par semaine
  const byWeek = new Map();
  for (const s of dated) {
    const w = startOfWeekMs(s._ms);
    if (!byWeek.has(w)) byWeek.set(w, { present: 0, total: 0 });
    const x = byWeek.get(w);
    const p = (s.presentIds || []).length;
    const a = (s.absentIds || []).length;
    x.present += p; x.total += p + a;
  }
  const semaines = Array.from(byWeek.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([w, x]) => ({ w, present: x.present, total: x.total, rate: x.total ? Math.round((x.present / x.total) * 100) : 0 }));

  // Inscriptions par mois
  const inscriptions = {};
  for (const m of members) {
    const ms = timestampMillis(m.createdAt);
    if (!ms) continue;
    const d = new Date(ms);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    inscriptions[key] = (inscriptions[key] || 0) + 1;
  }

  return {
    generatedAt: iso(now),
    effectif: members.length,
    parGroupe,
    grades,
    ages,
    seances: dated.length,
    periode: { debut: minMs ? iso(minMs) : iso(season.start), fin: maxMs ? iso(maxMs) : iso(now) },
    tauxSaison,
    presencesTotales: presentsTot,
    parCours,
    semaines,
    inscriptions,
  };
}

function ProfDashboard({ members: allAdherents, sessions = [], stages = [], profName, officialHolidays = [], onManageHolidays, onNotify, onOpenPointage, onOpenStage }) {
  // Les adhérents partis sont exclus des statistiques (effectif, présence,
  // classements). Leur historique reste dans le Google Sheet.
  const members = allAdherents.filter((m) => !m.leftAt);
  const memberById = new Map(members.map((m) => [m.id, m]));
  const groupOfId = (id) => {
    const m = memberById.get(id);
    return m ? memberGroup(m) : null;
  };

  const now = Date.now();
  const ONE_DAY = 86400000;
  // Bornes de semaines CALENDAIRES (lundi) pour les KPIs "cette semaine" vs
  // "semaine précédente" — cohérent avec l'histogramme par semaine. On passe
  // par startOfWeekMs (pas une soustraction de 7×24 h) pour rester juste à
  // travers les changements d'heure (une semaine qui enjambe le passage
  // été→hiver fait 7×24 h + 1 h).
  const thisWeekStart = startOfWeekMs(now);
  const lastWeekStart = startOfWeekMs(thisWeekStart - 3 * ONE_DAY);
  // Saison FFAB en cours (1er sept → 31 août) : tous les KPIs de présence y
  // sont scopés et repartent à zéro au 1er septembre.
  const season = currentSeasonRange(new Date(now));
  const seasonSY = new Date(season.start).getFullYear();
  // Vacances scolaires exclues de l'assiduité, DIFFÉRENTES selon le groupe :
  // - Enfants (Aiki Baby / Jeunes) : TOUTES les vacances (le club ferme ces
  //   cours à chaque période scolaire).
  // - Séniors / adultes : SEULEMENT Noël et été (le club ferme complètement),
  //   mais ils ont cours pendant Toussaint / Hiver / Printemps / Ascension.
  const isBigBreak = (label) => {
    const l = (label || "").toLowerCase();
    return l.includes("noël") || l.includes("noel") || l.includes("été") || l.includes("ete");
  };
  const childBreaks = childBreakRanges(officialHolidays, seasonSY);
  const adultBreaks = childBreaks.filter((r) => isBigBreak(r.label));
  const breaksFor = (gid) => (isChildGroupId(gid) ? childBreaks : adultBreaks);
  // Une session tombant dans une période exclue pour SON groupe est retirée
  // des stats (garde-fou : il ne devrait pas y avoir de cours ces jours-là).
  const isExcludedSession = (s) => s._group && inAnyRange(s._ms, breaksFor(s._group));

  // ---- Prêts à passer un grade ----
  const ready = members
    .map((m) => {
      const idx = GRADES.findIndex((g) => g.id === m.grade);
      if (idx < 0 || idx >= GRADES.length - 1) return null;
      const next = GRADES[idx + 1];
      const target = MIN_MONTHS_TO_REACH[next.id] || 0;
      const elapsed = monthsSince(m.gradeObtainedAt);
      if (target === 0 || elapsed < target) return null;
      return { member: m, next, target, elapsed };
    })
    .filter(Boolean)
    .sort((a, b) => b.elapsed - a.elapsed);

  const enrolmentSeries = (() => {
    const sorted = members
      .map((m) => timestampMillis(m.createdAt))
      .filter((t) => t > 0)
      .sort((a, b) => a - b);
    if (sorted.length === 0) return [];
    const series = sorted.map((when, i) => ({ when, count: i + 1 }));
    if (Date.now() - series[series.length - 1].when > 86400000) {
      series.push({ when: Date.now(), count: sorted.length });
    }
    return series;
  })();

  const recent = members
    .slice()
    .sort((a, b) => timestampMillis(b.createdAt) - timestampMillis(a.createdAt))
    .slice(0, 3);

  // ---- Utilisation de l'app par les adhérents ----
  // « A l'app » = a identifié son compte sur un appareil (deviceClaimedAt /
  // activeDeviceId) ou a déjà ouvert l'app identifié (lastSeenAt).
  // « Actif » = a ouvert l'app récemment (lastSeenAt dans la fenêtre).
  const appUsage = (() => {
    const DAY = ONE_DAY;
    let installed = 0, active7 = 0, active30 = 0, lastSeenMax = 0;
    const users = [];
    for (const m of members) {
      const seen = timestampMillis(m.lastSeenAt);
      const claimed = timestampMillis(m.deviceClaimedAt);
      const hasApp = Boolean(m.activeDeviceId) || seen > 0 || claimed > 0;
      if (hasApp) {
        installed++;
        users.push({ id: m.id, name: `${m.firstName} ${m.lastName}`.trim(), seen, claimed });
      }
      if (seen > 0) {
        if (now - seen <= 7 * DAY) active7++;
        if (now - seen <= 30 * DAY) active30++;
        if (seen > lastSeenMax) lastSeenMax = seen;
      }
    }
    // Les plus récemment actifs en tête ; ceux jamais ouverts (identifiés
    // seulement) en fin de liste.
    users.sort((a, b) => (b.seen || b.claimed || 0) - (a.seen || a.claimed || 0));
    return { installed, active7, active30, total: members.length, lastSeenMax, users };
  })();

  // Libellé de dernière activité d'un adhérent dans la liste "ont l'app".
  const seenLabel = (u) => {
    if (!u.seen) return u.claimed ? "identifié" : "—";
    const diff = now - u.seen;
    if (diff < 3600000) return "à l'instant";
    if (diff < ONE_DAY) return `il y a ${Math.max(1, Math.round(diff / 3600000))} h`;
    const d = Math.round(diff / ONE_DAY);
    if (d <= 1) return "hier";
    if (d < 30) return `il y a ${d} j`;
    return `il y a ${Math.round(d / 30)} mois`;
  };

  // ---- Sessions datées de la saison (+ groupe ciblé déduit du titre) ----
  const datedSessions = sessions
    .map((s) => ({ ...s, _ms: timestampMillis(s.date), _group: courseGroup(s.courseTitle) }))
    .filter((s) => s._ms > 0 && s._ms >= season.start && s._ms <= season.end)
    .filter((s) => !isExcludedSession(s));

  // Présence agrégée sur une liste de sessions : présents uniques + taux.
  function presenceOver(list) {
    const present = new Set();
    let p = 0, t = 0;
    for (const s of list) {
      for (const id of s.presentIds || []) { present.add(id); p++; t++; }
      for (const _ of s.absentIds || []) t++;
    }
    return { unique: present.size, sessions: list.length, rate: t > 0 ? Math.round((p / t) * 100) : null };
  }
  const weekNow = presenceOver(datedSessions.filter((s) => s._ms >= thisWeekStart));
  const weekPrev = presenceOver(datedSessions.filter((s) => s._ms >= lastWeekStart && s._ms < thisWeekStart));
  const seasonAll = presenceOver(datedSessions);

  // Flèche de tendance (comparaison semaine courante vs précédente).
  const trendCount = (cur, prev) => {
    if (cur > prev) return { txt: `▲ +${cur - prev}`, cls: "text-pine" };
    if (cur < prev) return { txt: `▼ ${cur - prev}`, cls: "text-vermillion-500" };
    return { txt: "→ stable", cls: "text-ink-muted" };
  };
  const trendRate = (cur, prev) => {
    if (cur == null || prev == null) return null;
    if (cur > prev) return { txt: `▲ +${cur - prev} pts`, cls: "text-pine" };
    if (cur < prev) return { txt: `▼ ${cur - prev} pts`, cls: "text-vermillion-500" };
    return { txt: "→ stable", cls: "text-ink-muted" };
  };
  const presTrend = trendCount(weekNow.unique, weekPrev.unique);
  const rateTrend = trendRate(weekNow.rate, weekPrev.rate);

  // ---- Stats par membre (présences / absences / dernière présence) ----
  const memberStats = new Map();
  for (const m of members) memberStats.set(m.id, { member: m, presents: 0, absents: 0, lastSeen: 0 });
  for (const s of datedSessions) {
    for (const id of s.presentIds || []) {
      const st = memberStats.get(id);
      if (st) { st.presents++; if (s._ms > st.lastSeen) st.lastSeen = s._ms; }
    }
    for (const id of s.absentIds || []) {
      const st = memberStats.get(id);
      if (st) st.absents++;
    }
  }

  // ---- Agrégats par groupe (présence semaine, taux saison, effectif) ----
  const groupAgg = GROUPS.map((g) => {
    const gm = members.filter((m) => memberGroup(m) === g.id);
    let p = 0, t = 0;
    const weekPresent = new Set();
    let sessCount = 0;
    for (const s of datedSessions) {
      let touches = false;
      for (const id of s.presentIds || []) {
        if (groupOfId(id) === g.id) { p++; t++; touches = true; if (s._ms >= thisWeekStart) weekPresent.add(id); }
      }
      for (const id of s.absentIds || []) {
        if (groupOfId(id) === g.id) { t++; touches = true; }
      }
      if (touches) sessCount++;
    }
    return {
      g,
      memberCount: gm.length,
      rate: t > 0 ? Math.round((p / t) * 100) : null,
      sessCount,
      weekPresent: weekPresent.size,
    };
  });
  // Groupes à afficher : ceux qui ont des membres OU des pointages.
  const shownGroups = groupAgg.filter((d) => d.memberCount > 0 || d.sessCount > 0);

  // Top 5 assiduité + absents nominatifs, par groupe.
  const top5For = (gid) =>
    Array.from(memberStats.values())
      .filter((st) => st.presents > 0 && memberGroup(st.member) === gid)
      .sort((a, b) => b.presents - a.presents || (b.lastSeen - a.lastSeen))
      .slice(0, 5);
  const ABSENCE_MIN_DAYS = 15;
  const absentFor = (gid) => {
    const gBreaks = breaksFor(gid); // enfants : toutes vacances · adultes : Noël + été
    const out = [];
    for (const st of memberStats.values()) {
      if (memberGroup(st.member) !== gid) continue;
      const createdMs = timestampMillis(st.member.createdAt);
      const ref = st.lastSeen || createdMs;
      // Jours d'absence effectifs, en excluant les vacances propres au groupe
      // (pas d'alerte pendant/juste après une période où il n'y a pas cours).
      const days = daysExcludingBreaks(ref, now, gBreaks);
      const sinceCreated = daysExcludingBreaks(createdMs, now, gBreaks);
      if (sinceCreated < ABSENCE_MIN_DAYS) continue; // inscrit trop récemment
      if (days < ABSENCE_MIN_DAYS) continue;         // vu assez récemment
      const name = `${st.member.firstName || ""} ${st.member.lastName || ""}`.trim();
      out.push({ id: st.member.id, name: name || `Licence ${st.member.id}`, firstName: st.member.firstName || "", contact: localContacts.get(st.member.id), days, everSeen: st.lastSeen > 0 });
    }
    return out.sort((a, b) => b.days - a.days);
  };

  // Répartition de grade + âge moyen, par groupe.
  const gradeCountsFor = (gid) => {
    const c = Object.fromEntries(GRADES.map((g) => [g.id, 0]));
    for (const m of members) if (memberGroup(m) === gid && c[m.grade] != null) c[m.grade]++;
    return c;
  };
  const avgAgeFor = (gid) => {
    const ages = members.filter((m) => memberGroup(m) === gid).map((m) => ageInYears(m.birthYM)).filter((a) => a != null);
    return ages.length ? Math.round((ages.reduce((s, a) => s + a, 0) / ages.length) * 10) / 10 : null;
  };
  const unclassified = members.filter((m) => memberGroup(m) == null);

  // Présence par semaine (8 dernières) — somme des présents par semaine
  // CALENDAIRE (lundi → dimanche), pour que chaque cours tombe dans la
  // vraie semaine où il a eu lieu.
  // Semaines calendaires (8 dernières). On recule via startOfWeekMs (et non
  // en soustrayant 7×24 h) pour rester juste à travers un changement d'heure.
  const weekStarts = (() => {
    const NB_WEEKS = 8;
    const arr = [thisWeekStart];
    let cur = thisWeekStart;
    for (let i = 1; i < NB_WEEKS; i++) {
      cur = startOfWeekMs(cur - 3 * ONE_DAY);
      arr.unshift(cur);
    }
    return arr;
  })();
  // Présences (volume) + taux par semaine, calculés en un passage.
  const { weeklySeries, weeklyRateSeries } = (() => {
    if (datedSessions.length === 0) return { weeklySeries: [], weeklyRateSeries: [] };
    const agg = new Map(weekStarts.map((w) => [w, { present: 0, total: 0 }]));
    for (const s of datedSessions) {
      const ws = startOfWeekMs(s._ms);
      const a = agg.get(ws);
      if (!a) continue;
      a.present += (s.presentIds || []).length;
      a.total += (s.presentIds || []).length + (s.absentIds || []).length;
    }
    const vol = weekStarts.map((when) => ({ when, count: agg.get(when).present }));
    const rate = weekStarts.map((when) => {
      const a = agg.get(when);
      return { when, present: a.present, total: a.total, count: a.total > 0 ? Math.round((a.present / a.total) * 100) : null };
    });
    return { weeklySeries: vol, weeklyRateSeries: rate };
  })();
  const weeklyMax = Math.max(1, ...weeklySeries.map((w) => w.count));

  const live = datedSessions.length > 0;
  // Semaine sélectionnée dans le graphe interactif (timestamp du lundi) —
  // null = rien de sélectionné.
  const [selectedWeek, setSelectedWeek] = useState(null);
  const selectedWeekSessions = selectedWeek
    ? datedSessions.filter((s) => startOfWeekMs(s._ms) === selectedWeek).sort((a, b) => a._ms - b._ms)
    : [];
  // Semaine sélectionnée dans le graphe "taux de présence".
  const [selectedRateWeek, setSelectedRateWeek] = useState(null);
  // Déplie la liste nominative des adhérents qui ont l'app.
  const [showAppUsers, setShowAppUsers] = useState(false);
  // Feedback "lien copié" pour le bilan.
  const [bilanCopied, setBilanCopied] = useState(false);
  // Rafraîchissement du bilan public : recalcule les agrégats (sans noms) et
  // les publie dans publicStats/bilan, que la page /bilan lit en direct.
  const [bilanState, setBilanState] = useState("idle"); // idle | busy | done | error
  async function refreshBilan() {
    setBilanState("busy");
    try {
      const data = buildBilanSnapshot(allAdherents, sessions, officialHolidays);
      await publishBilan(data);
      setBilanState("done");
      setTimeout(() => setBilanState("idle"), 3000);
    } catch (err) {
      console.error("publishBilan failed:", err);
      setBilanState("error");
      setTimeout(() => setBilanState("idle"), 4000);
    }
  }
  async function copyBilan() {
    try {
      await navigator.clipboard.writeText(BILAN_URL);
      setBilanCopied(true);
      setTimeout(() => setBilanCopied(false), 2000);
    } catch { /* clipboard refusé — l'utilisateur peut utiliser le bouton SMS */ }
  }
  const selectedRate = selectedRateWeek
    ? weeklyRateSeries.find((w) => w.when === selectedRateWeek)
    : null;
  // Géométrie de la courbe de taux (SVG 300×96). Points espacés régulièrement,
  // y = taux 0-100 %. Les semaines sans pointage (count null) sont des trous.
  const RATE_W = 300, RATE_H = 96, R_PADX = 12, R_PADTOP = 16, R_PADBOT = 16;
  const ratePts = weeklyRateSeries.map((w, i, arr) => {
    const x = R_PADX + (arr.length > 1 ? i / (arr.length - 1) : 0.5) * (RATE_W - 2 * R_PADX);
    const y = w.count == null ? null : R_PADTOP + (1 - w.count / 100) * (RATE_H - R_PADTOP - R_PADBOT);
    return { ...w, i, x, y, leftPct: (x / RATE_W) * 100, topPct: y == null ? null : (y / RATE_H) * 100 };
  });
  const ratePath = (() => {
    let d = "", pen = false;
    for (const p of ratePts) {
      if (p.y == null) { pen = false; continue; }
      d += `${pen ? "L" : "M"}${p.x.toFixed(1)},${p.y.toFixed(1)} `;
      pen = true;
    }
    return d.trim();
  })();
  const rateY50 = R_PADTOP + 0.5 * (RATE_H - R_PADTOP - R_PADBOT);
  const firstNames = (ids) =>
    (ids || [])
      .map((id) => memberById.get(id))
      .filter(Boolean)
      .map((m) => m.firstName || `#${m.id}`);

  return (
    <>
      {/* ───────── Pointage CTA ───────── */}
      <div className="px-5 mt-5">
        <button
          type="button"
          onClick={onOpenPointage}
          className="w-full bg-hero-pine text-cream rounded-[18px] px-5 py-4 flex items-center gap-4 shadow-heroDark active:scale-[0.99] transition-transform"
        >
          <div className="w-11 h-11 rounded-full bg-gold/20 ring-1 ring-gold/40 flex items-center justify-center shrink-0">
            <ClipboardList size={20} className="text-gold-400" />
          </div>
          <div className="flex-1 text-left min-w-0">
            <div className="text-[10.5px] font-bold tracking-seal text-gold-400 uppercase">
              Pointage
            </div>
            <div className="font-serif text-[18px] font-semibold leading-tight mt-0.5">
              Faire le pointage
            </div>
            <div className="text-[11.5px] text-cream/70 leading-snug mt-0.5">
              Enregistrer les présents du cours en cours.
            </div>
          </div>
          <div className="text-[18px] text-gold-400 shrink-0">›</div>
        </button>
        {datedSessions.length > 0 && (
          <div className="text-[11px] text-ink-muted mt-2 px-1">
            {datedSessions.length} pointage{datedSessions.length > 1 ? "s" : ""} cette saison · partagé entre tous les profs.
          </div>
        )}

        {/* Lien vers le bilan partageable (page aux couleurs du club, sans
            noms) — à ressortir pour la mairie / la FFAB / une subvention.
            Pas de target="_blank" : /bilan est sur le même domaine, donc il
            s'ouvre dans l'app (sur iPhone installé, un nouvel onglet ne
            s'ouvrirait pas). La page bilan a un bouton "Retour". */}
        <a
          href={BILAN_URL}
          className="mt-3 w-full bg-paper-card border border-gold/30 rounded-[16px] px-4 py-3 flex items-center gap-3 shadow-card active:scale-[0.99] transition-transform"
        >
          <div className="w-9 h-9 rounded-full bg-gold/15 border border-gold/30 flex items-center justify-center shrink-0 font-serif text-[15px] text-gold">
            報
          </div>
          <div className="flex-1 min-w-0 text-left">
            <div className="font-serif text-[15px] font-semibold text-ink leading-tight">
              Bilan du club
            </div>
            <div className="text-[11.5px] text-ink-muted leading-snug mt-0.5">
              Page partageable (mairie, FFAB, subvention) — sans noms.
            </div>
          </div>
          <div className="text-[16px] text-gold shrink-0">›</div>
        </a>
        {/* Partage direct du lien public (SMS / copier) — sans passer par Claude. */}
        <div className="flex gap-2 mt-2">
          <a
            href={`sms:&body=${encodeURIComponent("Bilan du club Kanjo Aïkido Isulanu : " + BILAN_URL)}`}
            className="flex-1 text-center text-[12px] font-semibold text-pine border border-pine/40 rounded-full px-3 py-2"
          >
            Envoyer par SMS
          </a>
          <button
            type="button"
            onClick={copyBilan}
            className="flex-1 text-[12px] font-semibold text-ink-soft border border-[rgba(201,162,77,0.25)] rounded-full px-3 py-2"
          >
            {bilanCopied ? "Lien copié ✓" : "Copier le lien"}
          </button>
        </div>
        {/* Rafraîchir le bilan public avec les chiffres du jour. */}
        <button
          type="button"
          onClick={refreshBilan}
          disabled={bilanState === "busy"}
          className={`mt-2 w-full text-[12px] font-semibold rounded-full px-3 py-2 flex items-center justify-center gap-1.5 border transition-colors disabled:opacity-60 ${
            bilanState === "done"
              ? "text-pine border-pine/40 bg-pine/5"
              : bilanState === "error"
              ? "text-vermillion-500 border-vermillion-300 bg-vermillion-50"
              : "text-gold border-gold/40 bg-gold/5"
          }`}
        >
          <RefreshCw size={13} className={bilanState === "busy" ? "animate-spin" : ""} />
          {bilanState === "busy"
            ? "Mise à jour…"
            : bilanState === "done"
            ? "Bilan à jour ✓"
            : bilanState === "error"
            ? "Échec — ferme et rouvre l'app"
            : "Rafraîchir le bilan"}
        </button>
        <div className="text-[10.5px] text-ink-muted mt-1.5 px-1 leading-snug">
          Met à jour la page bilan avec les chiffres du jour (effectif, présences, groupes…).
        </div>
      </div>

      {/* Prévenir un groupe par SMS (depuis le téléphone du prof, gratuit). */}
      <div className="px-5 mt-3">
        <button
          type="button"
          onClick={onNotify}
          className="w-full bg-paper-card border border-gold/30 rounded-[16px] px-4 py-3 flex items-center gap-3 shadow-card active:scale-[0.99] transition-transform"
        >
          <div className="w-9 h-9 rounded-full bg-gold/15 border border-gold/30 flex items-center justify-center shrink-0">
            <Megaphone size={16} className="text-gold" />
          </div>
          <div className="flex-1 min-w-0 text-left">
            <div className="font-serif text-[15px] font-semibold text-ink leading-tight">Prévenir un groupe</div>
            <div className="text-[11.5px] text-ink-muted leading-snug">
              WhatsApp ou SMS — changement de planning, stage, info.
            </div>
          </div>
          <div className="text-[16px] text-gold shrink-0">›</div>
        </button>
      </div>

      <div className="px-5 mt-7">
        <div className="flex items-baseline justify-between mb-3">
          <div className="text-[10.5px] font-bold tracking-seal text-gold uppercase">
            En un coup d'œil
          </div>
          <div className="text-[10px] font-medium text-ink-soft">
            Saison {season.label}
          </div>
        </div>
        <div className="grid grid-cols-3 gap-2.5">
          <StatTile
            label="Effectif"
            value={members.length}
            hint={members.length > 1 ? "adhérents actifs" : "adhérent actif"}
            tone="pine"
          />
          {live ? (
            <StatTile
              label="Présents / sem."
              value={weekNow.unique}
              hint={presTrend.txt}
            />
          ) : (
            <PendingTile label="Présents / sem." reason="Dès le 1er pointage." />
          )}
          {seasonAll.rate != null ? (
            <StatTile
              label="Taux présence"
              value={`${seasonAll.rate}%`}
              hint={rateTrend ? rateTrend.txt : "sur la saison"}
            />
          ) : (
            <PendingTile label="Taux présence" reason="Dès le 1er pointage." />
          )}
        </div>
        {live && (
          <div className="text-[10.5px] text-ink-muted mt-1.5 px-1">
            Tendance vs semaine précédente · {weekNow.sessions} cours pointé{weekNow.sessions > 1 ? "s" : ""} cette semaine.
          </div>
        )}
      </div>

      {/* ───────── Présence par groupe ───────── */}
      {shownGroups.length > 0 && (
        <div className="px-5 mt-7">
          <div className="text-[10.5px] font-bold tracking-seal text-gold uppercase mb-3">
            Par groupe
          </div>
          <div className="flex flex-col gap-2.5">
            {shownGroups.map((d) => (
              <div
                key={d.g.id}
                className="bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[16px] px-4 py-3 shadow-card flex items-center gap-3"
              >
                <div className="w-9 h-9 rounded-full bg-gold/15 border border-gold/30 flex items-center justify-center shrink-0 font-serif text-[15px] text-gold">
                  {d.g.kanji}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="font-serif text-[15px] font-semibold text-ink leading-tight">
                    {d.g.label}
                  </div>
                  <div className="text-[11px] text-ink-muted">
                    {d.memberCount} adhérent{d.memberCount > 1 ? "s" : ""} · {d.g.range}
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <div className="font-serif text-[18px] font-semibold text-ink tabular-nums leading-none">
                    {d.rate != null ? `${d.rate}%` : "—"}
                  </div>
                  <div className="text-[10px] text-ink-muted mt-0.5">
                    {d.sessCount > 0 ? `${d.weekPresent} cette sem.` : "pas encore pointé"}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ───────── Assiduité ───────── */}
      <div className="px-5 mt-8">
        <div className="text-[10.5px] font-bold tracking-seal text-gold uppercase">
          Assiduité
        </div>
        <div className="font-serif text-[22px] font-semibold leading-none mt-2 text-ink">
          Qui est sur le tatami ?
        </div>
      </div>

      {shownGroups
        .filter((d) => top5For(d.g.id).length > 0)
        .map((d) => <Top5Block key={d.g.id} label={d.g.label} rows={top5For(d.g.id)} />)}

      <AbsentsBlock
        live={live}
        profName={profName}
        groups={shownGroups.map((d) => ({ label: d.g.label, rows: absentFor(d.g.id) }))}
      />

      {/* Vacances scolaires — exclues de l'assiduité des enfants. */}
      <div className="px-5 mt-3">
        <button
          type="button"
          onClick={onManageHolidays}
          className="w-full bg-paper-card border border-[rgba(201,162,77,0.2)] rounded-[14px] px-4 py-2.5 flex items-center gap-2.5 text-left active:scale-[0.99] transition-transform"
        >
          <span className="text-[14px]">🏖️</span>
          <div className="flex-1 min-w-0">
            <div className="text-[12.5px] font-semibold text-ink leading-tight">Vacances scolaires</div>
            <div className="text-[10.5px] text-ink-muted leading-snug">
              Calendrier officiel (Corse) · toujours à jour
            </div>
          </div>
          <div className="text-[15px] text-gold shrink-0">›</div>
        </button>
      </div>

      {/* ───────── Évolution ───────── */}
      <div className="px-5 mt-9">
        <div className="text-[10.5px] font-bold tracking-seal text-gold uppercase">
          Évolution
        </div>
        <div className="font-serif text-[22px] font-semibold leading-none mt-2 text-ink">
          Tendances du club
        </div>
      </div>

      {/* Présence par semaine */}
      <div
        className={`mx-5 mt-4 bg-paper-card rounded-[16px] p-4 ${
          weeklySeries.length > 0
            ? "border border-[rgba(34,30,24,0.07)] shadow-card"
            : "border border-dashed border-[rgba(34,30,24,0.18)]"
        }`}
      >
        <div className="flex items-center gap-2 mb-1">
          <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase">
            Présence par semaine
          </div>
          <div className="flex-1 h-px hairline" />
          {weeklySeries.length > 0 && (
            <div className="font-serif text-[14px] font-semibold text-ink tabular-nums">
              {weeklySeries.reduce((a, w) => a + w.count, 0)}
            </div>
          )}
        </div>
        {weeklySeries.length === 0 ? (
          <div className="text-[11px] text-ink-muted italic leading-snug mt-1">
            Histogramme hebdomadaire — disponible une fois les premiers appels enregistrés.
          </div>
        ) : (
          <>
            <div className="text-[11px] text-ink-muted leading-snug mb-3">
              Présences par semaine (lundi → dimanche). <strong className="text-ink-soft">Touche une barre</strong> pour voir le détail.
            </div>
            <div className="flex items-stretch gap-1.5 h-[88px]">
              {weeklySeries.map((w, i) => {
                const pct = (w.count / weeklyMax) * 100;
                const dte = new Date(w.when);
                const label = `${dte.getDate()}/${dte.getMonth() + 1}`;
                const isCurrent = i === weeklySeries.length - 1;
                const isSel = selectedWeek === w.when;
                return (
                  <button
                    type="button"
                    key={w.when}
                    onClick={() => setSelectedWeek(isSel ? null : w.when)}
                    className="flex-1 h-full flex flex-col items-center gap-1 min-w-0 cursor-pointer"
                  >
                    <div className={`text-[9px] font-semibold tabular-nums leading-none h-[10px] ${isSel ? "text-gold" : "text-ink-soft"}`}>
                      {w.count > 0 ? w.count : ""}
                    </div>
                    <div className="flex-1 w-full flex items-end">
                      <div
                        className={`w-full rounded-t transition-colors ${
                          w.count > 0 ? (isSel ? "bg-gold-300" : "bg-pine") : "bg-[rgba(34,30,24,0.08)]"
                        } ${isSel ? "ring-2 ring-gold/60" : ""}`}
                        style={{ height: `${Math.max(pct, w.count > 0 ? 6 : 2)}%` }}
                      />
                    </div>
                    <div className={`text-[9px] tabular-nums leading-none ${isSel ? "text-gold font-semibold" : isCurrent ? "text-gold font-semibold" : "text-ink-muted"}`}>
                      {isCurrent ? "cette sem." : label}
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Détail de la semaine sélectionnée */}
            {selectedWeek && (
              <div className="mt-3 pt-3 border-t border-[rgba(34,30,24,0.07)] animate-fade-in">
                <div className="flex items-center justify-between gap-2 mb-2">
                  <div className="text-[11px] font-bold tracking-section text-gold uppercase">
                    Semaine du {new Date(selectedWeek).toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit" })} au {new Date(selectedWeek + 6 * 86400000).toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit" })}
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelectedWeek(null)}
                    className="text-ink-muted text-[16px] leading-none px-1"
                    aria-label="Fermer"
                  >
                    ×
                  </button>
                </div>
                {selectedWeekSessions.length === 0 ? (
                  <div className="text-[12px] text-ink-muted italic py-1">
                    Aucun cours pointé cette semaine-là.
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    {selectedWeekSessions.map((s) => {
                      const d = new Date(s._ms);
                      const jour = d.toLocaleDateString("fr-FR", { weekday: "short", day: "2-digit", month: "2-digit" });
                      const presents = firstNames(s.presentIds);
                      const nbA = (s.absentIds || []).length;
                      return (
                        <div key={s.id} className="rounded-[10px] border border-[rgba(34,30,24,0.07)] bg-paper px-3 py-2">
                          <div className="flex items-center justify-between gap-2">
                            <div className="text-[12.5px] font-semibold text-ink leading-tight">
                              {s.courseTitle}
                            </div>
                            <div className="text-[11px] tabular-nums shrink-0">
                              <span className="text-pine font-semibold">{presents.length}</span>
                              <span className="text-ink-muted"> prés.</span>
                              {nbA > 0 && <span className="text-vermillion-500 font-semibold"> · {nbA} abs.</span>}
                            </div>
                          </div>
                          <div className="text-[10.5px] text-ink-muted mt-0.5 capitalize">{jour}</div>
                          {presents.length > 0 && (
                            <div className="text-[11px] text-ink-soft mt-1 leading-snug">
                              {presents.join(", ")}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* Taux de présence par semaine (interactif) */}
      <div
        className={`mx-5 mt-3 bg-paper-card rounded-[16px] p-4 ${
          live
            ? "border border-[rgba(34,30,24,0.07)] shadow-card"
            : "border border-dashed border-[rgba(34,30,24,0.18)]"
        }`}
      >
        <div className="flex items-center gap-2 mb-1">
          <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase">
            Taux de présence par semaine
          </div>
          <div className="flex-1 h-px hairline" />
          {seasonAll.rate != null && (
            <div className="font-serif text-[14px] font-semibold text-ink tabular-nums">
              {seasonAll.rate}%
            </div>
          )}
        </div>
        {!live ? (
          <div className="text-[11px] text-ink-muted italic leading-snug mt-1">
            Disponible une fois les premiers appels enregistrés.
          </div>
        ) : (
          <>
            <div className="text-[11px] text-ink-muted leading-snug mb-3">
              Part des élèves présents parmi ceux attendus, chaque semaine. <strong className="text-ink-soft">Touche un point</strong> pour le détail.
            </div>
            <div className="relative w-full" style={{ height: RATE_H }}>
              <svg viewBox={`0 0 ${RATE_W} ${RATE_H}`} className="w-full" preserveAspectRatio="none" style={{ height: RATE_H }}>
                {/* Repère 50 % */}
                <line x1={R_PADX} y1={rateY50} x2={RATE_W - R_PADX} y2={rateY50} stroke="#8a7d5c" strokeOpacity="0.35" strokeDasharray="3 4" strokeWidth="1" />
                {ratePath && (
                  <path d={ratePath} fill="none" stroke="#c9a24d" strokeWidth="2.2" strokeLinejoin="round" strokeLinecap="round" />
                )}
              </svg>
              {/* Points tappables (HTML superposé) */}
              {ratePts.map((p) => {
                if (p.y == null) return null;
                const isSel = selectedRateWeek === p.when;
                const low = p.count < 50;
                return (
                  <button
                    key={p.when}
                    type="button"
                    onClick={() => setSelectedRateWeek(isSel ? null : p.when)}
                    className="absolute -translate-x-1/2 -translate-y-1/2 flex items-center justify-center"
                    style={{ left: `${p.leftPct}%`, top: `${p.topPct}%`, width: 30, height: 30 }}
                    aria-label={`${new Date(p.when).getDate()}/${new Date(p.when).getMonth() + 1} : ${p.count}%`}
                  >
                    <span
                      className={`block rounded-full ${isSel ? "bg-gold-300 ring-2 ring-gold/60" : low ? "bg-vermillion-500" : "bg-pine"}`}
                      style={{ width: isSel ? 11 : 7, height: isSel ? 11 : 7 }}
                    />
                  </button>
                );
              })}
            </div>
            {/* Axe des semaines */}
            <div className="flex mt-1">
              {ratePts.map((p, i) => {
                const isCurrent = i === ratePts.length - 1;
                const isSel = selectedRateWeek === p.when;
                return (
                  <div key={p.when} className={`flex-1 text-center text-[9px] tabular-nums leading-none ${isSel || isCurrent ? "text-gold font-semibold" : "text-ink-muted"}`}>
                    {isCurrent ? "cette sem." : `${new Date(p.when).getDate()}/${new Date(p.when).getMonth() + 1}`}
                  </div>
                );
              })}
            </div>
            {selectedRate && (
              <div className="mt-3 pt-3 border-t border-[rgba(34,30,24,0.07)] animate-fade-in flex items-center justify-between gap-2">
                <div className="text-[12px] text-ink leading-snug">
                  <span className="text-gold font-bold tracking-section uppercase text-[11px]">
                    Semaine du {new Date(selectedRateWeek).toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit" })}
                  </span>
                  <div className="mt-0.5">
                    {selectedRate.total > 0 ? (
                      <>
                        <strong className={selectedRate.count >= 50 ? "text-pine" : "text-vermillion-500"}>{selectedRate.count}%</strong>
                        <span className="text-ink-soft"> — {selectedRate.present} présent{selectedRate.present > 1 ? "s" : ""} sur {selectedRate.total} attendu{selectedRate.total > 1 ? "s" : ""}</span>
                      </>
                    ) : (
                      <span className="text-ink-muted italic">Aucun cours pointé cette semaine-là.</span>
                    )}
                  </div>
                </div>
                <button type="button" onClick={() => setSelectedRateWeek(null)} className="text-ink-muted text-[16px] leading-none px-1 shrink-0" aria-label="Fermer">×</button>
              </div>
            )}
          </>
        )}
      </div>

      {/* Répartition par grade — par groupe */}
      <div className="px-5 mt-3">
        <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase mb-3">
          Répartition par grade
        </div>
        {shownGroups.filter((d) => d.memberCount > 0).map((d, i) => (
          <div key={d.g.id} className={i > 0 ? "mt-3" : ""}>
            <GradeBreakdown label={d.g.label} total={d.memberCount} counts={gradeCountsFor(d.g.id)} />
          </div>
        ))}
        {unclassified.length > 0 && (
          <div className="text-[11px] text-ink-muted italic leading-snug mt-2 px-1">
            {unclassified.length} fiche{unclassified.length > 1 ? "s" : ""} non classée{unclassified.length > 1 ? "s" : ""} — mois de naissance à renseigner (ou groupe à affecter) dans l'onglet Membres.
          </div>
        )}
      </div>

      {/* Âge moyen par groupe */}
      <div className="mx-5 mt-3 grid grid-cols-3 gap-2.5">
        {GROUPS.map((g) => {
          const a = avgAgeFor(g.id);
          const n = members.filter((m) => memberGroup(m) === g.id).length;
          return a != null ? (
            <StatTile key={g.id} label={`Âge · ${g.label}`} value={a} hint={`${n} membre${n > 1 ? "s" : ""}`} />
          ) : (
            <PendingTile key={g.id} label={`Âge · ${g.label}`} reason="Naissance à renseigner." />
          );
        })}
      </div>

      {/* Prêts à passer un grade */}
      {ready.length > 0 && (
        <div className="px-5 mt-7">
          <div className="flex items-center justify-between mb-3">
            <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase">
              Prêts à passer un grade
            </div>
            <div className="text-[10.5px] font-bold tracking-section text-gold uppercase">
              {ready.length}
            </div>
          </div>
          <div className="flex flex-col gap-2">
            {ready.map(({ member: m, next, elapsed, target }) => (
              <div
                key={m.id}
                className="bg-paper-card border border-gold/40 rounded-[14px] px-4 py-3 flex items-center gap-3 shadow-card"
              >
                <div
                  className="w-[24px] h-[10px] rounded shrink-0 ring-1 ring-[rgba(241,232,210,0.45)]"
                  style={{ backgroundColor: BELT_COLOR[m.grade] }}
                />
                <div className="flex-1 min-w-0">
                  <div className="font-serif text-[14.5px] font-semibold text-ink">
                    {m.firstName} {m.lastName}
                  </div>
                  <div className="text-[11px] text-ink-muted">
                    Vers {next.label} · {elapsed.toFixed(1)} / {target} mois
                  </div>
                </div>
                <TrendingUp size={15} className="text-gold shrink-0" />
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Récemment inscrits */}
      {recent.length > 0 && (
        <div className="px-5 mt-7">
          <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase mb-3">
            Récemment inscrits
          </div>
          <div className="flex flex-col gap-2">
            {recent.map((m) => {
              const g = GRADES.find((x) => x.id === m.grade);
              return (
                <div
                  key={m.id}
                  className="bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[14px] px-4 py-2.5 flex items-center gap-3"
                >
                  <div className="w-[26px] h-[26px] rounded-full bg-pine text-paper text-[10px] font-extrabold flex items-center justify-center shrink-0">
                    {profInitials(`${m.firstName} ${m.lastName}`)}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="font-serif text-[14px] font-semibold text-ink">
                      {m.firstName} {m.lastName}
                    </div>
                    <div className="text-[11px] text-ink-muted">
                      Licence {m.id} · {g?.label || "—"}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Utilisation de l'app par les adhérents */}
      <div className="mx-5 mt-7 bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[16px] p-4 shadow-card">
        <div className="flex items-center gap-2 mb-3">
          <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase">
            Utilisation de l'app
          </div>
          <div className="flex-1 h-px hairline" />
        </div>
        <div className="grid grid-cols-3 gap-2 text-center">
          <button
            type="button"
            onClick={() => appUsage.installed > 0 && setShowAppUsers((v) => !v)}
            className={`rounded-[12px] bg-pine/5 border py-2.5 transition-colors ${
              showAppUsers ? "border-pine/45" : "border-pine/15"
            } ${appUsage.installed > 0 ? "active:bg-pine/10" : "cursor-default"}`}
          >
            <div className="font-serif text-[22px] font-semibold text-pine tabular-nums leading-none">
              {appUsage.installed}
              <span className="text-[13px] text-ink-muted">/{appUsage.total}</span>
            </div>
            <div className="text-[10px] text-ink-soft mt-1 leading-tight flex items-center justify-center gap-0.5">
              ont l'app
              {appUsage.installed > 0 && (
                <ChevronDown
                  size={11}
                  className={`transition-transform ${showAppUsers ? "rotate-180" : ""}`}
                />
              )}
            </div>
          </button>
          <div className="rounded-[12px] bg-gold/10 border border-gold/25 py-2.5">
            <div className="font-serif text-[22px] font-semibold text-gold tabular-nums leading-none">
              {appUsage.active7}
            </div>
            <div className="text-[10px] text-ink-soft mt-1 leading-tight">actifs 7 j</div>
          </div>
          <div className="rounded-[12px] bg-paper border border-[rgba(34,30,24,0.08)] py-2.5">
            <div className="font-serif text-[22px] font-semibold text-ink tabular-nums leading-none">
              {appUsage.active30}
            </div>
            <div className="text-[10px] text-ink-soft mt-1 leading-tight">actifs 30 j</div>
          </div>
        </div>

        {/* Liste nominative des adhérents qui ont l'app (dépliable). */}
        {showAppUsers && (
          <div className="mt-3 space-y-1.5 animate-slide-up">
            {appUsage.users.length === 0 ? (
              <div className="text-[12px] text-ink-muted italic text-center py-2">
                Personne pour l'instant.
              </div>
            ) : (
              appUsage.users.map((u) => (
                <div
                  key={u.id}
                  className="flex items-center gap-2.5 bg-paper rounded-[12px] px-3 py-2 border border-[rgba(34,30,24,0.06)]"
                >
                  <div className="w-7 h-7 rounded-full bg-pine text-paper text-[10px] font-extrabold flex items-center justify-center shrink-0">
                    {makeInitials(u.name)}
                  </div>
                  <div className="flex-1 min-w-0 text-[13px] text-ink font-medium truncate">
                    {u.name || `Licence ${u.id}`}
                  </div>
                  <div className="text-[11px] text-ink-muted shrink-0">{seenLabel(u)}</div>
                </div>
              ))
            )}
          </div>
        )}

        <div className="text-[10.5px] text-ink-muted leading-snug mt-2.5">
          « Ont l'app » = adhérents identifiés sur leur téléphone (appuie pour
          voir qui). « Actifs » = ont ouvert l'app récemment. Cette mesure se
          construit au fil du temps.
        </div>
      </div>

      {/* Effectif depuis le lancement — relégué en bas (peu parlant à faible effectif) */}
      <div className="mx-5 mt-7 bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[16px] p-4 shadow-card">
        <div className="flex items-center gap-2 mb-1">
          <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase">
            Effectif depuis le lancement
          </div>
          <div className="flex-1 h-px hairline" />
          <div className="font-serif text-[20px] font-semibold text-ink tabular-nums">
            {members.length}
          </div>
        </div>
        <div className="text-[11px] text-ink-muted leading-snug mb-2">
          Historique cumulé des inscriptions dans l'app.
        </div>
        <Sparkline series={enrolmentSeries} />
      </div>
    </>
  );
}

function CelebrationModal({ event, memberName, onClose }) {
  // Auto-dismiss after 7 s pour que ça ne reste pas si l'adhérent est
  // distrait — mais on garde un bouton "Continuer" pour fermer plus tôt.
  useEffect(() => {
    const t = setTimeout(onClose, 7000);
    return () => clearTimeout(t);
  }, [event, onClose]);

  const isBadge = event.kind === "badge";
  const title = isBadge ? "Nouveau badge" : "Nouveau grade";
  const label = isBadge ? event.badge.label : event.grade.label;
  const kanji = isBadge ? event.badge.kanji : (BELT_JP[event.grade.id]?.[0] || "段");
  const subline = isBadge
    ? "Belle progression — continue !"
    : `${event.grade.belt} · ${BELT_JP[event.grade.id]}`;

  // Portal vers <body> : sinon un ancêtre avec transform (animations
  // slide-in-right des tabs, slide-up des cartes…) devient le containing
  // block du `position: fixed` et la modale finit à mi-hauteur du tab,
  // hors viewport quand on a scrollé.
  return createPortal(
    <div
      className="fixed inset-0 z-[60] bg-night/65 backdrop-blur-sm flex items-center justify-center p-5 animate-fade-in"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative bg-paper-card w-full max-w-xs rounded-[24px] shadow-device border border-gold/40 p-6 text-center animate-pop overflow-hidden"
      >
        {/* Glow gold derrière le kanji */}
        <div
          aria-hidden
          className="pointer-events-none absolute -top-12 left-1/2 -translate-x-1/2 w-48 h-48 rounded-full bg-gold/20 blur-3xl"
        />
        {/* Sceau japonais en watermark */}
        <div
          aria-hidden
          className="pointer-events-none absolute -right-4 -bottom-4 text-[120px] text-gold/10 font-serif leading-none select-none"
        >
          祝
        </div>

        <div className="relative">
          <div className="text-[10.5px] font-bold tracking-seal text-gold uppercase">
            {title}
          </div>
          <div className="font-serif text-[13px] text-ink-soft mt-1.5">
            Félicitations {memberName} !
          </div>

          {/* Médaillon kanji — pulse léger pour attirer l'œil */}
          <div className="mx-auto mt-5 w-24 h-24 rounded-full bg-gradient-to-b from-gold-400 to-gold flex items-center justify-center shadow-[0_8px_24px_rgba(169,129,70,0.4)] animate-pulse-slow">
            <div className="w-[88px] h-[88px] rounded-full bg-paper-card border-2 border-gold/40 flex items-center justify-center">
              {isBadge ? (
                <div className="font-serif text-[36px] text-gold leading-none">
                  {kanji}
                </div>
              ) : (
                <div
                  className="w-[60px] h-[24px] rounded ring-1 ring-[rgba(241,232,210,0.45)]"
                  style={{ backgroundColor: BELT_COLOR[event.grade.id] }}
                />
              )}
            </div>
          </div>

          <div className="font-serif text-[24px] font-semibold text-ink mt-5 leading-tight">
            {label}
          </div>
          <div className="text-[12px] text-ink-soft mt-1.5 leading-snug">
            {subline}
          </div>

          <button
            type="button"
            onClick={onClose}
            className="mt-6 w-full text-[12.5px] font-semibold text-paper bg-pine rounded-full px-4 py-2.5 shadow-card"
          >
            Continuer
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function MemberDashboard({ member, courses, announcements, attendanceSessions = [], stages = [], location, profMode, onCreateProfile, onEditMyGrade, onLogout, onGoToGrade }) {
  // Re-tick toutes les 30 s pour que la barre de progression du cours en
  // cours et le countdown "Encore X min" restent à jour sans rafraîchir.
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 30000);
    return () => clearInterval(id);
  }, []);

  // File de célébration — déclarée tout en haut pour respecter l'ordre des
  // hooks même quand `member` est null (état de chargement). L'effet diff
  // les badges débloqués + le grade actuel contre ce qui a été montré la
  // dernière fois pour ce numéro de licence.
  const [celebrationQueue, setCelebrationQueue] = useState([]);
  const [badgesOpen, setBadgesOpen] = useState(false);
  useEffect(() => {
    if (!member?.id) return;
    // Calcul autonome — réutilise la spec partagée pour rester aligné
    // avec l'écran Badges, et débloque les 25 ids.
    const sessions = attendanceSessions || [];
    let presentTotal = 0;
    let streak = 0;
    const tracked = [];
    for (const s of sessions) {
      const t = timestampMillis(s.date);
      if (!t) continue;
      const isP = (s.presentIds || []).includes(member.id);
      const isA = (s.absentIds || []).includes(member.id);
      if (!isP && !isA) continue;
      if (isP) presentTotal++;
      tracked.push({ t, isP });
    }
    tracked.sort((a, b) => a.t - b.t);
    for (let i = tracked.length - 1; i >= 0; i--) {
      if (tracked[i].isP) streak++; else break;
    }
    const years = yearsSince(member.createdAt);
    const gradeIdx = GRADES.findIndex((g) => g.id === member.grade);
    const hakamaIdx = GRADES.findIndex((g) => g.id === "3kyu");
    const sAtt = {
      dojo: (stages || []).some((s) => s.type === "dojo" && (s.attendeeIds || []).includes(member.id)),
      national: (stages || []).some((s) => s.type === "national" && (s.attendeeIds || []).includes(member.id)),
      international: (stages || []).some((s) => s.type === "international" && (s.attendeeIds || []).includes(member.id)),
    };
    const allBadges = computeMemberBadges({
      member,
      presentTotal, streak, yearsOfPractice: years,
      gradeIdx, hakamaIdx,
      stageAttendance: sAtt,
      manualBadges: Array.isArray(member.manualBadges) ? member.manualBadges : [],
      forceBadges: forceBadgesFor(member),
    });
    const earnedNow = allBadges.filter((b) => b.earned).map((b) => b.id);
    const labelById = Object.fromEntries(
      BADGES.map((b) => [b.id, { label: b.full, kanji: b.kanji }]),
    );

    // v3 = bump après les retours utilisateur : la v2 seedait
    // silencieusement le premier passage, ce qui privait les adhérents
    // ouverts post-migration de leurs pop-ups (Claire De Raedt en
    // particulier). v3 célèbre l'état initial — cappé à 5 pop-ups pour
    // les utilisateurs qui en ont beaucoup, le reste est visible dans
    // l'écran Badges.
    const badgesKey = `costa-verde:seen-badges:v3:${member.id}`;
    const gradeKey = `costa-verde:seen-grade:${member.id}`;
    // Nettoyage best-effort des anciennes clés.
    try { localStorage.removeItem(`costa-verde:seen-badges:${member.id}`); } catch {}
    try { localStorage.removeItem(`costa-verde:seen-badges:v2:${member.id}`); } catch {}

    // Profs : on stocke l'état sans le célébrer — leurs badges sont
    // attribués en bloc via forceBadges, ça n'a pas de sens d'enchaîner
    // des pop-ups de félicitations.
    if (isProfMember(member)) {
      try { localStorage.setItem(badgesKey, JSON.stringify(earnedNow)); } catch {}
      try { localStorage.setItem(gradeKey, member.grade || ""); } catch {}
      return;
    }

    let storedBadges;
    try { storedBadges = JSON.parse(localStorage.getItem(badgesKey) || "null"); }
    catch { storedBadges = null; }
    if (storedBadges == null) {
      // Première ouverture avec la logique v3 — on célèbre les badges
      // déjà acquis, cappé à 5 pour rester sympa. Tout est ensuite
      // marqué comme "vu" pour ne pas re-jouer au prochain refresh.
      const toCelebrate = earnedNow.slice(0, 5);
      if (toCelebrate.length > 0) {
        const events = toCelebrate
          .map((id) => labelById[id] ? { kind: "badge", badge: { id, ...labelById[id] } } : null)
          .filter(Boolean);
        if (events.length > 0) setCelebrationQueue((q) => [...q, ...events]);
      }
      try { localStorage.setItem(badgesKey, JSON.stringify(earnedNow)); } catch {}
    } else {
      const fresh = earnedNow.filter((id) => !storedBadges.includes(id));
      if (fresh.length > 0) {
        const events = fresh
          .map((id) => labelById[id] ? { kind: "badge", badge: { id, ...labelById[id] } } : null)
          .filter(Boolean);
        if (events.length > 0) setCelebrationQueue((q) => [...q, ...events]);
        try { localStorage.setItem(badgesKey, JSON.stringify(earnedNow)); } catch {}
      }
    }

    const seenGrade = localStorage.getItem(gradeKey);
    if (seenGrade == null) {
      try { localStorage.setItem(gradeKey, member.grade || ""); } catch {}
    } else if (seenGrade !== member.grade) {
      const oldIdx = GRADES.findIndex((g) => g.id === seenGrade);
      const newIdx = GRADES.findIndex((g) => g.id === member.grade);
      if (oldIdx >= 0 && newIdx > oldIdx) {
        const newGrade = GRADES.find((g) => g.id === member.grade);
        if (newGrade) setCelebrationQueue((q) => [...q, { kind: "grade", grade: newGrade }]);
      }
      try { localStorage.setItem(gradeKey, member.grade || ""); } catch {}
    }
  }, [member?.id, member?.grade, member?.createdAt, attendanceSessions, stages, (member?.manualBadges || []).join(",")]);

  function dismissCelebration() {
    setCelebrationQueue((q) => q.slice(1));
  }
  const celebration = celebrationQueue[0] || null;

  if (!member) {
    return (
      <div className="px-5 mt-5">
        <button
          onClick={onCreateProfile}
          className="w-full flex items-center gap-3 text-left bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[18px] px-4 py-3.5 shadow-card transition-colors hover:border-pine/30"
        >
          <div className="w-10 h-10 rounded-full bg-pine flex items-center justify-center shrink-0">
            <UserPlus size={17} className="text-paper" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="font-serif text-[15px] font-semibold text-ink">
              M'identifier
            </div>
            <div className="text-[12px] text-ink-soft leading-snug mt-0.5">
              Pour voir ta progression et tes prochains cours dans ton dashboard.
            </div>
          </div>
          <ChevronDown size={14} className="text-ink-muted -rotate-90" />
        </button>

        <div className="mt-6 p-5 rounded-[20px] bg-hero-pine text-cream relative overflow-hidden shadow-heroDark">
          <div aria-hidden className="kanji-watermark absolute -right-3 -top-3 text-[100px] text-gold-400/15">
            道
          </div>
          <div className="relative">
            <div className="text-[10.5px] font-bold tracking-section text-gold-400 uppercase">
              Kanjo Aïkido Isulanu
            </div>
            <div className="font-serif text-[20px] font-semibold mt-1">
              Un dojo ouvert à tous, sans esprit de compétition.
            </div>
            <div className="text-[12.5px] text-cream/80 mt-2 leading-snug">
              Affilié FFAB · reconnu par l'Aïkikaï de Tokyo. Un dojo corse,
              à Vescovato.
            </div>
          </div>
        </div>
      </div>
    );
  }

  const grade = GRADES.find((g) => g.id === member.grade) || GRADES[0];
  const idx = GRADES.findIndex((g) => g.id === grade.id);
  const next = idx >= 0 && idx < GRADES.length - 1 ? GRADES[idx + 1] : null;
  const target = next ? MIN_MONTHS_TO_REACH[next.id] || 0 : 0;
  const elapsed = member.gradeObtainedAt ? monthsSince(member.gradeObtainedAt) : 0;
  const pct = target > 0 ? Math.min(100, Math.round((elapsed / target) * 100)) : 0;
  const monthsLeft = Math.max(0, target - elapsed);
  const obtained = formatObtained(member.gradeObtainedAt);

  // Next class — from this member's preferred location chip. Le cours en
  // cours reste affiché jusqu'à sa fin (avec barre de progression) avant
  // de basculer sur la prochaine occurrence.
  const now = new Date();
  const nextClass = courses
    .filter((c) => c.location === location && c.status !== "annule" && c.status !== "a-venir")
    .map((c) => ({ course: c, ...classOccurrence(c, now) }))
    .filter((x) => x.when)
    .sort((a, b) => {
      if (a.inProgress !== b.inProgress) return a.inProgress ? -1 : 1;
      return a.when - b.when;
    })[0];
  const nowMs = now.getTime();
  const inProgressPct = nextClass?.inProgress
    ? Math.min(100, Math.max(0,
        ((nowMs - nextClass.when.getTime()) / (nextClass.end.getTime() - nextClass.when.getTime())) * 100,
      ))
    : 0;
  const remainingMin = nextClass?.inProgress
    ? Math.max(0, Math.round((nextClass.end.getTime() - nowMs) / 60000))
    : 0;

  // Latest announcement (the first pinned, then most recent)
  const latest = announcements[0];

  // ---- Attendance dérivé pour cet adhérent ----
  // Sessions où le prof l'a pointé (présent OU absent), ordre chrono.
  const mySessions = (attendanceSessions || [])
    .map((s) => ({
      ...s,
      _ms: timestampMillis(s.date),
      isPresent: (s.presentIds || []).includes(member.id),
      isAbsent: (s.absentIds || []).includes(member.id),
    }))
    .filter((s) => (s.isPresent || s.isAbsent) && s._ms > 0)
    .sort((a, b) => a._ms - b._ms);

  const presentTotal = mySessions.filter((s) => s.isPresent).length;
  const season = currentSeasonRange(now);
  const sessionsThisSeason = mySessions.filter((s) => s._ms >= season.start && s._ms <= season.end);
  const presentsThisSeason = sessionsThisSeason.filter((s) => s.isPresent).length;

  // Streak : consécutifs présents depuis la session la plus récente.
  let streak = 0;
  for (let i = mySessions.length - 1; i >= 0; i--) {
    if (mySessions[i].isPresent) streak++;
    else break;
  }

  // Dernière session pointée — si elle est absente, on encourage à revenir.
  const lastTracked = mySessions[mySessions.length - 1];
  const justMissed = lastTracked && lastTracked.isAbsent;

  // ---- Stages dérivés (info club-wide, pas de pointage individuel) ----
  // L'app annonce les stages du dojo et au-delà — chaque adhérent voit la
  // même liste, on n'enregistre pas qui y va.
  const allStages = (stages || [])
    .map((s) => {
      const sMs = timestampMillis(s.date);
      const eMs = timestampMillis(s.endDate) || sMs;
      return { ...s, _ms: sMs, _end: eMs };
    })
    .sort((a, b) => b._ms - a._ms);
  const stagesThisSeason = allStages.filter((s) => s._ms >= season.start && s._ms <= season.end);
  const stagesDojo = allStages.filter((s) => s.type === "dojo");
  const firstStageNatl = allStages.find((s) => s.type === "national" || s.type === "international");
  // Stages à venir : auto-masqués le lendemain de la fin (ou le lendemain
  // de la date unique pour les stages d'un seul jour).
  const upcomingStages = allStages
    .filter((s) => Date.now() < s._end + 86400000)
    .sort((a, b) => a._ms - b._ms)
    .slice(0, 3);

  // ---- Badges (computés on the fly, pas de stockage) ----
  const yearsOfPractice = yearsSince(member.createdAt);
  // Hakama : tradition du club — donné à partir du 3e kyu.
  const hakamaIdx = GRADES.findIndex((g) => g.id === "3kyu");
  // Badges complets — 25 au total. Dérivés à la volée par la spec
  // partagée (src/badges/spec.js). `manualBadges` est la liste posée
  // par le prof, `attendeeIds` des stages alimente les 3 badges self.
  const stageAttendance = {
    dojo: allStages.some((s) => s.type === "dojo" && (s.attendeeIds || []).includes(member.id)),
    national: allStages.some((s) => s.type === "national" && (s.attendeeIds || []).includes(member.id)),
    international: allStages.some((s) => s.type === "international" && (s.attendeeIds || []).includes(member.id)),
  };
  const badges = computeMemberBadges({
    member,
    presentTotal,
    streak,
    yearsOfPractice,
    gradeIdx: idx,
    hakamaIdx,
    stageAttendance,
    manualBadges: Array.isArray(member.manualBadges) ? member.manualBadges : [],
    forceBadges: forceBadgesFor(member),
  });
  const earnedCount = badges.filter((b) => b.earned).length;

  // ---- Frise saison : grades obtenus + stages, agrégés par mois ----
  const seasonTimeline = (() => {
    const items = [];
    // Grade en cours s'il a été obtenu dans la saison.
    const gMs = timestampMillis(member.gradeObtainedAt);
    if (gMs >= season.start && gMs <= season.end) {
      items.push({ when: gMs, kind: "grade", label: grade.label, sub: "Grade obtenu" });
    }
    // Historique des grades précédents tombant dans la saison.
    for (const h of member.gradeHistory || []) {
      const ms = timestampMillis(h.obtainedAt);
      if (ms >= season.start && ms <= season.end) {
        const g = GRADES.find((x) => x.id === h.grade);
        items.push({ when: ms, kind: "grade", label: g?.label || h.grade, sub: "Grade obtenu" });
      }
    }
    // Stages de la saison.
    for (const s of stagesThisSeason) {
      items.push({
        when: s._ms,
        kind: "stage",
        label: s.title,
        sub: s.type === "dojo" ? "Stage au dojo" : s.type === "national" ? "Stage national" : "Stage international",
      });
    }
    return items.sort((a, b) => b.when - a.when);
  })();

  return (
    <>
      {/* Profile / grade hero — compact */}
      <div className="mx-5 mt-5 rounded-[20px] bg-hero-pine text-cream p-5 relative overflow-hidden shadow-heroDark">
        <div className="flex items-center gap-3">
          <div
            className="w-[12px] h-[46px] rounded-[5px] shadow-[0_0_0_1.5px_rgba(241,232,210,0.5)] shrink-0"
            style={{ backgroundColor: BELT_COLOR[grade.id] }}
          />
          <div className="flex-1 min-w-0">
            <div className="text-[10.5px] font-bold tracking-section text-gold-400 uppercase">
              Mon grade
            </div>
            <div className="font-serif text-[26px] font-semibold leading-tight mt-0.5">
              {grade.label}
            </div>
            <div className="text-[11.5px] text-cream/70 mt-0.5">
              {obtained ? `Obtenu en ${obtained}` : grade.belt}
            </div>
          </div>
          {profMode && (
            <button
              type="button"
              onClick={onEditMyGrade}
              className="shrink-0 w-8 h-8 rounded-full bg-cream/15 border border-cream/30 flex items-center justify-center hover:bg-cream/25"
              title="Modifier"
            >
              <Pencil size={13} className="text-cream" />
            </button>
          )}
        </div>
        {next && target > 0 && (
          <>
            <div className="flex items-center justify-between text-[11.5px] text-cream/80 mt-4">
              <span>Vers <strong className="text-cream">{next.label}</strong></span>
              <span className="tabular-nums">
                {monthsLeft > 0 ? `Encore ~${monthsLeft.toFixed(1)} mois` : "Durée minimale atteinte"}
              </span>
            </div>
            <div className="mt-2 h-2 rounded-full bg-cream/15 overflow-hidden">
              <div
                className="h-full rounded-full bg-gold-bar transition-all duration-500"
                style={{ width: `${pct}%` }}
              />
            </div>
          </>
        )}
      </div>

      {/* Programme du grade suivant — extrait condensé, lien vers la fiche
          complète sur l'onglet Grades. */}
      {next && (
        <div className="px-5 mt-5">
          <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase mb-3">
            Programme — vers {next.label}
          </div>
          <button
            type="button"
            onClick={() => onGoToGrade && onGoToGrade(next.id)}
            className="w-full bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[16px] px-4 py-4 shadow-card text-left transition-colors hover:border-pine/20"
          >
            <div className="flex items-center gap-3">
              <div
                className="w-[12px] h-[36px] rounded-[5px] shrink-0 ring-1 ring-[rgba(241,232,210,0.45)]"
                style={{ backgroundColor: BELT_COLOR[next.id] }}
              />
              <div className="flex-1 min-w-0">
                <div className="font-serif text-[15px] font-semibold text-ink leading-tight">
                  {next.label}
                </div>
                <div className="text-[11.5px] text-ink-muted mt-0.5">
                  {next.belt} · {BELT_JP[next.id]}
                </div>
              </div>
              <ChevronDown size={14} className="text-ink-muted -rotate-90 shrink-0" />
            </div>
            {next.attacks && next.attacks.length > 0 && (
              <div className="mt-3">
                <div className="text-[10px] font-bold tracking-section text-ink-soft uppercase mb-1.5">
                  Attaques
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {next.attacks.map((a) => (
                    <span
                      key={a}
                      className="text-[11px] font-medium text-ink-soft bg-paper border border-[rgba(34,30,24,0.07)] px-2 py-0.5 rounded-full"
                    >
                      {a}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {next.sections && next.sections.length > 0 && (
              <div className="mt-3 flex flex-col gap-1.5">
                {next.sections.map((s) => (
                  <div key={s.title} className="flex items-baseline gap-2">
                    <div className="text-[11px] font-bold tracking-section text-pine uppercase shrink-0">
                      {s.title.split(" ")[0]}
                    </div>
                    <div className="text-[11.5px] text-ink-soft leading-snug">
                      {s.rows.map((r) => r.techniques).join(" · ")}
                    </div>
                  </div>
                ))}
              </div>
            )}
            {next.basics && (
              <div className="mt-3 text-[12px] text-ink-soft leading-snug border-l-2 border-gold/40 pl-3 italic">
                {next.basics}
              </div>
            )}
            <div className="mt-3 text-[11px] text-gold font-semibold tracking-section uppercase">
              Voir tout le programme →
            </div>
          </button>
        </div>
      )}

      {/* Next class — bascule en "En cours" avec barre de progression
          quand le créneau commence, et ne disparaît qu'à la fin du cours. */}
      {nextClass && (
        <div className="px-5 mt-7">
          <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase mb-3">
            {nextClass.inProgress ? "Cours en cours" : "Mon prochain cours"}
          </div>
          <div
            className={`rounded-[16px] px-4 py-4 flex items-center gap-4 shadow-card ${
              nextClass.inProgress
                ? "bg-hero-pine text-cream border border-pine/0"
                : "bg-paper-card border border-[rgba(34,30,24,0.07)]"
            }`}
          >
            <div className="text-center shrink-0 w-[60px]">
              <div
                className={`text-[10px] tracking-mark uppercase font-bold ${
                  nextClass.inProgress ? "text-gold-400" : "text-gold"
                }`}
              >
                {nextClass.inProgress
                  ? "Live"
                  : relativeDayLabel(nextClass.when, now).slice(0, 8)}
              </div>
              <div
                className={`font-serif text-[22px] font-semibold leading-none mt-1 tabular-nums ${
                  nextClass.inProgress ? "text-cream" : "text-ink"
                }`}
              >
                {nextClass.course.start}
              </div>
              <div
                className={`text-[10.5px] tabular-nums ${
                  nextClass.inProgress ? "text-cream/70" : "text-ink-muted"
                }`}
              >
                {nextClass.course.end}
              </div>
            </div>
            <div className={`w-px self-stretch ${nextClass.inProgress ? "bg-cream/15" : "hairline"}`} />
            <div className="flex-1 min-w-0">
              <div
                className={`font-serif text-[15px] font-semibold leading-tight ${
                  nextClass.inProgress ? "text-cream" : "text-ink"
                }`}
              >
                {nextClass.course.title}
              </div>
              <div
                className={`text-[12px] mt-0.5 ${
                  nextClass.inProgress ? "text-cream/70" : "text-ink-soft"
                }`}
              >
                {nextClass.course.location}
              </div>
              <div
                className={`text-[12px] mt-0.5 ${
                  nextClass.inProgress ? "text-cream/70" : "text-ink-soft"
                }`}
              >
                {nextClass.course.prof === PROF_PLACEHOLDER
                  ? "Enseignant à confirmer"
                  : nextClass.course.prof}
              </div>
            </div>
          </div>
          {nextClass.inProgress && (
            <div className="mt-2.5 px-1">
              <div className="flex items-center justify-between text-[10.5px] text-ink-muted tabular-nums">
                <span className="text-pine font-semibold">{Math.round(inProgressPct)}%</span>
                <span>{remainingMin > 0 ? `Encore ${remainingMin} min` : "Termine maintenant"}</span>
              </div>
              <div className="mt-1 h-1.5 rounded-full bg-[rgba(34,30,24,0.08)] overflow-hidden">
                <div
                  className="h-full bg-pine rounded-full transition-all duration-1000"
                  style={{ width: `${inProgressPct}%` }}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Ma série — cours suivis d'affilée. Si le prof a marqué l'adhérent
          absent à la dernière session, message d'encouragement à revenir. */}
      {mySessions.length > 0 && (
        <div className="px-5 mt-7">
          <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase mb-3">
            Ma série
          </div>
          <div
            className={`rounded-[16px] px-4 py-4 flex items-center gap-4 shadow-card ${
              justMissed
                ? "bg-vermillion-500/15 border border-vermillion-500/50"
                : "bg-paper-card border border-[rgba(34,30,24,0.07)]"
            }`}
          >
            <div className="shrink-0 w-[58px] text-center">
              <div
                className={`font-serif text-[28px] font-semibold leading-none tabular-nums ${
                  justMissed ? "text-vermillion-500" : streak >= 10 ? "text-gold" : "text-pine"
                }`}
              >
                {streak}
              </div>
              <div className="text-[10px] tracking-mark text-ink-muted uppercase font-bold mt-1">
                d'affilée
              </div>
            </div>
            <div className="w-px self-stretch hairline" />
            <div className="flex-1 min-w-0">
              {justMissed ? (
                <>
                  <div className="font-serif text-[14px] font-semibold text-ink leading-tight">
                    On t'a pas vu(e) au dernier cours…
                  </div>
                  <div className="text-[12px] text-ink-soft mt-1 leading-snug">
                    Reviens vite sur le tatami — ta série repart au prochain cours pointé.
                  </div>
                </>
              ) : streak === 0 ? (
                <>
                  <div className="font-serif text-[14px] font-semibold text-ink leading-tight">
                    Bienvenue au dojo
                  </div>
                  <div className="text-[12px] text-ink-soft mt-1 leading-snug">
                    Ta série commencera dès le prochain pointage du prof.
                  </div>
                </>
              ) : (
                <>
                  <div className="font-serif text-[14px] font-semibold text-ink leading-tight">
                    {streak >= 10 ? "Belle régularité !" : "On garde le rythme."}
                  </div>
                  <div className="text-[12px] text-ink-soft mt-1 leading-snug">
                    {streak >= 10
                      ? "Plus de 10 cours d'affilée — bravo."
                      : `Plus que ${10 - streak} pour décrocher le badge « 10 cours d'affilée ».`}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Stages à venir — affiches mises en avant, info club-wide. */}
      {upcomingStages.length > 0 && (
        <div className="px-5 mt-7">
          <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase mb-3">
            Stages à venir
          </div>
          <div className="flex flex-col gap-3">
            {upcomingStages.map((s) => (
              <div
                key={s.id}
                className="bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[16px] overflow-hidden shadow-card"
              >
                {s.afficheUrl && (
                  <a
                    href={s.afficheUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="block bg-paper"
                  >
                    <img
                      src={s.afficheUrl}
                      alt={`Affiche — ${s.title}`}
                      loading="lazy"
                      className="w-full max-h-72 object-contain"
                    />
                  </a>
                )}
                <div className="px-4 py-3">
                  <div className="flex items-center gap-2">
                    <div
                      className={`text-[10px] font-bold tracking-section uppercase rounded-full px-2 py-0.5 ${
                        s.type === "dojo"
                          ? "bg-pine/10 text-pine border border-pine/30"
                          : "bg-gold/15 text-gold border border-gold/30"
                      }`}
                    >
                      {s.type === "dojo" ? "Au dojo" : s.type === "national" ? "National" : "International"}
                    </div>
                    <div className="text-[11px] text-ink-muted tabular-nums">
                      {s.endDate && !isSameLocalDay(s._ms, s._end)
                        ? `Du ${new Date(s._ms).toLocaleDateString("fr-FR", { day: "numeric", month: "short" })} au ${new Date(s._end).toLocaleDateString("fr-FR", { day: "numeric", month: "short" })}`
                        : new Date(s._ms).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" })}
                    </div>
                  </div>
                  <div className="font-serif text-[15px] font-semibold text-ink mt-1.5 leading-tight">
                    {s.title}
                  </div>
                  {s.instructor && (
                    <div className="text-[12px] text-ink-soft mt-0.5">
                      Avec {s.instructor}
                    </div>
                  )}
                  {/* "J'y étais" — self-declaration. Toggle (re-tap retire). */}
                  <button
                    type="button"
                    onClick={async () => {
                      const has = (s.attendeeIds || []).includes(member.id);
                      try { await toggleStageAttendance(s.id, member.id, !has); }
                      catch (err) { console.error("toggleStageAttendance failed:", err); }
                    }}
                    className={`mt-3 w-full rounded-[12px] px-3 py-2 text-[12.5px] font-semibold flex items-center justify-center gap-1.5 transition-colors ${
                      (s.attendeeIds || []).includes(member.id)
                        ? "bg-pine text-paper shadow-card"
                        : "bg-paper border border-gold/40 text-gold"
                    }`}
                  >
                    {(s.attendeeIds || []).includes(member.id) ? (
                      <>
                        <Check size={13} strokeWidth={2.4} />
                        Participation déclarée
                      </>
                    ) : (
                      <>
                        <Award size={13} />
                        J'y étais
                      </>
                    )}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Mes stats — saison en cours, cours suivis + stages au dojo. */}
      <div className="px-5 mt-7">
        <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase mb-3">
          Mes stats · saison {season.label}
        </div>
        <div className="grid grid-cols-2 gap-3">
          <StatTile
            label="Cours suivis"
            value={presentsThisSeason}
            hint={`sur ${sessionsThisSeason.length} pointage${sessionsThisSeason.length > 1 ? "s" : ""} cette saison · ${presentTotal} au total`}
            tone="pine"
          />
          {allStages.length > 0 ? (
            <StatTile
              label="Stages au dojo"
              value={stagesThisSeason.filter((s) => s.type === "dojo").length}
              hint={`${stagesThisSeason.length} stage${stagesThisSeason.length > 1 ? "s" : ""} cette saison · ${stagesDojo.length} au dojo total`}
            />
          ) : (
            <PendingTile
              label="Stages au dojo"
              reason="Aucun stage enregistré — alimenté par le prof depuis son Dashboard."
            />
          )}
        </div>
      </div>

      {/* Badges — bannière compacte qui ouvre le tableau d'honneur en
          plein écran (25 badges, 7 catégories). */}
      <div className="px-5 mt-7">
        <button
          type="button"
          onClick={() => setBadgesOpen(true)}
          className="w-full bg-paper-card border border-gold/40 rounded-[18px] px-4 py-4 flex items-center gap-4 shadow-card transition-colors hover:border-gold/70 text-left"
        >
          <div className="shrink-0 w-12 h-12 rounded-full flex items-center justify-center" style={{ background: "linear-gradient(145deg,#DCBD7C,#A98146)" }}>
            <Award size={20} style={{ color: "#2A1E08" }} />
          </div>
          <div className="flex-1 min-w-0">
            <div className="text-[10.5px] tracking-seal font-bold uppercase" style={{ color: "#A98146" }}>
              Le tableau d'honneur
            </div>
            <div className="font-serif text-[15.5px] font-semibold text-ink mt-0.5">
              {earnedCount} / {badges.length} badges obtenus
            </div>
            <div className="mt-1.5 h-1.5 rounded-full bg-[rgba(34,30,24,0.06)] overflow-hidden">
              <div
                className="h-full rounded-full transition-all"
                style={{ width: `${Math.round((earnedCount / badges.length) * 100)}%`, background: "#C9A86A" }}
              />
            </div>
          </div>
          <ChevronDown size={14} className="text-ink-muted -rotate-90 shrink-0" />
        </button>
      </div>

      {/* Saison — frise chronologique des grades et stages de la saison. */}
      <div className="px-5 mt-7">
        <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase mb-3">
          Saison {season.label}
        </div>
        {seasonTimeline.length === 0 ? (
          <div className="bg-paper-card border border-dashed border-[rgba(34,30,24,0.18)] rounded-[16px] px-4 py-5 text-center text-[12.5px] text-ink-muted italic">
            La frise se remplira au fil des stages et passages de grade de l'année.
          </div>
        ) : (
          <div className="bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[16px] p-3 shadow-card">
            <div className="relative pl-4">
              <div className="absolute left-[7px] top-2 bottom-2 w-px bg-[rgba(34,30,24,0.12)]" />
              {seasonTimeline.map((it, i) => (
                <div key={`${it.kind}-${it.when}-${i}`} className="relative flex items-start gap-3 py-2">
                  <div
                    className={`absolute -left-[1px] top-3 w-[12px] h-[12px] rounded-full border-2 border-cream-card ${
                      it.kind === "grade" ? "bg-gold" : "bg-pine"
                    }`}
                  />
                  <div className="flex-1 min-w-0 ml-3">
                    <div className="font-serif text-[13.5px] font-semibold text-ink leading-tight">
                      {it.label}
                    </div>
                    <div className="text-[11px] text-ink-muted mt-0.5 leading-snug">
                      {it.sub} ·{" "}
                      <span className="tabular-nums">
                        {new Date(it.when).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" })}
                      </span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Latest announcement */}
      {latest && (
        <div className="px-5 mt-7">
          <div className="text-[11px] font-bold tracking-section text-ink-soft uppercase mb-3">
            Dernière annonce
          </div>
          <div className="bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[16px] px-4 py-4 shadow-card">
            <div className="flex items-center gap-2">
              <div className="text-[13px] font-bold text-ink">{latest.author}</div>
              <div className="text-[11px] text-ink-muted">· {relativePastLabel(latest.createdAt) || latest.date}</div>
              {latest.pinned && <PinnedBadge />}
            </div>
            <div className="text-[10px] font-bold tracking-section uppercase text-pine mt-1">
              {latest.target}
            </div>
            <div className="text-[13px] text-ink-body leading-[1.55] mt-2 whitespace-pre-line line-clamp-4">
              {latest.body || (latest.type === "presence" ? "Réponds présent ou absent pour le prochain cours." : "")}
            </div>
          </div>
        </div>
      )}

      {/* Compte & déconnexion — l'adhérent peut quitter sa fiche depuis ce
          téléphone (la fiche reste en base, il pourra se réidentifier avec
          son n° de licence plus tard). */}
      {onLogout && (
        <div className="px-5 mt-9">
          <div className="text-[10.5px] font-bold tracking-seal text-gold uppercase mb-3">
            Mon compte
          </div>
          <button
            type="button"
            onClick={onLogout}
            className="w-full flex items-center gap-3 text-left bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[16px] px-4 py-3 shadow-card transition-colors hover:border-vermillion-300"
          >
            <div className="w-9 h-9 rounded-full bg-paper border border-[rgba(34,30,24,0.07)] flex items-center justify-center shrink-0">
              <LogOut size={15} className="text-vermillion-500" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="font-serif text-[14.5px] font-semibold text-ink leading-tight">
                Se déconnecter
              </div>
              <div className="text-[11.5px] text-ink-muted mt-0.5 leading-snug">
                Délie cet appareil de ta fiche · licence {member.id}.
              </div>
            </div>
            <ChevronDown size={14} className="text-ink-muted -rotate-90 shrink-0" />
          </button>
        </div>
      )}

      {celebration && (
        <CelebrationModal
          event={celebration}
          memberName={member.firstName}
          onClose={dismissCelebration}
        />
      )}

      {badgesOpen && (
        <BadgesScreen
          badges={badges}
          member={member}
          onClose={() => setBadgesOpen(false)}
          onSelfDeclareNextStage={() => setBadgesOpen(false)}
        />
      )}
    </>
  );
}

// Message de partage de l'app, prêt pour WhatsApp (gras *…*), avec le lien,
// les pas d'installation iPhone/Android et la marche à suivre pour s'identifier.
const APP_SHARE_URL = "https://kanjo-aikido.web.app";
function buildAppShareMessage() {
  return [
    "🥋 *Kanjo Aïkido Isulanu* — l'appli du club",
    "",
    "Le planning des cours, les annonces, les stages et le suivi de ta progression, directement sur ton téléphone 📱",
    "",
    `👉 Lien de l'app : ${APP_SHARE_URL}`,
    "",
    "*📲 L'installer sur l'écran d'accueil*",
    "",
    "• *iPhone* — ouvre le lien dans *Safari*, touche le bouton *Partager* (le carré avec une flèche ↑) en bas de l'écran, puis « *Sur l'écran d'accueil* » → *Ajouter*.",
    "",
    "• *Android* — ouvre le lien dans *Chrome*, touche le menu *⋮* (en haut à droite), puis « *Installer l'application* » (ou « *Ajouter à l'écran d'accueil* »).",
    "",
    "*🔑 S'identifier*",
    "",
    "Dans l'app : onglet *Dashboard* → « *M'identifier* » → entre ton *numéro de licence FFAB*. Ton nom s'affiche automatiquement — tu confirmes, et c'est bon ✅",
    "",
    "Tu n'as pas ton numéro de licence sous la main ? Contacte *Sébastien*, il te le communiquera 🙂",
    "",
    "À bientôt sur le tatami ! 合気道",
  ].join("\n");
}

function ShareAppCard() {
  const waHref = `https://wa.me/?text=${encodeURIComponent(buildAppShareMessage())}`;
  return (
    <div className="bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[18px] p-4 shadow-card">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-full bg-[#1f8a4c] flex items-center justify-center shrink-0">
          <Share2 size={17} className="text-paper" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="font-serif text-[15px] font-semibold text-ink">
            Partager l'app
          </div>
          <div className="text-[12px] text-ink-soft leading-snug mt-0.5">
            Invite un proche du club : lien + installation iPhone / Android + comment s'identifier.
          </div>
        </div>
      </div>
      <a
        href={waHref}
        target="_blank"
        rel="noreferrer"
        className="mt-3 w-full text-[12.5px] font-semibold text-paper bg-[#1f8a4c] rounded-lg px-3 py-2.5 flex items-center justify-center gap-1.5 shadow-card"
      >
        📲 Partager sur WhatsApp
      </a>
    </div>
  );
}

function DashboardTab({
  member,
  profMode,
  profName,
  allMembers,
  courses,
  announcements,
  attendanceSessions,
  stages,
  officialHolidays,
  onManageHolidays,
  onNotify,
  location,
  onCreateProfile,
  onEditMyGrade,
  onOpenPointage,
  onOpenStage,
  onMemberLogout,
  onGoToGrade,
}) {
  // Profs sont stockés dans /members pour leur propre fiche, mais ne sont
  // pas des adhérents au sens des stats du club. On les écarte de tout ce
  // que le Dashboard prof totalise / répartit / classe.
  const adherents = allMembers.filter((m) => !isProfMember(m));
  const subtitle = profMode
    ? `${adherents.length} ${adherents.length > 1 ? "adhérents inscrits" : "adhérent inscrit"}`
    : member
    ? `Bonjour ${member.firstName}`
    : "Kanjo Aïkido Isulanu · Vescovato";

  return (
    <div key="dashboard" className="pb-7 animate-slide-in-right">
      {/* Header */}
      <div className="px-5 pt-[calc(env(safe-area-inset-top)+3.75rem)]">
        <div className="text-[10.5px] font-bold tracking-seal text-gold uppercase">
          {profMode ? "Mode prof" : member ? "Mon tableau" : "Bienvenue"}
        </div>
        <div className="font-serif text-[36px] font-semibold leading-none mt-2 text-ink">
          Dashboard
        </div>
        <div className="text-[13px] text-ink-soft mt-1.5">{subtitle}</div>
      </div>

      {profMode ? (
        <ProfDashboard
          members={adherents}
          sessions={attendanceSessions}
          stages={stages}
          profName={profName}
          officialHolidays={officialHolidays}
          onManageHolidays={onManageHolidays}
          onNotify={onNotify}
          onOpenPointage={onOpenPointage}
          onOpenStage={onOpenStage}
        />
      ) : (
        <MemberDashboard
          member={member}
          courses={courses}
          announcements={announcements}
          attendanceSessions={attendanceSessions}
          stages={stages}
          location={location}
          profMode={profMode}
          onCreateProfile={onCreateProfile}
          onEditMyGrade={onEditMyGrade}
          onLogout={onMemberLogout}
          onGoToGrade={onGoToGrade}
        />
      )}

      {/* Partage de l'app — réservé aux profs (mode prof) : c'est l'enseignant
          qui diffuse le lien + les instructions aux adhérents. */}
      {profMode && (
        <div className="px-5 mt-6">
          <ShareAppCard />
        </div>
      )}
    </div>
  );
}

function MemberCard({ m, rate, onEdit }) {
  const g = GRADES.find((x) => x.id === m.grade);
  const dt = formatObtained(m.gradeObtainedAt);
  const grpId = memberGroup(m);
  const grp = grpId ? GROUP_BY_ID[grpId] : null;
  const isManual = Boolean(m.group && GROUP_BY_ID[m.group]);
  const yrs = ageInYears(m.birthYM);
  // Assiduité saison : vert/or si régulier, rouge si décrocheur.
  const rateVal = rate && rate.rate != null ? rate.rate : null;
  const rateColor = rateVal == null ? "text-ink-muted"
    : rateVal >= 80 ? "text-pine"
    : rateVal >= 50 ? "text-gold-400"
    : "text-vermillion-500";
  const idx = GRADES.findIndex((x) => x.id === m.grade);
  const next = idx >= 0 && idx < GRADES.length - 1 ? GRADES[idx + 1] : null;
  const targetMonths = next ? (MIN_MONTHS_TO_REACH[next.id] || 0) : 0;
  const elapsed = m.gradeObtainedAt ? monthsSince(m.gradeObtainedAt) : 0;
  const pct = next && targetMonths > 0
    ? Math.min(100, Math.round((elapsed / targetMonths) * 100))
    : 0;
  const monthsLeft = next ? Math.max(0, targetMonths - elapsed) : 0;
  return (
    <button
      onClick={() => onEdit(m)}
      className="bg-paper-card border border-[rgba(34,30,24,0.07)] rounded-[16px] px-4 py-3 shadow-card text-left transition-colors hover:border-pine/20"
    >
      <div className="flex items-center gap-3.5">
        <div
          className="w-[30px] h-[12px] rounded shrink-0 ring-1 ring-[rgba(241,232,210,0.45)]"
          style={{ backgroundColor: BELT_COLOR[m.grade] || "#FFFFFF" }}
        />
        <div className="flex-1 min-w-0">
          <div className="font-serif text-[15px] font-semibold text-ink">
            {m.firstName} {m.lastName}
          </div>
          <div className="text-[11px] text-ink-muted">
            Licence {m.id} · {g?.label || "—"}
            {dt && ` · depuis ${dt}`}
          </div>
          {rateVal != null && (
            <div className="text-[11px] mt-0.5">
              <span className={`font-semibold ${rateColor}`}>Assiduité {rateVal}%</span>
              <span className="text-ink-muted"> · {rate.p}/{rate.t} cours</span>
            </div>
          )}
        </div>
        {grp ? (
          <div
            className={`text-[10px] font-bold tracking-section uppercase rounded-full px-2 py-0.5 shrink-0 flex items-center gap-1 ${
              grpId === "adultes"
                ? "bg-pine/10 text-pine border border-pine/30"
                : "bg-gold/15 text-gold border border-gold/30"
            }`}
            title={isManual ? "Affecté manuellement" : "D'après l'âge"}
          >
            {grp.label}{yrs != null ? ` · ${yrs}` : ""}{isManual ? " ✱" : ""}
          </div>
        ) : (
          <div className="text-[10px] font-bold tracking-section uppercase rounded-full px-2 py-0.5 shrink-0 bg-paper text-ink-muted border border-dashed border-[rgba(34,30,24,0.2)]">
            à classer
          </div>
        )}
        <Pencil size={15} className="text-ink-muted shrink-0" />
      </div>

      {next && targetMonths > 0 && m.gradeObtainedAt && (
        <div className="mt-2.5 pl-[42px]">
          <div className="flex items-center justify-between text-[11px] text-ink-muted">
            <span>
              Vers <strong className="text-ink-soft">{next.label}</strong>
            </span>
            <span className="tabular-nums">
              {monthsLeft > 0
                ? `Encore ~${monthsLeft.toFixed(1)} mois`
                : "Durée minimale atteinte"}
            </span>
          </div>
          <div className="mt-1 h-1.5 rounded-full bg-[rgba(34,30,24,0.05)] overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-500 ${
                monthsLeft === 0 ? "bg-gold" : "bg-pine"
              }`}
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>
      )}
      {!next && (
        <div className="mt-2 pl-[42px] text-[11px] text-ink-muted italic">
          Grade le plus haut du programme.
        </div>
      )}
      {next && !m.gradeObtainedAt && (
        <div className="mt-2 pl-[42px] text-[11px] text-ink-muted italic">
          Date d'obtention manquante — renseigne-la pour suivre la progression.
        </div>
      )}
    </button>
  );
}

function MembersTab({ members, sessions = [], onEdit, onAdd }) {
  // Taux d'assiduité par adhérent sur la saison en cours (présences /
  // (présences + absences)). Null si l'adhérent n'a jamais été pointé.
  const rateById = (() => {
    const season = currentSeasonRange(new Date());
    const tally = new Map();
    for (const s of sessions || []) {
      const ms = timestampMillis(s.date);
      if (ms < season.start || ms > season.end) continue;
      for (const id of s.presentIds || []) {
        const t = tally.get(id) || { p: 0, t: 0 };
        t.p++; t.t++; tally.set(id, t);
      }
      for (const id of s.absentIds || []) {
        const t = tally.get(id) || { p: 0, t: 0 };
        t.t++; tally.set(id, t);
      }
    }
    const out = new Map();
    for (const [id, v] of tally) out.set(id, { rate: v.t > 0 ? Math.round((v.p / v.t) * 100) : null, p: v.p, t: v.t });
    return out;
  })();

  // Split par groupe pédagogique (affectation manuelle prioritaire, sinon
  // l'âge) : Aiki Baby / Jeunes / Adultes / non classés (sans groupe ni
  // date de naissance).
  const byGroup = (id) => members.filter((m) => memberGroup(m) === id);
  const groups = GROUPS.map((g) => ({
    key: g.id,
    label: g.label,
    list: byGroup(g.id),
    kanji: g.kanji,
  }));
  const aClasser = members.filter((m) => memberGroup(m) == null);
  if (aClasser.length > 0) {
    groups.push({ key: "aClasser", label: "À classer", list: aClasser, kanji: "?" });
  }
  const total = members.length;

  return (
    <div key="members" className="pb-7 animate-slide-in-right">
      <div className="px-5 pt-[calc(env(safe-area-inset-top)+3.75rem)] flex items-end justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[10.5px] font-bold tracking-seal text-gold uppercase">
            Mode prof
          </div>
          <div className="font-serif text-[36px] font-semibold leading-none mt-2 text-ink">
            Membres
          </div>
          <div className="text-[13px] text-ink-soft mt-1.5">
            {total} adhérent{total > 1 ? "s" : ""}
            {aClasser.length > 0 && ` · ${aClasser.length} à classer`}
          </div>
        </div>
        <button
          type="button"
          onClick={onAdd}
          className="shrink-0 flex items-center gap-1.5 text-[12.5px] font-semibold text-paper bg-pine rounded-full pl-3 pr-4 py-2 shadow-card transition-transform active:scale-[0.98]"
          title="Ajouter un adhérent"
        >
          <UserPlus size={14} />
          Ajouter
        </button>
      </div>

      {members.length === 0 ? (
        <div className="text-center py-16 px-4 mt-4">
          <Enso className="w-20 h-20 mx-auto mb-4" />
          <div className="font-serif italic text-[16px] text-ink mb-1.5">
            Aucun adhérent enregistré.
          </div>
          <div className="text-[12.5px] text-ink-soft leading-relaxed max-w-[240px] mx-auto">
            Tape sur <strong>Ajouter</strong> pour créer la première fiche — l'adhérent pourra ensuite la lier à son téléphone via son n° de licence.
          </div>
        </div>
      ) : (
        <div className="px-5 mt-5 flex flex-col gap-5">
          {groups.map((grp) => (
            <div key={grp.key}>
              <div className="flex items-center gap-2 mb-2.5 px-1">
                <div className="font-serif text-[10px] text-ink-muted">{grp.kanji}</div>
                <div className="text-[10.5px] font-bold tracking-section text-ink-soft uppercase">
                  {grp.label}
                </div>
                <div className="flex-1 h-px hairline" />
                <div className="font-serif text-[14px] font-semibold text-ink tabular-nums">
                  {grp.list.length}
                </div>
              </div>
              {grp.list.length === 0 ? (
                <div className="text-[11.5px] text-ink-muted italic px-1 py-1">
                  {grp.key === "aClasser"
                    ? "Toutes les fiches ont un mois de naissance — bravo !"
                    : `Aucun ${grp.label.toLowerCase()} pour l'instant.`}
                </div>
              ) : (
                <div className="flex flex-col gap-2.5">
                  {grp.list.map((m) => (
                    <MemberCard key={m.id} m={m} rate={rateById.get(m.id)} onEdit={onEdit} />
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ProfGateModal({ onAuthenticated, onClose }) {
  const [code, setCode] = useState("");
  const [error, setError] = useState(null);

  function submit(e) {
    e.preventDefault();
    const name = authenticateProf(code);
    if (!name) {
      setError("Code incorrect");
      return;
    }
    onAuthenticated(name);
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-night/40 backdrop-blur-sm flex items-start sm:items-center justify-center p-4 pt-[max(env(safe-area-inset-top),1rem)] sm:pt-4 animate-fade-in overflow-y-auto"
      onClick={onClose}
    >
      <form
        onSubmit={submit}
        onClick={(e) => e.stopPropagation()}
        className="bg-white w-full max-w-sm rounded-2xl shadow-device border border-sand-200 p-5 space-y-4 animate-slide-up"
      >
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-full bg-night flex items-center justify-center shrink-0">
            <KeyRound size={16} className="text-sand-50" />
          </div>
          <div className="flex-1">
            <div className="font-display text-[15px] font-extrabold text-ink leading-tight">
              Mode prof
            </div>
            <div className="text-[12px] text-sand-500 mt-0.5 leading-relaxed">
              Entrez votre code personnel pour publier des annonces et lancer des appels.
            </div>
          </div>
        </div>

        <input
          autoFocus
          type="password"
          inputMode="numeric"
          pattern="[0-9]*"
          maxLength={6}
          value={code}
          onChange={(e) => {
            setCode(e.target.value);
            setError(null);
          }}
          placeholder="Code à 4 chiffres"
          className={`w-full text-center font-display text-[20px] font-bold tracking-[0.5em] border rounded-xl py-3 bg-sand-50 focus:outline-none focus:border-ink ${
            error ? "border-vermillion-500" : "border-sand-300"
          }`}
        />

        {error && (
          <div className="text-[12px] text-vermillion-500 text-center -mt-2">{error}</div>
        )}

        <div className="flex gap-2 justify-end">
          <button
            type="button"
            onClick={onClose}
            className="text-[12.5px] font-semibold text-sand-500 px-4 py-2"
          >
            Annuler
          </button>
          <button
            type="submit"
            className="text-[12.5px] font-semibold text-sand-50 bg-night rounded-lg px-4 py-2 flex items-center gap-1.5 shadow-card transition-transform active:scale-[0.98]"
          >
            <Check size={14} />
            Valider
          </button>
        </div>
      </form>
    </div>
  );
}
