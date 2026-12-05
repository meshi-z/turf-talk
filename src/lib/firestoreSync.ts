import { doc, getDoc, setDoc, onSnapshot, serverTimestamp } from 'firebase/firestore';
import { auth, db, isFirebaseConfigured } from './firebase.ts';
import {
  getLogicalDateString,
  getLogicalWeekMonday,
  isWeeklyRaceCompletedForWeek,
} from './logicalDate.ts';
import { evaluateStreakWithCarrotRescue } from './carrotBonus.ts';
import { MAX_WEEKLY_TRAINING_DAYS } from './conditionBonus.ts';
import { createDefaultCareerHorse, migrateToCareerHorse } from './careerCycle.ts';
import { validateAndSanitizeProgress } from './securityValidator.ts';
import { getMergedPhrases } from './phraseSync.ts';
import type { UserProgress } from '../types/index.ts';

export interface StoredUserAuthMeta {
  isAnonymous?: boolean;
  providerId?: string;
}

export interface CloudProgressResult {
  progress: UserProgress | null;
  isDeleted: boolean;
  exists?: boolean;
  error?: boolean;
  storedAuthMeta?: StoredUserAuthMeta;
}

export interface CloudSaveGuardParams {
  userId: string | null | undefined;
  syncedUserId: string | null;
  currentSerialized: string;
  lastSyncedSerialized: string | null;
  isAccountDeleted?: boolean;
}

export const USER_PROGRESS_STORAGE_KEY = 'turftalk_user_progress_v1';

const DEFAULT_BASE_PROGRESS: UserProgress = {
  lastTrainingDate: null,
  streakDays: 0,
  condition: 'heavy',
  horseName: 'ターフスター',
  horseWeight: 500,
  completedToday: false,
  learnedPhraseIds: [],
  lapCount: 1,
  lapLearnedPhraseIds: [],
  todayPhraseIds: [],
  todayWoodchipPhraseIds: [],
  completedCoursesToday: [],
  weekdayTrainingDays: 0,
  carrotCount: 1,
  lastCarrotUsedDate: null,
  currentWeekMonday: null,
  lastRaceWeekMonday: null,
  hasCompletedWeeklyRace: false,
  careerHorse: createDefaultCareerHorse(),
  hallOfFame: [],
  bookmarkedPhraseIds: [],
  phrasePartners: {},
};

/**
 * 新規ユーザーおよびログアウト・アカウント切り替え直後のクリーンな初期進捗データを生成する
 */
export function createInitialUserProgress(today: string = getLogicalDateString()): UserProgress {
  return {
    ...DEFAULT_BASE_PROGRESS,
    careerHorse: createDefaultCareerHorse(),
    hallOfFame: [],
    learnedPhraseIds: [],
    lapLearnedPhraseIds: [],
    todayPhraseIds: [],
    todayWoodchipPhraseIds: [],
    completedCoursesToday: [],
    bookmarkedPhraseIds: [],
    phrasePartners: {},
    currentWeekMonday: getLogicalWeekMonday(today),
  };
}

/**
 * 確定済みUIDからログアウト（null遷移）または別のUIDへ切り替わった際に、
 * 前のユーザーのメモリ進捗を即時初期化すべきか判定する。
 * 初回起動時（previousOwnerUid が null）や同一UIDでのアカウント昇格（linkWithPopup）・連携解除（unlink）では false を返す。
 */
export function shouldResetProgressForUserSwitch(
  previousOwnerUid: string | null | undefined,
  nextUid: string | null | undefined
): boolean {
  if (!previousOwnerUid) return false;
  if (!nextUid) return true;
  return previousOwnerUid !== nextUid;
}

/**
 * LocalStorage または Firestore から読み込んだ進捗データを、
 * 指定された論理日付・週替わり境界・愛馬マイグレーション・サニタイズルールに従って正規化する
 */
