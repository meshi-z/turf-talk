import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateUserSummary,
  createCloudSyncLifecycleController,
  fetchUserProgressFromFirestore,
  isUntouchedInitialProgress,
  saveUserProgressToFirestore,
  shouldDeferInitialGuestCloudCreate,
  subscribeUserProgressFromFirestore,
  markAccountDeletedInFirestore,
  restoreAccountInFirestore,
  updateUserAuthMetaInFirestore,
  shouldSyncUserAuthMeta,
  normalizeUserProgress,
  shouldSkipCloudSave,
  createInitialUserProgress,
  shouldResetProgressForUserSwitch,
  type CloudProgressResult,
} from '../src/lib/firestoreSync.ts';
import type { UserProgress } from '../src/types/index.ts';

describe('Firestore summary calculations (calculateUserSummary)', () => {
  const baseProgress: UserProgress = {
    lastTrainingDate: '2026-11-08',
    streakDays: 7,
    condition: 'up',
    horseName: 'ターフスター',
    horseWeight: 480,
    completedToday: true,
    learnedPhraseIds: ['p1', 'p2', 'p3'], // 3問
    lapCount: 1,
    todayPhraseIds: ['p1', 'p2', 'p3'],
    todayWoodchipPhraseIds: [],
    completedCoursesToday: ['uphill'],
    weekdayTrainingDays: 4,
    carrotCount: 2,
    lastCarrotUsedDate: null,
    currentWeekMonday: '2026-11-02',
    lastRaceWeekMonday: null,
    hasCompletedWeeklyRace: false,
    careerHorse: {
      generation: 1,
      name: 'サクラサイレンス',
      color: 'chestnut',
      routeId: 'classic',
      currentWeek: 3,
      weight: 480,
      hasTrained: true,
      raceHistory: [
        { week: 1, raceName: '新馬戦', placementText: '1着', score: 5 },
        { week: 2, raceName: '弥生賞', placementText: '2着', score: 4 },
      ],
      learnedPhraseIdsInCareer: ['p1', 'p2'],
    },
    hallOfFame: [
      {
        id: 'hof_001',
        generation: 1,
        name: 'レジェンドスター',
        color: 'white',
        routeId: 'classic',
        routeName: '王道クラシック三冠',
        retiredDate: '2026-10-20',
        wins: 3,
        totalRaces: 4,
        titles: ['日本ダービー制覇'],
        learnedCount: 15,
        titleName: '白銀の怪物',
        raceHistory: [],
      },
    ],
    bookmarkedPhraseIds: ['p1'],
    phrasePartners: {},
  };

  test('accurately calculates learnedCount and progressPercent for 120 total questions', () => {
    // 3問消化 / 120問 = 2.5%
    const summary = calculateUserSummary(baseProgress);
    assert.strictEqual(summary.learnedCount, 3);
    assert.strictEqual(summary.progressPercent, 2.5);

    // 60問消化 / 120問 = 50.0%
    const halfProgress = {
      ...baseProgress,
      learnedPhraseIds: Array.from({ length: 60 }, (_, i) => `p_${i}`),
    };
    const halfSummary = calculateUserSummary(halfProgress);
    assert.strictEqual(halfSummary.learnedCount, 60);
    assert.strictEqual(halfSummary.progressPercent, 50.0);

    // 120問全消化 / 120問 = 100.0%
    const fullProgress = {
      ...baseProgress,
      learnedPhraseIds: Array.from({ length: 130 }, (_, i) => `p_${i}`), // 120超でも上限100%
    };
    const fullSummary = calculateUserSummary(fullProgress);
    assert.strictEqual(fullSummary.progressPercent, 100);

    // 後から問題が追加されて全150問になった場合: 120問習得時は 80.0% として正確に算出されること
    const progressWith120 = {
      ...baseProgress,
      learnedPhraseIds: Array.from({ length: 120 }, (_, i) => `p_${i}`),
    };
    const expandedSummary = calculateUserSummary(progressWith120, 150);
    assert.strictEqual(expandedSummary.learnedCount, 120);
    assert.strictEqual(expandedSummary.progressPercent, 80.0);

    // validPhraseIds 指定時: 非公開化された旧クラウドIDを除外して有効マスターのみをカウントすること
    const validIds = new Set(['p_0', 'p_1', 'p_2', 'p_3']);
    const filteredSummary = calculateUserSummary(
      {
        ...baseProgress,
        learnedPhraseIds: ['p_0', 'p_1', 'unpublished_old_cloud_id'],
      },
      { totalQuestionCount: 4, validPhraseIds: validIds }
    );
    assert.strictEqual(filteredSummary.learnedCount, 2);
    assert.strictEqual(filteredSummary.progressPercent, 50.0);
  });

  test('extracts career horse status, race wins, and hall of fame count', () => {
    const summary = calculateUserSummary(baseProgress);
    assert.strictEqual(summary.currentHorseName, 'サクラサイレンス');
    assert.strictEqual(summary.currentHorseRoute, 'classic');
    assert.strictEqual(summary.currentHorseWeek, 3);
    assert.strictEqual(summary.totalRaceWins, 4); // 現役1勝 + 殿堂入り3勝 = 4勝
    assert.strictEqual(summary.totalHallOfFameCount, 1); // 殿堂入り1頭
    assert.strictEqual(summary.streakDays, 7);
    assert.strictEqual(summary.carrotCount, 2);
  });

  test('falls back gracefully when careerHorse is missing or empty', () => {
    const emptyProgress = {
      ...baseProgress,
      careerHorse: null as unknown as UserProgress['careerHorse'],
      hallOfFame: [],
      learnedPhraseIds: [],
    };
    const summary = calculateUserSummary(emptyProgress);
    assert.strictEqual(summary.currentHorseName, 'ターフスター');
    assert.strictEqual(summary.currentHorseRoute, 'classic');
    assert.strictEqual(summary.currentHorseWeek, 1);
    assert.strictEqual(summary.totalRaceWins, 0);
    assert.strictEqual(summary.totalHallOfFameCount, 0);
  });
});

