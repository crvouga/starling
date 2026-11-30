// Tears down every Cloudflare resource Starling ever provisioned, then verifies none remain.
// Idempotent: safe to run on an empty account. Exits non-zero if anything is left behind.
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
const token=process.env.CLOUDFLARE_API_TOKEN;
if(!token)throw Error('CLOUDFLARE_API_TOKEN is required to destroy Starling infrastructure');
const WORKER='starling',DATABASE='starling',BUCKET='starling-private';
// The production Worker, its Container apps/images, and leftover benchmark probes (scripts/cloud-benchmark.mjs, now removed).
const owned=/^starling(-(workspace|providerproxy|probe-[0-9a-f]{8}(-probe)?))?$/;
const ownedImage=/^starling-(workspace-agent|providerproxy-proxy|probe-[0-9a-f]{8}(-probe)?-agent)$/;
async function cf(path,{method='GET',ok404=false}={}){
 const r=await fetch('https://api.cloudflare.com/client/v4'+path,{method,headers:{authorization:'Bearer '+token}});
 if(r.status===404&&ok404)return null;
 const body=await r.json().catch(()=>({}));
 if(!r.ok||body.success===false)throw Error('Cloudflare '+method+' '+path+' returned '+r.status+' '+JSON.stringify(body.errors??''));
 return body;
}
const account=process.env.CLOUDFLARE_ACCOUNT_ID??(await cf('/accounts')).result[0]?.id;
if(!account)throw Error('Set CLOUDFLARE_ACCOUNT_ID');
const A='/accounts/'+account,env={...process.env,CLOUDFLARE_ACCOUNT_ID:account,CI:'true'},wrangler=resolve('node_modules/.bin/wrangler');
const wr=args=>execFileSync(wrangler,args,{env,encoding:'utf8',stdio:['ignore','pipe','inherit']});

const workers=async()=>(await cf(A+'/workers/scripts')).result.map(s=>s.id).filter(n=>owned.test(n));
const apps=()=>JSON.parse(wr(['containers','list','--json'])).filter(c=>owned.test(c.name));
const images=()=>JSON.parse(wr(['containers','images','list','--json'])).filter(i=>ownedImage.test(i.name.split('/').pop()));
const namespaces=async()=>(await cf(A+'/workers/durable_objects/namespaces?per_page=100')).result.filter(n=>owned.test(n.script)||n.name.startsWith('starling_'));
const databases=async()=>(await cf(A+'/d1/database?name='+DATABASE)).result.filter(d=>d.name===DATABASE);
const bucket=async()=>!!(await cf(A+'/r2/buckets/'+BUCKET,{ok404:true}));
async function objects(){
 const keys=[];let cursor;
 do{const r=await cf(A+'/r2/buckets/'+BUCKET+'/objects?per_page=1000'+(cursor?'&cursor='+encodeURIComponent(cursor):''));keys.push(...r.result.map(o=>o.key));cursor=r.result_info?.is_truncated?r.result_info.cursor:null}while(cursor);
 return keys;
}

// Workers first so nothing writes to storage mid-teardown. force=true also drops their Durable Object namespaces and secrets.
for(const name of await workers()){console.log('Deleting Worker',name);await cf(A+'/workers/scripts/'+name+'?force=true',{method:'DELETE',ok404:true})}
// Deleting a Worker leaves its Container applications running, so remove them explicitly.
for(const app of apps()){console.log('Deleting Container application',app.name);wr(['containers','delete',app.id])}
for(const image of images())for(const tag of image.tags){console.log('Deleting image',image.name+':'+tag);wr(['containers','images','delete',image.name+':'+tag])}
for(const db of await databases()){console.log('Deleting D1 database',db.name,db.uuid);await cf(A+'/d1/database/'+db.uuid,{method:'DELETE',ok404:true})}
if(await bucket()){
 for(const key of await objects())await cf(A+'/r2/buckets/'+BUCKET+'/objects/'+encodeURIComponent(key),{method:'DELETE',ok404:true});
 console.log('Deleting R2 bucket',BUCKET);await cf(A+'/r2/buckets/'+BUCKET,{method:'DELETE',ok404:true});
}

const left={workers:await workers(),durableObjects:(await namespaces()).map(n=>n.name),containers:apps().map(a=>a.name),images:images().map(i=>i.name),databases:(await databases()).map(d=>d.name),buckets:(await bucket())?[BUCKET]:[]};
if(Object.values(left).some(l=>l.length)){console.error('Starling infrastructure still present:',JSON.stringify(left));process.exit(1)}
console.log('No Starling Cloudflare infrastructure remains.');
