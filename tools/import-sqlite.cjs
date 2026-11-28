const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {PostgresDatabase}=require('../database/postgres');
const {migrate}=require('../database/migrate');
async function importSqlite(db,sourcePath){
 const source=new DatabaseSync(sourcePath,{readOnly:true});
 try{
  if(source.prepare('PRAGMA integrity_check').get().integrity_check!=='ok'||source.prepare('PRAGMA foreign_key_check').all().length)throw new Error('SQLite integrity check failed.');
  const tables=source.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(t=>t.name);
  const rowsByTable=new Map(tables.map(name=>[name,source.prepare('SELECT * FROM '+name+' ORDER BY '+source.prepare('PRAGMA table_info('+name+')').all().filter(c=>c.pk).sort((a,b)=>a.pk-b.pk).map(c=>c.name).join(',')).all()]));
  await migrate(db);
  const report={source:path.basename(sourcePath),sourceSha256:crypto.createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex'),tables:[]};
  await db.transaction(async()=>{
   for(const name of tables)if((await db.prepare('SELECT COUNT(*) AS count FROM '+name).get()).count!==0)throw new Error('Import requires empty target business tables; found data in '+name);
   await db.query('SET CONSTRAINTS ALL DEFERRED');
   for(const name of tables){const rows=rowsByTable.get(name),columns=source.prepare('PRAGMA table_info('+name+')').all();
    for(const row of rows){const fields=Object.keys(row);await db.query('INSERT INTO '+name+'('+fields.join(',')+') VALUES('+fields.map((_,i)=>'$'+(i+1)).join(',')+')',fields.map(k=>row[k]));}
    const imported=await db.prepare('SELECT * FROM '+name+' ORDER BY '+columns.filter(c=>c.pk).sort((a,b)=>a.pk-b.pk).map(c=>c.name).join(',')).all();
    if(imported.length!==rows.length)throw new Error('Count mismatch for '+name);
    for(let i=0;i<rows.length;i++)for(const c of columns){const a=rows[i][c.name],b=imported[i][c.name];if(c.type==='REAL'&&a!==null){if(Math.abs(a-b)>0.000000011)throw new Error('Decimal mismatch in '+name+'.'+c.name);}else if(a!==b)throw new Error('Value/ownership mismatch in '+name+'.'+c.name);}
    if(columns.some(c=>c.name==='id'&&c.pk))await db.query("SELECT setval(pg_get_serial_sequence($1,'id'),GREATEST(COALESCE((SELECT MAX(id) FROM "+name+"),1),$2),EXISTS(SELECT 1 FROM "+name+'))',[name,source.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get(name)?.seq||1]);
    report.tables.push({name,count:rows.length,verified:true});
   }
   const counters=[['global_items','item_code',1000],['purchase_orders','po_no',1700],['purchase_invoices','invoice_no',0],['customer_purchase_invoices','invoice_no',0],['goods_received_notes','grn_no',758],['direct_issues','di_no',1000]];
   for(const[name,column,start]of counters){const values=rowsByTable.get(name)||[];const max=values.reduce((n,r)=>Math.max(n,r.id||0,Number(/(\d+)$/.exec(r[column]||'')?.[1]||0)),start);await db.prepare('INSERT INTO document_counters(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=GREATEST(document_counters.value,excluded.value)').run(name,max);}
  });return report;
 }finally{source.close();}
}
if(require.main===module){process.loadEnvFile(path.join(__dirname,'..','.env'));if(process.env.MIGRATION_DATABASE_URL)process.env.DATABASE_URL=process.env.MIGRATION_DATABASE_URL;const db=PostgresDatabase.fromEnvironment();importSqlite(db,path.resolve(process.argv[2]||'hotel.db')).then(report=>{fs.writeFileSync('postgres-migration-report.json',JSON.stringify(report,null,2));console.log('Imported and verified '+report.tables.length+' tables. All IDs and ownership fields preserved.');}).catch(e=>{console.error('Import failed:',e.message);process.exitCode=1;}).finally(()=>db.close());}
module.exports={importSqlite};
