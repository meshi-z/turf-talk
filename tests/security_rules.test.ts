import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ALLOWED_CAREER_HORSE_KEYS,
  ALLOWED_USER_PROGRESS_KEYS,
  validateAndSanitizeProgress,
  reconcileWithCloud,
} from '../src/lib/securityValidator.ts';
import { initAppCheck, resetAppCheckStateForTest } from '../src/lib/appCheck.ts';
import { initializeFirebaseServices } from '../src/lib/firebase.ts';
import type { FirebaseApp } from 'firebase/app';
import type { AppCheck } from 'firebase/app-check';
import type { Auth } from 'firebase/auth';
import type { Firestore } from 'firebase/firestore';
import type { UserProgress } from '../src/types/index.ts';

describe('Data sanitization & anti-tampering (securityValidator.ts)', () => {
  const dummyProgress: UserProgress = {
    lastTrainingDate: '2026-11-08',
    streakDays: 5,
    condition: 'up',
    horseName: 'ターフスター',
    horseWeight: 484,
    completedToday: true,
    learnedPhraseIds: ['p1'],
    lapCount: 1,
    todayPhraseIds: ['p1'],
    todayWoodchipPhraseIds: [],
    completedCoursesToday: ['uphill'],
    weekdayTrainingDays: 3,
    carrotCount: 1,
    lastCarrotUsedDate: null,
    currentWeekMonday: '2026-11-02',
    lastRaceWeekMonday: null,
    hasCompletedWeeklyRace: false,
    careerHorse: {
      generation: 1,
      name: 'テスト馬',
      color: 'bay',
      routeId: 'classic',
      currentWeek: 2,
      weight: 484,
      hasTrained: true,
      raceHistory: [],
      learnedPhraseIdsInCareer: ['p1'],
    },
    hallOfFame: [],
    bookmarkedPhraseIds: [],
    phrasePartners: {},
  };

  test('detects and clamps tampered carrotCount (> 3 or < 0)', () => {
    // 99個のにんじんに改ざん
    const tamperedHigh = { ...dummyProgress, carrotCount: 99 };
    const resultHigh = validateAndSanitizeProgress(tamperedHigh);
    assert.strictEqual(resultHigh.hasTampered, true);
    assert.strictEqual(resultHigh.sanitized.carrotCount, 3);

    // 負の数に改ざん
    const tamperedNegative = { ...dummyProgress, carrotCount: -5 };
    const resultNegative = validateAndSanitizeProgress(tamperedNegative);
    assert.strictEqual(resultNegative.hasTampered, true);
    assert.strictEqual(resultNegative.sanitized.carrotCount, 0);

    // 正常値 (2)
    const valid = { ...dummyProgress, carrotCount: 2 };
    const resultValid = validateAndSanitizeProgress(valid);
    assert.strictEqual(resultValid.hasTampered, false);
    assert.strictEqual(resultValid.sanitized.carrotCount, 2);
  });

  test('detects and clamps tampered weekdayTrainingDays and streakDays', () => {
    // 10日調教に改ざん
    const tamperedDays = { ...dummyProgress, weekdayTrainingDays: 10, streakDays: -10 };
    const result = validateAndSanitizeProgress(tamperedDays);
    assert.strictEqual(result.hasTampered, true);
    assert.strictEqual(result.sanitized.weekdayTrainingDays, 7);
    assert.strictEqual(result.sanitized.streakDays, 0);

    // weekdayTrainingDays が欠損している場合は初期値 0 にフォールバック (#130)
    const missingDays = {
      ...dummyProgress,
      weekdayTrainingDays: undefined as unknown as number,
    };
    const resultMissing = validateAndSanitizeProgress(missingDays);
    assert.strictEqual(resultMissing.hasTampered, false);
    assert.strictEqual(resultMissing.sanitized.weekdayTrainingDays, 0);
  });

  test('detects and sanitizes abnormal career horse week and weight', () => {
    const tamperedHorse = {
      ...dummyProgress,
      careerHorse: {
        ...dummyProgress.careerHorse,
        currentWeek: 9 as unknown as 4, // 不正な週番号
        weight: 1200, // 異常な馬体重
      },
    };

    const result = validateAndSanitizeProgress(tamperedHorse);
    assert.strictEqual(result.hasTampered, true);
    assert.strictEqual(result.sanitized.careerHorse.currentWeek, 4);
    assert.strictEqual(result.sanitized.careerHorse.weight, 484);
  });

  test('detects and strips extraneous keys and abnormal top-level horseWeight (#162)', () => {
    const polluted = {
      ...dummyProgress,
      horseWeight: 9999,
      injectedRootKey: 'malicious',
      careerHorse: {
        ...dummyProgress.careerHorse,
        injectedHorseKey: 123,
      },
    } as unknown as UserProgress;

    const result = validateAndSanitizeProgress(polluted);
    assert.strictEqual(result.hasTampered, true);
    assert.strictEqual(result.sanitized.horseWeight, 484);
    assert.strictEqual('injectedRootKey' in (result.sanitized as unknown as Record<string, unknown>), false);
    assert.strictEqual(
      'injectedHorseKey' in (result.sanitized.careerHorse as unknown as Record<string, unknown>),
      false
    );
  });

  test('detects missing required fields and repairs without leaving undefined values (#162)', () => {
    const incomplete = { carrotCount: 1 } as unknown as UserProgress;
    const result = validateAndSanitizeProgress(incomplete);

    assert.strictEqual(result.hasTampered, true);
    assert.strictEqual(result.sanitized.condition, 'heavy');
    assert.strictEqual(result.sanitized.horseName, 'ターフスター');
    assert.ok(result.sanitized.careerHorse && typeof result.sanitized.careerHorse === 'object');
    for (const value of Object.values(result.sanitized as unknown as Record<string, unknown>)) {
      assert.notStrictEqual(value, undefined);
    }
  });

  test('reconciles local progress with cloud authority', () => {
    const localTampered = { ...dummyProgress, carrotCount: 3, streakDays: 99 };
    const cloudProgress = { ...dummyProgress, carrotCount: 1, streakDays: 5 };

    const reconciled = reconcileWithCloud(localTampered, cloudProgress);
    assert.strictEqual(reconciled.carrotCount, 1);
    assert.strictEqual(reconciled.streakDays, 5);
  });
});

