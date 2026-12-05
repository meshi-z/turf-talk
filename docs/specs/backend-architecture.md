# バックエンド・クラウドアーキテクチャ仕様書 (Backend & Cloud Architecture)

本ドキュメントは、「TurfTalk」におけるFirebase / Google Cloudを活用したバックエンド基盤、ユーザー認証、データ同期、コンテンツ配信、およびサービス管理者向け分析・運用機能の仕様を定めます。

---

## 1. 全体アーキテクチャ概要 (System Overview)

TurfTalkは、サーバー常時稼働コストをゼロに抑えつつ、オフライン対応・高速表示・リアルタイムデータ同期・管理者向け高度分析を両立させるため、**Google Cloud / Firebase のマネージドサーバーレスアーキテクチャ** を採用します。

```mermaid
flowchart TD
    subgraph Client [クライアント (Vite + React SPA / PWA)]
        UI[TurfTalk Web App]
        SW[Service Worker / Cache]
        OfflineDB[Firestore Local Cache]
    end

    subgraph FirebaseHosting [配信基盤]
        CDN[Firebase Hosting<br>グローバルCDN / SSL]
    end

    subgraph FirebaseBackend [認証 & データベース]
        Auth[Firebase Authentication<br>匿名認証 / Google SSO / X SSO]
        Firestore[(Cloud Firestore<br>NoSQL Database)]
    end

    subgraph AdminAnalytics [管理者・分析基盤]
        Analytics[Firebase Analytics]
        BigQuery[(Google BigQuery<br>DWH / 生ログ・進捗蓄積)]
        LookerStudio[Looker Studio<br>管理者ダッシュボード]
    end

    CDN --> UI
    UI <--> Auth
    UI <--> Firestore
    UI --> Analytics
    Firestore --> OfflineDB
    Analytics --> BigQuery
    Firestore -.->|Extension自動同期| BigQuery
    BigQuery --> LookerStudio
```

---

## 2. ユーザー認証仕様 (Authentication Specification)

ユーザーの参入障壁を極小化するため、**「初回匿名認証（ゲスト利用） ➡ 任意タイミングでのソーシャル連携（データ保持）」** の2段階認証モデルを採用します。

### 2.1 認証プロバイダ
1. **匿名認証 (Anonymous Auth)**:
   - アプリ初回アクセス時に裏側で自動発行。会員登録画面を出さずに即座に全機能を利用可能。
   - 発行された `uid` をキーとして、学習進捗や愛馬データをFirestoreに保存。
2. **Google アカウント SSO**:
   - `GoogleAuthProvider` を利用した1タップログイン。
3. **X (Twitter) SSO**:
   - `TwitterAuthProvider` によるOAuth連携（競馬ファンのコミュニティ親和性に対応）。

### 2.2 User ID (UID) の生成仕様とセキュリティ
- **UIDの生成**:
  - Firebase Authentication の UID は、ユーザーの個人情報（メール、名前、パスワード等）から生成されるものではなく、**暗号学的に安全な疑似乱数生成器（CSPRNG）によって生成される28文字のランダムな英数字文字列**です。
  - 個人情報を一切含まず、推測不可能な独立した識別子であるため、そのままFirestoreのドキュメントキーとして安全に使用できます。
- **パスワードレス運用とハッシュ化**:
  - 本サービスは SSO（OAuth 2.0 / OIDC）および匿名認証に特化するため、自前のパスワードを一切保持・管理しません（パスワード漏洩リスクが原理的にゼロ）。
  - ※なお、Firebase Auth 基盤内部では Google 独自の高強度 `scrypt`（暗号学的Salt + メモリハードなストレッチング）により認証情報が保護されています。

### 2.3 アカウント昇格（Link With Credential）
- 匿名状態で利用していたユーザーが「バックアップ」「機種変更」「他端末同期」を希望した際、`linkWithPopup` を実行。
- **既存の `uid` およびFirestoreに蓄積された調教履歴・愛馬データ・ストリークを100%維持したまま**、GoogleまたはXのアカウントと紐付けを完了する。
- 万一 `auth/credential-already-in-use` が返された場合は、ユーザージェスチャー失効による `auth/popup-blocked` を防ぐため2回目のポップアップ（`signInWithPopup`）を起動せず、エラーから抽出した `OAuthCredential` を用いて `signInWithCredential` で認証を完了させる。

