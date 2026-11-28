const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {testApplication}=require('./postgres-helper');
test('fully received order auto-closes matching invoices and PO without supplier notifications',async()=>{
 const {server,db}=await testApplication();await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
 const api=async(path,method='GET',body,cookie)=>{const r=await fetch(base+path,{method,headers:{'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},body:body?JSON.stringify(body):undefined});return{status:r.status,data:await r.json(),cookie:r.headers.get('set-cookie')};};
 const account=async(role,name)=>{const password=crypto.randomBytes(20).toString('hex');await api('/api/supplier-portal/register','POST',{role,businessName:name,username:name,password,confirmPassword:password});const login=await api('/api/supplier-portal/login','POST',{username:name,password});return{id:(await db.prepare('SELECT id FROM supplier_accounts WHERE username=?').get(name)).id,cookie:login.cookie.split(';')[0]};};
 try{
 const supplier=await account('supplier','full-seller'),customer=await account('customer','full-buyer');
 const po=await db.prepare("INSERT INTO purchase_orders(po_no,po_date,supplier,status,supplier_account_id,customer_account_id,customer_request,dispatched_at,item_amount,tax_amount,total_amount,bill_amount) VALUES('FULL-10','2026-11-24','Buyer','Dispatched',?,?,1,?,1000,50,1050,1050)").run(supplier.id,customer.id,new Date().toISOString());
 const line=await db.prepare("INSERT INTO purchase_order_items(purchase_order_id,store_name,item_id,unit,rate,quantity,net_amount,tax_percent,tax_amount,amount) VALUES(?,'Food',1,'kg',100,10,1000,5,50,1050)").run(po.lastInsertRowid);
 const grn=await db.prepare("INSERT INTO goods_received_notes(grn_no,grn_date,property,purchase_order_id,supplier,received_by,item_amount,tax_amount,total_amount,bill_amount) VALUES('FULL-GRN','2026-11-24','Buyer',?,'Seller','Buyer',1000,50,1050,1050)").run(po.lastInsertRowid);
 await db.prepare("INSERT INTO goods_received_note_items(grn_id,purchase_order_item_id,store_name,item_id,unit,rate,order_quantity,received_quantity,net_amount,tax_percent,tax_amount,amount) VALUES(?,?,'Food',1,'kg',100,10,10,1000,5,50,1050)").run(grn.lastInsertRowid,line.lastInsertRowid);
 const saved=await api('/api/purchase-invoices','POST',{grnId:grn.lastInsertRowid,invoiceDate:'2026-11-24'},customer.cookie);assert.equal(saved.status,201,JSON.stringify(saved));
 const buyer=(await api('/api/purchase-invoices/'+saved.data.id,'GET',null,customer.cookie)).data;const seller=(await api('/api/purchase-invoices/receipt-'+saved.data.id,'GET',null,supplier.cookie)).data;assert.equal(buyer.confirmationStatus,'Closed');assert.equal(seller.confirmationStatus,'Closed');assert.equal(buyer.billAmount,1050);assert.equal(buyer.billAmount,seller.billAmount);
 assert.equal((await api('/api/invoice-confirmations','GET',null,supplier.cookie)).data.length,0);
 const closed=(await api('/api/order-requests/'+po.lastInsertRowid,'GET',null,customer.cookie)).data;assert.equal(closed.status,'Closed');assert.equal(closed.receiptResolution.automatic,true);assert.equal(closed.receiptResolution.lines[0].cancelledQuantity,0);
 assert.equal((await api('/api/purchase-invoices','POST',{grnId:grn.lastInsertRowid,invoiceDate:'2026-11-24'},customer.cookie)).data.id,saved.data.id);
 }finally{await new Promise(r=>server.close(r));await db.close();}
});
