import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  isAdminUser,
  formatTimestamp,
  parseUserDocumentToAdminSummary,
  calculateAdminInsights,
  resolveEffectiveUserProgressPercent,
  getRouteLabel,
  DEFAULT_ADMIN_USERS_PAGE_SIZE,
  normalizeAdminUsersPageSize,
  mergeAdminUserPages,
  fetchUsersPageForAdmin,
  fetchDeletedUsersForAdmin,
  fetchUserByUidForAdmin,
  fetchAllUsersForAdmin,
  restoreUserAccountByAdmin,
  fetchAllCloudPhrasesForAdmin,
  saveCloudPhraseByAdmin,
  toggleCloudPhrasePublishByAdmin,
  MOCK_ADMIN_USERS,
} from '../src/lib/adminService.ts';
import type { PhraseItem } from '../src/data/phrases.ts';

describe('Admin authentication & authorization (isAdminUser)', () => {
  test('returns true in dev/localhost environment', () => {
    assert.equal(isAdminUser({ uid: 'any-user' }), true);
    assert.equal(isAdminUser(null), true);
  });

  test('validates admin UID only via environment variable (no hardcoded UIDs)', () => {
    assert.equal(
      isAdminUser(
        { uid: 'env-configured-admin-01' },
        { bypassDevCheck: true, adminUidsEnv: 'env-configured-admin-01, env-configured-admin-02' }
      ),
      true
    );
    assert.equal(
      isAdminUser(
        { uid: 'general-user-uid-999' },
        { bypassDevCheck: true, adminUidsEnv: 'env-configured-admin-01' }
      ),
      false
    );
    // Without VITE_ADMIN_UIDS configured, returns false in production
    assert.equal(
      isAdminUser({ uid: 'any-uid' }, { bypassDevCheck: true, adminUidsEnv: '' }),
      false
    );
    assert.equal(isAdminUser(null, { bypassDevCheck: true }), false);
  });
});

describe('Timestamp formatter (formatTimestamp)', () => {
  test('formats Firestore Timestamp object with toDate() method', () => {
    const localDate = new Date(2026, 10, 8, 12, 0, 0);
    const mockTimestamp = {
      toDate: () => localDate,
    };
    const formatted = formatTimestamp(mockTimestamp);
    assert.ok(formatted.text.includes('2026-11-08'));
    assert.ok(formatted.ms > 0);
  });

  test('formats ISO date string or epoch milliseconds', () => {
    const fromStr = formatTimestamp('2026-10-15T12:00:00Z');
    assert.ok(fromStr.text.includes('2026-10-15'));

    const fromEpoch = formatTimestamp(1762600000000);
    assert.ok(fromEpoch.ms === 1762600000000);
  });

  test('returns fallback for null or invalid inputs', () => {
    assert.deepEqual(formatTimestamp(null), { text: '-', ms: 0 });
    assert.deepEqual(formatTimestamp(undefined), { text: '-', ms: 0 });
    assert.deepEqual(formatTimestamp('invalid-date-string'), { text: '-', ms: 0 });
  });
});

