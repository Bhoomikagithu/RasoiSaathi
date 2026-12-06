import { getApp, getApps, initializeApp } from "firebase/app";
import { browserLocalPersistence, getAuth, setPersistence, type Auth } from "firebase/auth";
import { getFirestore, type Firestore } from "firebase/firestore";

type RuntimeFirebaseConfig = {
  apiKey?: string;
  authDomain?: string;
  projectId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
  firestoreDatabase?: string;
};

const runtimeConfig: RuntimeFirebaseConfig | undefined =
  typeof window !== "undefined"
    ? (window as Window & { __RASOI_FIREBASE_CONFIG__?: RuntimeFirebaseConfig }).__RASOI_FIREBASE_CONFIG__
    : undefined;
const serverEnv = typeof process !== "undefined" ? (process.env as Record<string, string | undefined>) : {};

const firebaseConfig = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY || runtimeConfig?.apiKey || serverEnv["NEXT_PUBLIC_FIREBASE_API_KEY"],
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || runtimeConfig?.authDomain || serverEnv["NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN"],
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || runtimeConfig?.projectId || serverEnv["NEXT_PUBLIC_FIREBASE_PROJECT_ID"],
  storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || runtimeConfig?.storageBucket || serverEnv["NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET"],
  messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || runtimeConfig?.messagingSenderId || serverEnv["NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID"],
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID || runtimeConfig?.appId || serverEnv["NEXT_PUBLIC_FIREBASE_APP_ID"],
};

export const firebaseConfigured = Boolean(
  firebaseConfig.apiKey &&
  firebaseConfig.authDomain &&
  firebaseConfig.projectId &&
  firebaseConfig.messagingSenderId &&
  firebaseConfig.appId,
);
const app = firebaseConfigured
  ? getApps().length
    ? getApp()
    : initializeApp(firebaseConfig)
  : null;
export const auth: Auth | null = app ? getAuth(app) : null;
if (auth && typeof window !== "undefined") {
  void setPersistence(auth, browserLocalPersistence).catch(() => undefined);
}
const firestoreDatabase =
  process.env.NEXT_PUBLIC_FIRESTORE_DATABASE ||
  runtimeConfig?.firestoreDatabase ||
  serverEnv["NEXT_PUBLIC_FIRESTORE_DATABASE"];
export const db: Firestore | null = app
  ? firestoreDatabase
    ? getFirestore(app, firestoreDatabase)
    : getFirestore(app)
  : null;
