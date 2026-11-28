(async function () {
  const api=async(path,body)=>{const r=await fetch('/api/supplier-connections'+path,{cache:'no-store',...(body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});const data=await r.json();if(!r.ok)throw new Error(data.error||'Could not load connections.');return data;};
  const el=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n;};
  const button=(text,action)=>{const n=el('button',text);n.type='button';n.className='global-button';n.addEventListener('click',action);return n;};
  const token=new URLSearchParams(location.search).get('token');
  if(location.pathname==='/supplier-invitation'){
    const root=document.getElementById('invitation-content');
    try{
      const invitation=await api('/invitation?token='+encodeURIComponent(token||''));
      const role=invitation.targetRole||'supplier', partner=role==='customer'?'customer':'supplier';
      document.title=(role==='customer'?'Customer invitation':'Supplier invitation')+' ? B2BSupply';
      const authQuery='?invite='+encodeURIComponent(token)+'&inviteRole='+role;
      root.replaceChildren(el('h1',role==='customer'?'Customer invitation':'Supplier invitation'),el('p',(role==='customer'?invitation.supplierName+' invited '+invitation.customerName:invitation.customerName+' invited '+invitation.supplierName)+' to connect on B2BSupply.'));
      let account=null;const session=await fetch('/api/supplier-portal/session');if(session.ok)account=await session.json();
      const message=el('p');message.setAttribute('role','status');root.append(message);
      if(invitation.status==='Active'){message.textContent='This invitation has already been accepted.';root.append(Object.assign(el('a','Open dashboard'),{href:role==='customer'?'/customer-dashboard':'/supplier-dashboard'}));return;}
      if(account?.role===role)root.append(button('Accept invitation',async event=>{event.currentTarget.disabled=true;try{await api('/accept',{token});message.textContent='Connected successfully. You can now trade through your dashboards.';root.append(Object.assign(el('a','Open dashboard'),{href:role==='customer'?'/customer-dashboard':'/supplier-dashboard'}));}catch(e){message.textContent=e.message;event.currentTarget.disabled=false;}}));
      else if(account){message.textContent='Sign out of your current account to accept with a '+partner+' account.';root.append(button('Sign out and continue',async()=>{await fetch('/api/supplier-portal/logout',{method:'POST'});location.reload();}));}
      else{root.append(Object.assign(el('a','Sign in as '+partner),{href:'/login'+authQuery}));if(!invitation.existingAccount)root.append(el('p','New '+partner+'?'),Object.assign(el('a','Create '+partner+' account'),{href:'/register'+authQuery}));}
    }catch(e){root.replaceChildren(el('h1','Invitation unavailable'),el('p',e.message));}return;
  }
  if(!document.querySelector('.hero'))return;
  let session;try{const r=await fetch('/api/supplier-portal/session');if(!r.ok)return;session=await r.json();}catch{return;}
  async function invite(masterId){
    const partner=session.role==='supplier'?'customer':'supplier';
    const dialog=el('dialog');dialog.className='workspace-send-dialog';const form=el('form');form.append(el('h2','Invite '+partner));
    const email=el('input');email.type='email';email.placeholder=partner+' email (optional)';
    const username=el('input');username.placeholder='Existing '+partner+' username (optional)';
    const emailLabel=el('label',partner==='customer'?'Customer email':'Supplier email');emailLabel.append(email);const userLabel=el('label','Existing '+partner+' username');userLabel.append(username);
    const note=el('p','For an existing account, enter its exact username. For a new business, share the link privately so they can create an account. Invitations expire after 7 days.');
    const message=el('p');message.setAttribute('role','status');const submit=el('button','Create invitation link');submit.className='global-button';submit.type='submit';
    const cancel=button('Close',()=>dialog.close());form.append(emailLabel,userLabel,note,submit,cancel,message);dialog.append(form);document.body.append(dialog);dialog.addEventListener('close',()=>dialog.remove());dialog.showModal();
    form.addEventListener('submit',async e=>{e.preventDefault();submit.disabled=true;try{const result=await api('/invite',{masterId,email:email.value,username:username.value});message.textContent='Share this link with your '+partner+'. A new invitation replaces any previous link.';const link=el('input');link.readOnly=true;link.value=result.url;link.style.width='100%';form.append(link,button('Copy invitation link',async()=>{try{await navigator.clipboard.writeText(result.url);message.textContent='Invitation link copied.';}catch{link.select();message.textContent='Select and copy the invitation link.';}}));const mail=el('a','Email invitation');mail.href='mailto:'+encodeURIComponent(result.email)+'?subject='+encodeURIComponent('Connect with '+session.name+' on B2BSupply')+'&body='+encodeURIComponent(session.name+' invited you to connect as a '+partner+'. Open this link to sign in or create a '+partner+' account and accept:\n'+result.url);form.append(mail);document.getElementById('page-view')?.dispatchEvent(new Event('supplier-connections-changed'));}catch(error){message.textContent=error.message;submit.disabled=false;}});
  }
  window.inviteSupplier=invite;
})();
