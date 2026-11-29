import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hashDateString,
  createMulberry32,
  selectDailyPhrases,
  selectExtraTrainingPhrases,
  getPhrasesByIds,
  calculateNextProgressAfterCompletion,
  shufflePhraseOptions,
} from '../src/lib/dailyRotation.ts';
import { INITIAL_PHRASES, type PhraseItem } from '../src/data/phrases.ts';

test('daily rotation: deterministic seed behavior', () => {
  const hash1 = hashDateString('2026-10-12');
  const hash2 = hashDateString('2026-10-12');
  const hash3 = hashDateString('2026-10-13');

  assert.equal(hash1, hash2, 'Same date string should produce same hash');
  assert.notEqual(hash1, hash3, 'Different date string should produce different hash');

  const rng1 = createMulberry32(hash1);
  const rng2 = createMulberry32(hash2);
  const values1 = [rng1(), rng1(), rng1()];
  const values2 = [rng2(), rng2(), rng2()];
  assert.deepEqual(values1, values2, 'Same seed produces identical PRNG stream');
});

test('daily rotation: selectDailyPhrases selects 3 questions deterministically for same day', () => {
  const learnedIds: string[] = [];
  const resultA = selectDailyPhrases(INITIAL_PHRASES, learnedIds, '2026-10-12', 3);
  const resultB = selectDailyPhrases(INITIAL_PHRASES, learnedIds, '2026-10-12', 3);

  assert.equal(resultA.questions.length, 3);
  assert.equal(resultB.questions.length, 3);

  const idsA = resultA.questions.map((q) => q.id);
  const idsB = resultB.questions.map((q) => q.id);
  assert.deepEqual(idsA, idsB, 'Same day must select same question IDs');
});

test('daily rotation: selects different questions for different dates', () => {
  const learnedIds: string[] = [];
  const resultDay1 = selectDailyPhrases(INITIAL_PHRASES, learnedIds, '2026-10-12', 3);
  const resultDay2 = selectDailyPhrases(INITIAL_PHRASES, learnedIds, '2026-10-13', 3);

  const idsDay1 = resultDay1.questions.map((q) => q.id);
  const idsDay2 = resultDay2.questions.map((q) => q.id);
  assert.notDeepEqual(idsDay1, idsDay2, 'Different days should rotate question IDs');
});

test('daily rotation: prioritizes unlearned phrases', () => {
  // すでに先頭20問を学習済み
  const learnedIds = INITIAL_PHRASES.slice(0, 20).map((p) => p.id);
  const result = selectDailyPhrases(INITIAL_PHRASES, learnedIds, '2026-10-12', 3);

  assert.equal(result.questions.length, 3);
  for (const q of result.questions) {
    assert.equal(
      learnedIds.includes(q.id),
      false,
      `Selected question ${q.id} must be from unlearned pool`
    );
  }
});

test('daily rotation: fills remainder from learned pool when unlearned is fewer than 3', () => {
  // 未履修が1問だけ残っているケース（坂路調教60問中59問既習、最後1問のみ未履修）
  const uphillPhrases = INITIAL_PHRASES.filter((p) => p.type !== 'vocabulary');
  const onlyOneUnlearned = uphillPhrases[uphillPhrases.length - 1];
  const learnedIds = uphillPhrases.slice(0, uphillPhrases.length - 1).map((p) => p.id);

  const result = selectDailyPhrases(INITIAL_PHRASES, learnedIds, '2026-10-12', 3, 'uphill');

  assert.equal(result.questions.length, 3);
  const selectedIds = result.questions.map((q) => q.id);
  assert.ok(
    selectedIds.includes(onlyOneUnlearned.id),
    'Must include the remaining unlearned question'
  );
  // 重複がないこと
  const uniqueIds = new Set(selectedIds);
  assert.equal(uniqueIds.size, 3, 'Must select 3 unique questions without duplication');
});

test('daily rotation: review mode when all phrases are learned', () => {
  const allIds = INITIAL_PHRASES.map((p) => p.id);
  const result = selectDailyPhrases(INITIAL_PHRASES, allIds, '2026-10-12', 3);

  assert.equal(result.questions.length, 3);
  assert.equal(result.isReview, true, 'isReview should be true when all phrases learned');
  const uniqueIds = new Set(result.questions.map((q) => q.id));
  assert.equal(uniqueIds.size, 3, 'Selected questions must be unique');
});