export function normalizeUserProgress(
  raw: Partial<UserProgress>,
  defaultProgress: UserProgress = DEFAULT_BASE_PROGRESS,
  today: string = getLogicalDateString()
): UserProgress {
  const todayMonday = getLogicalWeekMonday(today);
  const isSameDay = raw.lastTrainingDate === today;
  const savedStreak = typeof raw.streakDays === 'number' ? raw.streakDays : defaultProgress.streakDays;
  const savedCarrots = typeof raw.carrotCount === 'number' ? raw.carrotCount : defaultProgress.carrotCount;

  const alreadyRescuedToday = raw.lastCarrotUsedDate === today;
  const evalResult = alreadyRescuedToday
    ? {
        streakDays: savedStreak,
        carrotCount: savedCarrots,
        carrotsUsed: 0,
        rescuedByCarrot: false,
      }
    : evaluateStreakWithCarrotRescue(
        savedStreak,
        raw.lastTrainingDate ?? null,
        today,
        savedCarrots
      );

  const migratedHorse = migrateToCareerHorse(raw);

  const savedWeekMonday =
    typeof raw.currentWeekMonday === 'string' ? raw.currentWeekMonday : null;
  const isNewWeek = savedWeekMonday !== null && savedWeekMonday !== todayMonday;

  const restoredWeeklyDays = isNewWeek
    ? 0
    : typeof raw.weekdayTrainingDays === 'number'
      ? Math.max(0, Math.min(MAX_WEEKLY_TRAINING_DAYS, raw.weekdayTrainingDays))
      : 0;

  const lastRaceWeekMonday =
    typeof raw.lastRaceWeekMonday === 'string' ? raw.lastRaceWeekMonday : null;
  const completedWeeklyRace = isWeeklyRaceCompletedForWeek(lastRaceWeekMonday, today);

  const safeLapCount = typeof raw.lapCount === 'number' && raw.lapCount >= 1 ? raw.lapCount : 1;
  const rawLearnedIds = Array.isArray(raw.learnedPhraseIds)
    ? raw.learnedPhraseIds.filter((id): id is string => typeof id === 'string')
    : [];
  const safePhrasePartners =
    raw.phrasePartners && typeof raw.phrasePartners === 'object' ? raw.phrasePartners : {};

  // 旧バグ（全問達成時に learnedPhraseIds が空リセットされていた問題）からの非破壊復元:
  // 実在する正答実績（phrasePartners の記録キーおよび担当馬の learnedPhraseIdsInCareer）を統合して復元する
  const uniqueRawLearnedIds = Array.from(new Set(rawLearnedIds));
  const restoredLearnedIds =
    safeLapCount > 1
      ? Array.from(
          new Set([
            ...uniqueRawLearnedIds,
            ...Object.keys(safePhrasePartners),
            ...(migratedHorse.learnedPhraseIdsInCareer ?? []),
          ])
        )
      : uniqueRawLearnedIds;

  const restoredLapLearnedIds = Array.isArray(raw.lapLearnedPhraseIds)
    ? Array.from(
        new Set(raw.lapLearnedPhraseIds.filter((id): id is string => typeof id === 'string'))
      )
    : safeLapCount > 1 && uniqueRawLearnedIds.length >= getMergedPhrases().length
      ? []
      : uniqueRawLearnedIds;

  return validateAndSanitizeProgress({
    ...defaultProgress,
    ...raw,
    horseName: migratedHorse.name,
    horseWeight: migratedHorse.weight,
    streakDays: evalResult.streakDays,
    carrotCount: evalResult.carrotCount,
    lastCarrotUsedDate: evalResult.rescuedByCarrot ? today : raw.lastCarrotUsedDate ?? null,
    learnedPhraseIds: restoredLearnedIds,
    lapCount: safeLapCount,
    lapLearnedPhraseIds: restoredLapLearnedIds,
    todayPhraseIds: isSameDay && Array.isArray(raw.todayPhraseIds) ? raw.todayPhraseIds : [],
    todayWoodchipPhraseIds:
      isSameDay && Array.isArray(raw.todayWoodchipPhraseIds)
        ? raw.todayWoodchipPhraseIds
        : [],
    completedCoursesToday:
      isSameDay && Array.isArray(raw.completedCoursesToday)
        ? raw.completedCoursesToday
        : [],
    completedToday: isSameDay,
    weekdayTrainingDays: restoredWeeklyDays,
    currentWeekMonday: todayMonday,
    lastRaceWeekMonday,
    hasCompletedWeeklyRace: completedWeeklyRace,
    careerHorse: migratedHorse,
    hallOfFame: Array.isArray(raw.hallOfFame) ? raw.hallOfFame : [],
    bookmarkedPhraseIds: Array.isArray(raw.bookmarkedPhraseIds) ? raw.bookmarkedPhraseIds : [],
    phrasePartners: safePhrasePartners,
  }).sanitized;
}