### 2.4 アカウント連携解除・連携先切り替え（Unlink）
- 連携済みユーザーが別の認証プロバイダ（例: Google から X、またはその逆）への切り替えや連携解除を希望した際、Firebase Auth の `unlink` を実行。
- **既存の `uid` および育成中の愛馬・学習進捗データを維持したまま**、プロバイダの紐付けのみを解除して未連携（ゲスト相当: `isAnonymous: true`, `providerId: 'anonymous'`）状態に戻す。
- `unlink` 完了直後に `reload()` および `getIdToken(true)` を実行してクライアント側のプロバイダ状態とトークンを最新化し、Google プロバイダには `prompt: 'select_account'` を指定することで、解除直後に同一アカウントで再連携した際のセッション競合を防止する。
- 解除後は再度任意のタイミング・任意のプロバイダ（Google / X）を選択して `linkWithPopup` による再連携が可能。

### 2.5 ログアウトと別アカウント切り替え時のデータ分離（Sign Out & Account Switch）
- 連携済みユーザーが「ログアウト（別アカウントでログイン）」または退会を実行した際は、`onAuthStateChanged(null)` を含む未ログイン遷移の先頭で即座にローカルの進捗キャッシュ（`turftalk_user_progress_v1`）およびローカルゲストUID（`turftalk_local_guest_uid_v1`）を消去し、匿名再ログイン完了までロード状態を維持する。
- クライアント側（`useTrainingProgress` および `App`）では、確定済みの `uid` から未ログイン（`null`）または別の `uid` へ切り替わった際（ログアウト・退会直後や、`signInWithCredential` による別アカウントへの切り替え時）、通信完了・描画・Firestore 購読・LocalStorage 保存より先にメモリ上の進捗状態および進行中クイズ/レース状態を初期状態へリセットする。これにより、前のユーザーのデータが画面に残留したり新規ゲストや別アカウントの Firestore ドキュメントへ混入・複製されたりすることを防止する（同一 `uid` を維持する `linkWithPopup` / `unlink` 時はリセットしない）。

---

## 3. データベース設計 (Cloud Firestore Schema)

### 3.1 コレクション構造一覧

```text
firestore
├── admins/ (管理者権限マスター: ソースコードへのUID/メールハードコード排除用)
│   └── {uid}/
│       └── (ドキュメント: role="admin" 等、Firebase Console からのみ登録)
├── users/ (ユーザー進捗 & プロフィール)
│   └── {uid}/
│       └── (ドキュメント: 進捗、愛馬、サマリー値)
├── phrases/ (動的配信フレーズマスター: 任意拡張)
│   └── {phraseId}/
│       └── (ドキュメント: 問題定義、解説、公開フラグ)
└── ghost_races/ (擬似マッチレース用ゴーストデータ: 将来拡張)
    └── {raceId}/
        └── (ドキュメント: クラス、解答秒数配列、愛馬外見)
```

### 3.2 ユーザー進捗ドキュメント (`users/{uid}`)
管理者による一覧検索・集計負荷を軽減するため、**トップレベルに検索用サマリー項目（`summary`）を併せ持つ** 設計とします。

```typescript
export interface UserDocument {
  // ── 基本プロフィール・認証情報 ──
  uid: string;
  isAnonymous: boolean;
  providerId: 'anonymous' | 'google.com' | 'twitter.com' | 'offline';
  createdAt: FirebaseFirestore.Timestamp;    // 初回ドキュメント作成時のみ serverTimestamp() で1度だけ記録し、以降の更新では上書き消去しない
  updatedAt: FirebaseFirestore.Timestamp;
  lastActiveAt: FirebaseFirestore.Timestamp; // 最終アクセス日時
  isDeleted: boolean;                        // 退会・論理削除フラグ（通常: false, 退会時: true）
  deletedAt: string | null;                  // 退会日時（復旧対応・離脱分析用）

  // ── 管理者用・一覧検索用サマリー項目 (集計・ソートの高速化) ──
  learnedCount: number;         // 有効マスター内の履修済み問題数 (全問制覇後も保持)
  progressPercent: number;      // 現在の有効マスター総数に対する消化率 (0.0 〜 100.0)
  streakDays: number;           // 連続学習日数
  carrotCount: number;          // 所持にんじん数
  currentHorseName: string;     // 現在の愛馬名
  currentHorseRoute: string;    // 現在の選択路線ID
  currentHorseWeek: number;     // キャリア週 (1〜4)
  totalRaceWins: number;        // 通算勝利数
  totalHallOfFameCount: number; // 殿堂入り頭数

  // ── クライアント完全復元用ペイロード (UserProgress互換) ──
  progressData: {
    lastTrainingDate: string | null;
    condition: string;
    horseWeight: number;
    completedToday: boolean;
    learnedPhraseIds: string[]; // 累積習得フレーズID（永久保持）
    lapCount: number;           // 周回数
    lapLearnedPhraseIds?: string[]; // 現在の周回内で消化済みのフレーズID
    todayPhraseIds: string[];
    todayWoodchipPhraseIds: string[];
    completedCoursesToday: string[];
    weekdayTrainingDays: number;
    lastCarrotUsedDate: string | null;
    currentWeekMonday: string | null;
    lastRaceWeekMonday: string | null;
    hasCompletedWeeklyRace: boolean;
    careerHorse: any; // CareerHorse
    hallOfFame: any[]; // HallOfFameHorse[]
    bookmarkedPhraseIds: string[];
    phrasePartners: Record<string, any>;
  };
}
```

