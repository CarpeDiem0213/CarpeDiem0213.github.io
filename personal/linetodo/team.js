(() => {
  const el = id => document.getElementById(id);
  const teamPage = !!el('credentials');
  const notify = message => {
    if (teamPage) {
      const notice=el('notice');
      const dialog=['management','createDialog'].map(el).find(d=>d.open);
      if(dialog) dialog.prepend(notice);
      notice.textContent=message;
    }
    else alert(message);
  };
  if (!window.supabase) return notify('登录组件加载失败，请刷新页面。');
  const hash = new URLSearchParams(location.hash.slice(1));
  const token = hash.get('invite'), pid = hash.get('project');
  const recovery = hash.get('type') === 'recovery';
  const teamUrl = new URL('team.html', location.href).href;
  const client = supabase.createClient(LT_CONFIG.SUPABASE_URL, LT_CONFIG.SUPABASE_ANON_KEY,
    {auth:{storageKey:'linetodo-staff-v1',detectSessionInUrl:teamPage}});
  const roles = {viewer:'只读',editor:'员工',manager:'项目主管'};
  const messages = {
    forbidden:'当前账号没有此权限，请联系管理员。',invalid_invite:'邀请已失效或登录邮箱不符，请联系管理员。',
    invalid_email:'请填写员工邮箱，不能邀请自己。',already_joined:'这位员工已加入，请直接修改角色。',
    version_conflict:'其他人已更新项目。当前更改未保存，请先备份再刷新。'
  };
  async function rpc(op,p=null,args={}) {
    const {data,error} = await client.rpc('lt_workspace',{op,p,args});
    if (error) throw Error(messages[error.message] || '操作失败，请检查网络和登录状态。');
    return data;
  }

  if (!teamPage) {
    const project = new URLSearchParams(location.search).get('team');
    let rev,doc,role,pending=Promise.resolve(),unsaved=0,failed=false;
    const status = el('cloud-mode');
    const leave = () => location.replace(teamUrl+'?v=4');
    window.addEventListener('beforeunload',e=>{
      if (unsaved) { e.preventDefault(); e.returnValue=''; }
    });
    window.LTStore = {
      async start() {
        status.onclick=leave;
        const initialUser=(await client.auth.getSession()).data.session?.user.id;
        if (!initialUser) throw Error('尚未登录。');
        const projectData=await rpc('read',project);
        if (!projectData) throw Error('项目不存在');
        ({rev,doc,role}=projectData);
        // Only numeric IDs enter the existing board's HTML attributes.
        for (const board of doc.boards) {
          for (const task of board.tasks) {
            if (task.board_id!==board.id || !Number.isSafeInteger(task.id) ||
              task.steps.some(s=>!Number.isSafeInteger(s.id))) throw Error('项目数据格式错误');
          }
          if (!Number.isSafeInteger(board.id)) throw Error('版块编号错误');
        }
        if (!['board','task','step'].every(k=>Number.isSafeInteger(doc.seq[k]))) throw Error('项目序号错误');
        document.querySelector('.user-name').textContent=projectData.name;
        status.textContent='返回我的任务';
        if (role==='viewer') document.body.classList.add('readonly');
        client.auth.onAuthStateChange((event,session)=>{
          if (event==='SIGNED_OUT' || (session && event==='SIGNED_IN' && session.user.id!==initialUser)) leave();
        });
        // Recheck membership on return to a tab, including restored browser history.
        async function checkAccess(){
          try {
            const list=await rpc('list');
            if(list.projects.find(item=>item.id===project)?.role!==role) leave();
          } catch { /* A temporary network loss must not discard pending edits. */ }
        }
        window.addEventListener('focus',checkAccess);
        window.addEventListener('pageshow',e=>{if(e.persisted) checkAccess();});
        setInterval(()=>{if(!document.hidden) checkAccess();},60000);
      },
      getDoc:()=>doc,
      canEdit:()=>role!=='viewer' && !failed,
      schedulePersist(){
        if(role==='viewer'||failed) throw Error('不可写入');
        const snapshot=structuredClone(doc);
        unsaved++;
        status.textContent='保存中…';
        pending=pending.then(async()=>{
          if(failed) return;
          rev=await rpc('save',project,{rev,doc:snapshot});
          unsaved--;
          if(!unsaved) status.textContent='返回我的任务 · 已保存';
        }).catch(e=>{
          failed=true;
          status.textContent='未保存 · 返回团队';
          notify(e.message+' 请保留当前页面并使用备份功能。');
        });
      }
    };
    return;
  }

  const button = (label,action) => {
    const b=document.createElement('button');
    b.type='button';b.className='btn';b.textContent=label;
    b.onclick=guard(action);
    return b;
  };
  function guard(action) {
    return async event=>{
      event?.preventDefault();
      const control=event?.submitter||event?.currentTarget;
      if(control) control.disabled=true;
      notify('');
      try { await action(); }
      catch(e) { notify(e.message); }
      finally { if(control) control.disabled=false; }
    };
  }
  function line(parent,label) {
    const row=document.createElement('div'), text=document.createElement('strong');
    row.className='row entry';text.textContent=label;row.append(text);parent.append(row);
    return row;
  }
  function options(select,value='viewer') {
    for (const [id,label] of Object.entries(roles)) select.add(new Option(label,id));
    select.value=value;
  }
  options(el('role'));
  let current,register=false;
  async function manage(project) {
    const members=await rpc('members',project.id);
    current=project;
    el('management').hidden=false;
    el('projectTitle').textContent=project.name+' · 员工权限';
    el('linkBox').hidden=true;
    el('link').value='';
    el('roles').replaceChildren();
    for (const m of members) {
      const state=!m.active?'已停用':m.joined?'已加入':Date.parse(m.expires)>Date.now()?'待加入':'已过期';
      const row=line(el('roles'),m.email+' · '+state);
      const select=document.createElement('select');
      select.setAttribute('aria-label',m.email+' 的角色');
      options(select,m.role);
      const change=async op=>{
        if(!await rpc(op,project.id,{email:m.email,role:select.value})) throw Error('成员状态已变化，请刷新。');
        await manage(project);
      };
      if (m.active) row.append(select,button('保存角色',()=>change('role')),
        button(m.joined?'停用':'撤销邀请',()=>change('disable')));
      else if(m.joined) row.append(button('恢复为'+roles[m.role],()=>change('enable')));
      if(!m.joined) row.append(button('重新邀请',()=>{
        el('employee').value=m.email;el('role').value=m.role;el('employee').focus();
      }));
    }
    if(!el('management').open) el('management').showModal();
  }
  function node(tag,cls,text){
    const item=document.createElement(tag);
    item.className=cls;
    if(text!=null)item.textContent=text;
    return item;
  }
  let cards=[];
  function filterCards(){
    const term=(el('teamSearch').value||'').trim().toLowerCase();
    for(const {link,words} of cards) link.hidden=!words.includes(term);
  }
  el('teamSearch').oninput=filterCards;
  for(const [id,dir] of [['prev',-1],['next',1]]){
    el(id).onclick=()=>el('projects').scrollBy({left:dir*284,behavior:'smooth'});
  }
  el('newProject').onclick=()=>el('createDialog').showModal();
  el('cancelCreate').onclick=()=>el('createDialog').close();
  el('closeManage').onclick=()=>el('management').close();
  for(const id of ['createDialog','management']) el(id).onclose=()=>{
    el('home').before(el('notice'));
    notify('');
  };
  function drawProject(project,owner){
    const {doc}=project;
    const url='./?team='+project.id;
    const column=node('div','column');
    const head=node('div','col-head');
    const heading=node('div','col-title');
    const title=node('a','',project.name);
    title.href=url;
    const box=node('div','col-body');
    const links=[];
    if(doc) for(const board of doc.boards){
      for(const task of board.tasks){
        const link=node('a','card');
        link.href='./?'+new URLSearchParams({team:project.id,task:task.id});
        const row=node('div','card-row');
        const body=node('div','card-body');
        body.append(node('div','card-title',task.title));
        if(task.description)body.append(node('div','card-desc',task.description));
        const n=task.steps.length, done=task.steps.filter(s=>s.done).length;
        row.append(node('span',n&&done===n?'card-check done':'card-check'),body);
        link.append(row);
        if(n||task.due_date){
          const foot=node('div','card-foot');
          if(task.due_date) foot.append(node('span','card-due','📅 '+task.due_date));
          if(n){
            const meta=node('span','card-meta'), bar=node('span','progress'), fill=node('i','');
            fill.style.width=Math.round(done/n*100)+'%';
            bar.append(fill);
            meta.append(bar,node('span','',done+'/'+n));
            foot.append(meta);
          }
          link.append(foot);
        }
        cards.push({link,words:[task.title,task.description,...task.steps.map(s=>s.title)].join(' ').toLowerCase()});
        links.push(link);
      }
    }
    const count=doc?String(links.length):'—';
    const nav=button('#  '+project.name,()=>column.scrollIntoView({behavior:'smooth',block:'nearest',inline:'start'}));
    nav.className='nav-item';
    nav.append(node('span','count',count));
    el('projectNav').append(nav);
    heading.append(node('span','folder-ico','📁'),title,node('span','count',count));
    const menu=node('details','col-menu'), actions=node('div','');
    const choice=(label,fn)=>actions.append(button(label,()=>{menu.open=false;return fn();}));
    choice('打开项目',()=>location.assign(url));
    if(owner||project.role==='manager') choice('改名',async()=>{
      const name=prompt('项目名称',project.name)?.trim();
      if(name){await rpc('rename',project.id,{name});await home();}
    });
    if(owner) choice('邀请与权限',()=>manage(project));
    const toggle=node('summary','','•••');
    toggle.title=project.name+' · 项目菜单';
    menu.append(toggle,actions);
    head.append(heading,menu);
    box.append(...links);
    if(!doc)box.textContent='未能加载，请刷新重试。';
    column.append(head,box);
    if(doc&&project.role!=='viewer'){
      const bottom=node('div','col-add'),add=node('a','add-card',doc.boards.length?'＋ 添加任务':'＋ 新版块');
      add.href=url+'&add=1';
      bottom.append(add);column.append(bottom);
    }
    el('projects').append(column);
    return links.length;
  }
  async function home(){
    const {data:{session}}=await client.auth.getSession();
    if (!session) {el('login').hidden=false;return;}
    el('login').hidden=el('management').hidden=el('reset').hidden=true;
    el('home').hidden=false;
    el('account').textContent=session.user.email;
    const {owner,projects}=await rpc('list');
    el('join').hidden=!(pid && token && !owner);
    el('newProject').hidden=el('create').hidden=!owner;
    el('projects').replaceChildren();
    el('projectNav').replaceChildren();
    cards=[];
    el('welcome').textContent='正在读取看板…';
    await Promise.all(projects.map(async project=>{
      try{project.doc=(await rpc('read',project.id)).doc;}
      catch{project.doc=null;}
    }));
    const position=p=>p.doc?.boards[0]?.position??Infinity;
    projects.sort((a,b)=>position(a)-position(b));
    let total=0;
    for(const project of projects)total+=drawProject(project,owner);
    filterCards();
    el('welcome').textContent=projects.length?projects.length+' 个项目 · '+total+' 个任务'+
      (projects.some(p=>!p.doc)?'（部分项目未加载）':''):
      owner?'点击「新项目」开始使用':'暂无授权项目，请使用邀请链接。';
  }
  el('create').onsubmit=guard(async()=>{
    const name=el('projectName').value.trim();
    if(!name) throw Error('请输入项目名称');
    const id=await rpc('create',null,{name});
    el('create').reset();el('createDialog').close();await home();await manage({id,name});
  });
  el('invite').onsubmit=guard(async()=>{
    const project=current;
    const key=await rpc('invite',project.id,{email:el('employee').value.trim(),role:el('role').value});
    await manage(project);
    el('link').value=teamUrl+'#project='+project.id+'&invite='+key;
    el('linkBox').hidden=false;
    el('invite').reset();
  });
  el('copy').onclick=guard(async()=>{
    el('link').select();
    await navigator.clipboard.writeText(el('link').value);
    notify('已复制，请单独发送给该员工。');
  });
  el('join').onclick=guard(async()=>{
    await rpc('accept',pid,{token});
    location.replace(teamUrl);
  });
  el('logout').onclick=guard(async()=>{
    const {error}=await client.auth.signOut({scope:'local'});
    if(error) throw error;
    location.reload();
  });
  if(pid && token){
    el('signup').hidden=false;
    el('hint').textContent='请使用受邀邮箱。首次使用请先点击下方「首次加入」，已有账号请直接登录。';
    el('signup').onclick=()=>{
      register=!register;
      el('signIn').textContent=register?'创建账号':'登录';
      el('signup').textContent=register?'已有账号，返回登录':'首次加入，设置密码';
      el('password').autocomplete=register?'new-password':'current-password';
      el('password').placeholder=register?'至少 10 个字符':'';
      el('password').minLength=register?10:1;
    };
  }
  el('credentials').onsubmit=guard(async()=>{
    const email=el('email').value.trim(),password=el('password').value;
    if(register){
      const valid=await client.rpc('lt_invited',{p:pid,mail:email,k:token});
      if(!valid.data||valid.error) throw Error('邀请已失效或邮箱不符，请联系管理员。');
    }
    const {data,error}=register?await client.auth.signUp({email,password}):
      await client.auth.signInWithPassword({email,password});
    if(error) throw Error(register?'无法创建账号，已有账号请直接登录。':'登录失败，请检查邮箱和密码。');
    el('password').value='';
    if(!data.session) return notify('请先完成邮箱验证，再打开邀请链接。');
    await home();
  });
  el('forgot').hidden=false;
  el('forgot').onclick=guard(async()=>{
    if(!el('email').reportValidity())return;
    if(!confirm('向此邮箱发送重置链接？重置密码也会影响共用账号的 Ozon 登录。'))return;
    const {error}=await client.auth.resetPasswordForEmail(el('email').value.trim(),{redirectTo:teamUrl});
    if(error) throw Error('发送失败，请稍后再试。');
    notify('如果邮箱已注册，请查收重置邮件。');
  });
  el('recovery').onsubmit=guard(async()=>{
    const {error}=await client.auth.updateUser({password:el('newPassword').value});
    if(error) throw Error('密码更新失败，请重新申请链接并使用不同的新密码。');
    location.replace(teamUrl);
  });
  window.addEventListener('pageshow',event=>{if(event.persisted) location.reload();});
  client.auth.onAuthStateChange(event=>{
    if(event==='SIGNED_OUT' && !el('home').hidden) location.reload();
  });
  guard(async()=>{
    const {data:{session}}=await client.auth.getSession();
    if(recovery && session){el('reset').hidden=false;return;}
    await home();
    if(hash.get('error'))notify('链接已失效，请重新申请。');
  })();
})();
