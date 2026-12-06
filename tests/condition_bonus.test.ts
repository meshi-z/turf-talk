import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_WEEKLY_TRAINING_DAYS,
  getConditionFromDays,
  eliminateOneWrongOption,
  calculateRaceFeedback,
  resolveEffectiveHorseStatus,
  resolvePostTrainingHorseStatus,
} from '../src/lib/conditionBonus.ts';
import type { QuizOption } from '../src/data/phrases.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

test('getConditionFromDays: correctly maps 0-7 days to condition and hint counts', () => {
  assert.equal(MAX_WEEKLY_TRAINING_DAYS, 7);

  // 7 days -> peak, 480kg, 2 hints
  const c7 = getConditionFromDays(7);
  assert.equal(c7.condition, 'peak');
  assert.equal(c7.hintCount, 2);
  assert.equal(c7.baseWeight, 480);

  // 6 days -> peak, 480kg, 2 hints
  const c6 = getConditionFromDays(6);
  assert.equal(c6.condition, 'peak');
  assert.equal(c6.hintCount, 2);
  assert.equal(c6.baseWeight, 480);

  // 5 days -> peak, 480kg, 2 hints
  const c5 = getConditionFromDays(5);
  assert.equal(c5.condition, 'peak');
  assert.equal(c5.hintCount, 2);
  assert.equal(c5.baseWeight, 480);

  // 4 days -> up, 484kg, 1 hint
  const c4 = getConditionFromDays(4);
  assert.equal(c4.condition, 'up');
  assert.equal(c4.hintCount, 1);
  assert.equal(c4.baseWeight, 484);

  // 3 days -> up, 484kg, 1 hint
  const c3 = getConditionFromDays(3);
  assert.equal(c3.condition, 'up');
  assert.equal(c3.hintCount, 1);
  assert.equal(c3.baseWeight, 484);

  // 2 days -> flat, 492kg, 0 hints
  const c2 = getConditionFromDays(2);
  assert.equal(c2.condition, 'flat');
  assert.equal(c2.hintCount, 0);
  assert.equal(c2.baseWeight, 492);

  // 1 day -> flat, 492kg, 0 hints
  const c1 = getConditionFromDays(1);
  assert.equal(c1.condition, 'flat');
  assert.equal(c1.hintCount, 0);

  // 0 days -> heavy, 500kg, 0 hints
  const c0 = getConditionFromDays(0);
  assert.equal(c0.condition, 'heavy');
  assert.equal(c0.hintCount, 0);
  assert.equal(c0.baseWeight, 500);
});

test('eliminateOneWrongOption: eliminates wrong option without removing correct answer', () => {
  const options: QuizOption[] = [
    { id: 'opt-1', text: '正解の選択肢', isCorrect: true },
    { id: 'opt-2', text: '誤答1', isCorrect: false },
    { id: 'opt-3', text: '誤答2', isCorrect: false },
    { id: 'opt-4', text: '誤答3', isCorrect: false },
  ];

  // 1st elimination
  const eliminated1 = eliminateOneWrongOption(options, []);
  assert.ok(eliminated1 !== null);
  assert.notEqual(eliminated1, 'opt-1'); // Correct answer must never be eliminated
  assert.ok(['opt-2', 'opt-3', 'opt-4'].includes(eliminated1!));

  // 2nd elimination
  const eliminated2 = eliminateOneWrongOption(options, [eliminated1!]);
  assert.ok(eliminated2 !== null);
  assert.notEqual(eliminated2, 'opt-1');
  assert.notEqual(eliminated2, eliminated1);
  assert.ok(['opt-2', 'opt-3', 'opt-4'].includes(eliminated2!));

  // 3rd elimination
  const eliminated3 = eliminateOneWrongOption(options, [eliminated1!, eliminated2!]);
  assert.ok(eliminated3 !== null);
  assert.notEqual(eliminated3, 'opt-1');
  assert.notEqual(eliminated3, eliminated1);
  assert.notEqual(eliminated3, eliminated2);

  // 4th elimination: all 3 wrong options eliminated, nothing left
  const eliminated4 = eliminateOneWrongOption(options, [eliminated1!, eliminated2!, eliminated3!]);
  assert.equal(eliminated4, null);
});

