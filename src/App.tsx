import { useEffect, useState } from 'react';
import { Header } from './components/Header';
import { Footer } from './components/Footer';
import { HomeScreen } from './components/HomeScreen';
import { QuizScreen } from './components/QuizScreen';
import { ResultScreen } from './components/ResultScreen';
import { RaceScreen } from './components/RaceScreen';
import { RaceResultScreen } from './components/RaceResultScreen';
import { RetirementScreen } from './components/RetirementScreen';
import { DebugQuestionsScreen } from './components/DebugQuestionsScreen';
import { PhraseBookScreen } from './components/PhraseBookScreen';
import { HallOfFameScreen } from './components/HallOfFameScreen';
import { AdminDashboardScreen } from './components/AdminDashboardScreen';
import { HelpGuideModal } from './components/HelpGuideModal';
import { LegalSupportModal } from './components/LegalSupportModal';
import { AuthModal } from './components/AuthModal';
import { useAuth } from './hooks/useAuth';
import { usePhrases } from './hooks/usePhrases';
import { useTrainingProgress } from './hooks/useTrainingProgress';
import { shouldResetProgressForUserSwitch } from './lib/firestoreSync';
import type { PhraseItem } from './data/phrases';
import type { TrainingCourse } from './types';
import type { LegalTabId } from './lib/legalContent';
import {
  selectDailyPhrases,
  selectExtraTrainingPhrases,
  getPhrasesByIds,
} from './lib/dailyRotation';
import { selectRaceQuestions } from './lib/raceMode';
import { getCurrentWeekRaceInfo, type CareerRaceAdvanceResult } from './lib/careerCycle';
import type { RaceFeedback } from './lib/conditionBonus';
import { soundManager } from './lib/sound';
import { hasSeenHelpGuide, markHelpGuideSeen } from './lib/helpGuide';
import { isAdminUser } from './lib/adminService';
import { scrollToTop } from './lib/utils';

type Screen = 'home' | 'quiz' | 'result' | 'race' | 'race-result' | 'retirement' | 'debug-questions' | 'phrase-book' | 'hall-of-fame' | 'admin';

