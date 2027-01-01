import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHarness} from '../helpers.js';
const blitz={category:'blitz',baseMs:180_000,incrementMs:2_000};

test('duplicate quick-match posts reuse one ticket and direct inbox is target-only with decline',async t=>{
 const h=await createHarness();t.after(()=>h.close());
 const a=h.client(),b=h.client(),c=h.client();
 const au=await a.register('QuickAlice','qa@example.com');await b.register('QuickBob','qb@example.com');await c.register('QuickCarol','qc@example.com');
 const payload={timeControl:blitz,stakeCents:0,ratingRange:300};
 const one=await a.post('/api/matchmaking',payload),two=await a.post('/api/matchmaking',payload);
 assert.equal(one.status,202);assert.equal(two.status,202);assert.equal(one.body.ticketId,two.body.ticketId);
 assert.equal(Number((await h.ctx.db.query('SELECT count(*)::int n FROM matchmaking_tickets WHERE user_id=$1 AND status=\'queued\'',[au.user.id])).rows[0].n),1);
 const challenge=await a.post('/api/challenges',{kind:'direct',opponentUsername:'QuickBob',timeControl:blitz,stakeCents:0,rated:true});
 assert.equal(challenge.status,201,JSON.stringify(challenge.body));
 assert.equal((await c.get('/api/challenges/incoming')).body.items.length,0);
 assert.equal((await c.get(`/api/challenges/${challenge.body.challenge.id}`)).status,404);
 assert.equal((await b.get('/api/challenges/incoming')).body.items.length,1);
 assert.equal((await c.post(`/api/challenges/${challenge.body.challenge.id}/accept`,{})).status,403);
 const declined=await b.post(`/api/challenges/${challenge.body.challenge.id}/decline`,{});assert.equal(declined.status,200);
 assert.equal((await a.get('/api/challenges/incoming')).body.items.length,0);
 const staked=await a.post('/api/challenges',{kind:'direct',opponentUsername:'QuickBob',timeControl:blitz,stakeCents:100,rated:true});assert.equal(staked.status,400);
});

test('stale-heartbeat queue entries are excluded from pairing candidates',async t=>{
 const h=await createHarness();t.after(()=>h.close());const a=h.client(),b=h.client();
 const au=await a.register('StaleQueue','stale@example.com');await b.register('FreshQueue','fresh@example.com');
 const first=await a.post('/api/matchmaking',{timeControl:blitz,stakeCents:0,ratingRange:300});assert.equal(first.status,202);
 await h.ctx.db.query(`UPDATE matchmaking_tickets SET last_heartbeat_at=now()-interval '2 minutes' WHERE user_id=$1`,[au.user.id]);
 const second=await b.post('/api/matchmaking',{timeControl:blitz,stakeCents:0,ratingRange:300});assert.equal(second.status,202);
 assert.notEqual(second.body.status,'matched');
});

test('authenticated user search exposes only public fields and privacy can hide presence',async t=>{
 const h=await createHarness();t.after(()=>h.close());const a=h.client(),b=h.client(),guest=h.client();
 await a.register('FinderOne','finder@example.com');await b.register('SearchTarget','target@example.com');
 const unauthorized=await guest.get('/api/users/search?q=se');assert.equal(unauthorized.status,401);
 const result=await a.get('/api/users/search?q=search&limit=10');assert.equal(result.status,200);
 assert.deepEqual(Object.keys(result.body.items[0]).sort(),['displayName','presence','rating','username']);
 assert.equal((await a.get('/api/users/search?q=%25x')).body.items.length,0);
 assert.equal((await b.patch('/api/me/player-privacy',{hideOnlineStatus:true})).status,200);
 const hidden=await a.get('/api/users/search?q=search');assert.equal(hidden.body.items[0].presence,'hidden');
});
