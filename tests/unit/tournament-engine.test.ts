import test from 'node:test';
import assert from 'node:assert/strict';
import { pairEntrants } from '../../server/tournament/service.js';
import { arenaPoints } from '../../server/tournament/scoring.js';
import { tournamentCreateSchema } from '../../shared/validation.js';

const seed=(userId:string,points:number,byeCount=0,colorHistory:Array<'w'|'b'>=[])=>({userId,rating:1500,points,byeCount,colorHistory});

test('pairing avoids a rematch when another opponent is available and gives a no-repeat bye',()=>{
  const pairs=pairEntrants([seed('a',4),seed('b',4),seed('c',4)],new Map([['a',new Set(['b'])],['b',new Set(['a'])]]),2);
  assert.equal(pairs.pairs.length,1);
  assert.notDeepEqual(new Set([pairs.pairs[0]?.whiteId,pairs.pairs[0]?.blackId]),new Set(['a','b']));
  assert.ok(pairs.bye);
});

test('pairing avoids giving a second bye if a player without a bye is available',()=>{
  const result=pairEntrants([seed('repeat',2,1),seed('new-a',1),seed('new-b',1)],new Map(),3);
  assert.notEqual(result.bye,'repeat');
});

test('arena scoring rewards a second consecutive win and resets streak on draw/loss',()=>{
  assert.deepEqual(arenaPoints('win',0),{points:2,nextStreak:1});
  assert.deepEqual(arenaPoints('win',1),{points:4,nextStreak:2});
  assert.deepEqual(arenaPoints('draw',2),{points:1,nextStreak:0});
  assert.deepEqual(arenaPoints('loss',2),{points:0,nextStreak:0});
});

test('sponsored split requires exact sponsor amount and winner count',()=>{
  const base={name:'Prize event',timeControl:{category:'blitz',baseMs:300000,incrementMs:0},isSponsored:true,sponsorTotalCents:3000,format:'swiss' as const,mode:'free' as const};
  assert.equal(tournamentCreateSchema.safeParse({...base,payoutStyle:'split',winnerCount:2,prizesJson:[{place:1,amountCents:1800},{place:2,amountCents:1200}]}).success,true);
  assert.equal(tournamentCreateSchema.safeParse({...base,payoutStyle:'split',winnerCount:2,prizesJson:[{place:1,amountCents:1800},{place:2,amountCents:1199}]}).success,false);
  assert.equal(tournamentCreateSchema.safeParse({...base,payoutStyle:'winner_takes_all',winnerCount:1,prizesJson:[{place:1,amountCents:3000}]}).success,true);
});
