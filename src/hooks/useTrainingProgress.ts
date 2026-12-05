import { useState, useEffect, useRef } from 'react';
import type { CareerRouteId, CareerWeek, HorseCoatColor, TrainingCourse, UserProgress } from '../types';
import { calculateNextProgressAfterCompletion } from '../lib/dailyRotation';
import {
  getDayOfWeek,
  getDaysUntilWeekend,
  getAppMode,
  isWeekend,
  type DayOfWeek,
  type AppMode,
} from '../lib/dayMode';
import {
  MAX_WEEKLY_TRAINING_DAYS,
  getConditionFromDays,
  calculateRaceFeedback,
  resolveEffectiveHorseStatus,
  resolvePostTrainingHorseStatus,
} from '../lib/conditionBonus';
import {
  getLogicalDateString,
  calculateNextStreakOnCompletion,
  getLogicalWeekMonday,
  isWeeklyRaceCompletedForWeek,
  getDateStringForDayOfWeek,
} from '../lib/logicalDate';
import {
  calculateCarrotsFromRemainingReserves,
} from '../lib/carrotBonus';
import {
  createDefaultCareerHorse,
  updateCareerHorseAfterTraining,
  advanceCareerHorseAfterRace,
  generateRandomHorseName,
  rollHorseCoatColor,
  rerollHorseIdentity,
  changeHorseNameIfUnlocked,
  changeHorseRouteIfUnlocked,
  retireAndSpawnNextGeneration,
  getCurrentWeekRaceInfo,
} from '../lib/careerCycle';
import { calculateRacePlacement } from '../lib/raceMode';
import { INITIAL_PHRASES } from '../data/phrases';
import { createSampleHallOfFameHorses } from '../lib/hallOfFame';
import { recordNewPhrasePartners } from '../lib/phrasePartner';
import {
  logTrainingCompleted,
  logRaceCompleted,
  logHorseRetired,
  logPhraseBookmarked,
} from '../lib/analytics.ts';
import {
  createCloudSyncLifecycleController,
  fetchUserProgressFromFirestore,
  saveUserProgressToFirestore,
  subscribeUserProgressFromFirestore,
  updateUserAuthMetaInFirestore,
  shouldSyncUserAuthMeta,
  shouldDeferInitialGuestCloudCreate,
  normalizeUserProgress,
  shouldSkipCloudSave,
  createInitialUserProgress,
  shouldResetProgressForUserSwitch,
  USER_PROGRESS_STORAGE_KEY,
  type CloudProgressResult,
  type SummaryCalcOptions,
  type UserAuthMeta,
} from '../lib/firestoreSync.ts';

// 曜日連動の調教日数シミュレーション用テーブル（月: 0日, 火: 1日, 水: 2日, 木: 3日, 金: 4日, 土: 5日, 日: 5日）
const SIMULATED_WEEKDAY_DAYS_BY_DAY: Record<DayOfWeek, number> = {
  1: 0,
  2: 1,
  3: 2,
  4: 3,
  5: 4,
  6: 5,
  0: 5,
};

function buildSummaryOptions(
  activePhrases?: readonly { id: string }[]
): SummaryCalcOptions | undefined {
  if (!activePhrases || activePhrases.length === 0) {
    return undefined;
  }
  return {
    totalQuestionCount: activePhrases.length,
    validPhraseIds: new Set(activePhrases.map((p) => p.id)),
  };
}

