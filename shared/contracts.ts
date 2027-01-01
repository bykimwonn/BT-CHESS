/**
 * Contracts shared by the browser client and the authoritative server.
 * Pure TypeScript: no Node.js or DOM APIs may be imported here.
 */

export type OperatingMode = 'free' | 'test' | 'real';

/**
 * Focus telemetry for live games. These are signals, never evidence on their own:
 * a single switch away is human life, and only a reviewed pattern can matter.
 */
export type FairPlayTelemetryEventType =
  | 'visibility_hidden' | 'visibility_visible'
  | 'window_blur' | 'window_focus'
  | 'viewport_resize' | 'copy_attempt' | 'contextmenu';

export interface FairPlayTelemetryEvent {
  type: FairPlayTelemetryEventType;
  at?: string;
  /**
   * The half-move the event happened on, counted from the start of the game.
   * An away span is stamped when it opens, so a batch delivered eight seconds
   * later still attributes the switch to the turn it actually happened on.
   */
  atPly?: number;
  /** How long the player was away, measured on return. */
  durationMs?: number;
  detail?: {
    /** A resize big enough to suggest split screen or a floating window. */
    significant?: boolean;
    /** True when the resize came from a focused text input (mobile keyboard). */
    hasFocusedInput?: boolean;
    width?: number;
    height?: number;
  };
}

export type FairPlayReportReason = 'engine-use' | 'abuse' | 'other';
export type CurrencyCode = string;
export const LEDGER_BASE_CURRENCY = 'USD';
export type Role = 'player' | 'admin' | 'agent';
export type GameStatus = 'waiting' | 'active' | 'finished' | 'void' | 'abandoned' | 'disputed';
export type GameResult = 'white' | 'black' | 'draw' | 'void';
export type Termination =
  | 'checkmate' | 'stalemate' | 'insufficient-material' | 'threefold-repetition'
  | 'fifty-move-rule' | 'agreed-draw' | 'resignation' | 'timeout'
  | 'abandonment' | 'void' | 'administrator';
export type TimeCategory = 'bullet' | 'blitz' | 'rapid' | 'classical' | 'custom';
export type ChallengeKind = 'open' | 'direct' | 'private';
export type ChallengeStatus = 'open' | 'accepted' | 'cancelled' | 'expired' | 'matched';
export type DepositStatus = 'pending' | 'confirmed' | 'failed' | 'cancelled' | 'reversed';
export type WithdrawalStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled';

export interface TimeControl {
  category: TimeCategory;
  baseMs: number;
  incrementMs: number;
}

export interface CompetitionTerms {
  stakeCents: number;
  feeBps: number;
  potCents: number;
  feeCents: number;
  payoutCents: number;
  currency: 'USD';
  drawPolicy: 'refund-both-no-fee';
  version: number;
}

export const TERMS_VERSION = 1;
export const MIN_STAKE_CENTS = 50;
export const MAX_STAKE_CENTS = 50000;
export const ALLOWED_STAKES_CENTS = [50, 100, 200, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000] as const;

export const TIME_PRESETS: Record<Exclude<TimeCategory, 'custom'>, TimeControl> = {
  bullet: { category: 'bullet', baseMs: 60_000, incrementMs: 1_000 },
  blitz: { category: 'blitz', baseMs: 180_000, incrementMs: 2_000 },
  rapid: { category: 'rapid', baseMs: 600_000, incrementMs: 5_000 },
  classical: { category: 'classical', baseMs: 1_800_000, incrementMs: 10_000 },
};

