import type { PhraseItem } from '../data/phrases';
import type { TrainingCourse } from '../types';

/**
 * 日付文字列（YYYY-MM-DD等）から決定論的な32bit数値ハッシュを算出
 */
export function hashDateString(dateStr: string): number {
  let hash = 0;
  for (let i = 0; i < dateStr.length; i++) {
    const char = dateStr.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash |= 0;
  }
  return Math.abs(hash);
}

/**
 * 32bitシードから擬似乱数を生成するMulberry32 PRNG
 */
export function createMulberry32(seed: number): () => number {
  let s = seed;
  return function () {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * シード付きシャッフル (Fisher-Yates)
 */
export function seededShuffle<T>(array: readonly T[], random: () => number): T[] {
  const result = [...array];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const temp = result[i];
    result[i] = result[j];
    result[j] = temp;
  }
  return result;
}

/**
 * 通常の乱数（Math.random）によるシャッフル (Fisher-Yates)
 */
export function shuffleArray<T>(array: readonly T[]): T[] {
  const result = [...array];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const temp = result[i];
    result[i] = result[j];
    result[j] = temp;
  }
  return result;
}

/**
 * 問題の選択肢（options）を開くたびにランダムに並び替える
 */
export function shufflePhraseOptions(phrase: PhraseItem): PhraseItem {
  return {
    ...phrase,
    options: shuffleArray(phrase.options),
  };
}

export interface DailySelectionResult {
  questions: PhraseItem[];
  isReview: boolean;
}

/**
 * コース種別に応じて対象フレーズをフィルタリングする
 */
export function filterPhrasesByCourse(
  allPhrases: readonly PhraseItem[],
  course: TrainingCourse = 'uphill'
): PhraseItem[] {
  if (course === 'woodchip') {
    return allPhrases.filter((p) => p.type === 'vocabulary');
  }
  return allPhrases.filter((p) => p.type !== 'vocabulary');
}

/**
 * 日付シードと履修状況に基づき、日替わり3問を選出する
 * 
 * - 未履修フレーズを優先して選出
 * - 同一日・同一の履修状況であれば決定論的に同じ問題セットを返す
 * - コース（uphill / woodchip）ごとに独立した候補プールと日付シードで選出
 * - 各問題の選択肢は開くたびにランダムにシャッフルされる
 */
export function selectDailyPhrases(
  allPhrases: readonly PhraseItem[],
  learnedIds: readonly string[],
  todayStr: string,
  count = 3,
  course: TrainingCourse = 'uphill',
  lapLearnedIds?: readonly string[]
): DailySelectionResult {
  const coursePhrases = filterPhrasesByCourse(allPhrases, course);
  if (coursePhrases.length === 0) {
    return { questions: [], isReview: false };
  }

  const learnedSet = new Set(learnedIds);
  const unlearned = coursePhrases.filter((p) => !learnedSet.has(p.id));
  const learned = coursePhrases.filter((p) => learnedSet.has(p.id));

  // コースごとに異なるシード値を生成
  const seed = hashDateString(`${todayStr}_${course}`);
  const rng = createMulberry32(seed);

  let selected: PhraseItem[] = [];
  let isReview = false;

  if (unlearned.length >= count) {
    // 未履修が十分に存在する場合（問題追加時を含む）: 未履修群から日付シードでcount問選出
    const shuffledUnlearned = seededShuffle(unlearned, rng);
    selected = shuffledUnlearned.slice(0, count);
  } else if (unlearned.length > 0) {
    // 未履修が1〜(count-1)問存在する場合: 未履修を全て含め、不足分を既習フレーズから日付シードで補完
    const remainingCount = count - unlearned.length;
    const shuffledLearned = seededShuffle(learned, rng);
    selected = [...unlearned, ...shuffledLearned.slice(0, remainingCount)];
  } else {
    // コース内全問が履修済みの場合: 復習出題（現在の周回で未消化のフレーズがあれば優先して一巡させる）
    isReview = true;
    if (lapLearnedIds && lapLearnedIds.length > 0) {
      const lapSet = new Set(lapLearnedIds);
      const unreviewedInLap = coursePhrases.filter((p) => !lapSet.has(p.id));
      const reviewedInLap = coursePhrases.filter((p) => lapSet.has(p.id));

      if (unreviewedInLap.length >= count) {
        selected = seededShuffle(unreviewedInLap, rng).slice(0, count);
      } else if (unreviewedInLap.length > 0) {
        const remainingCount = count - unreviewedInLap.length;
        const shuffledReviewed = seededShuffle(reviewedInLap, rng);
        selected = [...unreviewedInLap, ...shuffledReviewed.slice(0, remainingCount)];
      } else {
        selected = seededShuffle(coursePhrases, rng).slice(0, count);
      }
    } else {
      const shuffledAll = seededShuffle(coursePhrases, rng);
      selected = shuffledAll.slice(0, count);
    }
  }

  // 要件: 「回答の選択肢の並び順は、固定ではなく、同一の問題であっても開くたびに並び順が異なるようにしてください」
  const questionsWithOptionsShuffled = selected.map(shufflePhraseOptions);

  return {
    questions: questionsWithOptionsShuffled,
    isReview,
  };
}

