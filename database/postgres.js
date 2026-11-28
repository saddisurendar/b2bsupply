const {Pool}=require('pg');
const {AsyncLocalStorage}=require('node:async_hooks');
const fs=require('node:fs');
const identityTables=new Set(['customer_invitations','customer_purchase_invoices','direct_issue_items','direct_issues','global_items','goods_received_note_items','goods_received_notes','purchase_invoice_items','purchase_invoices','purchase_order_items','purchase_orders','store_categories','store_indent_items','store_indents','store_issues','stores','supplier_accounts','supplier_connections','supplier_item_offers','supplier_master']);
function parameters(sql){let result='',number=0,quote=null;for(let i=0;i<sql.length;i++){const ch=sql[i];if(quote){result+=ch;if(ch===quote){if(sql[i+1]===quote){result+=sql[++i];}else quote=null;}}else if(ch==="'"||ch==='"'){quote=ch;result+=ch;}else result+=ch==='?'?'$'+(++number):ch;}return result;}
function sqlForPostgres(sql){
 sql=sql.trim().replace(/;\s*$/,'');
 const ignore=/^INSERT OR IGNORE/i.test(sql);sql=sql.replace(/^INSERT OR IGNORE/i,'INSERT');
 // Preserve the API's camelCase field names; PostgreSQL folds unquoted identifiers.
 sql=sql.replace(/\bAS\s+([a-zA-Z_][\w]*)/g,(all,name)=>/[A-Z]/.test(name)&&!['INTEGER','TEXT','REAL','NUMERIC','BIGINT','BOOLEAN'].includes(name)?'AS "'+name+'"':all);
 if(ignore)sql+=' ON CONFLICT DO NOTHING';
 return parameters(sql);
}
function normalize(result){return result.rows.map(row=>{const value={...row};for(const field of result.fields||[])if(field.dataTypeID===16&&value[field.name]!==null)value[field.name]=Number(value[field.name]);else if([20,1700].includes(field.dataTypeID)&&value[field.name]!==null){const n=Number(value[field.name]);if(!Number.isFinite(n)||Math.abs(n)>Number.MAX_SAFE_INTEGER)throw new Error('Database number exceeds supported API range.');value[field.name]=n;}return value;});}
class PostgresDatabase{
 constructor(config){this.pool=new Pool(config);this.context=new AsyncLocalStorage();this.pool.on('error',()=>console.error('PostgreSQL idle connection failed.'));}
 static fromEnvironment(environment=process.env){
  if(!environment.DATABASE_URL)throw new Error('DATABASE_URL is required. Run npm run db:local first for local development.');
  const url=new URL(environment.DATABASE_URL);const local=['127.0.0.1','localhost','[::1]'].includes(url.hostname);
  if(!local&&!environment.PGSSLROOTCERT)throw new Error('Remote PostgreSQL requires PGSSLROOTCERT=system or a trusted CA file for verified TLS.');
  for(const key of ['sslmode','sslcert','sslkey','sslrootcert'])url.searchParams.delete(key);
  return new PostgresDatabase({connectionString:url.toString(),max:Number(environment.PGPOOL_MAX||10),connectionTimeoutMillis:Number(environment.PGCONNECT_TIMEOUT_MS||5000),idleTimeoutMillis:30000,statement_timeout:15000,lock_timeout:5000,ssl:local?false:environment.PGSSLROOTCERT==='system'?{rejectUnauthorized:true}:{ca:fs.readFileSync(environment.PGSSLROOTCERT,'utf8'),rejectUnauthorized:true}});
 }
 async query(sql,values=[]){const client=this.context.getStore()?.client||this.pool;try{return await client.query(sql,values);}catch(error){if(error.code==='23505')error.message='UNIQUE constraint: a record with these details already exists.';else if(error.code==='23503')error.message='This record is linked to another record or its parent is unavailable.';else if(error.code==='23514'||error.code?.startsWith('22'))error.message='Enter valid values within the supported limits.';else if(error.code?.startsWith('42'))error.message='The database configuration needs attention.';throw error;}}
 prepare(sql){const base=sqlForPostgres(sql);return {
  all:async(...values)=>normalize(await this.query(base,values)),
  get:async(...values)=>normalize(await this.query(base,values))[0],
  run:async(...values)=>{let query=base;const table=/^INSERT INTO\s+"?(\w+)/i.exec(query)?.[1];if(identityTables.has(table)&&!(/\bRETURNING\b/i.test(query)))query+=' RETURNING id';const result=await this.query(query,values);return {changes:result.rowCount,lastInsertRowid:result.rows[0]?.id};}
 };}
 async exec(sql){const state=this.context.getStore();const command=sql.trim().replace(/;$/,'').toUpperCase();if(state){if(/^BEGIN(?: IMMEDIATE)?$/.test(command)){const name='business_'+(++state.depth);await state.client.query('SAVEPOINT '+name);return;}if(command==='COMMIT'){if(!state.depth)throw new Error('No business transaction to commit.');await state.client.query('RELEASE SAVEPOINT business_'+state.depth--);return;}if(command==='ROLLBACK'){if(state.depth){await state.client.query('ROLLBACK TO SAVEPOINT business_'+state.depth);await state.client.query('RELEASE SAVEPOINT business_'+state.depth--);}return;}}
 return this.query(sql);}
 async transaction(callback,{write=true}={}){if(this.context.getStore())return callback();const client=await this.pool.connect();try{await client.query('BEGIN');await client.query("SET LOCAL idle_in_transaction_session_timeout='30s'");
 // Serialize business writes across app replicas until per-document locking replaces this conservative gate.
 if(write)await client.query('SELECT pg_advisory_xact_lock(7310042026)');
 const result=await this.context.run({client,depth:0},callback);await client.query('COMMIT');return result;
 }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}}
 async nextNumber(name,start=0){const row=await this.prepare('INSERT INTO document_counters(name,value) VALUES(?,?+1) ON CONFLICT(name) DO UPDATE SET value=GREATEST(document_counters.value,?)+1 RETURNING value').get(name,start,start);return row.value;}
 async loginAttempt(address,now){const r=await this.pool.query('INSERT INTO login_attempts(address,count,expires_at) VALUES($1,1,$2) ON CONFLICT(address) DO UPDATE SET count=CASE WHEN login_attempts.expires_at<$3 THEN 1 ELSE login_attempts.count+1 END,expires_at=CASE WHEN login_attempts.expires_at<$3 THEN $2 ELSE login_attempts.expires_at END RETURNING count,expires_at',[address,now+900000,now]);return r.rows[0];}
 async clearLoginAttempts(address){await this.pool.query('DELETE FROM login_attempts WHERE address=$1',[address]);}
 async close(){await this.pool.end();}
}
module.exports={PostgresDatabase,sqlForPostgres,normalize};