/**
 * 初回クラウド同期完了前の上書きや、クラウドから受信した直後の同一データの書き戻しを抑止すべきか判定する
 */
export function shouldSkipCloudSave({
  userId,
  syncedUserId,
  currentSerialized,
  lastSyncedSerialized,
  isAccountDeleted,
}: CloudSaveGuardParams): boolean {
  if (!userId) return true;
  if (isAccountDeleted) return true;
  if (syncedUserId !== userId) return true;
  if (lastSyncedSerialized !== null && currentSerialized === lastSyncedSerialized) return true;
  return false;
}

export interface UserSummaryFields {
  learnedCount: number;
  progressPercent: number;
  streakDays: number;
  carrotCount: number;
  currentHorseName: string;
  currentHorseRoute: string;
  currentHorseWeek: number;
  totalRaceWins: number;
  totalHallOfFameCount: number;
}

export interface UserDocument extends UserSummaryFields {
  uid: string;
  isAnonymous: boolean;
  providerId: string;
  createdAt: unknown;
  updatedAt: unknown;
  lastActiveAt: unknown;
  isDeleted: boolean;
  deletedAt: string | null;
  progressData: UserProgress;
}

export interface SummaryCalcOptions {
  totalQuestionCount?: number;
  validPhraseIds?: ReadonlySet<string>;
}

/**
 * UserProgress から管理者検索・ソート用のサマリー数値を算出する
 * （問題追加・クラウド動的配信時も、現在のマスター問題総数を基準に消化率を算出）
 */
export function calculateUserSummary(
  progress: UserProgress,
  optionsOrTotal?: number | SummaryCalcOptions
): UserSummaryFields {
  const uniqueLearnedIds = Array.isArray(progress.learnedPhraseIds)
    ? Array.from(new Set(progress.learnedPhraseIds.filter((id): id is string => typeof id === 'string')))
    : [];

  const validPhraseIds =
    typeof optionsOrTotal === 'object' && optionsOrTotal !== null
      ? optionsOrTotal.validPhraseIds
      : undefined;

  const rawTotalCount =
    typeof optionsOrTotal === 'number'
      ? optionsOrTotal
      : optionsOrTotal?.totalQuestionCount ??
        (validPhraseIds ? validPhraseIds.size : getMergedPhrases().length);

  const safeTotalCount = Math.max(1, rawTotalCount);

  const learnedCount = validPhraseIds
    ? uniqueLearnedIds.filter((id) => validPhraseIds.has(id)).length
    : uniqueLearnedIds.length;

  const progressPercent =
    learnedCount >= safeTotalCount
      ? 100
      : Math.min(99.9, Math.round((learnedCount / safeTotalCount) * 1000) / 10);

  const careerHorse = progress.careerHorse;
  const raceHistory = careerHorse?.raceHistory || [];
  const currentWins = raceHistory.filter((r) => r.placementText === '1着' || r.score === 5).length;
  const hallOfFame = progress.hallOfFame || [];
  const hallOfFameWins = hallOfFame.reduce((acc, h) => acc + (typeof h.wins === 'number' ? h.wins : 0), 0);
  const totalRaceWins = currentWins + hallOfFameWins;

  return {
    learnedCount,
    progressPercent,
    streakDays: typeof progress.streakDays === 'number' ? progress.streakDays : 0,
    carrotCount: typeof progress.carrotCount === 'number' ? progress.carrotCount : 1,
    currentHorseName: careerHorse?.name || progress.horseName || 'ターフスター',
    currentHorseRoute: careerHorse?.routeId || 'classic',
    currentHorseWeek: careerHorse?.currentWeek || 1,
    totalRaceWins,
    totalHallOfFameCount: hallOfFame.length,
  };
}

