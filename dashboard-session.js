async function loadWorkspaceAccount() {
  try {
    const response = await fetch('/api/supplier-portal/session', { cache: 'no-store' });
    if (response.status === 401) { location.replace('/login'); return; }
    if (!response.ok) throw new Error();
    const account = await response.json();
    document.getElementById('workspace-business-name').textContent = account.name;
    document.getElementById('workspace-greeting').textContent = 'Welcome, ' + account.name + '.';
    const customer = account.role === 'customer';
    document.body.dataset.accountRole = account.role;
    document.querySelector('.profile-role').textContent = customer ? 'Customer' : 'Supplier';
    document.title = account.name + (customer ? ' · Customer Dashboard' : ' · Supplier Dashboard');
    if (customer) {
      const quickOrder = document.querySelector('.quick-link[data-module="Stores"]');
      if (quickOrder) quickOrder.textContent = 'Create purchase order';
      document.querySelector('.hero-copy p').textContent = 'Create purchase orders and track supplier invoices and dispatches.';
      document.querySelector('.module-card[data-module="Stores"] p').textContent = 'View your received orders and their details.';
    }
  } catch {
    document.getElementById('workspace-greeting').textContent = 'Could not load your account. Refresh to try again.';
  }
}

document.getElementById('workspace-sign-out').addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const response = await fetch('/api/supplier-portal/logout', { method: 'POST' });
    if (!response.ok) throw new Error();
    location.replace('/login');
  } catch {
    button.disabled = false;
    window.notify('Could not sign out. Please try again.');
  }
});

window.sendWorkspaceOrder = async function (orderId) {
  try {
    const response = await fetch('/api/supplier-portal/order-options');
    if (!response.ok) throw new Error('Could not load registered customers. Sign in again if your session has expired.');
    const options = await response.json();
    const dialog = document.createElement('dialog');
    dialog.className = 'workspace-send-dialog';
    const title = document.createElement('h2'); title.textContent = 'Send order to customer';
    const form = document.createElement('form');
    const label = document.createElement('label'); label.textContent = 'Customer';
    const select = document.createElement('select'); select.required = true;
    select.add(new Option('Select a registered customer', ''));
    options.customers.forEach(customer => select.add(new Option(customer.name + ' (' + customer.username + ')', String(customer.id))));
    label.append(select);
    const message = document.createElement('p'); message.setAttribute('role', 'alert');
    message.textContent = options.customers.length ? '' : 'Ask your customer to register a Customer account to receive this order.';
    const actions = document.createElement('div'); actions.className = 'global-actions';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'global-button'; cancel.textContent = 'Cancel';
    const send = document.createElement('button'); send.type = 'submit'; send.className = 'global-button import-button'; send.textContent = 'Send order';
    actions.append(cancel, send); form.append(label, message, actions); dialog.append(title, form); document.body.append(dialog);
    return await new Promise(resolve => {
      let sent = false;
      cancel.addEventListener('click', () => dialog.close());
      dialog.addEventListener('close', () => { dialog.remove(); resolve(sent); }, { once: true });
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (!form.reportValidity() || send.disabled) return;
        send.disabled = true; cancel.disabled = true;
        try {
          const response = await fetch('/api/supplier-portal/orders/' + orderId + '/send', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ customerId: Number(select.value) })
          });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || 'Could not send this order.');
          sent = true; dialog.close(); window.notify('Order ' + result.orderNo + ' sent to your customer');
        } catch (error) { message.textContent = error.message; send.disabled = false; cancel.disabled = false; }
      });
      dialog.showModal();
    });
  } catch (error) { window.notify(error.message); return false; }
};

