const {queueConfirmation,autoCloseMatchingReceipt}=require('./invoice-confirmations');
const {decimalMultiply,decimalDivide,decimalAdd,decimalSubtract}=require('./database/decimal');
const { asyncMap, asyncFilter, asyncFind, asyncSome, asyncEvery, asyncForEach, asyncReduce } = require('./database/async-arrays');
async function customerOrderSource(database, orderId, customerId) {
    const order = (await database.prepare(`SELECT o.id,o.po_no AS poNo,o.property,o.status,o.customer_request AS customerRequest,o.discount_amount AS discountAmount,o.transport,o.misc,
    o.order_by AS receivedBy,o.payment_terms AS paymentMode,s.supplier_name AS supplier FROM purchase_orders o
    JOIN supplier_accounts a ON a.id=o.supplier_account_id JOIN supplier_master s ON s.id=a.supplier_id
    WHERE o.id=? AND o.customer_account_id=?`).get(orderId, customerId));
    if (!order)
        return null;
    const change = (await database.prepare('SELECT snapshot,deleted FROM customer_purchase_order_changes WHERE customer_account_id=? AND purchase_order_id=?').get(customerId, orderId));
    if (change?.deleted)
        return null;
    order.lines = (await database.prepare(`SELECT l.id,l.store_name AS storeName,l.item_id AS itemId,i.item_name AS itemName,l.unit,l.rate,
    l.quantity,l.net_amount AS netAmount,l.tax_name AS taxName,l.tax_percent AS taxPercent,l.tax_amount AS taxAmount,l.amount
    FROM purchase_order_items l JOIN global_items i ON i.id=l.item_id WHERE l.purchase_order_id=? ORDER BY l.id`).all(orderId));
    if (change?.snapshot) {
        const copy = JSON.parse(change.snapshot);
        Object.assign(order, { lines: copy.lines, discountAmount: copy.discountAmount, transport: copy.transport, misc: copy.misc });
    }
    return order;
}
async function supplierInvoiceSnapshot(database, orderId) {
    const invoice = (await database.prepare(`SELECT bill.id, bill.invoice_no AS invoiceNo, bill.supplier_invoice_no AS supplierInvoiceNo,
    bill.invoice_date AS invoiceDate, orders.id AS purchaseOrderId, orders.po_no AS poNo, orders.property,
    supplier.supplier_name AS supplier, bill.received_by AS receivedBy, bill.login, orders.payment_terms AS paymentMode,
    bill.item_amount AS itemAmount, bill.discount, bill.net_amount AS netAmount, bill.tax_amount AS taxAmount,
    bill.total_amount AS totalAmount, bill.transport, bill.misc, bill.bill_amount AS billAmount
    FROM purchase_invoices AS bill JOIN purchase_orders AS orders ON orders.id=bill.purchase_order_id
    JOIN supplier_accounts AS account ON account.id=orders.supplier_account_id
    JOIN supplier_master AS supplier ON supplier.id=account.supplier_id WHERE orders.id=?`).get(orderId));
    if (!invoice)
        return null;
    const { id, ...snapshot } = invoice;
    snapshot.lines = (await database.prepare(`SELECT line.purchase_order_item_id AS id, line.store_name AS storeName,
    line.item_id AS itemId, item.item_name AS itemName, line.unit, line.rate,
    line.received_quantity AS quantity, line.received_quantity AS receivedQuantity, line.net_amount AS netAmount,
    line.tax_name AS taxName, line.tax_percent AS taxPercent, line.tax_amount AS taxAmount, line.amount
    FROM purchase_invoice_items AS line JOIN global_items AS item ON item.id=line.item_id
    WHERE line.invoice_id=? ORDER BY line.id`).all(id));
    return { ...snapshot, customerSaved: false };
}
function createCustomerInvoiceHandler(database, readJson, sendJson) {
    return async function handleCustomerInvoices(request, response, pathname) {
        if (request.account?.role !== 'customer' || !/^\/api\/purchase-invoices(?:\/\d+)?$/.test(pathname))
            return false;
        const customerId = request.account.id;
        const route = pathname.match(/\/(\d+)$/);
        if (request.method === 'DELETE' && route) {
            if(await database.prepare("SELECT id FROM invoice_confirmations WHERE customer_invoice_id=? AND customer_account_id=? AND status='Closed'").get(Number(route[1]),customerId)){await sendJson(response,409,{error:'This invoice has been confirmed and closed by the supplier.'});return true;}
            (await database.exec('BEGIN IMMEDIATE'));
            try {
                const row = (await database.prepare(`SELECT invoice.id, invoice.purchase_order_id AS orderId, invoice.snapshot,
          orders.customer_request AS customerRequest, orders.dispatched_at AS dispatchedAt, orders.status
          FROM customer_purchase_invoices AS invoice LEFT JOIN purchase_orders AS orders ON orders.id=invoice.purchase_order_id
          WHERE invoice.id=? AND invoice.customer_account_id=?`).get(Number(route[1]), customerId));
                const invoice = row && JSON.parse(row.snapshot);
                if (!invoice || !(invoice.customerSaved ?? invoice.login === request.account.username)) {
                    (await database.exec('ROLLBACK'));
                    (await sendJson(response, 404, { error: 'Saved purchase invoice not found.' }));
                    return true;
                }
                const supplierInvoice = !invoice.sourceId && row.customerRequest && (await supplierInvoiceSnapshot(database, row.orderId));
                if (supplierInvoice) {
                    (await database.prepare('UPDATE customer_purchase_invoices SET snapshot=? WHERE id=?').run(JSON.stringify(supplierInvoice), row.id));
                }
                else {
                    (await database.prepare('DELETE FROM customer_purchase_invoices WHERE id=?').run(row.id));
                }
                if (['Closed','Awaiting Supplier Confirmation','Awaiting Remaining Invoices'].includes(row.status)) {
                    const otherPending=await database.prepare("SELECT id FROM invoice_confirmations WHERE purchase_order_id=? AND status<>'Closed' LIMIT 1").get(row.orderId);
                    const status = otherPending?'Awaiting Supplier Confirmation':row.customerRequest ? (row.dispatchedAt ? 'Dispatched' : 'Invoiced') : (['Closed','Awaiting Supplier Confirmation'].includes(invoice.previousOrderStatus)?'Open':invoice.previousOrderStatus || 'Open');
                    (await database.prepare('UPDATE purchase_orders SET status=? WHERE id=? AND customer_account_id=?').run(status, row.orderId, customerId));
                    (await database.prepare("UPDATE customer_purchase_order_changes SET snapshot=jsonb_set(snapshot::jsonb,'{status}',to_jsonb(?::text))::text WHERE purchase_order_id=? AND customer_account_id=? AND snapshot IS NOT NULL")
                        .run(status, row.orderId, customerId));
                }
                (await database.exec('COMMIT'));
                (await sendJson(response, 200, { deleted: true }));
            }
            catch (error) {
                (await database.exec('ROLLBACK'));
                (await sendJson(response, 500, { error: 'Could not delete the purchase invoice.' }));
            }
            return true;
        }
        if (request.method === 'GET') {
            const select = `SELECT invoice.id, invoice.snapshot, orders.payment_terms AS paymentMode,
        (SELECT supplier_invoice.invoice_date FROM purchase_invoices AS supplier_invoice
          WHERE supplier_invoice.purchase_order_id = invoice.purchase_order_id
          ORDER BY supplier_invoice.id DESC LIMIT 1) AS supplierInvoiceDate
        FROM customer_purchase_invoices AS invoice
        LEFT JOIN purchase_orders AS orders ON orders.id = invoice.purchase_order_id
        WHERE invoice.customer_account_id = ?`;
            const details = row => {
                const invoice = JSON.parse(row.snapshot);
                return { ...invoice, id: row.id, paymentMode: invoice.paymentMode || row.paymentMode,
                    supplierInvoiceDate: invoice.supplierInvoiceDate || row.supplierInvoiceDate };
            };
            if (route) {
                const row = (await database.prepare(select + ' AND invoice.id=?').get(customerId, Number(route[1])));
                if (!row) {
                    (await sendJson(response, 404, { error: 'Purchase invoice not found.' }));
                    return true;
                }
                (await sendJson(response, 200, details(row)));
                return true;
            }
            const invoices = (await database.prepare(select + ' ORDER BY invoice.id DESC').all(customerId));
            (await sendJson(response, 200, invoices.map(row => {
                const invoice = details(row);
                return { ...invoice, customerSaved: invoice.customerSaved ?? invoice.login === request.account.username };
            }).filter(invoice=>invoice.customerSaved)));
            return true;
        }
        if (request.method !== 'POST' || route)
            return false;
        try {
            const payload = await readJson(request);
            let orderId = Number(payload.purchaseOrderId);
            let reference;
            if (payload.grnId != null || payload.directIssueId != null) {
                if (payload.grnId != null && payload.directIssueId != null) {
                    (await sendJson(response, 400, { error: 'Select one Goods Received Note or Direct Issue.' }));
                    return true;
                }
                const isGrn = payload.grnId != null;
                const sourceId = Number(isGrn ? payload.grnId : payload.directIssueId);
                const table = isGrn ? 'goods_received_notes' : 'direct_issues';
                const number = isGrn ? 'grn_no' : 'di_no';
                const record = Number.isSafeInteger(sourceId) && sourceId > 0 && (await database.prepare(`
          SELECT source.purchase_order_id AS orderId, source.${number} AS sourceNo
          FROM ${table} AS source JOIN purchase_orders AS orders ON orders.id=source.purchase_order_id
          WHERE source.id=? AND orders.customer_account_id=?`).get(sourceId, customerId));
                if (!record || (payload.purchaseOrderId != null && record.orderId !== orderId)) {
                    (await sendJson(response, 400, { error: 'Select a Goods Received Note or Direct Issue for this purchase order.' }));
                    return true;
                }
                orderId = record.orderId;
                reference = { sourceType: isGrn ? 'GRN' : 'Direct Issue', sourceId, sourceNo: record.sourceNo };
            }
            const source = (await customerOrderSource(database, orderId, customerId));
            const originalOrderLines=source?.lines.map(line=>({...line}));
            if(source?.customerRequest&&!reference){
                const documents=await database.prepare("SELECT id,grn_no AS number,'GRN' AS type FROM goods_received_notes WHERE purchase_order_id=? UNION ALL SELECT id,di_no,'Direct Issue' FROM direct_issues WHERE purchase_order_id=?").all(orderId,orderId);
                if(documents.length!==1){await sendJson(response,409,{error:'Select the actual GRN / Direct Issue before saving a received invoice.'});return true;}
                reference={sourceType:documents[0].type,sourceId:documents[0].id,sourceNo:documents[0].number};
            }
            const existing = reference
                ? (await database.prepare('SELECT id,snapshot FROM customer_purchase_invoices WHERE customer_account_id=? AND source_type=? AND source_id=?').get(customerId, reference.sourceType, reference.sourceId)) : (await database.prepare('SELECT id,snapshot FROM customer_purchase_invoices WHERE customer_account_id=? AND purchase_order_id=? AND source_id IS NULL').get(customerId, orderId));
            if (reference && existing) {
                (await sendJson(response, 200, { id: existing.id, invoiceNo: JSON.parse(existing.snapshot).invoiceNo }));
                return true;
            }
            if (!reference && (await database.prepare('SELECT id FROM customer_purchase_invoices WHERE customer_account_id=? AND purchase_order_id=? AND source_id IS NOT NULL').get(customerId, orderId))) {
                (await sendJson(response, 409, { error: 'Save a separate invoice for the remaining Goods Received Note or Direct Issue.' }));
                return true;
            }
            if (!reference && source?.customerRequest && source.status === 'Closed' && existing && JSON.parse(existing.snapshot).customerSaved) {
                (await sendJson(response, 200, { id: existing.id, invoiceNo: JSON.parse(existing.snapshot).invoiceNo }));
                return true;
            }
            if (source?.customerRequest && !['Invoiced', 'Dispatched','Awaiting Supplier Confirmation','Awaiting Remaining Invoices', ...(reference ? ['Closed'] : [])].includes(source.status)) {
                (await sendJson(response, 409, { error: 'Select an invoiced or dispatched purchase order to save its purchase invoice.' }));
                return true;
            }
            const invoiceDate = String(payload.invoiceDate || '').trim();
            if (!source || !source.lines.length || !invoiceDate || Number.isNaN(Date.parse(invoiceDate))) {
                (await sendJson(response, 400, { error: 'Select a purchase order with items and enter a valid invoice date.' }));
                return true;
            }
            if (reference) {
                const whole = (await database.prepare('SELECT snapshot FROM customer_purchase_invoices WHERE customer_account_id=? AND purchase_order_id=? AND source_id IS NULL').get(customerId, orderId));
                if (whole && (JSON.parse(whole.snapshot).customerSaved ?? JSON.parse(whole.snapshot).login === request.account.username)) {
                    (await sendJson(response, 409, { error: 'A saved invoice already covers this entire purchase order.' }));
                    return true;
                }
                const isGrn = reference.sourceType === 'GRN';
                const table = isGrn ? 'goods_received_note_items' : 'direct_issue_items', key = isGrn ? 'grn_id' : 'direct_issue_id', quantity = isGrn ? 'received_quantity' : 'issue_quantity';
                source.lines = (await database.prepare(`SELECT l.purchase_order_item_id AS id,l.store_name AS storeName,l.item_id AS itemId,i.item_name AS itemName,l.unit,l.rate,
          l.order_quantity AS orderQuantity,l.${quantity} AS quantity,l.net_amount AS netAmount,l.tax_name AS taxName,l.tax_percent AS taxPercent,l.tax_amount AS taxAmount,l.amount
          FROM ${table} l JOIN global_items i ON i.id=l.item_id WHERE l.${key}=? AND l.${quantity}>0 ORDER BY l.id`).all(reference.sourceId));
                if (!source.lines.length) {
                    (await sendJson(response, 400, { error: 'The selected document has no received or issued items to invoice.' }));
                    return true;
                }
                const document = (await database.prepare(`SELECT * FROM ${isGrn ? 'goods_received_notes' : 'direct_issues'} WHERE id=?`).get(reference.sourceId));
                source.discountAmount = document.discount || 0;
                source.transport = document.transport || 0;
                source.misc = document.misc || 0;
            }
            if (existing && !source.customerRequest) {
                (await sendJson(response, 409, { error: 'A purchase invoice has already been saved for this purchase order.' }));
                return true;
            }
            const discount = Number(payload.discount ?? source.discountAmount ?? 0), transport = Number(payload.transport ?? source.transport ?? 0), misc = Number(payload.misc ?? source.misc ?? 0);
            const lines = source.lines.map(line => ({ ...line, orderQuantity: Number(line.orderQuantity ?? line.quantity), receivedQuantity: Number(line.quantity) }));
            const itemAmount = lines.reduce((sum, line) => decimalAdd(sum, Number(line.netAmount)), 0), taxAmount = lines.reduce((sum, line) => decimalAdd(sum, Number(line.taxAmount)), 0);
            if (![discount, transport, misc, itemAmount, taxAmount].every(Number.isFinite) || discount < 0 || discount > itemAmount || transport < 0 || misc < 0) {
                (await sendJson(response, 400, { error: 'Enter valid discount, transport, and miscellaneous amounts.' }));
                return true;
            }
            const netAmount = decimalSubtract(itemAmount, discount), totalAmount = decimalAdd(netAmount, taxAmount), billAmount = decimalAdd(decimalAdd(totalAmount, transport), misc);
            if (!Number.isFinite(billAmount)) {
                (await sendJson(response, 400, { error: 'The invoice amount is too large.' }));
                return true;
            }
            (await database.exec('BEGIN'));
            try {
                const next = (await database.nextNumber('customer_purchase_invoices'));
                const previous = existing ? JSON.parse(existing.snapshot) : null;
                let serial = next;
                let invoiceNo = previous?.invoiceNo;
                if (!invoiceNo) {
                    const prefix = source.customerRequest ? source.supplier + '-' + request.account.name + '-R-' : 'PI-';
                    invoiceNo = prefix + String(serial).padStart(source.customerRequest ? 6 : 4, '0');
                    while ((await database.prepare('SELECT id FROM customer_purchase_invoices WHERE invoice_no=?').get(invoiceNo))) {
                        serial++;
                        invoiceNo = prefix + String(serial).padStart(source.customerRequest ? 6 : 4, '0');
                    }
                }
                const snapshot = { invoiceNo, invoiceDate, purchaseOrderId: orderId, poNo: source.poNo, property: source.property, supplier: source.supplier,
                    supplierInvoiceNo: String(previous?.supplierInvoiceNo || payload.supplierInvoiceNo || (await supplierInvoiceSnapshot(database, orderId))?.supplierInvoiceNo || source.poNo).trim(), receivedBy: source.receivedBy, login: request.account.username,
                    ...reference, paymentMode: source.paymentMode, previousOrderStatus: source.status, itemAmount, discount, netAmount, taxAmount, totalAmount, transport, misc, billAmount, lines, customerSaved: true };
                let id;
                if (existing) {
                    (await database.prepare('UPDATE customer_purchase_invoices SET snapshot=? WHERE id=? AND customer_account_id=?').run(JSON.stringify(snapshot), existing.id, customerId));
                    id = existing.id;
                }
                else {
                    const result = (await database.prepare('INSERT INTO customer_purchase_invoices(customer_account_id,purchase_order_id,invoice_no,snapshot,source_type,source_id) VALUES(?,?,?,?,?,?)').run(customerId, orderId, invoiceNo, JSON.stringify(snapshot), reference?.sourceType || null, reference?.sourceId || null));
                    id = Number(result.lastInsertRowid);
                }
                const needsConfirmation=reference&&await queueConfirmation(database,id,originalOrderLines);
                const saved = (await database.prepare('SELECT snapshot FROM customer_purchase_invoices WHERE customer_account_id=? AND purchase_order_id=? AND source_id IS NOT NULL').all(customerId, orderId));
                const billed = new Map();
                saved.forEach(row => JSON.parse(row.snapshot).lines.forEach(line => billed.set(Number(line.id), (billed.get(Number(line.id)) || 0) + Number(line.receivedQuantity))));
                const complete = !reference || (await customerOrderSource(database, orderId, customerId)).lines.every(line => (billed.get(Number(line.id)) || 0) + 1e-8 >= Number(line.quantity));
                const status = needsConfirmation?needsConfirmation:complete ? 'Closed' : ((await database.prepare('SELECT dispatched_at FROM purchase_orders WHERE id=?').get(orderId)).dispatched_at ? 'Dispatched' : source.customerRequest ? 'Invoiced' : 'Open');
                (await database.prepare('UPDATE purchase_orders SET status=? WHERE id=? AND customer_account_id=?').run(status, orderId, customerId));
                (await database.prepare("UPDATE customer_purchase_order_changes SET snapshot=jsonb_set(snapshot::jsonb,'{status}',to_jsonb(?::text))::text WHERE purchase_order_id=? AND customer_account_id=? AND snapshot IS NOT NULL").run(status, orderId, customerId));
                if(needsConfirmation)await autoCloseMatchingReceipt(database,orderId,customerId);
                (await database.exec('COMMIT'));
                (await sendJson(response, existing ? 200 : 201, { id, invoiceNo }));
            }
            catch (error) {
                (await database.exec('ROLLBACK'));
                throw error;
            }
        }
        catch (error) {
            (await sendJson(response, 400, { error: error.message || 'Could not save the purchase invoice.' }));
        }
        return true;
    };
}
module.exports = { createCustomerInvoiceHandler };
