import { useState, useEffect, useCallback, useRef } from 'react';
import {
  signInAnonymously,
  onAuthStateChanged,
  signOut,
  linkWithPopup,
  unlink,
  signInWithPopup,
  signInWithCredential,
  GoogleAuthProvider,
  TwitterAuthProvider,
  type User,
  type AuthError,
  type OAuthCredential,
} from 'firebase/auth';
import { auth, isFirebaseConfigured } from '../lib/firebase.ts';
import {
  fetchUserProgressFromFirestore,
  markAccountDeletedInFirestore,
  restoreAccountInFirestore,
  updateUserAuthMetaInFirestore,
  USER_PROGRESS_STORAGE_KEY,
} from '../lib/firestoreSync.ts';
import type { UserProgress } from '../types/index.ts';

export type AuthProviderType = 'anonymous' | 'google.com' | 'twitter.com' | 'offline';

export interface AppUser {
  uid: string;
  isAnonymous: boolean;
  displayName: string | null;
  email: string | null;
  photoURL: string | null;
  providerId: AuthProviderType;
}

export interface FirebaseUserLike {
  uid: string;
  isAnonymous: boolean;
  displayName: string | null;
  email: string | null;
  photoURL: string | null;
  providerData: Array<{
    providerId: string;
    displayName?: string | null;
    email?: string | null;
    photoURL?: string | null;
  }>;
}

export const LOCAL_GUEST_UID_KEY = 'turftalk_local_guest_uid_v1';

export const DELETED_ACCOUNT_LOGIN_ERROR_MESSAGE =
  'このアカウントは退会手続き済みです。誤操作によるデータ復旧をご希望の場合は、お問い合わせ窓口までご連絡ください。';

/**
 * ログアウト・退会時にローカルストレージの進捗キャッシュおよびゲストUIDを削除する
 */
export function clearLocalSessionStorage(
  storage: Pick<Storage, 'removeItem'> | null =
    typeof window !== 'undefined' ? window.localStorage : null
): void {
  if (!storage) return;
  try {
    storage.removeItem(LOCAL_GUEST_UID_KEY);
    storage.removeItem(USER_PROGRESS_STORAGE_KEY);
  } catch {
    // プライベートブラウジング等のストレージ制限時は無視
  }
}

function loadSameUserLocalProgress(): Partial<UserProgress> | undefined {
  if (typeof window === 'undefined' || !window.localStorage) {
    return undefined;
  }
  try {
    const saved = window.localStorage.getItem(USER_PROGRESS_STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed && typeof parsed === 'object') {
        return parsed as Partial<UserProgress>;
      }
    }
  } catch {
    // 破損データ・ストレージ制限時は未指定（初期値フォールバック）とする
  }
  return undefined;
}

function getOrCreateLocalGuestUid(): string {
  if (typeof window === 'undefined') return 'mock-guest-uid';
  let uid = localStorage.getItem(LOCAL_GUEST_UID_KEY);
  if (!uid) {
    uid = `guest_${Math.random().toString(36).substring(2, 10)}`;
    localStorage.setItem(LOCAL_GUEST_UID_KEY, uid);
  }
  return uid;
}

/**
 * Firebase Auth ユーザーが未連携（匿名認証または全プロバイダ解除後）かどうかを判定する。
 * 一度プロバイダ連携した後に unlink で全プロバイダを解除した場合、
 * user.isAnonymous が false のまま providerData が空になるケースにも対応する。
 */
export function isUnlinkedOrAnonymousUser(
  user: Pick<FirebaseUserLike, 'isAnonymous' | 'providerData'>
): boolean {
  if (user.isAnonymous) return true;
  const hasSocialProvider = user.providerData.some(
    (p) => p.providerId.includes('google') || p.providerId.includes('twitter')
  );
  return !hasSocialProvider;
}

