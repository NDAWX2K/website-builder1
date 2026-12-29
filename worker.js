// Lack of Weather — Cloudflare Worker (ES module).
// Fixed AWC and NOAA RAP weather relays, plus a separate moderated discussion API.
const routes = Object.freeze({
  '/awc/domestic': 'airsigmet',
  '/awc/international': 'isigmet',
  '/awc/gairmets': 'gairmet',
  '/rap/500': 'rap500',
});
const root = 'https://aviationweather.gov';
const userAgent = 'LackOfWeather/1.0 (personal public-weather dashboard; Cloudflare Worker)';
const cacheSeconds = 300;
const capBytes = 6 * 1024 * 1024;
const inFlight = new Map();
let backoffUntil = 0;
function response(body, status = 200, { maxAge = 0, retry = '', allow = '' } = {}) {
  const headers = new Headers({
    'Content-Type': status === 200 ? 'application/geo+json; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': maxAge ? `public, max-age=${maxAge}` : 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Retry-After',
    'X-Content-Type-Options': 'nosniff',
  });
  if (retry) headers.set('Retry-After', retry);
  if (allow) headers.set('Allow', allow);
  return new Response(JSON.stringify(body), { status, headers });
}
function waitUntil(header, now = Date.now()) {
  if (header && /^\d{1,9}$/.test(header)) return now + Math.max(1, Number(header)) * 1000;
  const t = Date.parse(header || '');
  return Number.isFinite(t) && t > now ? t : now + 300000;
}
function paused(now = Date.now()) {
  const secs = String(Math.max(1, Math.ceil((backoffUntil - now) / 1000)));
  return response({ error: 'Aviation Weather Center requested a pause.' }, 429, { retry: secs, maxAge: Number(secs) });
}
async function getLimitedJSON(res) {
  const size = Number(res.headers.get('Content-Length'));
  if (size > capBytes || !res.body) throw new Error('Unexpected upstream size');
  const reader = res.body.getReader();
  let count = 0, text = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      count += value.byteLength;
      if (count > capBytes) throw new Error('Upstream body exceeded limit');
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally { await reader.cancel().catch(() => {}); }
}
async function getFromAWC(product) {
  if (Date.now() < backoffUntil) return paused();
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), 12000);
  try {
    let upstream;
    for (const family of ['data', 'site']) {
      upstream = await fetch(`${root}/api/${family}/${product}?format=geojson`, {
        method: 'GET', redirect: 'manual', signal: ctrl.signal,
        headers: { 'User-Agent': userAgent, Accept: 'application/geo+json, application/json' },
      });
      if (![301, 302, 307, 308, 404, 410].includes(upstream.status) || family === 'site') break;
      // Never adopt a redirect URL. The documented alternate API path is fixed.
      await upstream.body?.cancel().catch(() => {});
    }
    const backoff = upstream.headers.get('Retry-After');
    if (!upstream.ok && (backoff || [429, 503].includes(upstream.status))) {
      backoffUntil = Math.max(backoffUntil, waitUntil(backoff));
      await upstream.body?.cancel().catch(() => {});
      return paused();
    }
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => {});
      return response({ error: 'Aviation Weather Center feed did not return data.' }, 502, { maxAge: 60 });
    }
    if (upstream.status === 204) return response({ type: 'FeatureCollection', features: [] }, 200, { maxAge: cacheSeconds });
    const fc = await getLimitedJSON(upstream);
    if (fc?.type !== 'FeatureCollection' || !Array.isArray(fc.features)) throw new Error('Unexpected GeoJSON');
    return response({ type: 'FeatureCollection', features: fc.features }, 200, { maxAge: cacheSeconds });
  } catch {
    return response({ error: 'Aviation Weather Center response is unavailable.' }, 502, { maxAge: 60 });
  } finally { clearTimeout(timeout); }
}
// Public NOAA RAP pressure-grid analysis, only NCEP or its official AWS Open Data mirror.
// Use the inventory and one byte-range read; never pull the entire CONUS file.
const rapUpstreams = ['https://noaa-rap-pds.s3.amazonaws.com/', 'https://nomads.ncep.noaa.gov/pub/data/nccf/com/rap/prod/'];
const rapH = 3600000;
let rapBackoff = 0;
function rapRange(index, stamp){
  const offsetRows=[];
  for(const line of index.replace(/<\/p>/gi,'\n').replace(/<\/?(?:html|body|p)>/gi,'').split(/\r?\n/)){
    const m=line.match(/^\s*\d+(?:\.\d+)?:([0-9]+):d=(\d{10}):([^:]+):([^:]+):([^:]+):/);
    if(!m)continue;
    const offset=Number(m[1]);
    if(!Number.isSafeInteger(offset)||offset<0)continue;
    offsetRows.push({offset,date:m[2],var:m[3],level:m[4],lead:m[5]});
  }
  const wanted=['HGT','TMP','UGRD','VGRD'].map(v=>offsetRows.find(o=>o.date===stamp&&o.level==='500 mb'&&/^(?:anl|0 hour fcst)$/i.test(o.lead)&&o.var===v));
  if(wanted.some(w=>!w))return null;
  const from=Math.min(...wanted.map(w=>w.offset)), last=Math.max(...wanted.map(w=>w.offset));
  const next=Math.min(...offsetRows.filter(row=>row.offset>last).map(row=>row.offset));
  return Number.isFinite(next)&&next>last&&next-from<=2*1024*1024?{from,to:next-1}:null;
}
async function rapBytes(res, limit){
  if(!res.body || Number(res.headers.get('Content-Length'))>limit) {await res.body?.cancel().catch(()=>{});throw new Error('RAP response too large');}
  const r=res.body.getReader();const chunks=[];let size=0;
  try{for(;;){const {value,done}=await r.read();if(done)break;
    size+=value.length;if(size>limit)throw new Error('RAP byte limit');chunks.push(value);
  }}finally{await r.cancel().catch(()=>{});}
  const out=new Uint8Array(size);let p=0;for(const a of chunks){out.set(a,p);p+=a.length;}
  return out;
}
function rapPause(){
  const seconds=Math.max(1,Math.ceil((rapBackoff-Date.now())/1000));
  return response({error:'The RAP data host requested a pause.'},429,{retry:String(seconds),maxAge:seconds});
}
async function getRAP(){
  if(Date.now()<rapBackoff)return rapPause();
  const ctrl=new AbortController();const timer=setTimeout(()=>ctrl.abort(),15000);
  const hour=Math.floor(Date.now()/rapH)*rapH;
  try{
    // RAP can post after the UTC hour. Look backward, but never substitute a forecast.
    for(const [hostIndex,host] of rapUpstreams.entries()){
      const offsets=hostIndex===0?[0,1,2]:[0,1,2];
      for(const n of offsets){
        if(ctrl.signal.aborted)break;
        const valid=hour-n*rapH;if(Date.now()-valid>=165*60000)continue;
        const stamp=new Date(valid).toISOString().slice(0,13).replace(/\D/g,'');
        const grib=`${host}rap.${stamp.slice(0,8)}/rap.t${stamp.slice(8)}z.awp130pgrbf00.grib2`;
        const opts={redirect:'manual',signal:ctrl.signal,headers:{'User-Agent':userAgent}};
        let idx;
        try{idx=await fetch(`${grib}.idx`,opts);}catch{continue;}
        if(!idx.ok){
          const retry=idx.headers.get('Retry-After');await idx.body?.cancel().catch(()=>{});
          if(retry||idx.status===429||idx.status===503){rapBackoff=waitUntil(retry);return rapPause();}
          continue;
        }
        let range;
        try{range=rapRange(new TextDecoder().decode(await rapBytes(idx,256*1024)),stamp);}catch{continue;}
        if(!range)continue;
        const {from,to}=range;
        let res;
        try{res=await fetch(grib,{...opts,headers:{...opts.headers,Range:`bytes=${from}-${to}`}});}catch{continue;}
        const contentRange=res.headers.get('Content-Range')||'';
        if(res.status!==206||!contentRange.startsWith(`bytes ${from}-${to}/`)){
          const retry=res.headers.get('Retry-After');await res.body?.cancel().catch(()=>{});
          if(retry||res.status===429||res.status===503){rapBackoff=waitUntil(retry);return rapPause();}
          continue;
        }
        let bytes;
        try{bytes=await rapBytes(res,to-from+1);}catch{continue;}
        if(bytes.length!==to-from+1||String.fromCharCode(...bytes.subarray(0,4))!=='GRIB')continue;
        return new Response(bytes,{status:200,headers:{
          'Content-Type':'application/octet-stream','Cache-Control':'public, max-age=600',
          'Access-Control-Allow-Origin':'*','Access-Control-Expose-Headers':'X-RAP-Valid, Retry-After',
          'X-RAP-Valid':new Date(valid).toISOString(),'X-Content-Type-Options':'nosniff'
        }});
      }
    }
    return response({error:'No recent NOAA RAP forecast-hour-zero grid could be verified.'},502,{maxAge:120});
  }finally{clearTimeout(timer);}
}

