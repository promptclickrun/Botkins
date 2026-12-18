// @ts-ignore Shared JS contract used by the paired host and relay.
import { inspectClip } from '../../link-host/feedback-clip.mjs';
import {sha256,hex} from './pure.ts';

const life = 7 * 86400_000;
export async function reserve(env:Pick<Env,'FEEDBACK_CLIPS'|'FEEDBACK_CLIP_ORIGIN'>,report:string,key:string,media:unknown) {
  const bucket=env.FEEDBACK_CLIPS, origin=env.FEEDBACK_CLIP_ORIGIN;
  if(!bucket || !origin || !/^https:\/\/[a-z0-9.-]+$/.test(origin))throw Error('Unavailable');
  const obj=JSON.parse(report);
  if(obj.kind!=='bug' || obj.publicClip?.publish!==true || typeof media!=='string' || media.length>2400000)throw Error('Consent missing');
  const bytes=Uint8Array.from(atob(media),c=>c.charCodeAt(0));
  const digest=hex(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)));
  if(digest!==obj.publicClip.sha256 || (inspectClip(bytes)?.seconds??Infinity)>15.05)throw Error('Invalid clip');
  const id=hex(await sha256(key+':'+report));
  const path=`feedback/${id}.mp4`;
  const lock=await bucket.put(path,bytes,{onlyIf:{etagDoesNotMatch:'*'},customMetadata:{state:'pending'}});
  if(!lock)throw Error('Duplicate');
  return {
    url:`${origin}/v2/feedback/${id}.mp4`,
    clear:()=>bucket.delete(path),
    async publish(){
      if(!await bucket.put(path,bytes,{onlyIf:{etagMatches:lock.etag},customMetadata:{state:'public'}}))throw Error('No clip');
    }
  };
}

export async function readPublicClip(request:Request,env:Env){
  const url=new URL(request.url);
  const id=/^\/v2\/feedback\/([a-f0-9]{64}\.mp4)$/.exec(url.pathname)?.[1];
  const missing=()=>new Response(null,{status:404});
  if(!env.FEEDBACK_CLIPS||url.origin!==env.FEEDBACK_CLIP_ORIGIN||!id||!['GET','HEAD'].includes(request.method))return missing();
  const path='feedback/'+id;
  const meta=await env.FEEDBACK_CLIPS.head(path);
  if(!meta||meta.customMetadata?.state!=='public'||meta.uploaded.getTime()+life<=Date.now())return missing();
  const headers=new Headers({'Content-Type':'video/mp4','Content-Length':String(meta.size),'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; media-src 'self'",'Accept-Ranges':'bytes','Referrer-Policy':'no-referrer'});
  if(request.method==='HEAD')return new Response(null,{headers});
  const match=/^bytes=(\d+)-(\d*)$/.exec(request.headers.get('Range')??'');
  const offset=Number(match?.[1]||0),end=Math.min(Number(match?.[2]||meta.size-1),meta.size-1);
  if(offset>end)return new Response(null,{status:416});
  const length=end-offset+1;
  const file=await env.FEEDBACK_CLIPS.get(path,{range:{offset,length}});
  if(!file||file.customMetadata?.state!=='public')return missing();
  if(match)headers.set('Content-Range',`bytes ${offset}-${end}/${meta.size}`);
  headers.set('Content-Length',String(length));
  return new Response(file.body,{headers,status:match?206:200});
}
