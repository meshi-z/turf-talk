import { getApps, type FirebaseApp } from 'firebase/app';
import { initializeAppCheck, ReCaptchaV3Provider, type AppCheck } from 'firebase/app-check';
import { isDevOrLocalhost } from './environment.ts';

export interface AppCheckInitDeps {
  hasWindow?: boolean;
  isDevEnv?: () => boolean;
  siteKey?: string;
  createAppCheck?: (targetApp: FirebaseApp, siteKey: string) => AppCheck;
}

let appCheckInstance: AppCheck | null = null;
let hasLoggedMissingKeyInfo = false;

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
  const hasWindow = deps.hasWindow ?? typeof window !== 'undefined';
  if (!hasWindow || app === null) {
    return null;
  }

  if (appCheckInstance) {
    return appCheckInstance;
  }

  const targetApp = app ?? getApps()[0] ?? null;
  if (!targetApp) {
    return null;
  }

  const isDevEnv = deps.isDevEnv ?? (() => isDevOrLocalhost());
  if (isDevEnv()) {
    return null;
  }

  const siteKey = (
    'siteKey' in deps ? deps.siteKey : import.meta.env?.VITE_RECAPTCHA_SITE_KEY
  )?.trim();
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
