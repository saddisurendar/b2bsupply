const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{parseEnv}=require('node:util');
const {PostgresDatabase}=require('../database/postgres');
const {backupDatabase}=require('./backup-postgres.cjs');
const {restoreDatabase}=require('./restore-postgres.cjs');
function canonical(value){if(value instanceof Date)return value.toISOString();if(Array.isArray(value))return value.map(canonical);if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])]));return value;}
function rowsDigest(rows){return crypto.createHash('sha256').update(rows.map(r=>JSON.stringify(canonical(r))).sort().join('\n')).digest('hex');}
async function verifyCopy(db,backup){for(const table of backup.payload.tables){if(table.name==='schema_migrations')continue;const rows=(await db.query('SELECT * FROM '+table.name)).rows;if(rows.length!==table.rows.length||rowsDigest(rows)!==rowsDigest(table.rows))throw new Error('Copied rows differ in '+table.name);}return backup.payload.tables.length;}
async function copyToNeon(){
 if(!process.argv.includes('--confirm-empty-neon'))throw new Error('Review DEPLOYMENT.md, then pass --confirm-empty-neon to copy into an empty Neon database.');
 if(!process.env.NEON_MIGRATION_DATABASE_URL)throw new Error('Enter the Neon owner URL using the masked PowerShell prompt in DEPLOYMENT.md.');
 const root=path.resolve(__dirname,'..'),localEnv=parseEnv(fs.readFileSync(path.join(root,'.env'),'utf8'));
 const targetUrl=new URL(process.env.NEON_MIGRATION_DATABASE_URL);
 if(!targetUrl.hostname.endsWith('.neon.tech')||targetUrl.hostname.includes('-pooler.'))throw new Error('Use a direct Neon endpoint ending in .neon.tech for migration.');
 const localUrl=new URL(localEnv.DATABASE_URL);
 if(localUrl.hostname===targetUrl.hostname&&localUrl.port===targetUrl.port&&localUrl.pathname===targetUrl.pathname)throw new Error('Source and destination must differ.');
 const secretFile=path.join(root,'.env.neon.local');if(fs.existsSync(secretFile))throw new Error('.env.neon.local already exists. Preserve it and review the previous migration before running again.');
 const source=PostgresDatabase.fromEnvironment(localEnv),target=PostgresDatabase.fromEnvironment({DATABASE_URL:targetUrl.toString(),PGSSLROOTCERT:'system',PGPOOL_MAX:'3',PGCONNECT_TIMEOUT_MS:'20000'});
 try{
  const backup=await backupDatabase(source);fs.mkdirSync(path.join(root,'backups'),{recursive:true});
  fs.writeFileSync(path.join(root,'backups','before-neon-'+new Date().toISOString().replace(/[:.]/g,'-')+'.json'),JSON.stringify(backup),{mode:0o600});
  const role='b2b_supplydesk_runtime',password=crypto.randomBytes(32).toString('hex');
  await target.transaction(async()=>{
   if((await target.query('SELECT 1 FROM pg_roles WHERE rolname=$1',[role])).rowCount)throw new Error('The target runtime role already exists. Use a fresh Neon database/branch and review existing roles.');
   await restoreDatabase(target,backup);
   await verifyCopy(target,backup);
   // Fixed role name and generated hexadecimal password, never request-controlled SQL.
   await target.query("CREATE ROLE "+role+" LOGIN PASSWORD '"+password+"'");
   await target.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO '+role+'; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO '+role+'; GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO '+role+'; REVOKE INSERT,UPDATE,DELETE ON schema_migrations FROM '+role+'; REVOKE UPDATE,DELETE ON audit_events FROM '+role);
   await target.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO '+role+'; ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE,SELECT ON SEQUENCES TO '+role);
  });
  const runtimeUrl=new URL(targetUrl);runtimeUrl.username=role;runtimeUrl.password=password;
  const content='DATABASE_URL='+runtimeUrl.toString()+'\nMIGRATION_DATABASE_URL='+targetUrl.toString()+'\nPGSSLROOTCERT=system\nPGPOOL_MAX=5\nPGCONNECT_TIMEOUT_MS=20000\nLOCAL_POSTGRES=0\n';
  fs.writeFileSync(secretFile,content,{mode:0o600,flag:'wx'});
  console.log('Copied and verified existing records, IDs and ownership into Neon. Local database unchanged.');
  console.log('Generated restricted runtime credentials saved only in ignored .env.neon.local. Copy DATABASE_URL privately into Render. Never commit this file.');
 }finally{await source.close();await target.close();}
}
if(require.main===module)copyToNeon().catch(e=>{console.error('Cloud copy stopped:',e.code||e.message);process.exitCode=1;});
module.exports={rowsDigest,verifyCopy};
