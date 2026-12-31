import assert from 'node:assert/strict';
import test from 'node:test';
import { ENV } from './env.js';
import { getPool, closeDb } from './db.js';
import { appRouter } from './routers.js';

const socket=process.env.EXTERNAL_AGENT_TEST_PG_SOCKET;
if (!socket?.startsWith('/tmp/369-external-agents.') || !socket.endsWith('/socket') || process.env.EXTERNAL_AGENT_TEST_SANITIZED !== '1' || process.env.DATABASE_URL || process.env.RAILWAY_DB_URL || process.env.DOTENV_CONFIG_PATH !== '/dev/null') throw Error('DEDICATED_LOCAL_FIXTURE_REQUIRED');

test('batch measurement update respects article identity and expected old value without stock changes', async () => {
  ENV.databaseUrl=`postgresql://external_agent_local@localhost:55466/external_agent_local?host=${encodeURIComponent(socket!)}`;
  const pool=await getPool(); assert(pool);
  try {
    await pool.query(`CREATE TABLE batches(id integer PRIMARY KEY,article_id integer NOT NULL,batch_number text,supplier_name text,remaining_qty integer);
      CREATE TABLE product_qr_batch_measurements(batch_id integer PRIMARY KEY,mean_mg numeric(12,4),updated_at timestamptz DEFAULT now());
      INSERT INTO batches VALUES(1,10,'C-TEST','Synthetic',20),(2,20,'C-OTHER','Synthetic',5)`);
    const caller=appRouter.createCaller({user:{id:1,username:'fixture',name:null,email:null,role:'admin'},req:{} as any,res:{} as any});
    const first=await caller.productQr.agentSaveBatchMeasurement({articleId:10,batchId:1,expectedMeanMg:null,meanMg:11.5});
    assert.equal(first.previousMeanMg,null);
    assert.equal((await caller.productQr.agentBatchMeasurement({articleId:10,batchId:1})).meanMg,'11.5000');
    await assert.rejects(caller.productQr.agentSaveBatchMeasurement({articleId:20,batchId:1,expectedMeanMg:11.5,meanMg:12}), (e:any)=>e.code==='NOT_FOUND');
    await assert.rejects(caller.productQr.agentSaveBatchMeasurement({articleId:10,batchId:1,expectedMeanMg:null,meanMg:12}), (e:any)=>e.code==='CONFLICT');
    assert.equal((await caller.productQr.agentBatchMeasurement({articleId:10,batchId:1})).meanMg,'11.5000');
    assert.equal((await pool.query('SELECT remaining_qty FROM batches WHERE id=1')).rows[0].remaining_qty,20);
  } finally { await closeDb(); ENV.databaseUrl=''; }
});