test('calculateRaceFeedback: reduces weight by 4kg and updates condition', () => {
  // Good performance (score 4/5) -> peak
  const fbHigh = calculateRaceFeedback(4, 484, 'up');
  assert.equal(fbHigh.prevWeight, 484);
  assert.equal(fbHigh.nextWeight, 480);
  assert.equal(fbHigh.weightChange, -4);
  assert.equal(fbHigh.nextCondition, 'peak');

  // Heavy condition race -> resolves to flat
  const fbHeavy = calculateRaceFeedback(2, 500, 'heavy');
  assert.equal(fbHeavy.prevWeight, 500);
  assert.equal(fbHeavy.nextWeight, 496);
  assert.equal(fbHeavy.nextCondition, 'flat');

  // Lower bound clamp (460kg)
  const fbLow = calculateRaceFeedback(1, 462, 'flat');
  assert.equal(fbLow.nextWeight, 460);
});

test('resolveEffectiveHorseStatus: preserves post-race weight (-4kg) and condition upgrade in normal play (Issue #165)', () => {
  // 1. 週間調教3日消化時点: 484kg / 好調 (up)
  const preRaceStatus = resolveEffectiveHorseStatus({
    savedCondition: 'up',
    savedWeight: 484,
    weekdayTrainingDays: 3,
    isSameWeek: true,
    hasCompletedWeeklyRace: false,
    hasTrained: true,
    debugWeekdayDays: null,
    debugDayOfWeek: null,
  });
  assert.equal(preRaceStatus.horseWeight, 484);
  assert.equal(preRaceStatus.condition, 'up');

  // 2. 週末レースで5問正解（1着）完走 -> 馬体重 480kg (-4kg)・絶好調 (peak)
  const raceFeedback = calculateRaceFeedback(5, preRaceStatus.horseWeight, preRaceStatus.condition);
  assert.equal(raceFeedback.nextWeight, 480);
  assert.equal(raceFeedback.nextCondition, 'peak');

  // 3. ホーム画面へ戻った際も週間調教日数(3日=484kg/up)に上書きされず、480kg / peak が維持されること
  const postRaceHomeStatus = resolveEffectiveHorseStatus({
    savedCondition: raceFeedback.nextCondition,
    savedWeight: raceFeedback.nextWeight,
    weekdayTrainingDays: 3,
    isSameWeek: true,
    hasCompletedWeeklyRace: true,
    hasTrained: true,
    debugWeekdayDays: null,
    debugDayOfWeek: null,
  });
  assert.equal(postRaceHomeStatus.horseWeight, 480);
  assert.equal(postRaceHomeStatus.condition, 'peak');
  assert.equal(postRaceHomeStatus.effectiveWeekdayDays, 3);

  // 4. デバッグメニューで調教日数を手動オーバーライド中のみシミュレーション値が優先され、解除すると実ステータスへ戻ること
  const debugOverridden = resolveEffectiveHorseStatus({
    savedCondition: raceFeedback.nextCondition,
    savedWeight: raceFeedback.nextWeight,
    weekdayTrainingDays: 3,
    isSameWeek: true,
    hasCompletedWeeklyRace: true,
    hasTrained: true,
    debugWeekdayDays: 1,
    debugDayOfWeek: null,
  });
  assert.equal(debugOverridden.horseWeight, 492);
  assert.equal(debugOverridden.condition, 'flat');
  assert.equal(debugOverridden.effectiveWeekdayDays, 1);

  // 5. 曜日モード切替のみ（debugWeekdayDays === null）の場合は、出走済み・調教済みの実ステータスを上書きしないこと
  const daySwitchOnlyAfterRace = resolveEffectiveHorseStatus({
    savedCondition: raceFeedback.nextCondition,
    savedWeight: raceFeedback.nextWeight,
    weekdayTrainingDays: 3,
    isSameWeek: true,
    hasCompletedWeeklyRace: true,
    hasTrained: true,
    debugWeekdayDays: null,
    debugDayOfWeek: 6,
    simulatedWeekdayDays: 5,
  });
  assert.equal(daySwitchOnlyAfterRace.horseWeight, 480);
  assert.equal(daySwitchOnlyAfterRace.condition, 'peak');
  assert.equal(daySwitchOnlyAfterRace.effectiveWeekdayDays, 3);

  // 未調教・未出走のデモ初期状態での曜日切替のみシミュレーション値を返すこと
  const untouchedDayDemo = resolveEffectiveHorseStatus({
    savedCondition: 'heavy',
    savedWeight: 484,
    weekdayTrainingDays: 0,
    isSameWeek: true,
    hasCompletedWeeklyRace: false,
    hasTrained: false,
    debugWeekdayDays: null,
    debugDayOfWeek: 4,
    simulatedWeekdayDays: 3,
  });
  assert.equal(untouchedDayDemo.horseWeight, 484);
  assert.equal(untouchedDayDemo.condition, 'up');
  assert.equal(untouchedDayDemo.effectiveWeekdayDays, 3);

  // 6. 週替わり未反映時（!isSameWeek）は 0日・初期値（500kg / heavy）となること
  const weekRolloverStatus = resolveEffectiveHorseStatus({
    savedCondition: 'peak',
    savedWeight: 480,
    weekdayTrainingDays: 4,
    isSameWeek: false,
    hasCompletedWeeklyRace: false,
    hasTrained: true,
    debugWeekdayDays: null,
    debugDayOfWeek: null,
  });
  assert.equal(weekRolloverStatus.horseWeight, 500);
  assert.equal(weekRolloverStatus.condition, 'heavy');
  assert.equal(weekRolloverStatus.effectiveWeekdayDays, 0);

  // 7. 土日に世代交代した旧データ（hasCompletedWeeklyRace=true かつ未調教 hasTrained=false, weight=484）も 500kg / heavy となること
  const legacyWeekendNewborn = resolveEffectiveHorseStatus({
    savedCondition: 'heavy',
    savedWeight: 484,
    weekdayTrainingDays: 0,
    isSameWeek: true,
    hasCompletedWeeklyRace: true,
    hasTrained: false,
    debugWeekdayDays: null,
    debugDayOfWeek: null,
  });
  assert.equal(legacyWeekendNewborn.horseWeight, 500);
  assert.equal(legacyWeekendNewborn.condition, 'heavy');
  assert.equal(legacyWeekendNewborn.effectiveWeekdayDays, 0);
});