/** Deterministic integer-cent competition quote. Never uses floating point money. */
export function quoteTerms(stakeCents: number, feeBps: number): CompetitionTerms {
  if (!Number.isSafeInteger(stakeCents) || stakeCents < MIN_STAKE_CENTS || stakeCents > MAX_STAKE_CENTS) {
    throw new Error('Stake is outside the permitted USD-cent range');
  }
  if (!Number.isSafeInteger(feeBps) || feeBps < 0 || feeBps > 2500) {
    throw new Error('Commission basis points are invalid');
  }
  const potCents = stakeCents * 2;
  // Half-up rounding at the cent boundary, carried out with integers.
  const feeCents = Number((BigInt(potCents) * BigInt(feeBps) + 5_000n) / 10_000n);
  return {
    stakeCents, feeBps, potCents, feeCents,
    payoutCents: potCents - feeCents,
    currency: 'USD', drawPolicy: 'refund-both-no-fee', version: TERMS_VERSION,
  };
}

export function formatCents(cents: number, withSymbol = true): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(cents));
  const value = `${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
  return `${sign}${withSymbol ? '$' : ''}${value}`;
}

/** Always show the ISO currency code; never imply an unlabelled conversion. */
export function formatMoney(cents: number, currency: CurrencyCode = LEDGER_BASE_CURRENCY): string {
  return `${String(currency).toUpperCase()} ${formatCents(cents)}`;
}

/**
 * Stake chips are the tightest place money appears (a 4-up grid on a 360px
 * phone), so they use the shortest honest label: `$1`, `$2.50`. Whole dollars
 * never render a trailing `.00`, and no chip ever needs to wrap.
 */
export function formatStakeCents(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}

export function formatClock(ms: number): string {
  const clamped = Math.max(0, Math.floor(ms));
  const tenths = clamped < 20_000 ? Math.floor((clamped % 1000) / 100) : 0;
  const total = Math.floor(clamped / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mm = hours > 0 ? String(minutes).padStart(2, '0') : String(minutes);
  const ss = String(seconds).padStart(2, '0');
  return clamped < 20_000 ? `${mm}:${ss}.${tenths}` : hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function canonicalTerms(terms: CompetitionTerms): string {
  return [
    'rookstone-terms', terms.version, terms.currency, terms.stakeCents, terms.feeBps,
    terms.potCents, terms.feeCents, terms.payoutCents, terms.drawPolicy,
  ].join('|');
}

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  status: string;
  emailVerified: boolean;
  ageVerified: boolean;
  mustChangePassword?: boolean;
  country: string;
  countryShared: boolean;
  timezone: string | null;
  timezoneShared: boolean;
  accountCurrency: CurrencyCode;
  createdAt: string;
  rating: number;
  /** True while a Google sign-up still needs a player name. */
  needsUsername?: boolean;
}

export interface WalletView {
  availableCents: number;
  reservedCents: number;
  totalCents: number;
  currency: CurrencyCode;
  pendingDepositsCents: number;
  pendingWithdrawalsCents: number;
  source: 'ledger';
}

/** The two manual mobile-money providers the operator pays out from. */
export type PayoutProvider = 'ecocash' | 'innbucks';

/** One operator identity per provider: deposits go here, payouts come from here. */
export interface OperatorProviderDetails {
  operatorName: string;
  operatorNumber: string;
}

/** What the deposit screen shows; both providers are always present. */
export type OperatorProviders = Record<PayoutProvider, OperatorProviderDetails>;

/**
 * One editable band of a provider's published payout tariff. Amounts are whole
 * USD cents; rates are basis points (100 bps = 1%). `bufferCents` absorbs a
 * provider minimum/rounding fee without floating-point arithmetic.
 */
export interface PayoutFeeRuleView {
  id: string;
  provider: PayoutProvider;
  minCents: number;
  maxCents: number;
  providerFeeBps: number;
  imttBps: number;
  bufferCents: number;
  active: boolean;
  updatedAt: string;
}

/**
 * A server-computed payout quote. `netSendCents` is what the operator must send
 * from their own wallet, `feeCents` is what the provider and ZIMRA keep, and
 * the two always add up to `requestedCents` exactly.
 */
export interface PayoutQuoteView {
  provider: PayoutProvider;
  ruleId: string | null;
  requestedCents: number;
  netSendCents: number;
  feeCents: number;
  providerFeeBps: number;
  imttBps: number;
  bufferCents: number;
  effectiveBps: number;
  isFreeTier: boolean;
  /** True when the player has used today's free-tier allowance. */
  freeTierExhausted: boolean;
  /** Free-tier sends left in the rolling 24 hours, or null when no cap applies. */
  freeTierRemaining: number | null;
  minCents: number;
  maxCents: number;
}

export interface GameSnapshot {
  id: string;
  version: number;
  status: GameStatus;
  mode: OperatingMode;
  /** false for a casual game: the result never touches ratings. */
  rated: boolean;
  fen: string;
  initialFen: string;
  pgn: string;
  moves: MoveRecord[];
  white: PlayerSeat;
  black: PlayerSeat;
  timeControl: TimeControl;
  whiteClockMs: number;
  blackClockMs: number;
  turnStartedAt: string | null;
  startedAt: string;
  serverTime: string;
  result: GameResult | null;
  termination: Termination | null;
  /** Set on a finished, rated game for the requesting player only. */
  ratingDelta?: number | null;
  lastMove: { from: string; to: string } | null;
  drawOfferBy: string | null;
  inCheck: boolean;
  competition: CompetitionTerms | null;
  connection: 'connected' | 'reconnecting' | 'offline';
  legalMoves: string[];
}

export interface PlayerSeat {
  userId: string;
  username: string;
  rating: number;
  connected: boolean;
  country?: string;
  countryShared?: boolean;
  timezone?: string | null;
  timezoneShared?: boolean;
}

export interface MoveRecord {
  ply: number;
  san: string;
  uci: string;
  fen: string;
  color: 'w' | 'b';
  clockMs: number;
  createdAt: string;
}

export interface ChallengeView {
  id: string;
  kind: ChallengeKind;
  creator: { id: string; username: string; rating: number };
  opponent: { id: string; username: string; rating: number } | null;
  timeControl: TimeControl;
  stakeCents: number;
  terms: CompetitionTerms | null;
  ratingMin: number;
  ratingMax: number;
  status: ChallengeStatus;
  expiresAt: string;
  createdAt: string;
  inviteUrl: string | null;
  gameId: string | null;
  requiresAcceptance: boolean;
  /** Colour the creator asked for; 'random' is decided at accept time. */
  creatorColor?: 'random' | 'white' | 'black';
  /** false means a casual game: played, settled and recorded, but unrated. */
  rated: boolean;
  /** The creator agreed Money Berserk may be available; the opponent still decides. */
  allowBerserk?: boolean;
}

export interface PlatformStatus {
  mode: OperatingMode;
  freeChessEnabled: boolean;
  competitionsEnabled: boolean;
  realMoneyEnabled: boolean;
  realMoneyBlockers: string[];
  feeBps: number;
  testFundsEnabled: boolean;
  providerHealth: ProviderHealth[];
  engine: { available: boolean; name: string | null; version: string | null; license: string };
  legalNotice: string;
  ledgerBaseCurrency: CurrencyCode;
  freePlayGlobal: boolean;
  /** Age/identity provider is configured server-side. False hides every KYC control. */
  kycEnabled: boolean;
  /** `didit`, `generic` or `disabled` — the operator-facing provider id. */
  kycProvider: string;
}

export interface ProviderHealth {
  id: string;
  name: string;
  configured: boolean;
  sandbox: boolean;
  enabledForRealMoney: boolean;
  reason: string;
  capabilities: string[];
}

export interface NotificationView {
  id: string;
  type: string;
  title: string;
  body: string;
  link: string | null;
  readAt: string | null;
  createdAt: string;
}

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  username: string;
  displayName: string;
  rating: number;
  gamesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  country?: string;
  countryShared?: boolean;
}

export interface JurisdictionPolicy {
  code: string;
  label: string;
  freePlayAllowed: boolean;
  realMoneyAllowed: boolean;
  ageVerificationRequired: boolean;
  identityVerificationRequired: boolean;
  permittedCompetitionTypes: OperatingMode[];
  allowedProviders: string[];
  depositLimitCents: number | null;
  withdrawalLimitCents: number | null;
  reason: string;
  updatedAt?: string;
  version?: number;
}

export interface EligibilityView {
  authenticated: boolean;
  countryOfResidence: string;
  countryShared: boolean;
  verifiedEligibilityJurisdiction: string | null;
  eligibilityVerifiedAt: string | null;
  accountCurrency: CurrencyCode;
  timezone: string;
  timezoneShared: boolean;
  policyCode: string;
  policy: JurisdictionPolicy;
  freePlay: { allowed: boolean; reason: string };
  moneyMatches: { allowed: boolean; blockers: string[]; permittedTypes: OperatingMode[]; allowedProviders: string[] };
  /** Per-step state so the UI can show a checklist instead of a wall of blockers. */
  verification: {
    emailVerified: boolean;
    ageVerified: boolean;
    /** A declared date of birth that the server checked against the threshold. Not a verified check. */
    ageAttested: boolean;
    ageAttestedAt: string | null;
    identityVerified: boolean;
    jurisdictionVerified: boolean;
    locationVerified: boolean;
    /** True when a hosted verification provider is connected and usable. */
    providerConfigured: boolean;
    /** A provider session is open and waiting for the vendor's decision. */
    pending: boolean;
  };
  platform: { mode: OperatingMode; realMoneyEnabled: boolean; competitionsEnabled: boolean };
}

/** Arena pairs continuously; Swiss pairs round by round. */
export type TournamentFormat = 'arena' | 'swiss';

/** What the player risks: nothing, their own stake per game, or a sponsor's purse. */
export type TournamentMoney = 'free' | 'staked' | 'sponsored';

export interface TournamentPrizeView {
  position: number;
  cents: number;
  /** Percentage of the pool, when the administrator allocated by percentage. */
  percent: number | null;
  userId: string | null;
  username: string | null;
  status: 'pending' | 'eligible' | 'pending_fair_play' | 'disqualified' | 'redistributed' | 'returned' | 'paid' | null;
}

export interface TournamentView {
  id: string;
  name: string;
  /** The ledger mode the games run in. */
  mode: OperatingMode;
  format: TournamentFormat;
  /** What money is involved, in the player's terms. */
  money: TournamentMoney;
  isSponsored: boolean;
  sponsorTotalCents: number;
  allowBerserk: boolean;
  stakeCents: number;
  /** Minimum available balance to register. Not a fee: nothing is deducted. */
  minEntryCents: number;
  totalRounds: number;
  roundSeconds: number;
  byePoints: number;
  status: 'registration' | 'active' | 'finished' | 'cancelled';
  timeControl: TimeControl;
  maxPlayers: number;
  currentRound: number;
  rated: boolean;
  createdBy: string;
  creatorUsername: string;
  startsAt: string | null;
  /** When an Arena ends. Swiss events end with their last round instead. */
  endsAt: string | null;
  createdAt: string;
  entrants: number;
  prizes: TournamentPrizeView[];
  /** Plain-language reason, present only on a cancelled event. */
  cancelReason: string | null;
}

/** A player on a public tournament page. No email, phone or document, ever. */
export interface TournamentParticipant {
  userId: string;
  username: string;
  displayName: string;
  rating: number;
}

/** What anyone — signed in or not — can see about one tournament. */
export interface PublicTournamentView {
  tournament: TournamentView;
  standings: TournamentStanding[];
  pairings: TournamentPairing[];
  participants: TournamentParticipant[];
}

/** Whether this player may join, and why not when they may not. */
export interface TournamentEligibility {
  eligible: boolean;
  reason: string | null;
  minEntryCents: number;
  availableCents: number;
  identityRequired: boolean;
  identityVerified: boolean;
}

/** Money Berserk: two separate acts, recorded separately. */
export interface BerserkState {
  enabled: boolean;
  reserveCents: number;
  players: Array<{ userId: string; username: string; consented: boolean; activated: boolean }>;
  /** The complete additional payout table, so nobody consents blind. */
  table: Array<{ case: string; payer: string; payee: string; cents: number }>;
}

export interface TournamentStanding {
  rank: number;
  userId: string;
  username: string;
  country: string;
  countryShared: boolean;
  rating: number;
  points: number;
  status: string;
}

export interface TournamentPairing {
  id: string;
  roundNo: number;
  boardNo: number;
  whiteId: string;
  whiteUsername: string;
  blackId: string;
  blackUsername: string;
  gameId: string | null;
  result: string | null;
  createdAt: string;
}

export const SOCKET_EVENTS = {
  gameState: 'game:state',
  gameMove: 'game:move',
  gameResign: 'game:resign',
  gameDrawOffer: 'game:draw-offer',
  gameDrawAnswer: 'game:draw-answer',
  gameClaimDraw: 'game:claim-draw',
  gameChat: 'game:chat',
  challengeCreated: 'challenge:created',
  challengeUpdated: 'challenge:updated',
  notification: 'notification:new',
  matchFound: 'matchmaking:found',
  tournamentsChanged: 'tournaments:changed',
  error: 'server:error',
} as const;

export function isStakeAllowed(stakeCents: number): boolean {
  return (ALLOWED_STAKES_CENTS as readonly number[]).includes(stakeCents);
}

/** Short human label for a time control, e.g. `5+0` or `3+2`. */
export function formatTimeControl(control: Pick<TimeControl, 'baseMs' | 'incrementMs'>): string {
  return `${Math.round(control.baseMs / 60_000)}+${Math.round(control.incrementMs / 1_000)}`;
}

/** One unfinished game in the player's "Your active games" switcher. */
export interface ActiveGameView {
  gameId: string;
  white: { id: string; username: string };
  black: { id: string; username: string };
  opponent: { id: string; username: string };
  viewerColor: 'white' | 'black';
  yourTurn: boolean;
  timeControl: TimeControl;
  label: string;
  turn: 'w' | 'b';
  clockWhiteMs: number;
  clockBlackMs: number;
  yourClockMs: number;
  plies: number;
  startedAt: string;
  turnStartedAt: string | null;
  clockPaused: boolean;
  abortable: boolean;
}

/** Parse a provider decimal string into integer cents without floating point. */
export function decimalToCents(value: string | number): number {
  const text = String(value).trim();
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) throw new Error(`Invalid decimal currency amount: ${text}`);
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

export function centsToDecimal(cents: number): string {
  if (!Number.isSafeInteger(cents)) throw new Error('Invalid cent amount');
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** Captured pieces derived from the material currently on the board. */
export function capturedPieces(fen: string): { white: string[]; black: string[] } {
  const initial: Record<string, number> = { q: 1, r: 2, b: 2, n: 2, p: 8 };
  const current: Record<string, number> = {};
  for (const ch of fen.split(' ')[0]) if (/[a-zA-Z]/.test(ch)) current[ch] = (current[ch] ?? 0) + 1;
  const captured = (upper: boolean): string[] => {
    const out: string[] = [];
    for (const piece of ['q', 'r', 'b', 'n', 'p']) {
      const key = upper ? piece.toUpperCase() : piece;
      const missing = Math.max(0, initial[piece] - (current[key] ?? 0));
      for (let i = 0; i < missing; i++) out.push(`${upper ? 'w' : 'b'}${piece.toUpperCase()}`);
    }
    return out;
  };
  return { white: captured(true), black: captured(false) };
}