test('daily rotation: option shuffling requirement (開くたびに選択肢がシャッフルされる)', () => {
  const sample = INITIAL_PHRASES[0];
  const originalOrder = sample.options.map((o) => o.id).join(',');

  // 複数回シャッフルを行い、元の選択肢要素を保持しつつ、異なる順序が発生することを確認
  let orderVaried = false;
  for (let i = 0; i < 20; i++) {
    const shuffled = shufflePhraseOptions(sample);
    // 全選択肢が含まれているか
    assert.equal(shuffled.options.length, sample.options.length);
    const sortedOriginal = [...sample.options].map((o) => o.id).sort();
    const sortedShuffled = [...shuffled.options].map((o) => o.id).sort();
    assert.deepEqual(sortedOriginal, sortedShuffled, 'All options must be preserved');

    const shuffledOrder = shuffled.options.map((o) => o.id).join(',');
    if (shuffledOrder !== originalOrder) {
      orderVaried = true;
      break;
    }
  }

  assert.ok(orderVaried, 'Option order must vary upon shuffling');
});

test('daily rotation: progress calculation preserves learnedPhraseIds at 100% and increments lap', () => {
  const currentLearned = ['p-001', 'p-002'];
  const answered = ['p-003', 'p-004', 'p-005'];

  const progress1 = calculateNextProgressAfterCompletion(currentLearned, 1, answered, 30);
  assert.equal(progress1.nextLapCount, 1);
  assert.deepEqual(progress1.nextLearnedIds, ['p-001', 'p-002', 'p-003', 'p-004', 'p-005']);
  assert.deepEqual(progress1.nextLapLearnedIds, ['p-001', 'p-002', 'p-003', 'p-004', 'p-005']);

  // 全問達成時: 累積習得履歴（nextLearnedIds）はリセットせず100%保持し、周回数加算＆周回内消化のみリセット
  const almostAll = INITIAL_PHRASES.slice(0, 119).map((p) => p.id);
  const lastOne = [INITIAL_PHRASES[119].id];

  const progressLap = calculateNextProgressAfterCompletion(
    almostAll,
    1,
    lastOne,
    INITIAL_PHRASES.length
  );
  assert.equal(progressLap.nextLapCount, 2, 'Lap count should increment to 2');
  assert.equal(
    progressLap.nextLearnedIds.length,
    INITIAL_PHRASES.length,
    'Learned IDs must retain all 120 mastered questions (100%)'
  );
  assert.deepEqual(
    progressLap.nextLapLearnedIds,
    [],
    'Only current-lap tracking array should reset for next lap'
  );
});

test('daily rotation: 2nd lap rotation cycles unreviewed items and handles future added questions', () => {
  const all120Ids = INITIAL_PHRASES.map((p) => p.id);
  const uphillPhrases = INITIAL_PHRASES.filter((p) => p.type !== 'vocabulary');

  // 2周目で坂路の58問を消化済み、残り2問のみ2周目未消化のケース
  const lap2ReviewedUphill = uphillPhrases.slice(0, 58).map((p) => p.id);
  const remainingTwoInLap2 = uphillPhrases.slice(58).map((p) => p.id);

  const lap2Selection = selectDailyPhrases(
    INITIAL_PHRASES,
    all120Ids,
    '2026-11-29',
    3,
    'uphill',
    lap2ReviewedUphill
  );
  assert.equal(lap2Selection.isReview, true);
  assert.equal(lap2Selection.questions.length, 3);
  const lap2SelectedIds = lap2Selection.questions.map((q) => q.id);
  for (const remId of remainingTwoInLap2) {
    assert.ok(lap2SelectedIds.includes(remId), `Unreviewed item ${remId} in lap 2 should be prioritized`);
  }

  // 全120問制覇後（2周目途中: 15問消化済）に、新フレーズが2問追加されて全122問になったケース
  const addedPhrases: PhraseItem[] = [
    {
      ...uphillPhrases[0],
      id: 'phrase-cloud-121',
      phrase: 'travelled like a dream',
    },
    {
      ...uphillPhrases[1],
      id: 'phrase-cloud-122',
      phrase: 'bolted up',
    },
  ];
  const expandedPhrases = [...INITIAL_PHRASES, ...addedPhrases];
  const expandedMasterIds = expandedPhrases.map((p) => p.id);
  const lap2Partial = all120Ids.slice(0, 15);

  // 日替わり選出および追加トレーニングで、追加された未習得2問が最優先で出題されること
  const afterExpansionDaily = selectDailyPhrases(
    expandedPhrases,
    all120Ids,
    '2026-11-30',
    3,
    'uphill',
    lap2Partial
  );
  assert.equal(afterExpansionDaily.isReview, false, 'Must switch back to unlearned priority when new questions arrive');
  const dailyIds = afterExpansionDaily.questions.map((q) => q.id);
  assert.ok(dailyIds.includes('phrase-cloud-121'));
  assert.ok(dailyIds.includes('phrase-cloud-122'));

  const afterExpansionExtra = selectExtraTrainingPhrases(
    expandedPhrases,
    all120Ids,
    3,
    'uphill',
    lap2Partial
  );
  assert.equal(afterExpansionExtra.isReview, false);
  const extraIds = afterExpansionExtra.questions.map((q) => q.id);
  assert.ok(extraIds.includes('phrase-cloud-121'));
  assert.ok(extraIds.includes('phrase-cloud-122'));

  // 新問2問を正解して122/122問（再び100%）に到達しても、2周目の消化数は17/122問なので不当に3周目へ飛ばないこと
  const afterAnsweringNew = calculateNextProgressAfterCompletion(
    all120Ids,
    2,
    ['phrase-cloud-121', 'phrase-cloud-122'],
    expandedPhrases.length,
    lap2Partial,
    expandedMasterIds
  );
  assert.equal(afterAnsweringNew.nextLearnedIds.length, 122, 'All 122 phrases are now mastered');
  assert.equal(afterAnsweringNew.nextLapCount, 2, 'Lap count must stay at 2 until all 122 are completed in lap 2');
  assert.equal(afterAnsweringNew.nextLapLearnedIds.length, 17);

  // その後2周目の残り105問もすべて消化しきった時点で3周目へ進むこと
  const remainingLap2 = expandedMasterIds.filter(
    (id) => !afterAnsweringNew.nextLapLearnedIds.includes(id)
  );
  const afterFinishingLap2 = calculateNextProgressAfterCompletion(
    afterAnsweringNew.nextLearnedIds,
    afterAnsweringNew.nextLapCount,
    remainingLap2,
    expandedPhrases.length,
    afterAnsweringNew.nextLapLearnedIds,
    expandedMasterIds
  );
  assert.equal(afterFinishingLap2.nextLearnedIds.length, 122, 'Mastery stays 100% (122/122)');
  assert.equal(afterFinishingLap2.nextLapCount, 3, 'Advances cleanly to lap 3');
  assert.deepEqual(afterFinishingLap2.nextLapLearnedIds, []);
});

