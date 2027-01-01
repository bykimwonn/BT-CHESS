import type { Database, Queryable, Row } from '../db/client.js';
import type { AppLogger } from '../services/logger.js';
import { audit, notify } from '../services/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../services/errors.js';
import { uuid } from '../services/ids.js';
import { normalizeTimeControl, tournamentCreateSchema } from '../../shared/validation.js';
import type {
  TimeControl, TournamentFormat, TournamentMode, TournamentPairing, TournamentStanding, TournamentView,
} from '../../shared/contracts.js';
import { env } from '../config/env.js';
import type { GameService } from '../games/service.js';
import type { EligibilityService } from '../eligibility/service.js';

export interface PairingSeed {
  userId: string;
  rating: number;
  points: number;
  byeCount?: number;
  colorHistory?: Array<'w'|'b'>;
}

export interface PairResult {
  roundNo: number;
  boardNo: number;
  whiteId: string;
  blackId: string;
}

function colorCost(white: PairingSeed, black: PairingSeed): number {
  const historyCost = (seed: PairingSeed, assigned: 'w'|'b') => {
    const history = seed.colorHistory ?? [];
    const whites = history.filter((color) => color==='w').length;
    const blacks = history.length-whites;
    const imbalance = Math.abs((whites + (assigned==='w'?1:0))-(blacks + (assigned==='b'?1:0)));
    const lastTwo = history.slice(-2);
    return imbalance * 10 + (lastTwo.length===2 && lastTwo.every((color)=>color===assigned) ? 1000 : 0);
  };
  return colorCostOne(white,'w') + colorCostOne(black,'b');
  function colorCostOne(seed: PairingSeed, assigned:'w'|'b') { return historyCost(seed,assigned); }
}

/** Deterministic score-group Swiss pairing without fabricated participants. */
export function pairEntrants(seeds: PairingSeed[], previousOpponents: Map<string, Set<string>>, roundNo: number): { pairs: PairResult[]; bye: string | null } {
  const pool = [...seeds].sort((a, b) =>
    b.points - a.points || b.rating - a.rating || a.userId.localeCompare(b.userId));
  const pairs: PairResult[] = [];
  let boardNo = 1;
  let bye: string | null = null;
  if (pool.length % 2 === 1) {
    const repeatCost=(byeIndex:number)=>{
      const waiting=pool.filter((_,index)=>index!==byeIndex);
      let repeats=0;
      while(waiting.length>1){
        const first=waiting.shift()!;
        const match=waiting.findIndex((opponent)=>!previousOpponents.get(first.userId)?.has(opponent.userId));
        if(match<0){repeats++;waiting.shift();}else waiting.splice(match,1);
      }
      return repeats;
    };
    const candidate = pool.reduce((best,seed,index)=>{
      const prior=pool[best]!;
      const rank=(item:PairingSeed,at:number)=>[item.byeCount??0,repeatCost(at),item.points,item.rating,item.userId];
      const left=rank(seed,index),right=rank(prior,best);
      for(let i=0;i<left.length;i++){
        if(left[i]===right[i])continue;
        if(typeof left[i]==='number'&&typeof right[i]==='number')return left[i]<right[i]?index:best;
        return String(left[i]).localeCompare(String(right[i]))>0?index:best;
      }
      return best;
    },0);
    bye = pool.splice(candidate,1)[0]!.userId;
  }
  while (pool.length >= 2) {
    const first = pool.shift()!;
    let index = pool.findIndex((candidate) => !previousOpponents.get(first.userId)?.has(candidate.userId));
    if (index < 0) index = 0;
    const second = pool.splice(index, 1)[0];
    const whiteFirst = colorCost(first,second) < colorCost(second,first)
      || (colorCost(first,second) === colorCost(second,first) && (roundNo + boardNo) % 2 === 0);
    pairs.push({
      roundNo, boardNo,
      whiteId: whiteFirst ? first.userId : second.userId,
      blackId: whiteFirst ? second.userId : first.userId,
    });
    boardNo++;
  }
  return { pairs, bye };
}

