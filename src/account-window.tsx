import React,{useEffect,useRef,useState} from 'react';
import {invoke} from '@tauri-apps/api/core';
import {EmailAuthForm} from './email-auth-form';
import {AccountPanel} from './account-panel';
import './account-panel.css';
import './account-window.css';

type LicenseStatus={development:boolean;production_configured:boolean;basic_features_allowed:boolean;device_id:string;configured:boolean;endpoint:string|null;public_key_sha256:string|null;logged_in:boolean;offline:{state:string;license_id?:string;expires_at?:number|null;error?:string};notice:string};
type Account={email:string;orders:{id:string;state:string;created:number}[];devices:{device_id:string;order_id:string;active:number;changed:number}[]};
const BIND_KEY='sound-workbench-phone-binding-v1';
const mask=(value:string)=>value.length>=7?`${value.slice(0,3)}****${value.slice(-4)}`:value;

/**
 * 账号窗口：按 Google / OpenAI 账号页的路数收成单列——先身份，再几行状态，其余折叠。
 * 功能一项不少：GitHub / Google 入口、邮箱登录注册、手机号本机记录、设备与授权、开发服务面板。
 * OAuth 与短信通道都还没接入发行端，界面如实标注未配置，不做假成功。
 */
export function AccountWindow({native,open,onClose}:{native:boolean;open:boolean;onClose:()=>void}){
 const dialog=useRef<HTMLDialogElement>(null);
 const [state,setState]=useState<LicenseStatus|null>(null),[account,setAccount]=useState<Account|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('');
 const [phone,setPhone]=useState(''),[code,setCode]=useState(''),[bindOpen,setBindOpen]=useState(false),[devOpen,setDevOpen]=useState(false);
 const [bound,setBound]=useState<{masked:string;at:number}|null>(()=>{try{const raw=localStorage.getItem(BIND_KEY);return raw?JSON.parse(raw):null;}catch{return null;}});
 const alive=useRef(true),lock=useRef(false);
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
 useEffect(()=>{const element=dialog.current;if(!element)return;if(open&&!element.open)element.showModal();else if(!open&&element.open)element.close();},[open]);
 useEffect(()=>{
  if(!open||!native)return;let cancelled=false;
  const fail=(e:unknown)=>{if(!cancelled)setError(String(e));};
  try{void invoke<LicenseStatus>('licensing_status').then(value=>{if(!cancelled){setState(value);if(value.logged_in)void invoke<Account>('licensing_request',{action:'account',payload:{}}).then(item=>{if(!cancelled)setAccount(item);}).catch(()=>{});}},fail);}catch(e){fail(e);}
  return()=>{cancelled=true;};
 },[open,native]);
 async function refresh(){const value=await invoke<LicenseStatus>('licensing_status');if(alive.current)setState(value);return value;}
 async function run(work:()=>Promise<void>){
  if(lock.current)return;lock.current=true;setBusy(true);setError('');setMessage('');
  try{await work();}catch(e){if(alive.current)setError(String(e));}
  finally{lock.current=false;if(alive.current)setBusy(false);}
 }
 const request=(action:'logout'|'account')=>void run(async()=>{
  await invoke('licensing_request',{action,payload:{}});
  const current=await refresh();
  if(action==='logout'){setAccount(null);setBindOpen(false);setMessage('已退出登录，未解除设备绑定。');}
  else{if(current.logged_in)setAccount(await invoke<Account>('licensing_request',{action:'account',payload:{}}).catch(()=>null));setMessage('已刷新账号与设备。');}
 });
 const submitEmail=(action:'register'|'login',email:string,password:string)=>void run(async()=>{
  await invoke('licensing_request',{action,payload:{email,password}});
  const current=await refresh();
  if(current.logged_in)setAccount(await invoke<Account>('licensing_request',{action:'account',payload:{}}).catch(()=>null));
  setMessage(action==='register'?'测试账号已创建，请登录。':'本次开发登录成功；会话只保存在内存。');
 });
 const savePhone=()=>{
  const value={masked:mask(phone),at:Date.now()};
  try{localStorage.setItem(BIND_KEY,JSON.stringify(value));}catch{/* 存储不可用不影响本次会话 */}
  setBound(value);setPhone('');setCode('');setBindOpen(false);
  setMessage(`${value.masked} 已记录在本机；短信通道未接入，此次仅完成界面演示。`);
 };
 const loggedIn=!!state?.logged_in;
 const devices=account?.devices??[];
 const activeDevices=devices.filter(item=>item.active).length;
 const name=account?.email?account.email.split('@')[0]:'本地账号';
 const canOauth=!!state?.configured;
 const oauthNote=(provider:'GitHub'|'Google')=>setMessage(canOauth?`${provider} 授权在系统浏览器完成，完成后回到本窗口。`:`${provider} 登录尚未配置，暂时只能用邮箱。`);
 return <dialog ref={dialog} className="account-window is-compact" onCancel={onClose} onClose={onClose} aria-labelledby="account-title">
  <header className="aw-head">
   <h2 id="account-title">账号</h2>
   <button className="aw-close" onClick={onClose} aria-label="关闭账号窗口">✕</button>
  </header>
  <div className="aw-body">
   <section className="aw-id">
    <span className={`aw-avatar${loggedIn?'':' is-off'}`} aria-hidden="true">{loggedIn?name.slice(0,1).toUpperCase():'?'}</span>
    <div className="aw-id-t">
     <b>{loggedIn?name:'未登录'}</b>
     <span>{loggedIn?(account?.email??'本地账号'):'登录后可查看订单、设备与离线凭证'}</span>
    </div>
    {loggedIn&&<button className="aw-quiet" disabled={busy} onClick={()=>request('logout')}>退出登录</button>}
   </section>

   <section className="aw-rows" aria-label="账号状态">
    <div className="aw-row"><span>登录方式</span><b>{loggedIn?(account?.email?'邮箱':'本地账号'):'—'}</b></div>
    <div className="aw-row"><span>手机号</span><b className={bound?'is-ok':''}>{bound?`${bound.masked} · 未验证`:'未绑定'}</b><button className="aw-quiet" onClick={()=>setBindOpen(value=>!value)}>{bindOpen?'收起':bound?'更换':'绑定'}</button></div>
    <div className="aw-row"><span>设备</span><b>{activeDevices} / 2</b><button className="aw-quiet" disabled={!loggedIn||busy} onClick={()=>request('account')}>刷新</button></div>
   </section>

   {bindOpen&&<section className="aw-bind" aria-label="绑定手机号">
    <div className="aw-bind-line">
     <label className="aw-cc"><span aria-hidden="true">▾</span><select aria-label="国家码" defaultValue="86"><option value="86">中国 +86</option><option value="852">中国香港 +852</option><option value="886">中国台湾 +886</option></select></label>
     <input className="aw-phone" value={phone} inputMode="numeric" maxLength={11} aria-label="手机号" placeholder="11 位手机号" onChange={event=>setPhone(event.target.value.replace(/\D/g,''))}/>
     <input className="aw-code" value={code} inputMode="numeric" maxLength={6} aria-label="验证码" placeholder="验证码" onChange={event=>setCode(event.target.value.replace(/\D/g,''))}/>
     <button className="aw-send" disabled title="短信签名与模板未配置，暂不能发送验证码">{loggedIn?'获取验证码':'登录后可获取'}</button>
    </div>
    <div className="aw-bind-foot">
     <button className="aw-primary" disabled={!loggedIn||phone.length<11||code.length!==6||busy} onClick={savePhone}>保存到本机</button>
     <span>短信通道未接入，这里只记录号码、不发码。绑定用于找回账号、第二台设备与离线凭证。</span>
    </div>
   </section>}

   {!loggedIn&&<section className="aw-login">
    <h3>登录或注册</h3>
    <div className="aw-oauth">
     <button onClick={()=>oauthNote('GitHub')}><span>GH</span>GitHub</button>
     <button onClick={()=>oauthNote('Google')}><span>G</span>Google</button>
    </div>
    <div className="aw-or"><span/><em>或使用邮箱</em><span/></div>
    {native?<EmailAuthForm enabled={canOauth&&!busy} busy={busy} onSubmit={submitEmail}/>:<p className="aw-note">网页预览没有本地开发服务，邮箱登录不可用。</p>}
   </section>}

   <section className="aw-devices" aria-label="设备与授权">
    <div className="aw-dev-head"><b>设备与授权</b><span>{activeDevices} / 2</span>{loggedIn&&<button className="aw-quiet" disabled title="手机号验证可用后开放">解绑本机</button>}</div>
    {devices.length?devices.map(device=><div className="aw-dev" key={device.device_id}>
     <span className="aw-dev-ic" aria-hidden="true">▣</span>
     <div className="aw-dev-t"><b>{device.device_id===state?.device_id?'本机':'已激活设备'}</b><span>{device.device_id.slice(0,8)}… · {device.active?'使用中':'已解绑'}</span></div>
     <span className={`aw-dev-s${device.active?'':' off'}`}>{device.active?'激活':'解绑'}</span>
    </div>):<div className="aw-dev">
     <span className="aw-dev-ic" aria-hidden="true">▣</span>
     <div className="aw-dev-t"><b>本机 · {state?.device_id.slice(0,8)??'读取中'}…</b><span>未登录，仅本机标识</span></div>
     <span className="aw-dev-s off">未激活</span>
    </div>}
   </section>

   {error&&<p className="aw-error" role="alert">{error}</p>}
   {message&&<p className="aw-msg" role="status">{message}</p>}

   <footer className="aw-foot">
    <button className="aw-quiet" onClick={()=>setDevOpen(value=>!value)}>{devOpen?'收起开发服务':'本地开发服务'}</button>
    <span>{state?.configured?`服务 ${state.endpoint}`:'未配置'}</span>
   </footer>
   {devOpen&&<section className="aw-devpanel"><AccountPanel native={native} initiallyOpen/></section>}
  </div>
 </dialog>;
}
