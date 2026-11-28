const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {testApplication}=require('./postgres-helper');
test('10 ordered, 8 received: shared invoice matches and supplier confirmation closes PO with 2 cancelled',async()=>{
 const {server,db}=await testApplication();await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
 const request=async(path,method='GET',body,cookie)=>{const r=await fetch(base+path,{method,headers:{'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},body:body?JSON.stringify(body):undefined});return{status:r.status,data:await r.json(),cookie:r.headers.get('set-cookie')};};
 const account=async(role,name)=>{const password=crypto.randomBytes(20).toString('hex');assert.equal((await request('/api/supplier-portal/register','POST',{role,businessName:name,username:name,password,confirmPassword:password})).status,201);const login=await request('/api/supplier-portal/login','POST',{username:name,password});return{id:(await db.prepare('SELECT id FROM supplier_accounts WHERE username=?').get(name)).id,cookie:login.cookie.split(';')[0]};};
 try{
  const supplier=await account('supplier','receipt-supplier'),customer=await account('customer','receipt-customer'),other=await account('supplier','other-seller');
  const order=await db.prepare("INSERT INTO purchase_orders(po_no,po_date,supplier,status,supplier_account_id,customer_account_id,customer_request,dispatched_at,item_amount,tax_amount,total_amount,bill_amount) VALUES('PO-RECEIPT','2026-11-23','Buyer','Dispatched',?,?,1,?,1000,50,1050,1050)").run(supplier.id,customer.id,new Date().toISOString());const orderId=order.lastInsertRowid;
  const line=await db.prepare("INSERT INTO purchase_order_items(purchase_order_id,store_name,item_id,unit,rate,quantity,net_amount,tax_percent,tax_amount,amount) VALUES(?,'Food',1,'kg',100,10,1000,5,50,1050)").run(orderId);
  const original=await db.prepare("INSERT INTO purchase_invoices(invoice_no,supplier_invoice_no,invoice_date,property,purchase_order_id,supplier,received_by,bill_amount) VALUES('PROVISIONAL-1','PROVISIONAL-1','2026-11-23','Buyer',?,'Buyer','Seller',1050)").run(orderId);
  const grn=await db.prepare("INSERT INTO goods_received_notes(grn_no,grn_date,property,purchase_order_id,supplier,received_by,item_amount,tax_amount,total_amount,bill_amount) VALUES('RECEIVED-8','2026-11-23','Buyer',?,'Seller','Buyer',800,40,840,840)").run(orderId);
  await db.prepare("INSERT INTO goods_received_note_items(grn_id,purchase_order_item_id,store_name,item_id,unit,rate,order_quantity,received_quantity,net_amount,tax_percent,tax_amount,amount) VALUES(?,?,'Food',1,'kg',100,10,8,800,5,40,840)").run(grn.lastInsertRowid,line.lastInsertRowid);
  const saved=await request('/api/purchase-invoices','POST',{grnId:grn.lastInsertRowid,invoiceDate:'2026-11-23'},customer.cookie);assert.equal(saved.status,201,JSON.stringify(saved));const id=saved.data.id;
  const pending=(await request('/api/invoice-confirmations','GET',null,supplier.cookie)).data;assert.equal(pending.length,1);assert.equal(pending[0].lines[0].shortQuantity,2);assert.equal(pending[0].billAmount,840);
  assert.equal((await request('/api/invoice-confirmations','GET',null,other.cookie)).data.length,0);
  const buyerInvoice=(await request('/api/purchase-invoices/'+id,'GET',null,customer.cookie)).data;
  const sellerList=(await request('/api/purchase-invoices','GET',null,supplier.cookie)).data;assert.equal(sellerList.length,1);assert.equal(sellerList[0].id,'receipt-'+id);assert.equal(sellerList[0].billAmount,buyerInvoice.billAmount);assert.equal(sellerList[0].invoiceNo,buyerInvoice.invoiceNo);
  const sellerDashboard=(await request('/api/supplier-portal/dashboard','GET',null,supplier.cookie)).data;assert.equal(sellerDashboard.invoices[0].amount,840);assert.equal(sellerDashboard.invoices.length,1);
  assert.equal((await request('/api/purchase-invoices/receipt-'+id,'GET',null,other.cookie)).status,404);
  assert.equal(buyerInvoice.lines[0].receivedQuantity,8);assert.equal(buyerInvoice.confirmationStatus,'Awaiting Supplier Confirmation');
  const confirm='/api/invoice-confirmations/'+id+'/confirm';assert.equal((await request(confirm,'POST',{},other.cookie)).status,404);assert.equal((await request(confirm,'POST',{},customer.cookie)).status,403);
  const done=await request(confirm,'POST',{},supplier.cookie);assert.equal(done.status,200,JSON.stringify(done));assert.equal(done.data.purchaseOrderStatus,'Closed');assert.equal((await request(confirm,'POST',{},supplier.cookie)).status,200);
  const closed=(await request('/api/order-requests/'+orderId,'GET',null,customer.cookie)).data;assert.equal(closed.status,'Closed');assert.equal(closed.amount,840);assert.equal(closed.lines[0].quantity,10);assert.equal(closed.receiptResolution.lines[0].receivedQuantity,8);assert.equal(closed.receiptResolution.lines[0].cancelledQuantity,2);
  assert.equal((await request('/api/purchase-invoices/'+id,'GET',null,customer.cookie)).data.confirmationStatus,'Closed');assert.equal((await request('/api/purchase-invoices/receipt-'+id,'GET',null,supplier.cookie)).data.confirmationStatus,'Closed');
  assert.equal((await request('/api/invoice-confirmations','GET',null,supplier.cookie)).data.length,0);assert.equal((await request('/api/purchase-invoices/'+id,'DELETE',null,customer.cookie)).status,409);
  assert.equal((await db.prepare('SELECT bill_amount FROM purchase_invoices WHERE id=?').get(original.lastInsertRowid)).bill_amount,1050);
 }finally{await new Promise(r=>server.close(r));await db.close();}
});