describe('Firestore soft delete & offline safety (firestoreSync.ts)', () => {
  test('unconfigured Firebase returns safe fallback without throwing', async () => {
    const result = await fetchUserProgressFromFirestore('test_uid');
    assert.strictEqual(result.progress, null);
    assert.strictEqual(result.isDeleted, false);

    const saveSuccess = await saveUserProgressToFirestore('test_uid', {} as UserProgress);
    assert.strictEqual(saveSuccess, false);

    const deleteSuccess = await markAccountDeletedInFirestore('test_uid');
    assert.strictEqual(deleteSuccess, false);

    const restoreSuccess = await restoreAccountInFirestore('test_uid');
    assert.strictEqual(restoreSuccess, false);

    const metaUpdateSuccess = await updateUserAuthMetaInFirestore('test_uid', {
      isAnonymous: true,
      providerId: 'anonymous',
    });
    assert.strictEqual(metaUpdateSuccess, false);

    const unsubscribe = subscribeUserProgressFromFirestore('test_uid', () => {});
    assert.strictEqual(typeof unsubscribe, 'function');
    assert.doesNotThrow(() => unsubscribe());
  });
});

describe('Multi-device sync guard & cloud normalization (Issue #137)', () => {
  test('shouldSkipCloudSave blocks saves before initial sync or when state matches cloud snapshot', () => {
    // 1. 未ログイン / userId 未確定時はスキップ
    assert.strictEqual(
      shouldSkipCloudSave({
        userId: null,
        syncedUserId: null,
        currentSerialized: '{"horseName":"エー"}',
        lastSyncedSerialized: null,
      }),
      true
    );

    // 2. 初回クラウド同期完了前（syncedUserId !== userId）は古いローカルデータの上書きを防止するためスキップ
    assert.strictEqual(
      shouldSkipCloudSave({
        userId: 'user_123',
        syncedUserId: null,
        currentSerialized: '{"horseName":"エー"}',
        lastSyncedSerialized: null,
      }),
      true
    );

    // 3. 別アカウントへ切り替えた直後（syncedUserId が旧UIDのまま）もスキップ
    assert.strictEqual(
      shouldSkipCloudSave({
        userId: 'user_linked_456',
        syncedUserId: 'guest_123',
        currentSerialized: '{"horseName":"エー"}',
        lastSyncedSerialized: '{"horseName":"エー"}',
      }),
      true
    );

    // 4. クラウドから最新データ（「ビー」）を受信してローカル反映した直後は同一データ書き戻しをスキップ
    assert.strictEqual(
      shouldSkipCloudSave({
        userId: 'user_123',
        syncedUserId: 'user_123',
        currentSerialized: '{"horseName":"ビー","hasTrained":true}',
        lastSyncedSerialized: '{"horseName":"ビー","hasTrained":true}',
      }),
      true
    );

    // 5. 初回同期完了後にユーザーがローカルで新しい操作（調教完了等）を行った場合は保存を実行（false）
    assert.strictEqual(
      shouldSkipCloudSave({
        userId: 'user_123',
        syncedUserId: 'user_123',
        currentSerialized: '{"horseName":"ビー","hasTrained":true,"streakDays":2}',
        lastSyncedSerialized: '{"horseName":"ビー","hasTrained":true,"streakDays":1}',
      }),
      false
    );

    // 6. 退会済み（isAccountDeleted: true）ドキュメントに対しては初期値による上書き保存を常にブロック（#160）
    assert.strictEqual(
      shouldSkipCloudSave({
        userId: 'user_deleted_160',
        syncedUserId: 'user_deleted_160',
        currentSerialized: '{"horseName":"ターフスター","streakDays":0}',
        lastSyncedSerialized: '{"horseName":"旧愛馬","streakDays":30}',
        isAccountDeleted: true,
      }),
      true
    );
  });

  test('normalizeUserProgress reconciles multi-device horse name and training lock state from cloud', () => {
    const today = '2026-11-15';

    // 端末Aの古い未調教ローカル状態（馬名「エー」、未調教）
    const deviceAStaleProgress = normalizeUserProgress(
      {
        lastTrainingDate: null,
        horseName: 'エー',
        completedToday: false,
        careerHorse: {
          generation: 1,
          name: 'エー',
          color: '鹿毛',
          routeId: 'classic-colt',
          currentWeek: 1,
          weight: 500,
          hasTrained: false,
          raceHistory: [],
          learnedPhraseIdsInCareer: [],
        },
      },
      undefined,
      today
    );
    assert.strictEqual(deviceAStaleProgress.careerHorse.name, 'エー');
    assert.strictEqual(deviceAStaleProgress.careerHorse.hasTrained, false);
    assert.strictEqual(deviceAStaleProgress.completedToday, false);

    // 端末Bで馬名を「ビー」に変更し、調教を完了して確定したクラウド状態
    const deviceBConfirmedCloudData: Partial<UserProgress> = {
      lastTrainingDate: today,
      streakDays: 1,
      condition: 'flat',
      horseName: 'ビー',
      horseWeight: 496,
      completedToday: true,
      learnedPhraseIds: ['p1', 'p2', 'p3'],
      todayPhraseIds: ['p1', 'p2', 'p3'],
      completedCoursesToday: ['uphill'],
      weekdayTrainingDays: 1,
      currentWeekMonday: '2026-11-09',
      careerHorse: {
        generation: 1,
        name: 'ビー',
        color: '栗毛',
        routeId: 'classic-colt',
        currentWeek: 1,
        weight: 496,
        hasTrained: true,
        raceHistory: [],
        learnedPhraseIdsInCareer: ['p1', 'p2', 'p3'],
      },
    };

    // 端末Aに戻った際（onSnapshot / visibilitychange）にクラウドデータを正規化・適用
    const syncedOnDeviceA = normalizeUserProgress(deviceBConfirmedCloudData, deviceAStaleProgress, today);

    assert.strictEqual(syncedOnDeviceA.horseName, 'ビー');
    assert.strictEqual(syncedOnDeviceA.careerHorse.name, 'ビー');
    assert.strictEqual(syncedOnDeviceA.careerHorse.color, '栗毛');
    assert.strictEqual(syncedOnDeviceA.careerHorse.hasTrained, true);
    assert.strictEqual(syncedOnDeviceA.completedToday, true);
    assert.deepStrictEqual(syncedOnDeviceA.completedCoursesToday, ['uphill']);
    assert.deepStrictEqual(syncedOnDeviceA.learnedPhraseIds, ['p1', 'p2', 'p3']);
  });

  test('normalizeUserProgress restores wiped learnedPhraseIds from factual phrasePartners on lap >= 2 (Issue #158)', () => {
    const today = '2026-11-29';
    const partnersRecord = Object.fromEntries(
      Array.from({ length: 120 }, (_, i) => [
        `phrase-${String(i + 1).padStart(3, '0')}`,
        { generation: 1, name: 'ターフスター', color: '鹿毛' as const },
      ])
    );

    // 旧バグで120問制覇直後に learnedPhraseIds が空になり、2周目で2問だけ解いた状態のデータ
    const wipedProgress: Partial<UserProgress> = {
      lastTrainingDate: today,
      lapCount: 2,
      learnedPhraseIds: ['phrase-001', 'phrase-002'],
      phrasePartners: partnersRecord,
    };

    const restored = normalizeUserProgress(wipedProgress, undefined, today);
    assert.strictEqual(restored.lapCount, 2);
    assert.strictEqual(restored.learnedPhraseIds.length, 120, 'All 120 factual mastered IDs should be restored');
    assert.deepStrictEqual(
      restored.lapLearnedPhraseIds,
      ['phrase-001', 'phrase-002'],
      '2nd lap progress before migration should be preserved in lapLearnedPhraseIds'
    );

    // すでに全120問が learnedPhraseIds に保持されており lapLearnedPhraseIds のみ未設定の2周目データは、
    // 2周目が120問消化済みと誤認されないよう空配列 [] で初期化されること
    const fullMasteredWithoutLapField: Partial<UserProgress> = {
      lastTrainingDate: today,
      lapCount: 2,
      learnedPhraseIds: Array.from({ length: 120 }, (_, i) => `phrase-${String(i + 1).padStart(3, '0')}`),
    };
    const normalizedFull = normalizeUserProgress(fullMasteredWithoutLapField, undefined, today);
    assert.strictEqual(normalizedFull.lapCount, 2);
    assert.strictEqual(normalizedFull.learnedPhraseIds.length, 120);
    assert.deepStrictEqual(normalizedFull.lapLearnedPhraseIds, []);
  });
});