export function mapFirebaseUser(user: FirebaseUserLike): AppUser {
  const isEffectivelyAnonymous = isUnlinkedOrAnonymousUser(user);
  let providerId: AuthProviderType = 'anonymous';
  let linkedProfile: FirebaseUserLike['providerData'][number] | undefined;

  if (!isEffectivelyAnonymous) {
    linkedProfile = user.providerData.find(
      (p) => p.providerId.includes('google') || p.providerId.includes('twitter')
    );
    if (linkedProfile) {
      if (linkedProfile.providerId.includes('google')) providerId = 'google.com';
      else if (linkedProfile.providerId.includes('twitter')) providerId = 'twitter.com';
    }
  }

  return {
    uid: user.uid,
    isAnonymous: isEffectivelyAnonymous,
    displayName: isEffectivelyAnonymous
      ? 'ゲスト馬主'
      : linkedProfile?.displayName || user.displayName || '馬主',
    email: isEffectivelyAnonymous ? null : linkedProfile?.email || user.email,
    photoURL: isEffectivelyAnonymous ? null : linkedProfile?.photoURL || user.photoURL,
    providerId,
  };
}

/**
 * Google 認証プロバイダを生成する。
 * 連携解除直後の再連携時にキャッシュされたセッションが自動再利用されて
 * auth/credential-already-in-use が発生するのを防ぐため、常にアカウント選択画面を表示する。
 */
export function createGoogleAuthProvider(): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  return provider;
}

/**
 * auth/credential-already-in-use エラー等から既存の OAuthCredential を安全に抽出する。
 * 2回目の signInWithPopup を呼ぶとユーザージェスチャー失効により auth/popup-blocked になるため、
 * 抽出したクレデンシャルで signInWithCredential を行うために使用する。
 */
export function extractCredentialFromAuthError(
  error: AuthError,
  providerType: 'google.com' | 'twitter.com'
): OAuthCredential | null {
  try {
    const extracted =
      providerType === 'google.com'
        ? GoogleAuthProvider.credentialFromError(error)
        : TwitterAuthProvider.credentialFromError(error);
    if (extracted) return extracted;
  } catch {
    // Firebase Error インスタンスでないモック等の場合はフォールバックへ進む
  }

  const customError = error as AuthError & { credential?: OAuthCredential | null };
  return customError?.credential ?? null;
}

/**
 * Firebase Auth エラーをユーザー向けの日本語メッセージに変換する。
 * ユーザーが自らポップアップを閉じた場合など、エラー表示が不要なケースでは null を返す。
 */
export function formatAuthErrorMessage(
  error: { code?: string; message?: string } | null | undefined,
  fallbackMessage: string
): string | null {
  const code = error?.code;
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
    return null;
  }
  if (code === 'auth/popup-blocked') {
    return 'ブラウザにより認証ポップアップがブロックされました。ポップアップブロックを解除してから再度お試しください。';
  }
  if (code === 'auth/credential-already-in-use') {
    return 'このアカウントは既に別の馬主データと連携されています。再度ボタンを押してログインしてください。';
  }
  if (code === 'auth/network-request-failed') {
    return '通信エラーが発生しました。ネットワーク接続を確認してから再度お試しください。';
  }
  if (code === 'auth/requires-recent-login') {
    return 'セキュリティ保護のため、一度ログインし直してから再度お試しください。';
  }
  return error?.message || fallbackMessage;
}

/**
 * unlink 完了後に Firebase User インスタンスのプロバイダ状態および ID トークンを最新化する。
 */
export async function refreshUnlinkedUserState(user: {
  reload?: () => Promise<void>;
  getIdToken?: (forceRefresh?: boolean) => Promise<string>;
}): Promise<void> {
  try {
    if (typeof user.reload === 'function') {
      await user.reload();
    }
    if (typeof user.getIdToken === 'function') {
      await user.getIdToken(true);
    }
  } catch (err) {
    console.warn('[useAuth] Failed to refresh user token after unlink:', err);
  }
}

function snapshotLocalSessionStorage(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null =
    typeof window !== 'undefined' ? window.localStorage : null
): () => void {
  if (!storage) return () => {};
  try {
    const savedGuestUid = storage.getItem(LOCAL_GUEST_UID_KEY);
    const savedProgress = storage.getItem(USER_PROGRESS_STORAGE_KEY);
    return () => {
      try {
        if (savedGuestUid !== null) storage.setItem(LOCAL_GUEST_UID_KEY, savedGuestUid);
        if (savedProgress !== null) storage.setItem(USER_PROGRESS_STORAGE_KEY, savedProgress);
      } catch {
        // ストレージ制限時は無視
      }
    };
  } catch {
    return () => {};
  }
}