### 3.3 セキュリティルール & 改ざん防止仕様 (`firestore.rules` & App Check)
Issue #102 の対応方針に基づき、クライアント単体の難読化に依存せず、クラウド側のサーバーサイド検証とクライアント整合性検証でデータの健全性を担保します。

1. **Firestore セキュリティルール (`firestore.rules`)**:
   - 本人のみ読み書き許可 (`request.auth.uid == userId`)、物理削除（`delete`）は管理者のみ許可
   - 許可キー制限（`hasOnly`）および `progressData` / `careerHorse` 内部を含むデータ整合性検証（にんじん上限 `carrotCount <= 3`、週間調教日数 `0〜7`、キャリア週 `1〜4`、馬体重 `350〜650kg` 等）
   - `phrases/{phraseId}` は公開配信中（`isPublished != false`）のみ一般読み取りを許可し、非公開（下書き）は管理者のみ閲覧可能
2. **Firebase App Check**:
   - Firebase Hosting と連携し、reCAPTCHA v3 を用いて正規の TurfTalk Web アプリ以外からの不正リクエストを遮断。
   - クライアント起動時（`src/main.tsx` ➡ `src/lib/firebase.ts` の `initializeFirebaseServices`）において、`initializeApp` 直後かつ `getAuth` / `getFirestore` のインスタンス生成より前に `initAppCheck()` を1回実行し、初回通信から App Check トークンが付与される順序を保証する（ローカル開発環境や `VITE_RECAPTCHA_SITE_KEY` 未設定時はエラーを出さず安全にスキップ）。
3. **クラウド正本リコンサイル & マルチデバイス同期（Issue #137 / #164）**:
   - ローカル側（DevTools等）で値が変更されても、クラウド側データ（Firestore）を正本として同期・上書き復元。
   - 同一アカウントでログイン連携している複数端末間で、常にバックエンド（Firestore）の最新データを正として同期するため、**`onSnapshot`（リアルタイム購読）と `visibilitychange` / `focus`（タブ・アプリ復帰時の再購読）を併用**する。
   - バックグラウンド移行時（`visibilityState === 'hidden'`）は `onSnapshot` リスナーを一時停止し、フォアグラウンド復帰時（`visibilityState === 'visible'`）に再購読を行う。購読開始時および購読継続中の重複 `getDoc` は発行せず、`onSnapshot` エラー時のみ単発 `getDoc` へフォールバックする。
   - 初回クラウド同期が完了する前の古いローカルデータによる上書き、未連携・未操作の離脱ゲストによる不要な初期ドキュメント生成（`shouldDeferInitialGuestCloudCreate`）、およびクラウドデータ反映直後の不要な書き戻しループを防止する保存ガード（`shouldSkipCloudSave`）を適用する。
4. **開発環境の自由度確保**:
   - `import.meta.env.DEV` や localhost でのデバッグメニュー操作時は、開発用ルールまたはローカルバイパスを適用。