describe('Logout & account switch data isolation (Issue #159)', () => {
  test('shouldResetProgressForUserSwitch handles initial boot, same-UID link/unlink, null sign-out transition, and direct UID switch', () => {
    // 1. 初回ロード（未確定 -> 未確定 / 初回UID）ではローカル状態を消去しない
    assert.strictEqual(shouldResetProgressForUserSwitch(null, null), false);
    assert.strictEqual(shouldResetProgressForUserSwitch(null, undefined), false);
    assert.strictEqual(shouldResetProgressForUserSwitch(null, 'uid_account_a'), false);
    assert.strictEqual(shouldResetProgressForUserSwitch(undefined, 'uid_account_a'), false);

    // 2. 匿名ゲストからのアカウント昇格（linkWithPopup）や連携解除（unlink）は同一UIDのため維持
    assert.strictEqual(shouldResetProgressForUserSwitch('uid_same_guest', 'uid_same_guest'), false);

    // 3. ログアウト・退会直後の未ログイン遷移（uid_account_a -> null/undefined）は通信完了を待たず即時リセット
    assert.strictEqual(shouldResetProgressForUserSwitch('uid_account_a', null), true);
    assert.strictEqual(shouldResetProgressForUserSwitch('uid_account_a', undefined), true);
    // リセット後に ownerUserId が null へ戻った状態で新規匿名UIDが到着した際は、初期化済みデータをそのまま採用
    assert.strictEqual(shouldResetProgressForUserSwitch(null, 'uid_new_anon'), false);

    // 4. 直接別UIDへ遷移した場合（バッチ更新や signInWithCredential による別アカウント切り替え）も即時リセット
    assert.strictEqual(shouldResetProgressForUserSwitch('uid_account_a', 'uid_new_anon'), true);
    assert.strictEqual(shouldResetProgressForUserSwitch('uid_guest_temp', 'uid_account_b'), true);
  });

  test('createInitialUserProgress generates isolated clean state so previous user data never leaks to new guest cloud doc', () => {
    const freshA = createInitialUserProgress('2026-11-29');
    const freshB = createInitialUserProgress('2026-11-29');

    assert.strictEqual(freshA.streakDays, 0);
    assert.strictEqual(freshA.completedToday, false);
    assert.strictEqual(freshA.weekdayTrainingDays, 0);
    assert.strictEqual(freshA.carrotCount, 1);
    assert.strictEqual(freshA.currentWeekMonday, '2026-11-23');
    assert.strictEqual(freshA.careerHorse.generation, 1);
    assert.strictEqual(freshA.careerHorse.hasTrained, false);
    assert.deepStrictEqual(freshA.learnedPhraseIds, []);
    assert.deepStrictEqual(freshA.hallOfFame, []);
    assert.deepStrictEqual(freshA.bookmarkedPhraseIds, []);
    assert.deepStrictEqual(freshA.phrasePartners, {});

    // 参照が独立していること（ミューテーションによる汚染防止）
    freshA.learnedPhraseIds.push('p1');
    freshA.careerHorse.learnedPhraseIdsInCareer.push('p1');
    assert.deepStrictEqual(freshB.learnedPhraseIds, []);
    assert.deepStrictEqual(freshB.careerHorse.learnedPhraseIdsInCareer, []);

    // 新規匿名UIDへ初期クラウド保存されるサマリーが完全に初期値（0問・0勝・殿堂0頭）であること
    const summary = calculateUserSummary(freshB);
    assert.strictEqual(summary.learnedCount, 0);
    assert.strictEqual(summary.progressPercent, 0);
    assert.strictEqual(summary.streakDays, 0);
    assert.strictEqual(summary.totalRaceWins, 0);
    assert.strictEqual(summary.totalHallOfFameCount, 0);
  });
});

