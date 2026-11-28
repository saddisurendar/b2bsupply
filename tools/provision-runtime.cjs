const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{Client}=require('pg');
process.loadEnvFile(path.join(__dirname,'..','.env'));
(async()=>{
 const migrationUrl=process.env.MIGRATION_DATABASE_URL||process.env.DATABASE_URL,adminUrl=new URL(migrationUrl);
 if(!['127.0.0.1','localhost'].includes(adminUrl.hostname))throw new Error('This role provisioner is for local development only.');
 adminUrl.username='postgres';adminUrl.password=process.env.LOCAL_PG_PASSWORD;
 const admin=new Client({connectionString:adminUrl.toString()});await admin.connect();
 try{
 const password=process.env.LOCAL_RUNTIME_PASSWORD||crypto.randomBytes(32).toString('hex');
 if(!/^[a-f0-9]{64}$/.test(password))throw new Error('Unexpected generated password format.');
 if(!(await admin.query("SELECT 1 FROM pg_roles WHERE rolname='b2b_runtime'")).rowCount)await admin.query("CREATE ROLE b2b_runtime LOGIN PASSWORD '"+password+"'");
 await admin.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO b2b_runtime; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO b2b_runtime; GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO b2b_runtime; REVOKE INSERT,UPDATE,DELETE ON schema_migrations FROM b2b_runtime; REVOKE UPDATE,DELETE ON audit_events FROM b2b_runtime');
 await admin.query('ALTER DEFAULT PRIVILEGES FOR ROLE b2b_app IN SCHEMA public GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO b2b_runtime; ALTER DEFAULT PRIVILEGES FOR ROLE b2b_app IN SCHEMA public GRANT USAGE,SELECT ON SEQUENCES TO b2b_runtime');
 const runtimeUrl=new URL(migrationUrl);runtimeUrl.username='b2b_runtime';runtimeUrl.password=password;
 const envFile=path.join(__dirname,'..','.env');let env=fs.readFileSync(envFile,'utf8').replace(/^DATABASE_URL=.*$/m,'DATABASE_URL='+runtimeUrl.toString());
 if(!/^MIGRATION_DATABASE_URL=/m.test(env))env+='MIGRATION_DATABASE_URL='+migrationUrl+'\n';if(!/^LOCAL_RUNTIME_PASSWORD=/m.test(env))env+='LOCAL_RUNTIME_PASSWORD='+password+'\n';fs.writeFileSync(envFile,env,{mode:0o600});
 console.log('Provisioned restricted runtime role. Credentials saved privately in .env.');
 }finally{await admin.end();}
})().catch(e=>{console.error(e.message);process.exitCode=1;});
