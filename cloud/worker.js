// Deploy as an ES module in Cloudflare Workers.
// Add GEOAPIFY_API_KEY as a Worker Secret, never in this file.
const ORIGIN = 'https://b-andrii0.github.io';
const counters = new Map();
let windowStart = 0, total = 0;
function localLimit(ip) {
  const now = Math.floor(Date.now()/60000);
  if(now !== windowStart){windowStart=now;total=0;counters.clear();}
  const count = counters.get(ip)||0;
  if(count >= 30 || total >= 120) return false;
  counters.set(ip,count+1);total++;return true;
}

// Separate local throttling for form submissions. Per-isolate, not a global quota.
const submissions = new Map();
let submissionMinute = -1, submissionTotal = 0;
function submissionLimit(ip){
  const minute=Math.floor(Date.now()/60000);
  if(minute!==submissionMinute){submissionMinute=minute;submissionTotal=0;submissions.clear();}
  const n=submissions.get(ip)||0;
  if(n>=3||submissionTotal>=15)return false;
  submissions.set(ip,n+1);submissionTotal++;return true;
}
const SERVICES={s1:'Евакуація автомобілів',s2:'Вантажна евакуація',s3:'Послуги маніпулятора',s4:'Перевезення спецтехніки',s5:'Важкі вантажі',other:'Інше'};
async function readSmallJson(request){
  if(!request.body)throw Error('empty');
  const reader=request.body.getReader(), chunks=[];
  let size=0;
  try{
    while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>8192){await reader.cancel();throw Error('too_large');}chunks.push(value);}
  }finally{reader.releaseLock();}
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
  return JSON.parse(new TextDecoder().decode(bytes));
}
async function sendRequest(request,env,json){
  // Prefer the comma-separated list; keep the old single-recipient setting as fallback.
  const configuredIds=env.TELEGRAM_CHAT_IDS?.trim()||env.TELEGRAM_CHAT_ID?.trim()||'';
  const chatIds=[...new Set(configuredIds.split(',').map(id=>id.trim()).filter(Boolean))];
  if(!env.TELEGRAM_BOT_TOKEN?.trim()||!chatIds.length)return json({error:'telegram_not_configured'},503);
  if(chatIds.length>20||chatIds.some(id=>!(/^-?[1-9]\d{0,15}$/).test(id)))return json({error:'invalid_telegram_recipients'},503);
  if(!(request.headers.get('Content-Type')||'').toLowerCase().startsWith('application/json'))return json({error:'unsupported_content_type'},415);
  const ip=request.headers.get('CF-Connecting-IP')||'unknown';
  if(!submissionLimit(ip))return json({error:'rate_limited'},429,{'Retry-After':'60'});
  try{
    if(env.SUBMISSION_RATE_LIMITER&&!(await env.SUBMISSION_RATE_LIMITER.limit({key:ip})).success)return json({error:'rate_limited'},429,{'Retry-After':'60'});
  }catch{return json({error:'rate_limiter_unavailable'},503);}
  let data;
  try{data=await readSmallJson(request);}catch{return json({error:'invalid_body'},400);}
  if(!data||typeof data!=='object'||Array.isArray(data)||data.website)return json({error:'invalid_request'},400);
  const str=(key,max)=>typeof data[key]==='string'&&data[key].length<=max?data[key].trim():null;
  const service=str('service',20),from=str('from',180),to=str('to',180),phone=str('phone',40),weight=str('weight',20),comment=str('comment',800);
  if(!service||!Object.hasOwn(SERVICES,service)||!from||!to||!phone||!/^\+?[\d\s().-]+$/.test(phone)||phone.replace(/\D/g,'').length<7||phone.replace(/\D/g,'').length>15||weight===null||comment===null||(weight!==''&&(!Number.isFinite(Number(weight))||Number(weight)<0||Number(weight)>15)))return json({error:'invalid_request'},400);
  const map='https://www.google.com/maps/dir/?'+new URLSearchParams({api:'1',origin:from,destination:to,travelmode:'driving'});
  const message=['🚛 Нова заявка з сайту','', 'Послуга: '+SERVICES[service],'Звідки: '+from,'Куди: '+to,'Вага: '+(weight?weight+' т':'не вказано'),'Телефон: '+phone,'Коментар: '+(comment||'—')].join('\n');
  const deliveries=await Promise.all(chatIds.map(async chatId=>{
    const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),9000);
    try{
      const response=await fetch('https://api.telegram.org/bot'+env.TELEGRAM_BOT_TOKEN.trim()+'/sendMessage',{
        method:'POST',headers:{'Content-Type':'application/json'},signal:controller.signal,
        body:JSON.stringify({chat_id:chatId,text:message,link_preview_options:{is_disabled:true},reply_markup:{inline_keyboard:[[{text:'Переглянути маршрут',url:map}]]}})
      });
      const result=await response.json();
      if(!response.ok||result.ok!==true)return {ok:false,status:response.status};
      return {ok:true};
    }catch{return {ok:false,status:0};}
    finally{clearTimeout(timeout);}
  }));
  const delivered=deliveries.filter(d=>d.ok).length;
  const failed=deliveries.length-delivered;
  if(failed)console.warn('Telegram delivery failures:',deliveries.filter(d=>!d.ok).map(d=>d.status));
  // Once at least one recipient received the request, report acceptance to avoid
  // encouraging the customer to resend it to recipients who already got it.
  if(delivered===0)return json({error:'telegram_delivery_failed',delivered:0,failed,upstream_status:deliveries[0]?.status||null},502);
  return json({ok:true,delivered,failed,partial:failed>0});
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const headers = {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Vary':'Origin'};
    if(origin===ORIGIN) headers['Access-Control-Allow-Origin']=ORIGIN;
    const json=(data,status=200,extra={})=>new Response(JSON.stringify(data),{status,headers:{...headers,...extra}});
    if(url.pathname==='/') return json({service:'evacuator-api',status:'ok'});
    if(!['/autocomplete','/request'].includes(url.pathname)) return json({error:'not_found'},404);
    if(origin!==ORIGIN) return json({error:'forbidden_origin'},403);
    if(request.method==='OPTIONS')return new Response(null,{status:204,headers:{...headers,'Access-Control-Allow-Methods':'GET, POST, OPTIONS','Access-Control-Allow-Headers':'Content-Type'}});
    if(url.pathname==='/request')return request.method==='POST'?sendRequest(request,env,json):json({error:'method_not_allowed'},405);
    if(request.method!=='GET')return json({error:'method_not_allowed'},405);
    const text=(url.searchParams.get('text')||'').trim();
    if(text.length<3||text.length>160)return json({error:'invalid_query'},400);
    if(!env.GEOAPIFY_API_KEY?.trim())return json({error:'not_configured'},503);
    const ip=request.headers.get('CF-Connecting-IP')||'unknown';
    try {
      // Local fallback is per isolate; bind RATE_LIMITER via Wrangler for stronger distributed protection.
      if(!localLimit(ip) || (env.RATE_LIMITER && !(await env.RATE_LIMITER.limit({key:ip})).success))
        return json({error:'rate_limited'},429,{'Retry-After':'60'});
      const params=new URLSearchParams({text,filter:'countrycode:ua',lang:url.searchParams.get('lang')==='ru'?'ru':'uk',limit:'5',format:'json',apiKey:env.GEOAPIFY_API_KEY.trim()});
      const controller=new AbortController();
      const timeout=setTimeout(()=>controller.abort(),7000);
      let response;
      try { response=await fetch('https://api.geoapify.com/v1/geocode/autocomplete?'+params,{signal:controller.signal}); }
      finally { clearTimeout(timeout); }
      if(!response.ok){console.warn('Geoapify HTTP status:',response.status);return json({error:'address_service_unavailable',upstream_status:response.status},502);}
      const data=await response.json();
      return json({results:(data.results||[]).slice(0,5).map(x=>({formatted:x.formatted})).filter(x=>typeof x.formatted==='string')});
    } catch(e) {const kind=e?.name==='AbortError'?'timeout':'request_failed';console.warn('Geoapify proxy failure:',kind);return json({error:'address_service_unavailable',reason:kind},502);}
  }
};
