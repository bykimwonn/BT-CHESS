import type { Database } from '../db/client.js';
import type { SchemaStatus } from '../db/migrate.js';
import { evaluateCompliance, type ComplianceState } from '../config/compliance.js';
import { ConfigService } from './config-service.js';
import { createLogger, type AppLogger } from './logger.js';
import { Mailer } from './mailer.js';
import { configureAdminAlerts } from './admin-alerts.js';
import { EligibilityService } from '../eligibility/service.js';
import { KycService } from '../kyc/service.js';
import { SupportService } from '../support/service.js';
import { AuthService } from '../auth/service.js';
import { LedgerService } from '../finance/ledger.js';
import { SettlementService } from '../finance/settlement.js';
import { GameService } from '../games/service.js';
import { CompetitionService } from '../competition/service.js';
import { PlayerDirectoryService } from '../users/directory.js';
import { createAdapters } from '../payments/registry.js';
import { PaymentService } from '../payments/service.js';
import { ManualMobileMoneyService } from '../payments/manual.js';
import { CashVoucherService } from '../cash/service.js';
import { EngineService } from '../engine/service.js';
import { AnalysisService } from '../engine/analysis.js';
import { FairPlayService } from '../fairplay/service.js';
import { FairPlayAutomation } from '../fairplay/automation.js';
import { AdminService } from '../admin/service.js';
import { TournamentService } from '../tournament/service.js';
import { TournamentMoneyService } from '../tournament/money.js';
import { NationalIdService } from '../kyc/nationalId.js';
import { FraudService } from '../fraud/service.js';
import { BotService } from '../bots/service.js';
import { ExhibitionService } from '../bots/exhibitions.js';
import { ArchiveService } from '../bots/archive.js';
import type { RealtimeService } from '../games/realtime.js';

export interface AppContext {
  db: Database;
  log: AppLogger;
  compliance: ComplianceState;
  config: ConfigService;
  mailer: Mailer;
  eligibility: EligibilityService;
  kyc: KycService;
  support: SupportService;
  auth: AuthService;
  ledger: LedgerService;
  settlement: SettlementService;
  games: GameService;
  competition: CompetitionService;
  /** Player search, presence, blocks and the privacy choices behind them. */
  directory: PlayerDirectoryService;
  tournaments: TournamentService;
  tournamentMoney: TournamentMoneyService;
  nationalId: NationalIdService;
  fraud: FraudService;
  payments: PaymentService;
  manualMoney: ManualMobileMoneyService;
  cash: CashVoucherService;
  engine: EngineService;
  analysis: AnalysisService;
  fairPlay: FairPlayService;
  fairPlayAutomation: FairPlayAutomation;
  admin: AdminService;
  /** The bot ladder. Browser-played games; no engine runs on this side. */
  bots: BotService;
  /** Bot exhibitions, served from a pre-generated pool on a shared schedule. */
  exhibitions: ExhibitionService;
  /** Anonymous opening book learned from finished human games. */
  archive: ArchiveService;
  realtime: RealtimeService | null;
  /** Whether the database schema matches this build. Reported on /api/health. */
  schema?: SchemaStatus;
}

export function createContext(db: Database, log: AppLogger = createLogger()): AppContext {
  const compliance = evaluateCompliance();
  const config = new ConfigService(db);
  const mailer = new Mailer(log);
  // Operator alerts go to the same transport, but their failures are only ever
  // log lines: see server/services/admin-alerts.ts. The database gives them a
  // durable queue, so an alert survives a serverless process being frozen
  // between the request and the SMTP conversation.
  configureAdminAlerts({ mailer, log, db });
  const eligibility = new EligibilityService(db, compliance, log);
  const kyc = new KycService(db, eligibility, log);
  const support = new SupportService(db, log);
  const ledger = new LedgerService(db);
  const settlement = new SettlementService(db, ledger, log);
  const games = new GameService(db, settlement, log);
  const auth = new AuthService(db, ledger, mailer, log, eligibility);
  const directory = new PlayerDirectoryService(db);
  const competition = new CompetitionService(db, ledger, games, auth, config, eligibility, compliance, log, directory);
  const tournamentMoney = new TournamentMoneyService(db, ledger, log);
  const tournaments = new TournamentService(db, games, eligibility, log, ledger, config, compliance, tournamentMoney, settlement);
  const nationalId = new NationalIdService(db, log);
  const fraud = new FraudService(db, tournamentMoney, log);
  const engine = new EngineService(log);
  const analysis = new AnalysisService(db, games, engine, log);
  const fairPlayAutomation = new FairPlayAutomation(db, games, analysis, log);
  const fairPlay = new FairPlayService(db, games, analysis, log, fairPlayAutomation);
  const adapters = createAdapters();
  const payments = new PaymentService(db, ledger, auth, eligibility, compliance, adapters, log);
  // Payouts ask fair play whether the player has an open review on a staked win.
  const manualMoney = new ManualMobileMoneyService(db, ledger, compliance, eligibility, auth, fairPlay);
  const cash = new CashVoucherService(db, ledger, compliance, log);
  const admin = new AdminService(db, compliance, config, auth, games, ledger, settlement, payments, engine, analysis, mailer, log, fairPlayAutomation);
  const bots = new BotService(db, log);
  const exhibitions = new ExhibitionService(db, log);
  const archive = new ArchiveService(db, log);
  return {
    db, log, compliance, config, mailer, eligibility, kyc, support, auth, ledger, settlement, games,
    competition, directory, tournaments, tournamentMoney, nationalId, fraud, payments, manualMoney, cash, engine, analysis, fairPlay, fairPlayAutomation, admin,
    bots, exhibitions, archive, realtime: null,
  };
}
