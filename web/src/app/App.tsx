import { lazy, Suspense, useEffect } from 'react';
import { Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { Layout } from './Layout';
import { RequireAuth } from '../components/RequireAuth';
import { LandingPage } from '../pages/LandingPage';
import { AuthPage } from '../pages/AuthPage';
import { PlayPage } from '../pages/PlayPage';
import { CompetitionsPage } from '../pages/CompetitionsPage';
import { TournamentsPage } from '../pages/TournamentsPage';
import { ChallengePage } from '../pages/ChallengePage';
import { GamePage } from '../pages/GamePage';
import { PuzzlesPage } from '../pages/PuzzlesPage';
import { LearnPage } from '../pages/LearnPage';
import { LeaderboardPage } from '../pages/LeaderboardPage';
import { ProfilePage } from '../pages/ProfilePage';
import { HistoryPage } from '../pages/HistoryPage';
import { HelpPage } from '../pages/HelpPage';
import { LegalPage } from '../pages/LegalPage';
import { AboutPage } from '../pages/AboutPage';
import { SupportPage } from '../pages/SupportPage';
import { NotFoundPage } from '../pages/NotFoundPage';
import { AppLoading } from '../components/AppLoading';
import { ChooseUsernamePage } from '../pages/ChooseUsernamePage';
import { BotsPage } from '../pages/BotsPage';

import { useAuth } from './AuthProvider';

/**
 * A Google sign-up has a session but no name yet. Until one is chosen, every
 * other page would show a half-made account, so the player is held on the name
 * picker — including after a reload, because the flag lives on the server.
 */
const NAME_PICKER_PATHS = ['/choose-username', '/legal', '/help', '/support'];

function NameGate() {
  const { user, loading } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    if (loading || !user?.needsUsername) return;
    if (NAME_PICKER_PATHS.includes(location.pathname)) return;
    navigate('/choose-username', { replace: true });
  }, [loading, user, location.pathname, navigate]);
  return null;
}

// Heavy, rarely-first routes are split so the board, lobby and dashboard never
// pay for the analysis engine, the admin tables or the wallet ledger on load.
const AnalysisPage = lazy(() => import('../pages/AnalysisPage').then((module) => ({ default: module.AnalysisPage })));
const TrainPage = lazy(() => import('../pages/TrainPage').then((module) => ({ default: module.TrainPage })));
const BoardsPage = lazy(() => import('../pages/BoardsPage').then((module) => ({ default: module.BoardsPage })));
const WalletPage = lazy(() => import('../pages/WalletPage').then((module) => ({ default: module.WalletPage })));
const AdminPage = lazy(() => import('../pages/AdminPage').then((module) => ({ default: module.AdminPage })));
const AgentPage = lazy(() => import('../pages/AgentPage').then((module) => ({ default: module.AgentPage })));
// The bot board pulls in the engine hook and the book lookup; exhibitions and
// settings are screens a first visit rarely needs. None of them may tax the
// landing → lobby path on a slow connection.
// (bot.ts in features/engine only creates a Worker when a bot/analysis board
// mounts, so Stockfish WASM still downloads strictly on those routes.)
const BotGamePage = lazy(() => import('../pages/BotGamePage').then((module) => ({ default: module.BotGamePage })));
const ExhibitionsPage = lazy(() => import('../pages/ExhibitionsPage').then((module) => ({ default: module.ExhibitionsPage })));
const SettingsPage = lazy(() => import('../pages/SettingsPage').then((module) => ({ default: module.SettingsPage })));

/**
 * `/profile` with no name is the link every page used to build. Rather than a
 * 404 it goes to the signed-in player's own profile, and to sign-in if nobody is
 * signed in.
 */
function OwnProfileRedirect() {
  const { user, loading } = useAuth();
  const navigate = useNavigate();
  useEffect(() => {
    if (loading) return;
    navigate(user ? `/profile/${encodeURIComponent(user.username)}` : '/auth?next=/play', { replace: true });
  }, [loading, user, navigate]);
  return <AppLoading label="Opening your profile…" />;
}

export function App() {
  return (
    <Suspense fallback={<AppLoading label="Loading this screen…" />}>
    <NameGate />
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<LandingPage />} />
        <Route path="auth" element={<AuthPage />} />
        <Route path="choose-username" element={<RequireAuth><ChooseUsernamePage /></RequireAuth>} />
        <Route path="verify-email" element={<AuthPage />} />
        <Route path="reset-password" element={<AuthPage />} />
        <Route path="play" element={<PlayPage />} />
        <Route path="competitions" element={<CompetitionsPage />} />
        <Route path="tournaments" element={<TournamentsPage />} />
        {/* The shareable form of a single event: /tournaments/<id>. */}
        <Route path="tournaments/:id" element={<TournamentsPage />} />
        <Route path="challenge/:idOrToken" element={<ChallengePage />} />
        {/* Short, shareable form of the same invitation. */}
        <Route path="c/:code" element={<ChallengePage />} />
        <Route path="about" element={<AboutPage />} />
        <Route path="support" element={<SupportPage />} />
        <Route path="game/:id" element={<GamePage />} />
        <Route path="puzzles" element={<PuzzlesPage />} />
        <Route path="learn" element={<LearnPage />} />
        <Route path="analysis" element={<AnalysisPage />} />
        <Route path="train" element={<TrainPage />} />
        <Route path="boards" element={<BoardsPage />} />
        <Route path="leaderboard" element={<LeaderboardPage />} />
        {/* `/profile` on its own has no username: send the player to their own. */}
        <Route path="profile" element={<OwnProfileRedirect />} />
        <Route path="profile/:username" element={<ProfilePage />} />
        <Route path="bots" element={<BotsPage />} />
        <Route path="bots/:botId" element={<BotGamePage />} />
        <Route path="exhibitions" element={<ExhibitionsPage />} />
        <Route path="help" element={<HelpPage />} />
        <Route path="legal" element={<LegalPage />} />
        <Route path="wallet" element={<RequireAuth><WalletPage /></RequireAuth>} />
        <Route path="history" element={<RequireAuth><HistoryPage /></RequireAuth>} />
        <Route path="settings" element={<RequireAuth><SettingsPage /></RequireAuth>} />
        <Route path="admin" element={<RequireAuth admin><AdminPage /></RequireAuth>} />
        <Route path="agent" element={<RequireAuth agent><AgentPage /></RequireAuth>} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
    </Suspense>
  );
}