/**
 * Firestore からユーザーの進捗データを取得する
 */
export async function fetchUserProgressFromFirestore(
  uid: string
): Promise<CloudProgressResult> {
  if (!isFirebaseConfigured() || !db || !uid) {
    return { progress: null, isDeleted: false };
  }

  try {
    const userDocRef = doc(db, 'users', uid);
    const snap = await getDoc(userDocRef);

    if (!snap.exists()) {
      return { progress: null, isDeleted: false, exists: false };
    }

    const data = snap.data() as Partial<UserDocument>;
    const storedAuthMeta: StoredUserAuthMeta = {
      isAnonymous: typeof data.isAnonymous === 'boolean' ? data.isAnonymous : undefined,
      providerId: typeof data.providerId === 'string' ? data.providerId : undefined,
    };
    if (data.isDeleted) {
      return { progress: null, isDeleted: true, exists: true, storedAuthMeta };
    }

    return {
      progress: data.progressData || null,
      isDeleted: false,
      exists: true,
      storedAuthMeta,
    };
  } catch (error) {
    console.warn('[firestoreSync] Failed to fetch user progress:', error);
    return { progress: null, isDeleted: false, error: true };
  }
}

/**
 * Firestore のユーザー進捗ドキュメントをリアルタイム購読（onSnapshot）する
 */
export function subscribeUserProgressFromFirestore(
  uid: string,
  onUpdate: (result: CloudProgressResult) => void,
  onError?: (error: unknown) => void
): () => void {
  if (!isFirebaseConfigured() || !db || !uid) {
    return () => {};
  }

  try {
    const userDocRef = doc(db, 'users', uid);
    const unsubscribe = onSnapshot(
      userDocRef,
      (snap) => {
        if (!snap.exists()) {
          onUpdate({ progress: null, isDeleted: false, exists: false });
          return;
        }

        const data = snap.data() as Partial<UserDocument>;
        const storedAuthMeta: StoredUserAuthMeta = {
          isAnonymous: typeof data.isAnonymous === 'boolean' ? data.isAnonymous : undefined,
          providerId: typeof data.providerId === 'string' ? data.providerId : undefined,
        };
        if (data.isDeleted) {
          onUpdate({ progress: null, isDeleted: true, exists: true, storedAuthMeta });
          return;
        }

        onUpdate({
          progress: data.progressData || null,
          isDeleted: false,
          exists: true,
          storedAuthMeta,
        });
      },
      (error) => {
        console.warn('[firestoreSync] Realtime user progress subscription error:', error);
        if (onError) {
          onError(error);
        }
      }
    );
    return unsubscribe;
  } catch (error) {
    console.warn('[firestoreSync] Failed to subscribe to user progress:', error);
    if (onError) {
      onError(error);
    }
    return () => {};
  }
}

export interface UserAuthMeta {
  isAnonymous?: boolean;
  providerId?: string;
}

/**
 * クラウド上に保存されている認証メタデータが現在の認証状態と不一致（または未設定）であり、
 * 補完・更新が必要かどうかを判定する
 */
export function shouldSyncUserAuthMeta(
  stored: StoredUserAuthMeta | undefined,
  desired: UserAuthMeta | undefined
): boolean {
  if (!desired || typeof desired.isAnonymous !== 'boolean' || !desired.providerId) {
    return false;
  }
  if (desired.providerId === 'offline') {
    return false;
  }
  return (
    stored?.isAnonymous !== desired.isAnonymous || stored?.providerId !== desired.providerId
  );
}

