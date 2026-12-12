import {test} from 'node:test';
import assert from 'node:assert/strict';
import {database} from './helpers.mjs';
import {consume,claimMail,markSending,purgeExpired} from '../src/store.mjs';
import worker from '../src/worker.mjs';

const hour=3600000,day=24*hour,now=Date.UTC(2026,0,1);
const end=now+5*day+hour/2,due=end+30*day;
const proposal={name:'Example',description:'Synthetic',start:end-hour/2,end,zone:'Europe/Berlin'};

function issue(sql,hash,created=now){
  sql.prepare('INSERT INTO invitations(hash,label,created_at,expires_at,purge_after) VALUES(?,?,?,?,?)')
    .run(hash,'Test pass',created,created+hour/2,created+hour);
}

function accept(db,hash){
  return consume(db,{id:hash+'-id',hash,digest:'test',proposal,now});
}

test('hourly cleanup removes unused codes, minimizes used labels and keeps identical retries',async()=>{
  const {sql,db}=database();
  issue(sql,'used');issue(sql,'unused');issue(sql,'revoked');issue(sql,'new',now+hour/2);
  sql.exec("UPDATE invitations SET revoked_at=1 WHERE hash='revoked'");
  await accept(db,'used');
  await purgeExpired(db,now+hour-1);
  assert.equal(sql.prepare('SELECT count(*) n FROM invitations').get().n,4);
  await purgeExpired(db,now+hour);
  assert.deepEqual(sql.prepare('SELECT hash FROM invitations ORDER BY hash').all().map(row=>row.hash),['new','used']);
  const pass=sql.prepare("SELECT label,purge_after FROM invitations WHERE hash='used'").get();
  assert.equal(pass.label,'');
  assert.equal(pass.purge_after,due);
  assert.equal((await consume(db,{id:'used-id',hash:'used',digest:'test',proposal,now:now+hour})).accepted,true);
  assert.equal(sql.prepare('SELECT count(*) n FROM outbox').get().n,1);
});

test('the deadline is 30 days after the end, for every delivery state and even after missed runs',async()=>{
  const {sql,db}=database();
  for(const state of ['sent','failed','uncertain','pending','preparing','sending']){
    issue(sql,state);
    await accept(db,state);
    sql.prepare('UPDATE outbox SET state=? WHERE request_id=?').run(state,state+'-id');
  }
  await purgeExpired(db,due-1);
  assert.equal(sql.prepare('SELECT count(*) n FROM requests').get().n,6);
  assert.equal(await claimMail(db,due,'late'),null);
  await purgeExpired(db,due);
  await purgeExpired(db,due+day);
  for(const table of ['outbox','requests','invitations']){
    assert.equal(sql.prepare('SELECT count(*) n FROM '+table).get().n,0);
  }
  assert.equal(sql.prepare('PRAGMA foreign_key_check').all().length,0);
  await assert.rejects(accept(db,'sent'));
});

test('a stale lease cannot start sending after expiry, even without cleanup',async()=>{
  const {sql,db}=database();
  issue(sql,'late');await accept(db,'late');
  assert.ok(await claimMail(db,due-1,'lease'));
  assert.equal(await markSending(db,'late-id','lease',due),false);
  assert.equal(await claimMail(db,due+hour,'retry'),null);
});

test('old rows without a deadline and unrelated settings survive scheduled cleanup',async()=>{
  const {sql,db}=database();
  sql.exec(`INSERT INTO invitations(hash,created_at,expires_at,label) VALUES('old',1,20,'Original');
    INSERT INTO requests(id,code_hash,digest,payload,created_at) VALUES('original','old','test','{}',2);
    UPDATE outbox SET state='sent' WHERE request_id='original';
    INSERT INTO settings VALUES('test','kept');`);
  issue(sql,'new');await accept(db,'new');
  const tasks=[],clock=Date.now;
  Date.now=()=>due+day;
  try {
    await worker.scheduled({}, {DB:db}, {waitUntil(task){tasks.push(task)}});
    await Promise.all(tasks);
  } finally { Date.now=clock; }
  assert.equal(sql.prepare('SELECT label FROM invitations').get().label,'Original');
  assert.equal(sql.prepare('SELECT id FROM requests').get().id,'original');
  assert.equal(sql.prepare('SELECT request_id FROM outbox').get().request_id,'original');
  assert.equal(sql.prepare('SELECT value FROM settings').get().value,'kept');
  assert.equal(sql.prepare('SELECT count(*) n FROM requests').get().n,1);
});

test('a failed D1 batch leaves the whole proposal and its delivery record intact',async()=>{
  const {sql,db}=database();
  issue(sql,'test');await accept(db,'test');
  sql.exec("CREATE TRIGGER blocked BEFORE DELETE ON requests BEGIN SELECT RAISE(ABORT,'test rollback'); END;");
  await assert.rejects(purgeExpired(db,due),/test rollback/);
  for(const table of ['outbox','requests','invitations']){
    assert.equal(sql.prepare('SELECT count(*) n FROM '+table).get().n,1);
  }
});

test('the static privacy page includes a local-only CSP and distinguishes Gmail from active D1',async()=>{
  const response=await worker.fetch(new Request('https://worker.example/privacy.html'),{},{});
  assert.equal(response.status,200);
  const html=await response.text();
  assert.match(html,/http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; img-src 'self';/);
  assert.match(html,/30 days after/);
  assert.match(html,/Gmail copy.*manually/);
});
