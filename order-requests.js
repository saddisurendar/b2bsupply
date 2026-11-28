const {isAllowedOrigin}=require('./database/security');
const {decimalMultiply,decimalDivide,decimalAdd,decimalSubtract}=require('./database/decimal');
const { asyncMap, asyncFilter, asyncFind, asyncSome, asyncEvery, asyncForEach, asyncReduce } = require('./database/async-arrays');
function createOrderRequestHandler(database, readJson, sendJson, persistOrderItems) {
    async function orderFor(id, account) {
        return (await database.prepare(`SELECT o.*, COALESCE(s.supplier_name,contact.supplier_name) AS supplier_name, COALESCE(master.supplier_name,c.supplier_name) AS customer_name
      FROM purchase_orders o LEFT JOIN supplier_accounts sa ON sa.id=o.supplier_account_id
      LEFT JOIN supplier_master s ON s.id=sa.supplier_id LEFT JOIN supplier_master contact ON contact.id=o.supplier_master_id JOIN supplier_accounts ca ON ca.id=o.customer_account_id
      JOIN supplier_master c ON c.id=ca.supplier_id LEFT JOIN supplier_master master ON master.id=o.customer_master_id WHERE o.id=? AND o.customer_request=1
      AND o.${account.role === 'customer' ? 'customer_account_id' : 'supplier_account_id'}=?
      ${account.role === 'supplier' ? "AND o.status<>'Draft'" : ''}`).get(id, account.id));
    }
    async function detail(order) {
        const lines = (await database.prepare(`SELECT l.id,l.item_id AS itemId,i.item_name AS itemName,i.category,l.unit,l.rate,l.quantity,
      l.tax_percent AS taxPercent,l.tax_amount AS taxAmount,l.amount,l.remarks
      FROM purchase_order_items l JOIN global_items i ON i.id=l.item_id WHERE l.purchase_order_id=? ORDER BY l.id`).all(order.id));
        const invoice = (await database.prepare('SELECT id,snapshot FROM customer_purchase_invoices WHERE purchase_order_id=? AND customer_account_id=? ORDER BY CASE WHEN EXISTS(SELECT 1 FROM invoice_confirmations c WHERE c.customer_invoice_id=customer_purchase_invoices.id) THEN 0 ELSE 1 END,id DESC LIMIT 1').get(order.id, order.customer_account_id));
        return { id: order.id, orderNo: order.po_no, date: order.po_date, status: order.status,
            paymentMode: order.payment_terms,receiptResolution:order.receipt_resolution?JSON.parse(order.receipt_resolution):null,
            customerMasterId: order.customer_master_id,
            supplierMasterId: order.supplier_master_id, supplierId: order.supplier_account_id, supplierName: order.supplier_name, customerName: order.customer_name, amount: order.bill_amount,
            dispatchedAt: order.dispatched_at, dispatchViewedAt: order.customer_dispatch_viewed_at, lines, invoice: invoice ? { ...JSON.parse(invoice.snapshot), id: invoice.id } : null };
    }
    function validDate(value) {
        return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
            && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
    }
    return async function handleOrderRequests(request, response, pathname) {
        if (!/^\/api\/order-requests(?:\/|$)/.test(pathname))
            return false;
        response.setHeader('Cache-Control', 'no-store');
        const account = request.account;
        if (!account) {
            (await sendJson(response, 401, { error: 'Sign in to continue.' }));
            return true;
        }
        if (request.method !== 'GET' && !isAllowedOrigin(request)) {
            (await sendJson(response, 403, { error: 'Open the app directly to continue.' }));
            return true;
        }
        try {
            if (pathname === '/api/order-requests/options' && request.method === 'GET') {
                if (account.role !== 'customer') {
                    (await sendJson(response, 403, { error: 'Only customers create purchase requests.' }));
                    return true;
                }
                const suppliers = (await database.prepare("SELECT s.id,s.supplier_name AS name,COALESCE(c.status,'Not invited') AS username,c.supplier_account_id AS accountId FROM supplier_master s LEFT JOIN supplier_connections c ON c.supplier_master_id=s.id AND c.customer_account_id=? WHERE s.owner_account_id=? ORDER BY s.supplier_name").all(account.id, account.id));
                const supplierId = Number(new URL(request.url, 'http://localhost').searchParams.get('supplierId'));
                const customers = (await database.prepare(`SELECT s.id,s.supplier_name AS name,s.payment_mode AS paymentMode FROM supplier_master s
          WHERE s.owner_account_id=? OR s.id=(SELECT supplier_id FROM supplier_accounts WHERE id=?) ORDER BY s.supplier_name,s.id`).all(account.id, account.id));
                const defaultCustomerId = (await database.prepare('SELECT supplier_id AS id FROM supplier_accounts WHERE id=?').get(account.id)).id;
                const items = (await database.prepare(`SELECT i.id,i.item_name AS name,i.category,i.unit,i.price,i.tax,i.status FROM global_items i
          WHERE i.status='Active' AND i.owner_account_id=? AND EXISTS (SELECT 1 FROM supplier_item_offers o JOIN supplier_master s ON s.id=o.supplier_id WHERE o.item_id=i.id AND o.supplier_id=? AND o.owner_account_id=? AND s.owner_account_id=?) ORDER BY i.item_name`).all(account.id,supplierId, account.id, account.id));
                (await sendJson(response, 200, { suppliers, items, customers, defaultCustomerId }));
                return true;
            }
            if (pathname === '/api/order-requests' && request.method === 'GET') {
                const ids = (await database.prepare(`SELECT id FROM purchase_orders WHERE customer_request=1
          AND ${account.role === 'customer' ? 'customer_account_id' : 'supplier_account_id'}=?
          ${account.role === 'supplier' ? "AND status<>'Draft'" : ''} ORDER BY id DESC`).all(account.id));
                (await sendJson(response, 200, (await asyncMap(ids, async (row) => (await detail((await orderFor(row.id, account))))))));
                return true;
            }
            const draftRoute = pathname.match(/^\/api\/order-requests\/(\d+)\/draft$/);
            if ((pathname === '/api/order-requests' || draftRoute) && request.method === 'POST') {
                if (account.role !== 'customer') {
                    (await sendJson(response, 403, { error: 'Only customers create purchase requests.' }));
                    return true;
                }
                const body = await readJson(request);
                const draft = draftRoute ? (await orderFor(Number(draftRoute[1]), account)) : null;
                if (draftRoute && !draft) {
                    (await sendJson(response, 404, { error: 'Purchase request not found.' }));
                    return true;
                }
                if (draft && draft.status !== 'Draft') {
                    (await sendJson(response, 409, { error: 'This purchase order has already been sent to the supplier.' }));
                    return true;
                }
                if (!draft && !/^[a-f0-9]{32}$/.test(body.requestId || ''))
                    throw new Error('Open a new purchase order form and try again.');
                const previous = !draft && (await database.prepare('SELECT id FROM purchase_orders WHERE customer_account_id=? AND customer_request=1 AND portal_request_id=?').get(account.id, body.requestId));
                if (previous) {
                    (await sendJson(response, 200, (await detail((await orderFor(previous.id, account))))));
                    return true;
                }
                const paymentMode = body.paymentMode ?? (draft?.payment_terms || 'Credit');
                if (!['Credit', 'Cash'].includes(paymentMode))
                    throw new Error('Select Credit or Cash as the payment mode.');
                const existingLines = draft ? (await detail(draft)).lines : [];
                if (draft && JSON.stringify(body.originalLines) !== JSON.stringify(existingLines.map(line => ({ id: line.id, quantity: line.quantity })))) {
                    (await sendJson(response, 409, { error: 'This draft has changed. Close it and reopen the purchase order before editing.' }));
                    return true;
                }
                const supplier = body.supplierMasterId ? (await database.prepare("SELECT c.supplier_account_id AS id,s.id AS masterId,s.supplier_name AS name FROM supplier_master s LEFT JOIN supplier_connections c ON c.supplier_master_id=s.id AND c.customer_account_id=? AND c.status='Active' WHERE s.id=? AND s.owner_account_id=?").get(account.id, Number(body.supplierMasterId), account.id)) : (await database.prepare("SELECT c.supplier_account_id AS id,s.id AS masterId,s.supplier_name AS name FROM supplier_connections c JOIN supplier_master s ON s.id=c.supplier_master_id WHERE c.customer_account_id=? AND c.supplier_account_id=? AND c.status='Active'").get(account.id, Number(body.supplierId)));
                const customerMasterId = Number(body.customerMasterId) || draft?.customer_master_id || (await database.prepare('SELECT supplier_id AS id FROM supplier_accounts WHERE id=?').get(account.id)).id;
                const customerMaster = (await database.prepare(`SELECT s.id,s.supplier_name AS name FROM supplier_master s WHERE s.id=? AND
          (s.owner_account_id=? OR s.id=(SELECT supplier_id FROM supplier_accounts WHERE id=?))`).get(customerMasterId, account.id, account.id));
                if (!customerMaster)
                    throw new Error('Select a customer from Customer Master.');
                if (!supplier || !validDate(body.date) || !Array.isArray(body.lines) || !body.lines.length || body.lines.length > 100)
                    throw new Error('Select a supplier, a valid date and between 1 and 100 items.');
                if (new Set(body.lines.map(line => Number(line.itemId))).size !== body.lines.length)
                    throw new Error('Each item can only be added once. Update its quantity in the existing row.');
                const lines = (await asyncMap(body.lines, async (line) => {
                    const keepExisting=draft?.supplier_master_id===supplier.masterId&&existingLines.some(entry=>entry.itemId===Number(line.itemId));
                    const item = (await database.prepare(`SELECT id,price,tax FROM global_items WHERE id=? AND status='Active' AND (owner_account_id=? OR ?::integer=1)`).get(Number(line.itemId),account.id,keepExisting?1:0));
                    const retained = draft?.supplier_master_id === supplier?.masterId && existingLines.some(entry => entry.itemId === item?.id);
                    if (item && !retained && !(await database.prepare('SELECT id FROM supplier_item_offers WHERE supplier_id=? AND item_id=? AND owner_account_id=? LIMIT 1').get(supplier.masterId, item.id, account.id)))
                        throw new Error('Select items assigned to this supplier in Customer Item Master.');
                    if (!item)
                        throw new Error('Select items from this supplier’s catalog.');
                    const existing = draft?.supplier_account_id === supplier.id ? existingLines.find(entry => entry.itemId === item.id) : null;
                    return { itemId: item.id, rate: existing?.rate ?? item.price, taxPercent: existing?.taxPercent ?? item.tax, quantity: line.quantity, storeName: 'FOOD STORE', remarks: String(line.remarks ?? existing?.remarks ?? '').slice(0, 1000) };
                }));
                (await database.exec('BEGIN IMMEDIATE'));
                try {
                    if (draft) {
                        (await database.prepare('UPDATE purchase_orders SET po_date=?,supplier_account_id=?,supplier_master_id=?,payment_terms=?,customer_master_id=?,supplier=? WHERE id=?').run(body.date, supplier.id, supplier.masterId, paymentMode, customerMaster.id, customerMaster.name, draft.id));
                        (await database.prepare('DELETE FROM purchase_order_items WHERE purchase_order_id=?').run(draft.id));
                        (await persistOrderItems(draft.id, { lines }));
                        (await database.exec('COMMIT'));
                        (await sendJson(response, 200, (await detail((await orderFor(draft.id, account))))));
                        return true;
                    }
                    const next = (await database.nextNumber('purchase_orders'));
                    const number = 'PO-' + String(next).padStart(6, '0');
                    const inserted = (await database.prepare(`INSERT INTO purchase_orders(po_no,po_date,property,supplier,order_by,login,status,supplier_account_id,customer_account_id,portal_request_id,customer_request,payment_terms,customer_master_id,supplier_master_id)
            VALUES(?,?,?,?,?,?,'Draft',?,?,?,1,?,?,?)`).run(number, body.date, account.name, customerMaster.name, account.name, account.username, supplier.id, account.id, body.requestId, paymentMode, customerMaster.id, supplier.masterId));
                    (await persistOrderItems(inserted.lastInsertRowid, { lines }));
                    (await database.exec('COMMIT'));
                    (await sendJson(response, 201, (await detail((await orderFor(Number(inserted.lastInsertRowid), account))))));
                }
                catch (error) {
                    (await database.exec('ROLLBACK'));
                    throw error;
                }
                return true;
            }
            const route = pathname.match(/^\/api\/order-requests\/(\d+)(?:\/(send|invoice|dispatch|items|viewed))?$/);
            if (!route) {
                (await sendJson(response, 404, { error: 'Purchase request route not found.' }));
                return true;
            }
            let order = (await orderFor(Number(route[1]), account));
            if (!order) {
                (await sendJson(response, 404, { error: 'Purchase request not found.' }));
                return true;
            }
            if (request.method === 'GET' && !route[2]) {
                (await sendJson(response, 200, (await detail(order))));
                return true;
            }
            if (request.method !== 'POST') {
                (await sendJson(response, 405, { error: 'Method not allowed.' }));
                return true;
            }
            const action = route[2];
            if (action === 'viewed' && account.role === 'customer') {
                if (order.status !== 'Dispatched') {
                    (await sendJson(response, 409, { error: 'This order has not been dispatched.' }));
                    return true;
                }
                (await database.prepare('UPDATE purchase_orders SET customer_dispatch_viewed_at=COALESCE(customer_dispatch_viewed_at,?) WHERE id=? AND customer_account_id=?')
                    .run(new Date().toISOString(), order.id, account.id));
                (await sendJson(response, 200, (await detail((await orderFor(order.id, account))))));
                return true;
            }
            if (action === 'send' && account.role === 'customer') {
                if (order.status === 'Draft' && order.supplier_master_id) {
                    const connection = (await database.prepare("SELECT supplier_account_id AS id FROM supplier_connections WHERE customer_account_id=? AND supplier_master_id=? AND status='Active'").get(account.id, order.supplier_master_id));
                    if (!connection) {
                        (await sendJson(response, 409, { error: 'Invite this supplier and wait for acceptance before sending. Your draft is saved.' }));
                        return true;
                    }
                    (await database.prepare('UPDATE purchase_orders SET supplier_account_id=? WHERE id=?').run(connection.id, order.id));
                }
                if (order.status === 'Draft')
                    (await database.prepare("UPDATE purchase_orders SET status='Requested' WHERE id=? AND status='Draft'").run(order.id));
                (await sendJson(response, 200, (await detail((await orderFor(order.id, account))))));
                return true;
            }
            if (account.role !== 'supplier' || !['invoice', 'dispatch', 'items'].includes(action)) {
                (await sendJson(response, 403, { error: 'This action is unavailable for your account.' }));
                return true;
            }
            if (action === 'dispatch') {
                if (!['Invoiced', 'Dispatched'].includes(order.status)) {
                    (await sendJson(response, 409, { error: 'Raise an invoice for an active order before dispatching.' }));
                    return true;
                }
                if (!(await database.prepare('SELECT id FROM purchase_invoices WHERE purchase_order_id=?').get(order.id))) {
                    (await sendJson(response, 409, { error: 'Raise an invoice before dispatching the order.' }));
                    return true;
                }
                (await database.prepare("UPDATE purchase_orders SET status='Dispatched',dispatched_at=COALESCE(dispatched_at,?) WHERE id=?").run(new Date().toISOString(), order.id));
                (await sendJson(response, 200, (await detail((await orderFor(order.id, account))))));
                return true;
            }
            const body = await readJson(request);
            order = (await orderFor(Number(route[1]), account));
            if (!order) {
                (await sendJson(response, 404, { error: 'Purchase request not found.' }));
                return true;
            }
            const current = (await detail(order));
            if (action === 'items') {
                if (!['Requested', 'Invoiced'].includes(order.status)) {
                    (await sendJson(response, 409, { error: 'Items can be edited before the order is dispatched.' }));
                    return true;
                }
                if ((await database.prepare('SELECT id FROM customer_purchase_invoices WHERE purchase_order_id=? AND customer_account_id=? AND source_id IS NOT NULL').get(order.id, order.customer_account_id))) {
                    (await sendJson(response, 409, { error: 'Items are locked because a purchase invoice has been saved for received or issued goods.' }));
                    return true;
                }
                if (!Array.isArray(body.lines) || body.lines.length > current.lines.length)
                    throw new Error('Submit the items remaining in this purchase request.');
                if (!Array.isArray(body.originalLines) || body.originalLines.length !== current.lines.length || current.lines.some((line, index) => {
                    const original = body.originalLines[index];
                    return !original || original.id !== line.id || original.quantity !== line.quantity
                        || (original.rate !== undefined && original.rate !== line.rate)
                        || (original.taxPercent !== undefined && original.taxPercent !== line.taxPercent);
                })) {
                    (await sendJson(response, 409, { error: 'This request has changed. Close it and reopen Review request before editing.' }));
                    return true;
                }
                const used = new Set();
                let itemAmount = 0, taxAmount = 0;
                const lines = body.lines.map(line => {
                    const existing = current.lines.find(item => item.id === Number(line.id));
                    const quantity = Number(line.quantity);
                    if (!existing || used.has(existing.id) || !Number.isFinite(quantity) || quantity <= 0)
                        throw new Error('Enter a quantity greater than zero for every item, or delete the item.');
                    const rate = Number(line.rate ?? existing.rate), taxPercent = Number(line.taxPercent ?? existing.taxPercent);
                    if (!Number.isFinite(rate) || rate < 0 || !Number.isFinite(taxPercent) || taxPercent < 0 || taxPercent > 100)
                        throw new Error('Enter a rate of zero or greater and tax between 0 and 100 percent.');
                    used.add(existing.id);
                    const net = decimalMultiply(rate, quantity), tax = decimalDivide(decimalMultiply(net, taxPercent), 100);
                    itemAmount = decimalAdd(itemAmount, net);
                    taxAmount = decimalAdd(taxAmount, tax);
                    return { id: existing.id, rate, taxPercent, quantity, net, tax, amount: decimalAdd(net, tax) };
                });
                const discount = decimalDivide(decimalMultiply(itemAmount, order.discount_percent), 100);
                const net = decimalSubtract(itemAmount, discount), total = decimalAdd(net, taxAmount);
                const bill = lines.length ? decimalAdd(decimalAdd(total, order.transport), order.misc) : 0;
                if (![itemAmount, taxAmount, net, total, bill, ...lines.map(line => line.amount)].every(Number.isFinite))
                    throw new Error('The item amounts are too large.');
                (await database.exec('BEGIN IMMEDIATE'));
                try {
                    const invoice = (await database.prepare('SELECT id FROM purchase_invoices WHERE purchase_order_id=?').get(order.id));
                    if (invoice)
                        (await database.prepare('DELETE FROM purchase_invoice_items WHERE invoice_id=?').run(invoice.id));
                    const update = database.prepare('UPDATE purchase_order_items SET rate=?,quantity=?,tax_percent=?,tax_name=?,net_amount=?,tax_amount=?,amount=? WHERE id=? AND purchase_order_id=?');
                    for (const line of lines)
                        (await update.run(line.rate, line.quantity, line.taxPercent, 'GST @ ' + line.taxPercent + '%', line.net, line.tax, line.amount, line.id, order.id));
                    const remove = database.prepare('DELETE FROM purchase_order_items WHERE id=? AND purchase_order_id=?');
                    for (const line of current.lines)
                        if (!used.has(line.id))
                            (await remove.run(line.id, order.id));
                    (await database.prepare(`UPDATE purchase_orders SET item_amount=?,discount_amount=?,net_amount=?,tax_amount=?,total_amount=?,bill_amount=?,status=?,transport=?,misc=? WHERE id=?`)
                        .run(itemAmount, discount, net, taxAmount, total, bill, lines.length ? order.status : 'Cancelled', lines.length ? order.transport : 0, lines.length ? order.misc : 0, order.id));
                    if (invoice) {
                        (await database.prepare(`INSERT INTO purchase_invoice_items(invoice_id,purchase_order_item_id,store_name,item_id,unit,rate,received_quantity,net_amount,tax_name,tax_percent,tax_amount,amount)
              SELECT ?,id,store_name,item_id,unit,rate,quantity,net_amount,tax_name,tax_percent,tax_amount,amount FROM purchase_order_items WHERE purchase_order_id=?`).run(invoice.id, order.id));
                        (await database.prepare(`UPDATE purchase_invoices SET item_amount=?,discount=?,net_amount=?,tax_amount=?,total_amount=?,bill_amount=?,transport=?,misc=? WHERE id=?`)
                            .run(itemAmount, discount, net, taxAmount, total, bill, lines.length ? order.transport : 0, lines.length ? order.misc : 0, invoice.id));
                        const updated = (await detail((await orderFor(order.id, account))));
                        const snapshot = { ...current.invoice,
                            lines: updated.lines.map(line => ({ ...line, receivedQuantity: line.quantity, netAmount: decimalMultiply(line.rate, line.quantity) })),
                            itemAmount, discount, netAmount: net, taxAmount, totalAmount: total, billAmount: bill,
                            transport: lines.length ? order.transport : 0, misc: lines.length ? order.misc : 0 };
                        (await database.prepare('UPDATE customer_purchase_invoices SET snapshot=? WHERE purchase_order_id=? AND customer_account_id=?')
                            .run(JSON.stringify(snapshot), order.id, order.customer_account_id));
                    }
                    (await database.exec('COMMIT'));
                }
                catch (error) {
                    (await database.exec('ROLLBACK'));
                    throw error;
                }
                (await sendJson(response, 200, (await detail((await orderFor(order.id, account))))));
                return true;
            }
            if (current.invoice) {
                (await sendJson(response, 200, current));
                return true;
            }
            if (order.status !== 'Requested') {
                (await sendJson(response, 409, { error: 'This order is unavailable for invoicing.' }));
                return true;
            }
            if (!validDate(body.invoiceDate))
                throw new Error('Enter a valid invoice date.');
            (await database.exec('BEGIN IMMEDIATE'));
            try {
                const next = (await database.nextNumber('purchase_invoices'));
                const invoiceNo = order.supplier_name.trim() + '-' + order.customer_name.trim() + '-' + String(next).padStart(6, '0');
                const reference = invoiceNo;
                (await database.prepare(`INSERT INTO purchase_invoices(invoice_no,supplier_invoice_no,invoice_date,property,purchase_order_id,supplier,received_by,login,item_amount,discount,net_amount,tax_amount,total_amount,transport,misc,bill_amount)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(invoiceNo, reference, body.invoiceDate, order.property, order.id, order.customer_name, account.name, account.username, order.item_amount, order.discount_amount, order.net_amount, order.tax_amount, order.total_amount, order.transport, order.misc, order.bill_amount));
                const invoiceId = (await database.prepare('SELECT id FROM purchase_invoices WHERE purchase_order_id=?').get(order.id)).id;
                (await database.prepare(`INSERT INTO purchase_invoice_items(invoice_id,purchase_order_item_id,store_name,item_id,unit,rate,received_quantity,net_amount,tax_name,tax_percent,tax_amount,amount)
          SELECT ?,id,store_name,item_id,unit,rate,quantity,net_amount,tax_name,tax_percent,tax_amount,amount FROM purchase_order_items WHERE purchase_order_id=?`).run(invoiceId, order.id));
                const snapshot = { invoiceNo: reference, supplierInvoiceNo: reference, invoiceDate: body.invoiceDate, purchaseOrderId: order.id, poNo: order.po_no,
                    property: order.customer_name, supplier: order.supplier_name, receivedBy: account.name, login: account.username,
                    lines: current.lines.map(line => ({ ...line, receivedQuantity: line.quantity, netAmount: decimalMultiply(line.rate, line.quantity) })),
                    itemAmount: order.item_amount, discount: order.discount_amount, netAmount: order.net_amount, taxAmount: order.tax_amount, totalAmount: order.total_amount,
                    transport: order.transport, misc: order.misc, billAmount: order.bill_amount };
                (await database.prepare('INSERT INTO customer_purchase_invoices(customer_account_id,purchase_order_id,invoice_no,snapshot) VALUES(?,?,?,?)')
                    .run(order.customer_account_id, order.id, invoiceNo, JSON.stringify(snapshot)));
                (await database.prepare("UPDATE purchase_orders SET status='Invoiced' WHERE id=?").run(order.id));
                (await database.exec('COMMIT'));
                (await sendJson(response, 201, (await detail((await orderFor(order.id, account))))));
            }
            catch (error) {
                (await database.exec('ROLLBACK'));
                throw error;
            }
        }
        catch (error) {
            (await sendJson(response, 400, { error: error.message || 'Could not complete this purchase request.' }));
        }
        return true;
    };
}
module.exports = { createOrderRequestHandler };