function resolveEffectiveAuthMeta(
  uid: string,
  userMeta?: UserAuthMeta,
  fallbackForCreate: boolean = false
): StoredUserAuthMeta {
  if (userMeta && (typeof userMeta.isAnonymous === 'boolean' || Boolean(userMeta.providerId))) {
    const providerId =
      typeof userMeta.providerId === 'string' && userMeta.providerId.trim().length > 0
        ? userMeta.providerId.trim()
        : userMeta.isAnonymous === true
          ? 'anonymous'
          : undefined;
    const isLinkedProvider = providerId === 'google.com' || providerId === 'twitter.com';
    const isAnonymous =
      typeof userMeta.isAnonymous === 'boolean'
        ? userMeta.isAnonymous
        : providerId !== undefined
          ? !isLinkedProvider
          : undefined;
    return { isAnonymous, providerId };
  }

  const currentAuthUser = auth?.currentUser;
  if (currentAuthUser && currentAuthUser.uid === uid) {
    const linkedProvider = currentAuthUser.providerData?.find(
      (p) => p.providerId.includes('google') || p.providerId.includes('twitter')
    );
    if (!currentAuthUser.isAnonymous && linkedProvider) {
      return {
        isAnonymous: false,
        providerId: linkedProvider.providerId.includes('google') ? 'google.com' : 'twitter.com',
      };
    }
    return {
      isAnonymous: true,
      providerId: 'anonymous',
    };
  }

  if (fallbackForCreate) {
    return {
      isAnonymous: true,
      providerId: 'anonymous',
    };
  }

  return {};
}

const userWriteQueues = new Map<string, Promise<unknown>>();

function enqueueUserWrite<T>(uid: string, task: () => Promise<T>): Promise<T> {
  const prev = userWriteQueues.get(uid) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const tracked = next.finally(() => {
    if (userWriteQueues.get(uid) === tracked) {
      userWriteQueues.delete(uid);
    }
  });
  userWriteQueues.set(uid, tracked);
  return next;
}

export interface FirestoreWriteDeps {
  isConfigured?: () => boolean;
  readDoc?: (uid: string) => Promise<{ exists: boolean; data?: Record<string, unknown> }>;
  writeDoc?: (uid: string, payload: Record<string, unknown>, mergeFields: string[]) => Promise<void>;
  createTimestamp?: () => unknown;
}

async function readUserDocSnapshot(
  uid: string,
  deps?: FirestoreWriteDeps
): Promise<{ exists: boolean; data?: Record<string, unknown> }> {
  if (deps?.readDoc) {
    return deps.readDoc(uid);
  }
  if (!db) {
    return { exists: false };
  }
  const snap = await getDoc(doc(db, 'users', uid));
  return {
    exists: snap.exists(),
    data: snap.exists() ? (snap.data() as Record<string, unknown>) : undefined,
  };
}

async function writeUserDocPayload(
  uid: string,
  payload: Record<string, unknown>,
  deps?: FirestoreWriteDeps
): Promise<void> {
  const mergeFields = Object.keys(payload);
  if (deps?.writeDoc) {
    await deps.writeDoc(uid, payload, mergeFields);
  } else if (db) {
    await setDoc(doc(db, 'users', uid), payload, { mergeFields });
  }
}

/**
 * 既存の users/{uid} ドキュメントが Firestore ルールの必須サマリーおよび progressData を満たしているか判定する
 */
