import test from 'node:test';
import assert from 'node:assert/strict';
import { berserkTransfer } from '../../server/tournament/berserk.js';

test('single Money Berserk settlement follows win, draw and loss table',()=>{
  assert.deepEqual(berserkTransfer(true,false,'white'),{from:'black',to:'white',cents:30});
  assert.deepEqual(berserkTransfer(true,false,'draw'),{from:'black',to:'white',cents:5});
  assert.deepEqual(berserkTransfer(true,false,'black'),{from:'white',to:'black',cents:10});
});

test('double Money Berserk charges winner 30 cents and draws transfer nothing',()=>{
  assert.deepEqual(berserkTransfer(true,true,'black'),{from:'white',to:'black',cents:30});
  assert.equal(berserkTransfer(true,true,'draw'),null);
});

test('declining or not activating creates no additional transfer',()=>{
  assert.equal(berserkTransfer(false,false,'white'),null);
  assert.equal(berserkTransfer(false,false,'draw'),null);
});
