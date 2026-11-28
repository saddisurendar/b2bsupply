const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {PostgresDatabase}=require('../database/postgres');
const {PUBLIC_ASSETS,buildFrontend}=require('../tools/build-frontend.cjs');
const {rowsDigest,verifyCopy}=require('../tools/cloud-copy.cjs');
test('Neon TLS uses trusted system roots and always verifies certificates',async()=>{
 const db=PostgresDatabase.fromEnvironment({DATABASE_URL:'postgresql://example:placeholder@ep-example.neon.tech/b2b_supply?sslmode=require',PGSSLROOTCERT:'system',PGPOOL_MAX:'5',PGCONNECT_TIMEOUT_MS:'20000'});
 try{assert.equal(db.pool.options.ssl.rejectUnauthorized,true);assert.equal(db.pool.options.ssl.ca,undefined);assert.equal(db.pool.options.max,5);assert.equal(db.pool.options.connectionTimeoutMillis,20000);assert(!db.pool.options.connectionString.includes('sslmode='));}finally{await db.close();}
 assert.throws(()=>PostgresDatabase.fromEnvironment({DATABASE_URL:'postgresql://example:placeholder@ep-example.neon.tech/b2b_supply'}),/verified TLS/);
});
test('static output contains public assets only and leaves HTML rendering on Node',()=>{
 buildFrontend();const root=path.join(__dirname,'..','dist');assert.deepEqual(fs.readdirSync(root).sort(),[...PUBLIC_ASSETS].sort());assert(!fs.existsSync(path.join(root,'index.html')));for(const name of PUBLIC_ASSETS)assert.equal(fs.readFileSync(path.join(root,name)).compare(fs.readFileSync(path.join(__dirname,'..',name))),0);
});
test('cloud verification compares every record including account ownership',async()=>{
 const backup={payload:{tables:[{name:'supplier_master',rows:[{id:1,owner_account_id:7,name:'Example'}]}]}};
 await verifyCopy({query:async()=>({rows:[{name:'Example',owner_account_id:7,id:1}]})},backup);
 await assert.rejects(verifyCopy({query:async()=>({rows:[{id:1,owner_account_id:8,name:'Example'}]})},backup),/differ/);
 assert.equal(rowsDigest([{created_at:new Date('2026-11-23T00:00:00Z')}]),rowsDigest([{created_at:'2026-11-23T00:00:00.000Z'}]));
});
test('a same-origin proxy preserves secure session cookies, role routing and origin validation',async()=>{
 const http=require('node:http'),crypto=require('node:crypto');
 const {server,db}=await require('./postgres-helper').testApplication();const previous=process.env.APP_PUBLIC_URL;process.env.APP_PUBLIC_URL='https://supplydesk-frontend.example';
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const proxy=http.createServer((request,response)=>{const upstream=http.request({host:'127.0.0.1',port:server.address().port,path:request.url,method:request.method,headers:{...request.headers,host:'127.0.0.1:'+server.address().port}},result=>{response.writeHead(result.statusCode,result.headers);result.pipe(response);});upstream.on('error',()=>{response.writeHead(502);response.end();});request.pipe(upstream);});
 await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+proxy.address().port;
 try{
  const password=crypto.randomBytes(20).toString('hex');
  const post=(route,body,origin='https://supplydesk-frontend.example')=>fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json',Origin:origin},body:JSON.stringify(body)});
  const registered=await post('/api/supplier-portal/register',{role:'customer',businessName:'Proxy buyer',username:'proxy-buyer',password,confirmPassword:password});assert.equal(registered.status,201);
  const signed=await post('/api/supplier-portal/login',{username:'proxy-buyer',password});assert.equal(signed.status,200);assert.equal(signed.headers.get('cache-control'),'no-store');
  const cookies=signed.headers.getSetCookie();const session=cookies.find(c=>c.startsWith('supplier_session=')&&!c.includes('Max-Age=0'));assert(session);assert(session.includes('HttpOnly'));assert(session.includes('Secure'));assert(session.includes('SameSite=Strict'));assert(!session.includes('Domain='));
  const cookie=session.split(';')[0];const account=await fetch(base+'/api/supplier-portal/session',{headers:{Cookie:cookie}});assert.equal(account.status,200);assert.equal((await account.json()).role,'customer');
  const route=await fetch(base+'/supplier-dashboard',{headers:{Cookie:cookie},redirect:'manual'});assert.equal(route.status,302);assert.equal(route.headers.get('location'),'/customer-dashboard');
  const blocked=await post('/api/supplier-portal/login',{username:'proxy-buyer',password},'https://untrusted.example');assert.equal(blocked.status,403);
 }finally{await new Promise(resolve=>proxy.close(resolve));await new Promise(resolve=>server.close(resolve));await db.close();if(previous===undefined)delete process.env.APP_PUBLIC_URL;else process.env.APP_PUBLIC_URL=previous;}
});
