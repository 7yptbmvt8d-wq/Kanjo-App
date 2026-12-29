// Cloud Functions — Kanjo Aïkido Isulanu
// Deux responsabilités, toutes deux optionnelles (plan Blaze requis) :
//   1. Push FCM  — à chaque nouvelle annonce / appel, notifier les
//      appareils enregistrés dans /pushTokens.
//   2. Sync Google Sheet — reporter chaque fiche adhérent (/members) dans
//      un classeur, onglets « Aiki Baby » / « Jeunes » / « Adultes » selon
//      le groupe (affectation manuelle prioritaire, sinon l'âge).
//
// Sans ces functions, l'app marche (pointage, badges, stats côté client),
// mais pas de push de fond ni de tableur.

const { onDocumentCreated, onDocumentWritten } = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { setGlobalOptions } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { getMessaging } = require("firebase-admin/messaging");
const { google } = require("googleapis");

initializeApp();
const db = getFirestore();

// ───────────────────────── Config club ─────────────────────────

const REGION = "europe-west1";

// ID du Google Sheet de sync (dans l'URL du classeur).
const SHEET_ID = "1RCYoEM84bt_RTUtUHAobbe3BVqRyrNNdTXK29BD0UnM";

// Email du compte de service qui écrit dans le Sheet. Par défaut la
// fonction tourne avec le compte de service App Engine du projet ; il faut
// PARTAGER le Google Sheet en « Éditeur » avec cet email. Pour forcer un
// autre compte, décommentez `serviceAccount` dans les options du trigger
// syncMemberToSheet ci-dessous.
// → Console Firebase → Project settings → Service accounts.

// Seuil enfant / adulte (doit rester aligné avec ADULT_AGE_THRESHOLD dans
// src/CostaVerdeApp.jsx).
const ADULT_AGE_THRESHOLD = 13;

// Libellés de grade — doivent matcher les `id` de GRADES (src/data/seed.js).
const GRADE_LABEL = {
  debutant: "Débutant",
  "6kyu": "6e Kyu",
  "5kyu": "5e Kyu",
  "4kyu": "4e Kyu",
  "3kyu": "3e Kyu",
  "2kyu": "2e Kyu",
  "1kyu": "1er Kyu",
  shodan: "Shodan",
  nidan: "Nidan",
  sandan: "Sandan",
  yondan: "Yondan",
  godan: "Godan",
};

// Enseignants — exclus du fichier adhérents (on les retire de la sync).
// Doit rester aligné avec PROF_MEMBERS dans src/data/seed.js.
const PROF_MEMBERS = [
  { firstName: "Sébastien", lastName: "De Raedt" },
  { firstName: "Jean-Charles", lastName: "Lanusse" },
];
const norm = (s) => (s || "").toLocaleLowerCase("fr").replace(/\s+/g, "");
const PROF_KEYS = new Set(PROF_MEMBERS.map((p) => `${norm(p.firstName)}|${norm(p.lastName)}`));
function isProfMember(m) {
  return PROF_KEYS.has(`${norm(m && m.firstName)}|${norm(m && m.lastName)}`);
}

setGlobalOptions({ region: REGION });

// ───────────────────────── 1. Push FCM ─────────────────────────

// Envoie une notification à tous les appareils enregistrés dans /pushTokens
// et purge les jetons morts. Renvoie le nombre d'envois réussis.
async function sendToAllTokens(title, body, data) {
  const tokensSnap = await db.collection("pushTokens").get();
  const tokens = tokensSnap.docs.map((d) => d.id);
  if (tokens.length === 0) return 0;
  const batches = [];
  for (let i = 0; i < tokens.length; i += 500) batches.push(tokens.slice(i, i + 500));
  const invalid = [];
  let ok = 0;
  for (const batch of batches) {
    const res = await getMessaging().sendEachForMulticast({
      tokens: batch,
      notification: { title, body },
      data: data || {},
      webpush: {
        notification: { icon: "/pwa-192x192.png", badge: "/pwa-64x64.png" },
        fcmOptions: { link: "/" },
      },
    });
    res.responses.forEach((r, idx) => {
      if (r.success) ok++;
      else {
        const code = r.error && r.error.code;
        if (
          code === "messaging/registration-token-not-registered" ||
          code === "messaging/invalid-registration-token"
        ) {
          invalid.push(batch[idx]);
        }
      }
    });
  }
  await Promise.all(
    invalid.map((t) => db.collection("pushTokens").doc(t).delete().catch(() => {})),
  );
  return ok;
}

