import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.OPERATING_MODE='test';
process.env.TEST_OPERATING_MODE='test';
const {createHarness}=await import('../helpers.js');
const {bootstrapDefaultAdmin}=await import('../../server/auth/bootstrap-admin.js');

test('bootstrapped admin is forced to change password before admin access',async t=>{
 const harness=await createHarness();t.after(()=>harness.close());
 const temporary='Tmp-Operator-Password-2026!';
 await bootstrapDefaultAdmin(harness.ctx.db,'bootstrap-admin@example.com',temporary);
 const client=harness.client();
 const login=await client.login('bootstrap-admin@example.com',temporary);
 assert.ok(login.user,JSON.stringify(login));
 const blocked=await client.get('/api/admin/overview');
 assert.equal(blocked.status,403,JSON.stringify(blocked.body));
 assert.equal(blocked.body.error.code,'MUST_CHANGE_PASSWORD');
 const changed=await client.post('/api/auth/change-password',{currentPassword:temporary,newPassword:'Fresh-Operator-Password-2026!'});
 assert.equal(changed.status,200,JSON.stringify(changed.body));
 const stored=await harness.ctx.db.query('SELECT must_change_password FROM users WHERE lower(email)=lower($1)',['bootstrap-admin@example.com']);
 assert.equal(stored.rows[0].must_change_password,false);
 const allowed=await client.get('/api/admin/overview');assert.equal(allowed.status,200,JSON.stringify(allowed.body));
 await client.post('/api/auth/logout',{});
 const newLogin=await client.login('bootstrap-admin@example.com','Fresh-Operator-Password-2026!');
 assert.ok(newLogin.user,JSON.stringify(newLogin));
});