export function useTrainingProgress(
  userId?: string | null,
  activePhrases?: readonly { id: string }[],
  onAccountDeleted?: () => void,
  userMeta?: UserAuthMeta
) {
  const [ownerUserId, setOwnerUserId] = useState<string | null>(userId ?? null);
  const [progress, setProgress] = useState<UserProgress>(() => {
    try {
      const saved = localStorage.getItem(USER_PROGRESS_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        return normalizeUserProgress(parsed);
      }
    } catch {
      // LocalStorage読み取り失敗時のフォールバック
    }
    return createInitialUserProgress();
  });

  const [debugDayOfWeek, setDebugDayOfWeek] = useState<DayOfWeek | null>(null);
  const [debugWeekdayDays, setDebugWeekdayDays] = useState<number | null>(null);
  const [debugCarrotCount, setDebugCarrotCount] = useState<number | null>(null);
  const [debugCareerWeek, setDebugCareerWeek] = useState<CareerWeek | null>(null);
  const [debugRaceCompleted, setDebugRaceCompleted] = useState<boolean | null>(null);

  // ログアウト（null遷移）または別UIDへ切り替わった際は、通信完了や描画より前にメモリ状態を即時初期化する
  if (shouldResetProgressForUserSwitch(ownerUserId, userId)) {
    setOwnerUserId(userId ?? null);
    setProgress(createInitialUserProgress());
    setDebugDayOfWeek(null);
    setDebugWeekdayDays(null);
    setDebugCarrotCount(null);
    setDebugCareerWeek(null);
    setDebugRaceCompleted(null);
  } else if (ownerUserId === null && userId) {
    setOwnerUserId(userId);
  }

  const syncedUserIdRef = useRef<string | null>(null);
  const lastSyncedSerializedRef = useRef<string | null>(null);
  const isAccountDeletedRef = useRef<boolean>(false);
  const hasCloudDocumentRef = useRef<boolean>(false);
  const initialCreatingUserIdRef = useRef<string | null>(null);
  const syncedAuthMetaKeyRef = useRef<string | null>(null);
  const latestProgressRef = useRef<UserProgress>(progress);
  const activePhrasesRef = useRef<readonly { id: string }[] | undefined>(activePhrases);
  const onAccountDeletedRef = useRef<(() => void) | undefined>(onAccountDeleted);
  const userMetaRef = useRef<UserAuthMeta | undefined>(userMeta);
  const persistProgressToCloud = (
    targetUserId: string,
    targetProgress: UserProgress,
    serialized: string
  ): Promise<void> => {
    const isInitialCreate = !hasCloudDocumentRef.current;
    if (isInitialCreate) {
      if (initialCreatingUserIdRef.current === targetUserId) {
        return Promise.resolve();
      }
      initialCreatingUserIdRef.current = targetUserId;
    }
    lastSyncedSerializedRef.current = serialized;
    return saveUserProgressToFirestore(
      targetUserId,
      targetProgress,
      userMetaRef.current,
      buildSummaryOptions(activePhrasesRef.current)
    )
      .then((ok) => {
        if (isInitialCreate && initialCreatingUserIdRef.current === targetUserId) {
          initialCreatingUserIdRef.current = null;
        }
        if (ok) {
          hasCloudDocumentRef.current = true;
        } else if (lastSyncedSerializedRef.current === serialized) {
          lastSyncedSerializedRef.current = null;
        }
      })
      .catch((err) => {
        if (isInitialCreate && initialCreatingUserIdRef.current === targetUserId) {
          initialCreatingUserIdRef.current = null;
        }
        if (lastSyncedSerializedRef.current === serialized) {
          lastSyncedSerializedRef.current = null;
        }
        console.warn('[useTrainingProgress] Cloud progress sync failed:', err);
      });
  };

  latestProgressRef.current = progress;
  activePhrasesRef.current = activePhrases;
  onAccountDeletedRef.current = onAccountDeleted;
  userMetaRef.current = userMeta;

  // Firestore クラウドデータ同期（onSnapshot リアルタイム購読 + visibilitychange / focus / online 時の再同期）
  useEffect(() => {
    if (!userId) {
      syncedUserIdRef.current = null;
      lastSyncedSerializedRef.current = null;
      isAccountDeletedRef.current = false;
      hasCloudDocumentRef.current = false;
      initialCreatingUserIdRef.current = null;
      syncedAuthMetaKeyRef.current = null;
      return;
    }

    if (syncedUserIdRef.current !== userId) {
      syncedUserIdRef.current = null;
      lastSyncedSerializedRef.current = null;
      isAccountDeletedRef.current = false;
      hasCloudDocumentRef.current = false;
      initialCreatingUserIdRef.current = null;
      syncedAuthMetaKeyRef.current = null;
    }

    let isMounted = true;

    const applyCloudResult = (result: CloudProgressResult) => {
      if (!isMounted || result.error) return;

      if (result.isDeleted) {
        const wasAlreadyDeleted = isAccountDeletedRef.current;
        isAccountDeletedRef.current = true;
        hasCloudDocumentRef.current = true;
        syncedUserIdRef.current = userId;
        lastSyncedSerializedRef.current = JSON.stringify(latestProgressRef.current);
        if (!wasAlreadyDeleted) {
          onAccountDeletedRef.current?.();
        }
        return;
      }

      isAccountDeletedRef.current = false;

      if (result.progress) {
        hasCloudDocumentRef.current = true;
        const normalizedCloud = normalizeUserProgress(result.progress);
        const serializedCloud = JSON.stringify(normalizedCloud);
        lastSyncedSerializedRef.current = serializedCloud;
        syncedUserIdRef.current = userId;
        initialCreatingUserIdRef.current = null;
        setProgress((prev) => (JSON.stringify(prev) === serializedCloud ? prev : normalizedCloud));

        const currentMeta = userMetaRef.current;
        if (
          currentMeta &&
          typeof currentMeta.isAnonymous === 'boolean' &&
          currentMeta.providerId &&
          shouldSyncUserAuthMeta(result.storedAuthMeta, currentMeta)
        ) {
          const metaSyncKey = `${userId}:${String(currentMeta.isAnonymous)}:${currentMeta.providerId}`;
          if (syncedAuthMetaKeyRef.current !== metaSyncKey) {
            syncedAuthMetaKeyRef.current = metaSyncKey;
            updateUserAuthMetaInFirestore(
              userId,
              {
                isAnonymous: currentMeta.isAnonymous,
                providerId: currentMeta.providerId,
              },
              { fallbackProgress: normalizedCloud }
            )
              .then((ok) => {
                if (!ok && syncedAuthMetaKeyRef.current === metaSyncKey) {
                  syncedAuthMetaKeyRef.current = null;
                }
              })
              .catch((err) => {
                if (syncedAuthMetaKeyRef.current === metaSyncKey) {
                  syncedAuthMetaKeyRef.current = null;
                }
                console.warn('[useTrainingProgress] Auth metadata sync failed:', err);
              });
          }
        } else if (
          currentMeta &&
          typeof currentMeta.isAnonymous === 'boolean' &&
          currentMeta.providerId
        ) {
          syncedAuthMetaKeyRef.current = `${userId}:${String(currentMeta.isAnonymous)}:${currentMeta.providerId}`;
        }
        return;
      }

      if (result.exists === false) {
        hasCloudDocumentRef.current = false;
        syncedUserIdRef.current = userId;
        const currentProgress = latestProgressRef.current;

        // 未連携ゲストかつ初期未操作状態の場合はクラウド初期ドキュメント作成を控え、
        // 未保存データを同期済みと誤認しないよう lastSyncedSerializedRef は null のまま維持する
        if (shouldDeferInitialGuestCloudCreate(currentProgress, userMetaRef.current)) {
          lastSyncedSerializedRef.current = null;
          return;
        }

        void persistProgressToCloud(userId, currentProgress, JSON.stringify(currentProgress));
      }
    };

    const syncController = createCloudSyncLifecycleController({
      subscribe: (onUpdate, onError) =>
        subscribeUserProgressFromFirestore(userId, onUpdate, onError),
      fetchOnce: () => fetchUserProgressFromFirestore(userId),
      onResult: applyCloudResult,
      isDocumentHidden: () =>
        typeof document !== 'undefined' && document.visibilityState === 'hidden',
    });

    syncController.start();

    const handleVisibilityChange = () => {
      syncController.handleVisibilityChange();
    };

    const handleWindowFocus = () => {
      syncController.handleWindowFocus();
    };

    const handleOnline = () => {
      const currentProgress = latestProgressRef.current;
      const serialized = JSON.stringify(currentProgress);
      const isDeferredUntouchedGuest = shouldDeferInitialGuestCloudCreate(
        currentProgress,
        userMetaRef.current
      );
      // オフライン中に完了した未送信の進捗変更がある場合は、古いクラウドデータの巻き戻しを防ぐため先に保存してから購読を再開する
      if (
        !shouldSkipCloudSave({
          userId,
          syncedUserId: syncedUserIdRef.current,
          currentSerialized: serialized,
          lastSyncedSerialized: lastSyncedSerializedRef.current,
          isAccountDeleted: isAccountDeletedRef.current,
          hasCloudDocument: hasCloudDocumentRef.current,
          isDeferredUntouchedGuest,
        })
      ) {
        void persistProgressToCloud(userId, currentProgress, serialized).finally(() => {
          syncController.handleOnline();
        });
        return;
      }
      syncController.handleOnline();
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleWindowFocus);
      window.addEventListener('online', handleOnline);
    }

    return () => {
      isMounted = false;
      syncController.dispose();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', handleWindowFocus);
        window.removeEventListener('online', handleOnline);
      }
    };
  }, [userId]);

  useEffect(() => {
    if (!userId || ownerUserId !== userId) {
      return;
    }
    latestProgressRef.current = progress;
    const serialized = JSON.stringify(progress);
    try {
      localStorage.setItem(USER_PROGRESS_STORAGE_KEY, serialized);
    } catch {
      // 保存エラーは無視
    }
    const isDeferredUntouchedGuest = shouldDeferInitialGuestCloudCreate(
      progress,
      userMetaRef.current
    );
    if (
      shouldSkipCloudSave({
        userId,
        syncedUserId: syncedUserIdRef.current,
        currentSerialized: serialized,
        lastSyncedSerialized: lastSyncedSerializedRef.current,
        isAccountDeleted: isAccountDeletedRef.current,
        hasCloudDocument: hasCloudDocumentRef.current,
        isDeferredUntouchedGuest,
      })
    ) {
      return;
    }
    void persistProgressToCloud(userId, progress, serialized);
  }, [progress, userId, ownerUserId]);

  const actualTodayStr = getLogicalDateString();
  const currentMonday = getLogicalWeekMonday(actualTodayStr);
  const actualDayOfWeek = getDayOfWeek(actualTodayStr);
  const effectiveDayOfWeek: DayOfWeek = debugDayOfWeek !== null ? debugDayOfWeek : actualDayOfWeek;
  const effectiveTodayString: string =
    debugDayOfWeek !== null
      ? getDateStringForDayOfWeek(currentMonday, debugDayOfWeek)
      : actualTodayStr;
  const effectiveMonday = getLogicalWeekMonday(effectiveTodayString);
  const isSameWeekProgress =
    !progress.currentWeekMonday || progress.currentWeekMonday === effectiveMonday;
  const actualWeeklyDays = isSameWeekProgress ? progress.weekdayTrainingDays : 0;
  const appMode: AppMode = getAppMode(effectiveDayOfWeek);
  const daysUntilWeekend: number = getDaysUntilWeekend(effectiveDayOfWeek);
  const isWeekendDay: boolean = isWeekend(effectiveDayOfWeek);

  const actualRaceCompleted = isWeeklyRaceCompletedForWeek(
    progress.lastRaceWeekMonday,
    effectiveTodayString
  );
  const effectiveRaceCompleted: boolean =
    debugRaceCompleted !== null ? debugRaceCompleted : actualRaceCompleted;

  // 週間調教日数の実効値と、それに基づく余力ヒント数
  // 手動で debugWeekdayDays が設定されている場合はそれを最優先。
  // debugDayOfWeek のみが指定されている場合は、未調教・未出走のデモ初期状態のみ曜日連動日数を自動シミュレート。
  const hasProgressThisWeek = effectiveRaceCompleted || actualWeeklyDays > 0;
  const effectiveWeekdayDays =
    debugWeekdayDays !== null
      ? debugWeekdayDays
      : debugDayOfWeek !== null && !hasProgressThisWeek
        ? SIMULATED_WEEKDAY_DAYS_BY_DAY[debugDayOfWeek]
        : actualWeeklyDays;
  const conditionTier = getConditionFromDays(effectiveWeekdayDays);

  const effectiveHorseStatus = resolveEffectiveHorseStatus({
    savedCondition: progress.condition,
    savedWeight: progress.horseWeight,
    weekdayTrainingDays: actualWeeklyDays,
    isSameWeek: isSameWeekProgress,
    hasCompletedWeeklyRace: effectiveRaceCompleted,
    hasTrained: progress.careerHorse.hasTrained,
    debugWeekdayDays,
    debugDayOfWeek,
    simulatedWeekdayDays:
      debugDayOfWeek !== null ? SIMULATED_WEEKDAY_DAYS_BY_DAY[debugDayOfWeek] : undefined,
  });

  const effectiveCarrots =
    debugCarrotCount !== null ? debugCarrotCount : progress.carrotCount;

  const effectiveCareerWeek: CareerWeek =
    debugCareerWeek !== null ? debugCareerWeek : progress.careerHorse.currentWeek;

  // 仮想日・当日における調教完了状態
  const isCompletedOnEffectiveDate = progress.lastTrainingDate === effectiveTodayString;
  const effectiveCompletedCoursesToday = isCompletedOnEffectiveDate
    ? (progress.completedCoursesToday ?? [])
    : [];

  const recordTodayPhrases = (phraseIds: string[], course: TrainingCourse = 'uphill') => {
    setProgress((prev) => {
      if (course === 'woodchip') {
        const currentWoodchip = prev.todayWoodchipPhraseIds ?? [];
        if (currentWoodchip.length > 0 && currentWoodchip.join(',') === phraseIds.join(',')) {
          return prev;
        }
        return {
          ...prev,
          todayWoodchipPhraseIds: phraseIds,
        };
      }

      if (prev.todayPhraseIds.length > 0 && prev.todayPhraseIds.join(',') === phraseIds.join(',')) {
        return prev;
      }
      return {
        ...prev,
        todayPhraseIds: phraseIds,
      };
    });
  };

  const markTrainingCompleted = (
    _score: number,
    correctPhraseIds: string[] = [],
    sessionPhraseIds: string[] = [],
    course: TrainingCourse = 'uphill',
    totalPhrasesCount?: number
  ) => {
    const today = effectiveTodayString;
    const todayMonday = getLogicalWeekMonday(today);
    setProgress((prev) => {
      const isAlreadyCompletedToday = prev.lastTrainingDate === today;
      const nextStreak = isAlreadyCompletedToday
        ? prev.streakDays
        : calculateNextStreakOnCompletion(prev.streakDays, prev.lastTrainingDate, today);

      const isSameWeek = !prev.currentWeekMonday || prev.currentWeekMonday === todayMonday;
      const baseWeeklyDays = isSameWeek ? prev.weekdayTrainingDays : 0;
      const completedRaceThisWeek = isWeeklyRaceCompletedForWeek(prev.lastRaceWeekMonday, today);

      const nextWeekdayDays = isAlreadyCompletedToday
        ? baseWeeklyDays
        : Math.min(MAX_WEEKLY_TRAINING_DAYS, baseWeeklyDays + 1);

      // 調教日数に応じたコンディション・馬体重を算出（同週末レース完走後は絞り込み体重・昇格調子を維持）
      const nextStatus = resolvePostTrainingHorseStatus({
        prevCondition: prev.condition,
        prevWeight: prev.horseWeight,
        nextWeekdayDays,
        isSameWeek,
        hasCompletedRaceThisWeek: completedRaceThisWeek,
      });

      const activeList = activePhrasesRef.current;
      const validMasterIds =
        activeList && activeList.length > 0 ? activeList.map((p) => p.id) : undefined;
      const effectiveTotalCount =
        totalPhrasesCount ?? validMasterIds?.length ?? INITIAL_PHRASES.length;

      const { nextLearnedIds, nextLapCount, nextLapLearnedIds } =
        calculateNextProgressAfterCompletion(
          prev.learnedPhraseIds,
          prev.lapCount,
          correctPhraseIds,
          effectiveTotalCount,
          prev.lapLearnedPhraseIds,
          validMasterIds
        );

      const nextTodayPhraseIds =
        course === 'uphill'
          ? (prev.todayPhraseIds.length > 0 ? prev.todayPhraseIds : sessionPhraseIds)
          : prev.todayPhraseIds;

      const nextTodayWoodchipPhraseIds =
        course === 'woodchip'
          ? ((prev.todayWoodchipPhraseIds && prev.todayWoodchipPhraseIds.length > 0)
              ? prev.todayWoodchipPhraseIds
              : sessionPhraseIds)
          : (prev.todayWoodchipPhraseIds ?? []);

      const nextCompletedCourses = Array.from(
        new Set([...(prev.completedCoursesToday ?? []), course])
      );

      const nextCareerHorse = updateCareerHorseAfterTraining(
        prev.careerHorse,
        correctPhraseIds,
        nextStatus.horseWeight
      );

      const nextPhrasePartners = recordNewPhrasePartners(
        prev.phrasePartners,
        correctPhraseIds,
        prev.careerHorse
      );

      return {
        ...prev,
        lastTrainingDate: today,
        streakDays: nextStreak,
        condition: nextStatus.condition,
        horseWeight: nextStatus.horseWeight,
        completedToday: true,
        learnedPhraseIds: nextLearnedIds,
        lapCount: nextLapCount,
        lapLearnedPhraseIds: nextLapLearnedIds,
        todayPhraseIds: nextTodayPhraseIds,
        todayWoodchipPhraseIds: nextTodayWoodchipPhraseIds,
        completedCoursesToday: nextCompletedCourses,
        weekdayTrainingDays: nextWeekdayDays,
        currentWeekMonday: todayMonday,
        hasCompletedWeeklyRace: completedRaceThisWeek,
        careerHorse: nextCareerHorse,
        phrasePartners: nextPhrasePartners,
      };
    });
    logTrainingCompleted({
      course,
      score: _score,
      learnedCount: correctPhraseIds.length,
    });
  };

  /**
   * レース完了時のステータス変動、余力温存にんじんボーナス、次週へのキャリア進行、および当該週末の出走済記録
   */
  const markRaceCompleted = (score: number, remainingReserves: number = 0) => {
    const today = effectiveTodayString;
    const todayMonday = getLogicalWeekMonday(today);
    const activeWeek: CareerWeek =
      debugCareerWeek !== null ? debugCareerWeek : progress.careerHorse.currentWeek;
    const feedback = calculateRaceFeedback(
      score,
      effectiveHorseStatus.horseWeight,
      effectiveHorseStatus.condition
    );
    const carrotBonus = calculateCarrotsFromRemainingReserves(progress.carrotCount, remainingReserves);
    const placement = calculateRacePlacement(score, activeWeek);

    const horseForRace = {
      ...progress.careerHorse,
      currentWeek: activeWeek,
    };

    const careerAdvance = advanceCareerHorseAfterRace(
      horseForRace,
      score,
      placement.rankText,
      feedback.nextWeight
    );

    setProgress((prev) => ({
      ...prev,
      horseWeight: feedback.nextWeight,
      condition: feedback.nextCondition,
      carrotCount: carrotBonus.nextCarrots,
      currentWeekMonday: todayMonday,
      lastRaceWeekMonday: todayMonday,
      hasCompletedWeeklyRace: true,
      careerHorse: careerAdvance.nextHorse,
    }));

    if (debugCareerWeek !== null && careerAdvance.steppedUp) {
      setDebugCareerWeek(careerAdvance.nextWeek);
    }
    if (debugRaceCompleted !== null) {
      setDebugRaceCompleted(true);
    }

    const raceInfo = getCurrentWeekRaceInfo(horseForRace.routeId, activeWeek);
    const placementNumber = score === 5 ? 1 : score === 4 ? 2 : score >= 2 ? 6 - score : 6;
    logRaceCompleted({
      grade: raceInfo.grade,
      raceName: raceInfo.raceName,
      placement: placementNumber,
      placementText: placement.rankText,
      horseName: horseForRace.name,
      routeId: horseForRace.routeId,
      score,
    });

    return {
      feedback,
      carrotBonus,
      careerAdvance,
    };
  };

  /**
   * 未調教（ロック前）の場合のみ馬名を安全にサニタイズして更新する
   */
  const updateHorseName = (newName: string) => {
    setProgress((prev) => {
      const nextHorse = changeHorseNameIfUnlocked(prev.careerHorse, newName);
      return {
        ...prev,
        horseName: nextHorse.name,
        careerHorse: nextHorse,
      };
    });
  };

  /**
   * 「🎲 命名」実行時、未調教（ロック前）であれば馬名と毛色を同時にランダム再抽選して更新する
   */
  const regenerateHorseName = (): string => {
    const nextHorse = rerollHorseIdentity(progress.careerHorse);
    setProgress((prev) => {
      if (prev.careerHorse.hasTrained) return prev;
      return {
        ...prev,
        horseName: nextHorse.name,
        careerHorse: {
          ...prev.careerHorse,
          name: nextHorse.name,
          color: nextHorse.color,
        },
      };
    });
    return nextHorse.name;
  };

  /**
   * 未調教（ロック前）の場合のみキャリア路線（8大路線）を変更する
   */
  const updateCareerRoute = (routeId: CareerRouteId) => {
    setProgress((prev) => ({
      ...prev,
      careerHorse: changeHorseRouteIfUnlocked(prev.careerHorse, routeId),
    }));
  };

  /**
   * 毛色を重み付き抽選で再設定する（デバッグ用）
   */
  const rerollHorseCoatColor = (): HorseCoatColor => {
    const nextColor = rollHorseCoatColor();
    setProgress((prev) => ({
      ...prev,
      careerHorse: {
        ...prev.careerHorse,
        color: nextColor,
      },
    }));
    return nextColor;
  };

  /**
   * フレーズのお気に入り・要復習ブックマークをトグルする
   */
  const toggleBookmarkPhrase = (phraseId: string) => {
    setProgress((prev) => {
      const current = prev.bookmarkedPhraseIds ?? [];
      const willBookmark = !current.includes(phraseId);
      logPhraseBookmarked({ phraseId, isBookmarked: willBookmark });
      const next = current.includes(phraseId)
        ? current.filter((id) => id !== phraseId)
        : [...current, phraseId];
      return {
        ...prev,
        bookmarkedPhraseIds: next,
      };
    });
  };

  /**
   * 現在の愛馬を引退させて殿堂入り記録へ追加し、次世代（generation + 1）の新馬へ世代交代する。
   * ユーザー全体の連続学習ストリーク（streakDays）、にんじん所持数、習得フレーズ（learnedPhraseIds / lapCount）はそのまま引き継ぐ。
   */
  const retireCurrentHorse = (nextOverrides?: {
    name?: string;
    color?: HorseCoatColor;
    routeId?: CareerRouteId;
  }) => {
    const today = effectiveTodayString;
    const todayMonday = getLogicalWeekMonday(today);

    setProgress((prev) => {
      const { retiredRecord, nextHorse } = retireAndSpawnNextGeneration(
        prev.careerHorse,
        today,
        nextOverrides
      );
      const existingHoF = Array.isArray(prev.hallOfFame) ? prev.hallOfFame : [];
      const epithet = retiredRecord.titles && retiredRecord.titles.length > 0 ? retiredRecord.titles[0] : '';
      logHorseRetired({
        generation: prev.careerHorse.generation,
        totalWins: retiredRecord.wins,
        hallOfFame: retiredRecord.wins >= 2,
        epithet,
        careerWeeks: prev.careerHorse.currentWeek,
      });

      const nextHorseWithInitialWeight = {
        ...nextHorse,
        weight: 500,
      };

      return {
        ...prev,
        horseName: nextHorseWithInitialWeight.name,
        horseWeight: 500,
        condition: 'heavy',
        weekdayTrainingDays: 0,
        currentWeekMonday: todayMonday,
        lastRaceWeekMonday: prev.lastRaceWeekMonday ?? null,
        hasCompletedWeeklyRace: prev.hasCompletedWeeklyRace ?? false,
        careerHorse: nextHorseWithInitialWeight,
        hallOfFame: [retiredRecord, ...existingHoF],
      };
    });

    setDebugCareerWeek(null);
    setDebugWeekdayDays(null);
    setDebugRaceCompleted(null);
  };

  const addSampleHallOfFameForDemo = () => {
    const samples = createSampleHallOfFameHorses();
    setProgress((prev) => {
      const currentHoF = Array.isArray(prev.hallOfFame) ? prev.hallOfFame : [];
      const existingIds = new Set(currentHoF.map((h) => h.id));
      const newSamples = samples.filter((s) => !existingIds.has(s.id));
      return {
        ...prev,
        hallOfFame: [...newSamples, ...currentHoF],
      };
    });
  };

  const resetProgressForDemo = () => {
    const today = getLogicalDateString();
    const freshHorse = createDefaultCareerHorse({
      name: generateRandomHorseName(),
      color: rollHorseCoatColor(),
    });
    setProgress({
      ...createInitialUserProgress(today),
      horseName: freshHorse.name,
      careerHorse: freshHorse,
    });
    setDebugDayOfWeek(null);
    setDebugWeekdayDays(null);
    setDebugCarrotCount(null);
    setDebugCareerWeek(null);
    setDebugRaceCompleted(null);
  };

  return {
    progress: {
      ...progress,
      horseName: progress.careerHorse.name,
      condition: effectiveHorseStatus.condition,
      horseWeight: effectiveHorseStatus.horseWeight,
      weekdayTrainingDays: effectiveWeekdayDays,
      carrotCount: effectiveCarrots,
      hasCompletedWeeklyRace: effectiveRaceCompleted,
      completedToday: isCompletedOnEffectiveDate,
      completedCoursesToday: effectiveCompletedCoursesToday,
      todayPhraseIds: isCompletedOnEffectiveDate ? progress.todayPhraseIds : [],
      todayWoodchipPhraseIds: isCompletedOnEffectiveDate ? (progress.todayWoodchipPhraseIds ?? []) : [],
      bookmarkedPhraseIds: progress.bookmarkedPhraseIds ?? [],
      phrasePartners: progress.phrasePartners ?? {},
      careerHorse: {
        ...progress.careerHorse,
        currentWeek: effectiveCareerWeek,
        weight: effectiveHorseStatus.horseWeight,
      },
    },
    conditionTier,
    recordTodayPhrases,
    markTrainingCompleted,
    markRaceCompleted,
    updateHorseName,
    regenerateHorseName,
    updateCareerRoute,
    rerollHorseCoatColor,
    retireCurrentHorse,
    resetProgressForDemo,
    addSampleHallOfFameForDemo,
    toggleBookmarkPhrase,
    todayString: effectiveTodayString,
    debugDayOfWeek,
    setDebugDayOfWeek,
    actualDayOfWeek,
    effectiveDayOfWeek,
    appMode,
    daysUntilWeekend,
    isWeekendDay,
    debugWeekdayDays,
    setDebugWeekdayDays,
    effectiveWeekdayDays,
    debugCarrotCount,
    setDebugCarrotCount,
    debugCareerWeek,
    setDebugCareerWeek,
    effectiveCareerWeek,
    debugRaceCompleted,
    setDebugRaceCompleted,
    hasCompletedWeeklyRace: effectiveRaceCompleted,
  };
}