function tournamentFromRow(row: Row): TournamentView {
  return {
    id: String(row.id),
    name: String(row.name),
    mode: String(row.mode) as TournamentMode,
    format: String(row.format ?? 'swiss') as TournamentFormat,
    isSponsored: Boolean(row.is_sponsored),
    sponsorTotalCents: Number(row.sponsor_total_cents ?? 0),
    stakeCents: Number(row.stake_cents ?? 0),
    minEntryCents: Number(row.min_entry_cents ?? 200),
    allowBerserk: Boolean(row.allow_berserk),
    totalRounds: Number(row.total_rounds ?? 5),
    minUniqueOpponents: Number(row.min_unique_opponents ?? 3),
    status: String(row.status) as TournamentView['status'],
    timeControl: row.time_control as TimeControl,
    maxPlayers: Number(row.max_players),
    currentRound: Number(row.current_round),
    rated: Boolean(row.rated),
    createdBy: String(row.created_by),
    creatorUsername: String(row.creator_username ?? 'Unknown'),
    startsAt: row.starts_at ? new Date(String(row.starts_at)).toISOString() : null,
    createdAt: new Date(String(row.created_at)).toISOString(),
    entrants: Number(row.entrants ?? 0),
  };
}

export class TournamentService {
  constructor(
    private readonly db: Database,
    private readonly games: GameService,
    private readonly eligibility: EligibilityService,
    private readonly log: AppLogger,
  ) {}

  async list(): Promise<TournamentView[]> {
    const result = await this.db.query<Row>(`
      SELECT t.*, cu.username AS creator_username,
             (SELECT COUNT(*)::int FROM tournament_entries te
              WHERE te.tournament_id = t.id AND te.status = 'active') AS entrants
      FROM tournaments t JOIN users cu ON cu.id = t.created_by
      ORDER BY t.created_at DESC LIMIT 100`);
    return result.rows.map(tournamentFromRow);
  }