```javascript
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function isAdmin() {
      return request.auth != null && (
        request.auth.token.admin == true ||
        exists(/databases/$(database)/documents/admins/$(request.auth.uid))
      );
    }

    match /admins/{adminId} {
      allow read: if request.auth != null && request.auth.uid == adminId;
      allow write: if false;
    }

    // ユーザー進捗: 本人（スキーマ・progressData検証通過時）または管理者のみ読み書き可能
    match /users/{userId} {
      allow read: if (request.auth != null && request.auth.uid == userId) || isAdmin();
      allow create: if (request.auth != null && request.auth.uid == userId && isValidUserDocument(request.resource.data, userId)) || isAdmin();
      allow update: if (request.auth != null && request.auth.uid == userId && isValidUserDocument(request.resource.data, userId) && isImmutableUserFieldsUnchanged()) || isAdmin();
      allow delete: if isAdmin();
    }
    
    // フレーズマスター: 公開フレーズのみ全員読み取り可能（非公開下書きは管理者のみ）、管理者のみ書き込み可能
    match /phrases/{phraseId} {
      allow read: if resource.data.isPublished != false || isAdmin();
      allow write: if isAdmin();
    }
  }
}
```

---

### 3.4 論理削除ポリシー (Soft Delete Specification)
ユーザーが退会手続きを行った場合でも、以下の理由から Firestore ドキュメントの物理削除（`deleteDoc`）および Firebase Auth アカウントの物理削除（`deleteUser`）は行わず、**論理削除（`isDeleted: true`）＋サインアウト（`signOut`）** としてデータを保持します。
1. **誤操作・問い合わせ時のデータ復元とUID維持**:
   - 退会時は ① Firestore の `isDeleted: true` 更新成功を確認（失敗時はサインアウトもローカル消去も行わず中断）➡ ② ローカルセッション消去 ➡ ③ `signOut` 実行（万一例外発生時はローカル・Firestore ともにロールバック）＆新規匿名ゲスト発行の順で遷移する。
   - Firebase Auth 上の元の `uid` と Google / X 連携紐付けを残すため、管理者が管理画面で `isDeleted: false` に戻した後、本人が元の Google / X アカウントで再ログインすれば同一 `uid` の愛馬・進捗データを100%復元可能。
   - 未復元（`isDeleted: true`）のまま同一 Google / X アカウントでログインした場合や、別端末・リロード後に `isDeleted: true` が検知された場合は、退会データの初期値上書きを防ぐため即座にサインアウトし、復旧窓口への案内メッセージを表示する（通信障害でクラウド確認に失敗した際も未検証ログインを遮断し、`useTrainingProgress` でも `isDeleted: true` 時のクラウド上書きを抑止）。
2. **プラットフォーム全体の累計実績の保持**:
   - サービス全体の総問題消化数、総レース数などの実績値が欠損せず、BigQuery での統計・チャーン分析に活用可能。

---

## 4. コンテンツ管理・動的配信仕様 (Content Management)

### 4.1 ハイブリッド・マージ方式
通信環境の悪い場所でも即座にクイズを開けるよう、**「ローカル静的マスター + Firestore追加マスター」** のハイブリッド構成を採用します。

1. **初期起動時**:
   - アプリ内に内包された `INITIAL_PHRASES`（全120問）を即座に読み込み、ローディング待ちなしで描画。
2. **バックグラウンド同期**:
   - Firestoreの `phrases` コレクションから新設・更新フレーズを取得し、ローカルマスターとID基準でマージ・キャッシュ（IndexedDB / LocalStorage）。
3. **効果**:
   - アプリの再ビルドやストア申請を行うことなく、管理者がFirestoreへ新フレーズを追加するだけで即時全ユーザーへ新問が配信される。

---

## 5. サービス管理者向け機能 & 分析基盤仕様 (Admin Analytics)

管理者が「問題の消化率」「ユーザーの継続率」「問題追加のタイミング」「競走馬の成績傾向」をリアルタイムに把握するための基盤仕様です。

### 5.1 分析パイプライン (BigQuery & Looker Studio)
1. **Firestore to BigQuery 同期**:
   - Firebase公式拡張機能「Stream Collections to BigQuery」を使用し、`users` コレクションの更新差分を生ログとしてリアルタイムにBigQueryへ転送。
2. **Firebase Analytics イベント送信**:
   - クライアント側から以下のカスタムイベントを送信：
     - `training_completed`: `{ course: 'uphill', score: 3, duration_sec: 25 }`
     - `race_completed`: `{ grade: 'G1', placement: 1, horse_name: '...' }`
     - `horse_retired`: `{ generation: 2, total_wins: 4, hall_of_fame: true }`

