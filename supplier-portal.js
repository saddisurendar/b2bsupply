const invitationRole=new URLSearchParams(location.search).get('inviteRole')==='customer'?'customer':'supplier';
const invitationQuery=new URLSearchParams(location.search).get('invite');
const loginView = document.getElementById('login-view');
const portalView = document.getElementById('portal-view');
const loginForm = document.getElementById('supplier-login-form');
const loginMessage = document.getElementById('login-message');
const portalMessage = document.getElementById('portal-message');
const signInButton = document.getElementById('sign-in');
const registerForm = document.getElementById('supplier-register-form');
const registerMessage = document.getElementById('register-message');
let currentAccount = null;
let orderItems = [];
let draftLines = [];
let sendingOrder = false;
let orderRequestId = '';

function showRegistration() {
  portalView.hidden = true;
  loginView.hidden = false;
  loginForm.hidden = true;
  registerForm.hidden = false;
  document.getElementById('login-help-container').hidden = true;
  document.getElementById('loading-message').hidden = true;
  document.getElementById('auth-heading').textContent = 'Create your account';
  document.getElementById('auth-intro').textContent = 'Register your business to get started with B2BSupply.';
  document.title = 'Registration · B2BSupply';
  history.replaceState(null, '', '/register'+(invitationQuery?'?invite='+encodeURIComponent(invitationQuery)+'&inviteRole='+invitationRole:''));
}

function showMessage(element, message) {
  element.textContent = message;
  element.hidden = !message;
}

function showLogin(message = '') {
  portalView.hidden = true;
  loginView.hidden = false;
  loginForm.hidden = false;
  registerForm.hidden = true;
  document.getElementById('login-help-container').hidden = false;
  document.getElementById('auth-heading').textContent = 'Sign in to B2BSupply';
  document.getElementById('auth-intro').textContent = 'Sign in to access your orders and invoices.';
  document.getElementById('loading-message').hidden = true;
  document.title = 'Sign In · B2BSupply';
  history.replaceState(null, '', '/login'+(invitationQuery?'?invite='+encodeURIComponent(invitationQuery)+'&inviteRole='+invitationRole:''));
  showMessage(loginMessage, message);
}

function fillRows(targetId, records, values, viewOrder = false) {
  const body = document.getElementById(targetId);
  body.replaceChildren();
  for (const record of records) {
    const row = document.createElement('tr');
    values(record).forEach((value, index, fields) => {
      const cell = document.createElement('td');
      cell.textContent = String(value ?? '—');
      if (index === fields.length - 1) cell.className = 'money';
      row.append(cell);
    });
    if (viewOrder) {
      const action = document.createElement('td');
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'secondary-button'; button.textContent = currentAccount?.role === 'supplier' && !record.customerAccountId ? 'Send / View' : 'View';
      button.addEventListener('click', () => openOrderDetails(record.id));
      action.append(button); row.append(action);
    }
    body.append(row);
  }
}

const dateFormat = new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
const currencyFormat = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const formatDate = value => Number.isNaN(new Date(value).getTime()) ? '—' : dateFormat.format(new Date(value));