describe('Auth metadata & initial user document creation consistency (Issue #162)', () => {
  test('updateUserAuthMetaInFirestore initializes full valid user document when doc does not exist yet', async () => {
    let writtenUid: string | null = null;
    let writtenPayload: Record<string, unknown> | null = null;

    const ok = await updateUserAuthMetaInFirestore(
      'new_google_uid_162',
      { isAnonymous: false, providerId: 'google.com' },
      {
        isConfigured: () => true,
        readDoc: async () => ({ exists: false }),
        writeDoc: async (uid, payload) => {
          writtenUid = uid;
          writtenPayload = payload;
        },
        createTimestamp: () => 'SERVER_TS',
      }
    );

    assert.strictEqual(ok, true);
    assert.strictEqual(writtenUid, 'new_google_uid_162');
    assert.ok(writtenPayload !== null);
    const payload = writtenPayload as Record<string, unknown>;
    assert.strictEqual(payload.uid, 'new_google_uid_162');
    assert.strictEqual(payload.isAnonymous, false);
    assert.strictEqual(payload.providerId, 'google.com');
    assert.strictEqual(payload.createdAt, 'SERVER_TS');
    assert.strictEqual(typeof payload.carrotCount, 'number');
    assert.strictEqual(typeof payload.streakDays, 'number');
    assert.strictEqual(typeof payload.learnedCount, 'number');
    assert.strictEqual(typeof payload.currentHorseWeek, 'number');
    assert.strictEqual(typeof payload.progressPercent, 'number');
    assert.ok(payload.progressData && typeof payload.progressData === 'object');
  });

  test('updateUserAuthMetaInFirestore preserves fallback local progress when linking guest before initial cloud sync', async () => {
    const guestLocal = createInitialUserProgress('2026-12-05');
    guestLocal.learnedPhraseIds = ['p1', 'p2', 'p3'];
    guestLocal.streakDays = 2;

    let writtenPayload: Record<string, unknown> | null = null;
    const ok = await updateUserAuthMetaInFirestore(
      'same_guest_uid_162',
      { isAnonymous: false, providerId: 'twitter.com' },
      {
        fallbackProgress: guestLocal,
        isConfigured: () => true,
        readDoc: async () => ({ exists: false }),
        writeDoc: async (_uid, payload) => {
          writtenPayload = payload;
        },
        createTimestamp: () => 'SERVER_TS',
      }
    );

    assert.strictEqual(ok, true);
    const payload = writtenPayload as unknown as Record<string, unknown>;
    assert.strictEqual(payload.providerId, 'twitter.com');
    assert.strictEqual(payload.learnedCount, 3);
    const savedProgress = payload.progressData as UserProgress;
    assert.deepStrictEqual(savedProgress.learnedPhraseIds, ['p1', 'p2', 'p3']);
  });

  test('updateUserAuthMetaInFirestore updates only auth metadata when valid user document already exists', async () => {
    let writtenPayload: Record<string, unknown> | null = null;
    const existingProgress = createInitialUserProgress('2026-12-05');

    const ok = await updateUserAuthMetaInFirestore(
      'existing_uid_162',
      { isAnonymous: false, providerId: 'google.com' },
      {
        isConfigured: () => true,
        readDoc: async () => ({
          exists: true,
          data: {
            uid: 'existing_uid_162',
            carrotCount: 2,
            streakDays: 5,
            learnedCount: 12,
            currentHorseName: 'ターフスター',
            currentHorseRoute: 'classic-colt',
            currentHorseWeek: 2,
            totalRaceWins: 1,
            totalHallOfFameCount: 0,
            progressPercent: 10,
            progressData: existingProgress,
          },
        }),
        writeDoc: async (_uid, payload) => {
          writtenPayload = payload;
        },
        createTimestamp: () => 'SERVER_TS',
      }
    );

    assert.strictEqual(ok, true);
    assert.deepStrictEqual(writtenPayload, {
      uid: 'existing_uid_162',
      isAnonymous: false,
      providerId: 'google.com',
      updatedAt: 'SERVER_TS',
    });
  });

  test('markAccountDeletedInFirestore includes progressData fallback when deleting uninitialized user doc', async () => {
    let writtenPayload: Record<string, unknown> | null = null;
    let writtenMergeFields: string[] = [];

    const ok = await markAccountDeletedInFirestore('uninitialized_delete_uid', {
      isConfigured: () => true,
      readDoc: async () => ({ exists: false }),
      writeDoc: async (_uid, payload, mergeFields) => {
        writtenPayload = payload;
        writtenMergeFields = mergeFields;
      },
      createTimestamp: () => 'SERVER_TS',
    });

    assert.strictEqual(ok, true);
    const payload = writtenPayload as unknown as Record<string, unknown>;
    assert.strictEqual(payload.isDeleted, true);
    assert.strictEqual(typeof payload.carrotCount, 'number');
    assert.ok(payload.progressData && typeof payload.progressData === 'object');
    assert.ok(writtenMergeFields.includes('progressData'));
  });

  test('markAccountDeletedInFirestore preserves existing progressData on legacy incomplete user doc', async () => {
    let writtenPayload: Record<string, unknown> | null = null;
    const legacyProgress: Partial<UserProgress> = {
      lastTrainingDate: '2026-12-05',
      streakDays: 8,
      learnedPhraseIds: ['p1', 'p2', 'p3', 'p4'],
      carrotCount: 2,
    };

    const ok = await markAccountDeletedInFirestore('legacy_delete_uid', {
      isConfigured: () => true,
      readDoc: async () => ({
        exists: true,
        // totalHallOfFameCount 等が欠けた旧形式ドキュメント
        data: {
          uid: 'legacy_delete_uid',
          carrotCount: 2,
          progressData: legacyProgress,
        },
      }),
      writeDoc: async (_uid, payload) => {
        writtenPayload = payload;
      },
      createTimestamp: () => 'SERVER_TS',
    });

    assert.strictEqual(ok, true);
    const payload = writtenPayload as unknown as Record<string, unknown>;
    assert.strictEqual(payload.isDeleted, true);
    assert.strictEqual(payload.learnedCount, 4);
    const savedProgress = payload.progressData as UserProgress;
    assert.deepStrictEqual(savedProgress.learnedPhraseIds, ['p1', 'p2', 'p3', 'p4']);
  });

  test('normalizeUserProgress is idempotent on the same day after carrot rescue', () => {
    const today = '2026-12-05';
    const rawTwoDaysAgo: Partial<UserProgress> = {
      lastTrainingDate: '2026-12-03',
      streakDays: 10,
      carrotCount: 1,
      lastCarrotUsedDate: null,
    };

    const first = normalizeUserProgress(rawTwoDaysAgo, undefined, today);
    assert.strictEqual(first.streakDays, 10);
    assert.strictEqual(first.carrotCount, 0);
    assert.strictEqual(first.lastCarrotUsedDate, today);

    // 同日中に再正規化（リロード・クラウド連携等）しても連続記録が0に戻らないこと
    const second = normalizeUserProgress(first, undefined, today);
    assert.strictEqual(second.streakDays, 10);
    assert.strictEqual(second.carrotCount, 0);
    assert.strictEqual(second.lastCarrotUsedDate, today);
  });
});

