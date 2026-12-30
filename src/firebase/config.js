import { initializeApp, getApps } from "firebase/app";
import { getAuth } from "firebase/auth";
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
} from "firebase/firestore";
import { getStorage } from "firebase/storage";

const config = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
};

export const firebaseEnabled = Boolean(config.apiKey && config.projectId);

let app = null;
let db = null;
let auth = null;
let storage = null;

if (firebaseEnabled) {
  app = getApps()[0] ?? initializeApp(config);
  // Persistance hors-ligne (IndexedDB) : l'app reste utilisable sans réseau
  // (fréquent au dojo) et resynchronise à la reconnexion. Multi-onglets géré.
  // Repli silencieux sur le cache mémoire si IndexedDB est indisponible
  // (navigation privée, quota, SDK déjà initialisé).
  try {
    db = initializeFirestore(app, {
      localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
    });
  } catch (err) {
    console.warn("Firestore persistence indisponible, cache mémoire utilisé:", err);
    db = getFirestore(app);
  }
  auth = getAuth(app);
  storage = getStorage(app);
}

export { app, db, auth, storage };