describe('User document parser (parseUserDocumentToAdminSummary)', () => {
  test('correctly parses complete UserDocument payload', () => {
    const rawDoc = {
      isAnonymous: false,
      providerId: 'google.com',
      learnedCount: 95,
      progressPercent: 79.2,
      streakDays: 21,
      carrotCount: 2,
      currentHorseName: 'ディープインパクト',
      currentHorseRoute: 'classic',
      currentHorseWeek: 3,
      totalRaceWins: 7,
      totalHallOfFameCount: 1,
      isDeleted: false,
      deletedAt: null,
      createdAt: '2026-10-01T00:00:00Z',
      lastActiveAt: '2026-11-08T18:00:00Z',
    };

    const parsed = parseUserDocumentToAdminSummary('user-12345', rawDoc);
    assert.equal(parsed.uid, 'user-12345');
    assert.equal(parsed.isAnonymous, false);
    assert.equal(parsed.providerId, 'google.com');
    assert.equal(parsed.currentHorseName, 'ディープインパクト');
    assert.equal(parsed.currentHorseRoute, 'classic');
    assert.equal(parsed.currentHorseWeek, 3);
    assert.equal(parsed.totalRaceWins, 7);
    assert.equal(parsed.streakDays, 21);
    assert.equal(parsed.carrotCount, 2);
    assert.equal(parsed.isDeleted, false);
    assert.equal(parsed.deletedAt, null);
    assert.ok(parsed.createdAtText.includes('2026-10-01'));
  });

  test('fills safe defaults for missing or partial payload (treats missing isAnonymous without social provider as guest)', () => {
    const emptyDoc = {};
    const parsed = parseUserDocumentToAdminSummary('fallback-uid', emptyDoc);

    assert.equal(parsed.uid, 'fallback-uid');
    assert.equal(parsed.isAnonymous, true);
    assert.equal(parsed.providerId, 'anonymous');
    assert.equal(parsed.currentHorseName, '未設定');
    assert.equal(parsed.currentHorseRoute, 'classic');
    assert.equal(parsed.learnedCount, 0);
    assert.equal(parsed.progressPercent, 0);
    assert.equal(parsed.streakDays, 0);
    assert.equal(parsed.isDeleted, false);
    assert.equal(parsed.createdAtText, '-');
  });

  test('infers isAnonymous safely from providerId when isAnonymous field is missing (Issue #163)', () => {
    const legacyGuest = parseUserDocumentToAdminSummary('legacy-guest', {
      providerId: 'anonymous',
    });
    assert.equal(legacyGuest.isAnonymous, true);
    assert.equal(legacyGuest.providerId, 'anonymous');

    const offlineGuest = parseUserDocumentToAdminSummary('offline-guest', {
      providerId: 'offline',
    });
    assert.equal(offlineGuest.isAnonymous, true);
    assert.equal(offlineGuest.providerId, 'offline');

    const legacyGoogle = parseUserDocumentToAdminSummary('legacy-google', {
      providerId: 'google.com',
    });
    assert.equal(legacyGoogle.isAnonymous, false);
    assert.equal(legacyGoogle.providerId, 'google.com');

    const legacyTwitter = parseUserDocumentToAdminSummary('legacy-twitter', {
      providerId: 'twitter.com',
    });
    assert.equal(legacyTwitter.isAnonymous, false);
    assert.equal(legacyTwitter.providerId, 'twitter.com');

    const unlinkedMismatch = parseUserDocumentToAdminSummary('unlinked-mismatch', {
      isAnonymous: false,
      providerId: 'anonymous',
    });
    assert.equal(unlinkedMismatch.isAnonymous, true);
    assert.equal(unlinkedMismatch.providerId, 'anonymous');

    // Legacy guest / unlinked docs must NOT inflate ssoLinkRatePercent or contradict provider breakdown
    const insights = calculateAdminInsights(
      [legacyGuest, offlineGuest, unlinkedMismatch, legacyGoogle],
      120
    );
    assert.equal(insights.totalUsers, 4);
    assert.equal(insights.linkedUsers, 1);
    assert.equal(insights.ssoLinkRatePercent, 25);
  });

  test('retains soft delete flag and timestamp accurately', () => {
    const deletedDoc = {
      isDeleted: true,
      deletedAt: '2026-11-07 19:30',
    };
    const parsed = parseUserDocumentToAdminSummary('deleted-uid', deletedDoc);
    assert.equal(parsed.isDeleted, true);
    assert.equal(parsed.deletedAt, '2026-11-07 19:30');
  });
});

describe('Admin insights aggregation (calculateAdminInsights & getRouteLabel)', () => {
  test('computes distributions, depletion rate, and 15% alert accurately', () => {
    const insights = calculateAdminInsights(MOCK_ADMIN_USERS, 120);

    assert.equal(insights.totalUsers, 4);
    assert.equal(insights.activeUsers, 3);
    assert.equal(insights.deletedUsers, 1);
    assert.equal(insights.linkedUsers, 3);
    assert.equal(insights.ssoLinkRatePercent, 75);

    // demo-user-001-admin has learnedCount = 118 (remaining 2 <= 10) -> 1 out of 3 active users = 33.3%
    assert.equal(insights.depletedUserCount, 1);
    assert.equal(insights.depletionRatePercent, 33.3);
    assert.equal(insights.needsNewContentPack, true);

    assert.equal(insights.progressDistribution.length, 5);
    assert.equal(insights.weekDistribution.length, 4);
    assert.equal(insights.providerDistribution.length, 3);
    assert.equal(insights.streakDistribution.length, 4);
    assert.ok(insights.routeDistribution.length >= 2);
  });

  test('accurately counts 100% mastery users and recalculates when new questions are added (Issue #158)', () => {
    const completedUser = {
      ...MOCK_ADMIN_USERS[0],
      uid: 'mastered-120-user',
      learnedCount: 120,
      progressPercent: 100,
    };

    // 120問時点では「全問制覇」としてカウントされること
    const insightsAt120 = calculateAdminInsights([completedUser], 120);
    assert.equal(insightsAt120.completedAllUserCount, 1);
    const bucket100At120 = insightsAt120.progressDistribution.find((b) => b.id === '100');
    assert.equal(bucket100At120?.count, 1);

    // 新フレーズが30問追加され全150問になった場合: 未再訪で progressPercent=100 のままでも 120/150 = 80% として再評価されること
    assert.equal(resolveEffectiveUserProgressPercent(completedUser, 150), 80.0);
    const insightsAt150 = calculateAdminInsights([completedUser], 150);
    assert.equal(insightsAt150.completedAllUserCount, 0);
    assert.equal(insightsAt150.avgProgressPercent, 80.0);
    const bucket100At150 = insightsAt150.progressDistribution.find((b) => b.id === '100');
    const bucket76To99At150 = insightsAt150.progressDistribution.find((b) => b.id === '76-99');
    assert.equal(bucket100At150?.count, 0);
    assert.equal(bucket76To99At150?.count, 1);

    // 問題数が大幅に増えた場合（例: 2000問中1999問習得）も、未習得が1問残っている間は 100% に繰り上がらず 99.9% に抑えられること
    assert.equal(
      resolveEffectiveUserProgressPercent({ learnedCount: 1999, progressPercent: 100 }, 2000),
      99.9
    );
  });

  test('handles empty user list safely without division by zero', () => {
    const emptyInsights = calculateAdminInsights([], 120);
    assert.equal(emptyInsights.totalUsers, 0);
    assert.equal(emptyInsights.avgProgressPercent, 0);
    assert.equal(emptyInsights.depletionRatePercent, 0);
    assert.equal(emptyInsights.needsNewContentPack, false);
  });

  test('maps route IDs to readable Japanese labels', () => {
    assert.equal(getRouteLabel('classic'), 'クラシック路線');
    assert.equal(getRouteLabel('sprint'), '古馬短距離（スプリント）');
    assert.equal(getRouteLabel('custom-route'), 'custom-route');
  });
});