describe('User registration timestamp (createdAt) & auth metadata persistence (Issue #163)', () => {
  test('saveUserProgressToFirestore writes createdAt and auth meta on initial create, skips redundant reads, and preserves createdAt on updates', async () => {
    const store = new Map<string, Record<string, unknown>>();
    const capturedCalls: Array<{
      payload: Record<string, unknown>;
      mergeFields: string[];
    }> = [];
    let readCount = 0;
    let tsCounter = 0;

    const deps = {
      isConfigured: () => true,
      readDoc: async (uid: string) => {
        readCount += 1;
        const doc = store.get(uid);
        return doc ? { exists: true, data: { ...doc } } : { exists: false };
      },
      writeDoc: async (uid: string, payload: Record<string, unknown>, mergeFields: string[]) => {
        capturedCalls.push({ payload: { ...payload }, mergeFields: [...mergeFields] });
        const prev = store.get(uid) ?? {};
        const next = { ...prev };
        for (const field of mergeFields) {
          next[field] = payload[field];
        }
        store.set(uid, next);
      },
      createTimestamp: () => {
        tsCounter += 1;
        return `SERVER_TS_${tsCounter}`;
      },
    };

    const initialProgress = createInitialUserProgress('2026-12-05');

    // 1. 新規ゲストの初回保存: createdAt が1度だけ付与され、isAnonymous: true / providerId: 'anonymous' が記録される
    const firstOk = await saveUserProgressToFirestore(
      'guest_uid_163',
      initialProgress,
      { isAnonymous: true, providerId: 'anonymous' },
      undefined,
      deps
    );
    assert.strictEqual(firstOk, true);
    assert.strictEqual(readCount, 1);
    assert.strictEqual(capturedCalls.length, 1);
    assert.ok(capturedCalls[0].mergeFields.includes('createdAt'));
    assert.strictEqual(capturedCalls[0].payload.createdAt, 'SERVER_TS_3');
    assert.strictEqual(capturedCalls[0].payload.isAnonymous, true);
    assert.strictEqual(capturedCalls[0].payload.providerId, 'anonymous');

    const initialCreatedAt = store.get('guest_uid_163')?.createdAt;
    assert.strictEqual(initialCreatedAt, 'SERVER_TS_3');

    // 2. 2回目の更新（Google連携後の調教完了）: getDoc を再実行せず、createdAt も payload / mergeFields に含めない
    const nextProgress: UserProgress = {
      ...initialProgress,
      learnedPhraseIds: ['p1', 'p2', 'p3'],
      streakDays: 1,
    };
    const secondOk = await saveUserProgressToFirestore(
      'guest_uid_163',
      nextProgress,
      { isAnonymous: false, providerId: 'google.com' },
      undefined,
      deps
    );
    assert.strictEqual(secondOk, true);
    assert.strictEqual(readCount, 1);
    assert.strictEqual(capturedCalls.length, 2);
    assert.strictEqual('createdAt' in capturedCalls[1].payload, false);
    assert.strictEqual(capturedCalls[1].mergeFields.includes('createdAt'), false);
    assert.strictEqual(capturedCalls[1].payload.isAnonymous, false);
    assert.strictEqual(capturedCalls[1].payload.providerId, 'google.com');

    const updatedDoc = store.get('guest_uid_163')!;
    assert.strictEqual(updatedDoc.createdAt, initialCreatedAt);
    assert.strictEqual(updatedDoc.isAnonymous, false);
    assert.strictEqual(updatedDoc.providerId, 'google.com');
    assert.strictEqual(updatedDoc.learnedCount, 3);
  });

  test('saveUserProgressToFirestore does not fabricate createdAt when updating an existing legacy doc without createdAt', async () => {
    let writtenPayload: Record<string, unknown> | null = null;
    let writtenMergeFields: string[] = [];

    const ok = await saveUserProgressToFirestore(
      'legacy_no_created_at_uid_163',
      createInitialUserProgress('2026-12-05'),
      { isAnonymous: true, providerId: 'anonymous' },
      undefined,
      {
        isConfigured: () => true,
        readDoc: async () => ({
          exists: true,
          data: { uid: 'legacy_no_created_at_uid_163', streakDays: 5 },
        }),
        writeDoc: async (_uid, payload, mergeFields) => {
          writtenPayload = { ...payload };
          writtenMergeFields = [...mergeFields];
        },
        createTimestamp: () => 'FAKE_TODAY_TS',
      }
    );

    assert.strictEqual(ok, true);
    assert.ok(writtenPayload !== null);
    assert.strictEqual('createdAt' in (writtenPayload as Record<string, unknown>), false);
    assert.strictEqual(writtenMergeFields.includes('createdAt'), false);
  });

  test('concurrent initial saves for the same UID serialize cleanly so createdAt is only sent once', async () => {
    const store = new Map<string, Record<string, unknown>>();
    const capturedMergeFields: string[][] = [];
    let counter = 0;

    const deps = {
      isConfigured: () => true,
      readDoc: async (uid: string) => {
        await new Promise((r) => setTimeout(r, 5));
        const doc = store.get(uid);
        return doc ? { exists: true, data: { ...doc } } : { exists: false };
      },
      writeDoc: async (uid: string, payload: Record<string, unknown>, mergeFields: string[]) => {
        await new Promise((r) => setTimeout(r, 5));
        capturedMergeFields.push([...mergeFields]);
        const prev = store.get(uid) ?? {};
        const next = { ...prev };
        for (const field of mergeFields) {
          next[field] = payload[field];
        }
        store.set(uid, next);
      },
      createTimestamp: () => `TS_${++counter}`,
    };

    const progress = createInitialUserProgress('2026-12-05');
    const [res1, res2] = await Promise.all([
      saveUserProgressToFirestore(
        'race_uid_163',
        progress,
        { isAnonymous: true, providerId: 'anonymous' },
        undefined,
        deps
      ),
      saveUserProgressToFirestore(
        'race_uid_163',
        { ...progress, streakDays: 1 },
        { isAnonymous: true, providerId: 'anonymous' },
        undefined,
        deps
      ),
    ]);

    assert.strictEqual(res1, true);
    assert.strictEqual(res2, true);
    assert.strictEqual(capturedMergeFields.length, 2);
    assert.strictEqual(capturedMergeFields[0].includes('createdAt'), true);
    assert.strictEqual(capturedMergeFields[1].includes('createdAt'), false);
    assert.strictEqual(store.get('race_uid_163')?.streakDays, 1);
  });

  test('shouldSyncUserAuthMeta detects missing or outdated auth metadata while ignoring matching or offline state', () => {
    // クラウド側に未記録（undefined）の場合は同期が必要
    assert.strictEqual(
      shouldSyncUserAuthMeta(
        { isAnonymous: undefined, providerId: undefined },
        { isAnonymous: true, providerId: 'anonymous' }
      ),
      true
    );
    assert.strictEqual(
      shouldSyncUserAuthMeta(
        { isAnonymous: undefined, providerId: undefined },
        { isAnonymous: false, providerId: 'google.com' }
      ),
      true
    );

    // 連携昇格・解除で状態が変わった場合は同期が必要
    assert.strictEqual(
      shouldSyncUserAuthMeta(
        { isAnonymous: true, providerId: 'anonymous' },
        { isAnonymous: false, providerId: 'twitter.com' }
      ),
      true
    );

    // 一致している場合やオフラインモードでは不要な書き込みを行わない
    assert.strictEqual(
      shouldSyncUserAuthMeta(
        { isAnonymous: true, providerId: 'anonymous' },
        { isAnonymous: true, providerId: 'anonymous' }
      ),
      false
    );
    assert.strictEqual(
      shouldSyncUserAuthMeta(
        { isAnonymous: false, providerId: 'google.com' },
        { isAnonymous: false, providerId: 'google.com' }
      ),
      false
    );
    assert.strictEqual(
      shouldSyncUserAuthMeta(
        { isAnonymous: undefined, providerId: undefined },
        { isAnonymous: true, providerId: 'offline' }
      ),
      false
    );
  });
});