exports.onAnnouncement = onDocumentCreated(
  { region: REGION, document: "announcements/{announcementId}" },
  async (event) => {
    const data = event.data && event.data.data();
    if (!data) return;

    const isRollCall = data.type === "presence";
    const author = data.author ? String(data.author) : "";
    const target = data.target ? String(data.target) : "";

    const title = isRollCall
      ? `Appel — ${target || "prochain cours"}`
      : author
      ? `${author} · Annonce`
      : "Nouvelle annonce";
    const body = String(data.body || "").slice(0, 240) || "Ouvre l'app pour en savoir plus.";

    await sendToAllTokens(title, body, {
      type: isRollCall ? "presence" : "info",
      announcementId: event.params.announcementId,
    });
  },
);

// ─────────────── 1b. Rappel automatique des cours du jour ───────────────
// Chaque matin (8h, heure de Paris), si un ou plusieurs cours ont lieu
// aujourd'hui, envoie une notification de rappel à tous les appareils.
const JOURS_FR = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];
exports.courseReminder = onSchedule(
  { schedule: "every day 08:00", timeZone: "Europe/Paris", region: REGION },
  async () => {
    const now = new Date();
    // Jour de la semaine en heure de Paris.
    const todayName = new Intl.DateTimeFormat("fr-FR", { weekday: "long", timeZone: "Europe/Paris" })
      .format(now)
      .toLocaleLowerCase("fr");
    const snap = await db.collection("courses").get();
    const today = snap.docs
      .map((d) => d.data())
      .filter((c) => c && c.status !== "annule" && c.status !== "a-venir")
      .filter((c) => norm(c.day) === norm(todayName))
      .sort((a, b) => String(a.start || "").localeCompare(String(b.start || "")));
    if (today.length === 0) return;
    const fmtHeure = (h) => String(h || "").replace(":", "h");
    const liste = today.map((c) => `${c.title} ${fmtHeure(c.start)}`).join(" · ");
    const title = today.length > 1 ? "🥋 Cours aujourd'hui" : `🥋 ${today[0].title} aujourd'hui`;
    const body = `${liste} — à tout à l'heure au dojo !`;
    await sendToAllTokens(title, body, { type: "reminder" });
  },
);


// ─────────────────────── 2. Sync Google Sheet ───────────────────────

const SHEET_HEADER = [
  "Licence",
  "Prénom",
  "Nom",
  "Grade",
  "Date de grade",
  "Naissance",
  "Groupe",
  "Inscrit le",
  "Parti le",
];
// Onglets de placement (= les trois groupes du club).
const TABS = ["Aiki Baby", "Jeunes", "Adultes"];
// Onglets à balayer pour retirer une fiche : les trois groupes + l'ancien
// onglet "Enfants" (migration depuis le classement enfant/adulte).
const ALL_MEMBER_TABS = ["Aiki Baby", "Jeunes", "Adultes", "Enfants"];

let sheetsClientPromise = null;
function getSheets() {
  if (!sheetsClientPromise) {
    const auth = new google.auth.GoogleAuth({
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });
    sheetsClientPromise = auth.getClient().then((authClient) =>
      google.sheets({ version: "v4", auth: authClient }),
    );
  }
  return sheetsClientPromise;
}

