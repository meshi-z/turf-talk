import type { QuizOption } from '../data/phrases';
import type { HorseCondition } from '../types';

export const MAX_WEEKLY_TRAINING_DAYS = 7;

export interface ConditionTierInfo {
  condition: HorseCondition;
  label: string;
  color: string;
  baseWeight: number;
  comment: string;
  hintCount: number;
}

/**
 * 週間調教消化日数（0〜7日）に応じた愛馬のコンディション・馬体重・ボーナス情報
 * - 5〜7日: 絶好調 (peak, 余力2回)
 * - 3〜4日: 好調 (up, 余力1回)
 * - 1〜2日: 普通 (flat, 余力0回)
 * - 0日: 太め残り (heavy, 余力0回)
 */
export function getConditionFromDays(days: number): ConditionTierInfo {
  const safeDays = Math.max(0, Math.min(MAX_WEEKLY_TRAINING_DAYS, Math.floor(days)));

  if (safeDays >= 5) {
    return {
      condition: 'peak',
      label: '絶好調 ⤴',
      color: 'text-amber-700 bg-amber-50 border-amber-200',
      baseWeight: 480,
      comment: '究極の仕上がり！毛ヅヤ抜群、無駄肉ゼロの完璧な馬体',
      hintCount: 2,
    };
  }

  if (safeDays >= 3) {
    return {
      condition: 'up',
      label: '好調 ↗',
      color: 'text-emerald-700 bg-emerald-50 border-emerald-200',
      baseWeight: 484,
      comment: '順調な仕上がり。力は十分出せるデキ',
      hintCount: 1,
    };
  }

  if (safeDays >= 1) {
    return {
      condition: 'flat',
      label: '普通 ➡',
      color: 'text-zinc-600 bg-zinc-100 border-zinc-200',
      baseWeight: 492,
      comment: '少し動きが重いか。実戦を叩いて良化させたいところ',
      hintCount: 0,
    };
  }

  return {
    condition: 'heavy',
    label: '太め残り ↘',
    color: 'text-purple-700 bg-purple-50 border-purple-200',
    baseWeight: 500,
    comment: '完全に太め残り！息遣いが重く、厳しい戦いになりそう',
    hintCount: 0,
  };
}

/**
 * 不正解の選択肢からランダムに1つ選んで除外対象のIDを返す
 * - 正解の選択肢は絶対に除外しない
 * - 既に除外済みの選択肢は対象外
 * - 除外可能な不正解が残っていない場合は null を返す
 */
export function eliminateOneWrongOption(
  options: readonly QuizOption[],
  alreadyEliminatedIds: readonly string[] = []
): string | null {
  const remainingWrongOptions = options.filter(
    (opt) => !opt.isCorrect && !alreadyEliminatedIds.includes(opt.id)
  );

  if (remainingWrongOptions.length === 0) {
    return null;
  }

  const randomIndex = Math.floor(Math.random() * remainingWrongOptions.length);
  return remainingWrongOptions[randomIndex].id;
}

export interface RaceFeedback {
  prevWeight: number;
  nextWeight: number;
  weightChange: number;
  prevCondition: HorseCondition;
  nextCondition: HorseCondition;
  comment: string;
}

/**
 * レース出走後の馬体重・調子のフィードバック計算
 * - 激闘により馬体重が -4kg 絞れる（下限460kg）
 * - 好走（4〜5問正解）した場合は絶好調（peak）へ
 * - 太め残り（heavy）だった場合も叩いて引き締まり普通（flat）へ良化
 */
export function calculateRaceFeedback(
  score: number,
  currentWeight: number,
  prevCondition: HorseCondition
): RaceFeedback {
  const weightChange = -4;
  const nextWeight = Math.max(460, currentWeight + weightChange);

  let nextCondition: HorseCondition = 'up';
  let comment = '激闘を終えて馬体が引き締まりました！';

  if (score >= 4) {
    nextCondition = 'peak';
    comment = '大舞台での好走を経て、心身ともに最高潮（絶好調）に研ぎ澄まされました！';
  } else if (prevCondition === 'heavy') {
    nextCondition = 'flat';
    comment = '実戦を叩いたことで無駄肉が落ち、太め残りが解消されました！';
  } else {
    nextCondition = 'up';
    comment = '世界の強豪相手に実戦の負荷をかけ、次走へ向けて気配が上向いています！';
  }

  return {
    prevWeight: currentWeight,
    nextWeight,
    weightChange,
    prevCondition,
    nextCondition,
    comment,
  };
}

