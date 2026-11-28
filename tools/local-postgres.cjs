const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
async function localPostgres(){
 const root=path.join(__dirname,'..'),envFile=path.join(root,'.env');
 if(!fs.existsSync(envFile)){const password=crypto.randomBytes(32).toString('hex');fs.writeFileSync(envFile,`DATABASE_URL=postgresql://b2b_app:${password}@127.0.0.1:5433/b2b_supply\nLOCAL_PG_PASSWORD=${crypto.randomBytes(32).toString('hex')}\nLOCAL_POSTGRES=1\nHOST=127.0.0.1\nPORT=3100\nAPP_PUBLIC_URL=http://127.0.0.1:3100\n`,{mode:0o600});}
 process.loadEnvFile(envFile);
 const {Client}=require('pg');const url=new URL(process.env.MIGRATION_DATABASE_URL||process.env.DATABASE_URL);if(!['127.0.0.1','localhost'].includes(url.hostname))throw new Error('Local setup refuses a remote destination.');
 const check=new Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:1500});try{await check.connect();await check.end();console.log('Local PostgreSQL is already running.');return null;}catch{await check.end().catch(()=>{});}
 const {default:EmbeddedPostgres}=await import('embedded-postgres');
 const cluster=new EmbeddedPostgres({databaseDir:path.join(root,'.postgres-data'),port:Number(url.port),user:'postgres',password:process.env.LOCAL_PG_PASSWORD,authMethod:'scram-sha-256',persistent:true,autoRehydrateSymlinks:true,postgresFlags:['-h','127.0.0.1'],onLog:()=>{},onError:()=>{}});
 if(!fs.existsSync(path.join(root,'.postgres-data','PG_VERSION')))await cluster.initialise();
 await cluster.start();
 const admin=cluster.getPgClient('postgres','127.0.0.1');await admin.connect();
 // Generated local credentials contain hex only; identifiers are fixed and never taken from a request.
 if(!await admin.query("SELECT 1 FROM pg_roles WHERE rolname='b2b_app'").then(r=>r.rowCount))await admin.query("CREATE ROLE b2b_app LOGIN PASSWORD '"+url.password+"'");
 if(!await admin.query("SELECT 1 FROM pg_database WHERE datname='b2b_supply'").then(r=>r.rowCount))await admin.query('CREATE DATABASE b2b_supply OWNER b2b_app');
 await admin.end();console.log('Local PostgreSQL listening on 127.0.0.1:'+url.port);return cluster;
}
if(require.main===module)localPostgres().then(()=>setInterval(()=>{},60000)).catch(e=>{console.error('Local PostgreSQL setup failed:',e.message);process.exitCode=1;});
module.exports={localPostgres};