describe('Firestore rules syntax and App Check (firestore.rules & appCheck.ts)', () => {
  test('firestore.rules file exists and defines essential security validations', () => {
    const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
    assert.ok(fs.existsSync(rulesPath), 'firestore.rules should exist');

    const content = fs.readFileSync(rulesPath, 'utf-8');
    assert.ok(content.includes('rules_version = \'2\';'), 'rules_version 2 required');
    assert.ok(content.includes('carrotCount <= 3'), 'carrot validation required');
    assert.ok(content.includes('isAdmin()'), 'admin validation function required');
    assert.ok(content.includes('match /admins/{adminId}'), 'admins collection rule required');
    assert.ok(!content.includes('@gmail.com'), 'no personal email addresses in firestore.rules');
    assert.ok(content.includes('match /users/{userId}'), 'users collection rule required');
    assert.ok(content.includes('match /phrases/{phraseId}'), 'phrases collection rule required');
    assert.ok(
      !content.includes('allow read: if true'),
      'blanket public read must not be used so unpublished drafts stay private (#162)'
    );
    assert.ok(
      content.includes('resource.data.isPublished != false || isAdmin()'),
      'phrases collection must restrict unpublished documents to admins (#162)'
    );
    assert.ok(
      content.includes('isValidProgressPayload(data.progressData)'),
      'users collection must validate nested progressData payload (#162)'
    );
    assert.ok(
      content.includes('isValidCareerHorse(p.careerHorse)'),
      'progressData validation must validate nested careerHorse (#162)'
    );
    assert.ok(
      content.includes('allow delete: if isAdmin();'),
      'physical deletion of user docs must be restricted to admins (#162)'
    );

    // クライアント側スキーマ定義と firestore.rules の許可キー一覧が完全一致していること
    for (const key of ALLOWED_USER_PROGRESS_KEYS) {
      assert.ok(
        content.includes(`'${key}'`),
        `firestore.rules must allow UserProgress key: ${key}`
      );
    }
    for (const key of ALLOWED_CAREER_HORSE_KEYS) {
      assert.ok(
        content.includes(`'${key}'`),
        `firestore.rules must allow CareerHorse key: ${key}`
      );
    }
  });

  test('initAppCheck returns null safely in test environment', () => {
    resetAppCheckStateForTest();
    const result = initAppCheck();
    assert.strictEqual(result, null);
  });

  test('initializeFirebaseServices invokes real initAppCheck strictly before getAuth and getFirestore (#161)', () => {
    resetAppCheckStateForTest();
    const callOrder: string[] = [];
    const mockApp = { name: '[DEFAULT]' } as FirebaseApp;
    const mockAppCheck = { app: mockApp } as AppCheck;
    const mockAuth = { name: 'mock-auth' } as unknown as Auth;
    const mockDb = { type: 'firestore' } as unknown as Firestore;

    const services = initializeFirebaseServices(
      {
        apiKey: 'AIzaSyTestValidApiKey12345',
        projectId: 'turf-talk-test',
        appId: '1:1234567890:web:abcdef123456',
      },
      {
        hasWindow: true,
        getExistingApps: () => [],
        initApp: () => {
          callOrder.push('initializeApp');
          return mockApp;
        },
        appCheckDeps: {
          hasWindow: true,
          isDevEnv: () => false,
          siteKey: '  6LcValidRecaptchaSiteKey_12345\n',
          createAppCheck: (app, key) => {
            assert.strictEqual(app, mockApp);
            assert.strictEqual(key, '6LcValidRecaptchaSiteKey_12345');
            callOrder.push('initAppCheck');
            return mockAppCheck;
          },
        },
        initAuth: (app) => {
          assert.strictEqual(app, mockApp);
          callOrder.push('getAuth');
          return mockAuth;
        },
        initFirestore: (app) => {
          assert.strictEqual(app, mockApp);
          callOrder.push('getFirestore');
          return mockDb;
        },
      }
    );

    assert.deepStrictEqual(callOrder, [
      'initializeApp',
      'initAppCheck',
      'getAuth',
      'getFirestore',
    ]);
    assert.strictEqual(services.firebaseApp, mockApp);
    assert.strictEqual(services.auth, mockAuth);
    assert.strictEqual(services.db, mockDb);
    resetAppCheckStateForTest();
  });

  test('initAppCheck initializes once in production with VITE_RECAPTCHA_SITE_KEY and caches instance (#161)', () => {
    resetAppCheckStateForTest();
    const mockApp = { name: '[DEFAULT]' } as FirebaseApp;
    const mockAppCheck = { app: mockApp } as AppCheck;
    let initCount = 0;

    const first = initAppCheck(mockApp, {
      hasWindow: true,
      isDevEnv: () => false,
      siteKey: '6LcValidRecaptchaSiteKey_12345',
      createAppCheck: () => {
        initCount += 1;
        return mockAppCheck;
      },
    });

    assert.strictEqual(first, mockAppCheck);
    assert.strictEqual(initCount, 1);

    // 2回目の呼び出し（引数省略含む）では再初期化せず既存インスタンスを返すこと
    const second = initAppCheck(undefined, {
      hasWindow: true,
      isDevEnv: () => false,
      siteKey: '6LcValidRecaptchaSiteKey_12345',
      createAppCheck: () => {
        initCount += 1;
        return mockAppCheck;
      },
    });

    assert.strictEqual(second, mockAppCheck);
    assert.strictEqual(initCount, 1);
    resetAppCheckStateForTest();
  });

  test('initAppCheck skips safely on localhost/dev, missing/blank/placeholder key, or initialization error (#161)', () => {
    resetAppCheckStateForTest();
    const mockApp = { name: '[DEFAULT]' } as FirebaseApp;
    let createCalled = false;

    // 1. ローカル開発環境
    assert.strictEqual(
      initAppCheck(mockApp, {
        hasWindow: true,
        isDevEnv: () => true,
        siteKey: '6LcValidRecaptchaSiteKey_12345',
        createAppCheck: () => {
          createCalled = true;
          return { app: mockApp } as AppCheck;
        },
      }),
      null
    );

    // 2. 未設定・空白のみ・プレースホルダー値
    for (const invalidKey of ['', '   \n ', 'your-site-key-here']) {
      assert.strictEqual(
        initAppCheck(mockApp, {
          hasWindow: true,
          isDevEnv: () => false,
          siteKey: invalidKey,
          createAppCheck: () => {
            createCalled = true;
            return { app: mockApp } as AppCheck;
          },
        }),
        null
      );
    }
    assert.strictEqual(createCalled, false);

    // 3. 初期化例外時もクラッシュせず null を返す
    assert.strictEqual(
      initAppCheck(mockApp, {
        hasWindow: true,
        isDevEnv: () => false,
        siteKey: '6LcValidRecaptchaSiteKey_12345',
        createAppCheck: () => {
          throw new Error('Simulated App Check failure');
        },
      }),
      null
    );
    resetAppCheckStateForTest();
  });

  test('application entrypoint (src/main.tsx) evaluates firebase.ts before App.tsx (#161)', () => {
    const mainContent = fs.readFileSync(path.resolve(process.cwd(), 'src/main.tsx'), 'utf-8');
    const firebaseImportIndex = mainContent.indexOf('./lib/firebase.ts');
    const appImportIndex = mainContent.indexOf('./App.tsx');
    assert.ok(firebaseImportIndex !== -1, 'src/main.tsx must import ./lib/firebase.ts');
    assert.ok(
      firebaseImportIndex < appImportIndex,
      'src/main.tsx must evaluate ./lib/firebase.ts before ./App.tsx'
    );
  });
});