export function hasValidStoredUserDocument(data: Record<string, unknown> | undefined): boolean {
  if (!data || typeof data !== 'object') return false;
  if (typeof data.uid !== 'string' || data.uid.length === 0) return false;
  if (typeof data.carrotCount !== 'number' || data.carrotCount < 0 || data.carrotCount > 3) return false;
  if (typeof data.streakDays !== 'number' || data.streakDays < 0) return false;
  if (typeof data.learnedCount !== 'number' || data.learnedCount < 0 || data.learnedCount > 1000) return false;
  if (typeof data.currentHorseWeek !== 'number' || data.currentHorseWeek < 1 || data.currentHorseWeek > 4) return false;
  if (typeof data.progressPercent !== 'number' || data.progressPercent < 0 || data.progressPercent > 100) return false;
  if (typeof data.currentHorseName !== 'string' || data.currentHorseName.length === 0) return false;
  if (typeof data.currentHorseRoute !== 'string' || data.currentHorseRoute.length === 0) return false;
  if (typeof data.totalRaceWins !== 'number' || data.totalRaceWins < 0) return false;
  if (typeof data.totalHallOfFameCount !== 'number' || data.totalHallOfFameCount < 0) return false;
  if (!data.progressData || typeof data.progressData !== 'object') return false;
  const progressRecord = data.progressData as Record<string, unknown>;
  if (typeof progressRecord.weekdayTrainingDays !== 'number') return false;
  return !validateAndSanitizeProgress(data.progressData as UserProgress).hasTampered;
}

async function saveUserProgressInternal(
  uid: string,
  progress: UserProgress,
  userMeta?: UserAuthMeta,
  summaryOptions?: number | SummaryCalcOptions,
  deps?: FirestoreWriteDeps,
  preReadSnapshot?: { exists: boolean; data?: Record<string, unknown> }
): Promise<boolean> {
  try {
    const existing = preReadSnapshot ?? (await readUserDocSnapshot(uid, deps));
    const safeProgress = validateAndSanitizeProgress(progress).sanitized;
    const summary = calculateUserSummary(safeProgress, summaryOptions);
    const makeTimestamp = deps?.createTimestamp ?? serverTimestamp;
    const resolvedMeta = resolveEffectiveAuthMeta(uid, userMeta, !existing.exists);

    const payload: Record<string, unknown> = {
      uid,
      ...summary,
      progressData: safeProgress,
      updatedAt: makeTimestamp(),
      lastActiveAt: makeTimestamp(),
      isDeleted: false,
      deletedAt: null,
    };

    if (!existing.exists) {
      payload.createdAt = makeTimestamp();
    }

    if (resolvedMeta.isAnonymous !== undefined) {
      payload.isAnonymous = resolvedMeta.isAnonymous;
    }
    if (resolvedMeta.providerId) {
      payload.providerId = resolvedMeta.providerId;
    }

    await writeUserDocPayload(uid, payload, deps);
    return true;
  } catch (error) {
    console.warn('[firestoreSync] Failed to save user progress:', error);
    return false;
  }
}

/**
 * ユーザーの進捗データを Firestore に保存（サニタイズ＋サマリー値自動更新）する。
 * 初回作成時のみ createdAt を記録し、以降の更新では上書きせず保持する。
 */
export async function saveUserProgressToFirestore(
  uid: string,
  progress: UserProgress,
  userMeta?: UserAuthMeta,
  summaryOptions?: number | SummaryCalcOptions,
  deps?: FirestoreWriteDeps
): Promise<boolean> {
  const configured = deps?.isConfigured ? deps.isConfigured() : isFirebaseConfigured() && Boolean(db);
  if (!configured || !uid) {
    return false;
  }

  return enqueueUserWrite(uid, () =>
    saveUserProgressInternal(uid, progress, userMeta, summaryOptions, deps)
  );
}

/**
 * アカウントを論理削除（Soft Delete）として記録する（物理削除は行わない）
 */