async function loadPortal() {
  const response = await fetch('/api/supplier-portal/dashboard', { cache: 'no-store' });
  if (response.status === 401) {
    if (['/register', '/supplier-register'].includes(location.pathname)) showRegistration();
    else showLogin();
    return false;
  }
  if (!response.ok) throw new Error('Could not load your account. Please try again.');
  const data = await response.json();
  currentAccount = data.supplier;
  if(invitationQuery){location.replace('/supplier-invitation?token='+encodeURIComponent(invitationQuery));return true;}
  const isSupplier = currentAccount.role === 'supplier';
  if (isSupplier && location.pathname !== '/supplier-portal') {
    location.replace('/supplier-dashboard');
    return true;
  }
  document.getElementById('dashboard-role').textContent = isSupplier ? 'SUPPLIER DASHBOARD' : 'CUSTOMER DASHBOARD';
  document.getElementById('dashboard-intro').textContent = isSupplier ? 'Create orders and send them to your registered customers.' : 'View orders sent to your business by suppliers.';
  document.getElementById('order-partner-heading').textContent = isSupplier ? 'Customer' : 'Supplier';
  document.getElementById('new-order').hidden = !isSupplier;
  if (!isSupplier) document.getElementById('order-composer').hidden = true;
  document.getElementById('business-name').textContent = data.supplier.name;
  document.getElementById('account-name').textContent = data.supplier.username;
  document.getElementById('order-count').textContent = data.orders.length;
  document.getElementById('invoice-count').textContent = data.invoices.length;
  document.getElementById('dashboard-order-count').textContent = data.orders.length;
  document.getElementById('dashboard-open-count').textContent = data.orders.filter(order => ['open', 'pending'].includes(String(order.status).toLowerCase())).length;
  document.getElementById('dashboard-invoice-count').textContent = data.invoices.length;
  document.getElementById('dashboard-invoice-value').textContent = currencyFormat.format(data.invoices.reduce((total, invoice) => total + Number(invoice.amount || 0), 0));
  fillRows('supplier-orders', data.orders, row => [row.orderNo, formatDate(row.date), isSupplier ? row.customerName : row.supplierName, row.itemCount, row.status, currencyFormat.format(row.amount)], true);
  fillRows('supplier-invoices', data.invoices, row => [row.invoiceNo, formatDate(row.date), row.reference, currencyFormat.format(row.amount)]);
  document.getElementById('orders-empty').hidden = data.orders.length > 0;
  document.getElementById('invoices-empty').hidden = data.invoices.length > 0;
  loginView.hidden = true;
  portalView.hidden = false;
  document.getElementById('loading-message').hidden = true;
  document.title = (isSupplier ? 'Supplier' : 'Customer') + ' Dashboard · B2BSupply';
  history.replaceState(null, '', isSupplier ? '/supplier-portal' : '/customer-dashboard');
  selectTab(tabs[0]);
  showMessage(portalMessage, '');
  return true;
}

loginForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (!loginForm.reportValidity() || signInButton.disabled) return;
  showMessage(loginMessage, '');
  loginMessage.classList.remove('success');
  signInButton.disabled = true;
  signInButton.textContent = 'Signing in…';
  try {
    const response = await fetch('/api/supplier-portal/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: document.getElementById('username').value.trim(), password: document.getElementById('password').value })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not sign in. Please try again.');
    document.getElementById('password').value = '';
    const inviteToken=new URLSearchParams(location.search).get('invite');
    location.replace(inviteToken ? '/supplier-invitation?token='+encodeURIComponent(inviteToken) : result.role === 'customer' ? '/customer-dashboard' : '/supplier-dashboard');
  } catch (error) {
    showMessage(loginMessage, error.message === 'Failed to fetch' ? 'Could not connect. Check your connection and try again.' : error.message);
  } finally {
    signInButton.disabled = false;
    signInButton.textContent = 'Sign in →';
  }
});

registerForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = document.getElementById('register-button');
  if (button.disabled || !registerForm.reportValidity()) return;
  showMessage(registerMessage, '');
  const password = document.getElementById('register-password').value;
  const confirmPassword = document.getElementById('confirm-password').value;
  if (password !== confirmPassword) {
    showMessage(registerMessage, 'The passwords do not match.');
    document.getElementById('confirm-password').focus();
    return;
  }
  button.disabled = true;
  button.textContent = 'Creating account…';
  try {
    const response = await fetch('/api/supplier-portal/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: document.getElementById('account-role').value, businessName: document.getElementById('business-name-input').value.trim(), username: document.getElementById('register-username').value.trim(), password, confirmPassword })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not create your account. Please try again.');
    registerForm.reset();
    document.getElementById('username').value = result.username;
    document.getElementById('password').value = '';
    loginMessage.classList.add('success');
    showLogin('Registration completed. Sign in with your new username and password.');
    document.getElementById('password').focus();
  } catch (error) {
    showMessage(registerMessage, error.message === 'Failed to fetch' ? 'Could not connect. Check your connection and try again.' : error.message);
  } finally {
    button.disabled = false;
    button.textContent = 'Create account →';
  }
});