const MOIS_FR = [
  "janvier", "février", "mars", "avril", "mai", "juin",
  "juillet", "août", "septembre", "octobre", "novembre", "décembre",
];

// Timestamp Firestore → date française "JJ/MM/AAAA".
function tsToDate(v) {
  if (!v) return "";
  try {
    const d = typeof v.toDate === "function" ? v.toDate() : new Date(v);
    if (Number.isNaN(d.getTime())) return "";
    const jj = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    return `${jj}/${mm}/${d.getFullYear()}`;
  } catch {
    return "";
  }
}

// "YYYY-MM" → "mois AAAA" en français (ex. "mai 2015").
function fmtBirth(birthYM) {
  if (typeof birthYM !== "string" || !/^\d{4}-\d{2}$/.test(birthYM)) return "";
  const [y, m] = birthYM.split("-").map(Number);
  return MOIS_FR[m - 1] ? `${MOIS_FR[m - 1]} ${y}` : birthYM;
}

// "YYYY-MM" → âge en années (au mois près). null si absent/illisible.
function ageFromBirthYM(birthYM) {
  if (typeof birthYM !== "string" || !/^\d{4}-\d{2}$/.test(birthYM)) return null;
  const [y, m] = birthYM.split("-").map(Number);
  const now = new Date();
  let age = now.getFullYear() - y;
  if (now.getMonth() + 1 < m) age -= 1;
  return age;
}

// Groupe effectif d'un membre — doit rester aligné avec memberGroup() dans
// src/CostaVerdeApp.jsx : l'affectation manuelle (m.group) prime, sinon on
// déduit de l'âge (Aiki Baby < 6 · Jeunes 6-12 · Adultes ≥ 13).
const GROUP_TAB = { "aiki-baby": "Aiki Baby", jeunes: "Jeunes", adultes: "Adultes" };
function memberGroupId(m) {
  if (m.group === "aiki-baby" || m.group === "jeunes" || m.group === "adultes") return m.group;
  const age = ageFromBirthYM(m.birthYM);
  if (age === null) return null;
  if (age < 6) return "aiki-baby";
  if (age < ADULT_AGE_THRESHOLD) return "jeunes";
  return "adultes";
}
// Onglet de placement. Sans groupe connu (ni manuel ni date de naissance),
// on classe par défaut en Adultes.
function groupTab(m) {
  const id = memberGroupId(m);
  return id ? GROUP_TAB[id] : "Adultes";
}

function memberRow(licence, m) {
  return [
    String(licence),
    m.firstName || "",
    m.lastName || "",
    GRADE_LABEL[m.grade] || m.grade || "",
    tsToDate(m.gradeObtainedAt),
    fmtBirth(m.birthYM),
    groupTab(m),
    tsToDate(m.createdAt),
    tsToDate(m.leftAt),
  ];
}

// Couleurs de l'entête (identité Kanjo : or sur encre sombre).
const GOLD = { red: 0.788, green: 0.635, blue: 0.302 };
const INK = { red: 0.051, green: 0.043, blue: 0.027 };

// Applique la mise en forme "joli tableau" à un onglet : entête dorée,
// gras, centrée, ligne figée, colonnes auto-ajustées. Idempotent.
function styleRequests(sheetId) {
  return [
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: SHEET_HEADER.length },
        cell: {
          userEnteredFormat: {
            backgroundColor: GOLD,
            horizontalAlignment: "CENTER",
            verticalAlignment: "MIDDLE",
            textFormat: { bold: true, foregroundColor: INK, fontSize: 10 },
          },
        },
        fields: "userEnteredFormat(backgroundColor,horizontalAlignment,verticalAlignment,textFormat)",
      },
    },
    {
      updateSheetProperties: {
        properties: { sheetId, gridProperties: { frozenRowCount: 1 } },
        fields: "gridProperties.frozenRowCount",
      },
    },
    {
      autoResizeDimensions: {
        dimensions: { sheetId, dimension: "COLUMNS", startIndex: 0, endIndex: SHEET_HEADER.length },
      },
    },
  ];
}