describe('Free-tier write deferral & duplicate read elimination (Issue #164)', () => {
  test('shouldDeferInitialGuestCloudCreate defers untouched bouncing guests (even if todayPhraseIds was rolled) until real action or SSO link', () => {
    const fresh = createInitialUserProgress('2026-12-05');
    assert.strictEqual(isUntouchedInitialProgress(fresh), true);
    assert.strictEqual(
      shouldDeferInitialGuestCloudCreate(fresh, {
        isAnonymous: true,
        providerId: 'anonymous',
      }),
      true
    );

    // 調教画面を開いて日替わり問題IDが選出されただけで1問も完了せず離脱した場合は未操作として遅延維持
    const rolledOnly: UserProgress = {
      ...fresh,
      todayPhraseIds: ['p1', 'p2', 'p3'],
    };
    assert.strictEqual(
      shouldDeferInitialGuestCloudCreate(rolledOnly, {
        isAnonymous: true,
        providerId: 'anonymous',
      }),
      true
    );
    assert.strictEqual(
      shouldSkipCloudSave({
        userId: 'bounce_guest_164',
        syncedUserId: 'bounce_guest_164',
        currentSerialized: JSON.stringify(rolledOnly),
        lastSyncedSerialized: JSON.stringify(fresh),
        hasCloudDocument: false,
        isDeferredUntouchedGuest: true,
      }),
      true
    );

    // 1. 愛馬名・毛色・路線のいずれかを変更した場合は保存対象（false）になること
    const renamed: UserProgress = {
      ...fresh,
      horseName: 'ディープインパクト',
      careerHorse: { ...fresh.careerHorse, name: 'ディープインパクト' },
    };
    assert.strictEqual(
      shouldDeferInitialGuestCloudCreate(renamed, {
        isAnonymous: true,
        providerId: 'anonymous',
      }),
      false
    );

    const routeChanged: UserProgress = {
      ...fresh,
      careerHorse: { ...fresh.careerHorse, routeId: 'sprint' },
    };
    assert.strictEqual(
      shouldDeferInitialGuestCloudCreate(routeChanged, {
        isAnonymous: true,
        providerId: 'anonymous',
      }),
      false
    );

    // 2. 初回調教完了・ブックマーク追加時も保存対象（false）になること
    const trained: UserProgress = {
      ...fresh,
      lastTrainingDate: '2026-12-05',
      completedToday: true,
      weekdayTrainingDays: 1,
      streakDays: 1,
      learnedPhraseIds: ['p1'],
      careerHorse: { ...fresh.careerHorse, hasTrained: true },
    };
    assert.strictEqual(
      shouldDeferInitialGuestCloudCreate(trained, {
        isAnonymous: true,
        providerId: 'anonymous',
      }),
      false
    );
    assert.strictEqual(
      shouldSkipCloudSave({
        userId: 'active_guest_164',
        syncedUserId: 'active_guest_164',
        currentSerialized: JSON.stringify(trained),
        lastSyncedSerialized: JSON.stringify(fresh),
        hasCloudDocument: false,
        isDeferredUntouchedGuest: false,
      }),
      false
    );

    // 3. Google / X 連携済みユーザーは初期進捗のままでも即時作成対象（false）であること
    assert.strictEqual(
      shouldDeferInitialGuestCloudCreate(fresh, {
        isAnonymous: false,
        providerId: 'google.com',
      }),
      false
    );
    assert.strictEqual(
      shouldDeferInitialGuestCloudCreate(fresh, {
        isAnonymous: false,
        providerId: 'twitter.com',
      }),
      false
    );
  });

  test('createCloudSyncLifecycleController eliminates 3x duplicate getDoc reads on mount, visibilitychange, and focus', async () => {
    let subscribeCalls = 0;
    let unsubscribeCalls = 0;
    let fetchOnceCalls = 0;
    let hidden = false;
    let latestOnError: ((err: unknown) => void) | null = null;
    const receivedResults: CloudProgressResult[] = [];

    const controller = createCloudSyncLifecycleController({
      subscribe: (onUpdate, onError) => {
        subscribeCalls += 1;
        latestOnError = onError;
        onUpdate({ progress: null, isDeleted: false, exists: false });
        return () => {
          unsubscribeCalls += 1;
        };
      },
      fetchOnce: async () => {
        fetchOnceCalls += 1;
        return { progress: null, isDeleted: false, exists: false };
      },
      onResult: (res) => {
        receivedResults.push(res);
      },
      isDocumentHidden: () => hidden,
    });

    // 初回マウント（可視状態）: onSnapshot 購読1回のみ、冗長な getDoc は 0 回
    controller.start();
    assert.strictEqual(subscribeCalls, 1);
    assert.strictEqual(fetchOnceCalls, 0);
    assert.strictEqual(controller.isSubscribed(), true);
    assert.strictEqual(receivedResults.length, 1);

    // 可視のままウィンドウフォーカスイベントが複数回発火しても getDoc も再購読も走らないこと
    controller.handleWindowFocus();
    controller.handleWindowFocus();
    assert.strictEqual(subscribeCalls, 1);
    assert.strictEqual(fetchOnceCalls, 0);

    // タブ非表示 -> タブ再表示（visibilitychange と focus が同時発火）: 再購読1回のみ、getDoc は 0 回
    hidden = true;
    controller.handleVisibilityChange();
    assert.strictEqual(unsubscribeCalls, 1);
    assert.strictEqual(controller.isSubscribed(), false);

    hidden = false;
    controller.handleVisibilityChange();
    controller.handleWindowFocus();
    assert.strictEqual(subscribeCalls, 2);
    assert.strictEqual(fetchOnceCalls, 0);
    assert.strictEqual(controller.isSubscribed(), true);

    // onSnapshot がエラーになった場合のみフォールバックの fetchOnce が 1 回だけ実行されること
    assert.ok(latestOnError !== null);
    (latestOnError as (err: unknown) => void)(new Error('WebChannel disconnected'));
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(unsubscribeCalls, 2);
    assert.strictEqual(fetchOnceCalls, 1);
    assert.strictEqual(controller.isSubscribed(), false);

    // 同じ画面を開いたまま通信復帰（online イベント）した際に自動でリアルタイム購読が再開すること
    controller.handleOnline();
    assert.strictEqual(subscribeCalls, 3);
    assert.strictEqual(fetchOnceCalls, 1);
    assert.strictEqual(controller.isSubscribed(), true);

    controller.dispose();
  });
});