### 5.2 管理者ダッシュボード指標 (Looker Studio 表示項目)
Googleの無料BIツール「Looker Studio」を用いて以下のダッシュボードを構築します。

| ダッシュボード画面 | 主要可視化指標 | 運用・意思決定への活用 |
| :--- | :--- | :--- |
| **コンテンツ健全性 ＆ 消化率** | ・全ユーザーの平均消化率分布（ヒストグラム）<br>・未消化問題数が10問以下の「コンテンツ枯渇ユーザー数」推移<br>・全問制覇ユーザー数 | **「いつ新問題を追加すべきか」の判断基準**。<br>枯渇ユーザーが全体の15%を超えたら新問題パックを投入。 |
| **問題クオリティ・難易度分析** | ・フレーズごとの正答率一覧（昇順/降順）<br>・問題ごとの平均解答所要時間<br>・復習ブックマーク追加頻度 | 正答率が20%未満の問題の解説改訂、または選択肢の誤認・タイポ検知。 |
| **ユーザー継続率 (リテンション)** | ・翌日継続率 (Day 1)、週間継続率 (Day 7)、月間継続率 (Day 30)<br>・ストリーク維持ユーザーの割合<br>・にんじん所持・消費ペース | 新規獲得後の離脱ポイント（初週レース前など）の特定とUI改善。 |
| **競走馬成績 ＆ 路線動向** | ・選択路線（クラシック・短距離・ダート等）の人気分布<br>・クラス別勝率、G1制覇率<br>・殿堂入り達成率 | ゲームバランス（難易度・余力ヒント数・各路線のライバル強度）の調整。 |

※ 各指標を算出するための標準 BigQuery SQL クエリは [`docs/specs/analytics-queries.sql`](file:///c:/Users/meshi/git/turf-talk/docs/specs/analytics-queries.sql) に定義されています。
※ クライアント側計測モジュールは [`src/lib/analytics.ts`](file:///c:/Users/meshi/git/turf-talk/src/lib/analytics.ts) として実装されており、Node環境やオフライン時も例外を発生させず安全に動作します。

### 5.3 アプリ内「管理者ダッシュボード」 (`AdminDashboardScreen.tsx`)
Looker Studio などの外部BIツールを開かずとも、Webアプリ内（ヘッダーの「🛠️」ボタン）から直接リアルタイムの運用指標・ユーザー管理・新フレーズ配信を行える3タブ構成の管理画面を提供します。

1. **📊 分析・インサイトタブ**:
   - コンテンツ枯渇モニター（未消化10問以下のユーザーがアクティブ全体の15.0%以上でアラート表示）
   - 問題消化率ヒストグラム（0〜25% / 26〜50% / 51〜75% / 76〜99% / 100%全問制覇）
   - 選択ローテーション（路線）人気分布、キャリア週（Week 1〜4）内訳、殿堂輩出率
   - 継続ストリーク分布、アカウント連携プロバイダ内訳（Google / X / ゲスト）
2. **👥 ユーザー管理・退会アカウント復元タブ**:
   - 最終アクセス順での上限付きページネーション取得（初回デフォルト200件＋カーソルによる追加読み込み）、上位200件外の退会済みユーザー取得・UID直接検索、状態フィルター、ソート、および誤退会ユーザーのワンクリック復元（`isDeleted: false`）
3. **📝 フレーズ動的配信管理タブ**:
   - アプリの再ビルドなしで Firestore の `phrases` コレクションへ新フレーズ（または既存IDの上書き改訂）を追加・公開/非公開切り替えできる管理フォーム


---

## 6. コスト・スケーラビリティ要件

- **目標コスト**:
  - MAU 5,000人規模まで **月額0円〜数十円（Google Cloud無料枠内）** で運用。
- **読み書き最適化**:
  - クイズ解答1問ごとにFirestoreへ書き込まず、**「1回の調教完了時」「レース完了時」にまとめて1回書き込み** を行うことで、Firestore書き込み無料枠（1日2万回）を消費し尽くさない設計を徹底する。
  - 未連携ゲストの初回アクセス直後（未操作離脱・Bot）は `users/{uid}` の即時生成を控え、初回アクション（調教完了・愛馬プロフィール変更・SSO連携等）発生時に作成する。
  - 管理画面のユーザー一覧取得はデフォルト上限（`limit(200)`）と `startAfter` カーソルページネーションを適用し、累計ユーザー増加時の読み取り枠枯渇を防止する。
