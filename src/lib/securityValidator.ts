import type { CareerHorse, UserProgress } from '../types/index.ts';

export const ALLOWED_CAREER_HORSE_KEYS: readonly (keyof CareerHorse)[] = [
  'generation',
  'name',
  'color',
  'routeId',
  'currentWeek',
  'weight',
  'hasTrained',
  'raceHistory',
  'learnedPhraseIdsInCareer',
];

export const ALLOWED_USER_PROGRESS_KEYS: readonly (keyof UserProgress)[] = [
  'lastTrainingDate',
  'streakDays',
  'condition',
  'horseName',
  'horseWeight',
  'completedToday',
  'learnedPhraseIds',
  'lapCount',
  'lapLearnedPhraseIds',
  'todayPhraseIds',
  'todayWoodchipPhraseIds',
  'completedCoursesToday',
  'weekdayTrainingDays',
  'carrotCount',
  'lastCarrotUsedDate',
  'currentWeekMonday',
  'lastRaceWeekMonday',
  'hasCompletedWeeklyRace',
  'careerHorse',
  'hallOfFame',
  'bookmarkedPhraseIds',
  'phrasePartners',
];

const ALLOWED_CAREER_HORSE_KEY_SET = new Set<string>(ALLOWED_CAREER_HORSE_KEYS);
const ALLOWED_USER_PROGRESS_KEY_SET = new Set<string>(ALLOWED_USER_PROGRESS_KEYS);

/**
 * ユーザー進捗データが改ざん・破損されていないか検証し、安全な範囲内に自己修復（サニタイズ）する
 */
export function validateAndSanitizeProgress(raw: UserProgress): {
  sanitized: UserProgress;
  hasTampered: boolean;
} {
  let hasTampered = false;
  const rawRecord = raw as unknown as Record<string, unknown>;

  for (const key of Object.keys(rawRecord)) {
    if (!ALLOWED_USER_PROGRESS_KEY_SET.has(key)) {
      hasTampered = true;
    }
  }

  // にんじん数 (0〜3)
  let carrotCount = typeof raw.carrotCount === 'number' && Number.isFinite(raw.carrotCount) ? raw.carrotCount : 1;
  if (carrotCount < 0 || carrotCount > 3) {
    carrotCount = Math.max(0, Math.min(3, carrotCount));
    hasTampered = true;
  }

  // 今週の調教消化日数 (0〜7)
  let weekdayTrainingDays =
    typeof raw.weekdayTrainingDays === 'number' && Number.isFinite(raw.weekdayTrainingDays)
      ? raw.weekdayTrainingDays
      : 0;
  if (weekdayTrainingDays < 0 || weekdayTrainingDays > 7) {
    weekdayTrainingDays = Math.max(0, Math.min(7, weekdayTrainingDays));
    hasTampered = true;
  }

  // 連続学習日数 (0以上)
  let streakDays = typeof raw.streakDays === 'number' && Number.isFinite(raw.streakDays) ? raw.streakDays : 0;
  if (streakDays < 0) {
    streakDays = 0;
    hasTampered = true;
  }

  // 馬体重 (350〜650kg)
  let horseWeight =
    typeof raw.horseWeight === 'number' && Number.isFinite(raw.horseWeight) ? raw.horseWeight : 484;
  if (horseWeight < 350 || horseWeight > 650) {
    horseWeight = 484;
    hasTampered = true;
  }

  // キャリア競走馬の整合性
  let careerHorse = raw.careerHorse;
  if (careerHorse && typeof careerHorse === 'object') {
    const horseRecord = careerHorse as unknown as Record<string, unknown>;
    for (const key of Object.keys(horseRecord)) {
      if (!ALLOWED_CAREER_HORSE_KEY_SET.has(key)) {
        hasTampered = true;
      }
    }

    let currentWeek = careerHorse.currentWeek;
    if (typeof currentWeek !== 'number' || !Number.isFinite(currentWeek) || currentWeek < 1 || currentWeek > 4) {
      currentWeek = Math.max(
        1,
        Math.min(4, typeof currentWeek === 'number' && Number.isFinite(currentWeek) ? currentWeek : 1)
      ) as 1 | 2 | 3 | 4;
      hasTampered = true;
    }

    let weight = careerHorse.weight;
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 350 || weight > 650) {
      weight = 484; // デフォルト安全体重
      hasTampered = true;
    }

    careerHorse = {
      generation:
        typeof careerHorse.generation === 'number' && Number.isFinite(careerHorse.generation) && careerHorse.generation >= 1
          ? Math.floor(careerHorse.generation)
          : 1,
      name: typeof careerHorse.name === 'string' && careerHorse.name.length > 0 ? careerHorse.name : 'ターフスター',
      color: careerHorse.color,
      routeId: careerHorse.routeId,
      currentWeek,
      weight,
      hasTrained: Boolean(careerHorse.hasTrained),
      raceHistory: Array.isArray(careerHorse.raceHistory) ? careerHorse.raceHistory : [],
      learnedPhraseIdsInCareer: Array.isArray(careerHorse.learnedPhraseIdsInCareer)
        ? careerHorse.learnedPhraseIdsInCareer
        : [],
    };
  }

  const picked: Record<string, unknown> = {};
  for (const key of ALLOWED_USER_PROGRESS_KEYS) {
    if (rawRecord[key] !== undefined) {
      picked[key] = rawRecord[key];
    }
  }

  const sanitized = {
    ...picked,
    carrotCount,
    weekdayTrainingDays,
    streakDays,
    horseWeight,
    careerHorse,
  } as unknown as UserProgress;

  return { sanitized, hasTampered };
}

/**
 * クラウド正本主義に基づき、ローカルデータとクラウドデータを安全にリコンサイル（調停・復元）する
 */
export function reconcileWithCloud(local: UserProgress, cloud: UserProgress): UserProgress {
  // クラウド側が最新・正本
  const { sanitized: safeCloud } = validateAndSanitizeProgress(cloud);
  return {
    ...local,
    ...safeCloud,
  };
}