describe('Post-race horse weight & condition persistence across reload and week rollover (Issue #165)', () => {
  test('normalizeUserProgress preserves post-race weight (-4kg) and peak condition within the same week, and resets on Monday rollover', () => {
    const saturday = '2026-12-05'; // 論理週月曜: 2026-11-30
    const postRaceSaved: Partial<UserProgress> = {
      lastTrainingDate: '2026-12-03',
      streakDays: 3,
      condition: 'peak',
      horseName: 'ターフスター',
      horseWeight: 480,
      completedToday: false,
      weekdayTrainingDays: 3,
      currentWeekMonday: '2026-11-30',
      lastRaceWeekMonday: '2026-11-30',
      hasCompletedWeeklyRace: true,
      careerHorse: {
        generation: 1,
        name: 'ターフスター',
        color: '鹿毛',
        routeId: 'classic-colt',
        currentWeek: 2,
        weight: 480,
        hasTrained: true,
        raceHistory: [{ week: 1, raceName: 'メイクデビュー', score: 5, placementText: '1着 🥇 (優勝)' }],
        learnedPhraseIdsInCareer: ['p1', 'p2', 'p3'],
      },
    };

    // 同週末（日曜）のリロード・クラウド同期時は 480kg / peak が維持されること
    const sameWeekendReloaded = normalizeUserProgress(postRaceSaved, undefined, '2026-12-06');
    assert.strictEqual(sameWeekendReloaded.horseWeight, 480);
    assert.strictEqual(sameWeekendReloaded.careerHorse.weight, 480);
    assert.strictEqual(sameWeekendReloaded.condition, 'peak');
    assert.strictEqual(sameWeekendReloaded.weekdayTrainingDays, 3);
    assert.strictEqual(sameWeekendReloaded.hasCompletedWeeklyRace, true);

    // 翌週月曜（2026-12-07）の週替わり時は 0日・500kg・heavy へリセットされること
    const nextWeekMondayReloaded = normalizeUserProgress(sameWeekendReloaded, undefined, '2026-12-07');
    assert.strictEqual(nextWeekMondayReloaded.weekdayTrainingDays, 0);
    assert.strictEqual(nextWeekMondayReloaded.horseWeight, 500);
    assert.strictEqual(nextWeekMondayReloaded.careerHorse.weight, 500);
    assert.strictEqual(nextWeekMondayReloaded.condition, 'heavy');
    assert.strictEqual(nextWeekMondayReloaded.hasCompletedWeeklyRace, false);
    assert.strictEqual(nextWeekMondayReloaded.currentWeekMonday, '2026-12-07');
    assert.strictEqual(saturday, '2026-12-05');
  });
});
