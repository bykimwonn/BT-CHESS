import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.OPERATING_MODE='test';
process.env.TEST_OPERATING_MODE='test';
process.env.MOBILE_MONEY_MANUAL_ENABLED='true';
const {createHarness,createAdmin}=await import('../helpers.js');

test('manual mobile-money deposits are deduplicated, admin-reviewed and ledger credited once in test mode',async t=>{
 const harness=await createHarness();t.after(()=>harness.close());
 const player=harness.client();const reg=await player.register('MobilePlayer','mobile-player@example.com');
 await player.post('/api/auth/verify-email',{token:reg.devVerificationToken});
 const details={legalName:'Test Player',mobileMoneyNumber:'+263771234567',provider:'ecocash'};
 const profile=await player.patch('/api/me/mobile-money',details);assert.equal(profile.status,200,JSON.stringify(profile.body));
 const requestBody={...details,amountCents:2500,approvalCode:'ecocash-ref-1001'};
 const created=await player.post('/api/wallet/deposits/manual',requestBody);
 assert.equal(created.status,201,JSON.stringify(created.body));assert.equal(created.body.status,'pending');assert.equal(created.body.test_mode,true);
 const duplicate=await player.post('/api/wallet/deposits/manual',{...requestBody,approvalCode:'ECOCASH-REF-1001'});
 assert.equal(duplicate.status,409,JSON.stringify(duplicate.body));
 const stored=await harness.ctx.db.query('SELECT legal_name,mobile_money_number,mobile_money_provider FROM users WHERE id=$1',[reg.user.id]);
 assert.equal(stored.rows[0].legal_name,'Test Player');assert.equal(stored.rows[0].mobile_money_number,'+263771234567');
 const admin=await createAdmin(harness.ctx,'MobileAdmin','mobile-admin@example.com');
 const adminClient=harness.client();await adminClient.login(admin.email,admin.password);
 const ownApproval=await player.post(`/api/admin/deposits/${created.body.id}/approve`,{confirm:true,reason:'player self approval'});
 assert.equal(ownApproval.status,403);
 const settings=await adminClient.get('/api/admin/mobile-money/settings');assert.equal(settings.status,200);
 const updated=await adminClient.put('/api/admin/mobile-money/settings',{operatorName:'Updated Operator',operatorNumber:'+263776544035',supportPhone:'+263783291237',supportEmail:'support@example.com',depositNotice:'Verified during active hours',withdrawalNotice:'Processed daily at midday'});
 assert.equal(updated.status,200,JSON.stringify(updated.body));assert.equal(updated.body.operatorName,'Updated Operator');
 const queue=await adminClient.get('/api/admin/mobile-money/queue?search=MobilePlayer');
 assert.equal(queue.status,200,JSON.stringify(queue.body));assert.equal(queue.body.deposits.length,1);
 const approved=await adminClient.post(`/api/admin/deposits/${created.body.id}/approve`,{confirm:true,reason:'verified demo receipt reference'});
 assert.equal(approved.status,200,JSON.stringify(approved.body));
 const wallet=await player.get('/api/wallet');assert.equal(wallet.body.availableCents,2500);
 const secondApprove=await adminClient.post(`/api/admin/deposits/${created.body.id}/approve`,{confirm:true,reason:'duplicate approval attempt'});
 assert.equal(secondApprove.status,409);
 const history=await player.get('/api/wallet/manual-requests');assert.equal(history.body.deposits[0].status,'approved');
 const noPayout=await player.post('/api/wallet/withdrawals/manual',{...details,amountCents:1000,confirmed:true});
 assert.equal(noPayout.status,403,'test credits cannot request cash payout');
});

