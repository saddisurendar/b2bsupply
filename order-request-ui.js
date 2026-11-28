(() => {
  const customer = document.body.dataset.accountRole === 'customer';
  const money = new Intl.NumberFormat('en-IN', {style:'currency',currency:'INR'});
  const localDate = () => {
    const date = new Date();
    return new Date(date.getTime() - date.getTimezoneOffset()*60000).toISOString().slice(0,10);
  };
  function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  }
  function button(text, action) {
    const element = node('button',text,'global-button');
    element.type = 'button';
    element.addEventListener('click',action);
    return element;
  }
  async function api(path = '', body) {
    const response = await fetch('/api/order-requests' + path, body ? {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
    } : {cache:'no-store'});
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not load purchase requests.');
    return result;
  }
  function field(label, input) {
    const wrapper = node('label',label);
    wrapper.append(input);
    return wrapper;
  }
  function input(type, value) {
    const element = node('input');
    element.type = type;
    element.value = value;
    element.required = true;
    return element;
  }
  function dialog(title) {
    const element = node('dialog',undefined,'request-dialog');
    const heading = node('div',undefined,'request-heading');
    const close = button('Close',()=>element.close());
    heading.append(node('h2',title),close);
    element.append(heading);
    element.addEventListener('close',()=>element.remove(),{once:true});
    document.body.append(element);
    element.showModal();
    return element;
  }
  function linesTable(lines, onEdit) {
    const wrap = node('div',undefined,'request-table-wrap');
    const table = node('table',undefined,'global-item-table');
    const head = node('thead'), header = node('tr'), body = node('tbody');
    ['Item','Unit','Rate','Quantity','Tax %','Amount'].forEach(label=>header.append(node('th',label)));
    if (onEdit) header.append(node('th','Action'));
    head.append(header);
    lines.forEach(line=>{
      const row = node('tr');
      [line.itemName,line.unit,money.format(line.rate),line.quantity,line.taxPercent,money.format(line.amount)].forEach(value=>row.append(node('td',value)));
      if (onEdit) {
        const action = node('td'); action.append(button('Edit item',()=>onEdit(line))); row.append(action);
      }
      body.append(row);
    });
    table.append(head,body); wrap.append(table);
    return wrap;
  }

  const panel = node('section',undefined,'request-panel');
  panel.id = 'purchase-requests';
  const heading = node('div',undefined,'request-heading');
  const actions = node('div',undefined,'global-actions');
  const message = node('p',undefined,'request-message'); message.setAttribute('role','status');
  const list = node('div');
  heading.append(node('h2',customer ? 'Your purchase requests' : 'Customer purchase requests'),actions);
  actions.append(button('Refresh',()=>refresh()));
  if (customer) actions.prepend(button('Create purchase order',()=>compose()));
  panel.append(heading,message,list);
  document.querySelector('.hero').after(panel);
  const navigation = button('Purchase requests',()=>{
    document.querySelector('[data-home]').click();
    panel.scrollIntoView({behavior:'smooth',block:'start'});
    refresh();
  });
  navigation.className = 'nav-item';
  document.querySelector('.nav').append(navigation);

  async function refresh() {
    message.textContent = 'Loading purchase requests…';
    try {
      const orders = (await api()).filter(order => order.status !== 'Closed'
        && (order.status !== 'Dispatched' || (customer && !order.dispatchViewedAt)));
      list.replaceChildren();
      if (!orders.length) list.append(node('p',customer ? 'No active purchase requests. Create a purchase order to request items from a supplier.' : 'No active customer purchase requests.'));
      else {
        const wrap = node('div',undefined,'request-table-wrap');
        const table = node('table',undefined,'global-item-table');
        const head = node('thead'), header = node('tr'), body = node('tbody');
        ['Purchase order','Date',customer ? 'Supplier' : 'Customer','PayMode','Status','Amount','Action'].forEach(label=>header.append(node('th',label)));
        head.append(header);
        orders.forEach(order=>{
          const row = node('tr');
          [order.orderNo,order.date,customer ? order.supplierName : order.customerName,order.paymentMode||'—',order.status,money.format(order.amount)].forEach(value=>row.append(node('td',value)));
          const action = node('td');
          action.append(button(order.status === 'Requested' && !customer ? 'Review request' : 'View',()=>showOrder(order.id)));
          row.append(action); body.append(row);
        });
        table.append(head,body); wrap.append(table); list.append(wrap);
      }
      message.textContent = '';
    } catch (error) { message.textContent = error.message; }
  }

  async function compose(existingOrder = null) {
    document.getElementById('dashboard-content').style.display = 'none';
    const view = document.getElementById('page-view'); view.classList.add('visible');
    const modal = node('section',undefined,'global-item-panel grn-create-panel purchase-request-create');
    const heading = node('div',undefined,'global-item-head');
    const actions = node('div',undefined,'global-actions');
    const closeComposer = ()=>document.querySelector('[data-home]').click();
    heading.append(node('h1',existingOrder ? 'PURCHASE ORDER [ EDIT ]' : 'PURCHASE ORDER [ NEW ]'),actions);
    modal.append(heading); view.replaceChildren(modal);
    const form = node('form');
    form.id = 'purchase-request-form';
    const fields = node('div',undefined,'grn-header-grid invoice-header-grid');
    const supplier = node('select'); supplier.required = true;
    supplier.add(new Option('Select supplier',''));
    const date = input('date',existingOrder?.date || localDate());
    const paymentMode = node('select');
    paymentMode.add(new Option('Credit','Credit'));
    paymentMode.add(new Option('Cash','Cash'));
    paymentMode.value = existingOrder?.paymentMode || 'Credit';
    const errorMessage = node('p',undefined,'request-message'); errorMessage.setAttribute('role','alert');
    const wrap = node('div',undefined,'request-table-wrap');
    const table = node('table',undefined,'global-item-table purchase-request-lines');
    const head = node('thead'), header = node('tr'), rows = node('tbody');
    ['Sno','Category','Item Name','Unit','Quantity','Price (\u20b9)','Tax (%)','Amount','Action'].forEach(label=>header.append(node('th',label)));
    head.append(header); table.append(head,rows); wrap.append(table);
    const total = node('strong',undefined,'workspace-order-total');
    const add = button('Add item',()=>addLine()); add.disabled = true;
    const save = node('button',existingOrder ? 'Save changes' : 'Save purchase order','global-button'); save.type = 'submit'; save.disabled = true;
    save.setAttribute('form',form.id);
    actions.append(button('Back',closeComposer),button('Reset',()=>compose(existingOrder)),save);
    const number = input('text',existingOrder?.orderNo || 'Auto-generated'); number.readOnly=true;
    fields.append(field('Order No',number),field('Date',date),field('Supplier',supplier),field('PayMode',paymentMode));
    const toolbar = node('div',undefined,'po-item-toolbar'); toolbar.append(add);
    form.append(fields,toolbar,wrap,total,errorMessage); modal.append(form);
    window.scrollTo({top:0,behavior:'smooth'});
    let items = [], draft = [], loading = 0;
    const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)),byte=>byte.toString(16).padStart(2,'0')).join('');
    function updateItemOptions() {
      const selected = new Set(draft.map(line=>line.select.value).filter(Boolean));
      draft.forEach(line=>{
        for (const option of line.select.options) option.disabled = Boolean(option.value && option.value !== line.select.value && selected.has(option.value));
      });
      add.disabled = !items.length || draft.length >= items.length;
    }
    function updateTotal() {
      total.textContent = 'Total ' + money.format(draft.reduce((sum,line,index)=>{
        const item = items.find(item=>item.id === Number(line.select.value));
        const net = item ? item.price*Number(line.quantity.value) : 0, tax = net*(item?.tax || 0)/100;
        [item?.unit || '',money.format(item?.price || 0),item?.tax || 0,money.format(net+tax)].forEach((value,index)=>line.cells[index+1].textContent=value);
        line.serial.textContent=String(index+1);
        return sum + net + tax;
      },0));
    }
    function addLine(existingLine) {
      const row = node('tr');
      const select = node('select'); select.required = true;
      const category=node('select');category.required=true;category.setAttribute('aria-label','Category');
      category.add(new Option('Select category',''));
      const categoryKey=item=>JSON.stringify(String(item.category||'').trim().toLowerCase());
      const categories=new Map(items.map(item=>[categoryKey(item),String(item.category||'').trim()||'Uncategorized']));
      for(const [key,name] of categories)category.add(new Option(name,key));
      function fillCategoryItems(){
        const previous=select.value;
        const matching=category.value?items.filter(item=>categoryKey(item)===category.value):[];
        select.replaceChildren(new Option(category.value?'Select item':'Select category first',''));
        matching.forEach(item=>select.add(new Option(item.name,String(item.id))));
        select.value=matching.some(item=>String(item.id)===previous)?previous:'';
        select.disabled=!category.value||!matching.length;
      }
      if(existingLine){const previous=items.find(item=>item.id===existingLine.itemId);if(previous)category.value=categoryKey(previous);}
      fillCategoryItems();
      if (existingLine) select.value = String(existingLine.itemId);
      const quantity = input('number',String(existingLine?.quantity ?? 1)); quantity.min = '0.000001'; quantity.step = 'any';
      select.setAttribute('aria-label','Item'); quantity.setAttribute('aria-label','Quantity');
      const cells = Array.from({length:5},()=>node('td'));
      const serial=node('td');
      const line = {select,quantity,cells,serial};
      cells[0].append(category);
      category.addEventListener('change',()=>{fillCategoryItems();errorMessage.textContent='';updateItemOptions();updateTotal();});
      const remove = button('Remove',()=>{
        draft = draft.filter(entry=>entry !== line);
        row.remove();
        errorMessage.textContent = '';
        updateItemOptions(); updateTotal();
      });
      select.addEventListener('change',()=>{
        if (select.value && draft.some(entry=>entry !== line && entry.select.value === select.value)) {
          select.value = ''; errorMessage.textContent = 'Each item can only be added once. Update its quantity in the existing row.';
        } else errorMessage.textContent = '';
        updateItemOptions(); updateTotal();
      });
      quantity.addEventListener('input',updateTotal);
      const itemCell=node('td'), quantityCell=node('td'), actionCell=node('td');
      itemCell.append(select); quantityCell.append(quantity); actionCell.append(remove);
      row.append(serial,cells[0],itemCell,cells[1],quantityCell,cells[2],cells[3],cells[4],actionCell);
      rows.append(row); draft.push(line); updateItemOptions(); updateTotal();
    }
    async function loadItems(initialLines = []) {
      const version = ++loading;
      rows.replaceChildren(); draft = []; items = []; add.disabled = true; save.disabled = true; updateTotal();
      errorMessage.textContent = '';
      if (!supplier.value) { errorMessage.textContent='Select a supplier to load its assigned items.'; return; }
      try {
        const response = await fetch('/api/order-requests/options?supplierId='+encodeURIComponent(supplier.value),{cache:'no-store'});
        if (!response.ok) throw new Error('Could not load supplier items. Select the supplier again to retry.');
        const catalog = (await response.json()).items;
        if (version !== loading) return;
        initialLines.forEach(line=>{
          if (!catalog.some(item=>item.id===line.itemId)) catalog.push({id:line.itemId,name:line.itemName,category:line.category,unit:line.unit,price:line.rate,tax:line.taxPercent,status:'Active'});
        });
        items = catalog.filter(item=>item.status==='Active').map(item=>{
          const previous = initialLines.find(line=>line.itemId === item.id);
          return previous ? {...item,price:previous.rate,tax:previous.taxPercent} : item;
        });
        add.disabled = !items.length; save.disabled = !items.length;
        if (initialLines.length) initialLines.forEach(line=>addLine(line));
        else if (items.length) addLine();
        else errorMessage.textContent = 'No active items are assigned to this supplier. Add items in Customer Item Master.';
      } catch (error) { if (version === loading) errorMessage.textContent = error.message; }
    }
    supplier.addEventListener('change',()=>loadItems());
    form.addEventListener('submit',async event=>{
      event.preventDefault();
      if (!form.reportValidity() || save.disabled) return;
      if (!draft.length) { errorMessage.textContent = 'Add at least one item.'; return; }
      if (new Set(draft.map(line=>line.select.value)).size !== draft.length) {
        errorMessage.textContent = 'Each item can only be added once. Update its quantity in the existing row.'; return;
      }
      const payload = {requestId,supplierMasterId:Number(supplier.value),date:date.value,paymentMode:paymentMode.value,
        lines:draft.map(line=>({itemId:Number(line.select.value),quantity:Number(line.quantity.value)}))};
      if (existingOrder) payload.originalLines = existingOrder.lines.map(line=>({id:line.id,quantity:line.quantity}));
      save.disabled = true;
      try {
        const order = await api(existingOrder ? '/'+existingOrder.id+'/draft' : '',payload);
        closeComposer(); await refresh(); await showOrder(order.id);
      } catch (error) { errorMessage.textContent = error.message; save.disabled = false; }
    });
    try {
      const options = await api('/options');
      options.suppliers.forEach(entry=>supplier.add(new Option(entry.name+' ('+entry.username+')',String(entry.id))));
      if (existingOrder) { supplier.value=String(existingOrder.supplierMasterId || existingOrder.supplierId); await loadItems(existingOrder.lines); }
      else await loadItems();
      if (!options.suppliers.length) errorMessage.textContent = 'Add a supplier in Masters > Stores > Supplier Name before creating a purchase order.';
    } catch (error) { errorMessage.textContent = error.message; }
  }

  function editItems(order, review) {
    review.close();
    const modal = dialog('Edit items · ' + order.orderNo);
    const form = node('form');
    const rows = node('div');
    const total = node('strong',undefined,'workspace-order-total');
    const feedback = node('p',undefined,'request-message'); feedback.setAttribute('role','alert');
    const save = node('button','Save changes','global-button'); save.type = 'submit';
    let lines = order.lines.map(line=>({...line}));
    function render() {
      rows.replaceChildren();
      lines.forEach(line=>{
        const row = node('div',undefined,'request-edit-line');
        const name = node('p',line.itemName + ' · ' + line.unit);
        row.append(name);
        for (const [key,label,min,max] of [['rate','Rate','0',null],['quantity','Quantity','0.000001',null],['taxPercent','Tax %','0','100']]) {
          const control = input('number',String(line[key])); control.min=min; control.step='any';
          if (max) control.max=max;
          control.addEventListener('input',()=>{line[key]=Number(control.value); updateTotal();});
          row.append(field(label,control));
        }
        const remove = button('Delete item',()=>{lines=lines.filter(item=>item.id !== line.id); render();});
        row.append(remove); rows.append(row);
      });
      save.textContent = lines.length ? 'Save changes' : 'Cancel purchase request';
      feedback.textContent = lines.length ? '' : 'All items have been removed. Saving will cancel this purchase request.';
      updateTotal();
    }
    function updateTotal() {
      total.textContent = 'Item total ' + money.format(lines.reduce((sum,line)=>sum+line.rate*line.quantity*(1+line.taxPercent/100),0));
    }
    form.append(rows,total,feedback,save);
    modal.append(form);
    render();
    form.addEventListener('submit',async event=>{
      event.preventDefault();
      if (save.disabled || !form.reportValidity()) return;
      save.disabled = true;
      try {
        await api('/'+order.id+'/items',{
          originalLines:order.lines.map(line=>({id:line.id,quantity:line.quantity,rate:line.rate,taxPercent:line.taxPercent})),
          lines:lines.map(line=>({id:line.id,quantity:line.quantity,rate:line.rate,taxPercent:line.taxPercent}))
        });
        modal.close(); await refresh(); await showOrder(order.id);
      } catch (error) { feedback.textContent=error.message; save.disabled=false; }
    });
  }

  async function showOrder(id) {
    let order;
    try { order = await api('/'+id); }
    catch (error) { message.textContent = error.message; return; }
    const modal = dialog('Purchase order ' + order.orderNo);
    const editable = !customer && ['Requested','Invoiced'].includes(order.status);
    modal.append(node('p',order.customerName + ' → ' + order.supplierName),node('p',order.date + ' · ' + order.status),linesTable(order.lines,editable ? ()=>editItems(order,modal) : null),node('strong','Total ' + money.format(order.amount),'workspace-order-total'));
    const feedback = node('p',undefined,'request-message'); feedback.setAttribute('role','alert');
    const controls = node('div',undefined,'request-controls');
    modal.append(feedback,controls);
    async function perform(path,body,trigger) {
      trigger.disabled = true;
      try { await api('/'+id+'/'+path,body); modal.close(); await refresh(); await showOrder(id); }
      catch (error) { feedback.textContent = error.message; trigger.disabled = false; }
    }
    if (customer && order.status === 'Draft') {
      controls.append(button('Edit purchase order',()=>{modal.close(); compose(order);}));
      modal.append(node('p','Saved as a draft. Send this purchase order when you are ready for the supplier to review it.'));
      const send = button('Send purchase order to supplier',()=>perform('send',{},send)); controls.append(send);
    }
    if (editable) {
      controls.append(button('Edit / delete items',()=>editItems(order,modal)));
    }
    if (!customer && order.status === 'Requested') {
      const form = node('form',undefined,'request-invoice-form');
      const invoiceNo = input('text',order.supplierName + '-' + order.customerName + '-Auto-generated'); invoiceNo.readOnly = true;
      const date = input('date',localDate());
      const submit = node('button','Create provisional invoice','global-button'); submit.type = 'submit';
      form.append(field('Invoice number',invoiceNo),field('Invoice date',date),submit);
      form.addEventListener('submit',event=>{
        event.preventDefault();
        if (form.reportValidity() && !submit.disabled) perform('invoice',{invoiceDate:date.value},submit);
      });
      modal.append(form);
    }
    if (order.invoice) {
      const invoice = order.invoice;
      modal.append(node('h3',(invoice.customerSaved?'Invoice ':'Provisional invoice ') + invoice.invoiceNo),node('p','Issued ' + invoice.invoiceDate + ' · ' + invoice.supplier),linesTable(invoice.lines),node('strong','Invoice total ' + money.format(invoice.billAmount),'workspace-order-total'));
    }
    if (!customer && order.status === 'Invoiced') {
      const dispatch = button('Dispatch order to customer',()=>perform('dispatch',{},dispatch)); controls.append(dispatch);
    }
    if(order.receiptResolution){modal.append(node('h3','Receipt closure'));const summary=node('table',undefined,'global-item-table');const head=node('tr');['Item','Ordered','Received','Short / Cancelled'].forEach(text=>head.append(node('th',text)));summary.append(head);order.receiptResolution.lines.forEach(line=>{const row=node('tr');[line.itemName,line.orderedQuantity,line.receivedQuantity,line.cancelledQuantity].forEach(text=>row.append(node('td',text)));summary.append(row);});modal.append(summary);}
    if (order.dispatchedAt) modal.append(node('p','Dispatched ' + new Date(order.dispatchedAt).toLocaleString('en-IN')));
    if (customer && order.status === 'Dispatched' && !order.dispatchViewedAt) {
      try { await api('/'+id+'/viewed',{}); await refresh(); }
      catch (error) { feedback.textContent=error.message; }
    }
  }
  window.addEventListener('receipt-confirmed',refresh);
  window.createPurchaseRequest = compose;
  refresh();
  window.addEventListener('focus',()=>{ if (document.visibilityState === 'visible') refresh(); });
})();