document.getElementById('show-password').addEventListener('click', event => {
  const password = document.getElementById('password');
  const show = password.type === 'password';
  password.type = show ? 'text' : 'password';
  event.currentTarget.textContent = show ? 'Hide password' : 'Show password';
  event.currentTarget.setAttribute('aria-pressed', String(show));
});

document.getElementById('sign-out').addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const response = await fetch('/api/supplier-portal/logout', { method: 'POST' });
    if (!response.ok) throw new Error();
    currentAccount = null;
    draftLines = [];
    document.getElementById('order-composer').hidden = true;
    document.getElementById('order-details').close();
    loginForm.reset();
    document.getElementById('password').type = 'password';
    const toggle = document.getElementById('show-password');
    toggle.textContent = 'Show password';
    toggle.setAttribute('aria-pressed', 'false');
    document.getElementById('supplier-orders').replaceChildren();
    document.getElementById('supplier-invoices').replaceChildren();
    showLogin();
  } catch { showMessage(portalMessage, 'Could not sign out. Please try again.'); }
  finally { button.disabled = false; }
});

const tabs = [document.getElementById('orders-tab'), document.getElementById('invoices-tab')];
function selectTab(selected) {
  for (const tab of tabs) {
    const active = tab === selected;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    document.getElementById(tab.getAttribute('aria-controls')).hidden = !active;
  }
}
for (const tab of tabs) {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[1] : tabs[1 - tabs.indexOf(tab)];
    selectTab(next);
    next.focus();
  });
}

async function portalRequest(path, options) {
  const response = await fetch('/api/supplier-portal/' + path, options);
  const result = await response.json();
  if (response.status === 401) showLogin('Your session has expired. Sign in again.');
  if (!response.ok) throw new Error(result.error || 'The request could not be completed.');
  return result;
}

function draftTotals() {
  let itemAmount = 0, taxAmount = 0;
  draftLines.forEach((line, index) => {
    const net = Number(line.rate || 0) * Number(line.quantity || 0);
    const tax = net * Number(line.taxPercent || 0) / 100;
    itemAmount += net; taxAmount += tax;
    const amount = document.getElementById('draft-amount-' + index);
    if (amount) amount.textContent = currencyFormat.format(net + tax);
  });
  const discount = itemAmount * Number(document.getElementById('order-discount').value || 0) / 100;
  const transport = Number(document.getElementById('order-transport').value || 0);
  const misc = Number(document.getElementById('order-misc').value || 0);
  document.getElementById('order-draft-total').textContent = currencyFormat.format(itemAmount - discount + taxAmount + transport + misc);
}

function renderDraftLines() {
  const body = document.getElementById('order-draft-lines');
  body.replaceChildren();
  draftLines.forEach((line, index) => {
    const row = document.createElement('tr');
    const itemCell = document.createElement('td');
    const select = document.createElement('select');
    select.required = true;
    select.setAttribute('aria-label', 'Item ' + (index + 1));
    select.add(new Option('Select an item', ''));
    orderItems.forEach(item => select.add(new Option(item.name, String(item.id))));
    select.value = String(line.itemId || '');
    select.addEventListener('change', () => {
      line.itemId = Number(select.value);
      const item = orderItems.find(item => item.id === line.itemId);
      line.rate = item?.price || 0;
      line.taxPercent = item?.tax || 0;
      renderDraftLines();
    });
    itemCell.append(select); row.append(itemCell);
    const unit = document.createElement('td');
    unit.textContent = orderItems.find(item => item.id === line.itemId)?.unit || '—';
    row.append(unit);
    for (const [field, label, min, max] of [['rate', 'Rate', 0], ['quantity', 'Quantity', 0.01], ['taxPercent', 'Tax percent', 0, 100]]) {
      const cell = document.createElement('td');
      const input = document.createElement('input');
      input.type = 'number'; input.required = true; input.min = String(min); input.step = '0.01';
      if (max !== undefined) input.max = String(max);
      input.value = String(line[field]);
      input.setAttribute('aria-label', label + ' for item ' + (index + 1));
      input.addEventListener('input', () => { line[field] = Number(input.value); draftTotals(); });
      cell.append(input); row.append(cell);
    }
    const amount = document.createElement('td');
    amount.id = 'draft-amount-' + index; amount.className = 'money'; row.append(amount);
    const action = document.createElement('td');
    const remove = document.createElement('button');
    remove.type = 'button'; remove.className = 'secondary-button'; remove.textContent = 'Remove';
    remove.disabled = sendingOrder;
    remove.addEventListener('click', () => { draftLines.splice(index, 1); renderDraftLines(); });
    action.append(remove); row.append(action); body.append(row);
  });
  draftTotals();
}

