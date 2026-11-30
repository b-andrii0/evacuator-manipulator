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
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const headers = {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Vary':'Origin'};
    if(origin===ORIGIN) headers['Access-Control-Allow-Origin']=ORIGIN;
    const json=(data,status=200,extra={})=>new Response(JSON.stringify(data),{status,headers:{...headers,...extra}});
    if(url.pathname==='/') return json({service:'evacuator-api',status:'ok'});
    if(url.pathname!=='/autocomplete') return json({error:'not_found'},404);
    if(origin!==ORIGIN) return json({error:'forbidden_origin'},403);
    if(request.method==='OPTIONS')return new Response(null,{status:204,headers:{...headers,'Access-Control-Allow-Methods':'GET, OPTIONS','Access-Control-Allow-Headers':'Content-Type'}});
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