  async create(userId: string, input: unknown): Promise<TournamentView> {
    const data = tournamentCreateSchema.parse(input);
    await this.eligibility.assertFreePlayAllowed(userId);
    if (data.mode === 'staked' && !env.tournamentStakedEnabled) throw forbidden('Money tournaments are not available yet.');
    if (data.isSponsored && !env.tournamentSponsoredEnabled) throw forbidden('Sponsored prize tournaments are not available yet.');
    if (data.isSponsored) throw forbidden('A sponsor pool must be confirmed and locked before registration can open.');
    if (data.mode === 'staked' || data.isSponsored) {
      const role = await this.db.query<Row>('SELECT role FROM users WHERE id=$1',[userId]);
      if (role.rows[0]?.role !== 'admin') throw forbidden('Only an administrator can create a money tournament.');
    }
    const timeControl = normalizeTimeControl(data.timeControl);
    const id = uuid();
    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO tournaments
          (id,name,mode,status,time_control,max_players,rated,created_by,starts_at,format,is_sponsored,sponsor_total_cents,
           stake_cents,min_entry_cents,allow_berserk,total_rounds,min_unique_opponents,prizes_json,require_id)
         VALUES ($1,$2,$3,'registration',$4::jsonb,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18)`,
        [id, data.name, data.mode, JSON.stringify(timeControl), data.maxPlayers, data.rated, userId,
          data.startsAt ?? null, data.format, data.isSponsored, data.sponsorTotalCents, data.stakeCents,
          data.minEntryCents, data.allowBerserk, data.totalRounds, data.minUniqueOpponents,
          JSON.stringify(data.prizesJson), data.requireId],
      );
      await audit(tx, 'tournament.created', 'tournament', id, {
        name: data.name, timeControl, maxPlayers: data.maxPlayers, rated: data.rated,
      }, { type: 'user', id: userId });
    });
    const result = await this.db.query<Row>(`
      SELECT t.*, cu.username AS creator_username, 0 AS entrants
      FROM tournaments t JOIN users cu ON cu.id = t.created_by WHERE t.id = $1`, [id]);
    return tournamentFromRow(result.rows[0]);
  }

  private async lockTournament(tx: Queryable, id: string): Promise<Row> {
    const result = await tx.query<Row>('SELECT * FROM tournaments WHERE id = $1 FOR UPDATE', [id]);
    if (!result.rows.length) throw notFound('Tournament not found');
    return result.rows[0];
  }

  private async assertDirector(tx: Queryable, tournament: Row, userId: string): Promise<void> {
    const result = await tx.query<Row>('SELECT role FROM users WHERE id = $1', [userId]);
    if (String(tournament.created_by) !== userId && result.rows[0]?.role !== 'admin') {
      throw forbidden('Only the tournament director or an administrator can start or pair a round.');
    }
  }

  async join(userId: string, tournamentId: string): Promise<{ ok: true }> {
    await this.eligibility.assertFreePlayAllowed(userId);
    await this.db.transaction(async (tx) => {
      const tournament = await this.lockTournament(tx, tournamentId);
      if (String(tournament.status) !== 'registration') throw conflict('Registration is closed for this tournament.');
      if (String(tournament.mode)==='staked') {
        if (!env.tournamentStakedEnabled) throw forbidden('Money tournaments are not available yet.');
        const wallet = await tx.query<Row>(`SELECT available_cents FROM wallet_accounts WHERE owner_type='user' AND owner_id=$1 AND currency='USD' AND purpose='available' FOR UPDATE`,[userId]);
        const available = Number(wallet.rows[0]?.available_cents ?? 0);
        const minimum = Math.max(Number(tournament.min_entry_cents ?? 200),Number(tournament.stake_cents ?? 0));
        if (available < minimum) throw conflict(`You need at least $${(minimum/100).toFixed(2)} available to join. This is an eligibility check, not a registration fee.`);
        if (Boolean(tournament.require_id)) {
          const identity = await tx.query<Row>(`SELECT id_verification_status FROM users WHERE id=$1`,[userId]);
          if (identity.rows[0]?.id_verification_status !== 'verified') throw forbidden('Complete your one-time ID check before joining this money tournament. Free games never need an ID.');
        }
      }
      const count = await tx.query<Row>(
        `SELECT COUNT(*)::int AS n FROM tournament_entries WHERE tournament_id = $1 AND status = 'active'`,
        [tournamentId],
      );
      if (Number(count.rows[0]?.n ?? 0) >= Number(tournament.max_players)) throw conflict('Tournament is full.');
      const inserted = await tx.query(
        `INSERT INTO tournament_entries (id, tournament_id, user_id)
         VALUES ($1,$2,$3) ON CONFLICT (tournament_id, user_id) DO NOTHING RETURNING id`,
        [uuid(), tournamentId, userId],
      );
      if (!inserted.rows.length) throw conflict('You already joined this tournament.');
      await audit(tx, 'tournament.joined', 'tournament', tournamentId, { userId }, { type: 'user', id: userId });
    });
    return { ok: true };
  }

  async start(userId: string, tournamentId: string): Promise<{ round: number; pairings: TournamentPairing[] }> {
    return this.db.transaction(async (tx) => {
      const tournament = await this.lockTournament(tx, tournamentId);
      await this.assertDirector(tx, tournament, userId);
      if (String(tournament.status) !== 'registration') throw conflict('Tournament has already started or finished.');
      const entries = await tx.query<Row>(
        `SELECT user_id FROM tournament_entries
         WHERE tournament_id = $1 AND status = 'active'`, [tournamentId],
      );
      if (entries.rows.length < 2) throw conflict('At least two real entrants are required to start a tournament.');
      await tx.query(`UPDATE tournaments SET status = 'active', current_round = 1, updated_at = now() WHERE id = $1`, [tournamentId]);
      await this.pairRoundInTx(tx, { ...tournament, current_round: 0, status: 'active' }, 1, userId);
      return { round: 1, pairings: await this.pairingsFromTx(tx, tournamentId, 1) };
    });
  }

  /** Arena continuously pairs idle entrants after completed games; the row lock makes retries safe. */
  async pairArenaWaiting(tournamentId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const tournament = await this.lockTournament(tx,tournamentId);
      if(tournament.status!=='active' || tournament.format!=='arena') return;
      const idle = await tx.query<Row>(`SELECT te.user_id,te.points,te.bye_count,p.rating,te.streak
        FROM tournament_entries te JOIN profiles p ON p.user_id=te.user_id
        WHERE te.tournament_id=$1 AND te.status='active'
          AND NOT EXISTS (SELECT 1 FROM tournament_pairings tp JOIN games g ON g.id=tp.game_id
            WHERE tp.tournament_id=$1 AND g.status='active' AND (tp.white_id=te.user_id OR tp.black_id=te.user_id))
        ORDER BY te.points DESC,p.rating DESC,te.joined_at`,[tournamentId]);
      if(idle.rows.length<2) return;
      const previousRows=await tx.query<Row>(`SELECT white_id,black_id FROM tournament_pairings WHERE tournament_id=$1`,[tournamentId]);
      const seen=new Map<string,Set<string>>();
      for(const row of previousRows.rows){const a=String(row.white_id),b=String(row.black_id);if(!seen.has(a))seen.set(a,new Set());if(!seen.has(b))seen.set(b,new Set());seen.get(a)!.add(b);seen.get(b)!.add(a);}
      const seeds:PairingSeed[]=idle.rows.map((row)=>({userId:String(row.user_id),points:Number(row.points),rating:Number(row.rating),byeCount:Number(row.bye_count??0)}));
      const {pairs}=pairEntrants(seeds,seen,Number(tournament.current_round)+1);
      if(!pairs.length)return;
      const roundNo=Number(tournament.current_round)+1;
      await tx.query('UPDATE tournaments SET current_round=$2,updated_at=now() WHERE id=$1',[tournamentId,roundNo]);
      const tc=tournament.time_control as TimeControl;
      for(const pair of pairs){
        const game=await this.games.createGame({whiteId:pair.whiteId,blackId:pair.blackId,mode:'free',timeControl:tc,tournamentId},tx);
        await tx.query(`INSERT INTO tournament_pairings(id,tournament_id,round_no,board_no,white_id,black_id,game_id)
          VALUES($1,$2,$3,$4,$5,$6,$7)`,[uuid(),tournamentId,roundNo,pair.boardNo,pair.whiteId,pair.blackId,game.gameId]);
      }
    });
  }

  async pairNextRound(userId: string, tournamentId: string): Promise<{ round: number; pairings: TournamentPairing[] }> {
    return this.db.transaction(async (tx) => {
      const tournament = await this.lockTournament(tx, tournamentId);
      await this.assertDirector(tx, tournament, userId);
      if (String(tournament.status) !== 'active') throw conflict('Tournament is not active.');
      const unfinished = await tx.query<Row>(`
        SELECT tp.id FROM tournament_pairings tp
        LEFT JOIN games g ON g.id = tp.game_id
        WHERE tp.tournament_id = $1 AND (g.id IS NULL OR g.status NOT IN ('finished','void'))
        LIMIT 1`, [tournamentId]);
      if (unfinished.rows.length) throw conflict('All current-round games must finish before pairing the next round.');
      const nextRound = Number(tournament.current_round) + 1;
      if (nextRound > Number(tournament.total_rounds ?? 5)) {
        await tx.query(`UPDATE tournaments SET status='finished',ended_at=COALESCE(ended_at,now()),updated_at=now() WHERE id=$1`,[tournamentId]);
        return { round:Number(tournament.current_round), pairings:[] };
      }
      await tx.query('UPDATE tournaments SET current_round = $2, updated_at = now() WHERE id = $1', [tournamentId, nextRound]);
      await this.pairRoundInTx(tx, tournament, nextRound, userId);
      return { round: nextRound, pairings: await this.pairingsFromTx(tx, tournamentId, nextRound) };
    });
  }

  private async pairRoundInTx(tx: Queryable, tournament: Row, roundNo: number, actorId: string): Promise<void> {
    const entries = await tx.query<Row>(`
      SELECT te.user_id, te.points, te.bye_count, p.rating
      FROM tournament_entries te JOIN profiles p ON p.user_id = te.user_id
      WHERE te.tournament_id = $1 AND te.status = 'active'
      ORDER BY te.points DESC, p.rating DESC, te.joined_at ASC`, [tournament.id]);
    const previousResult = await tx.query<Row>(`
      SELECT white_id, black_id FROM tournament_pairings
      WHERE tournament_id = $1 AND round_no < $2`, [tournament.id, roundNo]);
    const previous = new Map<string, Set<string>>();
    const colors = new Map<string, Array<'w'|'b'>>();
    for (const row of previousResult.rows) {
      const white = String(row.white_id), black = String(row.black_id);
      if (!previous.has(white)) previous.set(white, new Set());
      if (!previous.has(black)) previous.set(black, new Set());
      previous.get(white)!.add(black);
      previous.get(black)!.add(white);
      colors.set(white,[...(colors.get(white) ?? []),'w']);
      colors.set(black,[...(colors.get(black) ?? []),'b']);
    }
    const seeds: PairingSeed[] = entries.rows.map((row) => ({
      userId: String(row.user_id), points: Number(row.points), rating: Number(row.rating), byeCount: Number(row.bye_count ?? 0), colorHistory: colors.get(String(row.user_id)) ?? [],
    }));
    const { pairs, bye } = pairEntrants(seeds, previous, roundNo);
    const timeControl = tournament.time_control as TimeControl;
    for (const pair of pairs) {
      const created = await this.games.createGame({
        whiteId: pair.whiteId, blackId: pair.blackId, mode: 'free', timeControl,
        tournamentId: String(tournament.id),
      }, tx);
      await tx.query(
        `INSERT INTO tournament_pairings
          (id, tournament_id, round_no, board_no, white_id, black_id, game_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [uuid(), tournament.id, roundNo, pair.boardNo, pair.whiteId, pair.blackId, created.gameId],
      );
      const link = `/game/${created.gameId}`;
      await notify(tx, pair.whiteId, { type: 'tournament_pairing', title: 'Tournament pairing', body: `Round ${roundNo}, board ${pair.boardNo}: you play White.`, link });
      await notify(tx, pair.blackId, { type: 'tournament_pairing', title: 'Tournament pairing', body: `Round ${roundNo}, board ${pair.boardNo}: you play Black.`, link });
    }
    if (bye) {
      await tx.query(
        `UPDATE tournament_entries SET points = points + 2, bye_count = bye_count + 1 WHERE tournament_id = $1 AND user_id = $2`,
        [tournament.id, bye],
      );
      await notify(tx, bye, { type: 'tournament_bye', title: 'Tournament bye', body: `Round ${roundNo}: you received a bye (2 points).`, link: `/tournaments/${tournament.id}` });
    }
    await audit(tx, 'tournament.paired', 'tournament', String(tournament.id), {
      roundNo, pairs: pairs.length, bye, entrants: seeds.length,
    }, { type: 'user', id: actorId });
    this.log.info({ tournamentId: tournament.id, roundNo, pairs: pairs.length, bye }, 'tournament round paired');
  }

  private async pairingsFromTx(tx: Queryable, tournamentId: string, roundNo?: number): Promise<TournamentPairing[]> {
    const params: unknown[] = [tournamentId];
    let clause = '';
    if (roundNo !== undefined) { params.push(roundNo); clause = 'AND tp.round_no = $2'; }
    const result = await tx.query<Row>(`
      SELECT tp.*, wu.username AS white_username, bu.username AS black_username
      FROM tournament_pairings tp
      JOIN users wu ON wu.id = tp.white_id JOIN users bu ON bu.id = tp.black_id
      WHERE tp.tournament_id = $1 ${clause}
      ORDER BY tp.round_no DESC, tp.board_no ASC`, params);
    return result.rows.map((row) => ({
      id: String(row.id), roundNo: Number(row.round_no), boardNo: Number(row.board_no),
      whiteId: String(row.white_id), whiteUsername: String(row.white_username),
      blackId: String(row.black_id), blackUsername: String(row.black_username),
      gameId: row.game_id ? String(row.game_id) : null,
      result: row.result ? String(row.result) : null,
      createdAt: new Date(String(row.created_at)).toISOString(),
    }));
  }

  async standings(tournamentId: string): Promise<TournamentStanding[]> {
    const result = await this.db.query<Row>(`
      WITH opponent_scores AS (
        SELECT pairings.user_id, COALESCE(SUM(opponent.points),0)::int AS buchholz
        FROM (
          SELECT white_id AS user_id,black_id AS opponent_id FROM tournament_pairings WHERE tournament_id=$1
          UNION ALL SELECT black_id,white_id FROM tournament_pairings WHERE tournament_id=$1
        ) pairings LEFT JOIN tournament_entries opponent ON opponent.tournament_id=$1 AND opponent.user_id=pairings.opponent_id
        GROUP BY pairings.user_id
      ), ranked AS (
        SELECT te.user_id,u.username,u.country,u.country_shared,p.rating,te.points,te.status,te.losses,
               COALESCE(os.buchholz,0) AS buchholz,
               row_number() OVER (ORDER BY te.points DESC,COALESCE(os.buchholz,0) DESC,te.losses ASC,p.rating DESC,te.joined_at ASC) AS rank
        FROM tournament_entries te JOIN users u ON u.id=te.user_id JOIN profiles p ON p.user_id=te.user_id
        LEFT JOIN opponent_scores os ON os.user_id=te.user_id
        WHERE te.tournament_id=$1 AND te.status IN ('active','paused_low_balance')
      ) SELECT * FROM ranked ORDER BY rank`, [tournamentId]);
    return result.rows.map((row) => ({
      rank: Number(row.rank), userId: String(row.user_id), username: String(row.username),
      country: String(row.country), countryShared: Boolean(row.country_shared),
      rating: Number(row.rating), points: Number(row.points), status: String(row.status),
    }));
  }

  async get(tournamentId: string): Promise<{ tournament: TournamentView; standings: TournamentStanding[]; pairings: TournamentPairing[] }> {
    const result = await this.db.query<Row>(`
      SELECT t.*, cu.username AS creator_username,
             (SELECT COUNT(*)::int FROM tournament_entries te
              WHERE te.tournament_id = t.id AND te.status = 'active') AS entrants
      FROM tournaments t JOIN users cu ON cu.id = t.created_by WHERE t.id = $1`, [tournamentId]);
    if (!result.rows.length) throw notFound('Tournament not found');
    return {
      tournament: tournamentFromRow(result.rows[0]),
      standings: await this.standings(tournamentId),
      pairings: await this.pairingsFromTx(this.db, tournamentId),
    };
  }
}