/**
 * 指定されたフレーズIDリストに対応するフレーズを取得し、各問題の選択肢をランダムにシャッフルして返す（復習用）
 */
export function getPhrasesByIds(
  allPhrases: readonly PhraseItem[],
  phraseIds: readonly string[]
): PhraseItem[] {
  const map = new Map(allPhrases.map((p) => [p.id, p]));
  const results: PhraseItem[] = [];
  for (const id of phraseIds) {
    const item = map.get(id);
    if (item) {
      results.push(shufflePhraseOptions(item));
    }
  }
  return results;
}

/**
 * 当日調教完了後の追加トレーニング（未習得フレーズの継続学習）用フレーズを選出する
 * 
 * - コース（uphill / woodchip）ごとのプールから選出
 * - 原則「未習得プールから2問 ＋ 習得済みプールから1問」の計3問を選出
 * - 未習得プールが2問以下の場合は習得済みプールから補充して計3問を維持
 * - 全問習得済みの場合は全フレーズからランダムに3問選出（全問復習モード）
 * - 習得済みが0問の場合は未習得から3問選出
 * - 各問題の選択肢はランダムにシャッフルされる
 */
export function selectExtraTrainingPhrases(
  allPhrases: readonly PhraseItem[],
  learnedIds: readonly string[],
  count = 3,
  course: TrainingCourse = 'uphill',
  lapLearnedIds?: readonly string[]
): DailySelectionResult {
  const coursePhrases = filterPhrasesByCourse(allPhrases, course);
  if (coursePhrases.length === 0) {
    return { questions: [], isReview: false };
  }

  const learnedSet = new Set(learnedIds);
  const unlearned = coursePhrases.filter((p) => !learnedSet.has(p.id));
  const learned = coursePhrases.filter((p) => learnedSet.has(p.id));

  let selected: PhraseItem[] = [];
  let isReview = false;

  const shuffledUnlearned = shuffleArray(unlearned);
  const shuffledLearned = shuffleArray(learned);

  if (unlearned.length === 0) {
    // コース内全問習得済みの場合: 全フレーズから選出（周回内未消化があれば優先して復習出題）
    isReview = true;
    if (lapLearnedIds && lapLearnedIds.length > 0) {
      const lapSet = new Set(lapLearnedIds);
      const unreviewedInLap = coursePhrases.filter((p) => !lapSet.has(p.id));
      const reviewedInLap = coursePhrases.filter((p) => lapSet.has(p.id));

      if (unreviewedInLap.length >= count) {
        selected = shuffleArray(unreviewedInLap).slice(0, count);
      } else if (unreviewedInLap.length > 0) {
        const neededFromReviewed = count - unreviewedInLap.length;
        selected = [
          ...unreviewedInLap,
          ...shuffleArray(reviewedInLap).slice(0, neededFromReviewed),
        ];
      } else {
        selected = shuffleArray(coursePhrases).slice(0, count);
      }
    } else {
      selected = shuffleArray(coursePhrases).slice(0, count);
    }
  } else if (unlearned.length === 1) {
    // 未習得が1問のみの場合: 未習得1問 ＋ 習得済みから補充
    const neededFromLearned = Math.min(count - 1, shuffledLearned.length);
    selected = [shuffledUnlearned[0], ...shuffledLearned.slice(0, neededFromLearned)];
  } else {
    // 未習得が2問以上ある場合: 未習得から2問選出し、残りを習得済みから選出
    const unlearnedCount = Math.min(2, shuffledUnlearned.length);
    const neededFromLearned = count - unlearnedCount;

    if (shuffledLearned.length >= neededFromLearned) {
      selected = [
        ...shuffledUnlearned.slice(0, unlearnedCount),
        ...shuffledLearned.slice(0, neededFromLearned),
      ];
    } else {
      // 習得済みが不足している場合（全問未習得等）: 未習得からcount問確保
      selected = shuffledUnlearned.slice(0, count);
    }
  }

  // 出題順序をシャッフルし、選択肢を動的にシャッフル
  const shuffledSelected = shuffleArray(selected);
  const questionsWithOptionsShuffled = shuffledSelected.map(shufflePhraseOptions);

  return {
    questions: questionsWithOptionsShuffled,
    isReview,
  };
}

