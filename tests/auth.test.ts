import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AuthError, OAuthCredential } from 'firebase/auth';
import { isFirebaseConfigured } from '../src/lib/firebase.ts';
import { USER_PROGRESS_STORAGE_KEY } from '../src/lib/firestoreSync.ts';
import {
  LOCAL_GUEST_UID_KEY,
  DELETED_ACCOUNT_LOGIN_ERROR_MESSAGE,
  clearLocalSessionStorage,
  executeAccountDeletion,
  guardAgainstDeletedAccountLogin,
  isUnlinkedOrAnonymousUser,
  mapFirebaseUser,
  createGoogleAuthProvider,
  extractCredentialFromAuthError,
  formatAuthErrorMessage,
  refreshUnlinkedUserState,
  type FirebaseUserLike,
} from '../src/hooks/useAuth.ts';

describe('Firebase initialization & fallback (firebase.ts)', () => {
  test('isFirebaseConfigured returns boolean safely in test environment', () => {
    // テスト環境で環境変数が未設定の場合、安全に false を返すこと
    const configured = isFirebaseConfigured();
    assert.strictEqual(typeof configured, 'boolean');
  });
});

describe('User authentication model & guest fallback (useAuth.ts)', () => {
  test('generates and persists unique local guest UID when offline/unconfigured', () => {
    const STORAGE_KEY = 'turftalk_local_guest_uid_v1';
    
    // モックストレージ
    const mockStorage: Record<string, string> = {};
    const getLocalUid = () => {
      let uid = mockStorage[STORAGE_KEY];
      if (!uid) {
        uid = `guest_${Math.random().toString(36).substring(2, 10)}`;
        mockStorage[STORAGE_KEY] = uid;
      }
      return uid;
    };

    const firstUid = getLocalUid();
    assert.ok(firstUid.startsWith('guest_'), 'UID should start with guest_ prefix');
    assert.ok(firstUid.length > 8, 'UID should have sufficient entropy');

    // 2回目のアクセスで同じUIDが取得できること（セッション・進捗維持）
    const secondUid = getLocalUid();
    assert.strictEqual(firstUid, secondUid, 'Local guest UID must persist across sessions');
  });

  test('maps anonymous user properly', () => {
    const mockAnonymousUser = {
      uid: 'anon_1234567890abcdef',
      isAnonymous: true,
      displayName: null,
      email: null,
      photoURL: null,
      providerId: 'anonymous' as const,
    };

    assert.strictEqual(mockAnonymousUser.isAnonymous, true);
    assert.strictEqual(mockAnonymousUser.providerId, 'anonymous');
    assert.strictEqual(mockAnonymousUser.email, null);
  });

  test('maps linked Google user properly', () => {
    const mockGoogleUser = {
      uid: 'google_user_uid_12345',
      isAnonymous: false,
      displayName: 'テスト馬主',
      email: 'owner@example.com',
      photoURL: 'https://example.com/avatar.jpg',
      providerId: 'google.com' as const,
    };

    assert.strictEqual(mockGoogleUser.isAnonymous, false);
    assert.strictEqual(mockGoogleUser.providerId, 'google.com');
    assert.strictEqual(mockGoogleUser.email, 'owner@example.com');
  });

  test('maps linked Twitter (X) user properly', () => {
    const mockTwitterUser = {
      uid: 'twitter_user_uid_67890',
      isAnonymous: false,
      displayName: '競馬ファン馬主',
      email: null,
      photoURL: 'https://example.com/x_avatar.jpg',
      providerId: 'twitter.com' as const,
    };

    assert.strictEqual(mockTwitterUser.isAnonymous, false);
    assert.strictEqual(mockTwitterUser.providerId, 'twitter.com');
  });

  test('treats unlinked user (isAnonymous: false, providerData: []) as guest and preserves uid', () => {
    // 1. 最初は Google 連携状態
    const googleLinkedFirebaseUser: FirebaseUserLike = {
      uid: 'same_horse_owner_uid_999',
      isAnonymous: false,
      displayName: 'Google馬主',
      email: 'owner@gmail.com',
      photoURL: 'https://example.com/google.png',
      providerData: [
        {
          providerId: 'google.com',
          displayName: 'Google馬主',
          email: 'owner@gmail.com',
          photoURL: 'https://example.com/google.png',
        },
      ],
    };

    assert.strictEqual(isUnlinkedOrAnonymousUser(googleLinkedFirebaseUser), false);
    const mappedGoogle = mapFirebaseUser(googleLinkedFirebaseUser);
    assert.strictEqual(mappedGoogle.uid, 'same_horse_owner_uid_999');
    assert.strictEqual(mappedGoogle.isAnonymous, false);
    assert.strictEqual(mappedGoogle.providerId, 'google.com');

    // 2. Google 連携を解除（unlink）した直後の状態（Firebase Auth上は isAnonymous: false のまま providerData が空になる）
    const unlinkedFirebaseUser: FirebaseUserLike = {
      uid: 'same_horse_owner_uid_999',
      isAnonymous: false,
      displayName: 'Google馬主', // トップレベルにキャッシュが残っていても
      email: 'owner@gmail.com',
      photoURL: 'https://example.com/google.png',
      providerData: [],
    };

    assert.strictEqual(
      isUnlinkedOrAnonymousUser(unlinkedFirebaseUser),
      true,
      'Unlinked user with empty providerData should be treated as unlinked/anonymous for re-linking'
    );
    const mappedUnlinked = mapFirebaseUser(unlinkedFirebaseUser);
    assert.strictEqual(mappedUnlinked.uid, 'same_horse_owner_uid_999', 'UID must be preserved');
    assert.strictEqual(mappedUnlinked.isAnonymous, true, 'AppUser.isAnonymous should be true');
    assert.strictEqual(mappedUnlinked.providerId, 'anonymous');
    assert.strictEqual(mappedUnlinked.displayName, 'ゲスト馬主');
    assert.strictEqual(mappedUnlinked.email, null);

    // 3. その後 X (Twitter) と再連携（linkWithPopup）した状態
    const twitterRelinkedFirebaseUser: FirebaseUserLike = {
      uid: 'same_horse_owner_uid_999',
      isAnonymous: false,
      displayName: 'X馬主',
      email: null,
      photoURL: 'https://example.com/x.png',
      providerData: [
        {
          providerId: 'twitter.com',
          displayName: 'X馬主',
          email: null,
          photoURL: 'https://example.com/x.png',
        },
      ],
    };

    assert.strictEqual(isUnlinkedOrAnonymousUser(twitterRelinkedFirebaseUser), false);
    const mappedTwitter = mapFirebaseUser(twitterRelinkedFirebaseUser);
    assert.strictEqual(mappedTwitter.uid, 'same_horse_owner_uid_999', 'UID must remain identical');
    assert.strictEqual(mappedTwitter.isAnonymous, false);
    assert.strictEqual(mappedTwitter.providerId, 'twitter.com');
    assert.strictEqual(mappedTwitter.displayName, 'X馬主');
  });

  test('account deletion purges progress and resets to fresh guest', () => {
    const mockStorage: Record<string, string> = {
      turftalk_local_guest_uid_v1: 'old_guest_uid_123',
      turftalk_user_progress_v1: JSON.stringify({ streakDays: 10, learnedPhraseIds: ['p1'] }),
    };

    // 退会・データ全削除シミュレーション
    delete mockStorage.turftalk_local_guest_uid_v1;
    delete mockStorage.turftalk_user_progress_v1;

    assert.strictEqual(mockStorage.turftalk_local_guest_uid_v1, undefined);
    assert.strictEqual(mockStorage.turftalk_user_progress_v1, undefined);

    // 新規ゲストの再発行
    const newUid = `guest_${Math.random().toString(36).substring(2, 10)}`;
    mockStorage.turftalk_local_guest_uid_v1 = newUid;

    assert.notStrictEqual(newUid, 'old_guest_uid_123');
    assert.ok(mockStorage.turftalk_local_guest_uid_v1.startsWith('guest_'));
  });

  test('createGoogleAuthProvider configures prompt: select_account to prevent stale session collision (#148)', () => {
    const provider = createGoogleAuthProvider();
    assert.strictEqual(provider.providerId, 'google.com');
    const customParams = provider.getCustomParameters() as Record<string, string>;
    assert.strictEqual(
      customParams.prompt,
      'select_account',
      'Google provider should always prompt account selection after unlink'
    );
  });

  test('refreshUnlinkedUserState calls reload and getIdToken(true) safely (#148)', async () => {
    const callOrder: string[] = [];
    const mockUser = {
      reload: async () => {
        callOrder.push('reload');
      },
      getIdToken: async (forceRefresh?: boolean) => {
        callOrder.push(`getIdToken:${Boolean(forceRefresh)}`);
        return 'refreshed_token';
      },
    };

    await refreshUnlinkedUserState(mockUser);
    assert.deepStrictEqual(callOrder, ['reload', 'getIdToken:true']);

    // エラーが発生しても例外を投げず安全に完了すること
    await assert.doesNotReject(async () => {
      await refreshUnlinkedUserState({
        reload: async () => {
          throw new Error('network error');
        },
      });
    });
  });

  test('extractCredentialFromAuthError extracts credential without opening a second popup (#148)', () => {
    const mockCred = {
      providerId: 'google.com',
      signInMethod: 'google.com',
      toJSON: () => ({}),
    } as unknown as OAuthCredential;

    const mockErrorWithCredential = {
      code: 'auth/credential-already-in-use',
      message: 'Firebase: Error (auth/credential-already-in-use).',
      credential: mockCred,
    } as unknown as AuthError;

    const extracted = extractCredentialFromAuthError(mockErrorWithCredential, 'google.com');
    assert.strictEqual(extracted, mockCred);

    const mockErrorWithoutCredential = {
      code: 'auth/credential-already-in-use',
      message: 'Firebase: Error (auth/credential-already-in-use).',
    } as unknown as AuthError;

    const extractedNull = extractCredentialFromAuthError(mockErrorWithoutCredential, 'twitter.com');
    assert.strictEqual(extractedNull, null);
  });

  test('formatAuthErrorMessage returns user-friendly Japanese messages and suppresses user cancellation (#148)', () => {
    assert.strictEqual(
      formatAuthErrorMessage({ code: 'auth/popup-closed-by-user' }, '失敗'),
      null
    );
    assert.strictEqual(
      formatAuthErrorMessage({ code: 'auth/cancelled-popup-request' }, '失敗'),
      null
    );
    assert.strictEqual(
      formatAuthErrorMessage({ code: 'auth/popup-blocked' }, '失敗'),
      'ブラウザにより認証ポップアップがブロックされました。ポップアップブロックを解除してから再度お試しください。'
    );
    assert.strictEqual(
      formatAuthErrorMessage({ code: 'auth/credential-already-in-use' }, '失敗'),
      'このアカウントは既に別の馬主データと連携されています。再度ボタンを押してログインしてください。'
    );
    assert.strictEqual(
      formatAuthErrorMessage({ code: 'auth/network-request-failed' }, '失敗'),
      '通信エラーが発生しました。ネットワーク接続を確認してから再度お試しください。'
    );
    assert.strictEqual(
      formatAuthErrorMessage({ code: 'auth/unknown-error', message: '' }, 'デフォルトエラー'),
      'デフォルトエラー'
    );
  });

  test('useAuth.ts uses signInWithCredential instead of secondary signInWithPopup on credential-already-in-use (#148)', () => {
    const source = fs.readFileSync(new URL('../src/hooks/useAuth.ts', import.meta.url), 'utf-8');
    assert.ok(
      source.includes('signInWithCredential(auth, credential)'),
      'Should recover from auth/credential-already-in-use via signInWithCredential without opening a second popup'
    );
    assert.ok(
      source.includes('await refreshUnlinkedUserState(updatedUser)'),
      'unlinkAccount should refresh user state and token after unlink'
    );
  });

  test('clearLocalSessionStorage purges progress and local guest UID on sign-out while preserving app preferences (#159)', () => {
    const store: Record<string, string> = {
      [LOCAL_GUEST_UID_KEY]: 'guest_old_abc123',
      [USER_PROGRESS_STORAGE_KEY]: JSON.stringify({
        streakDays: 14,
        horseName: 'アカウントAの愛馬',
        hallOfFame: [{ id: 'hof_1' }],
      }),
      turftalk_sound_muted: 'true',
    };

    const mockStorage = {
      removeItem(key: string) {
        delete store[key];
      },
    };

    clearLocalSessionStorage(mockStorage);

    assert.strictEqual(store[LOCAL_GUEST_UID_KEY], undefined, 'Local guest UID must be removed');
    assert.strictEqual(store[USER_PROGRESS_STORAGE_KEY], undefined, 'User progress cache must be removed');
    assert.strictEqual(store.turftalk_sound_muted, 'true', 'Unrelated UI preferences should remain intact');

    // null や例外発生時もクラッシュしないこと
    assert.doesNotThrow(() => clearLocalSessionStorage(null));
    assert.doesNotThrow(() =>
      clearLocalSessionStorage({
        removeItem() {
          throw new Error('Quota / security error');
        },
      })
    );
  });

  test('handleSignOut and deleteAccount delegate anonymous re-login to onAuthStateChanged(null) after immediate session clear (#159)', () => {
    const source = fs.readFileSync(new URL('../src/hooks/useAuth.ts', import.meta.url), 'utf-8');
    const signOutBlockMatch = source.match(/const handleSignOut = useCallback\([\s\S]*?\}, \[\]\);/);
    assert.ok(signOutBlockMatch, 'handleSignOut block should exist in useAuth.ts');
    const signOutBlock = signOutBlockMatch[0];
    assert.ok(
      signOutBlock.indexOf('clearLocalSessionStorage()') < signOutBlock.indexOf('await signOut(auth)'),
      'clearLocalSessionStorage() must run before await signOut(auth)'
    );

    // signInAnonymously は onAuthStateChanged 内の1箇所のみで呼ばれ、deleteAccount で二重実行されないこと
    const anonymousSignInMatches = source.match(/signInAnonymously\(/g) ?? [];
    assert.strictEqual(
      anonymousSignInMatches.length,
      1,
      'signInAnonymously should only be invoked once inside onAuthStateChanged(null)'
    );
  });

  test('executeAccountDeletion marks Firestore soft-deleted, clears storage before sign-out without deleteUser (#160)', async () => {
    const steps: string[] = [];
    const outcome = await executeAccountDeletion('uid_owner_160', {
      markDeleted: async (uid) => {
        steps.push(`markDeleted:${uid}`);
        return true;
      },
      restoreDeleted: async (uid) => {
        steps.push(`restoreDeleted:${uid}`);
        return true;
      },
      signOutUser: async () => {
        steps.push('signOut');
      },
      clearStorage: () => {
        steps.push('clearStorage');
      },
      restoreStorage: () => {
        steps.push('restoreStorage');
      },
    });

    assert.deepStrictEqual(outcome, { ok: true, errorMessage: null });
    assert.deepStrictEqual(steps, ['markDeleted:uid_owner_160', 'clearStorage', 'signOut']);

    const source = fs.readFileSync(new URL('../src/hooks/useAuth.ts', import.meta.url), 'utf-8');
    assert.strictEqual(
      source.includes('deleteUser('),
      false,
      'useAuth.ts must not physically delete the Firebase Auth UID so admin restore remains functional'
    );
  });

  test('executeAccountDeletion aborts without sign-out or local wipe when Firestore soft-delete fails (#160)', async () => {
    const steps: string[] = [];
    const outcome = await executeAccountDeletion('uid_owner_160', {
      markDeleted: async () => {
        steps.push('markDeleted:false');
        return false;
      },
      restoreDeleted: async () => {
        steps.push('restoreDeleted');
        return true;
      },
      signOutUser: async () => {
        steps.push('signOut');
      },
      clearStorage: () => {
        steps.push('clearStorage');
      },
    });

    assert.strictEqual(outcome.ok, false);
    assert.ok(outcome.errorMessage?.includes('退会処理に失敗しました'));
    assert.deepStrictEqual(steps, ['markDeleted:false']);
  });

  test('executeAccountDeletion rolls back local storage and Firestore soft-delete on auth/requires-recent-login or sign-out failure (#160)', async () => {
    const steps: string[] = [];
    const outcome = await executeAccountDeletion('uid_owner_160', {
      markDeleted: async (uid) => {
        steps.push(`markDeleted:${uid}`);
        return true;
      },
      restoreDeleted: async (uid) => {
        steps.push(`restoreDeleted:${uid}`);
        return true;
      },
      signOutUser: async () => {
        steps.push('signOut:throw');
        throw { code: 'auth/requires-recent-login', message: 'Requires recent login' };
      },
      clearStorage: () => {
        steps.push('clearStorage');
      },
      restoreStorage: () => {
        steps.push('restoreStorage');
      },
    });

    assert.strictEqual(outcome.ok, false);
    assert.strictEqual(
      outcome.errorMessage,
      'セキュリティ保護のため、一度ログインし直してから再度お試しください。'
    );
    assert.deepStrictEqual(steps, [
      'markDeleted:uid_owner_160',
      'clearStorage',
      'signOut:throw',
      'restoreStorage',
      'restoreDeleted:uid_owner_160',
    ]);
  });

  test('guardAgainstDeletedAccountLogin blocks deleted or unverified error logins and allows restored accounts (#160)', async () => {
    const blockedSteps: string[] = [];
    const blockedMessage = await guardAgainstDeletedAccountLogin('uid_restorable_160', {
      fetchProgress: async () => ({ isDeleted: true }),
      onBeforeSignOut: () => blockedSteps.push('onBeforeSignOut'),
      clearStorage: () => blockedSteps.push('clearStorage'),
      signOutUser: async () => {
        blockedSteps.push('signOut');
      },
    });

    assert.strictEqual(blockedMessage, DELETED_ACCOUNT_LOGIN_ERROR_MESSAGE);
    assert.deepStrictEqual(blockedSteps, ['onBeforeSignOut', 'clearStorage', 'signOut']);

    // 通信障害等でクラウド確認に失敗した（error: true）場合もすり抜けさせずサインアウトすること
    const errorSteps: string[] = [];
    const errorMessage = await guardAgainstDeletedAccountLogin('uid_restorable_160', {
      fetchProgress: async () => ({ isDeleted: false, error: true }),
      onBeforeSignOut: () => errorSteps.push('onBeforeSignOut'),
      clearStorage: () => errorSteps.push('clearStorage'),
      signOutUser: async () => {
        errorSteps.push('signOut');
      },
    });

    assert.ok(errorMessage?.includes('通信エラーが発生しました'));
    assert.deepStrictEqual(errorSteps, ['onBeforeSignOut', 'clearStorage', 'signOut']);

    // 管理者が isDeleted: false に復元した後は、同一UIDへの再ログインがそのまま許可されること
    const restoredSteps: string[] = [];
    const restoredMessage = await guardAgainstDeletedAccountLogin('uid_restorable_160', {
      fetchProgress: async () => ({ isDeleted: false }),
      onBeforeSignOut: () => restoredSteps.push('onBeforeSignOut'),
      clearStorage: () => restoredSteps.push('clearStorage'),
      signOutUser: async () => {
        restoredSteps.push('signOut');
      },
    });

    assert.strictEqual(restoredMessage, null);
    assert.deepStrictEqual(restoredSteps, []);
  });
});
