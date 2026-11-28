const {decimalAdd}=require('./database/decimal');
const {isAllowedOrigin}=require('./database/security');
async function queueConfirmation(db,invoiceId,originalLines){
 const row=await db.prepare('SELECT i.*,o.supplier_account_id,o.receipt_resolution FROM customer_purchase_invoices i JOIN purchase_orders o ON o.id=i.purchase_order_id WHERE i.id=?').get(invoiceId);
 if(!row?.supplier_account_id)return false;if(row.receipt_resolution)throw new Error('This purchase order has already been confirmed and closed.');
 const snapshot=JSON.parse(row.snapshot);snapshot.confirmationStatus='Awaiting Supplier Confirmation';
 await db.prepare("INSERT INTO invoice_confirmations(customer_invoice_id,purchase_order_id,customer_account_id,supplier_account_id,original_lines) VALUES(?,?,?,?,?) ON CONFLICT(customer_invoice_id) DO NOTHING").run(invoiceId,row.purchase_order_id,row.customer_account_id,row.supplier_account_id,JSON.stringify(originalLines));
 const summary=await orderReceiptSummary(db,row.purchase_order_id);
 const status=summary.length&&summary.every(line=>Math.abs(line.orderedQuantity-line.receivedQuantity)<=1e-8)?'Awaiting Remaining Invoices':'Awaiting Supplier Confirmation';
 snapshot.confirmationStatus=status;await db.prepare('UPDATE invoice_confirmations SET status=? WHERE customer_invoice_id=?').run(status,invoiceId);
 await db.prepare('UPDATE customer_purchase_invoices SET snapshot=? WHERE id=?').run(JSON.stringify(snapshot),invoiceId);return status;
}
async function orderReceiptSummary(db,orderId){
 const confirmation=await db.prepare('SELECT original_lines FROM invoice_confirmations WHERE purchase_order_id=? ORDER BY id LIMIT 1').get(orderId);if(!confirmation)return [];
 const actual=await db.prepare(`SELECT item_id,SUM(quantity) AS quantity FROM (
 SELECT l.purchase_order_item_id AS item_id,l.received_quantity AS quantity FROM goods_received_note_items l JOIN goods_received_notes g ON g.id=l.grn_id WHERE g.purchase_order_id=?
 UNION ALL SELECT l.purchase_order_item_id,l.issue_quantity FROM direct_issue_items l JOIN direct_issues d ON d.id=l.direct_issue_id WHERE d.purchase_order_id=?
 ) received GROUP BY item_id`).all(orderId,orderId);
 const amounts=new Map(actual.map(r=>[r.item_id,Number(r.quantity)]));
 return JSON.parse(confirmation.original_lines).map(line=>({id:line.id,itemId:line.itemId,itemName:line.itemName,unit:line.unit,orderedQuantity:Number(line.quantity),receivedQuantity:amounts.get(line.id)||0,shortQuantity:Math.max(0,Number(line.quantity)-(amounts.get(line.id)||0))}));
}
async function sharedInvoices(db,account){
 const rows=await db.prepare(`SELECT c.*,i.snapshot,b.supplier_name AS customer_name FROM invoice_confirmations c JOIN customer_purchase_invoices i ON i.id=c.customer_invoice_id JOIN supplier_accounts a ON a.id=c.customer_account_id JOIN supplier_master b ON b.id=a.supplier_id WHERE c.supplier_account_id=? ORDER BY c.id DESC`).all(account.id);
 return rows.map(row=>({...JSON.parse(row.snapshot),id:'receipt-'+row.customer_invoice_id,customerInvoiceId:row.customer_invoice_id,confirmationStatus:row.status,sharedReceiptInvoice:true,hasGrn:1,supplier:row.customer_name}));
}
async function closeReceipt(db,row,account,summary,invoices){
 await db.prepare("UPDATE invoice_confirmations SET status='Closed',confirmed_at=now() WHERE customer_invoice_id=?").run(row.customer_invoice_id);
 const snapshot=JSON.parse(row.snapshot);snapshot.confirmationStatus='Closed';snapshot.confirmedAt=new Date().toISOString();await db.prepare('UPDATE customer_purchase_invoices SET snapshot=? WHERE id=?').run(JSON.stringify(snapshot),row.customer_invoice_id);
 const remaining=await db.prepare("SELECT id FROM invoice_confirmations WHERE purchase_order_id=? AND status<>'Closed' LIMIT 1").get(row.purchase_order_id);
 const status=remaining?'Awaiting Supplier Confirmation':'Closed';
 if(!remaining){
  const original=await db.prepare('SELECT item_amount,discount_amount,net_amount,tax_amount,total_amount,transport,misc,bill_amount FROM purchase_orders WHERE id=?').get(row.purchase_order_id);
  const totals={itemAmount:0,discount:0,netAmount:0,taxAmount:0,totalAmount:0,transport:0,misc:0,billAmount:0};for(const record of invoices){const bill=JSON.parse(record.snapshot);for(const key of Object.keys(totals))totals[key]=decimalAdd(totals[key],Number(bill[key]||0));}
  const resolution={confirmedAt:snapshot.confirmedAt,confirmedBy:account.id,automatic:!!account.automatic,originalTotals:original,lines:summary.map(line=>({...line,cancelledQuantity:line.shortQuantity})),invoiceIds:invoices.map(r=>r.id)};
  await db.prepare("UPDATE purchase_orders SET status='Closed',receipt_resolution=?,item_amount=?,discount_amount=?,net_amount=?,tax_amount=?,total_amount=?,transport=?,misc=?,bill_amount=? WHERE id=?").run(JSON.stringify(resolution),totals.itemAmount,totals.discount,totals.netAmount,totals.taxAmount,totals.totalAmount,totals.transport,totals.misc,totals.billAmount,row.purchase_order_id);
 }else await db.prepare('UPDATE purchase_orders SET status=? WHERE id=?').run(status,row.purchase_order_id);
 await db.prepare("UPDATE customer_purchase_order_changes SET snapshot=jsonb_set(snapshot::jsonb,'{status}',to_jsonb(?::text))::text WHERE purchase_order_id=? AND customer_account_id=? AND snapshot IS NOT NULL").run(status,row.purchase_order_id,row.customer_account_id);
 return status;
}
async function autoCloseMatchingReceipt(db,orderId,customerId,{dryRun=false}={}){
 const order=await db.prepare('SELECT receipt_resolution FROM purchase_orders WHERE id=? AND customer_account_id=?').get(orderId,customerId);if(!order||order.receipt_resolution)return false;
 const summary=await orderReceiptSummary(db,orderId);
 if(!summary.length||summary.some(line=>Math.abs(line.orderedQuantity-line.receivedQuantity)>1e-8))return false;
 const rows=await db.prepare('SELECT c.*,i.snapshot FROM invoice_confirmations c JOIN customer_purchase_invoices i ON i.id=c.customer_invoice_id WHERE c.purchase_order_id=? AND c.customer_account_id=? ORDER BY c.id').all(orderId,customerId);
 const billed=new Map();for(const row of rows)for(const line of JSON.parse(row.snapshot).lines)billed.set(Number(line.id),decimalAdd(billed.get(Number(line.id))||0,Number(line.receivedQuantity)));
 if(summary.some(line=>Math.abs((billed.get(line.id)||0)-line.receivedQuantity)>1e-8))return false;
 if(dryRun)return true;
 const invoices=rows.map(row=>({id:row.customer_invoice_id,snapshot:row.snapshot,status:row.status}));
 for(const row of rows)if(row.status!=='Closed')await closeReceipt(db,row,{id:customerId,automatic:true},summary,invoices);
 return true;
}
function createConfirmationHandler(db,readJson,sendJson){return async(req,res,path)=>{
 const shared=path.match(/^\/api\/purchase-invoices\/receipt-(\d+)$/),route=path.match(/^\/api\/invoice-confirmations(?:\/(\d+)\/(confirm|view))?$/);
 if(!shared&&!route)return false;
 const account=req.account;if(!account){await sendJson(res,401,{error:'Sign in to continue.'});return true;}
 if(!isAllowedOrigin(req)){await sendJson(res,403,{error:'Open the app directly to continue.'});return true;}
 const lookup=async id=>db.prepare(`SELECT c.*,i.snapshot,o.po_no,o.receipt_resolution,(SELECT s.supplier_name FROM supplier_accounts a JOIN supplier_master s ON s.id=a.supplier_id WHERE a.id=c.customer_account_id) AS customerName FROM invoice_confirmations c JOIN customer_purchase_invoices i ON i.id=c.customer_invoice_id JOIN purchase_orders o ON o.id=c.purchase_order_id WHERE c.customer_invoice_id=? AND c.${account.role==='supplier'?'supplier_account_id':'customer_account_id'}=?`).get(id,account.id);
 if(route&&!route[1]&&req.method==='GET'){
  const rows=await db.prepare(`SELECT c.customer_invoice_id AS id,c.purchase_order_id AS purchaseOrderId,c.status,o.po_no AS poNo,i.snapshot,b.supplier_name AS customerName FROM invoice_confirmations c JOIN purchase_orders o ON o.id=c.purchase_order_id JOIN customer_purchase_invoices i ON i.id=c.customer_invoice_id JOIN supplier_accounts a ON a.id=c.customer_account_id JOIN supplier_master b ON b.id=a.supplier_id WHERE c.${account.role==='supplier'?'supplier_account_id':'customer_account_id'}=? AND c.status='Awaiting Supplier Confirmation' ORDER BY c.id DESC`).all(account.id);
  const result=[];for(const row of rows){const invoice=JSON.parse(row.snapshot);result.push({id:row.id,purchaseOrderId:row.purchaseOrderId,poNo:row.poNo,status:row.status,customerName:row.customerName,invoiceNo:invoice.invoiceNo,billAmount:invoice.billAmount,lines:await orderReceiptSummary(db,row.purchaseOrderId)});}await sendJson(res,200,result);return true;
 }
 const id=Number(shared?shared[1]:route[1]),row=await lookup(id);
 if(!row){await sendJson(res,404,{error:'Receipt invoice not found.'});return true;}
 if(req.method==='GET'&&(shared||route[2]==='view')){await sendJson(res,200,{...JSON.parse(row.snapshot),id:shared?'receipt-'+id:id,supplier:account.role==='supplier'?row.customerName:JSON.parse(row.snapshot).supplier,confirmationStatus:row.status,sharedReceiptInvoice:true,receiptSummary:await orderReceiptSummary(db,row.purchase_order_id)});return true;}
 if(!route||route[2]!=='confirm'||req.method!=='POST'||account.role!=='supplier'){await sendJson(res,403,{error:'Only the supplier can confirm this receipt invoice.'});return true;}
 if(row.status==='Closed'){await sendJson(res,200,{status:'Closed',purchaseOrderStatus:(await db.prepare('SELECT status FROM purchase_orders WHERE id=?').get(row.purchase_order_id)).status});return true;}
 const summary=await orderReceiptSummary(db,row.purchase_order_id);
 const invoices=await db.prepare('SELECT i.id,i.snapshot,c.status FROM invoice_confirmations c JOIN customer_purchase_invoices i ON i.id=c.customer_invoice_id WHERE c.purchase_order_id=?').all(row.purchase_order_id);
 const billed=new Map();for(const invoice of invoices)for(const line of JSON.parse(invoice.snapshot).lines)billed.set(Number(line.id),decimalAdd(billed.get(Number(line.id))||0,Number(line.receivedQuantity)));
 if(summary.some(line=>line.receivedQuantity>line.orderedQuantity+1e-8||Math.abs((billed.get(line.id)||0)-line.receivedQuantity)>1e-8)){
  await sendJson(res,409,{error:'Save purchase invoices for all received GRN / Direct Issue items before confirming closure.'});return true;
 }
 const status=await closeReceipt(db,row,account,summary,invoices);
 await sendJson(res,200,{status:'Closed',purchaseOrderStatus:status});return true;
};}
module.exports={queueConfirmation,sharedInvoices,createConfirmationHandler,autoCloseMatchingReceipt};
