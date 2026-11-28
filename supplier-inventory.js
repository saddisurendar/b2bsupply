const {decimalAdd}=require('./database/decimal');
async function inventoryEnabled(db,accountId){return Boolean(await db.prepare('SELECT owner_account_id FROM supplier_inventory_accounts WHERE owner_account_id=?').get(accountId));}
async function stockList(db,accountId){return db.prepare(`SELECT i.id,i.item_name AS name,i.category,i.unit,i.status,COALESCE(SUM(m.quantity),0) AS onHand FROM global_items i LEFT JOIN supplier_stock_movements m ON m.item_id=i.id AND m.owner_account_id=? WHERE i.owner_account_id=? GROUP BY i.id ORDER BY i.item_name`).all(accountId,accountId);}
async function movement(db,accountId,itemId,quantity,kind,sourceType,sourceKey,reason=''){
 if(!Number.isFinite(quantity)||!quantity)return;
 const existing=await db.prepare('SELECT id FROM supplier_stock_movements WHERE owner_account_id=? AND source_type=? AND source_key=?').get(accountId,sourceType,String(sourceKey));if(existing)return;
 const item=await db.prepare('SELECT id FROM global_items WHERE id=? AND owner_account_id=?').get(itemId,accountId);if(!item)throw new Error('Select an item from your own item master for stock.');
 const balance=(await db.prepare('SELECT COALESCE(SUM(quantity),0) AS quantity FROM supplier_stock_movements WHERE owner_account_id=? AND item_id=?').get(accountId,itemId)).quantity;
 if(decimalAdd(balance,quantity)<-1e-8)throw new Error('Insufficient stock for this dispatch or adjustment.');
 await db.prepare('INSERT INTO supplier_inventory_accounts(owner_account_id) VALUES(?) ON CONFLICT DO NOTHING').run(accountId);
 await db.prepare('INSERT INTO supplier_stock_movements(owner_account_id,item_id,quantity,kind,source_type,source_key,reason) VALUES(?,?,?,?,?,?,?)').run(accountId,itemId,quantity,kind,sourceType,String(sourceKey),reason);
}
async function dispatchCustomerOrder(db,accountId,order,body){
 if(!await inventoryEnabled(db,accountId))return;
 const lines=await db.prepare('SELECT l.*,i.owner_account_id AS item_owner,i.unit AS item_unit FROM purchase_order_items l JOIN global_items i ON i.id=l.item_id WHERE l.purchase_order_id=?').all(order.id);
 for(const line of lines){
  const mapping=body.stockMappings?.find(row=>Number(row.orderItemId)===line.id);
  const stockItemId=Number(mapping?.stockItemId||line.stock_item_id||(line.item_owner===accountId?line.item_id:0));
  const item=await db.prepare('SELECT id,unit FROM global_items WHERE id=? AND owner_account_id=?').get(stockItemId,accountId);
  if(!item||String(item.unit).trim().toLowerCase()!==String(line.unit).trim().toLowerCase())throw new Error('Map each sales item to your own stock item with the same unit.');
  const quantity=Number(mapping?.quantity??line.quantity);if(!Number.isFinite(quantity)||quantity<=0||quantity>line.quantity)throw new Error('Dispatch quantities must be positive and cannot exceed ordered quantities.');
  await movement(db,accountId,stockItemId,-quantity,'Sales dispatch','CustomerOrder',String(line.id),'PO '+order.po_no);
  await db.prepare('UPDATE purchase_order_items SET stock_item_id=?,stock_dispatched_quantity=? WHERE id=?').run(stockItemId,quantity,line.id);
 }
}
async function syncSalesDocument(db,accountId,type,documentId){
 if(!await inventoryEnabled(db,accountId))return;
 const grn=type==='GoodsSentNote',table=grn?'goods_received_notes':'direct_issues',lines=grn?'goods_received_note_items':'direct_issue_items',key=grn?'grn_id':'direct_issue_id',qty=grn?'received_quantity':'issue_quantity';
 const document=await db.prepare(`SELECT d.id,o.id AS order_id,o.po_no,o.customer_request FROM ${table} d JOIN purchase_orders o ON o.id=d.purchase_order_id WHERE d.id=? AND o.supplier_account_id=?`).get(documentId,accountId);
 if(document?.customer_request)return;
 const desired=document?await db.prepare(`SELECT item_id,SUM(${qty}) AS quantity FROM ${lines} WHERE ${key}=? GROUP BY item_id`).all(documentId):[];
 const posted=await db.prepare('SELECT item_id,SUM(quantity) AS quantity FROM supplier_stock_movements WHERE owner_account_id=? AND source_type=? AND source_key LIKE ? GROUP BY item_id').all(accountId,type,String(documentId)+':%');
 const ids=new Set([...desired.map(row=>row.item_id),...posted.map(row=>row.item_id)]);
 for(const itemId of ids){const target=-(desired.find(row=>row.item_id===itemId)?.quantity||0),current=posted.find(row=>row.item_id===itemId)?.quantity||0,delta=decimalAdd(target,-current);if(Math.abs(delta)<1e-8)continue;const serial=await db.nextNumber('stock-correction');await movement(db,accountId,itemId,delta,document?'Sales dispatch correction':'Sales dispatch reversal',type,documentId+':'+itemId+':'+serial,document?'PO '+document.po_no:'Document removed');}
}
module.exports={inventoryEnabled,stockList,movement,dispatchCustomerOrder,syncSalesDocument};