window.editPurchaseOrder = async function (orderId) {
  try {
    const response = await fetch('/api/purchase-orders/' + orderId);
    const order = await response.json();
    if (!response.ok) throw new Error(order.error || 'Could not load the purchase order.');
    const lines = order.lines.map(line => ({ ...line }));
    const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
    const dialog = document.createElement('dialog'); dialog.className = 'workspace-edit-order-dialog';
    const title = document.createElement('h2'); title.textContent = 'Edit Purchase Order ' + order.poNo;
    const description = document.createElement('p');
    description.textContent = 'Supplier: ' + order.supplier + '. Changes apply to your customer purchase order.';
    const form = document.createElement('form');
    const wrap = document.createElement('div'); wrap.className = 'table-wrap';
    const table = document.createElement('table'); table.className = 'global-item-table';
    const head = document.createElement('thead'), header = document.createElement('tr');
    for (const label of ['Item', 'Unit', 'Rate', 'Quantity', 'Remarks', 'Amount']) {
      const cell = document.createElement('th'); cell.textContent = label; header.append(cell);
    }
    head.append(header); table.append(head);
    const body = document.createElement('tbody'), amounts = [];
    const total = document.createElement('strong'); total.className = 'workspace-order-total';
    function updateTotals() {
      let itemAmount = 0, taxAmount = 0;
      lines.forEach((line, index) => {
        const net = Number(line.rate) * Number(line.quantity), tax = net * Number(line.taxPercent) / 100;
        itemAmount += net; taxAmount += tax;
        amounts[index].textContent = money.format(net + tax);
      });
      total.textContent = 'Total ' + money.format(itemAmount * (1 - Number(order.discountPercent || 0) / 100) + taxAmount + Number(order.transport || 0) + Number(order.misc || 0));
    }
    lines.forEach((line, index) => {
      const row = document.createElement('tr');
      for (const value of [line.itemName, line.unit]) {
        const cell = document.createElement('td'); cell.textContent = value; row.append(cell);
      }
      for (const field of ['rate', 'quantity', 'remarks']) {
        const cell = document.createElement('td'), input = document.createElement('input');
        input.type = field === 'remarks' ? 'text' : 'number';
        input.value = String(line[field] ?? '');
        input.setAttribute('aria-label', field + ' for ' + line.itemName);
        if (field !== 'remarks') { input.required = true; input.min = '0'; input.step = 'any'; }
        input.addEventListener('input', () => {
          line[field] = field === 'remarks' ? input.value : Number(input.value);
          updateTotals();
        });
        cell.append(input); row.append(cell);
      }
      const amount = document.createElement('td'); amounts.push(amount); row.append(amount); body.append(row);
    });
    table.append(body); wrap.append(table);
    const message = document.createElement('p'); message.setAttribute('role', 'alert');
    const actions = document.createElement('div'); actions.className = 'global-actions';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'global-button'; cancel.textContent = 'Cancel';
    const save = document.createElement('button'); save.type = 'submit'; save.className = 'global-button import-button'; save.textContent = 'Save changes';
    actions.append(cancel, save); form.append(wrap, total, message, actions); dialog.append(title, description, form); document.body.append(dialog);
    updateTotals();
    return await new Promise(resolve => {
      let saved = false;
      cancel.addEventListener('click', () => dialog.close());
      dialog.addEventListener('cancel', event => { if (save.disabled) event.preventDefault(); });
      dialog.addEventListener('close', () => { dialog.remove(); resolve(saved); }, { once: true });
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (!form.reportValidity() || save.disabled) return;
        if (lines.some(line => !Number.isFinite(line.quantity) || line.quantity <= 0)) { message.textContent = 'Enter a quantity greater than zero for every item.'; return; }
        save.disabled = true; cancel.disabled = true;
        try {
          const response = await fetch('/api/purchase-orders/' + orderId, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lines })
          });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || 'Could not save the purchase order.');
          saved = true; dialog.close(); window.notify('Purchase order updated');
        } catch (error) { message.textContent = error.message; save.disabled = false; cancel.disabled = false; }
      });
      dialog.showModal();
    });
  } catch (error) { window.notify(error.message); return false; }
};

loadWorkspaceAccount();
