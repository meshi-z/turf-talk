import { getApps, type FirebaseApp } from 'firebase/app';
import { initializeAppCheck, ReCaptchaV3Provider, type AppCheck } from 'firebase/app-check';
import { isDevOrLocalhost } from './environment.ts';

export interface AppCheckWindowLike {
  FIREBASE_APPCHECK_DEBUG_TOKEN?: boolean | string;
}

export interface AppCheckInitDeps {
  windowObj?: AppCheckWindowLike | null;
  isDevEnv?: () => boolean;
  siteKey?: string;
  getExistingApp?: () => FirebaseApp | null;
  createAppCheck?: (targetApp: FirebaseApp, siteKey: string) => AppCheck;
}

let appCheckInstance: AppCheck | null = null;
let hasLoggedMissingKeyInfo = false;

/**
 * テスト用にモジュール内の App Check シングルトン状態をリセットする
 */
export function resetAppCheckStateForTest(): void {
  appCheckInstance = null;
  hasLoggedMissingKeyInfo = false;
}

/**
 * Firebase App Check を初期化する（Bot・外部スクリプト遮断）
 * 開発環境や localhost ではデバッグ・開発者操作を阻害しないよう自動バイパス
 */
export function initAppCheck(
  app?: FirebaseApp | null,
  deps: AppCheckInitDeps = {}
): AppCheck | null {
  const windowObj =
    'windowObj' in deps
      ? deps.windowObj
      : typeof window !== 'undefined'
        ? (window as unknown as AppCheckWindowLike)
        : null;

  if (!windowObj || app === null) {
    return null;
  }

  // 既に初期化済みの場合は既存インスタンスを返却
  if (appCheckInstance) {
    return appCheckInstance;
  }

  const getExistingApp = deps.getExistingApp ?? (() => getApps()[0] ?? null);
  const targetApp = app ?? getExistingApp();
  if (!targetApp) {
    return null;
  }

  const isDevEnv = deps.isDevEnv ?? (() => isDevOrLocalhost());

  // ローカル開発環境（localhost / dev）ではバイパス
  if (isDevEnv()) {
    // 開発環境用のデバッグトークンフラグ
    windowObj.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
    return null;
  }

  const siteKey =
    'siteKey' in deps ? deps.siteKey : import.meta.env?.VITE_RECAPTCHA_SITE_KEY;
  if (!siteKey || siteKey.includes('your-site-key')) {
    if (!hasLoggedMissingKeyInfo) {
      hasLoggedMissingKeyInfo = true;
      console.info('[AppCheck] VITE_RECAPTCHA_SITE_KEY not configured. App Check skipped.');
    }
    return null;
  }

  const createAppCheck =
    deps.createAppCheck ??
    ((firebaseAppInstance: FirebaseApp, key: string) =>
      initializeAppCheck(firebaseAppInstance, {
        provider: new ReCaptchaV3Provider(key),
        isTokenAutoRefreshEnabled: true,
      }));

  try {
    appCheckInstance = createAppCheck(targetApp, siteKey);
    return appCheckInstance;
  } catch (error) {
    console.warn('[AppCheck] Initialization failed:', error);
    return null;
  }
}