document.getElementById('new-order').addEventListener('click', async event => {
  if (currentAccount?.role !== 'supplier') return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const options = await portalRequest('order-options');
    if (currentAccount?.role !== 'supplier') return;
    orderItems = options.items;
    const customer = document.getElementById('order-customer');
    customer.replaceChildren(new Option('Select a registered customer', ''));
    options.customers.forEach(entry => customer.add(new Option(entry.name + ' (' + entry.username + ')', String(entry.id))));
    document.getElementById('send-order-form').reset();
    const now = new Date();
    document.getElementById('order-date').value = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    draftLines = [{ itemId: '', rate: 0, quantity: 1, taxPercent: 0 }];
    orderRequestId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    renderDraftLines();
    showMessage(document.getElementById('order-message'), '');
    document.getElementById('order-composer').hidden = false;
    document.getElementById('customer-guidance').textContent = options.customers.length ? 'Select the customer who should receive this order.' : 'Ask your customer to register a Customer account. Their business will then appear here.';
    customer.focus();
  } catch (error) { showMessage(portalMessage, error.message); }
  finally { button.disabled = false; }
});

document.getElementById('cancel-order').addEventListener('click', () => {
  if (!sendingOrder) document.getElementById('order-composer').hidden = true;
});
document.getElementById('add-order-item').addEventListener('click', () => {
  if (draftLines.length >= 100) return;
  draftLines.push({ itemId: '', rate: 0, quantity: 1, taxPercent: 0 });
  renderDraftLines();
});
for (const id of ['order-discount', 'order-transport', 'order-misc']) document.getElementById(id).addEventListener('input', draftTotals);

document.getElementById('send-order-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  if (sendingOrder || !form.reportValidity()) return;
  const message = document.getElementById('order-message');
  if (!draftLines.length) { showMessage(message, 'Add at least one item to send the order.'); return; }
  const body = {
    requestId: orderRequestId,
    customerId: Number(document.getElementById('order-customer').value),
    date: document.getElementById('order-date').value,
    discountPercent: Number(document.getElementById('order-discount').value || 0),
    transport: Number(document.getElementById('order-transport').value || 0),
    misc: Number(document.getElementById('order-misc').value || 0),
    lines: draftLines.map(line => ({ ...line, taxName: 'GST @ ' + line.taxPercent + '%' }))
  };
  sendingOrder = true;
  const controls = [...form.querySelectorAll('input, select, button')];
  controls.forEach(control => control.disabled = true);
  document.getElementById('cancel-order').disabled = true;
  document.getElementById('send-order').textContent = 'Sending order…';
  showMessage(message, '');
  try {
    const result = await portalRequest('orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    document.getElementById('order-composer').hidden = true;
    draftLines = [];
    try { await loadPortal(); } catch { /* The saved order remains available on refresh. */ }
    portalMessage.classList.add('success');
    showMessage(portalMessage, 'Order ' + result.orderNo + ' sent to your customer.');
  } catch (error) { showMessage(message, error.message); }
  finally {
    sendingOrder = false;
    controls.forEach(control => control.disabled = false);
    document.getElementById('cancel-order').disabled = false;
    document.getElementById('send-order').textContent = 'Send order to customer';
  }
});