test('daily rotation: validMasterIds ignores unpublished cloud IDs when checking lap completion', () => {
  const validMasterIds = INITIAL_PHRASES.map((p) => p.id);
  // 有効120問のうち118問を習得済み ＋ 過去に習得して非公開化された旧クラウドID 1件（計119件）
  const learnedWithUnpublished = [
    ...validMasterIds.slice(0, 118),
    'phrase-cloud-unpublished-old',
  ];

  // 119問目の有効フレーズに正解 -> 配列長自体は 120 になるが、有効120問のうち最後の1問（index 119）は未習得
  const step1 = calculateNextProgressAfterCompletion(
    learnedWithUnpublished,
    1,
    [validMasterIds[118]],
    validMasterIds.length,
    undefined,
    validMasterIds
  );
  assert.equal(step1.nextLearnedIds.length, 120);
  assert.equal(
    step1.nextLapCount,
    1,
    'Must NOT increment lap while 1 active master phrase remains unlearned'
  );
  assert.equal(step1.nextLapLearnedIds.length, 120);

  // 残りの有効フレーズ（index 119）に正解した時点で初めて2周目へ進むこと
  const step2 = calculateNextProgressAfterCompletion(
    step1.nextLearnedIds,
    step1.nextLapCount,
    [validMasterIds[119]],
    validMasterIds.length,
    step1.nextLapLearnedIds,
    validMasterIds
  );
  assert.ok(step2.nextLearnedIds.includes('phrase-cloud-unpublished-old'));
  assert.equal(step2.nextLapCount, 2, 'Should advance to lap 2 once all active phrases are mastered');
  assert.deepEqual(step2.nextLapLearnedIds, []);
});

test('daily rotation: getPhrasesByIds retrieves exact questions for today review with options intact', () => {
  const targetIds = ['phrase-001', 'phrase-005', 'phrase-010'];
  const questions = getPhrasesByIds(INITIAL_PHRASES, targetIds);

  assert.equal(questions.length, 3, 'Should retrieve exactly 3 questions');
  assert.deepEqual(
    questions.map((q) => q.id),
    targetIds,
    'Question IDs must match requested IDs in exact order'
  );

  for (const q of questions) {
    const original = INITIAL_PHRASES.find((p) => p.id === q.id);
    assert.ok(original);
    assert.equal(q.options.length, original.options.length);
  }
});

test('daily rotation: mastery tracking updates only correctly answered phrases', () => {
  const currentLearned = ['p-001'];
  // 出題された3問のうち、p-002とp-003は正解、p-004は不正解（除外）
  const correctOnly = ['p-002', 'p-003'];

  const nextProgress = calculateNextProgressAfterCompletion(currentLearned, 1, correctOnly, 30);

  assert.deepEqual(
    nextProgress.nextLearnedIds,
    ['p-001', 'p-002', 'p-003'],
    'Only correctly answered phrases must be added to learned set'
  );
  assert.equal(
    nextProgress.nextLearnedIds.includes('p-004'),
    false,
    'Incorrectly answered phrase p-004 must not be marked as learned'
  );
});