// Crée les onglets manquants (+ entête) puis applique la mise en forme.
// Idempotent et tolérant aux exécutions concurrentes : deux écritures de
// membres rapprochées déclenchent deux instances en parallèle qui tentent
// toutes deux de créer l'onglet — on ignore l'erreur "already exists".
async function ensureTabs(sheets) {
  let meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
  const existing = new Set((meta.data.sheets || []).map((s) => s.properties.title));
  for (const title of TABS) {
    if (!existing.has(title)) {
      try {
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: SHEET_ID,
          requestBody: { requests: [{ addSheet: { properties: { title } } }] },
        });
      } catch (e) {
        // Onglet créé entre-temps par une exécution concurrente — on ignore.
        if (!String((e && e.message) || "").includes("already exists")) throw e;
      }
    }
    // En-tête réécrit à chaque passage (idempotent) : garantit le bon
    // libellé même sur un onglet pré-existant avec un ancien en-tête.
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range: `${title}!A1`,
      valueInputOption: "RAW",
      requestBody: { values: [SHEET_HEADER] },
    });
  }
  // Mise en forme (relit les métadonnées pour couvrir les onglets neufs).
  meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
  const requests = [];
  for (const s of meta.data.sheets || []) {
    if (TABS.includes(s.properties.title)) requests.push(...styleRequests(s.properties.sheetId));
  }
  if (requests.length) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { requests } });
  }
}

// Retire la ligne d'un adhérent (par licence en colonne A) de tous les onglets.
async function removeFromAllTabs(sheets, licence) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
  for (const sheet of meta.data.sheets || []) {
    const title = sheet.properties.title;
    if (!ALL_MEMBER_TABS.includes(title)) continue;
    const sheetId = sheet.properties.sheetId;
    const colA = await sheets.spreadsheets.values.get({
      spreadsheetId: SHEET_ID,
      range: `${title}!A2:A`,
    });
    const rows = colA.data.values || [];
    for (let i = rows.length - 1; i >= 0; i--) {
      if ((rows[i][0] || "") === String(licence)) {
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: SHEET_ID,
          requestBody: {
            requests: [
              {
                deleteDimension: {
                  range: { sheetId, dimension: "ROWS", startIndex: i + 1, endIndex: i + 2 },
                },
              },
            ],
          },
        });
      }
    }
  }
}

exports.syncMemberToSheet = onDocumentWritten(
  // Pour forcer un compte de service précis, ajoutez :
  //   serviceAccount: "firebase-adminsdk-xxxx@<project>.iam.gserviceaccount.com"
  { region: REGION, document: "members/{licence}" },
  async (event) => {
    if (!SHEET_ID) return;
    const licence = event.params.licence;
    const after = event.data && event.data.after;
    const sheets = await getSheets();
    await ensureTabs(sheets);

    // Suppression de la fiche → on retire la ligne partout.
    if (!after || !after.exists) {
      await removeFromAllTabs(sheets, licence);
      return;
    }

    const m = after.data() || {};

    // Les enseignants ne figurent pas dans le fichier adhérents — on les
    // retire s'ils y étaient et on s'arrête.
    if (isProfMember(m)) {
      await removeFromAllTabs(sheets, licence);
      return;
    }

    // On enlève d'abord l'éventuelle ligne existante (y compris si l'adhérent
    // a changé d'onglet : passage enfant→adulte, correction de naissance…),
    // puis on ré-insère dans le bon onglet.
    await removeFromAllTabs(sheets, licence);
    const tab = groupTab(m);
    await sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID,
      range: `${tab}!A1`,
      valueInputOption: "USER_ENTERED",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values: [memberRow(licence, m)] },
    });
  },
);