test('a payout shows the player a server-computed summary to agree to, and the operator records the confirmation code',async t=>{
 const harness=await createHarness();t.after(()=>harness.close());
 const {ManualMobileMoneyService}=await import('../../server/payments/manual.js');
 const {EligibilityService}=await import('../../server/eligibility/service.js');
 const {fundUser}=await import('../helpers.js');
 const real={...harness.ctx.compliance,realMoneyEnabled:true,competitionsEnabled:true,blockers:[] as string[],testMode:false};
 const eligibility=new EligibilityService(harness.db,real,harness.ctx.log);
 const money=new ManualMobileMoneyService(harness.db,harness.ctx.ledger,real,eligibility,harness.ctx.auth,harness.ctx.fairPlay);

 const player=harness.client();
 const reg=await player.register('PayoutPlayer','payout-player@example.com');
 await player.post('/api/auth/verify-email',{token:reg.devVerificationToken});
 // Email confirmed plus an age declaration is all an account needs to request money.
 const attested=await player.post('/api/me/age-attestation',{birthDate:'1990-04-04',confirmed:true});
 assert.equal(attested.status,201,JSON.stringify(attested.body));
 await fundUser(harness.ctx,reg.user.id,5000);

 const details={legalName:'Payout Player',mobileMoneyNumber:'+263771234567',provider:'ecocash' as const};
 // The summary is computed by the server and already carries the tariff, so the
 // player agrees to the payout figure and not just to the amount leaving the wallet.
 // $30.00 on EcoCash: 1.30% + 2.00% IMTT = 3.30% -> floor(3000 * 10000 / 10330) = 2904.
 const summary=await money.withdrawalPreview(reg.user.id,{provider:'ecocash',amountCents:3000});
 assert.equal(summary.amountCents,3000);
 assert.equal(summary.feeCents,96);
 assert.equal(summary.netCents,2904);
 assert.equal(summary.isFreeTier,false);
 assert.equal(summary.effectiveBps,330);
 assert.equal(summary.remainingCents,summary.availableCents-3000);
 assert.equal(summary.cappedByBalance,false);
 const capped=await money.withdrawalPreview(reg.user.id,{provider:'innbucks',amountCents:900_000});
 assert.equal(capped.amountCents,summary.availableCents,'the summary never promises more than the wallet holds');
 assert.equal(capped.cappedByBalance,true);

 // Nothing is reserved until the player agrees to that summary.
 await assert.rejects(
   ()=>money.requestWithdrawal(reg.user.id,{...details,amountCents:3000}),
   /confirm it before requesting/i,
 );
 const tooMuch=await money.requestWithdrawal(reg.user.id,{...details,amountCents:900_000,confirmed:true}).then(()=>null,(e:Error)=>e);
 assert.match(String(tooMuch?.message),/withdrawable balance/i);

 const created=await money.requestWithdrawal(reg.user.id,{...details,amountCents:3000,confirmed:true});
 assert.equal(created.status,'pending');
 const held=await harness.ctx.ledger.walletView(reg.user.id);
 assert.equal(held.availableCents,summary.availableCents-3000);
 assert.equal(held.reservedCents,3000);

 const admin=await createAdmin(harness.ctx,'PayoutAdmin','payout-admin@example.com');
 // The operator sends the money from their own app, then must record the provider's code.
 await assert.rejects(
   ()=>money.markWithdrawalPaid(admin.id,String(created.id),'sent from my ecocash app','ab'),
   /confirmation code/i,
 );
 await money.markWithdrawalPaid(admin.id,String(created.id),'sent from my ecocash app','PP261228.C48219');
 const paid=await harness.ctx.db.query('SELECT status,approval_code,net_send_cents,fee_cents,provider_fee_bps,imtt_bps,buffer_cents,fee_rule_id,is_free_tier FROM withdrawal_requests WHERE id=$1',[created.id]);
 assert.equal(paid.rows[0].status,'paid');
 assert.equal(paid.rows[0].approval_code,'PP261228.C48219');
 // The tariff is frozen on the row the moment the player agrees to it.
 assert.equal(Number(paid.rows[0].net_send_cents),2904);
 assert.equal(Number(paid.rows[0].fee_cents),96);
 assert.equal(Number(paid.rows[0].provider_fee_bps),130);
 assert.equal(Number(paid.rows[0].imtt_bps),200);
 assert.equal(Number(paid.rows[0].buffer_cents),0);
 assert.equal(paid.rows[0].is_free_tier,false);
 assert.ok(paid.rows[0].fee_rule_id,'the band used is recorded for later disputes');
 const afterPay=await harness.ctx.ledger.walletView(reg.user.id);
 assert.equal(afterPay.reservedCents,0);

 // A rejection returns the reserved funds with the operator's reason attached.
 const second=await money.requestWithdrawal(reg.user.id,{...details,amountCents:1000,confirmed:true});
 await money.rejectWithdrawal(admin.id,String(second.id),'number does not match the receipt');
 const released=await harness.ctx.ledger.walletView(reg.user.id);
 assert.equal(released.reservedCents,0);
 const rejected=await harness.ctx.db.query("SELECT status,review_reason FROM withdrawal_requests WHERE id=$1",[second.id]);
 assert.equal(rejected.rows[0].status,'rejected');
 assert.match(String(rejected.rows[0].review_reason),/does not match the receipt/);
});
