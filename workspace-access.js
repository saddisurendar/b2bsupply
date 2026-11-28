const {decimalMultiply,decimalDivide,decimalAdd,decimalSubtract}=require('./database/decimal');
const { asyncMap, asyncFilter, asyncFind, asyncSome, asyncEvery, asyncForEach, asyncReduce } = require('./database/async-arrays');
const { createHash } = require('node:crypto');
async function accountForRequest(database, request) {
    const token = /(?:^|;\s*)supplier_session=([a-f0-9]{64})(?:;|$)/.exec(request.headers.cookie || '')?.[1];
    if (!token)
        return null;
    return (await database.prepare(`SELECT a.id,a.username,a.role,s.supplier_name AS name FROM supplier_sessions session
    JOIN supplier_accounts a ON a.id=session.account_id JOIN supplier_master s ON s.id=a.supplier_id
    WHERE session.token_hash=? AND session.expires_at>?`).get(createHash('sha256').update(token).digest('hex'), Date.now())) || null;
}
function initializeWorkspace(database) { }
function createWorkspaceAccess(database) {
    initializeWorkspace(database);
    const owned = async (table, id, accountId, column = 'owner_account_id', key = 'id') => Boolean((await database.prepare(`SELECT id FROM ${table} WHERE ${key}=? AND ${column}=?`).get(id, accountId)));
    const itemAllowed = async (id,accountId) => Boolean((await database.prepare('SELECT id FROM global_items WHERE id=? AND owner_account_id=?').get(id,accountId)));
    const customerAllowed = async (id, accountId) => Boolean((await database.prepare(`SELECT s.id FROM supplier_master s WHERE s.id=? AND
    (s.owner_account_id=? OR EXISTS(SELECT 1 FROM supplier_accounts a JOIN purchase_orders o ON o.customer_account_id=a.id
      WHERE a.supplier_id=s.id AND a.role='customer' AND o.supplier_account_id=?))`)
        .get(id, accountId, accountId)));
    async function orderIdFor(resource, id) {
        if (resource === 'purchase-orders')
            return Number(id);
        if (resource === 'goods-received-notes')
            return (await database.prepare('SELECT purchase_order_id AS id FROM goods_received_notes WHERE id=?').get(id))?.id;
        if (resource === 'direct-issues')
            return (await database.prepare('SELECT purchase_order_id AS id FROM direct_issues WHERE id=?').get(id))?.id;
        if (resource === 'purchase-invoices')
            return (await database.prepare(`SELECT COALESCE(i.purchase_order_id,g.purchase_order_id) AS id FROM purchase_invoices i LEFT JOIN goods_received_notes g ON g.id=i.grn_id WHERE i.id=?`).get(id))?.id;
        return null;
    }
    async function recordAllowed(resource, id, account, writing = false) {
        if(resource==='purchase-invoices'&&account.role==='supplier'&&/^receipt-\d+$/.test(String(id)))return !writing&&Boolean(await database.prepare('SELECT id FROM invoice_confirmations WHERE customer_invoice_id=? AND supplier_account_id=?').get(Number(String(id).slice(8)),account.id));
        if (resource === 'purchase-invoices' && account.role === 'customer')
            return (await owned('customer_purchase_invoices', id, account.id, 'customer_account_id'));
        if (['purchase-orders', 'goods-received-notes', 'purchase-invoices', 'direct-issues'].includes(resource)) {
            const requestOrder = (await database.prepare('SELECT customer_request,status,receipt_resolution FROM purchase_orders WHERE id=?').get((await orderIdFor(resource, id)) || -1));
            if(writing&&requestOrder?.receipt_resolution)return false;
            if (requestOrder?.customer_request && (writing || (account.role === 'supplier' && requestOrder.status === 'Draft')))
                return false;
            if (account.role === 'customer' && resource === 'purchase-orders' && (await database.prepare('SELECT deleted FROM customer_purchase_order_changes WHERE customer_account_id=? AND purchase_order_id=?').get(account.id, id))?.deleted)
                return false;
            return (await owned('purchase_orders', (await orderIdFor(resource, id)) || -1, account.id, account.role === 'customer' ? 'customer_account_id' : 'supplier_account_id'));
        }
        if (resource === 'global-items')
            return writing ? (await owned('global_items', id, account.id)) : (await itemAllowed(id,account.id));
        if (resource === 'categories')
            return (await owned('store_categories', id, account.id)) || (!writing && Boolean((await database.prepare('SELECT id FROM store_categories WHERE id=? AND owner_account_id IS NULL').get(id))));
        if (resource === 'suppliers' || resource === 'supplier-item-groups') {
            if (!writing || resource === 'supplier-item-groups')
                return (await customerAllowed(id, account.id));
            return (await owned('supplier_master', id, account.id)) && !(await database.prepare('SELECT id FROM supplier_accounts WHERE supplier_id=?').get(id));
        }
        if (['supplier-item-offers', 'supplier-item-mappings'].includes(resource))
            return (await owned('supplier_item_offers', id, account.id));
        return false;
    }
    return {
        async handleCustomerOrder(request, response, pathname, readJson, sendJson) {
            const route = pathname.match(/^\/api\/purchase-orders\/(\d+)$/);
            if (request.account?.role !== 'customer' || !route || !['PUT', 'DELETE'].includes(request.method))
                return false;
            const id = Number(route[1]), customerId = request.account.id;
            const invoiced = async () => Boolean((await database.prepare('SELECT id FROM customer_purchase_invoices WHERE customer_account_id=? AND purchase_order_id=?').get(customerId, id)));
            if ((await invoiced())) {
                (await sendJson(response, 409, { error: 'This purchase order is locked because a purchase invoice has been saved.' }));
                return true;
            }
            if (request.method === 'DELETE') {
                (await database.prepare(`INSERT INTO customer_purchase_order_changes(customer_account_id,purchase_order_id,deleted) VALUES(?,?,1)
          ON CONFLICT(customer_account_id,purchase_order_id) DO UPDATE SET deleted=1`).run(customerId, id));
                (await sendJson(response, 200, { id, deleted: true }));
                return true;
            }
            try {
                const body = await readJson(request);
                if ((await invoiced())) {
                    (await sendJson(response, 409, { error: 'This purchase order is locked because a purchase invoice has been saved.' }));
                    return true;
                }
                const original = (await database.prepare('SELECT po_no AS poNo FROM purchase_orders WHERE id=? AND customer_account_id=?').get(id, customerId));
                if (!original)
                    throw new Error('Purchase order not found.');
                let itemAmount = 0, taxAmount = 0;
                const lines = (await asyncMap(body.lines, async (line) => {
                    const rate = Number(line.rate), quantity = Number(line.quantity), taxPercent = Number(line.taxPercent);
                    const netAmount = decimalMultiply(rate, quantity), lineTax = decimalDivide(decimalMultiply(netAmount, taxPercent), 100);
                    if (!Number.isFinite(rate) || rate < 0 || !Number.isFinite(quantity) || quantity <= 0 || ![netAmount, lineTax, decimalAdd(netAmount, lineTax)].every(Number.isFinite))
                        throw new Error('Enter a valid rate and a quantity greater than zero for every item.');
                    const item = (await database.prepare('SELECT item_name AS itemName FROM global_items WHERE id=?').get(line.itemId));
                    itemAmount = decimalAdd(itemAmount, netAmount);
                    taxAmount = decimalAdd(taxAmount, lineTax);
                    return { ...line, itemName: item.itemName, rate, quantity, netAmount, taxAmount: lineTax, amount: decimalAdd(netAmount, lineTax) };
                }));
                const discountAmount = decimalDivide(decimalMultiply(itemAmount, Number(body.discountPercent || 0)), 100);
                const netAmount = decimalSubtract(itemAmount, discountAmount), totalAmount = decimalAdd(netAmount, taxAmount);
                const billAmount = decimalAdd(decimalAdd(totalAmount, Number(body.transport || 0)), Number(body.misc || 0));
                if (![itemAmount, taxAmount, discountAmount, netAmount, totalAmount, billAmount].every(Number.isFinite))
                    throw new Error('The order amounts are too large.');
                const snapshot = { ...body, id, poNo: original.poNo, lines, itemNames: lines.map(line => line.itemName).join(', '), itemCount: lines.length, itemAmount, taxAmount, discountAmount, netAmount, totalAmount, billAmount };
                (await database.prepare(`INSERT INTO customer_purchase_order_changes(customer_account_id,purchase_order_id,snapshot,deleted) VALUES(?,?,?,0)
          ON CONFLICT(customer_account_id,purchase_order_id) DO UPDATE SET snapshot=excluded.snapshot,deleted=0`).run(customerId, id, JSON.stringify(snapshot)));
                (await sendJson(response, 200, { id, updated: true }));
            }
            catch (error) {
                (await sendJson(response, 400, { error: error.message || 'Could not update the purchase order.' }));
            }
            return true;
        },
        async authorize(request, pathname) {
            const account = request.account;
            if (!account)
                return false;
            const parts = pathname.split('/').filter(Boolean), resource = parts[1];
            const pendingGrn = pathname.match(/^\/api\/goods-received-notes\/pending\/(\d+)$/);
            if (pendingGrn)
                return request.method === 'DELETE' && (await recordAllowed('purchase-orders', Number(pendingGrn[1]), account));
            if (resource === 'indent-items')
                return pathname === '/api/indent-items' && request.method === 'GET';
            if (resource === 'store-indents') {
                return (request.method === 'GET' && /^\/api\/store-indents(?:\/\d+)?$/.test(pathname)) ||
                    (request.method === 'DELETE' && /^\/api\/store-indents\/\d+(?:\/issue)?$/.test(pathname)) ||
                    (request.method === 'PUT' && /^\/api\/store-indents\/\d+$/.test(pathname)) ||
                    (request.method === 'POST' && /^\/api\/store-indents(?:\/\d+\/issue)?$/.test(pathname));
            }
            if (account.role === 'customer') {
                const reading = request.method === 'GET' && ['purchase-orders', 'purchase-invoices', 'goods-received-notes', 'direct-issues', 'global-items'].includes(resource);
                const updatingOrder = resource === 'purchase-orders' && parts[2] && ['PUT', 'DELETE'].includes(request.method);
                const creatingInvoice = resource === 'purchase-invoices' && !parts[2] && request.method === 'POST';
                const deletingInvoice = resource === 'purchase-invoices' && parts[2] && request.method === 'DELETE';
                const managingGrns = resource === 'goods-received-notes' &&
                    ((!parts[2] && request.method === 'POST') || (parts[2] && ['PUT', 'DELETE'].includes(request.method)));
                const creatingDirectIssue = resource === 'direct-issues' && !parts[2] && request.method === 'POST';
                const deletingDirectIssue = resource === 'direct-issues' && parts[2] && request.method === 'DELETE';
                const managingItems = resource === 'global-items' && ((!parts[2] && request.method === 'POST') || (parts[2] && ['PUT', 'DELETE'].includes(request.method)));
                const managingCustomers = resource === 'suppliers' && ['GET', 'POST', 'PUT', 'DELETE'].includes(request.method);
                const managingCustomerItems = ['supplier-item-offers', 'supplier-item-mappings', 'supplier-item-groups'].includes(resource)
                    && ['GET', 'POST', 'PUT', 'DELETE'].includes(request.method);
                if (!reading && !updatingOrder && !creatingInvoice && !deletingInvoice && !managingGrns && !creatingDirectIssue && !deletingDirectIssue && !managingItems && !managingCustomers && !managingCustomerItems)
                    return false;
            }
            if (parts[2]) {
                let id = Number(parts[2]);
                if (resource === 'global-items')
                    id = (await database.prepare('SELECT id FROM global_items WHERE item_code=?').get(decodeURIComponent(parts[2])))?.id || -1;
                if (resource === 'goods-received-notes' && ['PUT', 'DELETE'].includes(request.method) && account.role === 'customer')
                    return (await recordAllowed(resource, id, account));
                if (resource === 'direct-issues' && request.method === 'DELETE' && account.role === 'customer')
                    return (await recordAllowed(resource, id, account));
                return (await recordAllowed(resource, id, account, request.method !== 'GET'));
            }
            if (resource === 'supplier-item-offers' && request.method === 'GET') {
                return (await customerAllowed(Number(new URL(request.url, 'http://localhost').searchParams.get('supplierId')), account.id));
            }
            return ['global-items', 'categories', 'suppliers', 'supplier-item-offers', 'supplier-item-mappings', 'purchase-orders', 'goods-received-notes', 'purchase-invoices', 'direct-issues', 'purchase-history'].includes(resource);
        },
        async validate(request, body) {
            if (!request.workspaceResource)
                return body;
            const account = request.account, resource = request.workspaceResource;
            const deny = () => { throw new Error('The selected record is not available in your account.'); };
            if (account.role === 'customer' && resource === 'purchase-invoices') {
                if (body.purchaseOrderId == null && (body.grnId != null || body.directIssueId != null))
                    return body;
                if (!(await recordAllowed('purchase-orders', Number(body.purchaseOrderId), account)))
                    deny();
                return body;
            }
            if (account.role === 'customer' && ['goods-received-notes', 'direct-issues'].includes(resource)) {
                const orderId = Number(body.purchaseOrderId);
                if (resource === 'goods-received-notes' && request.method === 'PUT') {
                    if (!(await recordAllowed('purchase-orders', orderId, account)))
                        deny();
                    return body;
                }
                const dispatchedOrder = request.method === 'POST' && (await database.prepare("SELECT id FROM purchase_orders WHERE id=? AND customer_account_id=? AND customer_request=1 AND status='Dispatched'").get(orderId, account.id));
                if (!dispatchedOrder && !(await recordAllowed('purchase-orders', orderId, account, true)))
                    deny();
                return body;
            }
            if (body.purchaseOrderId && (await database.prepare('SELECT customer_request FROM purchase_orders WHERE id=?').get(Number(body.purchaseOrderId)))?.customer_request) {
                throw new Error('Use Purchase requests to invoice and dispatch this customer purchase order.');
            }
            if (account.role === 'customer' && resource === 'purchase-orders') {
                const id = Number(new URL(request.url, 'http://localhost').pathname.split('/')[3]);
                const order = (await database.prepare(`SELECT po_date AS poDate,property,supplier,order_by AS orderBy,pr_no AS prNo,login,status,
          delivery_period AS deliveryPeriod,payment_terms AS paymentTerms,template_name AS templateName,discount_percent AS discountPercent,
          transport,misc,customer_account_id AS customerAccountId FROM purchase_orders WHERE id=? AND customer_account_id=?`).get(id, account.id));
                if (!order || !Array.isArray(body.lines) || !body.lines.length)
                    deny();
                const existingLines = (await database.prepare(`SELECT id,store_name AS storeName,item_id AS itemId,history,unit,remarks,
          current_stock AS currentStock,rate,quantity,tax_name AS taxName,tax_percent AS taxPercent FROM purchase_order_items WHERE purchase_order_id=?`).all(id));
                const usedIds = new Set();
                const lines = body.lines.map(line => {
                    const existing = existingLines.find(row => row.id === Number(line.id));
                    if (!existing || usedIds.has(existing.id) || (line.itemId && Number(line.itemId) !== existing.itemId))
                        deny();
                    usedIds.add(existing.id);
                    return { ...existing, quantity: line.quantity, rate: line.rate, remarks: String(line.remarks ?? existing.remarks) };
                });
                return { ...order, lines };
            }
            if (body.purchaseOrderId && !(await owned('purchase_orders', Number(body.purchaseOrderId), account.id, 'supplier_account_id')))
                deny();
            if (body.grnId && !(await recordAllowed('goods-received-notes', Number(body.grnId), account)))
                deny();
            if (body.supplierId && !(await customerAllowed(Number(body.supplierId), account.id)))
                deny();
            if (body.itemId && !(await itemAllowed(Number(body.itemId), account.id)))
                deny();
            for (const id of body.itemIds || [])
                if (!(await itemAllowed(Number(id), account.id)))
                    deny();
            for (const line of body.lines || [])
                if (line.itemId && !(await itemAllowed(Number(line.itemId), account.id))) {
                    const receivedForCustomer = resource==='store-indents' && account.role==='customer' && (await database.prepare(`SELECT l.id FROM goods_received_note_items l JOIN goods_received_notes g ON g.id=l.grn_id JOIN purchase_orders o ON o.id=g.purchase_order_id WHERE l.item_id=? AND l.received_quantity>0 AND o.customer_account_id=? LIMIT 1`).get(Number(line.itemId),account.id));
                    if(!receivedForCustomer)deny();
                }
            if (resource === 'purchase-orders') {
                const orderId = Number(new URL(request.url, 'http://localhost').pathname.split('/')[3]);
                const existing = orderId ? (await database.prepare('SELECT customer_account_id AS customerId FROM purchase_orders WHERE id=?').get(orderId)) : null;
                const customerAccountId = Number(body.customerAccountId) || existing?.customerId || null;
                const customer = (await database.prepare(`SELECT s.id,a.id AS accountId FROM supplier_master s LEFT JOIN supplier_accounts a ON a.supplier_id=s.id AND a.role='customer'
          WHERE s.supplier_name=? AND NOT EXISTS(SELECT 1 FROM supplier_accounts excluded WHERE excluded.supplier_id=s.id AND excluded.role='supplier')
          AND (?::integer IS NULL OR a.id=?) AND (?::integer IS NULL OR s.id=?) ORDER BY a.id DESC,s.id LIMIT 1`).get(String(body.supplier || ''), customerAccountId, customerAccountId, Number(body.customerMasterId) || null, Number(body.customerMasterId) || null));
                if ((!customer || !(await customerAllowed(customer.id, account.id))) && body.supplier !== 'CASH CUSTOMER')
                    deny();
                body.customerAccountId = customer?.accountId || null;
                body.customerMasterId = customer?.id || null;
                body.login = account.username;
                if (existing?.customerId && existing.customerId !== body.customerAccountId)
                    throw new Error('The customer of a sent order cannot be changed.');
            }
            return body;
        },
        async filter(response, payload) {
            if (!response.workspaceResource)
                return payload;
            const resource = response.workspaceResource, account = response.workspaceAccount;
            const customerOrder = async (row) => {
                if (resource !== 'purchase-orders' || account.role !== 'customer')
                    return row;
                if (row.updated || row.deleted)
                    return row;
                const change = (await database.prepare('SELECT snapshot FROM customer_purchase_order_changes WHERE customer_account_id=? AND purchase_order_id=?').get(account.id, row.id));
                if (change?.snapshot)
                    row = { ...row, ...JSON.parse(change.snapshot) };
                const settled=await database.prepare('SELECT receipt_resolution AS resolution,status,item_amount AS itemAmount,discount_amount AS discountAmount,net_amount AS netAmount,tax_amount AS taxAmount,total_amount AS totalAmount,transport,misc,bill_amount AS billAmount FROM purchase_orders WHERE id=?').get(row.id);
                if(settled?.resolution)row={...row,...settled,receiptResolution:JSON.parse(settled.resolution)};
                const sender = (await database.prepare(`SELECT s.supplier_name AS name FROM purchase_orders o
          JOIN supplier_accounts a ON a.id=o.supplier_account_id JOIN supplier_master s ON s.id=a.supplier_id WHERE o.id=?`).get(row.id));
                const hasPurchaseInvoice = Boolean((await database.prepare('SELECT id FROM customer_purchase_invoices WHERE customer_account_id=? AND purchase_order_id=?').get(account.id, row.id)));
                return { ...row, customerName: row.supplier, supplier: sender?.name || row.supplier, hasPurchaseInvoice };
            };
            if (!Array.isArray(payload))
                return payload?.id ? (await customerOrder(payload)) : payload;
            if (resource === 'purchase-history')
                return payload;
            return (await asyncMap((await asyncFilter(payload, async (row) => (await recordAllowed(resource, row.id, account)))), async (row) => {
                if (resource === 'purchase-orders')
                    return (await customerOrder({ ...row, customerRequest: Boolean((await database.prepare('SELECT customer_request FROM purchase_orders WHERE id=?').get(row.id))?.customer_request) }));
                if (resource === 'global-items')
                    return { ...row, canEdit: (await owned('global_items', row.id, account.id)) };
                if (resource === 'suppliers')
                    return { ...row, canEdit: (await owned('supplier_master', row.id, account.id)) && !row.accountId };
                return row;
            }));
        }
    };
}
module.exports = { accountForRequest, createWorkspaceAccess };
