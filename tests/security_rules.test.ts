import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  validateAndSanitizeProgress,
  reconcileWithCloud,
} from '../src/lib/securityValidator.ts';
import {
  initAppCheck,
  resetAppCheckStateForTest,
  type AppCheckWindowLike,
} from '../src/lib/appCheck.ts';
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
  });

  test('initAppCheck returns null safely in test environment', () => {
    resetAppCheckStateForTest();
    const result = initAppCheck();
    assert.strictEqual(result, null);
  });

  test('initializeFirebaseServices invokes initAppCheck strictly before getAuth and getFirestore (#161)', () => {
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
        initAppCheckFn: (app) => {
          assert.strictEqual(app, mockApp);
          callOrder.push('initAppCheck');
          return mockAppCheck;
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
    assert.strictEqual(services.appCheck, mockAppCheck);
    assert.strictEqual(services.auth, mockAuth);
    assert.strictEqual(services.db, mockDb);
  });

  test('initAppCheck initializes once in production with VITE_RECAPTCHA_SITE_KEY and caches instance (#161)', () => {
    resetAppCheckStateForTest();
    const mockWindow: AppCheckWindowLike = {};
    const mockApp = { name: '[DEFAULT]' } as FirebaseApp;
    const mockAppCheck = { app: mockApp } as AppCheck;
    let initCount = 0;
    let capturedKey = '';

    const first = initAppCheck(mockApp, {
      windowObj: mockWindow,
      isDevEnv: () => false,
      siteKey: '6LcValidRecaptchaSiteKey_12345',
      createAppCheck: (_app, key) => {
        initCount += 1;
        capturedKey = key;
        return mockAppCheck;
      },
    });

    assert.strictEqual(first, mockAppCheck);
    assert.strictEqual(initCount, 1);
    assert.strictEqual(capturedKey, '6LcValidRecaptchaSiteKey_12345');
    assert.strictEqual(mockWindow.FIREBASE_APPCHECK_DEBUG_TOKEN, undefined);

    // 2回目の呼び出し（引数省略含む）では再初期化せず既存インスタンスを返すこと
    const second = initAppCheck(undefined, {
      windowObj: mockWindow,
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

  test('initAppCheck bypasses reCAPTCHA and sets debug token flag on localhost / dev (#161)', () => {
    resetAppCheckStateForTest();
    const mockWindow: AppCheckWindowLike = {};
    const mockApp = { name: '[DEFAULT]' } as FirebaseApp;
    let createCalled = false;

    const result = initAppCheck(mockApp, {
      windowObj: mockWindow,
      isDevEnv: () => true,
      siteKey: '6LcValidRecaptchaSiteKey_12345',
      createAppCheck: () => {
        createCalled = true;
        return { app: mockApp } as AppCheck;
      },
    });

    assert.strictEqual(result, null);
    assert.strictEqual(createCalled, false);
    assert.strictEqual(mockWindow.FIREBASE_APPCHECK_DEBUG_TOKEN, true);
    resetAppCheckStateForTest();
  });

  test('initAppCheck skips safely when VITE_RECAPTCHA_SITE_KEY is missing or placeholder, or when initialization throws (#161)', () => {
    resetAppCheckStateForTest();
    const mockWindow: AppCheckWindowLike = {};
    const mockApp = { name: '[DEFAULT]' } as FirebaseApp;
    let createCalled = false;

    // 1. 未設定（空文字）
    const emptyKeyResult = initAppCheck(mockApp, {
      windowObj: mockWindow,
      isDevEnv: () => false,
      siteKey: '',
      createAppCheck: () => {
        createCalled = true;
        return { app: mockApp } as AppCheck;
      },
    });
    assert.strictEqual(emptyKeyResult, null);
    assert.strictEqual(createCalled, false);

    // 2. プレースホルダー値
    const placeholderResult = initAppCheck(mockApp, {
      windowObj: mockWindow,
      isDevEnv: () => false,
      siteKey: 'your-site-key-here',
      createAppCheck: () => {
        createCalled = true;
        return { app: mockApp } as AppCheck;
      },
    });
    assert.strictEqual(placeholderResult, null);
    assert.strictEqual(createCalled, false);

    // 3. 初期化例外時もクラッシュせず null を返す
    const errorResult = initAppCheck(mockApp, {
      windowObj: mockWindow,
      isDevEnv: () => false,
      siteKey: '6LcValidRecaptchaSiteKey_12345',
      createAppCheck: () => {
        throw new Error('Simulated App Check failure');
      },
    });
    assert.strictEqual(errorResult, null);
    resetAppCheckStateForTest();
  });

  test('application startup path (main.tsx -> firebase.ts -> appCheck.ts) wires initAppCheck before App mount (#161)', () => {
    const mainPath = path.resolve(process.cwd(), 'src/main.tsx');
    const firebasePath = path.resolve(process.cwd(), 'src/lib/firebase.ts');

    const mainContent = fs.readFileSync(mainPath, 'utf-8');
    const firebaseContent = fs.readFileSync(firebasePath, 'utf-8');

    const firebaseImportIndex = mainContent.indexOf('./lib/firebase.ts');
    const appImportIndex = mainContent.indexOf('./App.tsx');
    assert.ok(firebaseImportIndex !== -1, 'src/main.tsx must import ./lib/firebase.ts');
    assert.ok(
      firebaseImportIndex < appImportIndex,
      'src/main.tsx must evaluate ./lib/firebase.ts before ./App.tsx'
    );

    assert.ok(
      firebaseContent.includes("import { initAppCheck } from './appCheck.ts'"),
      'src/lib/firebase.ts must import initAppCheck from ./appCheck.ts'
    );
    const appCheckCallIdx = firebaseContent.indexOf('initAppCheckFn(appInstance)');
    const authCallIdx = firebaseContent.indexOf('initAuth(appInstance)');
    const firestoreCallIdx = firebaseContent.indexOf('initFirestore(appInstance)');
    assert.ok(appCheckCallIdx !== -1, 'src/lib/firebase.ts must invoke initAppCheckFn');
    assert.ok(
      appCheckCallIdx < authCallIdx && appCheckCallIdx < firestoreCallIdx,
      'initAppCheck must run before getAuth and getFirestore'
    );
  });
});
