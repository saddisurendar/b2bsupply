const path=require('path'),crypto=require('crypto');
process.loadEnvFile(path.join(__dirname,'..','.env'));process.env.APP_PUBLIC_URL='';process.env.NODE_ENV='test';
const {PostgresDatabase}=require('../database/postgres'),{migrate}=require('../database/migrate');
async function testApplication(){
 const connectionString=process.env.MIGRATION_DATABASE_URL||process.env.DATABASE_URL;
 const admin=new PostgresDatabase({connectionString,max:2}),schema='test_'+crypto.randomBytes(10).toString('hex');await admin.query('CREATE SCHEMA '+schema);
 const db=new PostgresDatabase({connectionString,max:6,options:'-c search_path='+schema});await migrate(db);
 for(let i=1;i<=5;i++)await db.prepare('INSERT INTO global_items(id,item_code,item_name,category,unit,price,tax,status) VALUES(?,?,?,?,?,?,?,?)').run(i,'ITM-'+(1000+i),['Arabica Coffee Beans','Extra Virgin Olive Oil','Cotton Bath Towel','Still Mineral Water 1L','Guest Room Shampoo 40ml'][i-1],'Food','kg',100,5,i===5?'Inactive':'Active');
 await db.query("SELECT setval(pg_get_serial_sequence('global_items','id'),5,true)");
 await db.prepare('INSERT INTO document_counters(name,value) VALUES(?,?)').run('global_items',1005);
 const server=await require('../server').createApplication(db);
 const close=db.close.bind(db);db.close=async()=>{await close();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.close();};
 return {server,db};
}
module.exports={testApplication};