export interface AccountDeletionDeps {
  markDeleted?: (uid: string) => Promise<boolean>;
  restoreDeleted?: (uid: string) => Promise<boolean>;
  signOutUser?: () => Promise<void>;
  clearStorage?: () => void;
  restoreStorage?: () => void;
}

/**
 * 退会処理（Firestore 論理削除 -> ローカル消去 -> サインアウト）を順序保証・ロールバック付きで実行する。
 * deleteUser を行わないため、管理者による isDeleted: false 復元後に同一アカウントで元のUIDへ再ログインできる。
 */
export async function executeAccountDeletion(
  uid: string,
  deps: AccountDeletionDeps = {}
): Promise<{ ok: boolean; errorMessage: string | null }> {
  const markDeleted = deps.markDeleted ?? markAccountDeletedInFirestore;
  const restoreDeleted = deps.restoreDeleted ?? restoreAccountInFirestore;
  const signOutUser =
    deps.signOutUser ??
    (async () => {
      if (!auth) throw new Error('Firebase Auth が初期化されていません。');
      await signOut(auth);
    });
  const clearStorage = deps.clearStorage ?? clearLocalSessionStorage;

  const marked = await markDeleted(uid).catch(() => false);
  if (!marked) {
    return {
      ok: false,
      errorMessage: '退会処理に失敗しました。通信環境を確認してから再度お試しください。',
    };
  }

  const restoreStorage = deps.restoreStorage ?? snapshotLocalSessionStorage();
  clearStorage();

  try {
    await signOutUser();
    return { ok: true, errorMessage: null };
  } catch (err: unknown) {
    restoreStorage();
    await restoreDeleted(uid).catch((rollbackErr) => {
      console.warn('[useAuth] Failed to rollback soft-deleted account:', rollbackErr);
      return false;
    });
    const errorMessage =
      formatAuthErrorMessage(err as AuthError, '退会処理に失敗しました。') ??
      '退会処理に失敗しました。';
    return { ok: false, errorMessage };
  }
}

export interface DeletedAccountLoginGuardDeps {
  fetchProgress?: (uid: string) => Promise<{ isDeleted: boolean; error?: boolean }>;
  signOutUser?: () => Promise<void>;
  clearStorage?: () => void;
  onBeforeSignOut?: () => void;
}

/**
 * 既存UIDへのソーシャルログイン時、退会済み（isDeleted: true）またはクラウド確認失敗（error: true）であれば
 * 退会データの初期値上書きや未検証ログインを防ぐため即座にサインアウトし、エラーメッセージを返す。
 */
export async function guardAgainstDeletedAccountLogin(
  uid: string,
  deps: DeletedAccountLoginGuardDeps = {}
): Promise<string | null> {
  const fetchProgress = deps.fetchProgress ?? fetchUserProgressFromFirestore;
  const signOutUser =
    deps.signOutUser ??
    (async () => {
      if (auth) await signOut(auth);
    });
  const clearStorage = deps.clearStorage ?? clearLocalSessionStorage;

  const cloudState = await fetchProgress(uid);
  if (!cloudState.error && !cloudState.isDeleted) {
    return null;
  }

  deps.onBeforeSignOut?.();
  clearStorage();
  await signOutUser();
  return cloudState.error
    ? '通信エラーが発生しました。ネットワーク接続を確認してから再度お試しください。'
    : DELETED_ACCOUNT_LOGIN_ERROR_MESSAGE;
}

