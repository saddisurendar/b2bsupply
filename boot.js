const {PostgresDatabase}=require('./database/postgres');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
async function start(){
 let cluster;if(process.env.LOCAL_POSTGRES==='1')cluster=await require('./tools/local-postgres.cjs').localPostgres();
 const db=PostgresDatabase.fromEnvironment();
 try{
  for(const name of fs.readdirSync(path.join(__dirname,'migrations')).filter(f=>f.endsWith('.sql')).sort()){
   const row=await db.prepare('SELECT checksum FROM schema_migrations WHERE name=?').get(name),checksum=crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname,'migrations',name))).digest('hex');
   if(!row||row.checksum!==checksum)throw new Error('Database migrations need attention. Run npm run db:migrate with the migration role.');
  }
  const server=await require('./server').createApplication(db);
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(Number(process.env.PORT||3100),process.env.HOST||'127.0.0.1',resolve);});
  console.log('B2BSupply running with PostgreSQL at '+(process.env.APP_PUBLIC_URL||'http://127.0.0.1:3100'));
  const cleanup=setInterval(async()=>{try{await db.query('DELETE FROM supplier_sessions WHERE expires_at<$1',[Date.now()]);await db.query('DELETE FROM login_attempts WHERE expires_at<$1',[Date.now()]);}catch{console.error('Session cleanup failed.');}},900000);cleanup.unref();
  const dailyBackup=async()=>{try{const directory=path.join(__dirname,'backups');fs.mkdirSync(directory,{recursive:true});const date=new Date().toISOString().slice(0,10);if(fs.readdirSync(directory).some(name=>name.startsWith('postgres-'+date)))return;const data=await require('./tools/backup-postgres.cjs').backupDatabase(db);fs.writeFileSync(path.join(directory,'postgres-'+date+'-automatic.json'),JSON.stringify(data),{mode:0o600});}catch{console.error('Automatic local backup failed.');}};
  const backupTimer=process.env.LOCAL_POSTGRES==='1'?setInterval(dailyBackup,86400000):null;if(backupTimer){backupTimer.unref();await dailyBackup();}
  let stopping=false;const shutdown=async()=>{if(stopping)return;stopping=true;clearInterval(cleanup);if(backupTimer)clearInterval(backupTimer);await new Promise(resolve=>server.close(resolve));await db.close();if(cluster)await cluster.stop();};
  process.once('SIGINT',()=>shutdown().then(()=>process.exit()));process.once('SIGTERM',()=>shutdown().then(()=>process.exit()));
 }catch(e){await db.close();if(cluster)await cluster.stop();throw e;}
}
start().catch(e=>{console.error('Startup failed:',e.code||e.message);process.exitCode=1;});