describe('Admin service data fetch, pagination limit, restore, and cloud phrase management', () => {
  test('fetchAllUsersForAdmin returns array (mock or firestore) without crashing', async () => {
    const users = await fetchAllUsersForAdmin();
    assert.ok(Array.isArray(users));
    assert.ok(users.length > 0);
    assert.equal(users[0].uid, MOCK_ADMIN_USERS[0].uid);
  });

  test('enforces default page size limit (200) and supports cursor pagination with deduplication (Issue #164)', async () => {
    assert.equal(DEFAULT_ADMIN_USERS_PAGE_SIZE, 200);
    assert.equal(normalizeAdminUsersPageSize(undefined), 200);
    assert.equal(normalizeAdminUsersPageSize(NaN), 200);
    assert.equal(normalizeAdminUsersPageSize(0), 1);
    assert.equal(normalizeAdminUsersPageSize(50.9), 50);

    const capturedQueries: Array<{ pageSize: number; cursor: unknown | null }> = [];
    const totalFakeDocs = Array.from({ length: 5 }, (_, idx) => ({
      id: `uid-page-test-${idx + 1}`,
      data: {
        isAnonymous: false,
        providerId: 'google.com',
        learnedCount: 10 + idx,
        currentHorseName: `テストホース${idx + 1}`,
        lastActiveAt: `2026-12-0${5 - idx}T12:00:00Z`,
      },
      cursorToken: `cursor-${idx + 1}`,
    }));

    const deps = {
      isConfigured: () => true,
      isDev: () => false,
      queryDocs: async ({ pageSize, cursor }: { pageSize: number; cursor: unknown | null }) => {
        capturedQueries.push({ pageSize, cursor });
        const startIdx = cursor
          ? totalFakeDocs.findIndex((d) => d.cursorToken === cursor) + 1
          : 0;
        return totalFakeDocs.slice(startIdx, startIdx + pageSize);
      },
    };

    // デフォルト上限（200件）が適用されること
    await fetchAllUsersForAdmin(undefined, deps);
    assert.deepEqual(capturedQueries[0], { pageSize: 200, cursor: null });

    // 2件ずつカーソルページネーションで全5件を順次取得できること
    const page1 = await fetchUsersPageForAdmin({ pageSize: 2, deps });
    assert.equal(page1.users.length, 2);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextCursor, 'cursor-2');

    const page2 = await fetchUsersPageForAdmin({
      pageSize: 2,
      cursor: page1.nextCursor,
      deps,
    });
    assert.equal(page2.users.length, 2);
    assert.equal(page2.hasMore, true);
    assert.equal(page2.nextCursor, 'cursor-4');

    const page3 = await fetchUsersPageForAdmin({
      pageSize: 2,
      cursor: page2.nextCursor,
      deps,
    });
    assert.equal(page3.users.length, 1);
    assert.equal(page3.hasMore, false);
    assert.equal(page3.nextCursor, null);

    // ページ結合時に重複UIDが除外されること
    const mergedWithOverlap = mergeAdminUserPages(
      [...page1.users, page2.users[0]],
      [...page2.users, ...page3.users]
    );
    assert.equal(mergedWithOverlap.length, 5);
    assert.deepEqual(
      mergedWithOverlap.map((u) => u.uid),
      totalFakeDocs.map((d) => d.id)
    );
  });

  test('supports direct UID lookup and deleted-only query so accounts outside top 200 can be restored (Issue #164)', async () => {
    let deletedOnlyRequested = false;
    let lookedUpUid: string | null = null;

    const deps = {
      isConfigured: () => true,
      isDev: () => false,
      queryDocs: async ({
        pageSize,
        deletedOnly,
      }: {
        pageSize: number;
        cursor: unknown | null;
        deletedOnly?: boolean;
      }) => {
        deletedOnlyRequested = Boolean(deletedOnly);
        assert.equal(pageSize, 200);
        return [
          {
            id: 'old-deleted-uid-4999',
            data: {
              isAnonymous: false,
              providerId: 'google.com',
              isDeleted: true,
              deletedAt: '2026-10-01 09:00',
              currentHorseName: 'ナリタブライアン',
            },
          },
        ];
      },
      readUserByUid: async (uid: string) => {
        lookedUpUid = uid;
        if (uid === 'exact-target-uid-4500') {
          return {
            id: uid,
            data: {
              isAnonymous: false,
              providerId: 'twitter.com',
              isDeleted: true,
              deletedAt: '2026-09-15 18:00',
              currentHorseName: 'シンボリルドルフ',
            },
          };
        }
        return null;
      },
    };

    const deletedList = await fetchDeletedUsersForAdmin(undefined, deps);
    assert.equal(deletedOnlyRequested, true);
    assert.equal(deletedList.length, 1);
    assert.equal(deletedList[0].uid, 'old-deleted-uid-4999');
    assert.equal(deletedList[0].isDeleted, true);

    const directHit = await fetchUserByUidForAdmin('  exact-target-uid-4500  ', deps);
    assert.equal(lookedUpUid, 'exact-target-uid-4500');
    assert.equal(directHit?.uid, 'exact-target-uid-4500');
    assert.equal(directHit?.currentHorseName, 'シンボリルドルフ');

    // 不正なパス区切り文字や空白を含む文字列では Firestore 読み取りを発行せず安全に null を返すこと
    lookedUpUid = null;
    assert.equal(await fetchUserByUidForAdmin('users/subpath', deps), null);
    assert.equal(await fetchUserByUidForAdmin('has space', deps), null);
    assert.equal(await fetchUserByUidForAdmin('   ', deps), null);
    assert.equal(lookedUpUid, null);
  });

  test('restoreUserAccountByAdmin safely handles invocation', async () => {
    const result = await restoreUserAccountByAdmin('sample-uid');
    assert.equal(typeof result, 'boolean');
  });

  test('saveCloudPhraseByAdmin validates phrase schema and rejects invalid input', async () => {
    const invalidPhrase = {
      id: '',
      situation: 'test',
      phrase: '',
      explanation: 'test',
      category: 'feel',
      level: 'beginner',
      options: [],
    } as unknown as PhraseItem;

    const failRes = await saveCloudPhraseByAdmin(invalidPhrase, true);
    assert.equal(failRes.ok, false);
    assert.ok(failRes.error);

    const validPhrase: PhraseItem = {
      id: 'phrase-admin-test-999',
      situation: 'レース後の騎手インタビュー',
      phrase: 'He quickened up smartly in the final furlong.',
      literalTranslation: '残り1ハロンで鮮やかに加速した',
      explanation: 'quicken up は勝負どころで鋭く脚を伸ばす定番表現です。',
      category: 'reaction',
      level: 'intermediate',
      type: 'phrase',
      options: [
        { id: 'opt-1', text: '残り200mで鮮やかに切れ味を発揮して伸びた', isCorrect: true },
        { id: 'opt-2', text: '残り200mで脚色が鈍り失速した', isCorrect: false },
        { id: 'opt-3', text: '道中で掛かってしまい折り合いを欠いた', isCorrect: false },
        { id: 'opt-4', text: 'ゲート内で立ち遅れて後方からになった', isCorrect: false },
      ],
    };

    const okRes = await saveCloudPhraseByAdmin(validPhrase, true);
    assert.equal(okRes.ok, true);

    const list = await fetchAllCloudPhrasesForAdmin();
    assert.ok(Array.isArray(list));

    const toggleRes = await toggleCloudPhrasePublishByAdmin('', false);
    assert.equal(toggleRes, false);
  });
});
