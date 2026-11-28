const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {PostgresDatabase}=require('../database/postgres');
const {migrate}=require('../database/migrate');
const {testApplication}=require('./postgres-helper');
const {backupDatabase}=require('../tools/backup-postgres.cjs');
const {restoreDatabase}=require('../tools/restore-postgres.cjs');
test('PostgreSQL counters, rollback, decimal values and migration checks are safe',async()=>{
 const {server,db}=await testApplication();const second=new PostgresDatabase({...db.pool.options,max:3});
 try{
  await migrate(db);assert.equal((await db.prepare('SELECT count(*) AS n FROM schema_migrations').get()).n,7);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname=current_schema() AND c.contype='f' AND NOT c.condeferrable").get()).n,0);
  const numbers=await Promise.all(Array.from({length:30},(_,i)=>(i%2?db:second).nextNumber('concurrency-test')));
  assert.equal(new Set(numbers).size,30);assert.equal(Math.max(...numbers),30);
  await assert.rejects(db.transaction(async()=>{await db.prepare("INSERT INTO global_items(item_code,item_name,price) VALUES('ROLLBACK','Rollback item',1)").run();throw new Error('cancel');}),/cancel/);
  assert.equal(await db.prepare("SELECT id FROM global_items WHERE item_code='ROLLBACK'").get(),undefined);
  await assert.rejects(db.prepare("INSERT INTO global_items(item_code,item_name,price) VALUES('NEGATIVE','Invalid',-1)").run(),e=>e.code==='23514');
  assert.equal((await db.prepare('SELECT 0.1::numeric+0.2::numeric AS amount').get()).amount,0.3);
  await assert.rejects(db.transaction(async()=>{await db.query("SET LOCAL statement_timeout='50ms'");await db.query('SELECT pg_sleep(0.2)');}),e=>e.code==='57014');
  const backup=await backupDatabase(db);const schema='restore_'+crypto.randomBytes(8).toString('hex');await db.query('CREATE SCHEMA '+schema);const restored=new PostgresDatabase({...db.pool.options,options:'-c search_path='+schema});
  try{await restoreDatabase(restored,backup);assert.equal((await restored.prepare('SELECT count(*) AS n FROM global_items').get()).n,5);assert.equal((await restored.prepare("SELECT value FROM document_counters WHERE name='concurrency-test'").get()).value,30);await assert.rejects(restoreDatabase(restored,backup),/empty destination/);const damaged=structuredClone(backup);damaged.payload.tables[0].name='changed';await assert.rejects(restoreDatabase(restored,damaged),/checksum/);}finally{await restored.close();await db.query('DROP SCHEMA '+schema+' CASCADE');}
 }finally{await second.close();await db.close();}
});
test('concurrent store issues cannot consume the same stock twice',async()=>{
 const {server,db}=await testApplication();await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+server.address().port;
 const request=async(path,body,cookie)=>{const r=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(body)});return{status:r.status,data:await r.json(),cookie:r.headers.get('set-cookie')};};
 try{
  const password=crypto.randomBytes(20).toString('hex');await request('/api/supplier-portal/register',{role:'customer',businessName:'Stock buyer',username:'stock-buyer',password,confirmPassword:password});
  const signed=await request('/api/supplier-portal/login',{username:'stock-buyer',password});assert.equal(signed.status,200);const cookie=signed.cookie.split(';')[0];
  const account=await db.prepare("SELECT id FROM supplier_accounts WHERE username='stock-buyer'").get();
  const order=await db.prepare("INSERT INTO purchase_orders(po_no,po_date,supplier,customer_account_id) VALUES('STOCK-1','2026-11-23','Seller',?)").run(account.id);
  const line=await db.prepare("INSERT INTO purchase_order_items(purchase_order_id,store_name,item_id,quantity,rate) VALUES(?,'Food',1,10,1)").run(order.lastInsertRowid);
  const grn=await db.prepare("INSERT INTO goods_received_notes(grn_no,grn_date,property,purchase_order_id,supplier,received_by) VALUES('GRN-1','2026-11-23','Buyer',?,'Seller','Buyer')").run(order.lastInsertRowid);
  await db.prepare("INSERT INTO goods_received_note_items(grn_id,purchase_order_item_id,store_name,item_id,order_quantity,received_quantity) VALUES(?,?,'Food',1,10,10)").run(grn.lastInsertRowid,line.lastInsertRowid);
  await db.prepare("INSERT INTO customer_purchase_invoices(customer_account_id,purchase_order_id,invoice_no,snapshot,source_type,source_id) VALUES(?,?,'BILL-1',?,'GRN',?)").run(account.id,order.lastInsertRowid,JSON.stringify({customerSaved:true,sourceType:'GRN',sourceId:grn.lastInsertRowid}),grn.lastInsertRowid);
  const ids=[];
  for(let i=0;i<2;i++){
    const indent=await db.prepare("INSERT INTO store_indents(account_id,indent_date,reference_no,department,ordered_by,template_name,total) VALUES(?,'2026-11-23T12:00','','Kitchen','Buyer','',10)").run(account.id);
    const item=await db.prepare("INSERT INTO store_indent_items(indent_id,store_name,item_name,unit,current_stock,quantity,rate,amount,remarks,item_id) VALUES(?,'Food','Coffee','kg',10,10,1,10,'',1)").run(indent.lastInsertRowid);
    ids.push({indentId:indent.lastInsertRowid,itemId:item.lastInsertRowid});
  }
  const results=await Promise.all(ids.map(row=>request('/api/store-indents/'+row.indentId+'/issue',{issueDate:'2026-11-23T12:30',lines:[{id:row.itemId,quantity:10}]},cookie)));
  assert.deepEqual(results.map(r=>r.status).sort(),[201,409],JSON.stringify(results));
  assert.equal((await db.prepare('SELECT sum(quantity) AS quantity FROM store_issue_items').get()).quantity,10);
 }finally{await new Promise(resolve=>server.close(resolve));await db.close();}
});