const CONDITION_RANK: Record<HorseCondition, number> = {
  heavy: 0,
  flat: 1,
  up: 2,
  peak: 3,
};

export interface EffectiveHorseStatusInput {
  savedCondition: HorseCondition;
  savedWeight: number;
  weekdayTrainingDays: number;
  isSameWeek: boolean;
  hasCompletedWeeklyRace: boolean;
  hasTrained: boolean;
  debugWeekdayDays: number | null;
  debugDayOfWeek: number | null;
  simulatedWeekdayDays?: number;
}

export interface EffectiveHorseStatus {
  condition: HorseCondition;
  horseWeight: number;
  effectiveWeekdayDays: number;
}

/**
 * ホーム画面・レース出走時に使用する愛馬の実効コンディション・馬体重・週間調教日数を解決する
 * - debugWeekdayDays が手動指定されている場合はそのシミュレーション値を最優先
 * - debugDayOfWeek のみ指定時は、未調教・未出走のデモ初期状態のみ曜日シミュレーション値を返し、実プレイ進行済みの場合は保存値を維持
 * - 週替わり未反映時（!isSameWeek）または未調教状態（!hasTrained）は初期値（heavy / 500kg）を返却
 * - 通常プレイ時は保存済みの condition / horseWeight（レース完走後の -4kg・調子昇格を含む）をそのまま返却
 */
export function resolveEffectiveHorseStatus(
  input: EffectiveHorseStatusInput
): EffectiveHorseStatus {
  const actualWeeklyDays = input.isSameWeek ? input.weekdayTrainingDays : 0;

  if (input.debugWeekdayDays !== null) {
    const debugTier = getConditionFromDays(input.debugWeekdayDays);
    return {
      condition: debugTier.condition,
      horseWeight: debugTier.baseWeight,
      effectiveWeekdayDays: input.debugWeekdayDays,
    };
  }

  const hasProgressThisWeek = input.hasCompletedWeeklyRace || actualWeeklyDays > 0;
  if (input.debugDayOfWeek !== null && !hasProgressThisWeek) {
    const simulatedDays = input.simulatedWeekdayDays ?? 0;
    const simulatedTier = getConditionFromDays(simulatedDays);
    return {
      condition: simulatedTier.condition,
      horseWeight: simulatedTier.baseWeight,
      effectiveWeekdayDays: simulatedDays,
    };
  }

  if (!input.isSameWeek || !input.hasTrained) {
    const initialTier = getConditionFromDays(0);
    return {
      condition: initialTier.condition,
      horseWeight: initialTier.baseWeight,
      effectiveWeekdayDays: actualWeeklyDays,
    };
  }

  return {
    condition: input.savedCondition,
    horseWeight: input.savedWeight,
    effectiveWeekdayDays: actualWeeklyDays,
  };
}

/**
 * 調教完了時の馬体重・コンディション更新値を算出する
 * - 現世代の愛馬が同週末のレースを完走した後に調教を行った場合、レースで絞れた馬体重や昇格した調子を悪化させない
 */
export function resolvePostTrainingHorseStatus(params: {
  prevCondition: HorseCondition;
  prevWeight: number;
  nextWeekdayDays: number;
  isSameWeek: boolean;
  hasCompletedRaceThisWeek: boolean;
}): Pick<EffectiveHorseStatus, 'condition' | 'horseWeight'> {
  const tier = getConditionFromDays(params.nextWeekdayDays);
  if (params.isSameWeek && params.hasCompletedRaceThisWeek) {
    const betterCondition =
      CONDITION_RANK[params.prevCondition] >= CONDITION_RANK[tier.condition]
        ? params.prevCondition
        : tier.condition;
    return {
      condition: betterCondition,
      horseWeight: Math.min(params.prevWeight, tier.baseWeight),
    };
  }

  return {
    condition: tier.condition,
    horseWeight: tier.baseWeight,
  };
}