export function App() {
  const [currentScreen, setCurrentScreen] = useState<Screen>('home');
  const [activeCourse, setActiveCourse] = useState<TrainingCourse>('uphill');
  const [isHelpOpen, setIsHelpOpen] = useState<boolean>(() => !hasSeenHelpGuide());
  const [isAuthOpen, setIsAuthOpen] = useState<boolean>(false);
  const [isLegalOpen, setIsLegalOpen] = useState<boolean>(false);
  const [legalInitialTab, setLegalInitialTab] = useState<LegalTabId>('terms');

  const handleOpenLegal = (tab: LegalTabId) => {
    setLegalInitialTab(tab);
    setIsLegalOpen(true);
  };
  const {
    user,
    isLoading: isAuthLoading,
    authError,
    loginWithGoogle,
    loginWithTwitter,
    unlinkAccount: handleUnlinkAccount,
    signOut: handleSignOut,
    deleteAccount: handleDeleteAccount,
    forceSignOutDeletedAccount,
  } = useAuth();

  const handleOpenHelp = () => {
    setIsHelpOpen(true);
  };

  const handleCloseHelp = () => {
    markHelpGuideSeen();
    setIsHelpOpen(false);
  };
  const { phrases, refreshPhrases } = usePhrases();
  const {
    progress,
    recordTodayPhrases,
    markTrainingCompleted,
    updateHorseName,
    regenerateHorseName,
    updateCareerRoute,
    rerollHorseCoatColor,
    retireCurrentHorse,
    resetProgressForDemo,
    addSampleHallOfFameForDemo,
    toggleBookmarkPhrase,
    todayString,
    appMode,
    effectiveDayOfWeek,
    actualDayOfWeek,
    daysUntilWeekend,
    debugDayOfWeek,
    setDebugDayOfWeek,
    debugWeekdayDays,
    setDebugWeekdayDays,
    effectiveWeekdayDays,
    debugCarrotCount,
    setDebugCarrotCount,
    debugCareerWeek,
    setDebugCareerWeek,
    debugRaceCompleted,
    setDebugRaceCompleted,
    conditionTier,
    markRaceCompleted,
  } = useTrainingProgress(
    user?.uid,
    phrases,
    forceSignOutDeletedAccount,
    user ? { isAnonymous: user.isAnonymous, providerId: user.providerId } : undefined
  );

  const [raceRemainingReserves, setRaceRemainingReserves] = useState<number>(0);
  const [raceCarrotReward, setRaceCarrotReward] = useState<number>(0);
  const [lastCareerAdvance, setLastCareerAdvance] = useState<CareerRaceAdvanceResult | null>(null);
  const [lastRaceFeedback, setLastRaceFeedback] = useState<RaceFeedback | null>(null);

  // 今日の調教セッション用（日付シードと履修履歴から日替わり選出 & 選択肢シャッフル）
  const [sessionQuestions, setSessionQuestions] = useState<PhraseItem[]>(() => {
    if (progress.todayPhraseIds.length > 0) {
      const existing = getPhrasesByIds(phrases, progress.todayPhraseIds);
      if (existing.length > 0) return existing;
    }
    return selectDailyPhrases(
      phrases,
      progress.learnedPhraseIds,
      todayString,
      3,
      'uphill',
      progress.lapLearnedPhraseIds
    ).questions;
  });
  const [currentQuestionIndex, setCurrentQuestionIndex] = useState(0);
  const [score, setScore] = useState(0);
  const [answeredHistory, setAnsweredHistory] = useState<{
    phrase: PhraseItem;
    selectedOptionId: string;
    isCorrect: boolean;
  }[]>([]);

  const handleStartTraining = (course: TrainingCourse = 'uphill') => {
    setActiveCourse(course);
    let questions: PhraseItem[] = [];

    const targetTodayIds =
      course === 'woodchip' ? (progress.todayWoodchipPhraseIds ?? []) : progress.todayPhraseIds;

    // 本日の調教が完了している場合（復習モード）、または既に本日の出題フレーズが決定している場合
    if (targetTodayIds.length > 0) {
      questions = getPhrasesByIds(phrases, targetTodayIds);
    }

    // まだ本日の出題セットがない場合は選出して記録
    if (questions.length === 0) {
      const selected = selectDailyPhrases(
        phrases,
        progress.learnedPhraseIds,
        todayString,
        3,
        course,
        progress.lapLearnedPhraseIds
      );
      questions = selected.questions;
      recordTodayPhrases(
        questions.map((q) => q.id),
        course
      );
    }

    setSessionQuestions(questions);
    setCurrentQuestionIndex(0);
    setScore(0);
    setAnsweredHistory([]);
    setCurrentScreen('quiz');
  };

  const handleStartExtraTraining = (course: TrainingCourse = 'uphill') => {
    setActiveCourse(course);
    const selected = selectExtraTrainingPhrases(
      phrases,
      progress.learnedPhraseIds,
      3,
      course,
      progress.lapLearnedPhraseIds
    );
    setSessionQuestions(selected.questions);
    setCurrentQuestionIndex(0);
    setScore(0);
    setAnsweredHistory([]);
    setCurrentScreen('quiz');
  };

  const handleAnswerQuestion = (optionId: string, isCorrect: boolean) => {
    const currentItem = sessionQuestions[currentQuestionIndex];
    if (isCorrect) {
      setScore((prev) => prev + 1);
    }
    setAnsweredHistory((prev) => [
      ...prev,
      { phrase: currentItem, selectedOptionId: optionId, isCorrect },
    ]);
  };

  const handleNextQuestion = () => {
    if (currentQuestionIndex + 1 < sessionQuestions.length) {
      setCurrentQuestionIndex((prev) => prev + 1);
    } else {
      // 3問終了 -> 調教完了処理（正答したフレーズIDのみを習得済みとして記録）
      const correctPhraseIds = answeredHistory
        .filter((item) => item.isCorrect)
        .map((item) => item.phrase.id);
      const sessionPhraseIds = sessionQuestions.map((q) => q.id);
      markTrainingCompleted(score, correctPhraseIds, sessionPhraseIds, activeCourse, phrases.length);
      setCurrentScreen('result');
    }
  };

  // 週末レースセッション用
  const [raceQuestions, setRaceQuestions] = useState<PhraseItem[]>([]);
  const [raceCurrentIndex, setRaceCurrentIndex] = useState(0);
  const [raceScore, setRaceScore] = useState(0);
  const [raceAnsweredHistory, setRaceAnsweredHistory] = useState<{
    phrase: PhraseItem;
    selectedOptionId: string;
    isCorrect: boolean;
  }[]>([]);

  const currentWeekRace = getCurrentWeekRaceInfo(
    progress.careerHorse.routeId,
    progress.careerHorse.currentWeek
  );

  // ログアウト・退会・別アカウント切り替え（signInWithCredential）時は進行中セッションと画面をホームへリセットする
  const [activeAppUserId, setActiveAppUserId] = useState<string | null>(user?.uid ?? null);
  if (shouldResetProgressForUserSwitch(activeAppUserId, user?.uid)) {
    setActiveAppUserId(user?.uid ?? null);
    setCurrentScreen('home');
    setCurrentQuestionIndex(0);
    setScore(0);
    setAnsweredHistory([]);
    setRaceQuestions([]);
    setRaceCurrentIndex(0);
    setRaceScore(0);
    setRaceAnsweredHistory([]);
    setRaceRemainingReserves(0);
    setRaceCarrotReward(0);
    setLastCareerAdvance(null);
    setLastRaceFeedback(null);
  } else if (activeAppUserId === null && user?.uid) {
    setActiveAppUserId(user.uid);
  }

  const handleStartRace = () => {
    if (progress.hasCompletedWeeklyRace) return;
    soundManager.playGateOpen();
    const questions = selectRaceQuestions(
      phrases,
      progress.learnedPhraseIds,
      currentWeekRace.themeCategory
    );
    setRaceQuestions(questions);
    setRaceCurrentIndex(0);
    setRaceScore(0);
    setRaceAnsweredHistory([]);
    setRaceRemainingReserves(conditionTier.hintCount);
    setRaceCarrotReward(0);
    setLastCareerAdvance(null);
    setLastRaceFeedback(null);
    setCurrentScreen('race');
  };

  const handleAnswerRaceQuestion = (optionId: string, isCorrect: boolean) => {
    const currentItem = raceQuestions[raceCurrentIndex];
    if (isCorrect) {
      setRaceScore((prev) => prev + 1);
    }
    setRaceAnsweredHistory((prev) => [
      ...prev,
      { phrase: currentItem, selectedOptionId: optionId, isCorrect },
    ]);
  };

  const handleNextRaceQuestion = () => {
    if (raceCurrentIndex + 1 < raceQuestions.length) {
      setRaceCurrentIndex((prev) => prev + 1);
    } else {
      // 5問終了 -> レース完了ステータス更新 & 余力温存にんじん獲得 & キャリア進行 & レース結果画面へ
      const result = markRaceCompleted(raceScore, raceRemainingReserves);
      setRaceCarrotReward(result.carrotBonus.addedCarrots);
      setLastCareerAdvance(result.careerAdvance);
      setLastRaceFeedback(result.feedback);
      setCurrentScreen('race-result');
    }
  };

  const handleCancelQuiz = () => {
    setCurrentScreen('home');
  };

  const handleGoHome = () => {
    setCurrentScreen('home');
  };

  // 画面遷移時およびクイズ・レースの問題切り替え時にページ最上部へスクロールをリセット (Issue #146)
  useEffect(() => {
    scrollToTop();
  }, [currentScreen, currentQuestionIndex, raceCurrentIndex]);

  return (
    <div className="min-h-screen bg-[#ECE6D8] flex flex-col justify-start items-center text-stone-900 selection:bg-amber-200">
      <div className="w-full max-w-md bg-[#FAF8F3] min-h-screen flex flex-col border-x border-[#D8CEBE] shadow-xl">
        <Header
          streakDays={progress.streakDays}
          user={user}
          onOpenHelp={handleOpenHelp}
          onOpenAuth={() => setIsAuthOpen(true)}
          onOpenAdmin={() => setCurrentScreen('admin')}
          isAdmin={isAdminUser(user)}
        />

        <main className="flex-1 flex flex-col">
          {currentScreen === 'home' && (
            <HomeScreen
              progress={progress}
              onStartTraining={handleStartTraining}
              onStartExtraTraining={handleStartExtraTraining}
              onStartRace={handleStartRace}
              onResetForDemo={resetProgressForDemo}
              onUpdateHorseName={updateHorseName}
              onRegenerateHorseName={regenerateHorseName}
              onUpdateCareerRoute={updateCareerRoute}
              onRerollCoatColor={rerollHorseCoatColor}
              onOpenRetirement={() => setCurrentScreen('retirement')}
              appMode={appMode}
              effectiveDayOfWeek={effectiveDayOfWeek}
              actualDayOfWeek={actualDayOfWeek}
              daysUntilWeekend={daysUntilWeekend}
              debugDayOfWeek={debugDayOfWeek}
              onSetDebugDayOfWeek={setDebugDayOfWeek}
              debugWeekdayDays={debugWeekdayDays}
              onSetDebugWeekdayDays={setDebugWeekdayDays}
              effectiveWeekdayDays={effectiveWeekdayDays}
              debugCarrotCount={debugCarrotCount}
              onSetDebugCarrotCount={setDebugCarrotCount}
              debugCareerWeek={debugCareerWeek}
              onSetDebugCareerWeek={setDebugCareerWeek}
              debugRaceCompleted={debugRaceCompleted}
              onSetDebugRaceCompleted={setDebugRaceCompleted}
              onOpenDebugQuestions={() => setCurrentScreen('debug-questions')}
              onOpenPhraseBook={() => setCurrentScreen('phrase-book')}
              onOpenHallOfFame={() => setCurrentScreen('hall-of-fame')}
              onOpenAdmin={() => setCurrentScreen('admin')}
              onAddSampleHallOfFame={addSampleHallOfFameForDemo}
              phrases={phrases}
            />
          )}

          {currentScreen === 'quiz' && (
            <QuizScreen
              questions={sessionQuestions}
              currentIndex={currentQuestionIndex}
              horseColor={progress.careerHorse.color}
              course={activeCourse}
              onAnswer={handleAnswerQuestion}
              onNext={handleNextQuestion}
              onCancel={handleCancelQuiz}
            />
          )}

          {currentScreen === 'result' && (
            <ResultScreen
              score={score}
              totalQuestions={sessionQuestions.length}
              progress={progress}
              answeredHistory={answeredHistory}
              onGoHome={handleGoHome}
            />
          )}

          {currentScreen === 'race' && (
            <RaceScreen
              questions={raceQuestions}
              currentIndex={raceCurrentIndex}
              horseColor={progress.careerHorse.color}
              initialHints={conditionTier.hintCount}
              raceInfo={currentWeekRace}
              onAnswer={handleAnswerRaceQuestion}
              onNext={handleNextRaceQuestion}
              onCancel={handleCancelQuiz}
              onHintsRemainingChange={setRaceRemainingReserves}
            />
          )}

          {currentScreen === 'race-result' && (
            <RaceResultScreen
              score={raceScore}
              totalQuestions={raceQuestions.length}
              progress={progress}
              answeredHistory={raceAnsweredHistory}
              addedCarrots={raceCarrotReward}
              careerAdvance={lastCareerAdvance}
              raceFeedback={lastRaceFeedback}
              onGoHome={handleGoHome}
              onProceedToRetirement={() => setCurrentScreen('retirement')}
            />
          )}

          {currentScreen === 'retirement' && (
            <RetirementScreen
              careerHorse={progress.careerHorse}
              onConfirmNextGeneration={(nextConfig) => {
                retireCurrentHorse(nextConfig);
                setLastCareerAdvance(null);
                setLastRaceFeedback(null);
                setCurrentScreen('home');
              }}
              onBackToHome={handleGoHome}
            />
          )}

          {currentScreen === 'debug-questions' && (
            <DebugQuestionsScreen onBackToHome={handleGoHome} phrases={phrases} />
          )}

          {currentScreen === 'phrase-book' && (
            <PhraseBookScreen
              progress={progress}
              onBackToHome={handleGoHome}
              onToggleBookmark={toggleBookmarkPhrase}
              phrases={phrases}
            />
          )}

          {currentScreen === 'hall-of-fame' && (
            <HallOfFameScreen
              hallOfFame={progress.hallOfFame ?? []}
              onBackToHome={handleGoHome}
            />
          )}
          {currentScreen === 'admin' && (
            <AdminDashboardScreen
              onBackToHome={handleGoHome}
              totalMasterPhrases={phrases.length}
              onPhrasesUpdated={() => void refreshPhrases()}
            />
          )}
        </main>

        <Footer onOpenHelp={handleOpenHelp} onOpenLegal={handleOpenLegal} />
      </div>

      <HelpGuideModal isOpen={isHelpOpen} onClose={handleCloseHelp} />
      <LegalSupportModal
        isOpen={isLegalOpen}
        initialTab={legalInitialTab}
        isCloudLinked={Boolean(user && !user.isAnonymous)}
        onClose={() => setIsLegalOpen(false)}
        onOpenAuth={() => setIsAuthOpen(true)}
      />
      <AuthModal
        isOpen={isAuthOpen}
        onClose={() => setIsAuthOpen(false)}
        user={user}
        isLoading={isAuthLoading}
        authError={authError}
        onLoginGoogle={loginWithGoogle}
        onLoginTwitter={loginWithTwitter}
        onUnlinkAccount={handleUnlinkAccount}
        onSignOut={handleSignOut}
        onDeleteAccount={handleDeleteAccount}
      />
    </div>
  );
}

export default App;

