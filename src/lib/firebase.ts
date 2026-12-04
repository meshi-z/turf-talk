import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';
import type { AppCheck } from 'firebase/app-check';
import { getAuth, type Auth } from 'firebase/auth';
import { getFirestore, type Firestore } from 'firebase/firestore';
import { initAppCheck } from './appCheck.ts';

export interface FirebaseConfig {
  apiKey?: string;
  authDomain?: string;
  projectId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
  measurementId?: string;
}

const rawConfig: FirebaseConfig = {
  apiKey: import.meta.env?.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env?.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env?.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env?.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env?.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env?.VITE_FIREBASE_APP_ID,
  measurementId: import.meta.env?.VITE_FIREBASE_MEASUREMENT_ID,
};

/**
 * 必須の Firebase 設定値が設定されているか判定する
 */
export function isFirebaseConfigured(config: FirebaseConfig = rawConfig): boolean {
  return Boolean(
    config.apiKey &&
    config.projectId &&
    config.appId &&
    !config.apiKey.includes('your-api-key')
  );
}

export interface FirebaseServices {
  firebaseApp: FirebaseApp | null;
  appCheck: AppCheck | null;
  auth: Auth | null;
  db: Firestore | null;
}

export interface FirebaseInitDeps {
  hasWindow?: boolean;
  getExistingApps?: () => FirebaseApp[];
  initApp?: (config: FirebaseConfig) => FirebaseApp;
  initAppCheckFn?: (app: FirebaseApp) => AppCheck | null;
  initAuth?: (app: FirebaseApp) => Auth;
  initFirestore?: (app: FirebaseApp) => Firestore;
}

/**
 * Firebase 各サービスを正しい順序（App -> App Check -> Auth -> Firestore）で初期化する
 */
export function initializeFirebaseServices(
  config: FirebaseConfig = rawConfig,
  deps: FirebaseInitDeps = {}
): FirebaseServices {
  const hasWindow = deps.hasWindow ?? typeof window !== 'undefined';
  if (!hasWindow || !isFirebaseConfigured(config)) {
    return {
      firebaseApp: null,
      appCheck: null,
      auth: null,
      db: null,
    };
  }

  const getExistingApps = deps.getExistingApps ?? getApps;
  const initApp = deps.initApp ?? initializeApp;
  const initAppCheckFn = deps.initAppCheckFn ?? ((app: FirebaseApp) => initAppCheck(app));
  const initAuth = deps.initAuth ?? getAuth;
  const initFirestore = deps.initFirestore ?? getFirestore;

  let appInstance: FirebaseApp | null = null;
  let appCheckInstance: AppCheck | null = null;
  let authInstance: Auth | null = null;
  let firestoreInstance: Firestore | null = null;

  try {
    const existingApps = getExistingApps();
    appInstance = existingApps.length > 0 ? existingApps[0] : initApp(config);
    // Auth / Firestore の初回通信が行われる前に App Check を確実に1回初期化する
    appCheckInstance = initAppCheckFn(appInstance);
    authInstance = initAuth(appInstance);
    firestoreInstance = initFirestore(appInstance);
  } catch (error) {
    console.warn('[Firebase] Initialization skipped or failed:', error);
  }

  return {
    firebaseApp: appInstance,
    appCheck: appCheckInstance,
    auth: authInstance,
    db: firestoreInstance,
  };
}

const initializedServices = initializeFirebaseServices();

export const firebaseApp = initializedServices.firebaseApp;
export const appCheck = initializedServices.appCheck;
export const auth = initializedServices.auth;
export const db = initializedServices.db;
