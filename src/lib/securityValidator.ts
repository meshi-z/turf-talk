import type { CareerHorse, HorseCondition, UserProgress } from '../types/index.ts';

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
const VALID_CONDITIONS = new Set<HorseCondition>(['heavy', 'flat', 'up', 'peak']);

function createSafeFallbackCareerHorse(): CareerHorse {
  return {
    generation: 1,
    name: 'ターフスター',
    color: '鹿毛',
    routeId: 'classic-colt',
    currentWeek: 1,
    weight: 484,
    hasTrained: false,
    raceHistory: [],
    learnedPhraseIdsInCareer: [],
  };
}

/**
 * ユーザー進捗データが改ざん・破損されていないか検証し、安全な範囲内に自己修復（サニタイズ）する
 */
export function validateAndSanitizeProgress(raw: UserProgress): {
  sanitized: UserProgress;
  hasTampered: boolean;
} {
  let hasTampered = false;
  const rawRecord = (raw && typeof raw === 'object' ? raw : {}) as unknown as Record<string, unknown>;

  for (const key of Object.keys(rawRecord)) {
    if (!ALLOWED_USER_PROGRESS_KEY_SET.has(key)) {
      hasTampered = true;
    }
  }

  // lastTrainingDate (null または 20文字以下の文字列)
  let lastTrainingDate: string | null = null;
  if (raw.lastTrainingDate === null) {
    lastTrainingDate = null;
  } else if (typeof raw.lastTrainingDate === 'string' && raw.lastTrainingDate.length <= 20) {
    lastTrainingDate = raw.lastTrainingDate;
  } else {
    hasTampered = true;
  }

  // コンディション ('heavy' | 'flat' | 'up' | 'peak')
  let condition: HorseCondition = 'heavy';
  if (typeof raw.condition === 'string' && VALID_CONDITIONS.has(raw.condition as HorseCondition)) {
    condition = raw.condition as HorseCondition;
  } else {
    hasTampered = true;
  }

  // 馬名 (1〜50文字)
  let horseName = 'ターフスター';
  if (typeof raw.horseName === 'string' && raw.horseName.length >= 1 && raw.horseName.length <= 50) {
    horseName = raw.horseName;
  } else {
    hasTampered = true;
  }

  // 当日完了フラグ
  let completedToday = false;
  if (typeof raw.completedToday === 'boolean') {
    completedToday = raw.completedToday;
  } else {
    hasTampered = true;
  }

  // 習得済み・本日出題フレーズ配列と周回数
  let learnedPhraseIds: string[] = [];
  if (Array.isArray(raw.learnedPhraseIds) && raw.learnedPhraseIds.length <= 1000) {
    learnedPhraseIds = raw.learnedPhraseIds;
  } else {
    hasTampered = true;
  }

  let lapCount = 1;
  if (typeof raw.lapCount === 'number' && Number.isFinite(raw.lapCount) && raw.lapCount >= 1 && raw.lapCount <= 10000) {
    lapCount = Math.floor(raw.lapCount);
  } else {
    hasTampered = true;
  }

  let todayPhraseIds: string[] = [];
  if (Array.isArray(raw.todayPhraseIds) && raw.todayPhraseIds.length <= 20) {
    todayPhraseIds = raw.todayPhraseIds;
  } else {
    hasTampered = true;
  }

  // にんじん数 (0〜3)
  let carrotCount = typeof raw.carrotCount === 'number' && Number.isFinite(raw.carrotCount) ? raw.carrotCount : 1;
  if (typeof raw.carrotCount !== 'number' || !Number.isFinite(raw.carrotCount) || carrotCount < 0 || carrotCount > 3) {
    carrotCount = Math.max(0, Math.min(3, carrotCount));
    hasTampered = true;
  }

  // 今週の調教消化日数 (0〜7、undefined 欠損時は旧データ互換として初期値 0 にフォールバック #130)
  let weekdayTrainingDays = 0;
  if (raw.weekdayTrainingDays !== undefined) {
    if (typeof raw.weekdayTrainingDays === 'number' && Number.isFinite(raw.weekdayTrainingDays)) {
      weekdayTrainingDays = raw.weekdayTrainingDays;
      if (weekdayTrainingDays < 0 || weekdayTrainingDays > 7) {
        weekdayTrainingDays = Math.max(0, Math.min(7, weekdayTrainingDays));
        hasTampered = true;
      }
    } else {
      hasTampered = true;
    }
  }

  // 連続学習日数 (0以上)
  let streakDays = typeof raw.streakDays === 'number' && Number.isFinite(raw.streakDays) ? raw.streakDays : 0;
  if (typeof raw.streakDays !== 'number' || !Number.isFinite(raw.streakDays) || streakDays < 0 || streakDays > 100000) {
    streakDays = Math.max(0, Math.min(100000, streakDays));
    hasTampered = true;
  }

  // 馬体重 (350〜650kg)
  let horseWeight =
    typeof raw.horseWeight === 'number' && Number.isFinite(raw.horseWeight) ? raw.horseWeight : 484;
  if (typeof raw.horseWeight !== 'number' || !Number.isFinite(raw.horseWeight) || horseWeight < 350 || horseWeight > 650) {
    horseWeight = 484;
    hasTampered = true;
  }

  // キャリア競走馬の整合性（欠損時も安全な初期馬で補完し undefined 混入を防止）
  let careerHorse: CareerHorse;
  if (raw.careerHorse && typeof raw.careerHorse === 'object') {
    const horseInput = raw.careerHorse;
    const horseRecord = horseInput as unknown as Record<string, unknown>;
    for (const key of Object.keys(horseRecord)) {
      if (!ALLOWED_CAREER_HORSE_KEY_SET.has(key)) {
        hasTampered = true;
      }
    }

    let generation = 1;
    if (
      typeof horseInput.generation === 'number' &&
      Number.isFinite(horseInput.generation) &&
      horseInput.generation >= 1 &&
      horseInput.generation <= 10000
    ) {
      generation = Math.floor(horseInput.generation);
    } else {
      hasTampered = true;
    }

    let name = horseName;
    if (typeof horseInput.name === 'string' && horseInput.name.length >= 1 && horseInput.name.length <= 50) {
      name = horseInput.name;
    } else {
      hasTampered = true;
    }

    let color = horseInput.color;
    if (typeof color !== 'string' || color.length < 1 || color.length > 20) {
      color = '鹿毛';
      hasTampered = true;
    }

    let routeId = horseInput.routeId;
    if (typeof routeId !== 'string' || routeId.length < 1 || routeId.length > 50) {
      routeId = 'classic-colt';
      hasTampered = true;
    }

    let currentWeek = horseInput.currentWeek;
    if (typeof currentWeek !== 'number' || !Number.isFinite(currentWeek) || currentWeek < 1 || currentWeek > 4) {
      currentWeek = Math.max(
        1,
        Math.min(4, typeof currentWeek === 'number' && Number.isFinite(currentWeek) ? currentWeek : 1)
      ) as 1 | 2 | 3 | 4;
      hasTampered = true;
    }

    let weight = horseInput.weight;
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 350 || weight > 650) {
      weight = 484; // デフォルト安全体重
      hasTampered = true;
    }

    let hasTrained = false;
    if (typeof horseInput.hasTrained === 'boolean') {
      hasTrained = horseInput.hasTrained;
    } else {
      hasTampered = true;
    }

    let raceHistory = horseInput.raceHistory;
    if (!Array.isArray(raceHistory) || raceHistory.length > 20) {
      raceHistory = Array.isArray(raceHistory) ? raceHistory.slice(0, 20) : [];
      hasTampered = true;
    }

    let learnedPhraseIdsInCareer = horseInput.learnedPhraseIdsInCareer;
    if (!Array.isArray(learnedPhraseIdsInCareer) || learnedPhraseIdsInCareer.length > 1000) {
      learnedPhraseIdsInCareer = Array.isArray(learnedPhraseIdsInCareer)
        ? learnedPhraseIdsInCareer.slice(0, 1000)
        : [];
      hasTampered = true;
    }

    careerHorse = {
      generation,
      name,
      color,
      routeId,
      currentWeek,
      weight,
      hasTrained,
      raceHistory,
      learnedPhraseIdsInCareer,
    };
  } else {
    hasTampered = true;
    careerHorse = createSafeFallbackCareerHorse();
  }

  const picked: Record<string, unknown> = {};
  for (const key of ALLOWED_USER_PROGRESS_KEYS) {
    if (rawRecord[key] !== undefined) {
      picked[key] = rawRecord[key];
    }
  }

  const sanitized = {
    ...picked,
    lastTrainingDate,
    streakDays,
    condition,
    horseName,
    horseWeight,
    completedToday,
    learnedPhraseIds,
    lapCount,
    todayPhraseIds,
    weekdayTrainingDays,
    carrotCount,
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