export function useAuth() {
  const [user, setUser] = useState<AppUser | null>(null);
  const [rawFirebaseUser, setRawFirebaseUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const hadSignedInUserRef = useRef<boolean>(false);
  const isVerifyingSocialLoginRef = useRef<boolean>(false);
  const isDeletingAccountRef = useRef<boolean>(false);

  useEffect(() => {
    // Firebase 未設定（ローカル開発・未登録状態）の場合はオフラインゲストとして安全に起動
    if (!isFirebaseConfigured() || !auth) {
      const localUid = getOrCreateLocalGuestUid();
      hadSignedInUserRef.current = true;
      setUser({
        uid: localUid,
        isAnonymous: true,
        displayName: 'ゲスト馬主 (オフライン)',
        email: null,
        photoURL: null,
        providerId: 'offline',
      });
      setIsLoading(false);
      return;
    }

    const currentAuth = auth;

    const unsubscribe = onAuthStateChanged(currentAuth, async (firebaseUser) => {
      if (firebaseUser) {
        if (isVerifyingSocialLoginRef.current) {
          return;
        }
        hadSignedInUserRef.current = true;
        setRawFirebaseUser(firebaseUser);
        setUser(mapFirebaseUser(firebaseUser));
        setIsLoading(false);
      } else {
        // ログアウト・退会による未ログイン遷移時は、通信完了を待たず即座に前ユーザー表示とキャッシュを消去する
        if (hadSignedInUserRef.current) {
          clearLocalSessionStorage();
        }
        setIsLoading(true);
        setRawFirebaseUser(null);
        setUser(null);

        // 未ログイン時は自動的に匿名ユーザーとしてサインイン（参入障壁ゼロ）
        try {
          const cred = await signInAnonymously(currentAuth);
          hadSignedInUserRef.current = true;
          setRawFirebaseUser(cred.user);
          setUser(mapFirebaseUser(cred.user));
        } catch (error) {
          console.warn('[useAuth] Anonymous sign-in failed, falling back to local guest:', error);
          const localUid = getOrCreateLocalGuestUid();
          hadSignedInUserRef.current = true;
          setUser({
            uid: localUid,
            isAnonymous: true,
            displayName: 'ゲスト馬主',
            email: null,
            photoURL: null,
            providerId: 'anonymous',
          });
        } finally {
          setIsLoading(false);
        }
      }
    });

    return () => unsubscribe();
  }, []);

  const completeExistingUserLogin = useCallback(async (signedInUser: User): Promise<boolean> => {
    setIsLoading(true);
    const deletedError = await guardAgainstDeletedAccountLogin(signedInUser.uid, {
      onBeforeSignOut: () => {
        isVerifyingSocialLoginRef.current = false;
        hadSignedInUserRef.current = true;
      },
    });
    if (deletedError) {
      setAuthError(deletedError);
      return false;
    }
    isVerifyingSocialLoginRef.current = false;
    hadSignedInUserRef.current = true;
    const mapped = mapFirebaseUser(signedInUser);
    setRawFirebaseUser(signedInUser);
    setUser(mapped);
    await updateUserAuthMetaInFirestore(signedInUser.uid, {
      isAnonymous: mapped.isAnonymous,
      providerId: mapped.providerId,
    });
    return true;
  }, []);

  /**
   * Google アカウントでログイン / アカウント昇格
   */
  const loginWithGoogle = useCallback(async () => {
    if (!auth) {
      setAuthError('Firebaseが未設定です。設定ガイドを参照してください。');
      return;
    }

    setIsLoading(true);
    setAuthError(null);
    const provider = createGoogleAuthProvider();

    try {
      if (rawFirebaseUser && isUnlinkedOrAnonymousUser(rawFirebaseUser)) {
        // 匿名ユーザーまたは連携解除済みユーザーの場合はデータを保持したままアカウント連携（昇格）
        const result = await linkWithPopup(rawFirebaseUser, provider);
        const mapped = mapFirebaseUser(result.user);
        setRawFirebaseUser(result.user);
        setUser(mapped);
        await updateUserAuthMetaInFirestore(
          result.user.uid,
          {
            isAnonymous: mapped.isAnonymous,
            providerId: mapped.providerId,
          },
          { fallbackProgress: loadSameUserLocalProgress() }
        );
      } else {
        // 通常の新規ログインまたは再ログイン
        isVerifyingSocialLoginRef.current = true;
        const result = await signInWithPopup(auth, provider);
        await completeExistingUserLogin(result.user);
      }
    } catch (err: unknown) {
      const error = err as AuthError;
      if (error.code === 'auth/credential-already-in-use') {
        // 2回目の signInWithPopup を呼ぶとユーザージェスチャー失効で auth/popup-blocked になるため、
        // 1回目のポップアップで取得済みのクレデンシャルを用いて signInWithCredential を実行する
        const credential = extractCredentialFromAuthError(error, 'google.com');
        if (credential) {
          try {
            isVerifyingSocialLoginRef.current = true;
            const result = await signInWithCredential(auth, credential);
            await completeExistingUserLogin(result.user);
          } catch (fallbackErr: unknown) {
            const fbErr = fallbackErr as AuthError;
            setAuthError(formatAuthErrorMessage(fbErr, 'Googleログインに失敗しました。'));
          }
        } else {
          setAuthError(formatAuthErrorMessage(error, 'Googleログインに失敗しました。'));
        }
      } else {
        setAuthError(formatAuthErrorMessage(error, 'Googleログインに失敗しました。'));
      }
    } finally {
      isVerifyingSocialLoginRef.current = false;
      if (auth.currentUser !== null) {
        setIsLoading(false);
      }
    }
  }, [rawFirebaseUser, completeExistingUserLogin]);

  /**
   * X (Twitter) アカウントでログイン / アカウント昇格
   */
  const loginWithTwitter = useCallback(async () => {
    if (!auth) {
      setAuthError('Firebaseが未設定です。設定ガイドを参照してください。');
      return;
    }

    setIsLoading(true);
    setAuthError(null);
    const provider = new TwitterAuthProvider();

    try {
      if (rawFirebaseUser && isUnlinkedOrAnonymousUser(rawFirebaseUser)) {
        // 匿名ユーザーまたは連携解除済みユーザーの場合はデータを保持したままアカウント連携（昇格）
        const result = await linkWithPopup(rawFirebaseUser, provider);
        const mapped = mapFirebaseUser(result.user);
        setRawFirebaseUser(result.user);
        setUser(mapped);
        await updateUserAuthMetaInFirestore(
          result.user.uid,
          {
            isAnonymous: mapped.isAnonymous,
            providerId: mapped.providerId,
          },
          { fallbackProgress: loadSameUserLocalProgress() }
        );
      } else {
        isVerifyingSocialLoginRef.current = true;
        const result = await signInWithPopup(auth, provider);
        await completeExistingUserLogin(result.user);
      }
    } catch (err: unknown) {
      const error = err as AuthError;
      if (error.code === 'auth/credential-already-in-use') {
        // 2回目の signInWithPopup ではなく、取得済みクレデンシャルによる signInWithCredential で復帰する
        const credential = extractCredentialFromAuthError(error, 'twitter.com');
        if (credential) {
          try {
            isVerifyingSocialLoginRef.current = true;
            const result = await signInWithCredential(auth, credential);
            await completeExistingUserLogin(result.user);
          } catch (fallbackErr: unknown) {
            const fbErr = fallbackErr as AuthError;
            setAuthError(formatAuthErrorMessage(fbErr, 'X (Twitter) ログインに失敗しました。'));
          }
        } else {
          setAuthError(formatAuthErrorMessage(error, 'X (Twitter) ログインに失敗しました。'));
        }
      } else {
        setAuthError(formatAuthErrorMessage(error, 'X (Twitter) ログインに失敗しました。'));
      }
    } finally {
      isVerifyingSocialLoginRef.current = false;
      if (auth.currentUser !== null) {
        setIsLoading(false);
      }
    }
  }, [rawFirebaseUser, completeExistingUserLogin]);

  /**
   * アカウント連携の解除（アンリンク）
   * 現在の UID および育成データ（愛馬・学習進捗）を維持したまま、未連携（ゲスト）状態に戻す
   */
  const unlinkAccount = useCallback(async () => {
    if (!auth || !rawFirebaseUser) return;

    setIsLoading(true);
    setAuthError(null);

    try {
      const targetProviders = rawFirebaseUser.providerData
        .map((p) => p.providerId)
        .filter((id) => id.includes('google') || id.includes('twitter'));

      if (
        targetProviders.length === 0 &&
        user &&
        !user.isAnonymous &&
        user.providerId !== 'anonymous' &&
        user.providerId !== 'offline'
      ) {
        targetProviders.push(user.providerId);
      }

      let updatedUser: User = rawFirebaseUser;
      for (const providerId of targetProviders) {
        updatedUser = await unlink(updatedUser, providerId);
      }

      // クライアント側のプロバイダ状態およびIDトークンを最新化し、直後の再連携時の状態競合を防止する
      await refreshUnlinkedUserState(updatedUser);
      const currentUser = auth.currentUser ?? updatedUser;

      const mapped = mapFirebaseUser(currentUser);
      setRawFirebaseUser(currentUser);
      setUser(mapped);

      await updateUserAuthMetaInFirestore(
        currentUser.uid,
        {
          isAnonymous: true,
          providerId: 'anonymous',
        },
        { fallbackProgress: loadSameUserLocalProgress() }
      );
    } catch (err: unknown) {
      const error = err as AuthError;
      if (error.code === 'auth/requires-recent-login') {
        setAuthError('セキュリティ保護のため、一度ログインし直してから連携解除を行ってください。');
      } else {
        setAuthError(error.message || 'アカウント連携の解除に失敗しました。');
      }
    } finally {
      setIsLoading(false);
    }
  }, [rawFirebaseUser, user]);

  /**
   * ログアウト
   */
  const handleSignOut = useCallback(async (): Promise<void> => {
    if (!auth) return;
    setIsLoading(true);
    setAuthError(null);
    try {
      clearLocalSessionStorage();
      await signOut(auth);
      // onAuthStateChanged(null) 側で新規匿名ゲスト発行完了後に isLoading を解除する
      if (auth.currentUser !== null) {
        setIsLoading(false);
      }
    } catch (err: unknown) {
      const error = err as AuthError;
      setAuthError(error.message || 'ログアウトに失敗しました。');
      setIsLoading(false);
    }
  }, []);

  /**
   * 別端末での退会やリロード後にクラウド上で isDeleted: true が検知された際、強制サインアウトさせる
   */
  const forceSignOutDeletedAccount = useCallback(async (): Promise<void> => {
    if (!auth || isDeletingAccountRef.current || isVerifyingSocialLoginRef.current) return;
    setAuthError(DELETED_ACCOUNT_LOGIN_ERROR_MESSAGE);
    setIsLoading(true);
    clearLocalSessionStorage();
    try {
      await signOut(auth);
      if (auth.currentUser !== null) {
        setIsLoading(false);
      }
    } catch {
      setIsLoading(false);
    }
  }, []);

  /**
   * 退会処理（論理削除＋サインアウト）
   */
  const deleteAccount = useCallback(async (): Promise<void> => {
    setIsLoading(true);
    setAuthError(null);

    if (rawFirebaseUser) {
      isDeletingAccountRef.current = true;
      try {
        const outcome = await executeAccountDeletion(rawFirebaseUser.uid);
        if (!outcome.ok) {
          setAuthError(outcome.errorMessage);
          setIsLoading(false);
          return;
        }
        if (!auth || auth.currentUser !== null) {
          setIsLoading(false);
        }
      } finally {
        isDeletingAccountRef.current = false;
      }
    } else {
      clearLocalSessionStorage();
      const localUid = getOrCreateLocalGuestUid();
      setUser({
        uid: localUid,
        isAnonymous: true,
        displayName: 'ゲスト馬主',
        email: null,
        photoURL: null,
        providerId: 'anonymous',
      });
      setIsLoading(false);
    }
  }, [rawFirebaseUser]);

  return {
    user,
    rawFirebaseUser,
    isLoading,
    authError,
    loginWithGoogle,
    loginWithTwitter,
    unlinkAccount,
    signOut: handleSignOut,
    deleteAccount,
    forceSignOutDeletedAccount,
    clearError: () => setAuthError(null),
  };
}