async function openOrderDetails(id) {
  try {
    const order = await portalRequest('orders/' + id);
    const content = document.getElementById('order-details-content');
    content.replaceChildren();
    document.getElementById('order-details-title').textContent = 'Order ' + order.orderNo;
    const description = document.createElement('p');
    description.className = 'order-description';
    description.textContent = order.supplierName + ' → ' + order.customerName + ' · ' + formatDate(order.date) + ' · ' + order.status;
    content.append(description);
    const wrap = document.createElement('div'); wrap.className = 'table-scroll';
    const table = document.createElement('table');
    const head = document.createElement('thead'), header = document.createElement('tr');
    for (const label of ['Item', 'Unit', 'Quantity', 'Rate', 'Tax %', 'Amount']) {
      const cell = document.createElement('th'); cell.textContent = label; header.append(cell);
    }
    head.append(header); table.append(head);
    const body = document.createElement('tbody');
    order.lines.forEach(line => {
      const row = document.createElement('tr');
      [line.itemName, line.unit, line.quantity, currencyFormat.format(line.rate), line.taxPercent, currencyFormat.format(line.amount)].forEach(value => {
        const cell = document.createElement('td'); cell.textContent = String(value); row.append(cell);
      });
      body.append(row);
    });
    table.append(body); wrap.append(table); content.append(wrap);
    const summary = document.createElement('dl'); summary.className = 'order-detail-totals';
    for (const [label, amount] of [['Item amount', order.itemAmount], ['Discount', order.discountAmount], ['Tax', order.taxAmount], ['Transport', order.transport], ['Miscellaneous', order.misc], ['Total', order.amount]]) {
      const term = document.createElement('dt'), value = document.createElement('dd');
      term.textContent = label; value.textContent = currencyFormat.format(amount); summary.append(term, value);
    }
    content.append(summary);
    if (currentAccount?.role === 'supplier' && !order.customerAccountId) {
      const options = await portalRequest('order-options');
      const form = document.createElement('form'); form.className = 'existing-order-send';
      const label = document.createElement('label'); label.htmlFor = 'existing-order-customer'; label.textContent = 'Send this order to a customer';
      const customer = document.createElement('select'); customer.id = 'existing-order-customer'; customer.required = true;
      customer.add(new Option('Select a registered customer', ''));
      options.customers.forEach(entry => customer.add(new Option(entry.name + ' (' + entry.username + ')', String(entry.id))));
      const send = document.createElement('button'); send.type = 'submit'; send.className = 'primary-button'; send.textContent = 'Send order to customer';
      const message = document.createElement('p'); message.className = 'form-message'; message.hidden = true; message.setAttribute('role', 'alert');
      form.append(label, customer, send, message);
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (send.disabled || !form.reportValidity()) return;
        send.disabled = true;
        try {
          await portalRequest('orders/' + order.id + '/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ customerId: Number(customer.value) }) });
          document.getElementById('order-details').close();
          await loadPortal();
          portalMessage.classList.add('success');
          showMessage(portalMessage, 'Order ' + order.orderNo + ' sent to your customer.');
        } catch (error) { showMessage(message, error.message); }
        finally { send.disabled = false; }
      });
      content.append(form);
    }
    document.getElementById('order-details').showModal();
  } catch (error) { portalMessage.classList.remove('success'); showMessage(portalMessage, error.message); }
}
document.getElementById('close-order-details').addEventListener('click', () => document.getElementById('order-details').close());

loadPortal().catch(() => {
  if (['/register', '/supplier-register'].includes(location.pathname)) {
    showRegistration();
    showMessage(registerMessage, 'Could not connect to the portal. Please try again.');
  } else showLogin('Could not connect to the portal. Please try signing in again.');
});

if(new URLSearchParams(location.search).has('invite')) { document.getElementById('account-role').value=invitationRole; document.getElementById('account-role').disabled=true; }

if(invitationQuery) document.querySelectorAll('a[href="/login"],a[href="/register"]').forEach(link=>{link.href += '?invite='+encodeURIComponent(invitationQuery)+'&inviteRole='+invitationRole;});