// Public discussion is independent of the weather relays. Only approved rows can be read.
const discussionPath = '/api/discussion';
const challengeAction = 'weather_comment';
const discussionQuerySize = 20;
const maxPending = 250;
const attemptWindow = 600;
const attemptLimit = 6;
function discussionOrigin(env) {
  try {
    const value = env.DISCUSSION_ORIGIN;
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && u.origin === value ? u : null;
  } catch { return null; }
}
function submissionEnabled(env, allowed) {
  return Boolean(allowed && env.DISCUSSION_OPEN === 'true' &&
    typeof env.TURNSTILE_SITE_KEY === 'string' && /^[a-zA-Z0-9_-]{12,128}$/.test(env.TURNSTILE_SITE_KEY) &&
    typeof env.TURNSTILE_SECRET_KEY === 'string' && env.TURNSTILE_SECRET_KEY.length >= 12 &&
    typeof env.DISCUSSION_RATE_SECRET === 'string' && /^[a-f0-9]{64}$/i.test(env.DISCUSSION_RATE_SECRET));
}
function discussionReply(data, status, origin, extras = {}) {
  const headers = new Headers({
    'Cache-Control':'no-store', 'Content-Type':'application/json; charset=utf-8',
    'X-Content-Type-Options':'nosniff', 'Vary':'Origin', ...extras,
  });
  if (origin) {
    headers.set('Access-Control-Allow-Origin',origin.origin);
    headers.set('Access-Control-Expose-Headers','Retry-After');
  }
  return new Response(status === 204 ? null : JSON.stringify(data),{status,headers});
}
const sql = Object.freeze({
  list: `SELECT id, display_name AS name, body, published_at AS publishedAt
         FROM weather_comments WHERE status='approved' AND id < ?
         ORDER BY id DESC LIMIT ?`,
  attempt: `INSERT INTO weather_comment_limits (client_key, bucket, hits) VALUES (?, ?, 1)
            ON CONFLICT(client_key, bucket) DO UPDATE SET hits=hits+1 WHERE hits < ?`,
  post: `INSERT INTO weather_comments (display_name, body, created_at)
         SELECT ?, ?, ? WHERE (SELECT count(*) FROM weather_comments WHERE status='pending') < ?`,
  pruneRate: `DELETE FROM weather_comment_limits WHERE bucket < ?`,
  pruneQueue: `DELETE FROM weather_comments WHERE status IN ('pending','removed') AND created_at < ?`,
});
async function boundedCommentJSON(request, cap = 8192) {
  if (!request.body || Number(request.headers.get('Content-Length')) > cap) return {error:413};
  let length = 0;
  const decoder = new TextDecoder('utf-8',{fatal:true});
  const reader = request.body.getReader();
  let text = '';
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > cap) return {error:413};
      text += decoder.decode(value,{stream:true});
    }
    return {data:JSON.parse(text+decoder.decode())};
  } catch { return {error:400}; }
  finally { await reader.cancel().catch(()=>{}); }
}
function cleanComment(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k=>!['name','body','token'].includes(k)) ||
      typeof value.name !== 'string' || typeof value.body !== 'string' ||
      typeof value.token !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(value.token)) return null;
  const name = value.name.normalize('NFC').trim();
  const body = value.body.normalize('NFC').replace(/\r\n?/g,'\n').trim();
  const bad = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u;
  if (name.length > 40 || body.length < 3 || body.length > 1200 ||
      bad.test(name) || bad.test(body) || /[\t\n]/.test(name) || body.split('\n').length > 20) return null;
  return {name:name || 'Anonymous', body, token:value.token};
}
async function discussionRateKey(secret, client, bucket) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const bytes = await crypto.subtle.sign('HMAC',key,enc.encode(`lack-of-weather:discussion:${bucket}:${client}`));
  return Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
}
async function verifyDiscussion(env, allowed, token) {
  const ctrl = new AbortController();
  const timeout = setTimeout(()=>ctrl.abort(),7000);
  try {
    // Siteverify may receive the bot token and secret; no IP or comment text is forwarded.
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify',{
      method:'POST', body:new URLSearchParams({secret:env.TURNSTILE_SECRET_KEY,response:token}),
      redirect:'error',signal:ctrl.signal,
    });
    if (!res.ok) return null;
    const result = await res.json();
    return result?.success === true && result?.hostname === allowed.hostname && result?.action === challengeAction;
  } catch { return null; }
  finally { clearTimeout(timeout); }
}
async function discussionRoute(request,url,env={}) {
  const allowed = discussionOrigin(env);
  const origin = request.headers.get('Origin');
  const matches = !!allowed && origin === allowed.origin;
  const cors = matches ? allowed : null;
  const reply = (data,status=200,headers={})=>discussionReply(data,status,cors,headers);
  const permit = {Allow:'GET, POST, OPTIONS'};
  if (!['GET','POST','OPTIONS'].includes(request.method)) return reply({error:'Method not allowed.'},405,permit);
  if (origin !== null && !matches) return reply({error:'Origin not allowed.'},403);
  if (request.method === 'OPTIONS') {
    if (!matches || request.headers.get('Access-Control-Request-Method') !== 'POST' || url.search) return reply({error:'Preflight not allowed.'},403);
    return reply(null,204,{'Access-Control-Allow-Methods':'GET, POST, OPTIONS','Access-Control-Allow-Headers':'Content-Type','Access-Control-Max-Age':'600'});
  }
  if (!env.DISCUSSION_DB || !allowed) return reply({error:'Discussion is not configured.'},503);
  const open = submissionEnabled(env,allowed);
  try {
    if (request.method === 'GET') {
      const params = [...url.searchParams];
      const before = url.searchParams.get('before');
      const cursor = before === null ? Number.MAX_SAFE_INTEGER : Number(before);
      if (params.length > 1 || (params.length && (params[0][0] !== 'before' || !/^[1-9]\d{0,14}$/.test(before) || !Number.isSafeInteger(cursor))))
        return reply({error:'Invalid discussion page.'},400);
      const r = await env.DISCUSSION_DB.prepare(sql.list).bind(cursor,discussionQuerySize+1).all();
      const rows = r.results ?? [];
      const comments = rows.slice(0,discussionQuerySize);
      return reply({comments, before:rows.length > discussionQuerySize ? comments.at(-1).id : null,
        submissionOpen:open, siteKey:open ? env.TURNSTILE_SITE_KEY : null});
    }
    if (!matches) return reply({error:'Submit from the published dashboard.'},403);
    if (url.search) return reply({error:'Unexpected query parameters.'},400);
    if (!open) return reply({error:'New submissions are closed.'},503);
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||'')) return reply({error:'JSON is required.'},415);
    // Cloudflare injects this header on public incoming requests. Do not accept X-Forwarded-For or a user-supplied body field.
    const client = request.headers.get('CF-Connecting-IP');
    if (!client || !/^[a-f\d:.]{2,45}$/i.test(client)) return reply({error:'Submission is unavailable for this connection.'},403);
    const {data,error} = await boundedCommentJSON(request);
    if (error) return reply({error:error===413?'Submission is too large.':'Invalid JSON.'},error);
    const comment = cleanComment(data);
    if (!comment) return reply({error:'Enter a valid comment (3–1,200 characters) and complete verification.'},400);
    const now = Math.floor(Date.now()/1000);
    const bucket = Math.floor(now/attemptWindow)*attemptWindow;
    const key = await discussionRateKey(env.DISCUSSION_RATE_SECRET,client,bucket);
    const rate = await env.DISCUSSION_DB.prepare(sql.attempt).bind(key,bucket,attemptLimit).run();
    if (!rate.meta?.changes) return reply({error:'Too many attempts. Please wait before trying again.'},429,{'Retry-After':String(bucket+attemptWindow-now)});
    const valid = await verifyDiscussion(env,allowed,comment.token);
    if (valid === null) return reply({error:'Verification is temporarily unavailable.'},503);
    if (!valid) return reply({error:'Verification failed or expired. Complete the check again.'},400);
    const saved = await env.DISCUSSION_DB.prepare(sql.post).bind(comment.name,comment.body,now,maxPending).run();
    if (!saved.meta?.changes) return reply({error:'The moderation queue is currently full.'},503);
    return reply({status:'pending'},201);
  } catch {
    return reply({error:'Discussion is temporarily unavailable.'},503);
  }
}
async function discussionMaintenance(env) {
  if (!env.DISCUSSION_DB) return;
  const now = Math.floor(Date.now()/1000);
  await env.DISCUSSION_DB.batch([
    env.DISCUSSION_DB.prepare(sql.pruneRate).bind(now-86400),
    env.DISCUSSION_DB.prepare(sql.pruneQueue).bind(now-30*86400),
  ]);
}

export default {
  scheduled(event,env,ctx) { ctx.waitUntil(discussionMaintenance(env)); },
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    if (url.pathname === discussionPath) return discussionRoute(request,url,env);
    if (!Object.hasOwn(routes, url.pathname) || url.search) return response({ error: 'Route not found.' }, 404);
    if (request.method !== 'GET') return response({ error: 'GET only.' }, 405, { allow: 'GET' });
    const cache = globalThis.caches?.default;
    const key = new Request(`${url.origin}${url.pathname}`, { method: 'GET' });
    if (cache) {
      const cached = await cache.match(key).catch(() => null);
      if (cached) return cached;
    }
    let work = inFlight.get(url.pathname);
    if (!work) {
      work = (async () => {
        const source = routes[url.pathname];
        const res = await (source === 'rap500' ? getRAP() : getFromAWC(source));
        if (cache) await cache.put(key, res.clone()).catch(() => {});
        return res;
      })().finally(() => inFlight.delete(url.pathname));
      inFlight.set(url.pathname, work);
    }
    return (await work).clone();
  },
};