test('resolvePostTrainingHorseStatus: does not revert post-race weight or condition when training later on the same weekend (Issue #165)', () => {
  // レース前（未出走）は調教日数ティア通り
  const normalDay3 = resolvePostTrainingHorseStatus({
    prevCondition: 'flat',
    prevWeight: 492,
    nextWeekdayDays: 3,
    isSameWeek: true,
    hasCompletedRaceThisWeek: false,
  });
  assert.equal(normalDay3.horseWeight, 484);
  assert.equal(normalDay3.condition, 'up');

  // 3日調教(484kg/up) -> レース1着(480kg/peak)のあと、同週末に4日目の調教(ティア上は484kg/up)を実施しても逆戻りしないこと
  const postRaceDay4 = resolvePostTrainingHorseStatus({
    prevCondition: 'peak',
    prevWeight: 480,
    nextWeekdayDays: 4,
    isSameWeek: true,
    hasCompletedRaceThisWeek: true,
  });
  assert.equal(postRaceDay4.horseWeight, 480);
  assert.equal(postRaceDay4.condition, 'peak');

  // 0日出走(496kg/flat)のあと、同週末に3日目の調教(484kg/up)に到達した場合はさらに良化すること
  const postRaceImproved = resolvePostTrainingHorseStatus({
    prevCondition: 'flat',
    prevWeight: 496,
    nextWeekdayDays: 3,
    isSameWeek: true,
    hasCompletedRaceThisWeek: true,
  });
  assert.equal(postRaceImproved.horseWeight, 484);
  assert.equal(postRaceImproved.condition, 'up');
});

test('App.tsx and RaceResultScreen.tsx pass markRaceCompleted feedback without double calculation (Issue #165)', () => {
  const appSource = fs.readFileSync(path.join(rootDir, 'src', 'App.tsx'), 'utf-8');
  const raceResultSource = fs.readFileSync(
    path.join(rootDir, 'src', 'components', 'RaceResultScreen.tsx'),
    'utf-8'
  );
  const hookSource = fs.readFileSync(
    path.join(rootDir, 'src', 'hooks', 'useTrainingProgress.ts'),
    'utf-8'
  );

  assert.match(appSource, /setLastRaceFeedback\(result\.feedback\)/);
  assert.match(appSource, /raceFeedback=\{lastRaceFeedback\}/);
  assert.match(
    raceResultSource,
    /raceFeedback\s*\?\?\s*calculateRaceFeedback\(score,\s*progress\.horseWeight,\s*progress\.condition\)/
  );
  assert.match(hookSource, /condition:\s*effectiveHorseStatus\.condition/);
  assert.match(hookSource, /horseWeight:\s*effectiveHorseStatus\.horseWeight/);
  assert.match(hookSource, /if\s*\(debugWeekdayDays\s*!==\s*null\)\s*\{\s*setDebugWeekdayDays\(null\);/);
  assert.match(hookSource, /completedRaceThisWeek\s*&&\s*prev\.careerHorse\.raceHistory\.length\s*>\s*0/);
});
