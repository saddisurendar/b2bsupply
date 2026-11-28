const { asyncMap, asyncFilter, asyncFind, asyncSome, asyncEvery, asyncForEach, asyncReduce } = require('../database/async-arrays');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
test('suppliers send orders to registered customers with account isolation', async () => {
    const { server, db: database } = await require('./postgres-helper').testApplication();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const prefix = '/api/supplier-portal';
    async function request(route, method = 'GET', body, cookie) {
        const response = await fetch(base + route, {
            method, redirect: 'manual',
            headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
            body: body ? JSON.stringify(body) : undefined
        });
        return {
            status: response.status,
            data: response.headers.get('content-type')?.includes('application/json') ? await response.json() : await response.text(),
            location: response.headers.get('location'), cookie: response.headers.get('set-cookie')
        };
    }
    async function register(role, name) {
        const password = crypto.randomBytes(20).toString('hex');
        const registration = await request(prefix + '/register', 'POST', { role, businessName: name, username: name, password, confirmPassword: password });
        assert.equal(registration.status, 201, JSON.stringify(registration));
        const login = await request(prefix + '/login', 'POST', { username: name, password });
        assert.equal(login.status, 200);
        assert.equal(login.data.role, role);
        return { cookie: login.cookie.split(';')[0], id: (await database.prepare('SELECT id FROM supplier_accounts WHERE username=?').get(name)).id };
    }
    try {
        const supplier = await register('supplier', 'supplier-one');
        const otherSupplier = await register('supplier', 'supplier-two');
        const customer = await register('customer', 'customer-one');
        const otherCustomer = await register('customer', 'customer-two');
        assert.equal((await request(prefix+'/order-options','GET',null,supplier.cookie)).data.customers.length,0);
        for(const buyer of [customer,otherCustomer]){
          const contact=await database.prepare('INSERT INTO supplier_master(supplier_name,owner_account_id) VALUES(?,?)').run('Supplier contact',buyer.id);
          await database.prepare("INSERT INTO supplier_connections(customer_account_id,supplier_master_id,supplier_account_id,status) VALUES(?,?,?,'Active')").run(buyer.id,contact.lastInsertRowid,supplier.id);
        }
        assert.equal((await request(prefix + '/dashboard')).status, 401);
        assert.equal((await request(prefix + '/order-options', 'GET', null, customer.cookie)).status, 403);
        await database.prepare('UPDATE global_items SET owner_account_id=?').run(supplier.id);
        const options = await request(prefix + '/order-options', 'GET', null, supplier.cookie);
        assert.equal(options.data.customers.length, 2);
        assert(options.data.customers.every(row => row.id !== supplier.id));
        const order = {
            requestId: crypto.randomBytes(16).toString('hex'), customerId: customer.id, date: '2026-11-15',
            discountPercent: 10, transport: 5, misc: 2,
            lines: [{ itemId: 1, rate: 100, quantity: 2, taxPercent: 5, taxName: 'GST @ 5%' }]
        };
        const sent = await request(prefix + '/orders', 'POST', order, supplier.cookie);
        assert.equal(sent.status, 201, JSON.stringify(sent));
        assert.equal(sent.data.billAmount, 197);
        assert.equal((await request(prefix + '/orders', 'POST', order, supplier.cookie)).status, 200);
        assert.equal((await database.prepare('SELECT COUNT(*) AS count FROM purchase_orders').get()).count, 1);
        for (const user of [supplier, customer]) {
            const dashboard = await request(prefix + '/dashboard', 'GET', null, user.cookie);
            assert.equal(dashboard.data.orders.length, 1);
            assert.equal(dashboard.data.orders[0].supplierName, 'supplier-one');
            assert.equal(dashboard.data.orders[0].customerName, 'customer-one');
            const detail = await request(prefix + '/orders/' + sent.data.id, 'GET', null, user.cookie);
            assert.equal(detail.status, 200);
            assert.equal(detail.data.lines[0].quantity, 2);
            assert.equal(detail.data.amount, 197);
        }
        for (const user of [otherSupplier, otherCustomer]) {
            assert.equal((await request(prefix + '/dashboard', 'GET', null, user.cookie)).data.orders.length, 0);
            assert.equal((await request(prefix + '/orders/' + sent.data.id, 'GET', null, user.cookie)).status, 404);
        }
        assert.equal((await request(prefix + '/orders', 'POST', order, customer.cookie)).status, 403);
        assert.equal((await request(prefix + '/orders', 'POST', { ...order, requestId: crypto.randomBytes(16).toString('hex'), customerId: otherSupplier.id }, supplier.cookie)).status, 400);
        const invalidOrder = { ...order, requestId: crypto.randomBytes(16).toString('hex'), lines: [{ itemId: 1, rate: 100, quantity: -2, taxPercent: 5 }] };
        assert.equal((await request(prefix + '/orders', 'POST', invalidOrder, supplier.cookie)).status, 400);
        assert.equal((await database.prepare('SELECT COUNT(*) AS count FROM purchase_orders').get()).count, 1);
        assert.equal((await request('/api/purchase-orders')).status, 401);
        assert.equal((await request('/staff')).location, '/dashboard');
        assert.equal((await request('/customer-dashboard')).location, '/login');
        const legacy = (await database.prepare("INSERT INTO purchase_orders(po_no,po_date,property,supplier,order_by,supplier_account_id) VALUES('LEGACY-1','2026-11-14','Business','Old Customer','Supplier',?)").run(supplier.id));
        server.persistPurchaseOrderItems(legacy.lastInsertRowid, { lines: order.lines.map(line => ({ ...line, storeName: 'FOOD STORE' })) });
        const legacyId = Number(legacy.lastInsertRowid);
        assert.equal((await request(prefix + '/dashboard', 'GET', null, customer.cookie)).data.orders.length, 1);
        assert.equal((await request(prefix + '/orders/' + legacyId + '/send', 'POST', { customerId: customer.id }, otherSupplier.cookie)).status, 404);
        assert.equal((await request(prefix + '/orders/' + legacyId + '/send', 'POST', { customerId: customer.id }, customer.cookie)).status, 403);
        assert.equal((await request(prefix + '/orders/' + legacyId + '/send', 'POST', { customerId: customer.id }, supplier.cookie)).status, 200);
        const grnPath = '/api/goods-received-notes';
        async function receiptFor(orderId, receivedQuantity) {
            const detail = await request('/api/purchase-orders/' + orderId, 'GET', null, customer.cookie);
            return {
                purchaseOrderId: orderId, grnDate: '2026-11-15T12:00', property: detail.data.property,
                supplier: detail.data.supplier, receivedBy: 'Receiver',
                lines: [{ purchaseOrderItemId: detail.data.lines[0].id, receivedQuantity }]
            };
        }
        async function stock(cookie) {
            const result = await request('/api/indent-items', 'GET', null, cookie);
            assert.equal(result.status, 200, JSON.stringify(result));
            return result.data.items.find(item => item.id === 1)?.currentStock ?? 0;
        }
        const receipt = await receiptFor(sent.data.id, 1.25);
        const pendingPath = grnPath + '/pending/' + sent.data.id;
        assert.equal((await request(pendingPath, 'DELETE', null, otherCustomer.cookie)).status, 403);
        assert.equal((await request(pendingPath, 'DELETE', null, customer.cookie)).status, 200);
        const listedForCustomer = (await request('/api/purchase-orders', 'GET', null, customer.cookie)).data;
        const listedForSupplier = (await request('/api/purchase-orders', 'GET', null, supplier.cookie)).data;
        assert.equal(listedForCustomer.find(order => order.id === sent.data.id).pendingGrnDismissed, 1);
        assert.equal(listedForSupplier.find(order => order.id === sent.data.id).pendingGrnDismissed, 0);
        assert.equal((await request('/api/indent-items')).status, 401);
        assert.equal(await stock(customer.cookie), 0);
        assert.equal((await request(grnPath, 'POST', receipt, otherCustomer.cookie)).status, 400);
        const firstGrn = await request(grnPath, 'POST', receipt, customer.cookie);
        assert.equal(firstGrn.status, 201, JSON.stringify(firstGrn));
        assert.equal((await request(pendingPath, 'DELETE', null, customer.cookie)).status, 409);
        assert.equal(await stock(customer.cookie), 0);
        const stockInvoice = await request('/api/purchase-invoices', 'POST', {
            purchaseOrderId: sent.data.id, invoiceDate: '2026-11-15T13:00'
        }, customer.cookie);
        assert.equal(stockInvoice.status, 201, JSON.stringify(stockInvoice));
        assert.equal(await stock(customer.cookie), 1.25);
        assert(!(await request('/api/global-items','GET',null,customer.cookie)).data.some(item=>item.id===1));
        const foreignCatalogStore=await request('/api/stores','POST',{name:'Other buyer category'},otherCustomer.cookie);
        assert.equal(foreignCatalogStore.status,201);
        assert.equal((await request('/api/store-indents','POST',{indentDate:'2026-11-21T10:30:00',department:'Kitchen',orderedBy:'Other buyer',lines:[{storeId:foreignCatalogStore.data.id,itemId:1,quantity:1,rate:100}]},otherCustomer.cookie)).status,400);
        assert.equal(await stock(otherCustomer.cookie), 0);
        const store = await request('/api/stores', 'POST', { name: 'Food Store' }, customer.cookie);
        assert.equal(store.status, 201);
        const indentPath = '/api/store-indents';
        const indentInput = {
            indentDate: '2026-11-21T10:30:00', referenceNo: 'KITCHEN-1', department: 'MAIN KITCHEN', orderedBy: 'Buyer',
            lines: [{ storeId: store.data.id, itemId: 1, quantity: 0.5, rate: 100, currentStock: 999, remarks: 'For lunch' }]
        };
        const invalidIndent = { ...indentInput, lines: [...indentInput.lines, { ...indentInput.lines[0], quantity: 0 }] };
        assert.equal((await request(indentPath, 'POST', invalidIndent, customer.cookie)).status, 400);
        const duplicateIndent = { ...indentInput, lines: [...indentInput.lines, indentInput.lines[0]] };
        assert.equal((await request(indentPath, 'POST', duplicateIndent, customer.cookie)).status, 400);
        assert.equal((await request(indentPath, 'GET', null, customer.cookie)).data.indents.length, 0);
        const indent = await request(indentPath, 'POST', indentInput, customer.cookie);
        assert.equal(indent.status, 201, JSON.stringify(indent));
        const indents = (await request(indentPath, 'GET', null, customer.cookie)).data.indents;
        assert.equal(indents[0].total, 50);
        assert.equal(indents[0].referenceNo, 'KITCHEN-1');
        const indentDetailPath = indentPath + '/' + indent.data.id;
        assert.equal((await request(indentDetailPath, 'PUT', indentInput, otherCustomer.cookie)).status, 400);
        await database.prepare('UPDATE global_items SET owner_account_id=? WHERE id=2').run(customer.id);
        const editedIndent = { ...indentInput, lines: [
                { ...indentInput.lines[0], remarks: 'Updated for lunch' },
                { ...indentInput.lines[0], itemId: 2 }
            ] };
        assert.equal((await request(indentDetailPath, 'PUT', editedIndent, customer.cookie)).status, 200);
        assert.equal((await request(indentDetailPath, 'PUT', duplicateIndent, customer.cookie)).status, 400);
        const indentDetail = (await request(indentDetailPath, 'GET', null, customer.cookie)).data;
        assert.equal(indentDetail.lines[0].currentStock, 1.25);
        assert.equal(indentDetail.lines[0].availableStock, 1.25);
        assert.equal(await stock(customer.cookie), 1.25);
        assert.equal(indentDetail.lines[0].remarks, 'Updated for lunch');
        assert.equal((await request(indentDetailPath, 'GET', null, otherCustomer.cookie)).status, 404);
        assert.equal(indents[0].issueId, null);
        const issuePath = indentDetailPath + '/issue';
        assert.equal(indentDetail.lines[1].availableStock, 0);
        const storeIssueInput = { issueDate: '2026-11-21T11:00', lines: [
                { id: indentDetail.lines[0].id, quantity: 0.25 }, { id: indentDetail.lines[1].id, quantity: 0 }
            ] };
        assert.equal((await request(issuePath, 'POST', storeIssueInput, otherCustomer.cookie)).status, 404);
        assert.equal((await request(issuePath, 'POST', {
            ...storeIssueInput, lines: [{ ...storeIssueInput.lines[0], quantity: 1 }, storeIssueInput.lines[1]]
        }, customer.cookie)).status, 400);
        const noStock = await request(issuePath, 'POST', {
            ...storeIssueInput, lines: [storeIssueInput.lines[0], { ...storeIssueInput.lines[1], quantity: 0.25 }]
        }, customer.cookie);
        assert.equal(noStock.status, 409);
        assert.match(noStock.data.error, /No stock available/);
        assert.equal(await stock(customer.cookie), 1.25);
        const storeIssue = await request(issuePath, 'POST', storeIssueInput, customer.cookie);
        assert.equal(storeIssue.status, 201, JSON.stringify(storeIssue));
        const savedIssue = (await request(indentDetailPath, 'GET', null, customer.cookie)).data;
        assert.equal(savedIssue.issueId, storeIssue.data.id);
        assert.equal(savedIssue.lines[0].issueQuantity, 0.25);
        assert.equal(savedIssue.lines[1].issueQuantity, null);
        assert.equal((await request(indentDetailPath, 'PUT', indentInput, customer.cookie)).status, 409);
        assert.equal((await request(issuePath, 'POST', storeIssueInput, customer.cookie)).status, 409);
        assert.equal(await stock(customer.cookie), 1);
        assert.equal(await stock(otherCustomer.cookie), 0);
        assert.equal((await request(issuePath, 'DELETE', null, otherCustomer.cookie)).status, 404);
        assert.equal((await request(issuePath, 'DELETE', null, customer.cookie)).status, 200);
        assert.equal(await stock(customer.cookie), 1.25);
        assert.equal((await request(indentDetailPath, 'GET', null, customer.cookie)).data.issueId, null);
        assert.equal((await request(issuePath, 'DELETE', null, customer.cookie)).status, 404);
        assert.equal((await request(issuePath, 'POST', storeIssueInput, customer.cookie)).status, 201);
        assert.equal(await stock(customer.cookie), 1);
        const issueBody = {
            ...receipt, diDate: receipt.grnDate, department: 'MAIN KITCHEN',
            lines: [{ purchaseOrderItemId: receipt.lines[0].purchaseOrderItemId, issueQuantity: 1 }]
        };
        assert.equal((await request('/api/direct-issues', 'POST', issueBody, otherCustomer.cookie)).status, 400);
        assert.equal((await request('/api/direct-issues', 'POST', issueBody, customer.cookie)).status, 409);
        assert.equal(await stock(customer.cookie), 1);
        const secondGrn = await request(grnPath, 'POST', await receiptFor(legacyId, 0.5), customer.cookie);
        assert.equal(secondGrn.status, 201, JSON.stringify(secondGrn));
        assert.equal(await stock(customer.cookie), 1);
        const firstGrnPath = grnPath + '/' + firstGrn.data.id;
        assert.equal((await request(firstGrnPath, 'DELETE', null, otherCustomer.cookie)).status, 403);
        receipt.lines[0].receivedQuantity = 1;
        assert.equal((await request(firstGrnPath, 'PUT', receipt, customer.cookie)).status, 409);
        assert.equal((await request(firstGrnPath, 'DELETE', null, customer.cookie)).status, 409);
        assert.equal((await request('/api/purchase-invoices/' + stockInvoice.data.id, 'DELETE', null, customer.cookie)).status, 200);
        assert.equal((await request(firstGrnPath, 'PUT', receipt, customer.cookie)).status, 200);
        assert.equal(await stock(customer.cookie), -0.25);
        assert.equal((await request(firstGrnPath, 'DELETE', null, customer.cookie)).status, 200);
        assert.equal(await stock(customer.cookie), -0.25);
        assert.equal((await request(grnPath + '/' + secondGrn.data.id, 'DELETE', null, customer.cookie)).status, 200);
        assert.equal(await stock(customer.cookie), -0.25);
        const issue = await request('/api/direct-issues', 'POST', issueBody, customer.cookie);
        assert.equal(issue.status, 201, JSON.stringify(issue));
        assert.equal((await request(grnPath, 'POST', receipt, customer.cookie)).status, 409);
        assert.equal((await request('/api/direct-issues/' + issue.data.id, 'DELETE', null, supplier.cookie)).status, 200);
        assert.equal((await request(prefix + '/dashboard', 'GET', null, customer.cookie)).data.orders.length, 2);
        assert.equal((await request(prefix + '/orders/' + legacyId + '/send', 'POST', { customerId: otherCustomer.id }, supplier.cookie)).status, 409);
        assert.equal((await request(prefix + '/orders/' + legacyId + '/send', 'POST', { customerId: customer.id }, supplier.cookie)).status, 200);
        const customDashboard = await request('/supplier-dashboard', 'GET', null, supplier.cookie);
        assert.equal(customDashboard.status, 200);
        assert(customDashboard.data.includes('id="stores-toggle"'));
        assert(customDashboard.data.includes('id="master-toggle"'));
        assert(customDashboard.data.includes('/dashboard-session.js'));
        assert.equal((await request('/supplier-dashboard')).location, '/login');
        assert.equal((await request('/supplier-dashboard', 'GET', null, customer.cookie)).location, '/customer-dashboard');
        const customerWorkspace = await request('/customer-dashboard', 'GET', null, customer.cookie);
        assert.equal(customerWorkspace.status, 200);
        assert(customerWorkspace.data.includes('id="stores-toggle"'));
        assert(customerWorkspace.data.includes('data-account-role="customer"'));
        assert.equal((await request('/api/purchase-orders', 'GET', null, customer.cookie)).data.length, 2);
        assert.equal((await request('/api/purchase-orders', 'GET', null, customer.cookie)).data[0].supplier, 'supplier-one');
        const master = await request('/api/global-items', 'POST', { name: 'Supplier Private Item', unit: 'Kg', price: 15, tax: 5 }, supplier.cookie);
        assert.equal(master.status, 201, JSON.stringify(master));
        assert((await request('/api/global-items', 'GET', null, supplier.cookie)).data.some(item => item.name === 'Supplier Private Item'));
        assert(!(await request('/api/global-items', 'GET', null, otherSupplier.cookie)).data.some(item => item.name === 'Supplier Private Item'));
        assert.equal((await request(prefix+'/order-options','GET',null,otherSupplier.cookie)).data.items.length,0);
        assert.equal((await request('/api/global-items/' + master.data.itemCode, 'DELETE', null, otherSupplier.cookie)).status, 403);
        const privateItem = (await request('/api/global-items', 'GET', null, supplier.cookie)).data.find(item => item.itemCode === master.data.itemCode);
        const localCustomer = await request('/api/suppliers', 'POST', { name: 'Local Customer', phone: '9000000000', gstNumber: 'TEST', address: 'Test address', paymentMode: 'Credit' }, supplier.cookie);
        assert.equal(localCustomer.status, 201, JSON.stringify(localCustomer));
        assert(!(await request('/api/suppliers', 'GET', null, otherSupplier.cookie)).data.some(row => row.id === localCustomer.data.id));
        assert.equal((await request('/api/supplier-item-groups/' + localCustomer.data.id, 'PUT', { itemIds: [privateItem.id] }, supplier.cookie)).status, 200);
        assert.equal((await request('/api/supplier-item-offers?supplierId=' + localCustomer.data.id, 'GET', null, supplier.cookie)).data.length, 1);
        assert.equal((await request('/api/supplier-item-offers?supplierId=' + localCustomer.data.id, 'GET', null, otherSupplier.cookie)).status, 403);
        const sharedPurchase = await request('/api/purchase-orders', 'POST', {
            poDate: '2026-11-22T12:00', property: 'Business', supplier: localCustomer.data.name,
            customerMasterId: localCustomer.data.id, orderBy: 'Buyer',
            lines: [{ itemId: 1, storeName: 'FOOD STORE', rate: 10, quantity: 1, taxPercent: 0 }]
        }, otherSupplier.cookie);
        assert.equal(sharedPurchase.status, 400, JSON.stringify(sharedPurchase));
        const category = await request('/api/categories', 'POST', { name: 'Private Category' }, supplier.cookie);
        assert.equal(category.status, 201);
        assert(!(await request('/api/categories', 'GET', null, otherSupplier.cookie)).data.some(row => row.id === category.data.id));
        const saved = await request('/api/purchase-orders', 'POST', {
            poDate: '2026-11-15T12:00', property: 'Business', supplier: 'customer-one', orderBy: 'Supplier',
            lines: order.lines.map(line => ({ ...line, storeName: 'FOOD STORE' }))
        }, supplier.cookie);
        assert.equal(saved.status, 201, JSON.stringify(saved));
        assert((await request('/api/purchase-orders', 'GET', null, supplier.cookie)).data.some(row => row.id === saved.data.id));
        assert(!(await request('/api/purchase-orders', 'GET', null, otherSupplier.cookie)).data.some(row => row.id === saved.data.id));
        assert.equal((await request('/api/purchase-orders/' + saved.data.id, 'GET', null, otherSupplier.cookie)).status, 403);
        assert((await request(prefix + '/dashboard', 'GET', null, customer.cookie)).data.orders.some(row => row.id === saved.data.id));
        const invoice = await request('/api/purchase-invoices', 'POST', { purchaseOrderId: saved.data.id, invoiceDate: '2026-11-15', supplierInvoiceNo: 'CUSTOM-CI' }, supplier.cookie);
        assert.equal(invoice.status, 201, JSON.stringify(invoice));
        const invoiceApi='/api/purchase-invoices/'+invoice.data.id;
        assert.equal((await request(invoiceApi,'GET',null,supplier.cookie)).data.hasGrn,0);
        await database.prepare("INSERT INTO goods_received_notes(grn_no,grn_date,property,purchase_order_id,supplier,received_by) VALUES('LOCK-GRN','2026-11-23','Buyer',?,'Supplier','Buyer')").run(saved.data.id);
        assert.equal((await request('/api/purchase-invoices','GET',null,supplier.cookie)).data.find(row=>row.id===invoice.data.id).hasGrn,1);
        assert.equal((await request(invoiceApi,'GET',null,supplier.cookie)).status,200);
        assert.equal((await request(invoiceApi,'PUT',{purchaseOrderId:saved.data.id,invoiceDate:'2026-11-23',supplierInvoiceNo:'Changed'},supplier.cookie)).status,409);
        assert.equal((await request(invoiceApi,'DELETE',null,supplier.cookie)).status,409);

        assert.equal((await request('/api/purchase-invoices', 'GET', null, otherSupplier.cookie)).data.length, 0);
        assert.equal((await request('/api/purchase-invoices', 'GET', null, customer.cookie)).data.length, 0);
        const purchaseOrder = await request('/api/purchase-orders/' + legacyId, 'GET', null, customer.cookie);
        const editedLines = purchaseOrder.data.lines.map(line => ({ ...line, quantity: 3, rate: 110, remarks: 'Updated by customer' }));
        assert.equal((await request('/api/purchase-orders/' + legacyId, 'PUT', { lines: editedLines }, otherCustomer.cookie)).status, 403);
        const updated = await request('/api/purchase-orders/' + legacyId, 'PUT', { lines: editedLines, customerAccountId: otherCustomer.id, supplier: 'Wrong customer' }, customer.cookie);
        assert.equal(updated.status, 200, JSON.stringify(updated));
        const supplierCopy = await request('/api/purchase-orders/' + legacyId, 'GET', null, supplier.cookie);
        assert.equal(supplierCopy.data.lines[0].quantity, 2);
        assert.equal(supplierCopy.data.billAmount, 210);
        const customerCopy = await request('/api/purchase-orders/' + legacyId, 'GET', null, customer.cookie);
        assert.equal(customerCopy.data.lines[0].quantity, 3);
        assert.equal(customerCopy.data.lines[0].remarks, 'Updated by customer');
        assert.equal(customerCopy.data.billAmount, 346.5);
        const customerInvoice = await request('/api/purchase-invoices', 'POST', { purchaseOrderId: legacyId, invoiceDate: '2026-11-15T12:00' }, customer.cookie);
        assert.equal(customerInvoice.status, 201, JSON.stringify(customerInvoice));
        const purchaseInvoices = await request('/api/purchase-invoices', 'GET', null, customer.cookie);
        assert.equal(purchaseInvoices.data.length, 1);
        assert.equal(purchaseInvoices.data[0].purchaseOrderId, legacyId);
        assert.equal(purchaseInvoices.data[0].billAmount, 346.5);
        assert.equal(purchaseInvoices.data[0].supplier, 'supplier-one');
        assert.equal(purchaseInvoices.data[0].login, 'customer-one');
        assert.equal((await request('/api/purchase-orders/' + legacyId, 'GET', null, customer.cookie)).data.hasPurchaseInvoice, true);
        assert.equal((await request('/api/purchase-orders/' + legacyId, 'PUT', { lines: editedLines }, customer.cookie)).status, 409);
        assert.equal((await request('/api/purchase-orders/' + legacyId, 'DELETE', null, customer.cookie)).status, 409);
        assert.equal((await request('/api/purchase-invoices/' + customerInvoice.data.id, 'GET', null, otherCustomer.cookie)).status, 403);
        assert.equal((await request('/api/purchase-invoices', 'POST', { purchaseOrderId: legacyId, invoiceDate: '2026-11-15' }, otherCustomer.cookie)).status, 400);
        assert.equal((await request('/api/purchase-invoices', 'POST', { purchaseOrderId: legacyId, invoiceDate: '2026-11-15' }, customer.cookie)).status, 409);
        assert.equal(supplierCopy.data.customerAccountId, customer.id);
        assert.equal(supplierCopy.data.supplier, 'customer-one');
        const invalidLines = supplierCopy.data.lines.map(line => ({ ...line, itemId: 999999 }));
        assert.equal((await request('/api/purchase-orders/' + saved.data.id, 'PUT', { lines: invalidLines }, customer.cookie)).status, 400);
        const invoicedOrder = await request('/api/purchase-orders/' + saved.data.id, 'GET', null, customer.cookie);
        const invoiceLines = invoicedOrder.data.lines.map(line => ({ ...line, rate: 90 }));
        assert.equal((await request('/api/purchase-orders/' + saved.data.id, 'PUT', { lines: invoiceLines }, customer.cookie)).status, 200);
        assert.equal((await request('/api/purchase-orders/' + saved.data.id, 'GET', null, customer.cookie)).data.billAmount, 189);
        assert.equal((await request('/api/purchase-orders/' + saved.data.id, 'GET', null, supplier.cookie)).data.billAmount, 210);
        assert.equal((await request('/api/purchase-orders/' + saved.data.id, 'DELETE', null, customer.cookie)).status, 200);
        assert.equal((await request('/api/purchase-invoices/' + invoice.data.id, 'GET', null, supplier.cookie)).data.billAmount, 210);
        assert.equal((await request('/api/purchase-orders/' + legacyId, 'DELETE', null, otherCustomer.cookie)).status, 403);
        assert.equal((await request('/api/purchase-orders/' + legacyId, 'DELETE', null, customer.cookie)).status, 409);
        assert((await request('/api/purchase-orders', 'GET', null, supplier.cookie)).data.some(row => row.id === legacyId));
        assert((await request('/api/purchase-orders', 'GET', null, customer.cookie)).data.some(row => row.id === legacyId));
        assert.equal((await request('/api/purchase-invoices/' + customerInvoice.data.id, 'GET', null, customer.cookie)).data.billAmount, 346.5);
        assert.equal((await database.prepare("SELECT 1 FROM pg_constraint WHERE contype='f' AND convalidated=false").all()).length, 0);
        assert.equal((await request(indentDetailPath, 'DELETE', null, otherCustomer.cookie)).status, 404);
        assert.equal((await request(indentDetailPath, 'DELETE', null, customer.cookie)).status, 200);
        assert.equal(await stock(customer.cookie), 0);
        assert.equal((await request(indentDetailPath, 'GET', null, customer.cookie)).status, 404);
        assert.equal((await request(indentDetailPath, 'DELETE', null, customer.cookie)).status, 404);
        assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM store_issue_items').get()).n, 0);
        assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM store_indent_items').get()).n, 0);
    }
    finally {
        await new Promise(resolve => server.close(resolve));
        await database.close();
    }
});
test('customer purchase order list renders without requesting the supplier-only directory', async () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../app.js'), 'utf8');
    const start = source.indexOf('    function openCustomerOrderList(');
    const end = source.indexOf('    function openGoodsReceivedNoteForm()', start);
    const elements = new Map();
    function element(id) {
        if (!elements.has(id))
            elements.set(id, {
                value: '', style: {}, classList: { add() { }, toggle() { } }, firstChild: { textContent: '' },
                addEventListener() { }, replaceChildren() { }, add() { },
                closest() { return element(id + '-label'); },
                querySelector() { return element(id + '-heading'); }, querySelectorAll() { return []; }
            });
        return elements.get(id);
    }
    const calls = [], messages = [];
    const order = { id: 1, poNo: 'PO-1701', poDate: '2026-11-15', supplier: 'Sender Supplier', property: 'Business', itemNames: 'Rice', orderBy: 'Supplier', prNo: '', login: 'supplier', status: 'Open', customerAccountId: 2, hasCustomerInvoice: 1 };
    const context = {
        document: {
            body: { dataset: { accountRole: 'customer' } }, getElementById: element,
            querySelector: element, querySelectorAll: () => []
        },
        window: { scrollTo() { } },
        Option: function (label, value) { this.label = label; this.value = value; },
        notify: message => messages.push(message), Intl, Date,
        fetch: async (route) => {
            calls.push(route);
            return route === '/api/purchase-orders' ? { ok: true, json: async () => [order] } : { ok: false, status: 403 };
        }
    };
    context.URLSearchParams = URLSearchParams;
    vm.createContext(context);
    vm.runInContext(source.slice(start, end) + ';openCustomerOrderList();', context);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['/api/purchase-orders']);
    assert.equal(messages.length, 0);
    assert.match(element('po-rows').innerHTML, /PO-1701/);
    assert.match(element('po-rows').innerHTML, /Sender Supplier/);
    assert.match(element('po-rows').innerHTML, /Rice/);
    assert.match(element('po-rows').innerHTML, /data-po-action="view"/);
    assert.match(element('po-rows').innerHTML, /data-po-action="edit"/);
    assert.match(element('po-rows').innerHTML, /data-po-action="delete"/);
    assert.equal(element('po-empty').style.display, 'none');
    order.hasPurchaseInvoice = true;
    vm.runInContext('openCustomerOrderList();', context);
    await new Promise(resolve => setImmediate(resolve));
    assert.match(element('po-rows').innerHTML, /data-po-action="view"/);
    assert(!element('po-rows').innerHTML.includes('data-po-action="edit"'));
    assert(!element('po-rows').innerHTML.includes('data-po-action="delete"'));
});
test('registration roles, supplier order entry, and customer dashboard work through UI handlers', async () => {
    const elements = new Map();
    function element(id = '') {
        if (id && elements.has(id))
            return elements.get(id);
        const item = {
            hidden: false, value: '', disabled: false, children: [], handlers: {}, attributes: {},
            classList: { add() { }, remove() { } },
            addEventListener(type, handler) { this.handlers[type] = handler; },
            setAttribute(name, value) { this.attributes[name] = value; },
            getAttribute(name) { return this.attributes[name]; },
            append(...children) { this.children.push(...children); },
            add(option) { this.children.push(option); },
            replaceChildren(...children) { this.children = children; },
            reportValidity() { return true; }, reset() { }, focus() { }, close() { }, showModal() { },
            querySelectorAll() { return []; }
        };
        if (id)
            elements.set(id, item);
        return item;
    }
    element('orders-tab').attributes['aria-controls'] = 'orders-panel';
    element('invoices-tab').attributes['aria-controls'] = 'invoices-panel';
    const location = { pathname: '/register', replace(route) { this.pathname = route; } };
    let loggedIn = false, role = 'supplier', orderSent = false;
    let registration, sentOrder;
    const context = {
        document: { getElementById: element, createElement: () => element(), title: '' },
        location, history: { replaceState(a, b, route) { location.pathname = route; } },
        Intl, Date, console, crypto: crypto.webcrypto, Uint8Array,
        Option: function (text, value) { this.text = text; this.value = value; },
        fetch: async (url, options = {}) => {
            if (url.endsWith('/register')) {
                registration = JSON.parse(options.body);
                return { ok: true, json: async () => ({ username: registration.username, role: registration.role }) };
            }
            if (url.endsWith('/login')) {
                loggedIn = true;
                return { ok: true, json: async () => ({ role }) };
            }
            if (url.endsWith('/logout')) {
                loggedIn = false;
                return { ok: true };
            }
            if (!loggedIn)
                return { status: 401 };
            if (url.endsWith('/order-options'))
                return { ok: true, json: async () => ({ customers: [{ id: 2, name: 'Customer Business', username: 'customer.one' }], items: [{ id: 1, name: 'Rice', unit: 'Kg', price: 100, tax: 5 }] }) };
            if (url.endsWith('/orders') && options.method === 'POST') {
                sentOrder = JSON.parse(options.body);
                orderSent = true;
                return { ok: true, json: async () => ({ id: 1, orderNo: '1701' }) };
            }
            return { ok: true, status: 200, json: async () => ({
                    supplier: { name: role === 'supplier' ? 'Supplier Business' : 'Customer Business', username: 'test.account', role },
                    orders: orderSent ? [{ id: 1, orderNo: '1701', date: '2026-11-15', customerName: 'Customer Business', supplierName: 'Supplier Business', itemCount: 1, status: 'Open', amount: 210 }] : [], invoices: []
                }) };
        }
    };
    context.URLSearchParams = URLSearchParams;
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../supplier-portal.js'), 'utf8'), context);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(element('supplier-register-form').hidden, false);
    element('account-role').value = 'customer';
    element('business-name-input').value = 'Customer Business';
    element('register-username').value = 'customer.one';
    element('register-password').value = 'registration-test-password';
    element('confirm-password').value = 'registration-test-password';
    await element('supplier-register-form').handlers.submit({ preventDefault() { } });
    assert.equal(registration.role, 'customer');
    assert.equal(location.pathname, '/login');
    element('password').value = 'registration-test-password';
    await element('supplier-login-form').handlers.submit({ preventDefault() { } });
    assert.equal(location.pathname, '/supplier-dashboard');
    location.pathname = '/supplier-portal';
    await vm.runInContext('loadPortal()', context);
    assert.equal(element('new-order').hidden, false);
    await element('new-order').handlers.click({ currentTarget: element('new-order') });
    assert.equal(element('order-composer').hidden, false);
    assert.equal(element('order-customer').children.length, 2);
    element('order-customer').value = '2';
    let row = element('order-draft-lines').children[0];
    const itemSelect = row.children[0].children[0];
    itemSelect.value = '1';
    itemSelect.handlers.change();
    row = element('order-draft-lines').children[0];
    const quantity = row.children[3].children[0];
    quantity.value = '2';
    quantity.handlers.input();
    await element('send-order-form').handlers.submit({ preventDefault() { }, currentTarget: element('send-order-form') });
    assert.equal(sentOrder.customerId, 2);
    assert.equal(sentOrder.lines[0].quantity, 2);
    assert.equal(sentOrder.lines[0].rate, 100);
    assert.match(sentOrder.requestId, /^[a-f0-9]{32}$/);
    assert.equal(element('order-composer').hidden, true);
    assert.equal(element('supplier-orders').children.length, 1);
    assert.match(element('portal-message').textContent, /sent to your customer/);
    await element('sign-out').handlers.click({ currentTarget: element('sign-out') });
    role = 'customer';
    await element('supplier-login-form').handlers.submit({ preventDefault() { } });
    assert.equal(location.pathname, '/customer-dashboard');
    await vm.runInContext('loadPortal()', context);
    assert.equal(element('new-order').hidden, true);
    assert.equal(element('dashboard-role').textContent, 'CUSTOMER DASHBOARD');
    assert.equal(element('order-partner-heading').textContent, 'Supplier');
    assert.equal(element('supplier-orders').children[0].children[2].textContent, 'Supplier Business');
});
test('customer creates a purchase invoice from Add New and the selected purchase order', async () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../app.js'), 'utf8');
    const start = source.indexOf('    function openCustomerInvoiceForm(');
    const end = source.indexOf('    function openDirectIssueForm()', start);
    const elements = new Map();
    function element(id) {
        if (!elements.has(id))
            elements.set(id, {
                value: '', style: {}, firstChild: { textContent: '' }, handlers: {}, options: [],
                classList: { add() { }, toggle() { } },
                addEventListener(type, handler) { this.handlers[type] = handler; },
                replaceChildren(...children) { this.options = children; }, add(option) { this.options.push(option); },
                closest() { return element(id + '-label'); },
                querySelector() { return element(id + '-heading'); }, querySelectorAll() { return []; }
            });
        return elements.get(id);
    }
    let savedPayload;
    const invoices = [{ id: 99, purchaseOrderId: 7, invoiceNo: 'SUPPLIER-PENDING', customerSaved: false }], messages = [];
    const order = { id: 7, customerRequest: true, status: 'Invoiced', poNo: 'PO-1707', property: 'Business', supplier: 'Vendor Business', orderBy: 'Vendor', discountAmount: 0, transport: 0, misc: 0,
        lines: [
            { id: 1, itemId: 1, itemName: 'Rice', storeName: 'FOOD STORE', unit: 'Kg', rate: 10, quantity: 2, netAmount: 20, taxPercent: 5, taxName: 'GST @ 5%', taxAmount: 1, amount: 21 },
            { id: 2, itemId: 2, itemName: 'Lentils', storeName: 'FOOD STORE', unit: 'Kg', rate: 12, quantity: 1, netAmount: 12, taxPercent: 0, taxName: 'Exempt', taxAmount: 0, amount: 12 }
        ] };
    const context = {
        document: { body: { dataset: { accountRole: 'customer' } }, getElementById: element, querySelector: element, querySelectorAll: () => [] },
        window: { scrollTo() { } }, Intl, Date,
        Option: function (label, value) { this.label = label; this.value = value; },
        workspacePageLabel: name => name.replace('Customer Invoice', 'Purchase Invoice'),
        notify: message => messages.push(message),
        fetch: async (route, options = {}) => {
            if (route === '/api/purchase-orders')
                return { ok: true, json: async () => [order] };
            if (route === '/api/purchase-orders/7')
                return { ok: true, json: async () => order };
            if (route === '/api/goods-received-notes')
                return { ok: true, json: async () => [{ id: 5, grnNo: '760', purchaseOrderId: 7, purchaseOrderItemIds: '2' }, { id: 6, grnNo: '761', purchaseOrderId: 7, purchaseOrderItemIds: '' }] };
            if (route === '/api/direct-issues')
                return { ok: true, json: async () => [{ id: 8, diNo: '1001', purchaseOrderId: 7, purchaseOrderItemIds: '1' }, { id: 9, diNo: '1002', purchaseOrderId: 7, purchaseOrderItemIds: '' }] };
            if (route === '/api/goods-received-notes/5')
                return { ok: true, json: async () => ({ lines: [{ ...order.lines[1], orderQuantity: 1, receivedQuantity: 1 }] }) };
            if (route === '/api/direct-issues/8')
                return { ok: true, json: async () => ({ lines: [{ ...order.lines[0], orderQuantity: 2, issueQuantity: 2 }] }) };
            if (route === '/api/purchase-invoices' && options.method === 'POST') {
                savedPayload = JSON.parse(options.body);
                invoices.push({ id: 11, invoiceNo: 'PI-0011', purchaseOrderId: 7, invoiceDate: savedPayload.invoiceDate,
                    sourceType: savedPayload.grnId ? 'GRN' : 'Direct Issue', sourceId: savedPayload.grnId || savedPayload.directIssueId, customerSaved: true, supplierInvoiceNo: 'PO-1707', supplierInvoiceDate: '2026-11-17T12:00', paymentMode: 'Credit',
                    property: 'Business', supplier: 'Vendor Business', billAmount: 21, login: 'customer' });
                return { ok: true, json: async () => ({ id: 11, invoiceNo: 'PI-0011' }) };
            }
            if (route === '/api/purchase-invoices')
                return { ok: true, json: async () => invoices };
            throw new Error('Unexpected route ' + route);
        }
    };
    context.URLSearchParams = URLSearchParams;
    vm.createContext(context);
    vm.runInContext(source.slice(start, end) + ';openCustomerInvoiceList();', context);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(element('pi-empty').style.display, 'block');
    assert(!element('pi-rows').innerHTML.includes('SUPPLIER-PENDING'));
    element('pi-add').handlers.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(element('pi-grn-label').firstChild.textContent, 'GRN / Direct Issue No.');
    assert.equal(element('pi-grn').options[1].value, 'GRN:5');
    assert.equal(element('pi-grn').options[2].value, 'Direct Issue:8');
    assert.equal(element('pi-grn').options.length, 3);
    element('pi-grn').value = 'GRN:5';
    await element('pi-grn').handlers.change();
    assert.match(element('pi-lines').innerHTML, /Lentils/);
    assert.doesNotMatch(element('pi-lines').innerHTML, /Rice/);
    assert.equal(element('pi-quantity-heading').textContent, 'Received Qty');
    element('pi-grn').value = 'Direct Issue:8';
    await element('pi-grn').handlers.change();
    assert.match(element('pi-lines').innerHTML, /Rice/);
    assert.doesNotMatch(element('pi-lines').innerHTML, /Lentils/);
    assert.equal(element('pi-quantity-heading').textContent, 'Issue Qty');
    assert.equal(element('pi-supplier').value, 'Vendor Business');
    assert.equal(element('pi-bill-amount').value, '21.00');
    await element('pi-save').handlers.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(savedPayload.purchaseOrderId, 7);
    assert.equal(savedPayload.directIssueId, 8);
    assert.match(element('pi-rows').innerHTML, /PI-0011/);
    assert(!element('pi-rows').innerHTML.includes('SUPPLIER-PENDING'));
    assert.match(element('page-view').innerHTML, /<th>Property<\/th><th>Supplier<\/th><th>BillNo \/ Date<\/th><th>PayMode<\/th><th>Type<\/th>/);
    assert.match(element('pi-rows').innerHTML, /<td>Business<\/td><td>Vendor Business<\/td><td>PO-1707 \/ 17 Nov 2026[^<]*<\/td><td>Credit<\/td><td>Direct Issue<\/td>/);
    assert.equal(element('pi-empty').style.display, 'none');
    assert(messages.some(message => message.includes('Purchase Invoice PI-0011 saved')));
    element('pi-add').handlers.click();
    await new Promise(resolve => setImmediate(resolve));
    assert(element('pi-grn').options.some(option => option.value === 'GRN:5'));
    assert(!element('pi-grn').options.some(option => option.value === 'Direct Issue:8'));
    assert(!fs.readFileSync(path.resolve(__dirname, '../styles.css'), 'utf8').includes('body[data-account-role="customer"] #pi-add'));
});
test('goods received notes table includes purchase orders and avoids duplicate linked orders', async () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../app.js'), 'utf8');
    const start = source.indexOf('    function openGoodsReceivedNoteList(');
    const end = source.indexOf('    function openCustomerInvoiceForm', start);
    const elements = new Map();
    function element(id) {
        if (!elements.has(id))
            elements.set(id, {
                value: '', style: {}, classList: { add() { }, toggle() { } },
                addEventListener() { }, replaceChildren() { }, add() { }, querySelectorAll() { return []; }
            });
        return elements.get(id);
    }
    const messages = [];
    const orders = [
        { id: 1, poNo: 'PO-NEW', poDate: '2026-11-17', supplier: 'Vendor', orderBy: 'Buyer', login: 'buyer' },
        { id: 2, poNo: 'PO-RECEIVED', poDate: '2026-11-16', supplier: 'Vendor', orderBy: 'Buyer', login: 'buyer' }
    ];
    const grns = [{ id: 5, purchaseOrderId: 2, grnNo: 'GRN-5', grnDate: '2026-11-17', supplier: 'Vendor', receivedBy: 'Buyer' }];
    const context = {
        document: { getElementById: element, querySelector: element, querySelectorAll: () => [] },
        window: { scrollTo() { } }, Intl, Date,
        Option: function (label, value) { this.label = label; this.value = value; },
        openGoodsReceivedNoteForm() { }, notify: message => messages.push(message),
        fetch: async (route) => ({ ok: true, json: async () => route === '/api/purchase-orders' ? orders : grns })
    };
    context.URLSearchParams = URLSearchParams;
    vm.createContext(context);
    vm.runInContext(source.slice(start, end) + ';openGoodsReceivedNoteList({reportOnly:true});', context);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(messages, []);
    assert.match(element('page-view').innerHTML, /grn-panel goods-received-list report-only/);
    const rows = element('grn-rows').innerHTML;
    assert.match(rows, /PO-NEW/);
    assert.match(rows, /Pending/);
    assert.match(rows, /GRN-5/);
    assert.match(rows, /<td>PO-RECEIVED<\/td><td>2026-11-16<\/td>/);
    assert.equal((rows.match(/PO-RECEIVED/g) || []).length, 1);
    assert.match(rows, /data-grn-view="po"/);
    assert.equal(element('grn-empty').style.display, 'none');
});
test('Global Item List loads categories from Category Master List', async () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../app.js'), 'utf8');
    const page = source.slice(source.indexOf('    function openGlobalItemList'));
    const start = page.indexOf('const loadItems=async()=>');
    const end = page.indexOf("\n      document.getElementById('global-refresh')", start);
    const calls = [];
    let loadedCategories;
    const context = {
        document: { getElementById: () => ({ innerHTML: '', addEventListener() { } }) },
        fetch: async (route) => { calls.push(route); return { ok: true, json: async () => route === '/api/global-items' ? [{ itemCode: 'ITM-1', name: 'Rice', category: 'Existing Category', storeLinks: [] }] : [{ id: 1, name: 'Food Category' }] }; },
        populateCategoryDropdowns() { loadedCategories = vm.runInContext('categoryNames', context); },
        renderRows: () => '', filter() { }, bindRowActions() { }, notify: message => { throw Error(message); }
    };
    context.URLSearchParams = URLSearchParams;
    vm.createContext(context);
    await vm.runInContext('let items=[],categoryNames=[];' + page.slice(start, end) + ';loadItems();', context);
    assert.deepEqual(calls, ['/api/global-items', '/api/stores']);
    assert.deepEqual(Array.from(loadedCategories), ['Food Category']);
});