export interface NextProgressCalculationResult {
  nextLearnedIds: string[];
  nextLapCount: number;
  nextLapLearnedIds: string[];
}

/**
 * クイズ完了時に、正解したフレーズIDをもとに累積習得リスト・周回数・周回内消化リストを更新する計算関数
 *
 * - `nextLearnedIds`（累積習得履歴）は全問制覇後も空配列へリセットせず永久保持する
 * - 周回内消化リスト（`nextLapLearnedIds`）と累積習得数の双方が現在の有効マスター総数に達した時点で
 *   `nextLapCount` をインクリメントし、`nextLapLearnedIds` のみをリセットして次周回を開始する
 * - 後から問題が追加された場合も、追加分を含む全有効問題を習得かつ周回消化するまで不当な周回加算を行わない
 */
export function calculateNextProgressAfterCompletion(
  currentLearnedIds: readonly string[],
  currentLapCount: number,
  correctPhraseIds: readonly string[],
  totalMasterCount: number,
  currentLapLearnedIds?: readonly string[],
  validMasterIds?: readonly string[]
): NextProgressCalculationResult {
  const mergedLearned = Array.from(new Set([...currentLearnedIds, ...correctPhraseIds]));
  const effectiveTotal = validMasterIds ? validMasterIds.length : totalMasterCount;

  if (effectiveTotal <= 0) {
    return {
      nextLearnedIds: mergedLearned,
      nextLapCount: currentLapCount,
      nextLapLearnedIds: [],
    };
  }

  const currentLearnedSet = new Set(currentLearnedIds);
  const currentMasterLearnedCount = validMasterIds
    ? validMasterIds.filter((id) => currentLearnedSet.has(id)).length
    : currentLearnedSet.size;

  // 既存データ互換: currentLapLearnedIds 未設定かつ1周目途中の場合は currentLearnedIds を引き継ぐ
  const baseLapIds =
    currentLapLearnedIds !== undefined
      ? currentLapLearnedIds
      : currentLapCount <= 1 && currentMasterLearnedCount < effectiveTotal
        ? currentLearnedIds
        : [];

  const mergedLap = Array.from(new Set([...baseLapIds, ...correctPhraseIds]));
  const mergedLearnedSet = new Set(mergedLearned);
  const mergedLapSet = new Set(mergedLap);

  const nextMasterLearnedCount = validMasterIds
    ? validMasterIds.filter((id) => mergedLearnedSet.has(id)).length
    : mergedLearnedSet.size;
  const nextMasterLapCount = validMasterIds
    ? validMasterIds.filter((id) => mergedLapSet.has(id)).length
    : mergedLapSet.size;

  if (nextMasterLearnedCount >= effectiveTotal && nextMasterLapCount >= effectiveTotal) {
    // 全問習得済み ＆ 現周回分の全問消化完了 -> 累積習得履歴は保持したまま周回数を加算し、周回内消化のみリセット
    return {
      nextLearnedIds: mergedLearned,
      nextLapCount: currentLapCount + 1,
      nextLapLearnedIds: [],
    };
  }

  return {
    nextLearnedIds: mergedLearned,
    nextLapCount: currentLapCount,
    nextLapLearnedIds: mergedLap,
  };
}