export async function markAccountDeletedInFirestore(
  uid: string,
  deps?: FirestoreWriteDeps
): Promise<boolean> {
  const configured = deps?.isConfigured ? deps.isConfigured() : isFirebaseConfigured() && Boolean(db);
  if (!configured || !uid) {
    return false;
  }

  return enqueueUserWrite(uid, async () => {
    try {
      const existing = await readUserDocSnapshot(uid, deps);
      const makeTimestamp = deps?.createTimestamp ?? serverTimestamp;
      const hasCompleteFields = existing.exists && hasValidStoredUserDocument(existing.data);
      const baseProgress =
        existing.data?.progressData && typeof existing.data.progressData === 'object'
          ? normalizeUserProgress(existing.data.progressData as Partial<UserProgress>)
          : validateAndSanitizeProgress(createInitialUserProgress()).sanitized;
      const resolvedMeta = resolveEffectiveAuthMeta(uid, undefined, !existing.exists);
      const fallbackFields = hasCompleteFields
        ? {}
        : {
            uid,
            ...calculateUserSummary(baseProgress),
            progressData: baseProgress,
            lastActiveAt: makeTimestamp(),
            ...(!existing.exists ? { createdAt: makeTimestamp() } : {}),
            ...(resolvedMeta.isAnonymous !== undefined
              ? { isAnonymous: resolvedMeta.isAnonymous }
              : {}),
            ...(resolvedMeta.providerId ? { providerId: resolvedMeta.providerId } : {}),
          };

      const payload: Record<string, unknown> = {
        ...fallbackFields,
        uid,
        isDeleted: true,
        deletedAt: new Date().toISOString(),
        updatedAt: makeTimestamp(),
      };

      await writeUserDocPayload(uid, payload, deps);
      return true;
    } catch (error) {
      console.warn('[firestoreSync] Failed to mark account as deleted:', error);
      return false;
    }
  });
}

/**
 * 論理削除されたアカウントを復旧する
 */
export async function restoreAccountInFirestore(uid: string): Promise<boolean> {
  if (!isFirebaseConfigured() || !db || !uid) {
    return false;
  }

  try {
    const userDocRef = doc(db, 'users', uid);
    await setDoc(
      userDocRef,
      {
        isDeleted: false,
        deletedAt: null,
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
    return true;
  } catch (error) {
    console.warn('[firestoreSync] Failed to restore account:', error);
    return false;
  }
}

export interface UpdateUserAuthMetaOptions extends FirestoreWriteDeps {
  fallbackProgress?: Partial<UserProgress>;
}

/**
 * ユーザーの認証連携メタデータ（isAnonymous, providerId）を Firestore に反映する。
 * ドキュメント未作成（または必須進捗フィールド欠損）の場合は、単体メタデータ書き込みによる
 * ルール拒否を防ぐため saveUserProgressToFirestore に委譲して完全な初期/現在データを保存する。
 */
export async function updateUserAuthMetaInFirestore(
  uid: string,
  meta: { isAnonymous: boolean; providerId: string },
  options?: UpdateUserAuthMetaOptions
): Promise<boolean> {
  const configured = options?.isConfigured ? options.isConfigured() : isFirebaseConfigured() && Boolean(db);
  if (!configured || !uid) {
    return false;
  }

  return enqueueUserWrite(uid, async () => {
    try {
      const existing = await readUserDocSnapshot(uid, options);

      if (!existing.exists || !hasValidStoredUserDocument(existing.data)) {
        const storedProgress =
          existing.data?.progressData && typeof existing.data.progressData === 'object'
            ? normalizeUserProgress(existing.data.progressData as Partial<UserProgress>)
            : options?.fallbackProgress
              ? normalizeUserProgress(options.fallbackProgress)
              : createInitialUserProgress();

        return await saveUserProgressInternal(
          uid,
          storedProgress,
          meta,
          undefined,
          options,
          existing
        );
      }

      const makeTimestamp = options?.createTimestamp ?? serverTimestamp;
      const payload: Record<string, unknown> = {
        uid,
        isAnonymous: meta.isAnonymous,
        providerId: meta.providerId,
        updatedAt: makeTimestamp(),
      };

      await writeUserDocPayload(uid, payload, options);
      return true;
    } catch (error) {
      console.warn('[firestoreSync] Failed to update user auth metadata:', error);
      return false;
    }
  });
}
